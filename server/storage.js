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

/** Seats per token: how many devices/users one token may activate. */
export const DEFAULT_MAX_DEVICES = Math.max(1, Number(process.env.TOKEN_MAX_DEVICES) || 1);

const useRedis = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

function clampSeats(value, fallback = DEFAULT_MAX_DEVICES) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 100);
}

/** Older records predate seat tracking — treat them as single-seat tokens. */
function normalizeEntry(entry) {
  entry.maxDevices = clampSeats(entry.maxDevices);
  entry.devices = Array.isArray(entry.devices)
    ? entry.devices.filter((d) => d && d.id)
    : [];
  return entry;
}

function emptyDb() {
  return { version: 1, tokens: [], revokedIds: [] };
}

function ensureDb(data) {
  if (!data || typeof data !== "object") return emptyDb();
  if (!Array.isArray(data.tokens)) return emptyDb();
  return {
    version: Number(data.version) || 1,
    tokens: data.tokens,
    revokedIds: Array.isArray(data.revokedIds) ? data.revokedIds : []
  };
}

/**
 * Killed token ids, kept until the token would have expired anyway.
 * Without these, deleting a revoked row would hand access back: the token is
 * self-signed, so the next check would happily rebuild it as active.
 */
function pruneTombstones(db) {
  const now = Date.now();
  db.revokedIds = (db.revokedIds || []).filter(
    (t) => t && t.id && Number(t.until) > now
  );
  return db;
}

function isTombstoned(db, id) {
  const now = Date.now();
  return (db.revokedIds || []).some((t) => t.id === id && Number(t.until) > now);
}

