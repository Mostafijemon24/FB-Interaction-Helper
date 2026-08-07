import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE_PATH = process.env.TOKENS_PATH || path.join(__dirname, "tokens.json");
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const REDIS_KEY = process.env.TOKENS_REDIS_KEY || "fbh:tokens";
// Prefer dedicated TOKEN_SECRET so rotating ADMIN_SECRET does not break signatures.
const TOKEN_SECRET =
  process.env.TOKEN_SECRET || process.env.ADMIN_SECRET || "change-this-admin-secret";

const useRedis = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

function emptyDb() {
  return { version: 1, tokens: [] };
}

function ensureDb(data) {
  if (!data || typeof data !== "object") return emptyDb();
  if (!Array.isArray(data.tokens)) return emptyDb();
  return {
    version: Number(data.version) || 1,
    tokens: data.tokens
  };
}

/* ── File backend ───────────────────────────────────────────── */

function readFileDb() {
  try {
    if (!fs.existsSync(FILE_PATH)) return emptyDb();
    return ensureDb(JSON.parse(fs.readFileSync(FILE_PATH, "utf8")));
  } catch {
    return emptyDb();
  }
}

function writeFileDb(data) {
  const dir = path.dirname(FILE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2));
}

/* ── Upstash Redis REST backend ─────────────────────────────── */

async function redisCommand(command) {
  const res = await fetch(UPSTASH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(command)
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Upstash error ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function readRedisDb() {
  const result = await redisCommand(["GET", REDIS_KEY]);
  if (result?.result == null) return emptyDb();
  try {
    return ensureDb(JSON.parse(result.result));
  } catch {
    return emptyDb();
  }
}

async function writeRedisDb(data) {
  const payload = ensureDb(data);
  payload.version = (Number(payload.version) || 1) + 1;
  await redisCommand(["SET", REDIS_KEY, JSON.stringify(payload)]);
  return payload;
}

/**
 * IMPORTANT: When Redis is configured, never fall back to the ephemeral
 * local file for read-modify-write. That path was wiping Upstash on errors.
 */
async function readDb() {
  if (useRedis) {
    return readRedisDb();
  }
  return readFileDb();
}

async function writeDb(data) {
  if (useRedis) {
    const saved = await writeRedisDb(data);
    try {
      writeFileDb(saved);
    } catch {
      // local mirror optional on Render
    }
    return saved;
  }
  writeFileDb(data);
  return data;
}

/** Safe mutate: read → fn → write, retry on concurrent version change. */
async function updateDb(mutator) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const db = await readDb();
    const versionBefore = db.version;
    const next = ensureDb(mutator(structuredClone(db)));
    if (useRedis) {
      const latest = await readRedisDb();
      if (latest.version !== versionBefore) continue;
    }
    next.version = versionBefore;
    return writeDb(next);
  }
  throw new Error("token-store-update-failed");
}

export function storageInfo() {
  return {
    backend: useRedis ? "upstash-redis" : "file",
    path: useRedis ? REDIS_KEY : FILE_PATH,
    durable: useRedis || Boolean(process.env.TOKENS_PATH)
  };
}

/* ── Signed token helpers ───────────────────────────────────── */

function b64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromB64url(str) {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + pad;
  return Buffer.from(b64, "base64").toString("utf8");
}

function signPayload(payloadB64) {
  return crypto.createHmac("sha256", TOKEN_SECRET).update(payloadB64).digest("hex").slice(0, 32);
}

function cryptoRandom(bytes) {
  return crypto.randomBytes(bytes).toString("hex");
}

function makeSignedToken({ id, label, createdAt, expiresAt }) {
  const payload = b64url(
    JSON.stringify({
      id,
      label: label || "",
      iat: createdAt,
      exp: expiresAt
    })
  );
  const sig = signPayload(payload);
  return `fbh_${payload}.${sig}`;
}

function parseSignedToken(raw) {
  if (!raw || !raw.startsWith("fbh_")) return null;
  const body = raw.slice(4);
  const dot = body.lastIndexOf(".");
  if (dot <= 0) return null;
  const payloadB64 = body.slice(0, dot);
  const sig = body.slice(dot + 1);
  if (!/^[a-f0-9]{32}$/i.test(sig)) return null;
  if (signPayload(payloadB64) !== sig) return null;
  try {
    const data = JSON.parse(fromB64url(payloadB64));
    if (!data?.id || !data?.exp) return null;
    return {
      id: String(data.id),
      label: String(data.label || ""),
      createdAt: Number(data.iat) || 0,
      expiresAt: Number(data.exp)
    };
  } catch {
    return null;
  }
}

/* ── Public API ─────────────────────────────────────────────── */

export async function listTokens() {
  const db = await readDb();
  return db.tokens.sort((a, b) => b.createdAt - a.createdAt);
}

