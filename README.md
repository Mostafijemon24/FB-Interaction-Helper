# FB Interaction Helper (Manifest V3)

Educational Chrome extension that demonstrates:

1. **Auto-Like** — finds Like controls via accessible names / roles and clicks them
2. **Auto-Comment** — fills comment composers and submits with Enter (with button fallback)
3. **Keep Online** — alarm-driven soft activity / refresh to keep a Facebook tab warm
4. **30-day API license** — users must connect with an admin-issued token

## License system (30-day tokens)

The extension is **locked** until a valid API token is connected.

### Admin flow

```bash
cd server
cp .env.example .env   # set ADMIN_SECRET
npm install
npm start
```

Open `http://localhost:3847/admin/` → generate a token → share `fbh_...` with the user.

### User flow

1. Open the extension popup
2. Paste the token → **Connect**
3. Automation unlocks until expiry (30 days)
4. After expiry or revoke → auto logout, features stop until a new token is added

See `server/README.md` for API details.  
**Cloud deploy (no Terminal):** see [`CLOUD_DEPLOY.md`](CLOUD_DEPLOY.md) — Render free plan.

## Important warnings

- Automating Facebook likely **violates Facebook’s Terms of Service**. Accounts can be restricted or banned.
- This is for learning MV3 patterns (content scripts, service workers, alarms, storage). Do not use it for spam, harassment, or engagement fraud.
- Facebook’s DOM changes constantly. Selectors will break; that is expected.
- “Keep Online” **cannot guarantee** the green Active status. Presence is controlled by Facebook’s realtime stack; this only reduces idle session drop-off.

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this folder (`Chrome`)
5. Open [facebook.com](https://www.facebook.com) and log in
6. Click the extension icon → **Connect** with your API token → configure → **Save**

## Files

| File | Role |
|------|------|
| `manifest.json` | MV3 permissions, content script, service worker, popup |
| `config.js` | License API base URL |
| `background.js` | License gate, settings, keep-alive alarms |
| `content.js` | Like / comment DOM logic + human-like delays |
| `popup.html` / `popup.js` / `popup.css` | UI for license + toggles |
| `server/` | Admin token API + admin panel |

## Dynamic class names

Facebook uses generated class strings. Prefer:

- `aria-label`, `aria-pressed`
- `role="button"` / `role="textbox"`
- Visible text (“Like”, “Write a comment…”)
- Locale variants if your UI is not English

Avoid CSS selectors like `.x1i10hfl` — they rot quickly.

## Human-like delays

Use random ranges, not fixed intervals:

```js
setTimeout(tick, min + Math.random() * (max - min));
```

Also stagger focus → type → Enter, and avoid acting on every MutationObserver node immediately.

## Debug

1. On a Facebook tab: DevTools → Console (content script logs)
2. `chrome://extensions` → service worker **Inspect** for alarm / keep-alive logs
3. If Like/Comment does nothing, inspect a real button and update the label lists in `content.js`
