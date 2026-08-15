# FB Interaction Helper (Manifest V3)

Educational Chrome extension that demonstrates:

1. **Auto-Like** — finds Like controls via accessible names / roles and clicks them (plain 👍 only)
2. **Auto-Comment** — fills comment composers and submits with Enter (with button fallback)
3. **Keep Online** — alarm-driven soft activity to keep a Facebook tab warm
4. **Auto Refresh** — reloads the feed on a timer, and as soon as no fresh posts are left
5. **Seat-limited API license** — admin-issued tokens with a time limit and a device limit

## Auto Refresh

Enable **Auto Refresh** in the popup and set the interval (default 15 minutes).

Reloads happen in three cases:

- the interval alarm fires
- the feed stops yielding new posts (6 missed like/comment turns in a row)
- you press **Refresh now**

Before every reload the content script stops its loop and drops any comment draft,
otherwise Facebook blocks unload with the *“Leave page?”* dialog. A tab that is
mid-comment is skipped and retried on the next round, and feed-exhausted reloads are
rate-limited to one per 90 seconds.

## License system (time + seat limited tokens)

The extension is **locked** until a valid API token is connected. Each token has
two independent limits the admin sets when generating it:

| Limit | Field | Meaning |
|-------|-------|---------|
| Time | **Days** | Token stops working when the window ends |
| Users | **Users** | How many devices may activate that one token |

### Admin flow

```bash
cd server
cp .env.example .env   # set ADMIN_SECRET and TOKEN_SECRET
npm install
npm start
```

Open `http://localhost:3847/admin/` → set **Days** + **Users** → generate a token →
share `fbh_...` with the user.

The tokens table shows live seat usage (`used/max`). Edit the number inline to
resize a plan, press **Free** to release devices when a user reinstalls or
changes computer, or **Revoke** to kill the token immediately.

### User flow

1. Open the extension popup
2. Paste the server URL + token → **Connect**
3. The extension claims one seat for this browser profile and unlocks
4. On expiry, revoke, or seat conflict → auto logout, automation stops

### What stops a shared token

- Each install generates a random `deviceId` and sends it on every check
- The server binds devices to the token up to its **Users** limit
- Extra people get `seat-limit` and stay locked out until the admin frees a seat
- The allowance is signed into the token, so losing the token store cannot turn a
  1-user token into an unlimited one
- If the license server is unreachable for more than **72 hours**, the extension
  disables automation itself — blocking the server does not extend a token

See `server/README.md` for API details and `cd server && npm test` for the
license test suite.  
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
