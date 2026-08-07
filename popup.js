const $ = (id) => document.getElementById(id);

const DEFAULT_API_URL = "https://fb-interaction-helper.onrender.com";
const LICENSE_KEY = "license";
const API_URL_KEY = "licenseApiUrl";

/** 1 = slow … 5 = fast */
const SCROLL_SPEED_PRESETS = {
  1: { label: "Slow", delay: [4500, 8000], amount: [250, 450] },
  2: { label: "Calm", delay: [3200, 6000], amount: [350, 650] },
  3: { label: "Normal", delay: [2500, 5500], amount: [400, 900] },
  4: { label: "Fast", delay: [1400, 2800], amount: [550, 1100] },
  5: { label: "Turbo", delay: [700, 1600], amount: [700, 1400] }
};

function clampScrollSpeed(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.min(5, Math.max(1, Math.round(n)));
}

function scrollPreset(level) {
  return SCROLL_SPEED_PRESETS[clampScrollSpeed(level)];
}

function inferScrollSpeed(settings) {
  if (settings?.scrollSpeed != null) return clampScrollSpeed(settings.scrollSpeed);
  const [min = 2500] = settings?.scrollDelayMs || [];
  if (min >= 4000) return 1;
  if (min >= 3000) return 2;
  if (min >= 2000) return 3;
  if (min >= 1200) return 4;
  return 5;
}

const REACTION_OPTIONS = ["like", "love", "care", "haha", "wow", "sad", "angry"];
const REACTION_LABELS = {
  like: "👍 Like",
  love: "❤️ Love",
  care: "🤗 Care",
  haha: "😆 Haha",
  wow: "😮 Wow",
  sad: "😢 Sad",
  angry: "😡 Angry"
};

function selectedReactions() {
  const picked = [...document.querySelectorAll("#reactionGrid input:checked")].map(
    (el) => el.value
  );
  return picked.filter((v) => REACTION_OPTIONS.includes(v));
}

function setSelectedReactions(list) {
  const chosen = Array.isArray(list) && list.length ? list : ["like", "love"];
  for (const input of document.querySelectorAll("#reactionGrid input")) {
    input.checked = chosen.includes(input.value);
  }
  syncReactionHint();
}

function syncReactionHint() {
  const n = selectedReactions().length;
  $("reactionHint").textContent = n ? `${n} selected` : "pick at least 1";
}

function syncScrollSpeedLabel() {
  const level = clampScrollSpeed($("scrollSpeed").value);
  $("scrollSpeed").value = String(level);
  $("scrollSpeedLabel").textContent = scrollPreset(level).label;
}

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

