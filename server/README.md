# FB Helper License API

Node.js API for time-limited, seat-limited extension tokens.

## Setup

```bash
cd server
cp .env.example .env
# Edit ADMIN_SECRET in .env
npm install
npm start
```

- API: `http://localhost:3847`
- Admin panel: `http://localhost:3847/admin/`

## Admin: generate token

1. Open the admin panel
2. Enter the same `ADMIN_SECRET` from `.env`
3. Set **Days** (lifetime) and **Users** (how many devices may use it)
4. Click **Generate token**
5. Copy the `fbh_...` token and send it to the user

Tokens expire after **30 days** by default (`TOKEN_DAYS` in `.env`).
They stay active until expiry or **Revoke** — not cleared by browser close.

## Seats: one token, a controlled number of users

Every token carries a seat count (`TOKEN_MAX_DEVICES`, default **1**). The
extension sends a random per-install `deviceId`, and the server binds it to the
token on first use:

- a bound device may re-check as often as it likes
- a new device is accepted only while free seats remain
- beyond that the server answers `401 { reason: "seat-limit", seats }`, so a
  leaked token cannot be passed around to unlimited people

In the tokens table each row shows `used/max` and an editable number input.
Change the number to resize the plan at any time; **Free** releases the bound
devices so a user can reconnect after reinstalling or switching machines.
Shrinking a limit keeps the oldest devices and drops the newest.

Seats survive a wiped token store: the allowance is signed into the token
itself, so a Render free restart cannot silently turn a 1-user token into an
unlimited one.

### Revoke and Clear are permanent

**Revoke** kills a token immediately. **Clear** then removes the row from the
list. Because tokens are self-signed, deleting the row used to be enough for the
next check to rebuild it as active again — so the server now keeps a small list
of revoked ids until each token's own expiry date. A cleared token stays dead,
and restoring an old admin browser backup cannot bring it back.

### Time limits are enforced on both sides

- **Server** — rejects with `expired` the moment `expiresAt` passes
- **Extension** — stops automation on its own copy of the expiry, and refuses to
  keep running if the license server has been unreachable for more than
  **72 hours**, so blocking the server cannot extend a token forever

## Tests

```bash
npm test
```

Covers seat binding, seat limits, limit changes, seat release, expiry,
revocation, missing device id, forged tokens, and store loss.

### Persistent storage (Render free)

Set these in Render Environment (free Redis from [Upstash](https://console.upstash.com)):

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

Without them, tokens are signed (still validate after restart) and the admin UI keeps a browser backup, but the server file list can disappear on Render free restarts.

## API endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/health` | — | Health check |
| POST | `/api/admin/tokens` | `X-Admin-Secret` | Create token (`label`, `days`, `maxDevices`) |
| GET | `/api/admin/tokens` | `X-Admin-Secret` | List tokens with seats + devices |
| PATCH | `/api/admin/tokens/:id/limit` | `X-Admin-Secret` | Change seat count (`maxDevices`) |
| DELETE | `/api/admin/tokens/:id/devices` | `X-Admin-Secret` | Release seats (`?deviceId=` for one) |
| DELETE | `/api/admin/tokens/:id` | `X-Admin-Secret` | Revoke token |
| POST | `/api/auth/activate` | — | Claim a seat (`token`, `deviceId`) |
| POST | `/api/auth/validate` | — | Re-check token (`token`, `deviceId`) |

Auth responses return `{ valid, expiresAt, daysLeft, label, seats: { used, max } }`,
or `401` with `reason` = `invalid` · `revoked` · `expired` · `seat-limit` ·
`device-required`.

## Production

### Cloud (recommended) — no Terminal after deploy

See **[CLOUD_DEPLOY.md](../CLOUD_DEPLOY.md)** for Render steps.

After deploy:

1. Open `https://YOUR-APP.onrender.com/admin/`
2. Enter `ADMIN_SECRET`
3. Click **Generate token** → send `fbh_...` to users

### Extension config

Users paste the Render URL + token in the extension popup (License section).

Or set defaults:

1. `config.js` → `DEFAULT_LICENSE_API_URL`
2. `manifest.json` → add your host to `host_permissions` if not `*.onrender.com`
