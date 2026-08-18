/**
 * Service worker: license gate + settings + keep-alive.
 */
const DEFAULT_LICENSE_API_URL = "https://fb-interaction-helper.onrender.com";

const DEFAULTS = {
  autoLike: false,
  autoComment: false,
  autoScroll: false,
  keepOnline: false,
  autoRefresh: false,
  refreshMinutes: 15,
  commentText: "Nice!",
  likeDelayMs: [3500, 7000],
  commentDelayMs: [3500, 7000],
  actionDelayMs: [3500, 7000],
  scrollSpeed: 4,
  scrollDelayMs: [1400, 2800],
  scrollAmountPx: [550, 1100],
  scrollsBeforeAction: [2, 3],
  likeChance: 1,
  commentChance: 1,
  keepAliveMinutes: 8
};

const LICENSE_KEY = "license";
const API_URL_KEY = "licenseApiUrl";
const DEVICE_KEY = "deviceId";

/**
 * How long automation may keep running while the license server is unreachable.
 * Without this, blocking the server would turn a timed token into a permanent one.
 */
const OFFLINE_GRACE_MS = 72 * 60 * 60 * 1000;

/** Server verdicts that mean "stop now", as opposed to a temporary outage. */
const FATAL_LICENSE_REASONS = new Set([
  "invalid",
  "revoked",
  "expired",
  "seat-limit",
  "device-required"
]);

const FB_TAB_URLS = [
  "https://www.facebook.com/*",
  "https://web.facebook.com/*",
  "https://m.facebook.com/*"
];

const KEEP_ALIVE_ALARM = "fb-keep-alive";
const AUTO_REFRESH_ALARM = "fb-auto-refresh";
const LICENSE_ALARM = "fb-license-check";

/** Floor between feed-exhausted reloads so a dry feed cannot loop reloads. */
const MIN_REFRESH_GAP_MS = 90 * 1000;

function facebookTabs() {
  return chrome.tabs.query({ url: FB_TAB_URLS });
}

async function getApiUrl() {
  const data = await chrome.storage.local.get(API_URL_KEY);
  const url = String(data[API_URL_KEY] || DEFAULT_LICENSE_API_URL).trim().replace(/\/$/, "");
  return url || DEFAULT_LICENSE_API_URL;
}

async function setApiUrl(url) {
  const clean = String(url || "").trim().replace(/\/$/, "");
  await chrome.storage.local.set({ [API_URL_KEY]: clean || DEFAULT_LICENSE_API_URL });
  return getApiUrl();
}

/** Stable per-install id — one browser profile takes exactly one seat. */
async function getDeviceId() {
  const data = await chrome.storage.local.get(DEVICE_KEY);
  const existing = String(data[DEVICE_KEY] || "").trim();
  if (existing) return existing;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ [DEVICE_KEY]: id });
  return id;
}

async function getStoredLicense() {
  const data = await chrome.storage.local.get(LICENSE_KEY);
  return data[LICENSE_KEY] || null;
}

async function saveLicense(license) {
  await chrome.storage.local.set({ [LICENSE_KEY]: license });
}

async function clearLicense() {
  await chrome.storage.local.remove(LICENSE_KEY);
}

function isExpiredLocally(license) {
  return !license?.expiresAt || Date.now() >= license.expiresAt;
}

async function disableAutomation() {
  await chrome.storage.sync.set({
    autoLike: false,
    autoComment: false,
    autoScroll: false,
    keepOnline: false,
    autoRefresh: false
  });
  await chrome.alarms.clear(KEEP_ALIVE_ALARM);
  await chrome.alarms.clear(AUTO_REFRESH_ALARM);
  const tabs = await facebookTabs();
  await Promise.all(
    tabs.map((tab) =>
      chrome.tabs.sendMessage(tab.id, { type: "LICENSE_REVOKED" }).catch(() => {})
    )
  );
}

async function apiRequest(path, body, timeoutMs = 45000) {
  const base = await getApiUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      const timeoutErr = new Error("License server timeout");
      timeoutErr.code = "timeout";
      throw timeoutErr;
    }
    const offlineErr = new Error("Cannot reach license server");
    offlineErr.code = "offline";
    throw offlineErr;
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const apiErr = new Error(data.reason || data.error || "License request failed");
    // A 5xx / 429 is the host struggling (Render cold start), not a verdict on
    // the token — treating those as "invalid" used to wipe working licenses.
    const temporary = res.status >= 500 || res.status === 408 || res.status === 429;
    apiErr.code = data.reason || (temporary ? "offline" : "invalid");
    throw apiErr;
  }
  return data;
}