function addTombstone(db, entry) {
  pruneTombstones(db);
  if (!entry?.id) return db;
  if (Date.now() > Number(entry.expiresAt)) return db;
  if (!db.revokedIds.some((t) => t.id === entry.id)) {
    db.revokedIds.push({ id: entry.id, until: Number(entry.expiresAt) });
  }
  return db;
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

/**
 * Safe mutate: read → fn → write, retry on concurrent version change.
 * A mutator may return null to say "nothing changed", which skips the write.
 */
async function updateDb(mutator) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const db = await readDb();
    const versionBefore = db.version;
    const draft = mutator(structuredClone(db));
    if (draft === null) return db;
    const next = ensureDb(draft);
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

function makeSignedToken({ id, label, createdAt, expiresAt, maxDevices }) {
  const payload = b64url(
    JSON.stringify({
      id,
      label: label || "",
      iat: createdAt,
      exp: expiresAt,
      mx: clampSeats(maxDevices)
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
      expiresAt: Number(data.exp),
      maxDevices: clampSeats(data.mx)
    };
  } catch {
    return null;
  }
}

/* ── Public API ─────────────────────────────────────────────── */

export async function listTokens() {
  const db = await readDb();
  return db.tokens.map(normalizeEntry).sort((a, b) => b.createdAt - a.createdAt);
}

export async function createToken({ label = "", days = 30, maxDevices } = {}) {
  const now = Date.now();
  const id = cryptoRandom(8);
  const seats = clampSeats(maxDevices);
  const expiresAt = now + days * 24 * 60 * 60 * 1000;
  const token = makeSignedToken({
    id,
    label,
    createdAt: now,
    expiresAt,
    maxDevices: seats
  });
  const entry = {
    id,
    token,
    label,
    createdAt: now,
    expiresAt,
    maxDevices: seats,
    devices: [],
    revoked: false,
    lastUsedAt: null
  };
  await updateDb((db) => {
    db.tokens.push(entry);
    return db;
  });
  return entry;
}

/** Admin can grow or shrink a token's seat count at any time. */
export async function setTokenLimit(id, maxDevices) {
  let found = null;
  await updateDb((db) => {
    const entry = db.tokens.find((t) => t.id === id);
    if (!entry) return db;
    normalizeEntry(entry);
    entry.maxDevices = clampSeats(maxDevices, entry.maxDevices);
    // Shrinking keeps the oldest devices; the rest lose access on next check.
    if (entry.devices.length > entry.maxDevices) {
      entry.devices = entry.devices
        .slice()
        .sort((a, b) => (a.firstSeenAt || 0) - (b.firstSeenAt || 0))
        .slice(0, entry.maxDevices);
    }
    found = entry;
    return db;
  });
  return found;
}

/** Frees a seat so the user can reconnect from a new browser / profile. */
export async function releaseDevice(id, deviceId) {
  let found = null;
  await updateDb((db) => {
    const entry = db.tokens.find((t) => t.id === id);
    if (!entry) return db;
    normalizeEntry(entry);
    entry.devices = deviceId
      ? entry.devices.filter((d) => d.id !== deviceId)
      : [];
    found = entry;
    return db;
  });
  return found;
}

export async function revokeToken(id) {
  let found = null;
  await updateDb((db) => {
    const entry = db.tokens.find((t) => t.id === id);
    if (!entry) return null;
    entry.revoked = true;
    addTombstone(db, entry);
    found = entry;
    return db;
  });
  return found;
}

export async function deleteToken(id) {
  let found = null;
  await updateDb((db) => {
    const idx = db.tokens.findIndex((t) => t.id === id);
    if (idx === -1) return null;
    const entry = db.tokens[idx];
    const inactive = entry.revoked || Date.now() > entry.expiresAt;
    if (!inactive) return null;
    // Removing the row must not remove the ban.
    if (entry.revoked) addTombstone(db, entry);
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
    for (const entry of db.tokens) {
      if (entry.revoked) addTombstone(db, entry);
    }
    db.tokens = db.tokens.filter((t) => !t.revoked);
    removed = before - db.tokens.length;
    return db;
  });
  return { removed };
}

function seatsOf(entry) {
  return { used: entry.devices.length, max: entry.maxDevices };
}

/**
 * Single atomic check for the extension: verify the token, then claim or renew
 * this device's seat. Sharing one token beyond its seat count fails here, so a
 * leaked token cannot be used by an unlimited number of people.
 */
export async function authorizeToken(raw, { deviceId = "", agent = "" } = {}) {
  const device = String(deviceId || "").trim().slice(0, 100);
  let result = { valid: false, reason: "invalid" };

  await updateDb((db) => {
    let entry = db.tokens.find((t) => t.token === raw);
    const signed = parseSignedToken(raw);
    if (!entry && signed) entry = db.tokens.find((t) => t.id === signed.id);

    // A revoked id stays banned even if its row was cleared from the list.
    if (isTombstoned(db, entry?.id || signed?.id)) {
      result = { valid: false, reason: "revoked" };
      return null;
    }

    if (!entry) {
      if (!signed) {
        result = { valid: false, reason: "invalid" };
        return null;
      }
      // Store was wiped (Render free restart) — rebuild from the signed payload.
      entry = {
        id: signed.id,
        token: raw,
        label: signed.label,
        createdAt: signed.createdAt,
        expiresAt: signed.expiresAt,
        maxDevices: signed.maxDevices,
        devices: [],
        revoked: false,
        lastUsedAt: null
      };
      db.tokens.push(entry);
    }

    normalizeEntry(entry);

    if (entry.revoked) {
      result = { valid: false, reason: "revoked" };
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      result = { valid: false, reason: "expired", expiresAt: entry.expiresAt };
      return null;
    }
    if (!device) {
      result = { valid: false, reason: "device-required" };
      return null;
    }

    const now = Date.now();
    const known = entry.devices.find((d) => d.id === device);
    if (known) {
      known.lastSeenAt = now;
      if (agent) known.agent = String(agent).slice(0, 200);
    } else if (entry.devices.length < entry.maxDevices) {
      entry.devices.push({
        id: device,
        firstSeenAt: now,
        lastSeenAt: now,
        agent: String(agent || "").slice(0, 200)
      });
    } else {
      result = { valid: false, reason: "seat-limit", seats: seatsOf(entry) };
      return null;
    }

    entry.lastUsedAt = now;
    pruneTombstones(db);
    result = {
      valid: true,
      expiresAt: entry.expiresAt,
      daysLeft: Math.ceil((entry.expiresAt - now) / (24 * 60 * 60 * 1000)),
      label: entry.label,
      seats: seatsOf(entry),
      deviceId: device
    };
    return db;
  });

  return result;
}

export async function importTokens(tokens = []) {
  let added = 0;
  let total = 0;
  await updateDb((db) => {
    pruneTombstones(db);
    const byId = new Map(db.tokens.map((t) => [t.id, t]));
    for (const raw of tokens) {
      if (!raw?.id || !raw?.token || !raw?.expiresAt) continue;
      // A backup taken before the revoke must not bring the token back to life.
      const banned = isTombstoned(db, String(raw.id));
      const existing = byId.get(raw.id);
      if (existing) {
        normalizeEntry(existing);
        existing.label = raw.label ?? existing.label;
        existing.revoked = banned || Boolean(raw.revoked);
        existing.expiresAt = Number(raw.expiresAt) || existing.expiresAt;
        existing.createdAt = Number(raw.createdAt) || existing.createdAt;
        existing.lastUsedAt = raw.lastUsedAt ?? existing.lastUsedAt;
        existing.maxDevices = clampSeats(raw.maxDevices, existing.maxDevices);
        // Seats already claimed on the server win over a stale browser backup.
        if (!existing.devices.length && Array.isArray(raw.devices)) {
          existing.devices = raw.devices.filter((d) => d && d.id);
        }
        if (raw.token) existing.token = String(raw.token);
        continue;
      }
      const entry = normalizeEntry({
        id: String(raw.id),
        token: String(raw.token),
        label: String(raw.label || ""),
        createdAt: Number(raw.createdAt) || Date.now(),
        expiresAt: Number(raw.expiresAt),
        maxDevices: raw.maxDevices,
        devices: Array.isArray(raw.devices) ? raw.devices : [],
        revoked: banned || Boolean(raw.revoked),
        lastUsedAt: raw.lastUsedAt ?? null
      });
      db.tokens.push(entry);
      byId.set(entry.id, entry);
      added += 1;
    }
    total = db.tokens.length;
    return db;
  });
  return { ok: true, added, total };
}

export async function tokenCount() {
  const db = await readDb();
  return {
    total: db.tokens.length,
    active: db.tokens.filter((t) => !t.revoked && Date.now() <= t.expiresAt).length
  };
}