async function getLicense() {
  const data = await chrome.storage.local.get(LICENSE_KEY);
  const license = data[LICENSE_KEY];
  if (!license?.token || !license?.expiresAt) {
    return { valid: false, reason: "missing" };
  }
  if (Date.now() >= license.expiresAt) {
    return { valid: false, reason: "expired", expiresAt: license.expiresAt };
  }
  return {
    valid: true,
    expiresAt: license.expiresAt,
    daysLeft: Math.ceil((license.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
    label: license.label || ""
  };
}

async function saveLocalLicense({ apiUrl, token, expiresAt, daysLeft, label }) {
  await chrome.storage.local.set({
    [API_URL_KEY]: normalizeApiUrl(apiUrl),
    [LICENSE_KEY]: {
      token,
      expiresAt,
      daysLeft,
      label: label || "",
      activatedAt: Date.now()
    }
  });
}

async function clearLocalLicense() {
  await chrome.storage.local.remove(LICENSE_KEY);
  await chrome.storage.sync.set({
    autoLike: false,
    autoComment: false,
    autoScroll: false,
    keepOnline: false
  });
  chrome.runtime.sendMessage({ type: "LOGOUT_LICENSE" }).catch(() => {});
}

function setStatus(text, type = "ok") {
  for (const id of ["authStatus", "status"]) {
    const el = $(id);
    if (!el) continue;
    el.textContent = text || "";
    el.className = text ? `status ${type === "ok" ? "ok" : "bad"}` : "status";
  }
}

function sanitizeToken(raw) {
  return String(raw || "")
    .trim()
    .replace(/[:\s]+$/g, "")
    .replace(/^["']|["']$/g, "");
}

async function wakeServer(apiUrl) {
  const res = await fetch(`${apiUrl}/api/health`, {
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error("License server not ready");
}

async function activateOnServer(apiUrl, token) {
  const res = await fetch(`${apiUrl}/api/auth/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(30000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { valid: false, reason: data.reason || data.error || "invalid" };
  }
  return {
    valid: true,
    expiresAt: data.expiresAt,
    daysLeft: data.daysLeft,
    label: data.label || ""
  };
}

function normalizeApiUrl(raw) {
  return String(raw || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/admin\/?$/i, "");
}

function setLocked(reason) {
  $("appPanel").hidden = true;
  $("appPanel").removeAttribute("disabled");
  $("licenseBadge").textContent = "Locked";
  $("licenseBadge").className = "badge warn";
  $("licenseInfo").textContent =
    reason === "expired"
      ? "Plan expired. Enter a new 30-day token to continue."
      : "Enter your 30-day API token to unlock automation.";
  $("licenseForm").hidden = false;
  $("licenseConnected").hidden = true;
  $("apiToken").value = "";
  $("apiToken").disabled = false;
  if ($("apiUrl")) $("apiUrl").disabled = false;
}

function setActive(license) {
  $("appPanel").hidden = false;
  $("appPanel").removeAttribute("disabled");
  $("licenseBadge").textContent = `${license.daysLeft}d left`;
  $("licenseBadge").className = "badge ok";
  $("licenseInfo").textContent = `Active until ${fmtDate(license.expiresAt)}${
    license.label ? ` · ${license.label}` : ""
  }`;
  $("licenseForm").hidden = true;
  $("licenseConnected").hidden = false;
}

async function refreshLicenseUi() {
  const license = await getLicense();
  if (license.valid) {
    setActive(license);
  } else {
    setLocked(license.reason);
  }
}

async function ensureHostPermission(apiUrl) {
  try {
    const origin = new URL(apiUrl).origin + "/*";
    const has = await chrome.permissions.contains({ origins: [origin] });
    if (has) return true;
    return chrome.permissions.request({ origins: [origin] });
  } catch {
    return false;
  }
}

async function load() {
  const stored = await chrome.storage.local.get(API_URL_KEY);
  $("apiUrl").value = normalizeApiUrl(stored[API_URL_KEY] || DEFAULT_API_URL);
  await refreshLicenseUi();
  const s = await chrome.storage.sync.get(null);
  $("autoLike").checked = !!s.autoLike;
  $("autoComment").checked = !!s.autoComment;
  $("autoScroll").checked = !!s.autoScroll;
  $("keepOnline").checked = !!s.keepOnline;
  $("commentText").value = s.commentText || "";
  $("keepAliveMinutes").value = s.keepAliveMinutes ?? 8;

  const [likeMin, likeMax] = s.likeDelayMs || [3500, 7000];
  const [commentMin, commentMax] = s.commentDelayMs || [3500, 7000];
  $("likeMin").value = likeMin;
  $("likeMax").value = likeMax;
  $("commentMin").value = commentMin;
  $("commentMax").value = commentMax;
  $("scrollSpeed").value = String(inferScrollSpeed(s));
  syncScrollSpeedLabel();
  setSelectedReactions(s.reactions || ["like", "love"]);
  await renderActivityLog();
}

async function ensureLicensed() {
  const license = await getLicense();
  if (!license.valid) {
    setStatus("Connect a valid API token first.", "bad");
    return false;
  }
  return true;
}

async function save() {
  if (!(await ensureLicensed())) return;

  const scrollSpeed = clampScrollSpeed($("scrollSpeed").value);
  const scroll = scrollPreset(scrollSpeed);

  const reactions = selectedReactions();
  if (!reactions.length) {
    setStatus("Select at least one reaction.", "bad");
    return;
  }

  const likeDelayMs = [
    Math.max(1000, Number($("likeMin").value) || 3500),
    Math.max(1000, Number($("likeMax").value) || 7000)
  ];
  const commentDelayMs = [
    Math.max(1000, Number($("commentMin").value) || 3500),
    Math.max(1000, Number($("commentMax").value) || 7000)
  ];
  // Pace after each react/comment — keep in sync so 1:1 cadence stays snappy.
  const actionDelayMs = [
    Math.min(likeDelayMs[0], commentDelayMs[0]),
    Math.min(likeDelayMs[1], commentDelayMs[1])
  ];

  const settings = {
    autoLike: $("autoLike").checked,
    autoComment: $("autoComment").checked,
    autoScroll: $("autoScroll").checked,
    keepOnline: $("keepOnline").checked,
    commentText: $("commentText").value.trim() || "Nice!",
    reactions,
    keepAliveMinutes: Math.max(1, Number($("keepAliveMinutes").value) || 8),
    likeDelayMs,
    commentDelayMs,
    actionDelayMs,
    scrollSpeed,
    scrollDelayMs: scroll.delay,
    scrollAmountPx: scroll.amount,
    scrollsBeforeAction: [2, 3],
    likeChance: 1,
    commentChance: 1
  };

  await chrome.storage.sync.set(settings);

  const tabs = await chrome.tabs.query({
    url: [
      "https://www.facebook.com/*",
      "https://web.facebook.com/*",
      "https://m.facebook.com/*"
    ]
  });

  await Promise.all(
    tabs.map((tab) =>
      chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_UPDATED" }).catch(() => {})
    )
  );

  setStatus(
    "Full auto: scroll 2–3 → react → scroll 2–3 → comment (1:1). Leave facebook.com open.",
    "ok"
  );
}

async function startFullAuto() {
  if (!(await ensureLicensed())) return;
  $("autoLike").checked = true;
  $("autoComment").checked = true;
  $("autoScroll").checked = true;
  // Faster defaults for balanced react/comment cadence.
  $("scrollSpeed").value = "4";
  syncScrollSpeedLabel();
  $("likeMin").value = "3500";
  $("likeMax").value = "7000";
  $("commentMin").value = "3500";
  $("commentMax").value = "7000";
  if (!$("commentText").value.trim()) $("commentText").value = "Nice!";
  if (!selectedReactions().length) setSelectedReactions(["like", "love"]);
  await save();
}

async function runOnce(action) {
  if (!(await ensureLicensed())) return;

  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !/facebook\.com/.test(tab.url || "")) {
    setStatus("Activate a facebook.com tab first.", "bad");
    return;
  }

  try {
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "RUN_ONCE",
      action,
      text: $("commentText").value.trim()
    });
    setStatus(formatRunResult(action, res), res?.ok ? "ok" : "bad");
    if (res?.ok && (action === "like" || action === "comment")) {
      await renderActivityLog();
    }
  } catch {
    setStatus("Reload the Facebook tab, then try again.", "bad");
  }
}

function formatRunResult(action, res) {
  if (!res) return `Could not run ${action}.`;
  if (res.ok) {
    const who = res.author ? ` · ${res.author}` : "";
    const snip = res.snippet ? ` — ${String(res.snippet).slice(0, 60)}` : "";
    if (action === "like") {
      const react = REACTION_LABELS[res.reaction] || res.label || "Like";
      return `✓ ${react}${who}${snip}`;
    }
    if (action === "comment") return `✓ Commented${who}${snip}`;
    return `✓ ${action} done.`;
  }

  switch (res.reason) {
    case "license":
      return "Connect a valid license first.";
    case "context":
      return "Extension was reloaded — refresh the Facebook tab, then try again.";
    case "empty-text":
      return "Write a comment message first.";
    case "type-failed":
      return res.detail
        ? `Comment failed: ${res.detail}`
        : "Comment box opened, but Facebook blocked typing. Reload tab & retry.";
    case "none-visible":
      return `Found ${res.found || 0} ${action} control(s), but none in view — scroll the feed a bit.`;
    case "no-target":
      return res.detail || `No ${action} button found on this page. Stay on Home feed, then retry.`;
    case "composer-missing":
      return res.detail
        ? `Comment failed: ${res.detail}`
        : "Comment button clicked, but composer did not open — scroll to a normal post and retry.";
    case "already-liked":
      return "That post was already reacted this session — try another post.";
    case "already-commented":
      return "That post was already commented this session — try another post.";
    default:
      return `${action} failed (${res.reason || "unknown"}).`;
  }
}

function escapeText(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function renderActivityLog() {
  const list = $("activityList");
  if (!list) return;
  const data = await chrome.storage.local.get("activityLog");
  const entries = Array.isArray(data.activityLog) ? data.activityLog : [];
  if (!entries.length) {
    list.innerHTML = `<p class="activity-empty">No likes/comments yet</p>`;
    return;
  }
  list.innerHTML = entries
    .slice(0, 20)
    .map((item) => {
      const when = new Date(item.at).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
      });
      const tag =
        item.action === "comment"
          ? "Commented"
          : REACTION_LABELS[item.reaction] || "Liked";
      const comment =
        item.action === "comment" && item.commentText
          ? `<div class="activity-comment">💬 ${escapeText(item.commentText)}</div>`
          : "";
      return `<article class="activity-item ${item.action === "comment" ? "comment" : "like"}">
        <div class="activity-meta">
          <span class="tag ${item.action === "comment" ? "comment" : "like"}">${tag}</span>
          <span>${when}</span>
        </div>
        <div class="activity-author">${escapeText(item.author || "Unknown")}</div>
        <div class="activity-snippet">${escapeText(item.snippet || "")}</div>
        ${comment}
      </article>`;
    })
    .join("");
}

async function clearActivityLog() {
  await chrome.storage.local.set({ activityLog: [] });
  await renderActivityLog();
  setStatus("Activity log cleared.", "ok");
}

async function activateToken() {
  const token = sanitizeToken($("apiToken").value);
  const apiUrl = normalizeApiUrl($("apiUrl").value);
  $("apiToken").value = token;
  $("apiUrl").value = apiUrl;

  if (!apiUrl) {
    setStatus("Enter license server URL.", "bad");
    return;
  }
  if (!token || !token.startsWith("fbh_")) {
    setStatus("Paste a valid token starting with fbh_", "bad");
    return;
  }

  $("activate").disabled = true;
  $("activate").textContent = "Connecting…";
  setStatus("Connecting… first time may take up to 60 seconds.", "ok");

  try {
    const allowed = await ensureHostPermission(apiUrl);
    if (!allowed) {
      setStatus("Allow extension permission for the license server.", "bad");
      return;
    }

    setStatus("Waking server… first time may take up to 60 seconds.", "ok");
    await wakeServer(apiUrl);

    setStatus("Verifying token…", "ok");
    const result = await activateOnServer(apiUrl, token);

    if (!result.valid) {
      const msg =
        result.reason === "expired"
          ? "Token expired. Ask admin for a new one."
          : result.reason === "invalid"
            ? "Invalid token. Admin panel থেকে নতুন token generate করুন।"
            : result.reason || "Connection failed.";
      setStatus(msg, "bad");
      return;
    }

    await saveLocalLicense({
      apiUrl,
      token,
      expiresAt: result.expiresAt,
      daysLeft: result.daysLeft,
      label: result.label
    });

    await refreshLicenseUi();
    setStatus(`Connected · valid until ${fmtDate(result.expiresAt)}`, "ok");
  } catch (err) {
    setStatus(String(err.message || err), "bad");
  } finally {
    $("activate").disabled = false;
    $("activate").textContent = "Connect";
  }
}

async function logout() {
  await clearLocalLicense();
  await refreshLicenseUi();
  setStatus("Disconnected. Extension is locked.", "bad");
}

$("save").addEventListener("click", () => {
  save().catch((err) => setStatus(String(err.message || err), "bad"));
});

$("fullAuto").addEventListener("click", () => {
  startFullAuto().catch((err) => setStatus(String(err.message || err), "bad"));
});

$("scrollSpeed").addEventListener("input", syncScrollSpeedLabel);
$("reactionGrid").addEventListener("change", syncReactionHint);

$("likeOnce").addEventListener("click", () => runOnce("like"));
$("commentOnce").addEventListener("click", () => runOnce("comment"));
$("scrollOnce").addEventListener("click", () => runOnce("scroll"));
$("activate").addEventListener("click", () => activateToken());
$("logout").addEventListener("click", () => logout().catch(console.error));
$("clearActivity").addEventListener("click", () =>
  clearActivityLog().catch((err) => setStatus(String(err.message || err), "bad"))
);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.activityLog) {
    renderActivityLog().catch(() => {});
  }
});

load();
