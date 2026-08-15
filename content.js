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
    interacted: new Set(),
    scrollsSinceAction: 0,
    scrollsNeeded: 3,
    scrollHost: null,
    scrollHostPath: "",
    lastActionAt: 0,
    lastSocial: null,
    socialFailStreak: 0,
    commenting: false,
    lastRefreshAt: 0,
    dead: false
  };

  /** Consecutive missed react/comment turns that mean "this feed is used up". */
  const REFRESH_AFTER_FAILS = 6;
  const MIN_REFRESH_GAP_MS = 90 * 1000;

  function extensionAlive() {
    try {
      return !state.dead && Boolean(chrome?.runtime?.id);
    } catch {
      return false;
    }
  }

  function markDead(err) {
    const msg = String(err?.message || err || "");
    if (!/Extension context invalidated|Receiving end does not exist/i.test(msg)) {
      return false;
    }
    state.dead = true;
    stopLoops();
    return true;
  }

  async function sendMessage(payload) {
    if (!extensionAlive()) return null;
    try {
      return await chrome.runtime.sendMessage(payload);
    } catch (err) {
      markDead(err);
      return null;
    }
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

  function visible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function inViewport(el, pad = 1.15) {
    const r = el.getBoundingClientRect();
    return r.top >= -40 && r.bottom <= window.innerHeight * pad && r.height > 0;
  }

  function simpleHash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    return `h${Math.abs(h)}`;
  }

  /** Stable-ish post key for "already acted" memory. */
  function getArticle(el) {
    return (
      el?.closest?.('[role="article"]') ||
      el?.closest?.('[data-pagelet*="FeedUnit"]') ||
      el?.closest?.("div[data-ad-preview]") ||
      null
    );
  }

  function getPostId(el) {
    const article = getArticle(el);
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

    const strong = article.querySelector('strong, h2, h3, a[role="link"] span');
    const author = (strong?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);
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
    if (action === "like") state.liked.add(id);
    if (action === "comment") state.commented.add(id);
    const article = getArticle(el);
    if (article) {
      article.setAttribute("data-fbh-acted", "1");
      article.setAttribute("data-fbh-post-id", id);
      if (action === "like") article.setAttribute("data-fbh-liked", "1");
      if (action === "comment") article.setAttribute("data-fbh-commented", "1");
    }
  }

  function alreadyInteracted(el) {
    const article = getArticle(el);
    if (article?.getAttribute("data-fbh-acted") === "1") return true;
    const id = getPostId(el);
    return Boolean(id && state.interacted.has(id));
  }

  function describePost(el) {
    const article = getArticle(el);
    const root = article || el;
    const strong = root?.querySelector?.('strong, h2, h3, a[role="link"] span');
    const author = (strong?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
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

  const ACTIVITY_KEY = "activityLog";
  const ACTIVITY_LIMIT = 40;

  function ensureActivityPanel() {
    let panel = document.getElementById("fbh-activity-panel");
    if (panel) return panel;

    panel = document.createElement("div");
    panel.id = "fbh-activity-panel";
    panel.innerHTML = `
      <div class="fbh-head">
        <strong>FB Helper · Activity</strong>
        <button type="button" class="fbh-hide" aria-label="Hide">×</button>
      </div>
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

  function isLikeControl(el) {
    if (!el || isAlreadyLiked(el)) return false;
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

  function isCommentOpenControl(el) {
    const label = labelOf(el).toLowerCase();
    const text = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    const joined = `${label} ${text}`.trim();
    if (!joined) return false;
    if (/share|শেয়ার|messenger|reels|live|copy|embed|save|hide|report/.test(label)) {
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
    return /(?:^|[\s:])(comment|মন্তব্য)(?:$|[\s:])/i.test(joined) && joined.length < 48;
  }

  function isCommentComposer(box) {
    if (!box?.isContentEditable && box?.getAttribute?.("contenteditable") !== "true") {
      return false;
    }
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
    if (box.getAttribute("data-lexical-editor") === "true" && getArticle(box)) return true;
    if (box.getAttribute("role") === "textbox" && getArticle(box)) return true;
    if (box.closest('[role="dialog"]')) return true;
    return false;
  }

  function dedupeContained(els) {
    return els.filter(
      (btn, i, arr) => !arr.some((other, j) => j !== i && other.contains(btn))
    );
  }

  function feedRoots() {
    const roots = [
      ...document.querySelectorAll('[role="article"], [data-pagelet*="FeedUnit"]')
    ];
    return roots.length ? roots : [document];
  }

  function findLikeButtons() {
    const buttons = [];
    for (const root of feedRoots()) {
      const candidates = root.querySelectorAll(
        '[role="button"][aria-label], div[role="button"], span[role="button"], [aria-label]'
      );
      for (const el of candidates) {
        if (!visible(el)) continue;
        if (!isLikeControl(el)) continue;
        buttons.push(el);
      }

      // Fallback: action-bar text "Like" / "লাইক" when aria is missing or odd.
      if (!buttons.length) {
        for (const el of root.querySelectorAll('[role="button"]')) {
          if (!visible(el) || isAlreadyLiked(el)) continue;
          const text = (el.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
          if (/^(like|লাইক|পছন্দ)$/i.test(text)) buttons.push(el);
        }
      }
    }
    return dedupeContained(buttons);
  }

  function findCommentButtons() {
    const buttons = [];
    for (const root of feedRoots()) {
      for (const el of root.querySelectorAll('[role="button"], [aria-label]')) {
        if (!visible(el)) continue;
        if (!isCommentOpenControl(el)) continue;
        // Skip tiny icon-only noise far from action bars when possible
        buttons.push(el);
      }
    }
    return dedupeContained(buttons);
  }

  function findCommentBoxes(scope = document) {
    const boxes = [
      ...scope.querySelectorAll('[data-lexical-editor="true"]'),
      ...scope.querySelectorAll('[role="textbox"][contenteditable="true"]'),
      ...scope.querySelectorAll('div[contenteditable="true"][aria-label]'),
      ...scope.querySelectorAll('div[contenteditable="true"]'),
      ...scope.querySelectorAll('[contenteditable="true"]')
    ];
    return dedupeContained(boxes.filter((box) => visible(box) && isCommentComposer(box)));
  }

  async function waitForCommentBox(scope, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const local = findCommentBoxes(scope || document);
      if (local.length) return local[0];
      for (const dlg of document.querySelectorAll('[role="dialog"], [role="complementary"]')) {
        const found = findCommentBoxes(dlg);
        if (found.length) return found[0];
      }
      const global = findCommentBoxes(document);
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
    const rect = el.getBoundingClientRect();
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

  function dispatchHumanClick(el) {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    flashTarget(el);
    const opts = pointerOpts(el);
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
    if (typeof el.click === "function") el.click();
  }

  function editorText(box) {
    return (box.innerText || box.textContent || "").replace(/\u200b/g, "").trim();
  }

  function selectEditorContents(box) {
    try {
      box.focus();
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
      selectEditorContents(root);
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      document.execCommand("insertText", false, "");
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

    root.scrollIntoView({ block: "center", behavior: "smooth" });
    await delay(250);
    dispatchHumanClick(root);
    root.focus();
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
      const text = (dlg.textContent || "").replace(/\s+/g, " ");
      if (
        !/leave page|haven't finished your comment|মন্তব্য.*শেষ|ছেড়ে যেতে|ছেড়ে যেতে/i.test(
          text
        )
      ) {
        continue;
      }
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

    flashTarget(root);
    root.scrollIntoView({ block: "center", behavior: "smooth" });
    await delay(200);
    dispatchHumanClick(root);
    root.focus();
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
    return (
      path.startsWith("/reel/") ||
      path.startsWith("/reels") ||
      /\/videos\/reel\//.test(path)
    );
  }

  function isVideoView() {
    return isReelsView() || location.pathname.startsWith("/watch");
  }

  /** Document scrolls only when html/body actually overflow (feed, profile, groups). */
  function documentScrollable() {
    const doc = document.scrollingElement || document.documentElement;
    return doc ? doc.scrollHeight - doc.clientHeight > 60 : false;
  }

  function isScrollHost(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.scrollHeight - el.clientHeight < 60) return false;
    const overflowY = window.getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
  }

  /**
   * Watch / Reels render the feed inside an inner overflow container, so
   * window.scrollBy() silently does nothing there. Find the real host under the
   * viewport centre instead of assuming the document scrolls.
   */
  function findScrollHost() {
    // Facebook is an SPA: a host from the previous route can stay connected.
    if (state.scrollHostPath !== location.pathname) {
      state.scrollHost = null;
      state.scrollHostPath = location.pathname;
    }

    const cached = state.scrollHost;
    if (cached?.isConnected && isScrollHost(cached)) return cached;
    state.scrollHost = null;

    const cx = Math.floor(window.innerWidth / 2);
    const cy = Math.floor(window.innerHeight / 2);
    const stack = document.elementsFromPoint(cx, cy) || [];
    for (const hit of stack) {
      let el = hit;
      for (let depth = 0; el && depth < 14; depth++) {
        if (isScrollHost(el)) {
          state.scrollHost = el;
          return el;
        }
        el = el.parentElement;
      }
    }

    // Fallback: widest scrollable box that covers most of the viewport.
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll('div, main, section, [role="main"]')) {
      if (!isScrollHost(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height < window.innerHeight * 0.4) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    state.scrollHost = best;
    return best;
  }

  function dispatchWheel(el, deltaY) {
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(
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
    document.body.dispatchEvent(new KeyboardEvent("keydown", opts));
    document.dispatchEvent(new KeyboardEvent("keydown", opts));
    document.body.dispatchEvent(new KeyboardEvent("keyup", opts));
    document.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  function findNextCardButton() {
    for (const el of document.querySelectorAll('[role="button"], [aria-label], button')) {
      if (!visible(el)) continue;
      const label = (el.getAttribute("aria-label") || "").toLowerCase();
      if (!label) continue;
      if (/next card|next reel|next video|scroll down|পরের কার্ড|পরবর্তী/.test(label)) {
        return el;
      }
    }
    return null;
  }

  /**
   * The reel tray keeps the same URL, so track the playing media too and treat
   * either change as "moved to the next card".
   */
  function cardSignature() {
    const media = [...document.querySelectorAll("video")]
      .filter(visible)
      .map((v) => v.currentSrc || v.src || "")
      .join("|");
    return `${location.pathname}::${media.slice(0, 300)}`;
  }

  /** Reels are viewport-snapped cards: advance by key / chevron, not by pixels. */
  async function advanceCard() {
    const before = cardSignature();
    const btn = findNextCardButton();
    if (btn) {
      dispatchHumanClick(btn);
      await delay(randBetween(500, 900));
      if (cardSignature() !== before) return true;
    }

    pressKey("ArrowDown", 40);
    await delay(randBetween(500, 900));
    if (cardSignature() !== before) return true;

    pressKey("PageDown", 34);
    await delay(randBetween(400, 700));
    return cardSignature() !== before;
  }

  async function scrollViewportBy(px) {
    const host = findScrollHost();
    if (host) {
      const before = host.scrollTop;
      host.scrollBy({ top: px, behavior: "smooth" });
      await delay(randBetween(320, 520));
      if (Math.abs(host.scrollTop - before) > 4) return true;

      // Smooth scroll can be swallowed by virtualised lists — force it.
      host.scrollTop = before + px;
      await delay(200);
      if (Math.abs(host.scrollTop - before) > 4) return true;

      dispatchWheel(host, px);
      await delay(250);
      if (Math.abs(host.scrollTop - before) > 4) return true;
      state.scrollHost = null;
    }

    if (documentScrollable()) {
      const before = window.scrollY;
      window.scrollBy({ top: px, behavior: "smooth" });
      await delay(randBetween(320, 520));
      if (Math.abs(window.scrollY - before) > 4) return true;
    }

    return false;
  }

  async function autoScrollOnce() {
    dismissUnfinishedCommentDialog();
    await sendMessage({ type: "CLEAR_COMMENT_DRAFT_MAIN" });
    dismissUnfinishedCommentDialog();

    const range = state.settings?.scrollAmountPx || [400, 900];
    const px = randBetween(range[0], range[1]);
    state.scrollsSinceAction += 1;

    if (isReelsView() && (await advanceCard())) return true;
    if (await scrollViewportBy(px)) return true;
    // Watch feed and other snapped players only move on key nav.
    if (isVideoView() && (await advanceCard())) return true;
    return false;
  }

  async function doLikeOnce({ forced = false } = {}) {
    if (!forced) {
      const likeProb = state.settings?.likeChance ?? 1;
      if (!chance(likeProb)) return { ok: false, reason: "skipped", found: 0 };
    }

    const excluded = excludeIds();

    // Primary: MAIN-world structural finder (language-independent).
    const main = await sendMessage({
      type: "FIND_CLICK_MAIN",
      action: "like",
      excludeIds: excluded
    });

    if (main?.ok) {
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
    const target = pickRandom(pool);
    if (!target) {
      const probe = await sendMessage({ type: "PROBE_MAIN" });
      console.warn("[FB Helper] no like target", main, probe);
      return {
        ok: false,
        reason: "no-target",
        found: allLikeButtons.length,
        eligible: 0,
        detail:
          (probe?.sampleButtons || []).slice(0, 5).join(" | ") ||
          main?.reason ||
          "no like control"
      };
    }

    const id = getPostId(target);
    if (!id || state.liked.has(id) || state.interacted.has(id)) {
      return { ok: false, reason: "already-liked", found: allLikeButtons.length, eligible: pool.length };
    }

    const info = describePost(target);
    dispatchHumanClick(target);
    rememberPost(id, "like", target);
    markPostBadge(target, "like");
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

  async function openCommentComposer(fromEl) {
    let mainClick = null;
    let mainPostId = null;

    if (fromEl) {
      const article = getArticle(fromEl) || fromEl;
      dispatchHumanClick(fromEl);
      await delay(1000);
      const box = await waitForCommentBox(article, 4000);
      if (box) return { box, postId: getPostId(fromEl) || getPostId(box) };
    } else {
      mainClick = await sendMessage({
        type: "FIND_CLICK_MAIN",
        action: "comment",
        excludeIds: excludeIds()
      });
      mainPostId = mainClick?.postId || null;
      await delay(randBetween(1000, 1600));
      let box = await waitForCommentBox(document, 5500);
      if (box) return { box, postId: mainPostId || getPostId(box) };
    }

    const placeholders = [
      ...document.querySelectorAll('[role="button"], [aria-label], div[contenteditable="true"]')
    ].filter((el) => {
      if (!visible(el)) return false;
      if (alreadyInteracted(el)) return false;
      const label = labelOf(el).toLowerCase();
      return (
        isCommentOpenControl(el) ||
        /write a comment|write a public comment|মন্তব্য লিখ|comment as/.test(label)
      );
    });

    for (const ph of placeholders.slice(0, 5)) {
      dispatchHumanClick(ph);
      await delay(900);
      const box = await waitForCommentBox(getArticle(ph) || document, 3500);
      if (box) return { box, postId: getPostId(ph) || getPostId(box) };
    }

    const active = document.activeElement;
    if (active && isCommentComposer(active)) {
      return { box: active, postId: mainPostId || getPostId(active) };
    }
    if (!mainClick?.ok) console.warn("[FB Helper] comment open failed", mainClick);
    const late = await waitForCommentBox(document, 3000);
    return late ? { box: late, postId: mainPostId || getPostId(late) } : null;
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
      state.commenting = false;
    }
  }

  async function doCommentOnceUnlocked(text) {
    let opened = await openCommentComposer(null);
    let box = opened?.box || null;
    let trackedId = opened?.postId || null;
    let info = { author: "Feed post", snippet: "Comment", url: location.href };

    if (!box) {
      let pool = eligibleCommentTargets();
      if (!pool.length) {
        pool = findCommentButtons()
          .filter((btn) => {
            if (alreadyInteracted(btn)) return false;
            const id = getPostId(btn);
            return id && !state.commented.has(id) && !state.interacted.has(id);
          })
          .slice(0, 8)
          .map((btn) => ({ kind: "button", el: btn, id: getPostId(btn) }));
      }
      for (const target of pool.slice(0, 3)) {
        opened = await openCommentComposer(target.el);
        box = opened?.box || null;
        if (box) {
          trackedId = target.id || opened?.postId || getPostId(target.el);
          info = describePost(target.el);
          break;
        }
      }
    }

    const found = findCommentBoxes().length + findCommentButtons().length;
    if (!box) {
      const probe = await sendMessage({ type: "PROBE_MAIN" });
      const detail =
        (probe?.sampleButtons || []).slice(0, 6).join(" | ") ||
        "No Comment control/composer on this feed";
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
      return { ok: false, reason: "already-commented", found, eligible: 0 };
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

    const failures = [];
    const runOne = async (action) => {
      if (action === "like" && s.autoLike) {
        const result = await doLikeOnce({ forced: true });
        if (result?.ok) {
          state.lastSocial = "like";
          return { action: "like", result, all: [{ action: "like", result }] };
        }
        failures.push(`like:${result?.reason || "fail"}`);
        return null;
      }
      if (action === "comment" && s.autoComment) {
        const result = await doCommentOnce(s.commentText || "Nice!", { forced: true });
        if (result?.ok) {
          state.lastSocial = "comment";
          return { action: "comment", result, all: [{ action: "comment", result }] };
        }
        failures.push(`comment:${result?.reason || "fail"}`);
        return null;
      }
      return null;
    };

    // Strict 1:1 when both ON — never steal a comment slot with a like fallback
    // (that was causing ~5 likes per 1 comment).
    if (s.autoLike && s.autoComment) {
      const only = preferred === "comment" ? "comment" : "like";
      const success = await runOne(only);
      if (success) return success;
      return { action: null, result: null, all: [], failures };
    }

    const only = s.autoComment ? "comment" : "like";
    const success = await runOne(only);
    if (success) return success;
    return { action: null, result: null, all: [], failures };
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

    const license = await sendMessage({ type: "CHECK_LICENSE" });
    if (state.dead) return;
    if (!license?.valid) {
      stopLoops();
      return;
    }

    state.busy = true;
    let justSocial = false;

    try {
      const plan = pickPlan();

      if (plan === "scroll") {
        await autoScrollOnce();
      } else if (plan === "like" || plan === "comment" || plan === "social") {
        await delay(randBetween(200, 450));
        const success = await attemptSocial(plan === "comment" ? "comment" : "like");
        if (success?.result?.ok || (success?.all && success.all.length)) {
          justSocial = true;
          state.lastActionAt = Date.now();
          if (success.action) state.lastSocial = success.action;
          resetScrollQuota();
        } else {
          state.socialFailStreak += 1;
          const why = (success?.failures || []).join(", ") || "no-target";
          // Browse a short cycle, then retry the same missing action (keeps 1:1 balance).
          if (state.settings.autoScroll) {
            resetScrollQuota({ clearFails: false });
            await autoScrollOnce();
          }
          if (state.socialFailStreak >= REFRESH_AFTER_FAILS) {
            if (await requestRefresh("feed-exhausted")) return;
            state.socialFailStreak = 0;
          }
          if (state.socialFailStreak <= 5 || state.socialFailStreak % 4 === 0) {
            ensureActivityPanel();
            const list = document.querySelector("#fbh-activity-panel .fbh-list");
            if (list) {
              const note = document.createElement("div");
              note.className = "fbh-item";
              note.innerHTML = `<div class="fbh-meta"><b class="like">Retry</b></div>
                <div class="fbh-snippet">Like/Comment missed (${escapeHtml(why)}). Scrolling for new posts #${state.socialFailStreak}</div>`;
              list.prepend(note);
            }
          }
        }
      }
    } catch (err) {
      if (!markDead(err)) console.warn("[FB Helper] tick error", err);
    } finally {
      state.busy = false;
    }

    if (state.dead || !state.running) return;

    const nextDelay = justSocial
      ? state.settings.actionDelayMs || state.settings.likeDelayMs || [3500, 7000]
      : state.settings.scrollDelayMs || [1400, 2800];

    state.timer = schedule(tick, nextDelay);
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

    const any =
      state.settings.autoLike ||
      state.settings.autoComment ||
      state.settings.autoScroll;
    if (!any) return;

    state.running = true;
    resetScrollQuota();
    // First move: scroll / browse a bit
    state.timer = schedule(tick, [1500, 3500]);
  }

  async function loadSettingsAndMaybeStart() {
    if (state.dead || !extensionAlive()) {
      stopLoops();
      return;
    }

    const license = await sendMessage({ type: "CHECK_LICENSE" });
    if (state.dead) return;
    if (!license?.valid) {
      stopLoops();
      return;
    }

    state.settings = await sendMessage({ type: "GET_SETTINGS" });
    if (state.dead) return;
    if (
      state.settings?.autoLike ||
      state.settings?.autoComment ||
      state.settings?.autoScroll
    ) {
      startLoops();
    } else {
      stopLoops();
    }
  }

  async function keepAliveTick() {
    window.focus();
    // Reels/Watch would freeze on window.scrollBy, so nudge the real host.
    await scrollViewportBy(randBetween(40, 120));
    await delay(randBetween(500, 1500));
    await scrollViewportBy(-randBetween(20, 80));
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!extensionAlive()) return false;
      if (message?.type === "LICENSE_REVOKED") {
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
