/**
 * Content script — human-like Facebook feed automation.
 *
 * Rules:
 * 1. Max 1 like per post, max 1 comment per post (tracked by post id).
 * 2. Never re-engage a post already liked OR commented (shared interacted set).
 * 3. Pattern: scroll 3–4 → like OR comment (one action) → scroll 3–4 → alternate.
 * 4. Never like+comment in the same turn.
 * 5. One orchestrator loop (no parallel like+comment spam).
 */

(() => {
  const state = {
    timer: null,
    running: false,
    busy: false,
    settings: null,
    liked: new Set(),
    commented: new Set(),
    /** Union of liked+commented — one action per post, ever. */
    interacted: new Set(),
    /** Posts with no usable Like/Comment bar, so we stop retrying them. */
    skipped: new Set(),
    scrollsSinceAction: 0,
    scrollsNeeded: 3,
    scrollHost: null,
    scrollHostPath: "",
    lastActionAt: 0,
    lastSocial: null,
    socialFailStreak: 0,
    commenting: false,
    lastRefreshAt: 0,
    lastCommentPost: null,
    lastCommentBox: null,
    lastFeedFingerprint: "",
    stuckScrolls: 0,
    videoBlockerId: "",
    videoBlockStreak: 0,
    lastStuckFingerprint: "",
    stuckFingerprintCount: 0,
    licenseOkAt: 0,
    licenseFailStreak: 0,
    licenseBlocked: false,
    lastTickAt: 0,
    watchdog: null,
    dead: false
  };

  /** Consecutive missed react/comment turns that mean "this feed is used up". */
  const REFRESH_AFTER_FAILS = 6;
  const MIN_REFRESH_GAP_MS = 90 * 1000;

  /**
   * The MV3 service worker sleeps, so a license answer can be missing for
   * reasons that have nothing to do with the license. Re-verify at most once a
   * minute and keep running on the last good answer for a while.
   */
  const TIMED_OUT = Symbol("timeout");
  const LICENSE_CACHE_MS = 60 * 1000;
  const LICENSE_GRACE_MS = 30 * 60 * 1000;
  const FATAL_LICENSE_REASONS = new Set([
    "missing",
    "invalid",
    "revoked",
    "expired",
    "seat-limit",
    "device-required",
    "offline-grace"
  ]);
  const BLOCKED_PATH =
    /^\/(groups|marketplace|gaming|events|messages|settings|help|policies|privacy|login|reg|photo|friends|notifications|ads|business|creators|fundraisers|offers|jobs|dating|live|billing|account|support)(\/|$)/i;
  let lastWrongPageNoteAt = 0;

  function normalizedPath() {
    const path = location.pathname.replace(/\/+$/, "");
    return path || "/";
  }

  function isPermalinkPath(path = normalizedPath()) {
    if (isVideoSurface()) return false;
    const href = `${path}${location.search}`;
    return /\/posts\/|\/permalink\/|story_fbid=/.test(href);
  }

  function isBlockedPage(path = normalizedPath()) {
    if (BLOCKED_PATH.test(path)) return true;
    if (/\/create(\/|$)/.test(path)) return true;
    return false;
  }

  function isFeedPage() {
    const path = normalizedPath();
    if (isBlockedPage(path)) return false;
    if (isSnappedVideoFeed()) return false;
    if (path === "/" || path === "/home.php" || path === "/index.php") return true;
    if (path.startsWith("/profile.php")) return true;
    return hasVisibleFeedPosts();
  }

  function hasVisibleFeedPosts() {
    if (feedRoots().some((post) => inViewport(post, 2.2))) return true;
    return Boolean(findAnyVisiblePostLikeButton());
  }

  function noteWrongPage(message) {
    if (Date.now() - lastWrongPageNoteAt < 30000) return;
    lastWrongPageNoteAt = Date.now();
    try {
      ensureActivityPanel();
      const list = document.querySelector("#fbh-activity-panel .fbh-list");
      if (!list) return;
      const note = document.createElement("div");
      note.className = "fbh-item";
      note.innerHTML = `<div class="fbh-meta"><b>Feed</b><span>nav</span></div>
        <div class="fbh-snippet">${escapeHtml(message)}</div>`;
      list.prepend(note);
    } catch {
      // ignore
    }
  }

  /** Stay on home feed — never automate Groups/Marketplace/etc. */
  async function ensureHomeFeed() {
    const path = normalizedPath();
    if (isVideoSurface()) return true;
    if (isBlockedPage(path)) {
      noteWrongPage("Not on home feed — returning to facebook.com");
      location.href = `${location.origin}/`;
      await delay(5000);
      return hasVisibleFeedPosts();
    }
    if (!state.commenting && getOpenPostDialogs().length) {
      await ensureFeedNotBlocked();
    }
    if (hasVisibleFeedPosts()) return true;
    await delay(1800);
    if (hasVisibleFeedPosts()) return true;
    const onHome = path === "/" || path === "/home.php" || path === "/index.php";
    if (onHome) return true;
    noteWrongPage("No feed posts visible — scroll manually or open facebook.com home");
    return false;
  }

  function isUnsafeClickTarget(el) {
    if (!el || el.nodeType !== 1) return true;
    if (
      el.closest(
        'nav, header, [role="navigation"], [role="banner"], [data-pagelet*="LeftRail"], [data-pagelet*="TopNav"], [data-pagelet*="Header"]'
      )
    ) {
      return true;
    }
    const label = labelOf(el).toLowerCase();
    if (
      /back to previous|exit typeahead|facebook menu|messenger|notifications|your profile|create group|groups|gaming|marketplace|watch|menu|search facebook|home/i.test(
        label
      )
    ) {
      return true;
    }
    const link = el.closest("a") || (el.tagName === "A" ? el : null);
    const href = link?.getAttribute("href") || el.getAttribute("href") || "";
    if (/^\/(groups|marketplace|watch|gaming|messages|friends|events|reels)(\/|$)/.test(href)) {
      return true;
    }
    return false;
  }

  function extensionAlive() {
    try {
      return !state.dead && Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function contextInvalidated() {
    try {
      return !chrome?.runtime?.id;
    } catch {
      return true;
    }
  }

  /**
   * Only a torn-down extension context is fatal. A sleeping or restarting
   * service worker also throws "Receiving end does not exist", and treating
   * that as fatal used to kill the loop after a few ticks.
   */
  function markDead(err) {
    const msg = String(err?.message || err || "");
    const fatal = /Extension context invalidated/i.test(msg);
    const maybeWorkerAsleep =
      /Receiving end does not exist|Could not establish connection|message port closed/i.test(msg);

    if (!fatal && !(maybeWorkerAsleep && contextInvalidated())) return false;

    state.dead = true;
    stopLoops();
    return true;
  }

  /**
   * A background handler that never calls sendResponse leaves this promise
   * pending forever, which used to freeze the whole loop — so always race it
   * against a timeout.
   */
  async function sendMessage(payload, { retries = 2, timeoutMs = 12000 } = {}) {
    if (!extensionAlive()) return null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const answer = await Promise.race([
          chrome.runtime.sendMessage(payload),
          delay(timeoutMs).then(() => TIMED_OUT)
        ]);
        if (answer !== TIMED_OUT) return answer;
        console.warn("[FB Helper] background timed out", payload?.type);
      } catch (err) {
        if (markDead(err)) return null;
      }
      if (attempt === retries) return null;
      await delay(250 * (attempt + 1));
    }
    return null;
  }

  async function licenseAllowsRun() {
    if (state.licenseOkAt && Date.now() - state.licenseOkAt < LICENSE_CACHE_MS) return true;

    const license = await sendMessage({ type: "CHECK_LICENSE" });
    if (state.dead) return false;

    if (license?.valid) {
      state.licenseOkAt = Date.now();
      state.licenseFailStreak = 0;
      state.licenseBlocked = false;
      return true;
    }

    // No answer at all: keep going on the last good check instead of stopping.
    if (!license) {
      if (!state.licenseOkAt) return true;
      return Date.now() - state.licenseOkAt < LICENSE_GRACE_MS;
    }

    // Only a definitive verdict stops us; internal/transient errors do not.
    if (FATAL_LICENSE_REASONS.has(license.reason)) {
      state.licenseBlocked = true;
      noteInPanel("Stopped", `License check said: ${license.reason}`);
      stopLoops();
      return false;
    }
    return true;
  }

  function randBetween(min, max) {
    const lo = Math.min(Number(min), Number(max));
    const hi = Math.max(Number(min), Number(max));
    return Math.floor(lo + Math.random() * (hi - lo + 1));
  }

  function chance(p) {
    return Math.random() < p;
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function schedule(fn, range) {
    const [min, max] = Array.isArray(range) ? range : [range, range];
    return setTimeout(fn, randBetween(min, max));
  }

  function isDomElement(el) {
    return Boolean(el && el.nodeType === 1 && typeof el.getBoundingClientRect === "function");
  }

  function elementRect(el) {
    if (isDomElement(el)) return el.getBoundingClientRect();
    return {
      left: 0,
      top: 0,
      width: window.innerWidth,
      height: window.innerHeight,
      right: window.innerWidth,
      bottom: window.innerHeight
    };
  }

  function visible(el) {
    if (!isDomElement(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** True if any part of the element overlaps the viewport (tall posts still count). */
  function inViewport(el, pad = 1.15) {
    if (!isDomElement(el)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const viewTop = -80;
    const viewBottom = window.innerHeight * Math.max(pad, 1);
    return r.bottom > viewTop && r.top < viewBottom;
  }

  function simpleHash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    return `h${Math.abs(h)}`;
  }

  /** Stable-ish post key for "already acted" memory. */
  function getArticle(el) {
    return outermostFeedRoot(el) || el?.closest?.("div[data-ad-preview]") || null;
  }

  /**
   * Where a post's identity and author live. Some Facebook builds keep the
   * Like/Comment bar outside [role="article"], so fall back to the climbed block
   * instead of hashing the button row (whose text is just a reaction count).
   */
  function postContainer(el) {
    return getArticle(el) || climbToPostBlock(el) || null;
  }

  /** First human-looking name inside a post, ignoring counts and action labels. */
  function postAuthorText(root) {
    const nodes = root?.querySelectorAll?.('h2, h3, strong, a[role="link"] span, span[dir="auto"]');
    for (const node of nodes || []) {
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length < 2 || text.length > 60) continue;
      if (!/[A-Za-z\u0980-\u09FF]/.test(text)) continue;
      if (/^\d[\d.,]*\s*[KMB]?$/i.test(text)) continue;
      if (/^\d+\s*(s|m|h|d|w|min|hr|hrs|days?)$/i.test(text)) continue;
      if (/^(like|comment|share|send|all reactions|লাইক|মন্তব্য|শেয়ার)$/i.test(text)) continue;
      return text.slice(0, 60);
    }
    return "";
  }

  /**
   * The action bar's own wrapper holds no name, so its log line reads
   * "Unknown / 53.8K". Widen outwards until a name appears, stopping before a
   * second action bar so the neighbouring post's author is never borrowed.
   */
  function widenToNamedPost(root) {
    let cur = root;
    for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
      if (cur.getAttribute?.("role") === "feed") break;
      if (postAuthorText(cur)) return cur;
      const next = cur.parentElement;
      if (!next || next === document.body) break;
      if (countActionBarButtons(next).likes > 1) break;
      cur = next;
    }
    return root;
  }

  function getPostId(el) {
    const cached = el?.closest?.("[data-fbh-post-id]");
    if (cached) return cached.getAttribute("data-fbh-post-id");
    const article = postContainer(el);
    if (!article) {
      // Last resort so eligible actions are not dropped when DOM layout shifts.
      const aria = el?.getAttribute?.("aria-label") || "";
      const text = (el?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
      return simpleHash(`${aria}|${text}|${el?.tagName || ""}`);
    }

    const stored = article.getAttribute("data-fbh-post-id");
    if (stored) return stored;

    const link = article.querySelector(
      'a[href*="/posts/"], a[href*="story_fbid"], a[href*="/permalink/"], a[href*="/videos/"], a[href*="pfbid"], a[href*="/reel/"]'
    );
    if (link?.href) {
      try {
        const u = new URL(link.href, location.origin);
        const id = u.origin + u.pathname;
        article.setAttribute("data-fbh-post-id", id);
        return id;
      } catch {
        const id = link.href.split("?")[0];
        article.setAttribute("data-fbh-post-id", id);
        return id;
      }
    }

    const author = postAuthorText(article);
    const text = (article.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const id = text || author ? simpleHash(`${author}|${text}`) : simpleHash(article.outerHTML.slice(0, 240));
    article.setAttribute("data-fbh-post-id", id);
    return id;
  }

  function excludeIds() {
    return [...state.interacted, ...state.liked, ...state.commented];
  }

  function rememberPost(id, action, el) {
    if (!id) return;
    state.interacted.add(id);
    // A real action proves detection works, so earlier "skipped" verdicts were
    // probably false negatives — give those posts another chance.
    state.skipped.clear();
    if (action === "like") state.liked.add(id);
    if (action === "comment") state.commented.add(id);
    const article = postContainer(el);
    if (article) {
      article.setAttribute("data-fbh-acted", "1");
      article.setAttribute("data-fbh-post-id", id);
      if (action === "like") article.setAttribute("data-fbh-liked", "1");
      if (action === "comment") article.setAttribute("data-fbh-commented", "1");
    }
  }

  function alreadyInteracted(el) {
    const article = postContainer(el);
    if (article?.getAttribute("data-fbh-acted") === "1") return true;
    const id = getPostId(el);
    return Boolean(id && state.interacted.has(id));
  }

  function describePost(el) {
    const article = postContainer(el);
    const root = widenToNamedPost(article || el);
    const author = postAuthorText(root);
    const full = (root?.innerText || root?.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
    let snippet = full;
    if (author && snippet.startsWith(author)) {
      snippet = snippet.slice(author.length).trim();
    }
    snippet = snippet.slice(0, 110) || "(no text)";
    const link = article?.querySelector?.(
      'a[href*="/posts/"], a[href*="story_fbid"], a[href*="/permalink/"], a[href*="/videos/"], a[href*="pfbid"], a[href*="/reel/"]'
    );
    let url = "";
    if (link?.href) {
      try {
        const u = new URL(link.href, location.origin);
        url = u.origin + u.pathname;
      } catch {
        url = String(link.href).split("?")[0];
      }
    }
    return { author: author || "Unknown", snippet, url };
  }

  /** Shown in the panel header so a stale build is obvious without DevTools. */
  function extensionVersion() {
    try {
      return `v${chrome.runtime.getManifest().version}`;
    } catch {
      return "";
    }
  }

  const ACTIVITY_KEY = "activityLog";
  const ACTIVITY_LIMIT = 40;

  function ensureActivityPanel() {
    let panel = document.getElementById("fbh-activity-panel");
    if (panel) return panel;

    panel = document.createElement("div");
    panel.id = "fbh-activity-panel";
    panel.innerHTML = `
      <div class="fbh-head">
        <strong>FB Helper ${escapeHtml(extensionVersion())} · Activity</strong>
        <button type="button" class="fbh-hide" aria-label="Hide">×</button>
      </div>
      <div class="fbh-status">idle</div>
      <div class="fbh-list"></div>
    `;
    const style = document.createElement("style");
    style.textContent = `
      #fbh-activity-panel {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
        width: min(320px, calc(100vw - 24px)); max-height: 42vh;
        display: flex; flex-direction: column;
        background: rgba(15, 23, 42, 0.94); color: #e2e8f0;
        border: 1px solid rgba(148, 163, 184, 0.35);
        border-radius: 14px; box-shadow: 0 12px 40px rgba(0,0,0,.35);
        font: 12px/1.4 "Segoe UI", system-ui, sans-serif;
        overflow: hidden; backdrop-filter: blur(8px);
      }
      #fbh-activity-panel .fbh-head {
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding: 10px 12px; border-bottom: 1px solid rgba(148,163,184,.25);
      }
      #fbh-activity-panel .fbh-head strong { font-size: 12px; letter-spacing: .02em; }
      #fbh-activity-panel .fbh-hide {
        border: 0; background: transparent; color: #94a3b8; font-size: 18px;
        line-height: 1; cursor: pointer; padding: 0 4px;
      }
      #fbh-activity-panel .fbh-status {
        padding: 6px 12px; font-size: 10.5px; color: #a5b4fc;
        border-bottom: 1px solid rgba(148,163,184,.18); word-break: break-word;
      }
      #fbh-activity-panel .fbh-list {
        overflow: auto; padding: 8px; display: flex; flex-direction: column; gap: 8px;
      }
      #fbh-activity-panel .fbh-item {
        border-radius: 10px; padding: 8px 10px;
        background: rgba(30, 41, 59, 0.9); border: 1px solid rgba(148,163,184,.18);
      }
      #fbh-activity-panel .fbh-item.like { border-left: 3px solid #14b8a6; }
      #fbh-activity-panel .fbh-item.comment { border-left: 3px solid #38bdf8; }
      #fbh-activity-panel .fbh-meta {
        display: flex; justify-content: space-between; gap: 8px; margin-bottom: 4px;
        font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #94a3b8;
      }
      #fbh-activity-panel .fbh-meta b.like { color: #5eead4; }
      #fbh-activity-panel .fbh-meta b.comment { color: #7dd3fc; }
      #fbh-activity-panel .fbh-author { font-weight: 700; color: #f8fafc; margin-bottom: 2px; }
      #fbh-activity-panel .fbh-snippet { color: #cbd5e1; word-break: break-word; }
      #fbh-activity-panel .fbh-empty { color: #94a3b8; padding: 12px; text-align: center; }
      .fbh-post-badge {
        position: absolute; top: 10px; right: 10px; z-index: 20;
        display: inline-flex; gap: 6px; pointer-events: none;
      }
      .fbh-post-badge span {
        font: 700 11px/1 "Segoe UI", system-ui, sans-serif;
        padding: 5px 8px; border-radius: 999px; color: #fff;
        box-shadow: 0 4px 14px rgba(0,0,0,.25);
      }
      .fbh-post-badge .liked { background: #0d9488; }
      .fbh-post-badge .commented { background: #0284c7; }
    `;
    document.documentElement.appendChild(style);
    document.documentElement.appendChild(panel);
    panel.querySelector(".fbh-hide").addEventListener("click", () => {
      panel.style.display = "none";
    });
    return panel;
  }

  function renderActivityPanel(entries) {
    const panel = ensureActivityPanel();
    if (panel.style.display === "none") panel.style.display = "flex";
    const list = panel.querySelector(".fbh-list");
    if (!entries.length) {
      list.innerHTML = `<div class="fbh-empty">No likes/comments yet</div>`;
      return;
    }
    list.innerHTML = entries
      .slice(0, 12)
      .map((item) => {
        const when = new Date(item.at).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit"
        });
        const action = item.action === "comment" ? "Commented" : "👍 Liked";
        const extra =
          item.action === "comment" && item.commentText
            ? `<div class="fbh-snippet">💬 ${escapeHtml(item.commentText)}</div>`
            : "";
        return `<div class="fbh-item ${item.action === "comment" ? "comment" : "like"}">
          <div class="fbh-meta"><b class="${item.action === "comment" ? "comment" : "like"}">${action}</b><span>${when}</span></div>
          <div class="fbh-author">${escapeHtml(item.author || "Unknown")}</div>
          <div class="fbh-snippet">${escapeHtml(item.snippet || "")}</div>
          ${extra}
        </div>`;
      })
      .join("");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function markPostBadge(el, action) {
    const article = getArticle(el);
    if (!article) return;
    const style = window.getComputedStyle(article);
    if (style.position === "static") article.style.position = "relative";
    let wrap = article.querySelector(".fbh-post-badge");
    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = "fbh-post-badge";
      article.appendChild(wrap);
    }
    const cls = action === "like" ? "liked" : "commented";
    const text = action === "like" ? "👍 Liked" : "Commented";
    let chip = wrap.querySelector(`.${cls}`);
    if (!chip) {
      chip = document.createElement("span");
      chip.className = cls;
      wrap.appendChild(chip);
    }
    chip.textContent = text;
  }

  async function recordActivity(entry) {
    const item = {
      id: entry.id,
      action: entry.action,
      author: entry.author || "Unknown",
      snippet: entry.snippet || "",
      url: entry.url || "",
      commentText: entry.commentText || "",
      at: Date.now()
    };

    try {
      if (extensionAlive()) {
        const data = await chrome.storage.local.get(ACTIVITY_KEY);
        const prev = Array.isArray(data[ACTIVITY_KEY]) ? data[ACTIVITY_KEY] : [];
        const next = [item, ...prev].slice(0, ACTIVITY_LIMIT);
        await chrome.storage.local.set({ [ACTIVITY_KEY]: next });
        renderActivityPanel(next);
      } else {
        renderActivityPanel([item]);
      }
    } catch (err) {
      markDead(err);
      renderActivityPanel([item]);
    }
  }

  function labelOf(el) {
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) return aria;
    const labelled = el.getAttribute("aria-labelledby");
    if (labelled) {
      const bits = labelled
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ");
      if (bits.trim()) return bits.trim();
    }
    return (el.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isInsidePostDialog(el) {
    return window.__fbhOverlay?.isInsideBlockingOverlay(el) || false;
  }

  function getOpenPostDialogs() {
    return window.__fbhOverlay?.getBlockingOverlays() || [];
  }

  function isInMainFeed(el) {
    if (!el || isInsidePostDialog(el)) return false;
    if (isUnsafeClickTarget(el)) return false;
    const article = getArticle(el);
    if (article && isInsidePostDialog(article)) return false;
    return true;
  }

  function findPostDialogCloseButton(dlg) {
    return window.__fbhOverlay?.findCloseButton(dlg) || null;
  }

  async function closePostDialog() {
    if (isVideoSurface()) return true;
    for (const dlg of getOpenPostDialogs()) {
      const closeBtn = findPostDialogCloseButton(dlg);
      if (closeBtn) dispatchHumanClick(closeBtn, { allowClose: true });
    }
    if (!getOpenPostDialogs().length) return true;
    pressKey("Escape", 27);
    await delay(350);
    pressKey("Escape", 27);
    await delay(300);
    if (!state.commenting && isPermalinkPath()) {
      try {
        history.back();
      } catch {
        // ignore
      }
      await delay(700);
    }
    return getOpenPostDialogs().length === 0;
  }

  async function ensureFeedNotBlocked() {
    if (state.commenting) return false;
    if (isVideoSurface()) return true;
    if (isPhotoViewerPath()) {
      await dismissPhotoViewer();
      return !isPhotoViewerPath();
    }
    dismissUnfinishedCommentDialog();
    if (!getOpenPostDialogs().length && !isPermalinkPath()) return false;
    await abandonCommentDraft(null);
    await closePostDialog();
    await delay(400);
    if (getOpenPostDialogs().length) await closePostDialog();
    return getOpenPostDialogs().length === 0;
  }

  function isAlreadyLiked(el) {
    const pressed = el.getAttribute("aria-pressed");
    if (pressed === "true") return true;
    const label = labelOf(el).toLowerCase();
    return /unlike|remove (like|love|care|wow|sad|angry|haha)|ya no me gusta|পছন্দ বাতিল|লাইক সরান|batal suka/.test(
      label
    );
  }

  // \b is ASCII-only in JS — use ($|\s|:) so Bengali labels also match.
  const LIKE_START =
    /^(like|লাইক|পছন্দ|me gusta|j['’]aime|gefällt mir|curtir|suka|ถูกใจ)($|\s|:)/i;
  const COMMENT_START =
    /^(comment|মন্তব্য|comentario|commenter|kommentieren)($|\s|:)/i;
  const COMMENT_POST_START =
    /^(comment|post|publish|send|মন্তব্য|পোস্ট|respuesta|antworten|publicar)($|\s|:)/i;

  /** Like/Comment/Share each take about a third of the post width, so allow for wide layouts. */
  function isActionControlSize(el) {
    if (!isDomElement(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 12 && r.width <= 360 && r.height >= 12 && r.height <= 80;
  }

  function isCompactActionControl(el) {
    return isActionControlSize(el);
  }

  function largestPostMedia(post) {
    let best = null;
    let bestArea = 0;
    for (const m of post?.querySelectorAll?.('video, img, [data-visualcompletion="media-vault-url"]') || []) {
      if (!visible(m) || isInsideCommentThread(m, post)) continue;
      const r = m.getBoundingClientRect();
      if (r.height < 70) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = m;
      }
    }
    return best;
  }

  /**
   * The point of this guard is to never click on the photo/video, so reject only
   * controls that actually overlap the media box. Requiring them to sit below
   * the media was too strict and hid real Like bars.
   */
  function isInPostActionBarZone(el, post) {
    if (!el || !post?.contains?.(el)) return false;
    const ar = post.getBoundingClientRect();
    if (ar.height < 120) return true;

    const er = el.getBoundingClientRect();
    const media = largestPostMedia(post);
    if (media) {
      const mr = media.getBoundingClientRect();
      const overlapsMedia =
        er.top < mr.bottom - 4 &&
        er.bottom > mr.top + 4 &&
        er.left < mr.right - 4 &&
        er.right > mr.left + 4;
      if (overlapsMedia) return false;
    }

    // Still never the author/menu row at the very top of the post.
    const midY = er.top + er.height / 2;
    return midY >= ar.top + Math.min(44, ar.height * 0.1);
  }

  function isFeedActionButton(el, post) {
    if (!el || el === post) return false;
    post = post || getArticle(el);
    if (!post || !post.contains(el)) return false;
    if (isVideoPlayerChrome(el, post)) return false;
    if (!isInPostActionBarZone(el, post)) return false;
    if (isUnsafeEngagementTarget(el)) return false;
    if (el.closest('[role="link"], a[tabindex], [data-visualcompletion="media-vault-url"]')) {
      return false;
    }
    return true;
  }

  function isFeedVideoPost(post) {
    const video = post?.querySelector?.("video");
    if (!video || !visible(video)) return false;
    const vr = video.getBoundingClientRect();
    const pr = post.getBoundingClientRect();
    return vr.height >= Math.min(pr.height * 0.28, 220);
  }

  function isVideoPlayerChrome(el, post) {
    if (!el) return false;
    if (el.tagName === "VIDEO" || el.closest("video")) return true;
    const label = (el.getAttribute("aria-label") || "").toLowerCase();
    if (
      /play video|pause video|play reel|watch video|mute|unmute|fullscreen|full screen|volume|captions|hd video|video player|trouble playing/i.test(
        label
      )
    ) {
      return true;
    }
    const postVideo = post?.querySelector?.("video");
    if (postVideo && post?.contains?.(el)) {
      const vr = postVideo.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      const overlapsVideo =
        er.top < vr.bottom - 6 &&
        er.bottom > vr.top + 6 &&
        er.left < vr.right &&
        er.right > vr.left;
      if (overlapsVideo && !isInPostActionBarZone(el, post)) return true;
    }
    return false;
  }

  function releaseMediaFocus() {
    collapseSelection();
    pauseFeedVideos();
    try {
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        (active.tagName === "VIDEO" ||
          active.tagName === "AUDIO" ||
          active.closest?.('[role="article"] video, [aria-label*="video player"], [aria-label*="Video player"]'))
      ) {
        active.blur();
      }
      for (const art of document.querySelectorAll("[role='article']")) {
        if (art.matches(":focus-within")) {
          try {
            art.querySelector("video")?.blur?.();
          } catch {
            // ignore
          }
        }
      }
      if (typeof document.body.focus === "function") {
        document.body.focus({ preventScroll: true });
      }
    } catch {
      // ignore
    }
  }

  function pauseFeedVideos() {
    for (const v of document.querySelectorAll('[role="feed"] video, [role="article"] video')) {
      try {
        v.pause();
        if (document.activeElement === v) v.blur();
      } catch {
        // ignore
      }
    }
  }

  function ensureScrollHelpers() {
    if (document.getElementById("fbh-scroll-style")) return;
    const style = document.createElement("style");
    style.id = "fbh-scroll-style";
    style.textContent = `
      [role="article"]:focus, [role="article"]:focus-within, [role="article"] video:focus {
        outline: none !important;
        box-shadow: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function scrollerTop(el) {
    if (!isDomElement(el)) return window.scrollY || 0;
    if (el === document.documentElement || el === document.body || el === document.scrollingElement) {
      return window.scrollY || document.documentElement.scrollTop || 0;
    }
    return el.scrollTop || 0;
  }

  function canScrollEl(el) {
    if (!isDomElement(el)) return false;
    if (isMessengerUi(el) || isInsidePostDialog(el)) return false;
    return el.scrollHeight - el.clientHeight > 30;
  }

  function feedDidMove(beforeFp, beforePos = scrollPositionSignature()) {
    const fp = feedFingerprint();
    if (beforeFp && fp && fp !== beforeFp) return true;
    return scrollPositionSignature() !== beforePos;
  }

  function scrollDeltaPastPost(post) {
    if (!post) return Math.floor(window.innerHeight * 1.05);
    const pr = post.getBoundingClientRect();
    const next = findNextFeedPost(post);
    if (next) {
      const nextTop = next.getBoundingClientRect().top;
      if (nextTop > 70) return Math.ceil(nextTop - 48);
    }
    return Math.ceil(Math.max(pr.height * 0.92, window.innerHeight * 0.95));
  }

  /** Find every scrollable ancestor of the home feed (FB often uses inner overflow, not window). */
  function allHomeFeedScrollers() {
    const seen = new Set();
    const out = [];
    const add = (el, strict = true) => {
      if (!canScrollEl(el) || seen.has(el)) return;
      if (strict) {
        const r = el.getBoundingClientRect();
        if (r.width < window.innerWidth * 0.18 && el !== document.documentElement && el !== document.body) {
          return;
        }
        if (r.left > window.innerWidth * 0.72 && el !== document.documentElement && el !== document.body) {
          return;
        }
      }
      seen.add(el);
      out.push(el);
    };

    add(document.scrollingElement, false);
    add(document.documentElement, false);
    add(document.body, false);

    const host = findScrollHost();
    if (host) add(host, false);

    for (const root of [document.querySelector('[role="feed"]'), document.querySelector('[role="main"]')]) {
      if (!root) continue;
      let el = root;
      for (let depth = 0; el && depth < 28; depth++) {
        add(el);
        el = el.parentElement;
      }
    }

    out.sort((a, b) => b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight));
    return out;
  }

  function findHomeFeedScroller() {
    const scrollers = allHomeFeedScrollers();
    if (scrollers.length) {
      state.scrollHost = scrollers[0];
      state.scrollHostPath = location.pathname;
      return scrollers[0];
    }
    state.scrollHost = document.scrollingElement || document.documentElement;
    state.scrollHostPath = location.pathname;
    return state.scrollHost;
  }

  /**
   * Desktop Facebook scrolls the document itself, so plain window scrolling is
   * the reliable path. Inner overflow boxes and keys are only fallbacks.
   */
  async function scrollHomeFeedBy(delta, { beforeFp, beforePos } = {}) {
    const fpBefore = beforeFp ?? feedFingerprint();
    const posBefore = beforePos ?? scrollPositionSignature();

    releaseMediaFocus();
    defocusFeedArticles();

    window.scrollBy(0, delta);
    await delay(randBetween(260, 400));
    if (feedDidMove(fpBefore, posBefore)) return true;

    const doc = document.scrollingElement || document.documentElement;
    if (doc && typeof doc.scrollTop === "number") doc.scrollTop += delta;
    for (const el of allHomeFeedScrollers()) {
      if (el === doc || el === document.body) continue;
      if (typeof el.scrollTop === "number") el.scrollTop += delta;
      dispatchWheel(el, delta);
    }
    await delay(randBetween(260, 400));
    if (feedDidMove(fpBefore, posBefore)) return true;

    pressKey("PageDown", 34);
    await delay(randBetween(400, 560));
    return feedDidMove(fpBefore, posBefore);
  }

  function defocusFeedArticles() {
    try {
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
      for (const art of document.querySelectorAll('[role="article"]')) {
        if (art.matches(":focus-within")) {
          art.querySelector("video")?.blur?.();
        }
      }
      document.body.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  function findNextFeedPost(afterPost) {
    const afterTop = afterPost?.getBoundingClientRect?.().top ?? -Infinity;
    let best = null;
    let bestTop = Infinity;
    for (const post of feedRoots()) {
      if (!visible(post) || isInsidePostDialog(post)) continue;
      const r = post.getBoundingClientRect();
      if (r.top <= afterTop + 20) continue;
      if (r.top < bestTop) {
        bestTop = r.top;
        best = post;
      }
    }
    return best;
  }

  function getCenterBlockingPost() {
    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    for (const hit of document.elementsFromPoint(cx, cy) || []) {
      const art = hit.closest?.('[role="article"]');
      if (art && visible(art) && isFeedVideoPost(art)) return art;
    }
    const posts = feedRoots()
      .filter((p) => inViewport(p, 1.35) && isFeedVideoPost(p))
      .sort((a, b) => centerScore(a) - centerScore(b));
    if (posts[0]) return posts[0];

    const centered = feedRoots()
      .filter((p) => visible(p) && !isInsidePostDialog(p))
      .sort((a, b) => centerScore(a) - centerScore(b))[0];
    if (!centered) return null;
    const r = centered.getBoundingClientRect();
    if (r.height >= window.innerHeight * 0.52 && centerScore(centered) < window.innerHeight * 0.28) {
      return isFeedVideoPost(centered) ? centered : null;
    }
    return null;
  }

  async function scrollPastCenterPost(beforePos = scrollPositionSignature(), beforeFp = feedFingerprint()) {
    releaseMediaFocus();
    pauseFeedVideos();
    defocusFeedArticles();
    const blocker = getCenterBlockingPost();
    let jump = blocker ? scrollDeltaPastPost(blocker) : Math.floor(window.innerHeight * 1.05);
    let ok = await scrollHomeFeedBy(jump, { beforeFp, beforePos });

    if (!ok && blocker) {
      jump = Math.floor(window.innerHeight * 1.25);
      ok = await scrollHomeFeedBy(jump, { beforeFp, beforePos });
    }
    releaseMediaFocus();

    if (blocker) {
      const id = getPostId(blocker);
      if (id) {
        if (id === state.videoBlockerId) state.videoBlockStreak += 1;
        else {
          state.videoBlockerId = id;
          state.videoBlockStreak = 1;
        }
        if (state.videoBlockStreak >= 2 && !postHasLikeHint(blocker) && !postHasCommentHint(blocker)) {
          state.skipped.add(id);
          state.videoBlockStreak = 0;
          state.videoBlockerId = "";
        }
      }
    } else {
      state.videoBlockerId = "";
      state.videoBlockStreak = 0;
    }

    return ok || feedDidMove(beforeFp, beforePos);
  }

  function dispatchFeedWheel(deltaY) {
    const cx = Math.floor(window.innerWidth * 0.38);
    const cy = Math.floor(window.innerHeight * 0.72);
    const hit = document.elementFromPoint(cx, cy);
    const targets = new Set([document.documentElement, document.body]);
    if (isDomElement(hit)) targets.add(hit);
    let walk = hit;
    for (let i = 0; walk && i < 12; i++) {
      if (walk.tagName !== "VIDEO" && isScrollHost(walk)) targets.add(walk);
      walk = walk.parentElement;
    }
    const feed = document.querySelector('[role="feed"]');
    const main = document.querySelector('[role="main"]');
    if (feed) targets.add(feed);
    if (main) targets.add(main);
    for (const el of targets) {
      if (el.tagName === "VIDEO") continue;
      dispatchWheel(el, deltaY);
    }
  }

  function resolveActionButton(el) {
    if (!el) return null;
    let best = el;
    for (const inner of el.querySelectorAll('[role="button"], button')) {
      if (!visible(inner) || !isCompactActionControl(inner)) continue;
      if (inner.getBoundingClientRect().width <= best.getBoundingClientRect().width) {
        best = inner;
      }
    }
    return best;
  }

  function isLikeControl(el) {
    if (!el || !isInMainFeed(el) || isAlreadyLiked(el) || isUnsafeEngagementTarget(el)) return false;
    const post = getArticle(el);
    if (post && isInsideCommentThread(el, post)) return false;
    const label = labelOf(el).toLowerCase();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    const joined = `${label} ${text}`.trim();
    if (!joined) return false;
    if (/unlike|remove like|পছন্দ বাতিল|লাইক সরান/.test(joined)) return false;
    if (/^(comment|মন্তব্য|share|শেয়ার)/i.test(joined)) return false;
    if (LIKE_START.test(label) || LIKE_START.test(text)) return true;
    // Looser: "Like" anywhere as a short control name
    return /(?:^|[\s:])(like|লাইক|পছন্দ)(?:$|[\s:])/i.test(joined) && joined.length < 40;
  }

  function isUnsafeEngagementTarget(el) {
    if (!el || el.nodeType !== 1) return true;
    if (!isActionControlSize(el)) return true;
    const tag = el.tagName;
    if (tag === "A" || tag === "IMG" || tag === "VIDEO" || tag === "PICTURE") return true;
    if (el.closest('a[href*="/photo"], a[href*="fbid="], a[href*="/photos/"]')) return true;
    const href =
      el.closest("a")?.getAttribute("href") ||
      el.getAttribute("href") ||
      "";
    if (/\/photo\/|fbid=|\/photos\//i.test(href)) return true;
    if (!isVideoSurface() && /\/posts\/|\/permalink\/|story_fbid=/i.test(href)) return true;
    const label = (el.getAttribute("aria-label") || "").toLowerCase();
    if (/open photo|view photo|see photo|full.?screen|open video|photo viewer|image viewer/i.test(label)) {
      return true;
    }
    const role = el.getAttribute("role");
    if (role !== "button" && tag !== "BUTTON" && !label) return true;
    return false;
  }

  /** Reels controls are icon buttons stacked beside the player — allow tall ones with counts. */
  function isReelControl(el, { loose = false } = {}) {
    if (!isDomElement(el) || !visible(el)) return false;
    if (isUnsafeClickTarget(el)) return false;
    const r = el.getBoundingClientRect();
    const max = loose ? 260 : 200;
    if (r.width > max || r.height > max) return false;
    if (r.width < 16 || r.height < 16) return false;
    if (el.closest("nav, header, [role='navigation'], [role='banner']")) return false;
    return true;
  }

  /**
   * Reels icon buttons often carry no aria-label of their own — the text sits on
   * a child icon or on the wrapper — so gather every label around the button.
   */
  function reelControlLabel(btn, { includeWrapper = true } = {}) {
    const parts = [btn.getAttribute("aria-label") || "", btn.getAttribute("title") || "", labelOf(btn)];
    const inner = btn.querySelector?.("[aria-label], [title]");
    if (inner) parts.push(inner.getAttribute("aria-label") || inner.getAttribute("title") || "");
    // A wrapper label describes the whole card, so only trust it as a last resort.
    const outer = includeWrapper ? btn.parentElement?.closest?.("[aria-label]") : null;
    if (outer) parts.push(outer.getAttribute("aria-label") || "");
    return parts
      .filter(Boolean)
      .join(" | ")
      .replace(/\s+/g, " ")
      .toLowerCase();
  }

  const REEL_LIKE_TOKEN = /(^|[|\s])(like|লাইক|পছন্দ)([\s:|]|$)/;
  const REEL_COMMENT_TOKEN = /(^|[|\s])(comment|comments|মন্তব্য)([\s:|]|$)/;

  function findReelLikeButton() {
    const pass = (loose) => {
      for (const btn of document.querySelectorAll('[role="button"], button')) {
        if (!isReelControl(btn, { loose }) || !inViewport(btn, loose ? 2.2 : 1.4)) continue;
        if (isAlreadyLiked(btn)) continue;
        const label = reelControlLabel(btn);
        if (/unlike|remove like|পছন্দ বাতিল/.test(label)) continue;
        if (REEL_LIKE_TOKEN.test(label)) return btn;
      }
      return null;
    };
    return pass(false) || pass(true);
  }

  function findReelCommentButton() {
    const pass = (loose) => {
      for (const btn of document.querySelectorAll('[role="button"], button')) {
        if (!isReelControl(btn, { loose }) || !inViewport(btn, loose ? 2.2 : 1.4)) continue;
        const label = reelControlLabel(btn, { includeWrapper: loose });
        if (/share|শেয়ার|messenger|send|forward/.test(label)) continue;
        if (REEL_COMMENT_TOKEN.test(label)) return btn;
      }
      return null;
    };
    return pass(false) || pass(true);
  }

  /** A re-rendered or relabelled button means Facebook accepted the reaction. */
  function reelLikeApplied(btn, beforeMarkup = "") {
    if (!btn?.isConnected) return true;
    if (isAlreadyLiked(btn)) return true;
    // Some Reels builds only swap the icon fill, keeping the aria-label as "Like".
    return Boolean(beforeMarkup) && btn.innerHTML !== beforeMarkup;
  }

  /** What the Reels UI actually exposes, so a miss can be diagnosed from the panel. */
  function reelButtonLabels(limit = 8) {
    const labels = [];
    for (const btn of document.querySelectorAll('[role="button"], button')) {
      if (!visible(btn) || !inViewport(btn, 1.6)) continue;
      if (btn.closest("nav, header, [role='navigation'], [role='banner']")) continue;
      const label = reelControlLabel(btn).trim();
      if (!label) continue;
      const r = btn.getBoundingClientRect();
      labels.push(`${label.slice(0, 20)}(${Math.round(r.width)}x${Math.round(r.height)})`);
      if (labels.length >= limit) break;
    }
    return labels;
  }

  /** Hints must use the same guards as the finders, or eligibility lies and we loop. */
  function postHasLikeHint(post) {
    for (const btn of post.querySelectorAll('[role="button"], button')) {
      if (!visible(btn) || isVideoPlayerChrome(btn, post)) continue;
      if (isInsideCommentThread(btn, post)) continue;
      if (!isInPostActionBarZone(btn, post)) continue;
      const label = (btn.getAttribute("aria-label") || labelOf(btn)).toLowerCase();
      if (/^(like|লাইক|পছন্দ)($|:|\s)/.test(label)) return true;
    }
    return false;
  }

  function postHasCommentHint(post) {
    for (const btn of post.querySelectorAll('[role="button"], button')) {
      if (!visible(btn) || isVideoPlayerChrome(btn, post)) continue;
      if (isInsideCommentThread(btn, post)) continue;
      if (!isInPostActionBarZone(btn, post)) continue;
      const label = (btn.getAttribute("aria-label") || labelOf(btn)).toLowerCase();
      if (/^(comment|মন্তব্য)($|:|\s)/.test(label)) return true;
      if (/write a comment|মন্তব্য/.test(label)) return true;
    }
    return Boolean(findPostCommentComposer(post));
  }

  function isPhotoViewerPath(path = `${location.pathname}${location.search}`) {
    return /\/photo\/|\/photos\/|fbid=/i.test(path);
  }

  async function dismissPhotoViewer() {
    if (!isPhotoViewerPath()) return false;
    pressKey("Escape", 27);
    await delay(350);
    pressKey("Escape", 27);
    await delay(300);
    if (isPhotoViewerPath()) {
      try {
        history.back();
      } catch {
        // ignore
      }
      await delay(600);
    }
    return !isPhotoViewerPath();
  }

  function safeScrollNear(el) {
    if (!el?.scrollIntoView) return;
    try {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    } catch {
      // ignore
    }
  }

  function isCommentOpenControl(el) {
    if (!isActionControlSize(el)) return false;
    const post = getArticle(el);
    if (post && isInsideCommentThread(el, post)) return false;
    if (post && isVideoPlayerChrome(el, post)) return false;
    if (post && !isInPostActionBarZone(el, post)) return false;
    if (!post && !isInMainFeed(el)) return false;
    if (isUnsafeEngagementTarget(el)) return false;
    const label = (el.getAttribute("aria-label") || "").toLowerCase();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    const joined = `${label} ${text}`.trim();
    if (!joined) return false;
    if (/share|শেয়ার|messenger|live|copy|embed|save|hide|report/.test(label)) {
      return false;
    }
    if (/^\d/.test(text) && /comment|মন্তব্য/.test(text)) return false;
    if (/view (all )?\d|see (all )?\d|সব মন্তব্য/.test(joined)) return false;
    if (
      /write a comment|leave a comment|comment as|মন্তব্য লিখ|মন্তব্য কর|add a comment|write a public comment/.test(
        joined
      )
    ) {
      return true;
    }
    if (COMMENT_START.test(label) || COMMENT_START.test(text)) return true;
    if (/^(comment|মন্তব্য)$/i.test(text)) return true;
    if (/\b(comment|মন্তব্য)\b/i.test(label) && label.length < 80) return true;
    return /(?:^|[\s:])(comment|মন্তব্য)(?:$|[\s:])/i.test(joined) && joined.length < 48;
  }

  function isCommentComposer(box) {
    if (!box) return false;
    const editable = box.isContentEditable || box.getAttribute?.("contenteditable") === "true";
    // Reels use a plain <textarea> ("Comment as <name>") instead of a Lexical editor.
    const plainField = box.tagName === "TEXTAREA" || box.tagName === "INPUT";
    const roleTextbox = box.getAttribute?.("role") === "textbox";
    if (!editable && !plainField && !roleTextbox) return false;
    // A non-editable [role="textbox"] is a click-to-activate placeholder. Only
    // Reels need that path; on the feed it would replace a working composer.
    if (!editable && !plainField && !isVideoSurface()) return false;

    const aria = (box.getAttribute("aria-label") || "").toLowerCase();
    const placeholder = (
      box.getAttribute("placeholder") ||
      box.getAttribute("aria-placeholder") ||
      ""
    ).toLowerCase();
    const joined = `${aria} ${placeholder}`;
    if (
      /search|messenger|message|what's on your mind|আপনার মনে|create a post|পোস্ট তৈরি|create post/.test(
        joined
      )
    ) {
      return false;
    }
    if (
      /write a comment|leave a comment|comment as|add a comment|write a public comment|মন্তব্য|comentario|commentaire|kommentar|comment/.test(
        joined
      )
    ) {
      return true;
    }
    // Without a comment-ish label, only a real editor can qualify — that keeps
    // unlabelled search/message fields out.
    if (!editable) return false;

    // Reels have no [role="article"] around the composer, so accept a bare
    // editor there — search/Messenger/post boxes are already excluded above.
    const inPostScope = Boolean(getArticle(box)) || isVideoSurface();
    if (box.getAttribute("data-lexical-editor") === "true" && inPostScope) return true;
    if (roleTextbox && inPostScope) return true;
    if (isVideoSurface() && !box.closest("nav, header, [role='navigation'], [role='banner']")) {
      return true;
    }
    if (
      state.commenting &&
      window.__fbhOverlay?.isPostOverlayRoot?.(box.closest('[role="dialog"], [role="alertdialog"]'))
    ) {
      return true;
    }
    return false;
  }

  function isFillableField(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return true;
    return Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true");
  }

  /** A [role="textbox"] wrapper can hide the real field — drill down to it. */
  function fillableCommentField(box) {
    if (!box || isFillableField(box)) return box || null;
    const inner = box.querySelector?.('textarea, input[type="text"], [contenteditable="true"]');
    return inner && visible(inner) ? inner : box;
  }

  const COMMENT_FIELD_SELECTOR =
    'textarea, input[type="text"], [contenteditable="true"], [role="textbox"]';

  /** Any visible field that calls itself a comment box, ignoring page structure. */
  function findLabelledCommentField({ requireFillable = true } = {}) {
    for (const el of document.querySelectorAll(COMMENT_FIELD_SELECTOR)) {
      if (!visible(el)) continue;
      if (requireFillable && !isFillableField(el)) continue;
      if (el.closest("nav, header, [role='navigation'], [role='banner']")) continue;
      const label = `${el.getAttribute("aria-label") || ""} ${
        el.getAttribute("aria-placeholder") || ""
      } ${el.getAttribute("placeholder") || ""}`.toLowerCase();
      if (/search|messenger|message|what's on your mind|আপনার মনে/.test(label)) continue;
      if (/comment|মন্তব্য/.test(label)) return el;
      // A bare editor inside the reel viewer is the comment box in practice.
      if (!label.trim() && isVideoSurface() && isFillableField(el)) return el;
    }
    return null;
  }

  /**
   * Facebook renders "Comment as <name>" as a click-to-activate placeholder that
   * cannot be typed into — the real editor is mounted only after it is clicked.
   */
  async function activateCommentPlaceholder(box) {
    if (!box || isFillableField(box)) return box || null;
    dispatchHumanClick(box, { reel: true });
    await delay(randBetween(600, 900));
    const opened = fillableCommentField(
      await waitForCommentBox(document, 4000, { preferDialog: true })
    );
    if (isFillableField(opened)) return opened;
    return findLabelledCommentField() || null;
  }

  /** Rejected-candidate detail for the activity panel. */
  function describeEditors(limit = 5) {
    const out = [];
    for (const el of document.querySelectorAll(COMMENT_FIELD_SELECTOR)) {
      if (!visible(el)) continue;
      const label =
        el.getAttribute("aria-label") ||
        el.getAttribute("aria-placeholder") ||
        el.getAttribute("placeholder") ||
        "(no label)";
      const ce = isFillableField(el) ? "typeable" : "placeholder";
      out.push(`${el.tagName.toLowerCase()}/${ce} "${label.replace(/\s+/g, " ").slice(0, 22)}"`);
      if (out.length >= limit) break;
    }
    return out;
  }

  function dedupeContained(els) {
    return els.filter(
      (btn, i, arr) => !arr.some((other, j) => j !== i && other.contains(btn))
    );
  }

  function looksLikeFeedLikeLabel(el) {
    const label = labelOf(el).toLowerCase();
    if (/unlike|remove like|পছন্দ বাতিল|like comment|comment by/.test(label)) return false;
    if (/^(like|লাইক|পছন্দ)($|:|\s)/.test(label)) return true;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    return /^(Like|লাইক|পছন্দ)$/i.test(text);
  }

  function findAnyVisiblePostLikeButton() {
    for (const btn of document.querySelectorAll('[role="button"], button')) {
      if (!visible(btn) || !inViewport(btn, 1.8)) continue;
      if (isUnsafeClickTarget(btn) || isInsidePostDialog(btn) || isUnsafeEngagementTarget(btn)) continue;
      if (looksLikeFeedLikeLabel(btn)) return btn;
    }
    return null;
  }

  /**
   * Action-bar Like/Comment buttons only. The tiny "Like" links under each
   * comment share the label, so size is what separates them.
   */
  function countActionBarButtons(root) {
    let likes = 0;
    let comments = 0;
    for (const btn of root.querySelectorAll('[role="button"]')) {
      const r = btn.getBoundingClientRect();
      if (r.width < 48 || r.height < 22) continue;
      const label = labelOf(btn).toLowerCase();
      // "Unlike" counts too: an already-liked post still has one action bar.
      if (/^(like|unlike|remove like|লাইক|পছন্দ)($|:|\s)/.test(label)) likes += 1;
      if (/^(comment|মন্তব্য)($|:|\s)/.test(label)) comments += 1;
    }
    return { likes, comments };
  }

  /**
   * From an action-bar button, climb to the widest block that still belongs to a
   * single post. The innermost match is only the counts + Like/Comment row, whose
   * text is just a reaction count — logging that gives "Unknown / 53.8K" entries.
   */
  function climbToPostBlock(el) {
    let cur = el;
    let best = null;
    const maxW = Math.max(920, window.innerWidth * 0.72);
    const maxH = window.innerHeight * 3.5;
    for (let i = 0; i < 24 && cur && cur !== document.body; i++) {
      if (cur.getAttribute?.("role") === "feed") break;
      const r = cur.getBoundingClientRect();
      if (r.width > maxW) break;
      if (r.width >= 280 && r.height >= 80 && r.height <= maxH) {
        const counts = countActionBarButtons(cur);
        // A second action bar means we climbed out of the post into the feed list.
        if (counts.likes > 1) break;
        if (counts.likes === 1 && counts.comments >= 1 && counts.comments <= 2) best = cur;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  /**
   * Facebook marks each comment as [role="article"] too, so the innermost match
   * is often a comment. Always climb to the outermost article / feed unit, which
   * is the real post.
   */
  function outermostFeedRoot(el) {
    let article = null;
    let unit = null;
    let cur = el;
    for (let depth = 0; cur && cur !== document.body && depth < 30; depth++) {
      if (cur.getAttribute?.("role") === "feed") break;
      if (cur.getAttribute?.("role") === "article") article = cur;
      else if (!unit && /FeedUnit/i.test(cur.getAttribute?.("data-pagelet") || "")) unit = cur;
      cur = cur.parentElement;
    }
    // Prefer the article: post-scoped guards compare against nested articles, so
    // returning the wrapper instead would make the post look like a comment.
    return article || unit;
  }

  function feedRoots() {
    const set = new Set();
    const selectors = [
      '[role="feed"] [role="article"]',
      '[role="main"] [role="article"]',
      '[role="article"]',
      '[data-pagelet*="FeedUnit"]'
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!visible(el) || isInsidePostDialog(el)) continue;
        const root = outermostFeedRoot(el) || el;
        if (root && visible(root) && !isInsidePostDialog(root)) set.add(root);
      }
    }
    if (set.size) {
      const all = [...set];
      const roots = all.filter((root) => !all.some((other) => other !== root && other.contains(root)));
      // On some Facebook builds the article wraps only the post body and the
      // Like/Comment bar sits outside it — then derive posts from the buttons.
      if (roots.some((root) => root.querySelector('[role="button"], button'))) return roots;
      set.clear();
    }

    for (const btn of document.querySelectorAll('[role="button"]')) {
      if (!visible(btn) || isUnsafeClickTarget(btn) || isInsidePostDialog(btn)) continue;
      if (!looksLikeFeedLikeLabel(btn)) continue;
      const root = getArticle(btn) || climbToPostBlock(btn);
      if (root && !isInsidePostDialog(root)) set.add(root);
    }
    return [...set];
  }

  function depthIn(root, el) {
    let depth = 0;
    let cur = el;
    while (cur && cur !== root) {
      depth += 1;
      cur = cur.parentElement;
    }
    return cur === root ? depth : Infinity;
  }

  function centerScore(el) {
    const r = el.getBoundingClientRect();
    const mid = r.top + r.height / 2;
    return Math.abs(mid - window.innerHeight * 0.45);
  }

  /** Nested reply rows — not the main post Like/Comment bar. */
  function isInsideCommentThread(el, post) {
    if (!el || !post?.contains(el)) return false;
    const label = labelOf(el).toLowerCase();
    if (/like comment|comment by|reply to|react to comment|উত্তর দিন/.test(label)) return true;
    if (el.closest('[aria-label*="Comment by"], [aria-label*="comment by"]')) return true;
    // Only meaningful when post is itself the article; otherwise the post's own
    // article would look like a nested comment.
    if (post.getAttribute?.("role") === "article") {
      const nestedArticle = el.closest('[role="article"]');
      if (nestedArticle && nestedArticle !== post && post.contains(nestedArticle)) return true;
    }
    return false;
  }

  /** Like | Comment | Share row scoped to one feed post (shallowest matching bar). */
  function findPostActionBar(post) {
    if (!post) return null;
    const map = new Map();
    for (const btn of post.querySelectorAll('[role="button"]')) {
      if (!visible(btn) || !isCompactActionControl(btn) || isInsideCommentThread(btn, post)) continue;
      let parent = btn.parentElement;
      for (let i = 0; parent && post.contains(parent) && i < 6; i++) {
        if (!map.has(parent)) map.set(parent, []);
        const bucket = map.get(parent);
        if (!bucket.includes(btn)) bucket.push(btn);
        parent = parent.parentElement;
      }
    }

    let best = null;
    let bestScore = Infinity;
    for (const [container, raw] of map) {
      const buttons = dedupeContained(raw.filter(visible));
      if (buttons.length < 2 || buttons.length > 8) continue;
      const tops = buttons.map((b) => b.getBoundingClientRect().top);
      const avgTop = tops.reduce((a, b) => a + b, 0) / tops.length;
      if (!tops.every((t) => Math.abs(t - avgTop) < 48)) continue;

      buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      let like = null;
      let comment = null;
      for (const b of buttons) {
        if (!like && isPostLikeButton(b, post)) like = b;
        if (!comment && isCommentOpenControl(b) && !isInsideCommentThread(b, post)) comment = b;
      }
      if (!like && !comment) continue;

      const depth = depthIn(post, container);
      const score = depth * 500 + Math.abs(avgTop - window.innerHeight * 0.52);
      if (score < bestScore) {
        bestScore = score;
        best = { container, buttons, like, comment };
      }
    }
    return best;
  }

  function isPostLikeButton(el, post) {
    if (!el || !visible(el)) return false;
    if (isVideoPlayerChrome(el, post)) return false;
    if (post && !isInPostActionBarZone(el, post)) return false;
    if (post && isInsideCommentThread(el, post)) return false;
    if (!post && !isInMainFeed(el)) return false;
    if (isAlreadyLiked(el)) return false;
    if (!isActionControlSize(el)) return false;
    const label = (el.getAttribute("aria-label") || labelOf(el)).toLowerCase();
    if (/unlike|remove like|পছন্দ বাতিল|লাইক সরান|like comment/.test(label)) return false;
    if (/^(like|লাইক|পছন্দ)($|:|\s)/.test(label)) return true;
    if (/\blike this (video|reel|post)\b/.test(label)) return true;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    return /^(Like|লাইক|পছন্দ)$/i.test(text);
  }

  /**
   * Which guard is rejecting the Like button in this post. Purely diagnostic —
   * it mirrors isPostLikeButton so the Activity panel can name the culprit.
   */
  function likeGuardReport(post) {
    const counts = { cand: 0, chrome: 0, thread: 0, zone: 0, size: 0, liked: 0, unsafe: 0, pass: 0 };
    const all = [...post.querySelectorAll('[role="button"], button')];
    const seenLabels = [];
    counts.btns = all.length;
    counts.vis = 0;

    for (const btn of all) {
      const label = (btn.getAttribute("aria-label") || labelOf(btn)).toLowerCase();
      if (seenLabels.length < 6 && label) seenLabels.push(label.slice(0, 16));
      if (!visible(btn)) continue;
      counts.vis += 1;
      if (!/^(like|লাইক|পছন্দ)($|:|\s)/.test(label)) continue;
      counts.cand += 1;
      if (isVideoPlayerChrome(btn, post)) counts.chrome += 1;
      else if (isInsideCommentThread(btn, post)) counts.thread += 1;
      else if (!isInPostActionBarZone(btn, post)) counts.zone += 1;
      else if (!isActionControlSize(btn)) counts.size += 1;
      else if (isAlreadyLiked(btn)) counts.liked += 1;
      else if (isUnsafeEngagementTarget(btn)) counts.unsafe += 1;
      else counts.pass += 1;
    }
    if (!counts.cand) counts.labels = seenLabels;
    return counts;
  }

  function formatLikeGuardReport(post) {
    const r = likeGuardReport(post);
    const pr = post.getBoundingClientRect();
    const shape = `${post.tagName.toLowerCase()} ${Math.round(pr.width)}x${Math.round(pr.height)}@${Math.round(pr.top)} btns ${r.btns}/vis ${r.vis}`;
    if (!r.cand) {
      return `${shape}; no "Like" label; saw: ${(r.labels || []).join(", ") || "none"}`;
    }
    const blocked = Object.entries(r)
      .filter(([key, value]) => !["cand", "labels", "btns", "vis"].includes(key) && value)
      .map(([key, value]) => `${key} ${value}`)
      .join(", ");
    return `${shape}; ${r.cand} like-btn(s): ${blocked || "none blocked"}`;
  }

  function collectPostControls(post) {
    const nodes = [];
    for (const el of post.querySelectorAll('[role="button"], button')) {
      if (!visible(el) || isVideoPlayerChrome(el, post)) continue;
      if (isActionControlSize(el)) nodes.push(el);
    }
    return nodes;
  }

  function findPostLikeButton(post) {
    for (const btn of collectPostControls(post)) {
      if (isPostLikeButton(btn, post)) return resolveActionButton(btn);
    }
    const bar = findPostActionBar(post)?.like;
    return bar ? resolveActionButton(bar) : null;
  }

  function isPostCommentButton(el, post) {
    if (!visible(el) || isInsideCommentThread(el, post)) return false;
    return isCommentOpenControl(el);
  }

  function findPostCommentButton(post) {
    for (const btn of collectPostControls(post)) {
      if (isPostCommentButton(btn, post)) return resolveActionButton(btn);
    }
    const bar = findPostActionBar(post)?.comment;
    return bar ? resolveActionButton(bar) : null;
  }

  function findPostCommentComposer(post) {
    for (const box of findCommentBoxes(post)) {
      if (!visible(box) || isInsideCommentThread(box, post) || isInsidePostDialog(box)) continue;
      return box;
    }
    return null;
  }

  function eligibleFeedPosts(action) {
    return feedRoots()
      .filter((post) => {
        if (!inViewport(post, 1.85)) return false;
        const id = getPostId(post);
        if (!id || state.interacted.has(id) || state.skipped.has(id)) return false;
        if (action === "like") {
          if (state.liked.has(id)) return false;
          return postHasLikeHint(post) || Boolean(findPostLikeButton(post));
        }
        if (action === "comment") {
          if (state.commented.has(id)) return false;
          return postHasCommentHint(post) || Boolean(findPostCommentComposer(post) || findPostCommentButton(post));
        }
        return true;
      })
      .sort((a, b) => centerScore(a) - centerScore(b));
  }

  /** Blur comment UI so feed scroll / next post targeting works again. */
  async function releaseCommentFocus(post, box) {
    try {
      box?.blur?.();
      document.activeElement?.blur?.();
    } catch {
      // ignore
    }

    pressKey("Escape", 27);
    await delay(randBetween(280, 420));
    pressKey("Escape", 27);
    await delay(randBetween(220, 360));

    await abandonCommentDraft(box);
    await closePostDialog();
    collapseSelection();
  }

  function findLikeButtons() {
    const buttons = [];
    for (const post of feedRoots()) {
      const like = findPostLikeButton(post);
      if (like) buttons.push(like);
    }
    return dedupeContained(buttons);
  }

  function findCommentButtons() {
    const buttons = [];
    for (const post of feedRoots()) {
      const btn = findPostCommentButton(post);
      if (btn) buttons.push(btn);
    }
    return dedupeContained(buttons);
  }

  function findCommentBoxes(scope = document) {
    const boxes = [
      ...scope.querySelectorAll('[data-lexical-editor="true"]'),
      ...scope.querySelectorAll('[role="textbox"][contenteditable="true"]'),
      ...scope.querySelectorAll('div[contenteditable="true"][aria-label]'),
      ...scope.querySelectorAll('div[contenteditable="true"]'),
      ...scope.querySelectorAll('[contenteditable="true"]'),
      ...scope.querySelectorAll("textarea"),
      ...scope.querySelectorAll('[role="textbox"]')
    ];
    return dedupeContained(boxes.filter((box) => visible(box) && isCommentComposer(box)));
  }

  async function waitForCommentBox(scope, timeoutMs = 8000, { preferDialog = false } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (preferDialog || state.commenting) {
        for (const dlg of getOpenPostDialogs()) {
          const found = findCommentBoxes(dlg);
          if (found.length) return found[0];
        }
      }
      const local = findCommentBoxes(scope || document).filter(
        (box) => state.commenting || !isInsidePostDialog(box)
      );
      if (local.length) return local[0];
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="complementary"]')) {
        if (!state.commenting && window.__fbhOverlay?.isPostOverlayRoot?.(dlg)) continue;
        const found = findCommentBoxes(dlg);
        if (found.length) return found[0];
      }
      const global = findCommentBoxes(document).filter(
        (box) => state.commenting || !isInsidePostDialog(box)
      );
      if (global.length) return global[0];
      await delay(250);
    }
    return null;
  }

  function pickRandom(list) {
    if (!list.length) return null;
    return list[randBetween(0, list.length - 1)];
  }

  function eligibleLikes() {
    return findLikeButtons().filter((btn) => {
      if (!inViewport(btn, 1.6)) return false;
      if (alreadyInteracted(btn)) return false;
      const id = getPostId(btn);
      return id && !state.liked.has(id) && !state.interacted.has(id);
    });
  }

  function eligibleCommentTargets() {
    const openBoxes = findCommentBoxes().filter((box) => {
      if (!state.commenting && isInsidePostDialog(box)) return false;
      if (!inViewport(box, 1.8)) return false;
      if (alreadyInteracted(box)) return false;
      const id = getPostId(box);
      return id && !state.commented.has(id) && !state.interacted.has(id);
    });
    if (openBoxes.length) {
      return openBoxes.map((box) => ({ kind: "box", el: box, id: getPostId(box) }));
    }

    return findCommentButtons()
      .filter((btn) => {
        if (!inViewport(btn, 1.8)) return false;
        if (alreadyInteracted(btn)) return false;
        const id = getPostId(btn);
        return id && !state.commented.has(id) && !state.interacted.has(id);
      })
      .map((btn) => ({ kind: "button", el: btn, id: getPostId(btn) }));
  }

  function flashTarget(el) {
    if (!el?.animate) return;
    try {
      el.animate(
        [
          { outline: "3px solid #0d9488", outlineOffset: "2px" },
          { outline: "3px solid rgba(13,148,136,0)", outlineOffset: "8px" }
        ],
        { duration: 1200, easing: "ease-out" }
      );
    } catch {
      // ignore animation failures
    }
  }

  function pointerOpts(el) {
    const rect = elementRect(el);
    return {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1
    };
  }

  function dispatchHumanClick(el, clickOpts = {}) {
    if (!el) return false;
    el = resolveActionButton(el) || el;
    if (!clickOpts.allowClose && !clickOpts.reel) {
      if (isUnsafeClickTarget(el)) return false;
      if (isUnsafeEngagementTarget(el)) return false;
      const post = getArticle(el);
      if (post) {
        if (isVideoPlayerChrome(el, post)) return false;
        if (!isInPostActionBarZone(el, post)) return false;
      } else if (!isInMainFeed(el)) {
        return false;
      }
    }
    const opts = pointerOpts(el);
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
    if (clickOpts.nativeClick && typeof el.click === "function") el.click();
    return true;
  }

  function editorText(box) {
    if (box?.tagName === "TEXTAREA" || box?.tagName === "INPUT") {
      return (box.value || "").replace(/\u200b/g, "").trim();
    }
    return (box.innerText || box.textContent || "").replace(/\u200b/g, "").trim();
  }

  function pressEnterOn(el) {
    const opts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true
    };
    el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keypress", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  /**
   * React ignores a direct `.value` write, so go through the native setter and
   * then fire input/change the way a real keystroke would.
   */
  function setFieldValue(field, value) {
    const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    try {
      if (setter) setter.call(field, value);
      else field.value = value;
    } catch {
      field.value = value;
    }
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }

  /** Comment path for <textarea>/<input> composers, e.g. the Reels comment bar. */
  async function fillPlainCommentField(field, want) {
    field.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    await delay(180);
    try {
      field.focus({ preventScroll: true });
    } catch {
      field.focus();
    }
    await delay(200);

    setFieldValue(field, want);
    await delay(280);
    if (normalizeCommentText(field.value) !== normalizeCommentText(want)) {
      setFieldValue(field, "");
      return false;
    }

    const postBtn = findCommentSubmitButton(field);
    const clicked = postBtn ? dispatchHumanClick(postBtn, { reel: isVideoSurface() }) : false;
    if (!clicked) pressEnterOn(field);
    await delay(randBetween(700, 1000));

    // An emptied field means Facebook accepted it; otherwise try the other route.
    if (normalizeCommentText(field.value)) {
      if (clicked) pressEnterOn(field);
      await delay(randBetween(600, 900));
    }
    if (normalizeCommentText(field.value)) {
      setFieldValue(field, "");
      return false;
    }
    return true;
  }

  function collapseSelection() {
    try {
      const sel = window.getSelection();
      if (sel && sel.rangeCount) sel.removeAllRanges();
    } catch {
      // ignore
    }
  }

  function selectEditorContents(box) {
    if (!box) return false;
    try {
      box.focus();
      if (document.activeElement !== box && !box.contains(document.activeElement)) return false;
      const range = document.createRange();
      range.selectNodeContents(box);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch {
      return false;
    }
  }

  function dispatchPaste(box, text) {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    data.setData("text/html", text);
    try {
      box.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: data
        })
      );
    } catch {
      const evt = new Event("paste", { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(evt, "clipboardData", { value: data });
      box.dispatchEvent(evt);
    }
  }

  function clearCommentEditor(root) {
    try {
      root.focus();
      if (selectEditorContents(root)) {
        document.execCommand("delete", false, null);
      }
    } catch {
      // ignore
    }
    if (editorText(root)) {
      try {
        root.textContent = "";
        root.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "deleteContentBackward"
          })
        );
      } catch {
        // ignore
      }
    }
  }

  function normalizeCommentText(value) {
    return String(value || "")
      .replace(/\u200b|\ufeff|\u00a0/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** True only when `got` is the full intended text repeated 2+ times. */
  function isRepeatedCommentText(current, intended) {
    const want = normalizeCommentText(intended);
    const got = normalizeCommentText(current);
    if (!want || !got || got === want) return false;
    const wp = [...want].join("");
    const gp = [...got].join("");
    if (gp.length <= wp.length) return false;
    if (gp.length % wp.length !== 0) return false;
    return wp.repeat(gp.length / wp.length) === gp;
  }

  async function insertTextIntoBox(box, text) {
    const root =
      box.closest?.('[data-lexical-editor="true"]') ||
      (box.getAttribute?.("data-lexical-editor") === "true" ? box : box);
    const want = String(text || "");

    root.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    await delay(250);
    try {
      root.focus({ preventScroll: true });
    } catch {
      root.focus();
    }
    await delay(200);
    clearCommentEditor(root);
    selectEditorContents(root);

    // One method only — never stack paste + insertText + typing.
    try {
      if (document.execCommand("insertText", false, want) && editorText(root)) {
        if (isRepeatedCommentText(editorText(root), want)) {
          clearCommentEditor(root);
          document.execCommand("insertText", false, want);
        }
        return editorText(root).length >= Math.min(2, want.length);
      }
    } catch {
      // continue
    }

    clearCommentEditor(root);
    selectEditorContents(root);
    try {
      const lexical = root.__lexicalEditor;
      if (lexical?._commands) {
        const pasteCmd = [...lexical._commands.keys()].find(
          (c) => c?.type === "PASTE_COMMAND" || String(c).includes("PASTE")
        );
        if (pasteCmd) {
          const data = new DataTransfer();
          data.setData("text/plain", want);
          lexical.dispatchCommand(pasteCmd, new ClipboardEvent("paste", { clipboardData: data }));
          await delay(120);
          if (editorText(root).length >= Math.min(2, want.length)) {
            if (isRepeatedCommentText(editorText(root), want)) {
              clearCommentEditor(root);
              document.execCommand("insertText", false, want);
            }
            return true;
          }
        }
      }
    } catch {
      // continue
    }

    clearCommentEditor(root);
    selectEditorContents(root);
    dispatchPaste(root, want);
    await delay(150);
    const got = normalizeCommentText(editorText(root));
    if (isRepeatedCommentText(got, want)) return false;
    return got === want || (got.length > 0 && [...got].length === [...want].length);
  }

  function findCommentSubmitButton(box) {
    const scopes = [
      box.closest("form"),
      box.closest('[role="article"]'),
      box.closest('[role="dialog"]'),
      box.parentElement,
      box.parentElement?.parentElement,
      box.parentElement?.parentElement?.parentElement
    ].filter(Boolean);

    const seen = new Set();
    for (const scope of scopes) {
      for (const btn of scope.querySelectorAll('[role="button"], button, [aria-label]')) {
        if (seen.has(btn) || !visible(btn)) continue;
        seen.add(btn);
        const label = labelOf(btn).toLowerCase();
        if (!label) continue;
        if (/gif|emoji|sticker|attach|photo|live|avatar|profile|mention/.test(label)) continue;
        if (
          COMMENT_POST_START.test(label) ||
          /^(comment|post|send|মন্তব্য|পোস্ট)$/i.test(label)
        ) {
          if (btn === box || btn.contains(box)) continue;
          return btn;
        }
      }
    }
    return null;
  }

  function dismissUnfinishedCommentDialog() {
    const dialogs = [
      ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')
    ];
    for (const dlg of dialogs) {
      if (!window.__fbhOverlay?.isLeavePageDialog(dlg)) continue;
      const buttons = [...dlg.querySelectorAll('[role="button"], button')];
      const leave = buttons.find((b) =>
        /leave page|leave|ছেড়ে|ছেড়ে|চলে যান/i.test((b.textContent || b.getAttribute("aria-label") || "").trim())
      );
      const stay = buttons.find((b) =>
        /stay on page|stay|থাকুন|এখানে থাক/i.test((b.textContent || b.getAttribute("aria-label") || "").trim())
      );
      // Prefer Leave so automation can continue; draft is cleared separately.
      if (leave) {
        dispatchHumanClick(leave);
        return true;
      }
      if (stay) {
        dispatchHumanClick(stay);
        return true;
      }
    }
    return false;
  }

  async function abandonCommentDraft(box) {
    dismissUnfinishedCommentDialog();
    if (box) clearCommentEditor(box);
    await sendMessage({ type: "CLEAR_COMMENT_DRAFT_MAIN" });
    await delay(200);
    dismissUnfinishedCommentDialog();
  }

  async function typeAndSubmitComment(box, text) {
    if (box?.tagName === "TEXTAREA" || box?.tagName === "INPUT") {
      return fillPlainCommentField(box, normalizeCommentText(text));
    }
    const root =
      box.closest?.('[data-lexical-editor="true"]') ||
      (box.getAttribute?.("contenteditable") === "true" ? box : box);
    const want = normalizeCommentText(text);

    document.querySelectorAll("[data-fbh-target]").forEach((n) => n.removeAttribute("data-fbh-target"));
    try {
      root.setAttribute("data-fbh-target", "comment");
    } catch {
      // ignore
    }

    root.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    await delay(200);
    try {
      root.focus({ preventScroll: true });
    } catch {
      root.focus();
    }
    await delay(250);

    const mainResult = await sendMessage({
      type: "FILL_COMMENT_MAIN",
      text: want
    });

    if (mainResult?.ok) {
      await delay(500);
      // FB often keeps text briefly after a successful post — do not treat that as failure.
      if (normalizeCommentText(editorText(root))) {
        const postBtn = findCommentSubmitButton(root);
        if (postBtn) {
          dispatchHumanClick(postBtn);
          await delay(400);
        }
      }
      // Clear leftover draft so later scrolls do not hit Leave page.
      if (normalizeCommentText(editorText(root))) {
        await abandonCommentDraft(root);
      }
      return true;
    }

    // Single-method isolated fallback (never chain multiple inserts).
    if (
      mainResult?.reason === "duplicate-blocked" ||
      mainResult?.reason === "mismatch" ||
      mainResult?.reason === "busy"
    ) {
      console.warn("[FB Helper] comment fill rejected", mainResult);
      await abandonCommentDraft(root);
      return false;
    }

    clearCommentEditor(root);
    selectEditorContents(root);
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, want);
    } catch {
      inserted = false;
    }
    await delay(150);
    let got = normalizeCommentText(editorText(root));
    if (!got || isRepeatedCommentText(got, want)) {
      console.warn("[FB Helper] comment fill failed", mainResult, got);
      await abandonCommentDraft(root);
      return false;
    }

    const postBtn = findCommentSubmitButton(root);
    if (postBtn) {
      dispatchHumanClick(postBtn);
    } else {
      const enterOpts = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
        composed: true
      };
      root.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
      root.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
    }
    await delay(500);
    if (normalizeCommentText(editorText(root))) {
      await abandonCommentDraft(root);
    }
    return Boolean(inserted || got);
  }

  function isReelsView() {
    const path = location.pathname;
    if (
      path.startsWith("/reel/") ||
      path.startsWith("/reels") ||
      /\/videos\/reel\//.test(path)
    ) {
      return true;
    }
    const params = new URLSearchParams(location.search);
    if (params.get("sk") === "reels") return true;
    if (/reels?/i.test(params.get("ref") || "")) return true;
    return false;
  }

  function isVideoView() {
    const path = location.pathname;
    return (
      isReelsView() ||
      path.startsWith("/watch") ||
      path.startsWith("/videos/") ||
      path.startsWith("/video/")
    );
  }

  function isReelsNavSelected() {
    for (const el of document.querySelectorAll('a[href*="/reels"], a[href*="/watch"]')) {
      const current = (el.getAttribute("aria-current") || "").toLowerCase();
      if (current === "page" || current === "true") return true;
    }
    for (const el of document.querySelectorAll('[aria-current="page"], [aria-selected="true"]')) {
      const t = `${el.getAttribute("aria-label") || ""} ${(el.textContent || "").slice(0, 40)}`
        .replace(/\s+/g, " ")
        .trim();
      if (/^(reels|watch|রিলস)$/i.test(t)) return true;
    }
    return false;
  }

  function isReelsOverlayOpen() {
    for (const el of document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')) {
      const label = (el.getAttribute("aria-label") || "").toLowerCase();
      if (/'s post|এর পোস্ট/.test(label)) continue;
      if (/reel|রিল/.test(label)) return true;
    }
    return false;
  }

  /** Reels/Watch page or reel viewer — stay there, do not bounce to Home. */
  function isVideoSurface() {
    if (isReelsView() || isVideoView()) return true;
    if (isReelsOverlayOpen()) return true;
    if (!isHomeFeedPath() && isReelsNavSelected()) return true;
    return false;
  }

  /** Reels/Watch full-screen player only — never a normal feed inline video. */
  function primaryViewportVideo() {
    if (isHomeFeedPath()) return null;
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      if (!visible(v)) continue;
      if (v.closest('[role="article"], [role="feed"], [data-pagelet*="FeedUnit"]')) continue;
      const r = v.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return bestArea > window.innerWidth * window.innerHeight * 0.22 ? best : null;
  }

  /** Reels / Watch use snap cards — URL or a tall centred player. Never on home feed. */
  function isSnappedVideoFeed() {
    if (isVideoSurface()) return true;
    const path = normalizedPath();
    if (path === "/" || path === "/home.php" || path === "/index.php") return false;
    const video = primaryViewportVideo();
    if (!video) return false;
    const r = video.getBoundingClientRect();
    return r.height >= window.innerHeight * 0.5 && r.width >= window.innerWidth * 0.3;
  }

  /** Document scrolls only when html/body actually overflow (feed, profile, groups). */
  function documentScrollable() {
    const doc = document.scrollingElement || document.documentElement;
    return doc ? doc.scrollHeight - doc.clientHeight > 60 : false;
  }

  function isHomeFeedPath() {
    const path = normalizedPath();
    return path === "/" || path === "/home.php" || path === "/index.php";
  }

  function feedFingerprint() {
    return feedRoots()
      .filter((post) => inViewport(post, 1.6))
      .map((post) => getPostId(post))
      .slice(0, 8)
      .join("|");
  }

  function scrollPositionSignature() {
    const doc = document.scrollingElement || document.documentElement;
    const host = isHomeFeedPath() ? findHomeFeedScroller() : state.scrollHost || findScrollHost();
    const parts = [window.scrollY || 0, doc?.scrollTop || 0];
    for (const el of (isHomeFeedPath() ? allHomeFeedScrollers() : [host]).slice(0, 4)) {
      if (isDomElement(el)) parts.push(scrollerTop(el));
    }
    return parts.join("|");
  }

  function getFeedScrollTargets() {
    const seen = new Set();
    const out = [];
    const add = (el) => {
      if (!isDomElement(el) || seen.has(el)) return;
      seen.add(el);
      out.push(el);
    };
    add(document.scrollingElement);
    add(document.documentElement);
    add(document.body);
    add(document.querySelector('[role="feed"]'));
    add(document.querySelector('[role="main"]'));
    const host = findScrollHost();
    if (host) add(host);
    const cx = Math.floor(window.innerWidth * 0.38);
    const cy = Math.floor(window.innerHeight * 0.72);
    for (const hit of document.elementsFromPoint(cx, cy) || []) {
      if (hit.tagName === "VIDEO" || hit.closest?.("video")) continue;
      let el = hit;
      for (let depth = 0; el && depth < 14; depth++) {
        if (el.tagName === "VIDEO") break;
        if (isPrimaryFeedScroller(el)) add(el);
        if (isScrollHost(el)) add(el);
        el = el.parentElement;
      }
    }
    return out;
  }

  function lastFeedPost() {
    const posts = feedRoots().filter((post) => visible(post) && !isInsidePostDialog(post));
    return posts.length ? posts[posts.length - 1] : null;
  }

  function isMessengerUi(el) {
    return window.__fbhOverlay?.isMessengerUi?.(el) || false;
  }

  function isScrollHost(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (isInsidePostDialog(el) || isMessengerUi(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < window.innerWidth * 0.32) return false;
    if (rect.left > window.innerWidth * 0.55) return false;
    if (el.scrollHeight - el.clientHeight < 60) return false;
    const overflowY = window.getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
  }

  function isPrimaryFeedScroller(el) {
    if (!isScrollHost(el)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.height < window.innerHeight * 0.55) return false;
    if (rect.width < window.innerWidth * 0.28) return false;
    return Boolean(el.querySelector('[role="feed"], [role="article"], [data-pagelet*="FeedUnit"]'));
  }

  /**
   * Use the outermost feed scroller (or the window). Inner overflow boxes
   * recycle the same posts and never trigger Facebook's infinite loader.
   */
  function findScrollHost() {
    state.scrollHost = null;
    state.scrollHostPath = location.pathname;

    const start =
      document.querySelector('[role="main"]') || document.querySelector('[role="feed"]');
    const outer = [];
    let walk = start;
    for (let depth = 0; walk && depth < 16; depth++) {
      if (isPrimaryFeedScroller(walk)) outer.push(walk);
      walk = walk.parentElement;
    }
    if (outer.length) {
      state.scrollHost = outer[outer.length - 1];
      return state.scrollHost;
    }

    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    const stack = document.elementsFromPoint(cx, cy) || [];
    const hits = [];
    for (const hit of stack) {
      if (isMessengerUi(hit)) continue;
      let el = hit;
      for (let depth = 0; el && depth < 14; depth++) {
        if (isInsidePostDialog(el) || isMessengerUi(el)) {
          el = el.parentElement;
          continue;
        }
        if (isPrimaryFeedScroller(el) && !hits.includes(el)) hits.push(el);
        el = el.parentElement;
      }
    }
    if (hits.length) {
      state.scrollHost = hits[hits.length - 1];
      return state.scrollHost;
    }

    return null;
  }

  function dispatchWheel(el, deltaY) {
    const host = isDomElement(el) ? el : document.documentElement;
    const rect = elementRect(host);
    host.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2
      })
    );
  }

  function keyEventTargets() {
    if (isHomeFeedPath()) {
      return [document.body, document.documentElement];
    }
    const targets = new Set([document.body, document.documentElement]);
    const video = primaryViewportVideo();
    if (video) targets.add(video);
    const active = document.activeElement;
    if (active && active !== document.body && active.tagName !== "VIDEO") targets.add(active);
    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    let el = document.elementFromPoint(cx, cy);
    for (let depth = 0; el && depth < 10; depth++) {
      if (el.tagName !== "VIDEO" && !el.closest?.("video")) targets.add(el);
      el = el.parentElement;
    }
    return [...targets];
  }

  function pressKey(key, keyCode) {
    const opts = {
      key,
      code: key,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      composed: true
    };
    for (const el of keyEventTargets()) {
      if (el.tagName === "VIDEO") continue;
      try {
        if (typeof el.focus === "function") el.focus({ preventScroll: true });
      } catch {
        // Some FB nodes are not focusable.
      }
      el.dispatchEvent(new KeyboardEvent("keydown", opts));
      el.dispatchEvent(new KeyboardEvent("keyup", opts));
    }
    window.dispatchEvent(new KeyboardEvent("keydown", opts));
    window.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  function findNextCardButton() {
    const patterns = [
      /next card|next reel|next video|next item|go to next|scroll down|পরের কার্ড|পরবর্তী|পরের ভিডিও|পরের রিল/i,
      /^next$/i
    ];
    for (const el of document.querySelectorAll('[role="button"], [aria-label], button, a[role="link"]')) {
      if (!visible(el)) continue;
      const label = (el.getAttribute("aria-label") || el.textContent || "").trim();
      if (!label) continue;
      if (patterns.some((re) => re.test(label))) return el;
    }
    for (const el of document.querySelectorAll('[role="button"], button')) {
      if (!visible(el)) continue;
      const label = labelOf(el).toLowerCase();
      if (!/down|next|arrow|chevron|নিচে/.test(label)) continue;
      const r = el.getBoundingClientRect();
      if (r.left > window.innerWidth * 0.45 && r.top > window.innerHeight * 0.2) return el;
    }
    return null;
  }

  function findSnapScrollHost() {
    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    for (const hit of document.elementsFromPoint(cx, cy) || []) {
      let el = hit;
      for (let depth = 0; el && depth < 16; depth++) {
        if (el.scrollHeight - el.clientHeight < 60) {
          el = el.parentElement;
          continue;
        }
        const style = window.getComputedStyle(el);
        if (style.scrollSnapType && style.scrollSnapType !== "none") return el;
        if (isScrollHost(el)) return el;
        el = el.parentElement;
      }
    }
    return null;
  }

  /**
   * The reel tray keeps the same URL, so track the playing media too and treat
   * either change as "moved to the next card".
   */
  function cardSignature() {
    const video = primaryViewportVideo();
    const videoPart = video
      ? [
          video.currentSrc || video.src || video.poster || "",
          video.getAttribute("aria-label") || ""
        ].join("@")
      : [...document.querySelectorAll("video")]
          .filter(visible)
          .map((v) => v.currentSrc || v.src || v.poster || "")
          .join("|");
    return `${location.pathname}${location.search}::${videoPart.slice(0, 320)}`;
  }

  async function wheelAdvance() {
    const before = cardSignature();
    const delta = randBetween(500, 1000);
    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    const targets = new Set([document.documentElement, document.body]);
    const video = primaryViewportVideo();
    if (video) targets.add(video);
    const snap = findSnapScrollHost();
    if (snap) targets.add(snap);
    for (const hit of (document.elementsFromPoint(cx, cy) || []).slice(0, 8)) {
      if (isDomElement(hit)) targets.add(hit);
    }
    for (const el of targets) dispatchWheel(el, delta);
    await delay(randBetween(480, 820));
    if (cardSignature() !== before) return true;

    if (snap) {
      const topBefore = snap.scrollTop;
      snap.scrollTop = topBefore + delta;
      await delay(280);
      if (Math.abs(snap.scrollTop - topBefore) > 4) return true;
      if (cardSignature() !== before) return true;
    }
    return false;
  }

  /** Reels are viewport-snapped cards: advance by key / chevron / wheel, not by pixels. */
  async function advanceCard() {
    const before = cardSignature();
    const video = primaryViewportVideo();
    if (video) {
      try {
        video.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }

    const btn = findNextCardButton();
    if (btn) {
      dispatchHumanClick(btn);
      await delay(randBetween(550, 950));
      if (cardSignature() !== before) return true;
    }

    if (await wheelAdvance()) return true;

    pressKey("ArrowDown", 40);
    await delay(randBetween(550, 950));
    if (cardSignature() !== before) return true;

    pressKey("PageDown", 34);
    await delay(randBetween(450, 750));
    return cardSignature() !== before;
  }

  async function scrollViewportBy(px) {
    releaseMediaFocus();
    pauseFeedVideos();
    defocusFeedArticles();
    const beforePos = scrollPositionSignature();
    const delta = Math.max(px, Math.floor(window.innerHeight * 0.82));

    if (isHomeFeedPath()) {
      const beforeFp = feedFingerprint();
      if (await scrollHomeFeedBy(delta, { beforeFp, beforePos })) return true;
      if (getCenterBlockingPost()) return scrollPastCenterPost(beforePos, beforeFp);
      return feedDidMove(beforeFp, beforePos);
    }

    const beforeFeed = feedFingerprint();
    const doc = document.scrollingElement || document.documentElement;
    const targets = getFeedScrollTargets();

    dispatchFeedWheel(delta);

    for (const el of targets) {
      if (!isDomElement(el)) continue;
      if (el === document.documentElement || el === document.body) continue;
      if (el.tagName === "VIDEO" || el.querySelector?.("video")) continue;
      if (typeof el.scrollTop === "number") el.scrollTop += delta;
      dispatchWheel(el, delta);
    }

    window.scrollBy({ top: delta, behavior: "auto" });
    if (doc) doc.scrollTop += delta;
    await delay(randBetween(320, 480));

    if (scrollPositionSignature() !== beforePos || feedFingerprint() !== beforeFeed) return true;

    pressKey("PageDown", 34);
    await delay(randBetween(450, 650));
    if (scrollPositionSignature() !== beforePos || feedFingerprint() !== beforeFeed) return true;

    pressKey("ArrowDown", 40);
    await delay(randBetween(350, 500));
    if (scrollPositionSignature() !== beforePos || feedFingerprint() !== beforeFeed) return true;

    return scrollPastCenterPost(beforePos);
  }

  async function autoScrollOnce() {
    dismissUnfinishedCommentDialog();
    releaseMediaFocus();
    try {
      document.activeElement?.blur?.();
    } catch {
      // ignore
    }
    if (!state.commenting && getOpenPostDialogs().length) {
      await ensureFeedNotBlocked();
    }
    if (isPhotoViewerPath()) {
      await dismissPhotoViewer();
    }
    // Counted before the Reels branch: without this the quota never fills on
    // Reels, so pickPlan() keeps returning "scroll" and never likes or comments.
    state.scrollsSinceAction += 1;

    if (isVideoSurface()) {
      const ok = await advanceCard();
      if (ok) state.stuckScrolls = 0;
      return ok;
    }

    const range = state.settings?.scrollAmountPx || [700, 1400];
    const px = randBetween(range[0], range[1]);

    const beforePos = scrollPositionSignature();
    const before = feedFingerprint();
    const moved = await scrollViewportBy(px);
    if (moved || feedDidMove(before, beforePos)) {
      state.stuckScrolls = 0;
      state.stuckFingerprintCount = 0;
      state.lastStuckFingerprint = "";
      state.lastFeedFingerprint = feedFingerprint();
      return true;
    }

    const after = feedFingerprint();
    if (after && after !== before) {
      state.stuckScrolls = 0;
      state.stuckFingerprintCount = 0;
      state.lastStuckFingerprint = "";
      state.lastFeedFingerprint = after;
      return true;
    }

    if (before) {
      if (before === state.lastStuckFingerprint) state.stuckFingerprintCount += 1;
      else {
        state.lastStuckFingerprint = before;
        state.stuckFingerprintCount = 1;
      }
    }

    if (getCenterBlockingPost() || state.stuckFingerprintCount >= 2) {
      const past = await scrollPastCenterPost(beforePos, before);
      if (past) {
        state.stuckScrolls = 0;
        state.stuckFingerprintCount = 0;
        state.lastStuckFingerprint = "";
        return true;
      }
    }

    state.stuckScrolls += 1;
    if (isHomeFeedPath()) {
      await scrollHomeFeedBy(Math.floor(window.innerHeight * 1.15), { beforeFp: before, beforePos });
    } else {
      window.scrollBy({ top: Math.floor(window.innerHeight * 1.2), behavior: "auto" });
    }
    await delay(randBetween(400, 700));

    if (feedDidMove(before, beforePos)) {
      state.stuckScrolls = 0;
      return true;
    }

    if (state.stuckScrolls >= 8) {
      state.stuckScrolls = 0;
      if (!isHomeFeedPath()) await requestRefresh("feed-stuck");
    }
    return moved;
  }

  async function doReelLikeOnce({ forced = false } = {}) {
    if (!forced) {
      const likeProb = state.settings?.likeChance ?? 1;
      if (!chance(likeProb)) return { ok: false, reason: "skipped", found: 0 };
    }
    releaseMediaFocus();
    const target = findReelLikeButton();
    if (!target) {
      const seen = reelButtonLabels();
      return {
        ok: false,
        reason: "no-target",
        found: 0,
        detail: `Reels Like button not found — saw: ${seen.length ? seen.join(", ") : "no buttons"}`
      };
    }
    const beforeLabel = (target.getAttribute("aria-label") || labelOf(target)).slice(0, 24);
    const beforeMarkup = target.innerHTML;
    dispatchHumanClick(target, { reel: true });
    await delay(randBetween(500, 800));
    // Reels buttons sometimes swallow synthetic events — confirm, then nudge once.
    if (!reelLikeApplied(target, beforeMarkup)) {
      try {
        target.click();
      } catch {
        // ignore
      }
      await delay(randBetween(500, 800));
      if (!reelLikeApplied(target, beforeMarkup)) {
        return {
          ok: false,
          reason: "click-ignored",
          found: 1,
          detail: `Clicked "${beforeLabel}" but the reel did not register it`
        };
      }
    }
    const id = `reel-like-${location.pathname}-${Date.now()}`;
    rememberPost(id, "like");
    await recordActivity({
      id,
      action: "like",
      author: "Reel",
      snippet: labelOf(target) || "Like",
      url: location.href
    });
    return { ok: true, reason: "liked", label: labelOf(target) || "Like", found: 1, eligible: 1 };
  }

  async function doReelCommentOnce(text, { forced = false } = {}) {
    if (!text) return { ok: false, reason: "empty-text", found: 0 };
    if (!forced) {
      const commentProb = state.settings?.commentChance ?? 1;
      if (!chance(commentProb)) return { ok: false, reason: "skipped", found: 0 };
    }
    releaseMediaFocus();
    // Held for the whole attempt: the reel composer lives inside the viewer
    // overlay, and waitForCommentBox only looks past overlays while commenting.
    state.commenting = true;
    try {
      // Reels often keep the composer open in a side panel, and then there is no
      // Comment button left to click.
      let box = fillableCommentField(findCommentBoxes(document).find((el) => inViewport(el, 1.6)));
      if (!box) {
        const btn = findReelCommentButton();
        if (!btn) {
          const seen = reelButtonLabels();
          return {
            ok: false,
            reason: "no-target",
            found: 0,
            detail: `Reels Comment button not found — saw: ${seen.length ? seen.join(", ") : "no buttons"}`
          };
        }
        dispatchHumanClick(btn, { reel: true });
        await delay(randBetween(900, 1400));
        box = fillableCommentField(await waitForCommentBox(document, 6000, { preferDialog: true }));
      }
      // Last resort: the panel is open but the box failed the structural checks.
      if (!box) box = findLabelledCommentField({ requireFillable: false });
      // "Comment as <name>" is a placeholder — clicking it mounts the real editor.
      if (box && !isFillableField(box)) box = await activateCommentPlaceholder(box);

      if (!box || !isFillableField(box)) {
        const editors = describeEditors();
        return {
          ok: false,
          reason: "composer-missing",
          found: 0,
          detail: `Reels comment box not typeable — editors: ${editors.length ? editors.join(", ") : "none"}`
        };
      }
      state.lastCommentBox = box;
      const typed = await typeAndSubmitComment(box, text);
      if (!typed) return { ok: false, reason: "type-failed", found: 1 };
      const id = `reel-comment-${location.pathname}-${Date.now()}`;
      rememberPost(id, "comment");
      await recordActivity({
        id,
        action: "comment",
        author: "Reel",
        snippet: text.slice(0, 40),
        url: location.href,
        commentText: text
      });
      return { ok: true, reason: "commented", label: text.slice(0, 40), found: 1, eligible: 1 };
    } finally {
      state.commenting = false;
      state.lastCommentBox = null;
      releaseMediaFocus();
    }
  }

  async function doLikeOnce({ forced = false } = {}) {
    if (isVideoSurface()) {
      return doReelLikeOnce({ forced });
    }

    if (!forced) {
      const likeProb = state.settings?.likeChance ?? 1;
      if (!chance(likeProb)) return { ok: false, reason: "skipped", found: 0 };
    }

    if (!state.commenting) await ensureFeedNotBlocked();
    if (!(await ensureHomeFeed())) {
      return { ok: false, reason: "not-on-feed", found: 0, detail: "Open facebook.com home feed" };
    }

    const excluded = excludeIds();
    if (getOpenPostDialogs().length) {
      return { ok: false, reason: "overlay-open", found: 0, detail: "Post pop-out still open" };
    }

    const scopedPosts = eligibleFeedPosts("like");
    for (const post of scopedPosts.slice(0, 6)) {
      const id = getPostId(post);
      if (!id || state.liked.has(id) || state.interacted.has(id)) continue;
      const target = findPostLikeButton(post);
      if (!target) {
        if (isFeedVideoPost(post) && !postHasLikeHint(post)) state.skipped.add(id);
        continue;
      }

      defocusFeedArticles();
      const info = describePost(post);
      dispatchHumanClick(target);
      rememberPost(id, "like", post);
      markPostBadge(post, "like");
      await recordActivity({
        id,
        action: "like",
        author: info.author,
        snippet: info.snippet,
        url: info.url || id
      });
      return {
        ok: true,
        reason: "liked",
        label: labelOf(target) || "Like",
        author: info.author,
        snippet: info.snippet,
        found: scopedPosts.length,
        eligible: scopedPosts.length
      };
    }

    // MAIN-world finder — click happens there; only trust compact action-bar hits.
    const main = await sendMessage({
      type: "FIND_CLICK_MAIN",
      action: "like",
      excludeIds: excluded
    });

    if (main?.ok && main?.postId) {
      const id = main.postId || `like-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      rememberPost(id, "like");
      const author = "Feed post";
      const snippet = main.label || "Like";
      await recordActivity({
        id,
        action: "like",
        author,
        snippet,
        url: location.href
      });
      return {
        ok: true,
        reason: "liked",
        label: main.label || "Like",
        author,
        snippet,
        found: 1,
        eligible: 1
      };
    }

    // Fallback: isolated-world selectors
    const allLikeButtons = findLikeButtons();
    const pool = eligibleLikes();
    let target = pickRandom(pool);

    // Last resort: scan the whole document. Post-scoped lookups depend on
    // resolving the post element, which Facebook's markup can defeat.
    if (!target) {
      const loose = findAnyVisiblePostLikeButton();
      if (loose && !isAlreadyLiked(loose) && !alreadyInteracted(loose)) {
        const loosePost = getArticle(loose) || climbToPostBlock(loose);
        const looseId = getPostId(loosePost || loose);
        if (looseId && !state.liked.has(looseId) && !state.interacted.has(looseId)) {
          target = loose;
        }
      }
    }

    if (!target) {
      const probe = await sendMessage({ type: "PROBE_MAIN" });
      const posts = feedRoots();
      const withHint = posts.filter((p) => postHasLikeHint(p)).length;
      const withBar = posts.filter((p) => findPostActionBar(p)?.like).length;
      const centered = [...posts].sort((a, b) => centerScore(a) - centerScore(b))[0];
      const guards = centered ? formatLikeGuardReport(centered) : "no posts";
      console.warn("[FB Helper] no like target", {
        main,
        probe,
        posts: posts.length,
        withHint,
        withBar,
        guards,
        reports: posts.map((p) => formatLikeGuardReport(p)),
        scoped: scopedPosts.length,
        liked: state.liked.size,
        interacted: state.interacted.size,
        skipped: state.skipped.size
      });
      return {
        ok: false,
        reason: "no-target",
        found: allLikeButtons.length,
        eligible: 0,
        detail: posts.length
          ? `${posts.length} posts, hint ${withHint}, bar ${withBar}, eligible ${scopedPosts.length} — ${guards}`
          : "No feed posts — open facebook.com home"
      };
    }

    // Identify by the post, not the button, or every "Like" hashes to one id.
    const targetPost = getArticle(target) || climbToPostBlock(target) || target;
    const id = getPostId(targetPost);
    if (!id || state.liked.has(id) || state.interacted.has(id)) {
      return { ok: false, reason: "already-liked", found: allLikeButtons.length, eligible: pool.length };
    }
    if (isUnsafeEngagementTarget(target)) {
      return { ok: false, reason: "unsafe-target", found: allLikeButtons.length, eligible: pool.length };
    }

    const info = describePost(targetPost);
    dispatchHumanClick(target);
    rememberPost(id, "like", targetPost);
    markPostBadge(targetPost, "like");
    await recordActivity({
      id,
      action: "like",
      author: info.author,
      snippet: info.snippet,
      url: info.url || id
    });
    return {
      ok: true,
      reason: "liked",
      label: "Like",
      author: info.author,
      snippet: info.snippet,
      found: allLikeButtons.length,
      eligible: pool.length
    };
  }

  function findInlineFeedCommentComposer() {
    for (const post of eligibleFeedPosts("comment")) {
      const box = findPostCommentComposer(post);
      if (!box) continue;
      const id = getPostId(post);
      if (!id) continue;
      return { box, postId: id, article: post };
    }
    return null;
  }

  async function openCommentComposer(fromEl, postHint = null) {
    await ensureFeedNotBlocked();

    const post = postHint || (fromEl ? getArticle(fromEl) : null);

    if (!fromEl) {
      const inline = findInlineFeedCommentComposer();
      if (inline) return { box: inline.box, postId: inline.postId, post: inline.article };
    }

    if (post && !fromEl) {
      const box = findPostCommentComposer(post);
      if (box) return { box, postId: getPostId(post), post };
      const commentBtn = findPostCommentButton(post);
      if (commentBtn) {
        dispatchHumanClick(commentBtn);
        await delay(randBetween(900, 1400));
        const opened =
          findPostCommentComposer(post) ||
          (await waitForCommentBox(post, 5000, { preferDialog: true })) ||
          (await waitForCommentBox(document, 3500, { preferDialog: true }));
        if (opened) return { box: opened, postId: getPostId(post), post };
      }
    }

    let mainClick = null;
    let mainPostId = null;

    if (fromEl) {
      if (!isInMainFeed(fromEl) || !isCommentOpenControl(fromEl)) return null;
      const parentPost = getArticle(fromEl);
      dispatchHumanClick(fromEl);
      await delay(randBetween(900, 1400));
      const box =
        (parentPost && findPostCommentComposer(parentPost)) ||
        (await waitForCommentBox(parentPost || null, 5000, { preferDialog: true })) ||
        (await waitForCommentBox(document, 3000, { preferDialog: true }));
      if (box) {
        return {
          box,
          postId: getPostId(fromEl) || getPostId(box),
          post: parentPost
        };
      }
      return null;
    }

    const feedButtons = findCommentButtons().filter((btn) => {
      if (alreadyInteracted(btn)) return false;
      const id = getPostId(btn);
      return id && !state.commented.has(id) && !state.interacted.has(id);
    });
    const picked = pickRandom(feedButtons);
    if (picked) {
      const parentPost = getArticle(picked);
      dispatchHumanClick(picked);
      mainPostId = getPostId(picked);
      await delay(randBetween(1000, 1600));
      const box =
        (parentPost && findPostCommentComposer(parentPost)) ||
        (await waitForCommentBox(parentPost, 5500));
      if (box) return { box, postId: mainPostId || getPostId(box), post: parentPost };
    }

    mainClick = await sendMessage({
      type: "FIND_CLICK_MAIN",
      action: "comment",
      excludeIds: excludeIds()
    });
    mainPostId = mainClick?.postId || null;
    if (mainClick?.ok) {
      await delay(randBetween(1000, 1600));
      const postEl = mainPostId
        ? feedRoots().find((p) => getPostId(p) === mainPostId)
        : null;
      const box =
        (postEl && findPostCommentComposer(postEl)) ||
        (await waitForCommentBox(postEl, 5500));
      if (box) return { box, postId: mainPostId || getPostId(box), post: postEl };
    }

    const placeholders = [
      ...document.querySelectorAll('[role="button"], button')
    ].filter((el) => isCommentOpenControl(el) && !alreadyInteracted(el));

    for (const ph of placeholders.slice(0, 3)) {
      const parentPost = getArticle(ph);
      dispatchHumanClick(ph);
      await delay(900);
      const box =
        (parentPost && findPostCommentComposer(parentPost)) ||
        (await waitForCommentBox(parentPost, 4000));
      if (box) return { box, postId: getPostId(ph) || getPostId(box), post: parentPost };
    }

    const active = document.activeElement;
    if (active && isCommentComposer(active)) {
      const parentPost = getArticle(active);
      return {
        box: active,
        postId: mainPostId || getPostId(active),
        post: parentPost
      };
    }
    if (!mainClick?.ok) console.warn("[FB Helper] comment open failed", mainClick);
    return null;
  }

  async function doCommentOnce(text, { forced = false } = {}) {
    if (!text) return { ok: false, reason: "empty-text", found: 0 };
    if (state.commenting) return { ok: false, reason: "busy", found: 0 };

    if (!forced) {
      const commentProb = state.settings?.commentChance ?? 1;
      if (!chance(commentProb)) return { ok: false, reason: "skipped", found: 0 };
    }

    state.commenting = true;
    try {
      return await doCommentOnceUnlocked(text);
    } finally {
      try {
        await releaseCommentFocus(state.lastCommentPost, state.lastCommentBox);
      } finally {
        state.lastCommentPost = null;
        state.lastCommentBox = null;
        state.commenting = false;
      }
    }
  }

  async function doCommentOnceUnlocked(text) {
    if (isVideoSurface()) {
      return doReelCommentOnce(text, { forced: true });
    }

    await ensureFeedNotBlocked();
    if (!(await ensureHomeFeed())) {
      return { ok: false, reason: "not-on-feed", found: 0, detail: "Open facebook.com home feed" };
    }

    const posts = eligibleFeedPosts("comment");
    for (const post of posts.slice(0, 6)) {
      const id = getPostId(post);
      if (!id) continue;

      state.lastCommentPost = post;
      let opened = await openCommentComposer(null, post);
      if (!opened?.box) {
        const btn = findPostCommentButton(post);
        if (btn) opened = await openCommentComposer(btn, post);
      }

      const box = opened?.box || null;
      if (!box) {
        state.skipped.add(id);
        continue;
      }

      state.lastCommentBox = box;
      const info = describePost(post);
      const typed = await typeAndSubmitComment(box, text);
      if (!typed) continue;

      rememberPost(id, "comment", post);
      markPostBadge(post, "comment");
      await recordActivity({
        id,
        action: "comment",
        author: info.author,
        snippet: info.snippet,
        url: info.url || id,
        commentText: text
      });
      return {
        ok: true,
        reason: "commented",
        label: text.slice(0, 40),
        author: info.author,
        snippet: info.snippet,
        found: posts.length,
        eligible: 1
      };
    }

    let opened = await openCommentComposer(null);
    let box = opened?.box || null;
    let trackedId = opened?.postId || null;
    let info = { author: "Feed post", snippet: "Comment", url: location.href };
    state.lastCommentPost = opened?.post || null;
    state.lastCommentBox = box;

    // This blind open often lands on a post we already commented on. Let it go
    // and keep looking instead of burning the whole turn.
    if (box) {
      const openedId = trackedId || getPostId(box);
      if (openedId && (state.commented.has(openedId) || state.interacted.has(openedId))) {
        await releaseCommentFocus(state.lastCommentPost, box);
        box = null;
        trackedId = null;
        state.lastCommentBox = null;
      } else if (openedId) {
        // Pin the id now: recomputing later can drift when counts re-render.
        trackedId = openedId;
      }
    }

    if (!box) {
      let pool = eligibleCommentTargets();
      if (!pool.length) {
        pool = findCommentButtons()
          .filter((btn) => {
            if (alreadyInteracted(btn)) return false;
            const pid = getPostId(btn);
            return pid && !state.commented.has(pid) && !state.interacted.has(pid);
          })
          .slice(0, 8)
          .map((btn) => ({ kind: "button", el: btn, id: getPostId(btn) }));
      }
      for (const target of pool.slice(0, 4)) {
        if (target.id && (state.commented.has(target.id) || state.interacted.has(target.id))) continue;
        opened = await openCommentComposer(target.el);
        box = opened?.box || null;
        state.lastCommentPost = opened?.post || getArticle(target.el);
        state.lastCommentBox = box;
        if (!box) continue;

        const candidateId = target.id || opened?.postId || getPostId(target.el);
        if (candidateId && (state.commented.has(candidateId) || state.interacted.has(candidateId))) {
          await releaseCommentFocus(state.lastCommentPost, box);
          box = null;
          state.lastCommentBox = null;
          continue;
        }

        trackedId = candidateId;
        info = describePost(target.el);
        break;
      }
    }

    const found = findCommentBoxes().length + findCommentButtons().length;
    if (!box) {
      for (const post of feedRoots()) {
        if (!inViewport(post, 1.6)) continue;
        const pid = getPostId(post);
        if (!pid || state.interacted.has(pid)) continue;
        if (post.querySelector("video") && !findPostCommentButton(post) && !findPostCommentComposer(post)) {
          state.skipped.add(pid);
        }
      }
      const probe = await sendMessage({ type: "PROBE_MAIN" });
      const postCount = feedRoots().length;
      const detail =
        postCount ?
          `${postCount} posts, no composer (${(probe?.commentMatches || []).slice(0, 3).join(" | ") || "none"})`
        : "No feed posts — open facebook.com home";
      try {
        ensureActivityPanel();
        const list = document.querySelector("#fbh-activity-panel .fbh-list");
        if (list) {
          const note = document.createElement("div");
          note.className = "fbh-item comment";
          note.innerHTML = `<div class="fbh-meta"><b class="comment">Comment failed</b></div>
            <div class="fbh-snippet">${escapeHtml(detail)}</div>`;
          list.prepend(note);
        }
      } catch {}
      return {
        ok: false,
        reason: found ? "composer-missing" : "no-target",
        found,
        detail
      };
    }

    const id = trackedId || getPostId(box);
    if (id && (state.commented.has(id) || state.interacted.has(id))) {
      await releaseCommentFocus(state.lastCommentPost, box);
      state.lastCommentBox = null;
      return {
        ok: false,
        reason: "no-new-post",
        found,
        eligible: 0,
        detail: "Every post in view is already commented — scrolling for new ones"
      };
    }

    const typed = await typeAndSubmitComment(box, text);
    if (!typed) {
      return {
        ok: false,
        reason: "type-failed",
        found,
        detail: "Composer opened but Facebook blocked text insert"
      };
    }

    const finalId = id || getPostId(box);
    if (!finalId) {
      return { ok: false, reason: "no-post-id", found, detail: "Could not identify post after comment" };
    }
    rememberPost(finalId, "comment", box);
    markPostBadge(box, "comment");
    await recordActivity({
      id: finalId,
      action: "comment",
      author: info.author,
      snippet: info.snippet,
      url: info.url || finalId,
      commentText: text
    });
    return {
      ok: true,
      reason: "commented",
      label: text.slice(0, 40),
      author: info.author,
      snippet: info.snippet,
      found,
      eligible: 1
    };
  }

  /** Same feed with nothing new left — reload instead of scrolling forever. */
  async function prepareForRefresh() {
    stopLoops();
    dismissUnfinishedCommentDialog();
    await sendMessage({ type: "CLEAR_COMMENT_DRAFT_MAIN" });
    dismissUnfinishedCommentDialog();
    // A reload kills this timer; if it never lands, automation resumes instead
    // of staying stopped forever.
    setTimeout(() => {
      if (state.dead || state.running) return;
      loadSettingsAndMaybeStart().catch(() => {});
    }, 20000);
  }

  async function requestRefresh(reason) {
    if (!state.settings?.autoRefresh) return false;
    if (state.commenting) return false;
    if (Date.now() - state.lastRefreshAt < MIN_REFRESH_GAP_MS) return false;

    state.lastRefreshAt = Date.now();
    await prepareForRefresh();
    const res = await sendMessage({ type: "REQUEST_REFRESH", reason });
    return Boolean(res?.ok);
  }

  function resetScrollQuota({ clearFails = true } = {}) {
    const range = state.settings?.scrollsBeforeAction || [2, 3];
    state.scrollsNeeded = randBetween(range[0], range[1]);
    state.scrollsSinceAction = 0;
    if (clearFails) state.socialFailStreak = 0;
  }

  /**
   * Scroll 3–4 steps → one social action (like OR comment) → scroll again → alternate.
   * Never runs like + comment in the same turn.
   */
  function pickPlan() {
    const s = state.settings;
    const canLike = !!s.autoLike;
    const canComment = !!s.autoComment;
    const canScroll = !!s.autoScroll;

    if (!canLike && !canComment && !canScroll) return "idle";

    // With scroll + social: browse first, then act (repeat).
    if ((canLike || canComment) && canScroll && state.scrollsSinceAction < state.scrollsNeeded) {
      return "scroll";
    }

    // Social is due (after scrolls, or immediately if scroll is off).
    const social = [];
    if (canLike) social.push("like");
    if (canComment) social.push("comment");
    if (!social.length) return canScroll ? "scroll" : "idle";

    if (social.length === 2) {
      if (state.lastSocial === "like") return "comment";
      if (state.lastSocial === "comment") return "like";
      return pickRandom(social);
    }
    return social[0];
  }

  async function attemptSocial(preferred) {
    const s = state.settings;
    dismissUnfinishedCommentDialog();
    if (preferred !== "comment" && !state.commenting && !isVideoSurface()) {
      await ensureFeedNotBlocked();
    }

    const failures = [];
    let lastFailure = null;
    const runOne = async (action) => {
      if (action === "like" && s.autoLike) {
        const result = await doLikeOnce({ forced: true });
        if (result?.ok) {
          state.lastSocial = "like";
          return { action: "like", result, all: [{ action: "like", result }] };
        }
        failures.push(`like:${result?.reason || "fail"}`);
        lastFailure = result;
        return null;
      }
      if (action === "comment" && s.autoComment) {
        const result = await doCommentOnce(s.commentText || "Nice!", { forced: true });
        if (result?.ok) {
          state.lastSocial = "comment";
          return { action: "comment", result, all: [{ action: "comment", result }] };
        }
        failures.push(`comment:${result?.reason || "fail"}`);
        lastFailure = result;
        return null;
      }
      return null;
    };

    const markStuckPosts = () => {
      if (isVideoSurface()) return;
      for (const post of feedRoots()) {
        if (!inViewport(post, 1.6)) continue;
        const id = getPostId(post);
        if (!id || state.interacted.has(id)) continue;
        if (postHasLikeHint(post) || postHasCommentHint(post)) continue;
        // An action bar means detection is just failing here — don't blacklist it.
        const bar = findPostActionBar(post);
        if (bar?.like || bar?.comment) continue;
        state.skipped.add(id);
      }
    };

    // Strict 1:1 when both ON — never steal a comment slot with a like fallback
    // (that was causing ~5 likes per 1 comment).
    if (s.autoLike && s.autoComment) {
      const only = preferred === "comment" ? "comment" : "like";
      const success = await runOne(only);
      if (success) return success;
      markStuckPosts();
      return { action: null, result: lastFailure, all: [], failures };
    }

    const only = s.autoComment ? "comment" : "like";
    const success = await runOne(only);
    if (success) return success;
    markStuckPosts();
    return { action: null, result: lastFailure, all: [], failures };
  }

  async function tick() {
    if (state.dead || !extensionAlive()) {
      stopLoops();
      return;
    }
    if (!state.running || state.busy) {
      state.timer = schedule(tick, state.settings?.scrollDelayMs || [3000, 6000]);
      return;
    }

    state.busy = true;
    state.lastTickAt = Date.now();
    let justSocial = false;
    let nextDelayOverride = null;
    let refreshing = false;

    try {
      if (!(await licenseAllowsRun())) return;

      if (!state.commenting && !isVideoSurface()) await ensureFeedNotBlocked();

      const onFeed = isVideoSurface() ? true : await ensureHomeFeed();
      if (!onFeed) {
        nextDelayOverride = [8000, 14000];
        return;
      }

      const plan = pickPlan();
      const surface = isVideoSurface() ? "reels" : "feed";

      if (plan === "scroll") {
        const moved = await autoScrollOnce();
        setStatus(
          `${surface} · scroll ${moved ? "ok" : "FAILED"} · ${state.scrollsSinceAction}/${state.scrollsNeeded} · stuck ${state.stuckScrolls}`
        );
      } else if (plan === "like" || plan === "comment" || plan === "social") {
        await delay(randBetween(200, 450));
        const success = await attemptSocial(plan === "comment" ? "comment" : "like");
        if (success?.result?.ok || (success?.all && success.all.length)) {
          justSocial = true;
          state.lastActionAt = Date.now();
          if (success.action) state.lastSocial = success.action;
          resetScrollQuota();
          setStatus(`${surface} · ${success.action || plan} done`);
        } else {
          state.socialFailStreak += 1;
          const why = (success?.failures || []).join(", ") || "no-target";
          setStatus(`${surface} · ${plan} missed (${why}) · fails ${state.socialFailStreak}`);
          // Reels have no feed posts by design — bouncing to Home would end the session.
          if (!isVideoSurface() && !hasVisibleFeedPosts()) {
            await ensureHomeFeed();
          } else if (state.settings?.autoScroll) {
            resetScrollQuota({ clearFails: false });
            releaseMediaFocus();
            collapseSelection();
            try {
              document.activeElement?.blur?.();
            } catch {
              // ignore
            }
            // Everything nearby is used up, so reach further for fresh posts.
            const exhausted = /no-new-post|already-/.test(why);
            const steps = exhausted ? 3 : state.socialFailStreak >= 2 ? 2 : 1;
            for (let i = 0; i < steps; i++) {
              await autoScrollOnce();
              if (i + 1 < steps) await delay(randBetween(500, 900));
            }
          }
          if (state.socialFailStreak >= REFRESH_AFTER_FAILS) {
            if (isBlockedPage() && !isVideoSurface()) {
              await ensureHomeFeed();
              state.socialFailStreak = 0;
            } else if (!isVideoSurface() && (await requestRefresh("feed-exhausted"))) {
              refreshing = true;
              return;
            } else {
              state.socialFailStreak = 0;
            }
          }
          if (state.socialFailStreak <= 5 || state.socialFailStreak % 4 === 0) {
            ensureActivityPanel();
            const list = document.querySelector("#fbh-activity-panel .fbh-list");
            if (list) {
              const note = document.createElement("div");
              note.className = "fbh-item";
              const detail = success?.result?.detail ? ` — ${success.result.detail}` : "";
              note.innerHTML = `<div class="fbh-meta"><b class="like">Retry</b></div>
                <div class="fbh-snippet">Like/Comment missed (${escapeHtml(why)})${escapeHtml(detail)}. Scrolling #${state.socialFailStreak}</div>`;
              list.prepend(note);
            }
          }
        }
      }
    } catch (err) {
      if (!markDead(err)) {
        console.warn("[FB Helper] tick error", err);
        setStatus(`error: ${String(err?.message || err).slice(0, 120)}`);
        // Go back to scrolling instead of retrying the same failing action.
        resetScrollQuota({ clearFails: false });
      }
    } finally {
      state.busy = false;

      // Reschedule from one place so no error or early return can end the loop.
      if (!state.dead && state.running && !refreshing) {
        const nextDelay =
          nextDelayOverride ||
          (justSocial
            ? state.settings?.actionDelayMs || state.settings?.likeDelayMs || [3500, 7000]
            : state.settings?.scrollDelayMs || [1400, 2800]);
        if (state.timer) clearTimeout(state.timer);
        state.timer = schedule(tick, nextDelay);
      }
    }
  }

  /**
   * Last line of defence: if the loop goes quiet (swallowed rejection, a stuck
   * await, a cleared timer) restart it instead of leaving the page idle.
   */
  function startWatchdog() {
    if (state.watchdog) return;
    state.watchdog = setInterval(() => {
      if (state.dead || !extensionAlive()) return;

      // Enabled in the popup but not looping: bring it back up.
      if (!state.running) {
        if (state.licenseBlocked || !automationEnabled()) return;
        console.warn("[FB Helper] enabled but not running — restarting");
        loadSettingsAndMaybeStart().catch((err) => markDead(err));
        return;
      }

      const silentFor = Date.now() - state.lastTickAt;
      if (state.busy) {
        if (silentFor < 90 * 1000) return;
      } else if (silentFor < 25 * 1000) {
        return;
      }

      console.warn("[FB Helper] loop went quiet — restarting", { silentFor });
      noteInPanel("Resume", `Loop was idle ${Math.round(silentFor / 1000)}s — restarted`);

      state.busy = false;
      if (state.timer) clearTimeout(state.timer);
      state.timer = schedule(tick, [500, 1500]);
    }, 15 * 1000);
  }

  function setStatus(text) {
    try {
      const el = ensureActivityPanel().querySelector(".fbh-status");
      if (el) el.textContent = text;
    } catch {
      // ignore
    }
  }

  function noteInPanel(title, text) {
    try {
      ensureActivityPanel();
      const list = document.querySelector("#fbh-activity-panel .fbh-list");
      if (!list) return;
      const note = document.createElement("div");
      note.className = "fbh-item";
      note.innerHTML = `<div class="fbh-meta"><b class="like">${escapeHtml(title)}</b></div>
        <div class="fbh-snippet">${escapeHtml(text)}</div>`;
      list.prepend(note);
    } catch {
      // ignore
    }
  }

  function stopLoops() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.running = false;
    state.busy = false;
  }

  function startLoops() {
    if (state.dead || !extensionAlive()) return;
    stopLoops();
    if (!state.settings) return;

    ensureScrollHelpers();

    const any =
      state.settings.autoLike ||
      state.settings.autoComment ||
      state.settings.autoScroll;
    if (!any) return;

    state.running = true;
    state.lastTickAt = Date.now();
    resetScrollQuota();
    startWatchdog();
    // First move: scroll / browse a bit
    state.timer = schedule(tick, [1500, 3500]);
  }

  function describeSettings(s) {
    if (!s) return "no settings yet";
    const on = [];
    if (s.autoScroll) on.push("scroll");
    if (s.autoLike) on.push("like");
    if (s.autoComment) on.push("comment");
    return on.length ? `on: ${on.join(" + ")}` : "all toggles OFF";
  }

  function automationEnabled(s = state.settings) {
    return Boolean(s?.autoLike || s?.autoComment || s?.autoScroll);
  }

  async function loadSettingsAndMaybeStart() {
    if (state.dead || !extensionAlive()) {
      setStatus("stopped: extension context gone — refresh the page");
      stopLoops();
      return;
    }

    if (!(await licenseAllowsRun())) {
      setStatus("stopped: license not valid");
      return;
    }
    if (state.dead) return;

    const settings = await sendMessage({ type: "GET_SETTINGS" });
    if (state.dead) return;
    // A missing answer means the worker was asleep — keep the current settings.
    if (settings) state.settings = settings;

    if (!state.settings) {
      setStatus("waiting for background (no settings) — retrying");
      setTimeout(() => loadSettingsAndMaybeStart().catch((err) => markDead(err)), 4000);
      return;
    }

    if (automationEnabled()) {
      setStatus(`starting · ${describeSettings(state.settings)}`);
      startLoops();
    } else {
      setStatus(`idle · ${describeSettings(state.settings)} — turn them on in the popup`);
      stopLoops();
    }
  }

  async function keepAliveTick() {
    window.focus();
    collapseSelection();
    if (state.running) return;
    if (isVideoSurface()) {
      await advanceCard();
      return;
    }
    if (!state.commenting) await ensureFeedNotBlocked();
    await scrollViewportBy(randBetween(80, 180));
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!extensionAlive()) return false;
      if (message?.type === "LICENSE_REVOKED") {
        state.licenseBlocked = true;
        noteInPanel("Stopped", "Background disabled automation (license)");
        setStatus("stopped: background revoked the license");
        stopLoops();
        sendResponse({ ok: true });
        return false;
      }
      if (message?.type === "SETTINGS_UPDATED") {
        loadSettingsAndMaybeStart()
          .then(() => sendResponse({ ok: true }))
          .catch((err) => {
            markDead(err);
            sendResponse({ ok: false, reason: "context" });
          });
        return true;
      }
      if (message?.type === "KEEP_ALIVE_TICK") {
        keepAliveTick().catch((err) => markDead(err));
        sendResponse({ ok: true });
        return false;
      }
      if (message?.type === "PREPARE_REFRESH") {
        if (state.commenting) {
          sendResponse({ ok: false, reason: "commenting" });
          return false;
        }
        state.lastRefreshAt = Date.now();
        prepareForRefresh()
          .then(() => sendResponse({ ok: true }))
          .catch(() => sendResponse({ ok: true }));
        return true;
      }
      if (message?.type === "RUN_ONCE") {
        (async () => {
          const license = await sendMessage({ type: "CHECK_LICENSE" });
          if (state.dead) {
            sendResponse({ ok: false, reason: "context" });
            return;
          }
          if (!license?.valid) {
            sendResponse({ ok: false, reason: "license" });
            return;
          }
          if (!state.settings) {
            state.settings = await sendMessage({ type: "GET_SETTINGS" });
          }
          if (message.action === "like") {
            sendResponse(await doLikeOnce({ forced: true }));
            return;
          }
          if (message.action === "comment") {
            sendResponse(
              await doCommentOnce(message.text || state.settings?.commentText, {
                forced: true
              })
            );
            return;
          }
          if (message.action === "scroll") {
            const ok = await autoScrollOnce();
            sendResponse({ ok, reason: ok ? "scrolled" : "no-target" });
            return;
          }
          sendResponse({ ok: false, reason: "unknown-action" });
        })().catch((err) => {
          markDead(err);
          try {
            sendResponse({ ok: false, reason: "context" });
          } catch {
            // page may already be gone
          }
        });
        return true;
      }
      return false;
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync" || !extensionAlive()) return;
      loadSettingsAndMaybeStart().catch((err) => markDead(err));
    });
  } catch (err) {
    markDead(err);
  }

  setTimeout(() => {
    startWatchdog();
    loadSettingsAndMaybeStart().catch((err) => markDead(err));
    if (extensionAlive()) {
      chrome.storage.local
        .get(ACTIVITY_KEY)
        .then((data) => {
          const entries = Array.isArray(data[ACTIVITY_KEY]) ? data[ACTIVITY_KEY] : [];
          if (entries.length) renderActivityPanel(entries);
        })
        .catch((err) => markDead(err));
    }
  }, 2500);
})();
