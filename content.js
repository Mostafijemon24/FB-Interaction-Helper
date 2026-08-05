/**
 * Content script — human-like Facebook feed automation.
 *
 * Rules:
 * 1. Max 1 like per post, max 1 comment per post (tracked by post id).
 * 2. Never blast every post — random skip / random target.
 * 3. Never like+comment the same post in one turn; separate turns only.
 * 4. Scroll several times first, then maybe like OR comment.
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
    scrollsSinceAction: 0,
    scrollsNeeded: 3,
    lastActionAt: 0
  };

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
  function getPostId(el) {
    const article =
      el.closest('[role="article"]') ||
      el.closest('[data-pagelet*="FeedUnit"]') ||
      el.closest("div[data-ad-preview]");

    if (!article) return null;

    const link = article.querySelector(
      'a[href*="/posts/"], a[href*="story_fbid"], a[href*="/permalink/"], a[href*="/videos/"], a[href*="pfbid"]'
    );
    if (link?.href) {
      try {
        const u = new URL(link.href, location.origin);
        return u.origin + u.pathname;
      } catch {
        return link.href.split("?")[0];
      }
    }

    const text = (article.innerText || "").replace(/\s+/g, " ").trim().slice(0, 160);
    if (!text) return null;
    return simpleHash(text);
  }

  function findLikeButtons() {
    const labels = ["like", "me gusta", "j’aime", "gefällt mir", "curtir"];
    const candidates = [
      ...document.querySelectorAll('[aria-label]'),
      ...document.querySelectorAll('[role="button"]')
    ];

    const buttons = [];
    for (const el of candidates) {
      if (!visible(el)) continue;
      const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
      const text = (el.textContent || "").trim().toLowerCase();
      if (el.getAttribute("aria-pressed") === "true") continue;
      if (/unlike|remove like|ya no me gusta/.test(aria)) continue;
      const isLike = labels.some(
        (l) => aria === l || aria.startsWith(`${l} `) || text === l
      );
      if (isLike) buttons.push(el);
    }

    return buttons.filter(
      (btn, i, arr) => !arr.some((other, j) => j !== i && other.contains(btn))
    );
  }

  function findCommentBoxes() {
    const boxes = [
      ...document.querySelectorAll('[role="textbox"][contenteditable="true"]'),
      ...document.querySelectorAll('div[contenteditable="true"][aria-label]')
    ];
    const hints = [
      "write a comment",
      "comment",
      "escribir un comentario",
      "écrire un commentaire",
      "kommentieren"
    ];
    return boxes.filter((box) => {
      if (!visible(box)) return false;
      const aria = (box.getAttribute("aria-label") || "").toLowerCase();
      const placeholder = (box.getAttribute("placeholder") || "").toLowerCase();
      return hints.some((h) => aria.includes(h) || placeholder.includes(h));
    });
  }

  function pickRandom(list) {
    if (!list.length) return null;
    return list[randBetween(0, list.length - 1)];
  }

  function eligibleLikes() {
    return findLikeButtons().filter((btn) => {
      if (!inViewport(btn)) return false;
      const id = getPostId(btn);
      if (!id || state.liked.has(id)) return false;
      // Skip posts already commented this session if we want stricter separation —
      // still allow like on a different post; only block re-like.
      return true;
    });
  }

  function eligibleComments() {
    return findCommentBoxes().filter((box) => {
      if (!inViewport(box)) return false;
      const id = getPostId(box);
      if (!id || state.commented.has(id)) return false;
      return true;
    });
  }

  function dispatchHumanClick(el) {
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    if (typeof el.click === "function") el.click();
  }

  async function typeAndSubmitComment(box, text) {
    box.focus();
    box.scrollIntoView({ block: "center", behavior: "smooth" });
    await delay(randBetween(400, 1100));

    box.textContent = "";
    box.dispatchEvent(
      new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" })
    );

    try {
      document.execCommand("insertText", false, text);
    } catch {
      box.textContent = text;
      box.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          data: text,
          inputType: "insertText"
        })
      );
    }

    await delay(randBetween(500, 1400));

    const enterOpts = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true
    };
    box.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
    box.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
    box.dispatchEvent(new KeyboardEvent("keyup", enterOpts));

    await delay(450);
    const postLabels = ["comment", "post", "publish", "respuesta", "antworten"];
    const nearby = box.closest("form") || box.parentElement?.parentElement || document;
    const postBtn = [...nearby.querySelectorAll('[role="button"], button')].find((btn) => {
      if (!visible(btn)) return false;
      const label = `${btn.getAttribute("aria-label") || ""} ${btn.textContent || ""}`.toLowerCase();
      return postLabels.some((p) => label.includes(p));
    });
    if (postBtn) dispatchHumanClick(postBtn);
  }

  function autoScrollOnce() {
    const range = state.settings?.scrollAmountPx || [400, 900];
    window.scrollBy({
      top: randBetween(range[0], range[1]),
      behavior: "smooth"
    });
    state.scrollsSinceAction += 1;
    return true;
  }

  async function doLikeOnce() {
    const pool = eligibleLikes();
    const target = pickRandom(pool);
    if (!target) return false;

    const id = getPostId(target);
    if (!id || state.liked.has(id)) return false;

    // Extra random skip so we don't hit every eligible post
    const likeProb = state.settings?.likeChance ?? 0.4;
    if (!chance(likeProb)) return false;

    dispatchHumanClick(target);
    state.liked.add(id);
    // If same post was somehow comment-eligible later, still allow only one of each lifetime —
    // we already enforce separate sets.
    return true;
  }

  async function doCommentOnce(text) {
    if (!text) return false;
    const pool = eligibleComments();
    const target = pickRandom(pool);
    if (!target) return false;

    const id = getPostId(target);
    if (!id || state.commented.has(id)) return false;

    const commentProb = state.settings?.commentChance ?? 0.3;
    if (!chance(commentProb)) return false;

    // Never comment a post we just liked in the same burst window if marked —
    // still allow later turns; user asked not to do both on every post.
    // Soft rule: skip if already liked AND random says skip combo.
    if (state.liked.has(id) && chance(0.7)) return false;

    await typeAndSubmitComment(target, text);
    state.commented.add(id);
    return true;
  }

  function resetScrollQuota() {
    const range = state.settings?.scrollsBeforeAction || [2, 5];
    state.scrollsNeeded = randBetween(range[0], range[1]);
    state.scrollsSinceAction = 0;
  }

  /**
   * Decide next move:
   * - Until enough scrolls → scroll only
   * - Then randomly: scroll more | like | comment (one action, never both)
   */
  function pickPlan() {
    const s = state.settings;
    const canLike = !!s.autoLike;
    const canComment = !!s.autoComment;
    const canScroll = !!s.autoScroll;

    if (!canLike && !canComment && !canScroll) return "idle";

    // Need browsing time before social actions
    if ((canLike || canComment) && state.scrollsSinceAction < state.scrollsNeeded) {
      return canScroll ? "scroll" : chance(0.5) ? (canLike ? "like" : "comment") : "wait";
    }

    // Weighted random — often keep scrolling, sometimes like OR comment
    const roll = Math.random();
    if (canScroll && roll < 0.45) return "scroll";

    const social = [];
    if (canLike) social.push("like");
    if (canComment) social.push("comment");

    if (social.length && roll < 0.85) {
      return pickRandom(social);
    }

    return canScroll ? "scroll" : "wait";
  }

  async function tick() {
    if (!state.running || state.busy) {
      state.timer = schedule(tick, state.settings?.scrollDelayMs || [3000, 6000]);
      return;
    }

    const license = await chrome.runtime.sendMessage({ type: "CHECK_LICENSE" });
    if (!license?.valid) {
      stopLoops();
      return;
    }

    state.busy = true;
    let acted = false;

    try {
      const plan = pickPlan();

      if (plan === "scroll") {
        autoScrollOnce();
        acted = true;
      } else if (plan === "like") {
        acted = await doLikeOnce();
        if (acted) {
          state.lastActionAt = Date.now();
          resetScrollQuota();
        } else if (state.settings.autoScroll) {
          autoScrollOnce();
        }
      } else if (plan === "comment") {
        acted = await doCommentOnce(state.settings.commentText);
        if (acted) {
          state.lastActionAt = Date.now();
          resetScrollQuota();
        } else if (state.settings.autoScroll) {
          autoScrollOnce();
        }
      }
    } catch (err) {
      console.warn("[FB Helper] tick error", err);
    } finally {
      state.busy = false;
    }

    // After a social action, wait longer; after scroll, use scroll delay
    const justSocial =
      acted && Date.now() - state.lastActionAt < 2000 && state.scrollsSinceAction === 0;
    const nextDelay = justSocial
      ? state.settings.actionDelayMs || state.settings.likeDelayMs || [8000, 18000]
      : state.settings.scrollDelayMs || [2500, 5500];

    if (state.running) {
      state.timer = schedule(tick, nextDelay);
    }
  }

  function stopLoops() {
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.running = false;
    state.busy = false;
  }

  function startLoops() {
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
    const license = await chrome.runtime.sendMessage({ type: "CHECK_LICENSE" });
    if (!license?.valid) {
      stopLoops();
      return;
    }

    state.settings = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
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

  function keepAliveTick() {
    window.focus();
    window.scrollBy({ top: randBetween(40, 120), behavior: "smooth" });
    setTimeout(() => {
      window.scrollBy({ top: -randBetween(20, 80), behavior: "smooth" });
    }, randBetween(500, 1500));
  }

  // Manual one-shots still respect per-post limits
  async function autoLikeOnce() {
    return doLikeOnce();
  }

  async function autoCommentOnce(text) {
    return doCommentOnce(text || state.settings?.commentText);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "LICENSE_REVOKED") {
      stopLoops();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "SETTINGS_UPDATED") {
      loadSettingsAndMaybeStart().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (message?.type === "KEEP_ALIVE_TICK") {
      keepAliveTick();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "RUN_ONCE") {
      (async () => {
        const license = await chrome.runtime.sendMessage({ type: "CHECK_LICENSE" });
        if (!license?.valid) {
          sendResponse({ ok: false, reason: "license" });
          return;
        }
        if (message.action === "like") await autoLikeOnce();
        if (message.action === "comment") {
          await autoCommentOnce(message.text || state.settings?.commentText);
        }
        if (message.action === "scroll") autoScrollOnce();
        sendResponse({ ok: true });
      })();
      return true;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    loadSettingsAndMaybeStart();
  });

  setTimeout(loadSettingsAndMaybeStart, 2500);
})();
