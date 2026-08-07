import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE_PATH = process.env.TOKENS_PATH || path.join(__dirname, "tokens.json");
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/$/, "");
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || "";
const REDIS_KEY = process.env.TOKENS_REDIS_KEY || "fbh:tokens";
const TOKEN_SECRET = process.env.TOKEN_SECRET || process.env.ADMIN_SECRET || "change-this-admin-secret";

const useRedis = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

function emptyDb() {
  return { tokens: [] };
}

function ensureDb(data) {
  if (!data || typeof data !== "object") return emptyDb();
  if (!Array.isArray(data.tokens)) return emptyDb();
  return data;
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

/* ── Upstash Redis REST backend (survives Render restarts) ─── */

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
  await redisCommand(["SET", REDIS_KEY, JSON.stringify(data)]);
}

/* ── Unified read/write ─────────────────────────────────────── */

async function readDb() {
  if (useRedis) {
    try {
      return await readRedisDb();
    } catch (err) {
      console.error("[storage] Redis read failed, falling back to file:", err.message);
      return readFileDb();
    }
  }
  return readFileDb();
}

async function writeDb(data) {
  if (useRedis) {
    try {
      await writeRedisDb(data);
      // Keep a local mirror when possible (helps local tools / migration).
      try {
        writeFileDb(data);
      } catch {
        // ignore file mirror failures on ephemeral disks
      }
      return;
    } catch (err) {
      console.error("[storage] Redis write failed, falling back to file:", err.message);
    }
  }
  writeFileDb(data);
}

export function storageInfo() {
  return {
    backend: useRedis ? "upstash-redis" : "file",
    path: useRedis ? REDIS_KEY : FILE_PATH,
    durable: useRedis || Boolean(process.env.TOKENS_PATH)
  };
}

/* ── Signed token helpers (valid even if list was wiped) ────── */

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

  // Signed token may still be valid even if registry row was lost after a restart.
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
  const db = await readDb();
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
  db.tokens.push(entry);
  await writeDb(db);
  return entry;
}

export async function revokeToken(id) {
  const db = await readDb();
  const entry = db.tokens.find((t) => t.id === id);
  if (!entry) return null;
  entry.revoked = true;
  await writeDb(db);
  return entry;
}

export async function deleteToken(id) {
  const db = await readDb();
  const idx = db.tokens.findIndex((t) => t.id === id);
  if (idx === -1) return null;
  const entry = db.tokens[idx];
  const inactive = entry.revoked || Date.now() > entry.expiresAt;
  if (!inactive) return null;
  db.tokens.splice(idx, 1);
  await writeDb(db);
  return entry;
}

export async function clearRevokedTokens() {
  const db = await readDb();
  const before = db.tokens.length;
  db.tokens = db.tokens.filter((t) => !t.revoked);
  await writeDb(db);
  return { removed: before - db.tokens.length };
}

export async function touchToken(raw) {
  const db = await readDb();
  let entry = db.tokens.find((t) => t.token === raw);
  if (!entry) {
    const signed = parseSignedToken(raw);
    if (!signed) return null;
    entry = db.tokens.find((t) => t.id === signed.id);
    if (!entry) {
      // Re-hydrate registry row so admin list recovers after a wipe.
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
      await writeDb(db);
      return entry;
    }
  }
  entry.lastUsedAt = Date.now();
  await writeDb(db);
  return entry;
}

/** Merge tokens from admin browser backup (after Render restart). */
export async function importTokens(tokens = []) {
  const db = await readDb();
  const byId = new Map(db.tokens.map((t) => [t.id, t]));
  let added = 0;
  for (const raw of tokens) {
    if (!raw?.id || !raw?.token || !raw?.expiresAt) continue;
    const existing = byId.get(raw.id);
    if (existing) {
      existing.label = raw.label ?? existing.label;
      existing.revoked = Boolean(raw.revoked);
      existing.expiresAt = Number(raw.expiresAt) || existing.expiresAt;
      existing.createdAt = Number(raw.createdAt) || existing.createdAt;
      existing.lastUsedAt = raw.lastUsedAt ?? existing.lastUsedAt;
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
  await writeDb(db);
  return { ok: true, added, total: db.tokens.length };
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
