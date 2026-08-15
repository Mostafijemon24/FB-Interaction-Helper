import cors from "cors";
import crypto from "crypto";
import dotenv from "dotenv";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import {
  authorizeToken,
  clearRevokedTokens,
  createToken,
  DEFAULT_MAX_DEVICES,
  deleteToken,
  importTokens,
  listTokens,
  releaseDevice,
  revokeToken,
  setTokenLimit,
  storageInfo,
  tokenCount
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
const ADMIN_COOKIE_DAYS = Math.max(TOKEN_DAYS, 30);

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: "2mb" }));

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
  const secure = process.env.NODE_ENV === "production" || process.env.RENDER ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `fbh_admin=${adminSessionValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ADMIN_COOKIE_DAYS * 24 * 3600}${secure}`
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

async function serializeTokens() {
  const tokens = await listTokens();
  return tokens.map((t) => ({
    id: t.id,
    token: t.token,
    label: t.label,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revoked: t.revoked,
    lastUsedAt: t.lastUsedAt,
    maxDevices: t.maxDevices,
    devices: t.devices.map((d) => ({
      id: d.id,
      firstSeenAt: d.firstSeenAt,
      lastSeenAt: d.lastSeenAt,
      agent: d.agent || ""
    })),
    status: t.revoked ? "revoked" : Date.now() > t.expiresAt ? "expired" : "active"
  }));
}

/** One device = one seat. Sent by the extension on activate and re-check. */
function deviceFrom(req) {
  return {
    deviceId: String(req.body?.deviceId || "").trim(),
    agent: String(req.body?.agent || req.headers["user-agent"] || "").trim()
  };
}

async function handleAuth(req, res) {
  const token = String(req.body?.token || "").trim();
  const result = await authorizeToken(token, deviceFrom(req));
  if (!result.valid) {
    return res.status(401).json(result);
  }
  res.json(result);
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const adminIndexPath = path.join(__dirname, "public", "admin", "index.html");
app.get("/admin", (_req, res) => res.sendFile(adminIndexPath));
app.get("/admin/", (_req, res) => res.sendFile(adminIndexPath));
app.use("/admin", express.static(path.join(__dirname, "public", "admin")));

app.get(
  "/api/health",
  asyncHandler(async (_req, res) => {
    const store = storageInfo();
    let tokens = { total: 0, active: 0 };
    try {
      tokens = await tokenCount();
    } catch (err) {
      console.error("[health] tokenCount failed", err.message);
    }
    res.json({
      ok: true,
      tokenDays: TOKEN_DAYS,
      maxDevices: DEFAULT_MAX_DEVICES,
      appName: APP_NAME,
      storage: store,
      tokens
    });
  })
);

app.post("/admin/api/session", (req, res) => {
  if (grantAdminIfKey(req, res) || isAdminAuthed(req)) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: "Invalid admin key" });
});

app.get(
  "/admin/api/meta",
  requireAdminPanel,
  asyncHandler(async (_req, res) => {
    res.json({
      appName: APP_NAME,
      subtitle: APP_SUBTITLE,
      tokenDays: TOKEN_DAYS,
      maxDevices: DEFAULT_MAX_DEVICES,
      storage: storageInfo()
    });
  })
);

app.get(
  "/admin/api/tokens",
  requireAdminPanel,
  asyncHandler(async (_req, res) => {
    res.json({ tokens: await serializeTokens(), storage: storageInfo() });
  })
);

app.post(
  "/admin/api/tokens",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const label = String(req.body?.label || "").trim();
    const days = Math.max(1, Number(req.body?.days) || TOKEN_DAYS);
    const maxDevices = Number(req.body?.maxDevices) || DEFAULT_MAX_DEVICES;
    const entry = await createToken({ label, days, maxDevices });
    res.json({
      id: entry.id,
      token: entry.token,
      label: entry.label,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      maxDevices: entry.maxDevices,
      days
    });
  })
);

