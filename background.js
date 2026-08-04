/**
 * Service worker: settings sync + keep-alive (session / presence heuristics).
 *
 * Note: Facebook presence ("Active now") is driven by their own realtime
 * channels. A refresh cannot guarantee Online forever — it only reduces
 * idle timeouts / session drops and keeps a FB tab warm.
 */

const DEFAULTS = {
  autoLike: false,
  autoComment: false,
  autoScroll: false,
  keepOnline: false,
  commentText: "Nice!",
  likeDelayMs: [8000, 18000],
  commentDelayMs: [10000, 22000],
  actionDelayMs: [10000, 22000],
  scrollDelayMs: [2500, 5500],
  scrollAmountPx: [400, 900],
  scrollsBeforeAction: [2, 5],
  likeChance: 0.4,
  commentChance: 0.3,
  keepAliveMinutes: 8
};

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.sync.get(null);
  await chrome.storage.sync.set({ ...DEFAULTS, ...current });
  await syncKeepAliveAlarm();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  if (changes.keepOnline || changes.keepAliveMinutes) {
    syncKeepAliveAlarm();
  }
});

async function syncKeepAliveAlarm() {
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

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "fb-keep-alive") return;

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
    // Open a lightweight surface so a session cookie stays warm.
    await chrome.tabs.create({
      url: "https://www.facebook.com/me",
      active: false
    });
    return;
  }

  // Soft keep-alive: ask content script to poke presence without a full reload.
  // Fall back to reload if the tab has no content script response.
  for (const tab of tabs.slice(0, 2)) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: "KEEP_ALIVE_TICK" });
    } catch {
      try {
        await chrome.tabs.reload(tab.id);
      } catch {
        // Tab may have been closed.
      }
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_SETTINGS") {
    chrome.storage.sync.get(null).then(sendResponse);
    return true;
  }
  return false;
});
