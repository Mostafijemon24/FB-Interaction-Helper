const $ = (id) => document.getElementById(id);

const DEFAULT_API_URL = "https://fb-interaction-helper.onrender.com";
const LICENSE_KEY = "license";
const API_URL_KEY = "licenseApiUrl";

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

async function shareLicenseDetails(apiUrl, token) {
  const cleanUrl = normalizeApiUrl(apiUrl);
  const cleanToken = sanitizeToken(token);
  const text = [
    "FB Helper License",
    "",
    `License server URL: ${cleanUrl}`,
    `API token: ${cleanToken}`,
    "",
    "Extension popup → paste URL + token → Connect"
  ].join("\n");

  if (navigator.share) {
    try {
      await navigator.share({ title: "FB Helper License", text });
      setStatus("Shared successfully.", "ok");
      return;
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }

  await navigator.clipboard.writeText(text);
  setStatus("License details copied to clipboard.", "ok");
}

async function shareLicense() {
  const apiUrl = normalizeApiUrl($("apiUrl").value);
  const token = sanitizeToken($("apiToken").value);
  if (!apiUrl || !token) {
    setStatus("Enter license URL and token before sharing.", "bad");
    return;
  }
  try {
    await shareLicenseDetails(apiUrl, token);
  } catch {
    setStatus("Could not share. Copy URL and token manually.", "bad");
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

$("likeOnce").addEventListener("click", () => runOnce("like"));
$("commentOnce").addEventListener("click", () => runOnce("comment"));
$("scrollOnce").addEventListener("click", () => runOnce("scroll"));
$("activate").addEventListener("click", () => activateToken());
$("shareLicense").addEventListener("click", () => shareLicense());
$("logout").addEventListener("click", () => logout().catch(console.error));

load();
