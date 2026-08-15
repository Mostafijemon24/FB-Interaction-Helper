/**
 * Seat + expiry rules for the license API.
 * Run with: npm test   (uses a throwaway tokens file, never Upstash)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const ADMIN_SECRET = "test-admin-secret";
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fbh-license-"));

process.env.NODE_ENV = "test";
process.env.ADMIN_SECRET = ADMIN_SECRET;
process.env.TOKEN_SECRET = "test-token-secret";
process.env.TOKENS_PATH = path.join(TMP_DIR, "tokens.json");
process.env.TOKEN_MAX_DEVICES = "1";
process.env.PORT = "0";
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

let base = "";
let server;

before(async () => {
  const { app } = await import("./server.js");
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Secret": ADMIN_SECRET
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const createToken = (overrides = {}) =>
  call("POST", "/api/admin/tokens", { label: "test", days: 30, ...overrides });

const auth = (token, deviceId, route = "validate") =>
  call("POST", `/api/auth/${route}`, { token, deviceId });

test("single-seat token locks to the first device", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });

  const first = await auth(created.token, "device-A", "activate");
  assert.equal(first.status, 200);
  assert.equal(first.data.valid, true);
  assert.deepEqual(first.data.seats, { used: 1, max: 1 });

  // Same device re-checking is always fine.
  const again = await auth(created.token, "device-A");
  assert.equal(again.data.valid, true);
  assert.deepEqual(again.data.seats, { used: 1, max: 1 });

  // A second person pasting the same token is rejected.
  const shared = await auth(created.token, "device-B", "activate");
  assert.equal(shared.status, 401);
  assert.equal(shared.data.reason, "seat-limit");
  assert.deepEqual(shared.data.seats, { used: 1, max: 1 });
});

test("multi-seat token admits exactly as many devices as allowed", async () => {
  const { data: created } = await createToken({ maxDevices: 3 });

  for (const id of ["m1", "m2", "m3"]) {
    const res = await auth(created.token, id, "activate");
    assert.equal(res.data.valid, true, `device ${id} should fit`);
  }

  const fourth = await auth(created.token, "m4", "activate");
  assert.equal(fourth.status, 401);
  assert.equal(fourth.data.reason, "seat-limit");
  assert.deepEqual(fourth.data.seats, { used: 3, max: 3 });
});

test("admin can raise the limit and free seats on demand", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });
  await auth(created.token, "old-device", "activate");

  const blocked = await auth(created.token, "new-device");
  assert.equal(blocked.data.reason, "seat-limit");

  // Raising the limit lets the extra user in.
  const raised = await call("PATCH", `/api/admin/tokens/${created.id}/limit`, {
    maxDevices: 2
  });
  assert.equal(raised.data.maxDevices, 2);
  const afterRaise = await auth(created.token, "new-device");
  assert.equal(afterRaise.data.valid, true);
  assert.deepEqual(afterRaise.data.seats, { used: 2, max: 2 });

  // Releasing seats lets a replaced machine reconnect.
  const freed = await call("DELETE", `/api/admin/tokens/${created.id}/devices`);
  assert.equal(freed.data.devices, 0);
  const reconnect = await auth(created.token, "replacement");
  assert.equal(reconnect.data.valid, true);
  assert.deepEqual(reconnect.data.seats, { used: 1, max: 2 });
});

test("shrinking the limit drops the newest devices", async () => {
  const { data: created } = await createToken({ maxDevices: 3 });
  await auth(created.token, "keep-me", "activate");
  await auth(created.token, "drop-me", "activate");

  await call("PATCH", `/api/admin/tokens/${created.id}/limit`, { maxDevices: 1 });

  const kept = await auth(created.token, "keep-me");
  assert.equal(kept.data.valid, true);

  const dropped = await auth(created.token, "drop-me");
  assert.equal(dropped.data.reason, "seat-limit");
});

test("a token expires exactly when its window ends", async () => {
  // days is clamped to >= 1, so write an already-expired record directly.
  const { data: created } = await createToken({ maxDevices: 1 });
  const dbPath = process.env.TOKENS_PATH;
  const db = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  const entry = db.tokens.find((t) => t.id === created.id);
  entry.expiresAt = Date.now() - 1000;
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

  const res = await auth(created.token, "any-device");
  assert.equal(res.status, 401);
  assert.equal(res.data.reason, "expired");
});

test("revoked tokens stop working immediately", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });
  await auth(created.token, "device-1", "activate");

  await call("DELETE", `/api/admin/tokens/${created.id}`);

  const res = await auth(created.token, "device-1");
  assert.equal(res.status, 401);
  assert.equal(res.data.reason, "revoked");
});

test("clearing a revoked token does not hand access back", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });
  await auth(created.token, "device-1", "activate");
  await call("DELETE", `/api/admin/tokens/${created.id}`);

  const cleared = await call("DELETE", `/admin/api/tokens/${created.id}/remove?key=${ADMIN_SECRET}`);
  assert.equal(cleared.status, 200);

  const list = await call("GET", "/api/admin/tokens");
  assert.equal(
    list.data.tokens.some((t) => t.id === created.id),
    false,
    "row should be gone from the list"
  );

  // The user's extension keeps re-checking; the token must stay dead.
  const res = await auth(created.token, "device-1");
  assert.equal(res.status, 401);
  assert.equal(res.data.reason, "revoked");

  const after = await call("GET", "/api/admin/tokens");
  assert.equal(
    after.data.tokens.some((t) => t.id === created.id),
    false,
    "a re-check must not resurrect the row"
  );
});

test("clear all revoked keeps every cleared token banned", async () => {
  const a = (await createToken({ label: "a" })).data;
  const b = (await createToken({ label: "b" })).data;
  await auth(a.token, "d-a", "activate");
  await auth(b.token, "d-b", "activate");
  await call("DELETE", `/api/admin/tokens/${a.id}`);
  await call("DELETE", `/api/admin/tokens/${b.id}`);

  await call("DELETE", `/admin/api/tokens/revoked/all?key=${ADMIN_SECRET}`);

  for (const [token, device] of [
    [a.token, "d-a"],
    [b.token, "d-b"]
  ]) {
    const res = await auth(token, device);
    assert.equal(res.data.reason, "revoked");
  }
});

test("a stale admin backup cannot un-revoke a token", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });
  await call("DELETE", `/api/admin/tokens/${created.id}`);
  await call("DELETE", `/admin/api/tokens/${created.id}/remove?key=${ADMIN_SECRET}`);

  // Browser backup written before the revoke still says revoked: false.
  const imported = await call("POST", `/admin/api/tokens/import?key=${ADMIN_SECRET}`, {
    tokens: [
      {
        id: created.id,
        token: created.token,
        label: "restored",
        createdAt: created.createdAt,
        expiresAt: created.expiresAt,
        revoked: false
      }
    ]
  });
  assert.equal(imported.status, 200);

  const res = await auth(created.token, "any-device");
  assert.equal(res.data.reason, "revoked", "import must not revive a revoked token");
});

test("a client without a device id cannot claim a seat", async () => {
  const { data: created } = await createToken({ maxDevices: 2 });
  const res = await call("POST", "/api/auth/activate", { token: created.token });
  assert.equal(res.status, 401);
  assert.equal(res.data.reason, "device-required");
});

test("garbage and forged tokens are rejected", async () => {
  const bad = await auth("fbh_not-a-real-token", "device-x");
  assert.equal(bad.status, 401);
  assert.equal(bad.data.reason, "invalid");

  const { data: created } = await createToken({ maxDevices: 1 });
  const forged = `${created.token.slice(0, -1)}${created.token.slice(-1) === "a" ? "b" : "a"}`;
  const res = await auth(forged, "device-y");
  assert.equal(res.status, 401);
  assert.equal(res.data.reason, "invalid");
});

test("rejected checks never rewrite the token store", async () => {
  const { data: created } = await createToken({ maxDevices: 1 });
  await auth(created.token, "seat-owner", "activate");

  const dbPath = process.env.TOKENS_PATH;
  const before = fs.readFileSync(dbPath, "utf8");

  await auth("fbh_garbage", "someone");
  await auth(created.token, "gate-crasher");
  await call("POST", "/api/auth/validate", { token: created.token });

  assert.equal(fs.readFileSync(dbPath, "utf8"), before, "no write for rejected checks");
});

test("seat limit survives a wiped store, using the signed token payload", async () => {
  const { data: created } = await createToken({ maxDevices: 2 });
  const dbPath = process.env.TOKENS_PATH;

  // Simulate a Render free restart that loses the token list.
  const db = JSON.parse(fs.readFileSync(dbPath, "utf8"));
  db.tokens = db.tokens.filter((t) => t.id !== created.id);
  fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

  const one = await auth(created.token, "r1");
  const two = await auth(created.token, "r2");
  const three = await auth(created.token, "r3");
  assert.equal(one.data.valid, true);
  assert.equal(two.data.valid, true);
  assert.equal(three.data.reason, "seat-limit", "rebuilt record must keep its 2 seats");
});
