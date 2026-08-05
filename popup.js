const $ = (id) => document.getElementById(id);

const DEFAULT_API_URL = "https://fb-interaction-helper.onrender.com";

function fmtDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric"
  });
}

async function getLicense() {
  try {
    return (await chrome.runtime.sendMessage({ type: "CHECK_LICENSE" })) || {
      valid: false,
      reason: "missing"
    };
  } catch {
    return { valid: false, reason: "offline" };
  }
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

function sendBg(message, timeoutMs = 8000) {
  return Promise.race([
    chrome.runtime.sendMessage(message),
    new Promise((_, reject) =>
      setTimeout(() => {
        reject(new Error("Extension busy — close and reopen popup, then try again."));
      }, timeoutMs)
    )
  ]);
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
  let apiUrl = DEFAULT_API_URL;
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_API_URL" });
    apiUrl = normalizeApiUrl(res?.apiUrl || DEFAULT_API_URL);
  } catch {
    apiUrl = DEFAULT_API_URL;
  }
  $("apiUrl").value = apiUrl;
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
    setStatus("Connect a valid API token first.", "bad");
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

  setStatus("Saved. Open a Facebook tab for loops to run.", "ok");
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

  await chrome.tabs.sendMessage(tab.id, {
    type: "RUN_ONCE",
    action,
    text: $("commentText").value.trim()
  });

  setStatus(`Triggered ${action} on the active tab.`, "ok");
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

    await sendBg({
      type: "SAVE_LICENSE",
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
  await chrome.runtime.sendMessage({ type: "LOGOUT_LICENSE" });
  await refreshLicenseUi();
  setStatus("Disconnected. Extension is locked.", "bad");
}

$("save").addEventListener("click", () => {
  save().catch((err) => setStatus(String(err.message || err), "bad"));
});

$("likeOnce").addEventListener("click", () => runOnce("like"));
$("commentOnce").addEventListener("click", () => runOnce("comment"));
$("scrollOnce").addEventListener("click", () => runOnce("scroll"));
$("activate").addEventListener("click", () => activateToken());
$("logout").addEventListener("click", () => logout().catch(console.error));

load();
