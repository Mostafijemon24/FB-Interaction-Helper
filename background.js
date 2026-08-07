/**
 * Service worker: license gate + settings + keep-alive.
 */
const DEFAULT_LICENSE_API_URL = "https://fb-interaction-helper.onrender.com";

const DEFAULTS = {
  autoLike: false,
  autoComment: false,
  autoScroll: false,
  keepOnline: false,
  commentText: "Nice!",
  reactions: ["like", "love"],
  likeDelayMs: [8000, 18000],
  commentDelayMs: [10000, 22000],
  actionDelayMs: [10000, 22000],
  scrollSpeed: 3,
  scrollDelayMs: [2500, 5500],
  scrollAmountPx: [400, 900],
  scrollsBeforeAction: [3, 4],
  likeChance: 1,
  commentChance: 1,
  keepAliveMinutes: 8
};

const LICENSE_KEY = "license";
const API_URL_KEY = "licenseApiUrl";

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
    keepOnline: false
  });
  await chrome.alarms.clear("fb-keep-alive");
  const tabs = await chrome.tabs.query({
    url: [
      "https://www.facebook.com/*",
      "https://web.facebook.com/*",
      "https://m.facebook.com/*"
    ]
  });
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
    apiErr.code = data.reason || "invalid";
    throw apiErr;
  }
  return data;
}

async function activateToken(token) {
  const clean = String(token || "")
    .trim()
    .replace(/[:\s]+$/g, "")
    .replace(/^["']|["']$/g, "");
  const data = await apiRequest("/api/auth/activate", { token: clean });
  const license = {
    token,
    expiresAt: data.expiresAt,
    daysLeft: data.daysLeft,
    label: data.label || "",
    activatedAt: Date.now()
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
    return {
      valid: true,
      expiresAt: license.expiresAt,
      daysLeft: Math.ceil((license.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
      label: license.label || ""
    };
  }

  try {
    const data = await apiRequest("/api/auth/validate", { token: license.token });
    const updated = {
      ...license,
      expiresAt: data.expiresAt,
      daysLeft: data.daysLeft,
      label: data.label || license.label
    };
    await saveLicense(updated);
    return {
      valid: true,
      expiresAt: updated.expiresAt,
      daysLeft: updated.daysLeft,
      label: updated.label
    };
  } catch (err) {
    const code = err?.code || "invalid";
    // Keep local license on temporary network issues (Render cold start, etc.).
    if (code === "offline" || code === "timeout") {
      return {
        valid: true,
        expiresAt: license.expiresAt,
        daysLeft: Math.ceil((license.expiresAt - Date.now()) / (24 * 60 * 60 * 1000)),
        label: license.label || "",
        offline: true
      };
    }
    // Only wipe on definitive server rejection.
    if (code === "invalid" || code === "revoked" || code === "expired") {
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
    await chrome.alarms.clear("fb-keep-alive");
    return;
  }

  const { keepOnline, keepAliveMinutes } = await chrome.storage.sync.get([
    "keepOnline",
    "keepAliveMinutes"
  ]);

  await chrome.alarms.clear("fb-keep-alive");
  if (!keepOnline) return;

  const period = Math.max(1, Number(keepAliveMinutes) || DEFAULTS.keepAliveMinutes);
  chrome.alarms.create("fb-keep-alive", {
    delayInMinutes: 1,
    periodInMinutes: period
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.sync.get(null);
  await chrome.storage.sync.set({ ...DEFAULTS, ...current });
  await validateStoredLicense({ forceRemote: true });
  await syncKeepAliveAlarm();
  chrome.alarms.create("fb-license-check", { periodInMinutes: 60 });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  if (changes.keepOnline || changes.keepAliveMinutes) {
    syncKeepAliveAlarm();
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "fb-license-check") {
    await validateStoredLicense({ forceRemote: true });
    return;
  }

  if (alarm.name !== "fb-keep-alive") return;

  const license = await validateStoredLicense();
  if (!license.valid) return;

  const { keepOnline } = await chrome.storage.sync.get("keepOnline");
  if (!keepOnline) return;

  const tabs = await chrome.tabs.query({
    url: [
      "https://www.facebook.com/*",
      "https://web.facebook.com/*",
      "https://m.facebook.com/*"
    ]
  });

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
  if (message?.type === "GET_SETTINGS") {
    validateStoredLicense().then(async (license) => {
      const settings = await chrome.storage.sync.get(null);
      sendResponse({ ...settings, license });
    });
    return true;
  }

  if (message?.type === "CHECK_LICENSE") {
    validateStoredLicense().then(sendResponse);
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
          files: ["page-comment.js"]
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
          files: ["page-comment.js"]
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
          files: ["page-actions.js"]
        });
        const action = String(message.action || "like");
        const reaction = String(message.reaction || "like");
        const excludeIds = Array.isArray(message.excludeIds) ? message.excludeIds : [];
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: (actionName, reactionName, excluded) => {
            try {
              if (actionName === "comment") {
                return window.__fbhFindClick
                  ? window.__fbhFindClick("comment", excluded)
                  : { ok: false, reason: "bridge-missing" };
              }
              return window.__fbhReact
                ? window.__fbhReact(reactionName, excluded)
                : { ok: false, reason: "bridge-missing" };
            } catch (err) {
              return { ok: false, reason: String(err?.message || err) };
            }
          },
          args: [action, reaction, excludeIds]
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
          files: ["page-actions.js"]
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
