# FB Helper License API

Simple Node.js API for 30-day extension tokens.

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
3. Click **Generate token**
4. Copy the `fbh_...` token and send it to the user

Tokens expire after **30 days** by default (`TOKEN_DAYS` in `.env`).
They stay active until expiry or **Revoke** — not cleared by browser close.

### Persistent storage (Render free)

Set these in Render Environment (free Redis from [Upstash](https://console.upstash.com)):

- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

Without them, tokens are signed (still validate after restart) and the admin UI keeps a browser backup, but the server file list can disappear on Render free restarts.

## API endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/health` | — | Health check |
| POST | `/api/admin/tokens` | `X-Admin-Secret` | Create token |
| GET | `/api/admin/tokens` | `X-Admin-Secret` | List tokens |
| DELETE | `/api/admin/tokens/:id` | `X-Admin-Secret` | Revoke token |
| POST | `/api/auth/activate` | — | User activates extension |
| POST | `/api/auth/validate` | — | Re-check token |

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