app.patch(
  "/admin/api/tokens/:id/limit",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const entry = await setTokenLimit(req.params.id, req.body?.maxDevices);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({
      ok: true,
      id: entry.id,
      maxDevices: entry.maxDevices,
      devices: entry.devices.length
    });
  })
);

app.delete(
  "/admin/api/tokens/:id/devices",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const deviceId = String(req.query?.deviceId || "").trim();
    const entry = await releaseDevice(req.params.id, deviceId);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({ ok: true, id: entry.id, devices: entry.devices.length });
  })
);

app.post(
  "/admin/api/tokens/import",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const tokens = Array.isArray(req.body?.tokens) ? req.body.tokens : [];
    const result = await importTokens(tokens);
    res.json(result);
  })
);

app.delete(
  "/admin/api/tokens/:id",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const entry = await revokeToken(req.params.id);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({ ok: true, id: entry.id });
  })
);

app.delete(
  "/admin/api/tokens/:id/remove",
  requireAdminPanel,
  asyncHandler(async (req, res) => {
    const entry = await deleteToken(req.params.id);
    if (!entry) {
      return res.status(400).json({
        error: "Only revoked or expired tokens can be cleared"
      });
    }
    res.json({ ok: true, id: entry.id });
  })
);

app.delete(
  "/admin/api/tokens/revoked/all",
  requireAdminPanel,
  asyncHandler(async (_req, res) => {
    const result = await clearRevokedTokens();
    res.json({ ok: true, removed: result.removed });
  })
);

app.post(
  "/api/admin/tokens",
  requireAdminHeader,
  asyncHandler(async (req, res) => {
    const label = String(req.body?.label || "").trim();
    const days = Math.max(1, Number(req.body?.days) || TOKEN_DAYS);
    const maxDevices = Number(req.body?.maxDevices) || DEFAULT_MAX_DEVICES;
    const entry = await createToken({ label, days, maxDevices });
    res.json({
      id: entry.id,
      token: entry.token,
      label: entry.label,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      maxDevices: entry.maxDevices,
      days
    });
  })
);

app.patch(
  "/api/admin/tokens/:id/limit",
  requireAdminHeader,
  asyncHandler(async (req, res) => {
    const entry = await setTokenLimit(req.params.id, req.body?.maxDevices);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({ ok: true, id: entry.id, maxDevices: entry.maxDevices });
  })
);

app.delete(
  "/api/admin/tokens/:id/devices",
  requireAdminHeader,
  asyncHandler(async (req, res) => {
    const deviceId = String(req.query?.deviceId || "").trim();
    const entry = await releaseDevice(req.params.id, deviceId);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({ ok: true, id: entry.id, devices: entry.devices.length });
  })
);

app.get(
  "/api/admin/tokens",
  requireAdminHeader,
  asyncHandler(async (_req, res) => {
    res.json({ tokens: await serializeTokens(), storage: storageInfo() });
  })
);

app.delete(
  "/api/admin/tokens/:id",
  requireAdminHeader,
  asyncHandler(async (req, res) => {
    const entry = await revokeToken(req.params.id);
    if (!entry) return res.status(404).json({ error: "Token not found" });
    res.json({ ok: true, id: entry.id });
  })
);

app.post("/api/auth/activate", asyncHandler(handleAuth));
app.post("/api/auth/validate", asyncHandler(handleAuth));

app.use((err, _req, res, _next) => {
  console.error("[server]", err);
  res.status(500).json({ error: err?.message || "Server error" });
});

// Tests import the app and bind their own port.
if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    const store = storageInfo();
    console.log(`License API running on http://localhost:${PORT}`);
    console.log(`Admin panel: http://localhost:${PORT}/admin/?key=YOUR_ADMIN_SECRET`);
    console.log(`Token storage: ${store.backend} (${store.durable ? "durable" : "ephemeral file — set Upstash for Render free"})`);
  });
}

export { app };
