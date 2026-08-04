const $ = (id) => document.getElementById(id);

async function load() {
  const s = await chrome.storage.sync.get(null);
  $("autoLike").checked = !!s.autoLike;
  $("autoComment").checked = !!s.autoComment;
  $("autoScroll").checked = !!s.autoScroll;
  $("keepOnline").checked = !!s.keepOnline;
  $("commentText").value = s.commentText || "";
  $("keepAliveMinutes").value = s.keepAliveMinutes ?? 8;

  const [likeMin, likeMax] = s.likeDelayMs || [4000, 12000];
  const [commentMin, commentMax] = s.commentDelayMs || [8000, 20000];
  const [scrollMin, scrollMax] = s.scrollDelayMs || [2500, 5500];
  $("likeMin").value = likeMin;
  $("likeMax").value = likeMax;
  $("commentMin").value = commentMin;
  $("commentMax").value = commentMax;
  $("scrollMin").value = scrollMin;
  $("scrollMax").value = scrollMax;
}

async function save() {
  const settings = {
    autoLike: $("autoLike").checked,
    autoComment: $("autoComment").checked,
    autoScroll: $("autoScroll").checked,
    keepOnline: $("keepOnline").checked,
    commentText: $("commentText").value.trim() || "Nice!",
    keepAliveMinutes: Math.max(1, Number($("keepAliveMinutes").value) || 8),
    likeDelayMs: [
      Math.max(1000, Number($("likeMin").value) || 4000),
      Math.max(1000, Number($("likeMax").value) || 12000)
    ],
    commentDelayMs: [
      Math.max(1000, Number($("commentMin").value) || 8000),
      Math.max(1000, Number($("commentMax").value) || 20000)
    ],
    scrollDelayMs: [
      Math.max(500, Number($("scrollMin").value) || 2500),
      Math.max(500, Number($("scrollMax").value) || 5500)
    ],
    scrollAmountPx: [400, 900]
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

  $("status").textContent = "Saved. Open a Facebook tab for loops to run.";
  $("status").classList.add("ok");
}

async function runOnce(action) {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !/facebook\.com/.test(tab.url || "")) {
    $("status").textContent = "Activate a facebook.com tab first.";
    $("status").classList.remove("ok");
    return;
  }

  await chrome.tabs.sendMessage(tab.id, {
    type: "RUN_ONCE",
    action,
    text: $("commentText").value.trim()
  });

  $("status").textContent = `Triggered ${action} on the active tab.`;
  $("status").classList.add("ok");
}

$("save").addEventListener("click", () => {
  save().catch((err) => {
    $("status").textContent = String(err.message || err);
  });
});

$("likeOnce").addEventListener("click", () => runOnce("like"));
$("commentOnce").addEventListener("click", () => runOnce("comment"));
$("scrollOnce").addEventListener("click", () => runOnce("scroll"));

load();
