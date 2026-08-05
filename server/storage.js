import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, "tokens.json");

function readDb() {
  if (!fs.existsSync(DB_PATH)) {
    return { tokens: [] };
  }
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
}

function writeDb(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
}

export function listTokens() {
  return readDb().tokens.sort((a, b) => b.createdAt - a.createdAt);
}

export function findToken(raw) {
  return readDb().tokens.find((t) => t.token === raw) || null;
}

export function createToken({ label = "", days = 30 }) {
  const db = readDb();
  const now = Date.now();
  const token = `fbh_${cryptoRandom(24)}`;
  const entry = {
    id: cryptoRandom(8),
    token,
    label,
    createdAt: now,
    expiresAt: now + days * 24 * 60 * 60 * 1000,
    revoked: false,
    lastUsedAt: null
  };
  db.tokens.push(entry);
  writeDb(db);
  return entry;
}

export function revokeToken(id) {
  const db = readDb();
  const entry = db.tokens.find((t) => t.id === id);
  if (!entry) return null;
  entry.revoked = true;
  writeDb(db);
  return entry;
}

export function deleteToken(id) {
  const db = readDb();
  const idx = db.tokens.findIndex((t) => t.id === id);
  if (idx === -1) return null;
  const entry = db.tokens[idx];
  const inactive = entry.revoked || Date.now() > entry.expiresAt;
  if (!inactive) return null;
  db.tokens.splice(idx, 1);
  writeDb(db);
  return entry;
}

export function clearRevokedTokens() {
  const db = readDb();
  const before = db.tokens.length;
  db.tokens = db.tokens.filter((t) => !t.revoked);
  writeDb(db);
  return { removed: before - db.tokens.length };
}

export function touchToken(raw) {
  const db = readDb();
  const entry = db.tokens.find((t) => t.token === raw);
  if (!entry) return null;
  entry.lastUsedAt = Date.now();
  writeDb(db);
  return entry;
}

function cryptoRandom(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function validateToken(raw) {
  const entry = findToken(raw);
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
