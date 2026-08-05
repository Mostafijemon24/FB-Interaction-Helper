import cors from "cors";
import dotenv from "dotenv";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import {
  createToken,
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
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(cors());
app.use(express.json());
// Serve the admin panel without redirect loops.
const adminIndexPath = path.join(__dirname, "public", "admin", "index.html");
app.get("/admin", (_req, res) => res.sendFile(adminIndexPath));
app.get("/admin/", (_req, res) => res.sendFile(adminIndexPath));
app.use("/admin", express.static(path.join(__dirname, "public", "admin")));

function requireAdmin(req, res, next) {
  const secret = req.headers["x-admin-secret"];
  if (secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: "Unauthorized admin" });
  }
  next();
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, tokenDays: TOKEN_DAYS });
});

app.post("/api/admin/tokens", requireAdmin, (req, res) => {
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

app.get("/api/admin/tokens", requireAdmin, (_req, res) => {
  const tokens = listTokens().map((t) => ({
    id: t.id,
    token: t.token,
    label: t.label,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revoked: t.revoked,
    lastUsedAt: t.lastUsedAt,
    status: t.revoked ? "revoked" : Date.now() > t.expiresAt ? "expired" : "active"
  }));
  res.json({ tokens });
});

app.delete("/api/admin/tokens/:id", requireAdmin, (req, res) => {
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
  console.log(`Admin panel: http://localhost:${PORT}/admin/`);
});