async function activateToken(token) {
  const clean = String(token || "")
    .trim()
    .replace(/[:\s]+$/g, "")
    .replace(/^["']|["']$/g, "");
  const data = await apiRequest("/api/auth/activate", {
    token: clean,
    deviceId: await getDeviceId()
  });
  const license = {
    token,
    expiresAt: data.expiresAt,
    daysLeft: data.daysLeft,
    label: data.label || "",
    seats: data.seats || null,
    activatedAt: Date.now(),
    lastVerifiedAt: Date.now()
  };
  await saveLicense(license);
  return license;
}

async function validateStoredLicense({ forceRemote = false } = {}) {
  const license = await getStoredLicense();
  if (!license?.token) {
    return { valid: false, reason: "missing" };
  }

  if (isExpiredLocally(license)) {
    await clearLicense();
    await disableAutomation();
    return { valid: false, reason: "expired", expiresAt: license.expiresAt };
  }

  if (!forceRemote) {
    // Installs upgraded from an older build have no verification stamp yet, so
    // wait for the first remote check instead of locking them out.
    if (license.lastVerifiedAt && Date.now() - license.lastVerifiedAt > OFFLINE_GRACE_MS) {
      await disableAutomation();
      return { valid: false, reason: "offline-grace", expiresAt: license.expiresAt };
    }
    return {
      valid: true,
      expiresAt: license.expiresAt,
      daysLeft: Math.ceil((license.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
      label: license.label || "",
      seats: license.seats || null
    };
  }

  try {
    const data = await apiRequest("/api/auth/validate", {
      token: license.token,
      deviceId: await getDeviceId()
    });
    const updated = {
      ...license,
      expiresAt: data.expiresAt,
      daysLeft: data.daysLeft,
      label: data.label || license.label,
      seats: data.seats || license.seats || null,
      lastVerifiedAt: Date.now()
    };
    await saveLicense(updated);
    return {
      valid: true,
      expiresAt: updated.expiresAt,
      daysLeft: updated.daysLeft,
      label: updated.label,
      seats: updated.seats
    };
  } catch (err) {
    const code = err?.code || "invalid";
    // Tolerate temporary outages (Render cold start), but not forever.
    if (code === "offline" || code === "timeout") {
      const since = license.lastVerifiedAt || license.activatedAt || 0;
      if (Date.now() - since > OFFLINE_GRACE_MS) {
        await disableAutomation();
        return { valid: false, reason: "offline-grace", expiresAt: license.expiresAt };
      }
      return {
        valid: true,
        expiresAt: license.expiresAt,
        daysLeft: Math.ceil((license.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
        label: license.label || "",
        seats: license.seats || null,
        offline: true
      };
    }
    // Only wipe on definitive server rejection.
    if (FATAL_LICENSE_REASONS.has(code)) {
      await clearLicense();
      await disableAutomation();
    }
    return { valid: false, reason: code };
  }
}

async function logoutLicense() {
  await clearLicense();
  await disableAutomation();
  return { ok: true };
}

async function syncKeepAliveAlarm() {
  const license = await validateStoredLicense();
  if (!license.valid) {
    await chrome.alarms.clear(KEEP_ALIVE_ALARM);
    return;
  }

  const { keepOnline, keepAliveMinutes } = await chrome.storage.sync.get([
    "keepOnline",
    "keepAliveMinutes"
  ]);

  await chrome.alarms.clear(KEEP_ALIVE_ALARM);
  if (!keepOnline) return;

  const period = Math.max(1, Number(keepAliveMinutes) || DEFAULTS.keepAliveMinutes);
  chrome.alarms.create(KEEP_ALIVE_ALARM, {
    delayInMinutes: 1,
    periodInMinutes: period
  });
}

async function syncAutoRefreshAlarm() {
  const license = await validateStoredLicense();
  if (!license.valid) {
    await chrome.alarms.clear(AUTO_REFRESH_ALARM);
    return;
  }

  const { autoRefresh, refreshMinutes } = await chrome.storage.sync.get([
    "autoRefresh",
    "refreshMinutes"
  ]);

  await chrome.alarms.clear(AUTO_REFRESH_ALARM);
  if (!autoRefresh) return;

  const period = Math.max(1, Number(refreshMinutes) || DEFAULTS.refreshMinutes);
  chrome.alarms.create(AUTO_REFRESH_ALARM, {
    delayInMinutes: period,
    periodInMinutes: period
  });
}

async function syncAlarms() {
  await syncKeepAliveAlarm();
  await syncAutoRefreshAlarm();
  chrome.alarms.create(LICENSE_ALARM, { periodInMinutes: 60 });
}

/**
 * Reload a Facebook tab safely: the content script first stops its loop and
 * drops any comment draft, otherwise Facebook blocks unload with "Leave page?".
 */
async function refreshTab(tabId) {
  try {
    const prep = await chrome.tabs.sendMessage(tabId, { type: "PREPARE_REFRESH" });
    // Mid-comment: skip this round instead of losing the action.
    if (prep && prep.ok === false) return { ok: false, reason: prep.reason || "busy" };
  } catch {
    // Content script gone (crashed / stale) — reloading is exactly the cure.
  }

  try {
    await chrome.tabs.reload(tabId, { bypassCache: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
}

async function refreshFacebookTabs() {
  const tabs = await facebookTabs();
  if (!tabs.length) return { ok: false, reason: "no-tab" };

  let refreshed = 0;
  for (const tab of tabs) {
    const res = await refreshTab(tab.id);
    if (res.ok) refreshed += 1;
  }
  await chrome.storage.local.set({ lastRefreshAt: Date.now() });
  return { ok: refreshed > 0, refreshed };
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.sync.get(null);
  await chrome.storage.sync.set({ ...DEFAULTS, ...current });
  // Reaction picking was removed — Like is the only reaction now.
  await chrome.storage.sync.remove("reactions");
  await validateStoredLicense({ forceRemote: true });
  await syncAlarms();
});

// Alarms are dropped when the browser restarts without the worker running.
chrome.runtime.onStartup.addListener(() => {
  syncAlarms().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  if (changes.keepOnline || changes.keepAliveMinutes) {
    syncKeepAliveAlarm();
  }
  if (changes.autoRefresh || changes.refreshMinutes) {
    syncAutoRefreshAlarm();
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === LICENSE_ALARM) {
    await validateStoredLicense({ forceRemote: true });
    return;
  }

  if (alarm.name === AUTO_REFRESH_ALARM) {
    const license = await validateStoredLicense();
    if (!license.valid) return;
    const { autoRefresh } = await chrome.storage.sync.get("autoRefresh");
    if (!autoRefresh) {
      await chrome.alarms.clear(AUTO_REFRESH_ALARM);
      return;
    }
    await refreshFacebookTabs();
    return;
  }

  if (alarm.name !== KEEP_ALIVE_ALARM) return;

  const license = await validateStoredLicense();
  if (!license.valid) return;

  const { keepOnline } = await chrome.storage.sync.get("keepOnline");
  if (!keepOnline) return;

  const tabs = await facebookTabs();

  if (tabs.length === 0) {
    await chrome.tabs.create({
      url: "https://www.facebook.com/me",
      active: false
    });
    return;
  }

  for (const tab of tabs.slice(0, 2)) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "KEEP_ALIVE_TICK" });
    } catch {
      try {
        await chrome.tabs.reload(tab.id);
      } catch {
        // Tab closed.
      }
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  // Always answer: a missing sendResponse leaves the content script waiting.
  if (message?.type === "GET_SETTINGS") {
    (async () => {
      try {
        const license = await validateStoredLicense();
        const settings = await chrome.storage.sync.get(null);
        sendResponse({ ...settings, license });
      } catch (err) {
        sendResponse({ error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message?.type === "CHECK_LICENSE") {
    validateStoredLicense()
      .then(sendResponse)
      .catch((err) => sendResponse({ valid: false, reason: "check-failed", error: String(err?.message || err) }));
    return true;
  }

  if (message?.type === "ACTIVATE_LICENSE") {
    (async () => {
      if (message.apiUrl) await setApiUrl(message.apiUrl);
      try {
        const license = await activateToken(String(message.token || "").trim());
        sendResponse({
          valid: true,
          expiresAt: license.expiresAt,
          daysLeft: license.daysLeft,
          label: license.label
        });
      } catch (err) {
        sendResponse({ valid: false, reason: err.code || err.message });
      }
    })();
    return true;
  }

  if (message?.type === "SAVE_LICENSE") {
    (async () => {
      if (message.apiUrl) await setApiUrl(message.apiUrl);
      await saveLicense({
        token: String(message.token || "").trim(),
        expiresAt: message.expiresAt,
        daysLeft: message.daysLeft,
        label: message.label || "",
        activatedAt: Date.now()
      });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message?.type === "LOGOUT_LICENSE") {
    logoutLicense().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === "REFRESH_LICENSE") {
    validateStoredLicense({ forceRemote: true }).then(sendResponse);
    return true;
  }

  // Content script asks for this when the feed stops yielding new posts.
  if (message?.type === "REQUEST_REFRESH") {
    (async () => {
      const license = await validateStoredLicense();
      if (!license.valid) {
        sendResponse({ ok: false, reason: "license" });
        return;
      }
      const { autoRefresh } = await chrome.storage.sync.get("autoRefresh");
      if (!autoRefresh) {
        sendResponse({ ok: false, reason: "disabled" });
        return;
      }
      // The page loses its own cooldown on every reload, so gate it here.
      const { lastRefreshAt = 0 } = await chrome.storage.local.get("lastRefreshAt");
      if (Date.now() - lastRefreshAt < MIN_REFRESH_GAP_MS) {
        sendResponse({ ok: false, reason: "cooldown" });
        return;
      }
      const tabId = _sender?.tab?.id;
      if (tabId) {
        await chrome.storage.local.set({ lastRefreshAt: Date.now() });
        await chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
        sendResponse({ ok: true });
        return;
      }
      sendResponse(await refreshFacebookTabs());
    })();
    return true;
  }

  if (message?.type === "REFRESH_TABS_NOW") {
    refreshFacebookTabs().then(sendResponse);
    return true;
  }

  if (message?.type === "GET_DEVICE_ID") {
    getDeviceId().then((deviceId) => sendResponse({ deviceId }));
    return true;
  }

  if (message?.type === "GET_API_URL") {
    getApiUrl().then((apiUrl) => sendResponse({ apiUrl }));
    return true;
  }

  if (message?.type === "SET_API_URL") {
    setApiUrl(message.apiUrl).then((apiUrl) => sendResponse({ apiUrl }));
    return true;
  }

  if (message?.type === "FILL_COMMENT_MAIN") {
    (async () => {
      const tabId = _sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false, reason: "no-tab" });
        return;
      }
      const text = String(message.text || "");
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          files: ["feed-overlay.js", "page-comment.js"]
        });
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: (value) => {
            try {
              return window.__fbhFillComment
                ? window.__fbhFillComment(value)
                : { ok: false, reason: "bridge-missing" };
            } catch (err) {
              return { ok: false, reason: String(err?.message || err) };
            }
          },
          args: [text]
        });
        sendResponse(result || { ok: false, reason: "no-result" });
      } catch (err) {
        sendResponse({ ok: false, reason: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message?.type === "CLEAR_COMMENT_DRAFT_MAIN") {
    (async () => {
      const tabId = _sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false, reason: "no-tab" });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          files: ["feed-overlay.js", "page-comment.js"]
        });
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => {
            try {
              return window.__fbhClearCommentDraft
                ? window.__fbhClearCommentDraft()
                : { ok: false, reason: "bridge-missing" };
            } catch (err) {
              return { ok: false, reason: String(err?.message || err) };
            }
          }
        });
        sendResponse(result || { ok: false });
      } catch (err) {
        sendResponse({ ok: false, reason: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message?.type === "FIND_CLICK_MAIN") {
    (async () => {
      const tabId = _sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false, reason: "no-tab" });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          files: ["feed-overlay.js", "page-actions.js"]
        });
        const action = message.action === "comment" ? "comment" : "like";
        const excludeIds = Array.isArray(message.excludeIds) ? message.excludeIds : [];
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: (actionName, excluded) => {
            try {
              return window.__fbhFindClick
                ? window.__fbhFindClick(actionName, excluded)
                : { ok: false, reason: "bridge-missing" };
            } catch (err) {
              return { ok: false, reason: String(err?.message || err) };
            }
          },
          args: [action, excludeIds]
        });
        sendResponse(result || { ok: false, reason: "no-result" });
      } catch (err) {
        sendResponse({ ok: false, reason: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (message?.type === "PROBE_MAIN") {
    (async () => {
      const tabId = _sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false, reason: "no-tab" });
        return;
      }
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          files: ["feed-overlay.js", "page-actions.js"]
        });
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => {
            try {
              return window.__fbhProbe ? window.__fbhProbe() : { error: "bridge-missing" };
            } catch (err) {
              return { error: String(err?.message || err) };
            }
          }
        });
        sendResponse(result || {});
      } catch (err) {
        sendResponse({ error: String(err?.message || err) });
      }
    })();
    return true;
  }

  return false;
});
