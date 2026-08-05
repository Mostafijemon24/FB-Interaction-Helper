const $ = (id) => document.getElementById(id);

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

async function getLicense() {
  return chrome.runtime.sendMessage({ type: "CHECK_LICENSE" });
}

function setLocked(reason) {
  $("appPanel").hidden = false;
  $("appPanel").setAttribute("disabled", "");
  $("licenseBadge").textContent = "Locked";
  $("licenseBadge").className = "badge warn";
  $("licenseInfo").textContent =
    reason === "expired"
      ? "Plan expired. Enter a new 30-day token to continue."
      : "Enter your 30-day API token to unlock automation.";
  $("apiToken").value = "";
  $("apiToken").disabled = false;
  if ($("apiUrl")) $("apiUrl").disabled = false;
  $("activate").hidden = false;
  $("logout").hidden = true;
}

function setActive(license) {
  $("appPanel").hidden = false;
  $("appPanel").removeAttribute("disabled");
  $("licenseBadge").textContent = `${license.daysLeft}d left`;
  $("licenseBadge").className = "badge ok";
  $("licenseInfo").textContent = `Active until ${fmtDate(license.expiresAt)}${
    license.label ? ` · ${license.label}` : ""
  }`;
  $("apiToken").value = "••••••••••••••••";
  $("apiToken").disabled = true;
  if ($("apiUrl")) $("apiUrl").disabled = true;
  $("activate").hidden = true;
  $("logout").hidden = false;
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
  const { apiUrl } = await chrome.runtime.sendMessage({ type: "GET_API_URL" });
  $("apiUrl").value = apiUrl || "";
  await chrome.runtime.sendMessage({ type: "REFRESH_LICENSE" }).catch(() => {});
  await refreshLicenseUi();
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

async function ensureLicensed() {
  const license = await getLicense();
  if (!license.valid) {
    $("status").textContent = "Connect a valid API token first.";
    $("status").className = "status bad";
    return false;
  }
  return true;
}

async function save() {
  if (!(await ensureLicensed())) return;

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
  $("status").className = "status ok";
}

async function runOnce(action) {
  if (!(await ensureLicensed())) return;

  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  if (!tab?.id || !/facebook\.com/.test(tab.url || "")) {
    $("status").textContent = "Activate a facebook.com tab first.";
    $("status").className = "status bad";
    return;
  }

  await chrome.tabs.sendMessage(tab.id, {
    type: "RUN_ONCE",
    action,
    text: $("commentText").value.trim()
  });

  $("status").textContent = `Triggered ${action} on the active tab.`;
  $("status").className = "status ok";
}

async function activateToken() {
  const token = $("apiToken").value.trim();
  const apiUrl = $("apiUrl").value.trim().replace(/\/$/, "");
  if (!apiUrl) {
    $("status").textContent = "Enter license server URL (Render URL).";
    $("status").className = "status bad";
    return;
  }
  if (!token) {
    $("status").textContent = "Paste your API token first.";
    $("status").className = "status bad";
    return;
  }

  $("activate").disabled = true;
  $("status").textContent = "Connecting…";
  $("status").className = "status";

  const allowed = await ensureHostPermission(apiUrl);
  if (!allowed) {
    $("activate").disabled = false;
    $("status").textContent = "Permission denied for that server URL.";
    $("status").className = "status bad";
    return;
  }

  const result = await chrome.runtime.sendMessage({
    type: "ACTIVATE_LICENSE",
    token,
    apiUrl
  });

  $("activate").disabled = false;

  if (!result.valid) {
    const msg =
      result.reason === "expired"
        ? "Token expired. Ask admin for a new one."
        : result.reason === "offline"
          ? "Cannot reach server. Check URL / Render status."
          : "Invalid or revoked token.";
    $("status").textContent = msg;
    $("status").className = "status bad";
    return;
  }

  await refreshLicenseUi();
  $("status").textContent = `Connected · valid until ${fmtDate(result.expiresAt)}`;
  $("status").className = "status ok";
}

async function logout() {
  await chrome.runtime.sendMessage({ type: "LOGOUT_LICENSE" });
  await refreshLicenseUi();
  $("status").textContent = "Disconnected. Extension is locked.";
  $("status").className = "status bad";
}

$("save").addEventListener("click", () => {
  save().catch((err) => {
    $("status").textContent = String(err.message || err);
    $("status").className = "status bad";
  });
});

$("likeOnce").addEventListener("click", () => runOnce("like"));
$("commentOnce").addEventListener("click", () => runOnce("comment"));
$("scrollOnce").addEventListener("click", () => runOnce("scroll"));
$("activate").addEventListener("click", () => activateToken().catch(console.error));
$("logout").addEventListener("click", () => logout().catch(console.error));

load();
