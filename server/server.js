import cors from "cors";
import crypto from "crypto";
import dotenv from "dotenv";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import {
  clearRevokedTokens,
  createToken,
  deleteToken,
  listTokens,
  revokeToken,
  touchToken,
  validateToken
} from "./storage.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3847;
const ADMIN_SECRET = process.env.ADMIN_SECRET || "change-this-admin-secret";
const TOKEN_DAYS = Number(process.env.TOKEN_DAYS) || 30;
const APP_NAME = process.env.APP_NAME || "FB Helper Admin";
const APP_SUBTITLE =
  process.env.APP_SUBTITLE || `Generate ${TOKEN_DAYS}-day API tokens for extension users`;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());

function parseCookies(req) {
  const header = req.headers.cookie || "";
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const i = part.indexOf("=");
        if (i === -1) return [part, ""];
        return [part.slice(0, i), decodeURIComponent(part.slice(i + 1))];
      })
  );
}

function adminSessionValue() {
  return crypto.createHmac("sha256", ADMIN_SECRET).update("fbh-admin-session").digest("hex");
}

function setAdminCookie(res) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `fbh_admin=${adminSessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secure}`
  );
}

function isAdminAuthed(req) {
  return parseCookies(req).fbh_admin === adminSessionValue();
}

function grantAdminIfKey(req, res) {
  const key = String(req.query.key || req.body?.key || "").trim();
  if (key && key === ADMIN_SECRET) {
    setAdminCookie(res);
    return true;
  }
  return false;
}

function requireAdminHeader(req, res, next) {
  const secret = req.headers["x-admin-secret"];
  if (secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: "Unauthorized admin" });
  }
  next();
}

function requireAdminPanel(req, res, next) {
  if (grantAdminIfKey(req, res) || isAdminAuthed(req)) return next();
  return res.status(401).json({
    error: "Admin login required",
    hint: "Open /admin/?key=YOUR_ADMIN_SECRET once and bookmark that link."
  });
}

function serializeTokens() {
  return listTokens().map((t) => ({
    id: t.id,
    token: t.token,
    label: t.label,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revoked: t.revoked,
    lastUsedAt: t.lastUsedAt,
    status: t.revoked ? "revoked" : Date.now() > t.expiresAt ? "expired" : "active"
  }));
}

const adminIndexPath = path.join(__dirname, "public", "admin", "index.html");
app.get("/admin", (_req, res) => res.sendFile(adminIndexPath));
app.get("/admin/", (_req, res) => res.sendFile(adminIndexPath));
app.use("/admin", express.static(path.join(__dirname, "public", "admin")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, tokenDays: TOKEN_DAYS, appName: APP_NAME });
});

app.post("/admin/api/session", (req, res) => {
  if (grantAdminIfKey(req, res) || isAdminAuthed(req)) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: "Invalid admin key" });
});

app.get("/admin/api/meta", requireAdminPanel, (_req, res) => {
  res.json({
    appName: APP_NAME,
    subtitle: APP_SUBTITLE,
    tokenDays: TOKEN_DAYS
  });
});

app.get("/admin/api/tokens", requireAdminPanel, (_req, res) => {
  res.json({ tokens: serializeTokens() });
});

app.post("/admin/api/tokens", requireAdminPanel, (req, res) => {
  const label = String(req.body?.label || "").trim();
  const days = Math.max(1, Number(req.body?.days) || TOKEN_DAYS);
  const entry = createToken({ label, days });
  res.json({
    id: entry.id,
    token: entry.token,
    label: entry.label,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    days
  });
});

app.delete("/admin/api/tokens/:id", requireAdminPanel, (req, res) => {
  const entry = revokeToken(req.params.id);
  if (!entry) return res.status(404).json({ error: "Token not found" });
  res.json({ ok: true, id: entry.id });
});

app.delete("/admin/api/tokens/:id/remove", requireAdminPanel, (req, res) => {
  const entry = deleteToken(req.params.id);
  if (!entry) {
    return res.status(400).json({
      error: "Only revoked or expired tokens can be cleared"
    });
  }
  res.json({ ok: true, id: entry.id });
});

app.delete("/admin/api/tokens/revoked/all", requireAdminPanel, (_req, res) => {
  const result = clearRevokedTokens();
  res.json({ ok: true, removed: result.removed });
});

app.post("/api/admin/tokens", requireAdminHeader, (req, res) => {
  const label = String(req.body?.label || "").trim();
  const days = Math.max(1, Number(req.body?.days) || TOKEN_DAYS);
  const entry = createToken({ label, days });
  res.json({
    id: entry.id,
    token: entry.token,
    label: entry.label,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    days
  });
});

app.get("/api/admin/tokens", requireAdminHeader, (_req, res) => {
  res.json({ tokens: serializeTokens() });
});

app.delete("/api/admin/tokens/:id", requireAdminHeader, (req, res) => {
  const entry = revokeToken(req.params.id);
  if (!entry) return res.status(404).json({ error: "Token not found" });
  res.json({ ok: true, id: entry.id });
});

app.post("/api/auth/activate", (req, res) => {
  const token = String(req.body?.token || "").trim();
  const result = validateToken(token);
  if (!result.valid) {
    return res.status(401).json(result);
  }
  touchToken(token);
  res.json({
    valid: true,
    expiresAt: result.expiresAt,
    daysLeft: result.daysLeft,
    label: result.label
  });
});

app.post("/api/auth/validate", (req, res) => {
  const token = String(req.body?.token || "").trim();
  const result = validateToken(token);
  if (!result.valid) {
    return res.status(401).json(result);
  }
  touchToken(token);
  res.json({
    valid: true,
    expiresAt: result.expiresAt,
    daysLeft: result.daysLeft,
    label: result.label
  });
});

app.listen(PORT, () => {
  console.log(`License API running on http://localhost:${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}/admin/?key=YOUR_ADMIN_SECRET`);
});