export async function findToken(raw) {
  const db = await readDb();
  const exact = db.tokens.find((t) => t.token === raw);
  if (exact) return exact;

  const signed = parseSignedToken(raw);
  if (!signed) return null;
  const byId = db.tokens.find((t) => t.id === signed.id);
  if (byId) return byId;
  return {
    id: signed.id,
    token: raw,
    label: signed.label,
    createdAt: signed.createdAt,
    expiresAt: signed.expiresAt,
    revoked: false,
    lastUsedAt: null,
    ephemeral: true
  };
}

export async function createToken({ label = "", days = 30 }) {
  const now = Date.now();
  const id = cryptoRandom(8);
  const expiresAt = now + days * 24 * 60 * 60 * 1000;
  const token = makeSignedToken({ id, label, createdAt: now, expiresAt });
  const entry = {
    id,
    token,
    label,
    createdAt: now,
    expiresAt,
    revoked: false,
    lastUsedAt: null
  };
  await updateDb((db) => {
    db.tokens.push(entry);
    return db;
  });
  return entry;
}

export async function revokeToken(id) {
  let found = null;
  await updateDb((db) => {
    const entry = db.tokens.find((t) => t.id === id);
    if (!entry) return db;
    entry.revoked = true;
    found = entry;
    return db;
  });
  return found;
}

export async function deleteToken(id) {
  let found = null;
  await updateDb((db) => {
    const idx = db.tokens.findIndex((t) => t.id === id);
    if (idx === -1) return db;
    const entry = db.tokens[idx];
    const inactive = entry.revoked || Date.now() > entry.expiresAt;
    if (!inactive) return db;
    found = entry;
    db.tokens.splice(idx, 1);
    return db;
  });
  return found;
}

export async function clearRevokedTokens() {
  let removed = 0;
  await updateDb((db) => {
    const before = db.tokens.length;
    db.tokens = db.tokens.filter((t) => !t.revoked);
    removed = before - db.tokens.length;
    return db;
  });
  return { removed };
}

export async function touchToken(raw) {
  let found = null;
  await updateDb((db) => {
    let entry = db.tokens.find((t) => t.token === raw);
    if (!entry) {
      const signed = parseSignedToken(raw);
      if (!signed) return db;
      entry = db.tokens.find((t) => t.id === signed.id);
      if (!entry) {
        entry = {
          id: signed.id,
          token: raw,
          label: signed.label,
          createdAt: signed.createdAt,
          expiresAt: signed.expiresAt,
          revoked: false,
          lastUsedAt: Date.now()
        };
        db.tokens.push(entry);
        found = entry;
        return db;
      }
    }
    entry.lastUsedAt = Date.now();
    found = entry;
    return db;
  });
  return found;
}

export async function importTokens(tokens = []) {
  let added = 0;
  let total = 0;
  await updateDb((db) => {
    const byId = new Map(db.tokens.map((t) => [t.id, t]));
    for (const raw of tokens) {
      if (!raw?.id || !raw?.token || !raw?.expiresAt) continue;
      const existing = byId.get(raw.id);
      if (existing) {
        existing.label = raw.label ?? existing.label;
        existing.revoked = Boolean(raw.revoked);
        existing.expiresAt = Number(raw.expiresAt) || existing.expiresAt;
        existing.createdAt = Number(raw.createdAt) || existing.createdAt;
        existing.lastUsedAt = raw.lastUsedAt ?? existing.lastUsedAt;
        if (raw.token) existing.token = String(raw.token);
        continue;
      }
      const entry = {
        id: String(raw.id),
        token: String(raw.token),
        label: String(raw.label || ""),
        createdAt: Number(raw.createdAt) || Date.now(),
        expiresAt: Number(raw.expiresAt),
        revoked: Boolean(raw.revoked),
        lastUsedAt: raw.lastUsedAt ?? null
      };
      db.tokens.push(entry);
      byId.set(entry.id, entry);
      added += 1;
    }
    total = db.tokens.length;
    return db;
  });
  return { ok: true, added, total };
}

export async function validateToken(raw) {
  const entry = await findToken(raw);
  if (!entry) {
    return { valid: false, reason: "invalid" };
  }
  if (entry.revoked) {
    return { valid: false, reason: "revoked" };
  }
  if (Date.now() > entry.expiresAt) {
    return { valid: false, reason: "expired", expiresAt: entry.expiresAt };
  }
  return {
    valid: true,
    expiresAt: entry.expiresAt,
    daysLeft: Math.ceil((entry.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
    label: entry.label
  };
}

export async function tokenCount() {
  const db = await readDb();
  return {
    total: db.tokens.length,
    active: db.tokens.filter((t) => !t.revoked && Date.now() <= t.expiresAt).length
  };
}
