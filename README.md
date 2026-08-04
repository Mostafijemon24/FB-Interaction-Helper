# FB Interaction Helper (Manifest V3)

Educational Chrome extension that demonstrates:

1. **Auto-Like** — finds Like controls via accessible names / roles and clicks them
2. **Auto-Comment** — fills comment composers and submits with Enter (with button fallback)
3. **Keep Online** — alarm-driven soft activity / refresh to keep a Facebook tab warm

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
6. Click the extension icon → configure → **Save**

## Files

| File | Role |
|------|------|
| `manifest.json` | MV3 permissions, content script, service worker, popup |
| `background.js` | Settings defaults, `chrome.alarms` keep-alive |
| `content.js` | Like / comment DOM logic + human-like delays |
| `popup.html` / `popup.js` / `popup.css` | UI for toggles and delay ranges |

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
