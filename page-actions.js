/**
 * MAIN-world helpers for Facebook engagement controls.
 * Structural detection (Like/Comment/Share row) works across languages.
 * Skips posts already marked data-fbh-acted / listed in excludeIds.
 * Only the plain Like button is clicked — the reaction bar is never opened.
 */
(() => {
  function visible(el) {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8 && r.bottom > 0 && r.top < innerHeight + 200;
  }

  function nameOf(el) {
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) return aria;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "")
        .join(" ")
        .trim();
      if (t) return t;
    }
    return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isCompactActionControl(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 12 && r.width <= 360 && r.height >= 12 && r.height <= 80;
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

  /** Reject only controls that actually overlap the media box. */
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

    const midY = er.top + er.height / 2;
    return midY >= ar.top + Math.min(44, ar.height * 0.1);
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

  function isUnsafeEngagementTarget(el) {
    if (!el || el.nodeType !== 1) return true;
    if (!isCompactActionControl(el)) return true;
    const tag = el.tagName;
    if (tag === "A" || tag === "IMG" || tag === "VIDEO" || tag === "PICTURE") return true;
    if (el.closest('a[href*="/photo"], a[href*="fbid="], a[href*="/photos/"]')) return true;
    const href = el.closest("a")?.getAttribute("href") || el.getAttribute("href") || "";
    if (/\/photo\/|fbid=|\/photos\//i.test(href)) return true;
    if (!/\/reel\/|\/reels|\/watch/i.test(location.pathname) && /\/posts\/|\/permalink\/|story_fbid=/i.test(href)) {
      return true;
    }
    const label = (el.getAttribute("aria-label") || "").toLowerCase();
    if (/open photo|view photo|see photo|full.?screen|open video|photo viewer|image viewer/i.test(label)) {
      return true;
    }
    const role = el.getAttribute("role");
    if (role !== "button" && tag !== "BUTTON" && !label) return true;
    return false;
  }

  function clickEl(el) {
    if (!el) return false;
    el = resolveActionButton(el) || el;
    const post = getArticle(el);
    if (!isFeedActionButton(el, post)) return false;
    if (window.__fbhOverlay?.isInsideBlockingOverlay?.(el)) {
      // ok inside overlay when commenting
    } else if (
      el.closest(
        'nav, header, [role="navigation"], [role="banner"], [data-pagelet*="LeftRail"], [data-pagelet*="TopNav"]'
      )
    ) {
      return false;
    }
    const label = nameOf(el).toLowerCase();
    if (/back to previous|facebook menu|messenger|notifications|your profile|create group|groups/i.test(label)) {
      return false;
    }
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...opts, buttons: 1 }));
    el.dispatchEvent(new MouseEvent("mousedown", { ...opts, buttons: 1 }));
    el.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
    return true;
  }

  function simpleHash(str) {
    let h = 0;
    for (let i = 0; i < String(str || "").length; i++) {
      h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    }
    return `h${Math.abs(h)}`;
  }

  /** Comments are articles too — climb to the outermost one, the real post. */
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
    return article || unit;
  }

  function getArticle(el) {
    return outermostFeedRoot(el) || el?.closest?.("div[data-ad-preview]") || null;
  }

  function isInsidePostDialog(el) {
    return window.__fbhOverlay?.isInsideBlockingOverlay(el) || false;
  }

  function isInMainFeed(el) {
    if (!el || isInsidePostDialog(el)) return false;
    const article = getArticle(el);
    if (article && isInsidePostDialog(article)) return false;
    return true;
  }

  function getPostId(el) {
    const article = getArticle(el);
    if (!article) {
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
    const id = simpleHash(`${author}|${text}`);
    article.setAttribute("data-fbh-post-id", id);
    return id;
  }

  function isActed(el, excludeIds, action) {
    const article = getArticle(el);
    if (!article) {
      const id = getPostId(el);
      return Boolean(id && Array.isArray(excludeIds) && excludeIds.includes(id));
    }
    // Prefer per-action flags so one bad mark does not freeze the whole feed unit.
    if (action === "like" && article.getAttribute("data-fbh-liked") === "1") return true;
    if (action === "comment" && article.getAttribute("data-fbh-commented") === "1") return true;
    if (article.getAttribute("data-fbh-acted") === "1") return true;
    const id = getPostId(el);
    if (id && Array.isArray(excludeIds) && excludeIds.includes(id)) return true;
    return false;
  }

  function markActed(el, action) {
    const article = getArticle(el);
    if (!article) return getPostId(el);
    const id = getPostId(el);
    article.setAttribute("data-fbh-acted", "1");
    if (action === "like") article.setAttribute("data-fbh-liked", "1");
    if (action === "comment") article.setAttribute("data-fbh-commented", "1");
    if (id) article.setAttribute("data-fbh-post-id", id);
    return id;
  }

  function centerScore(el) {
    const r = el.getBoundingClientRect();
    const mid = r.top + r.height / 2;
    return Math.abs(mid - innerHeight * 0.45);
  }

  function pickBest(candidates) {
    if (!candidates.length) return null;
    candidates.sort((a, b) => centerScore(a) - centerScore(b));
    return candidates[0];
  }

  function actionBars() {
    const buttons = [...document.querySelectorAll('[role="button"]')].filter(visible);
    const map = new Map();
    for (const btn of buttons) {
      let p = btn.parentElement;
      for (let i = 0; i < 4 && p; i++) {
        if (!map.has(p)) map.set(p, []);
        if (!map.get(p).includes(btn) && p.contains(btn)) {
          const siblings = map.get(p);
          if (!siblings.some((s) => s !== btn && s.contains(btn))) {
            siblings.push(btn);
          }
        }
        p = p.parentElement;
      }
    }

    const bars = [];
    for (const [parent, kids] of map.entries()) {
      const unique = kids.filter(
        (b, i, arr) => visible(b) && !arr.some((o, j) => j !== i && o.contains(b))
      );
      if (unique.length < 3 || unique.length > 8) continue;
      const tops = unique.map((b) => b.getBoundingClientRect().top);
      const avg = tops.reduce((a, b) => a + b, 0) / tops.length;
      if (tops.every((t) => Math.abs(t - avg) < 40)) {
        unique.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        bars.push({ parent, buttons: unique });
      }
    }

    bars.sort((a, b) => {
      const ay = a.buttons[0].getBoundingClientRect().top;
      const by = b.buttons[0].getBoundingClientRect().top;
      return Math.abs(ay - innerHeight * 0.45) - Math.abs(by - innerHeight * 0.45);
    });
    return bars;
  }

  function matchLike(name) {
    const n = String(name || "").toLowerCase();
    if (!n) return false;
    if (/unlike|remove like|পছন্দ বাতিল|লাইক সরান/.test(n)) return false;
    return /(^|\s)(like|লাইক|পছন্দ|me gusta|j['’]aime|curtir|suka)(\s|:|$)/i.test(n) || n === "like";
  }

  function matchComment(name) {
    const n = String(name || "").toLowerCase();
    if (!n) return false;
    if (/share|শেয়ার|view \d|see \d|সব মন্তব্য|like comment|comment by/.test(n)) return false;
    return (
      /(^|\s)(comment|মন্তব্য|comentario|commenter)(\s|:|$)/i.test(n) ||
      /write a comment|leave a comment|add a comment|মন্তব্য লিখ|মন্তব্য কর|comment as/.test(n) ||
      (/\b(comment|মন্তব্য)\b/i.test(n) && n.length < 80)
    );
  }

  function feedPosts() {
    const set = new Set();
    for (const sel of [
      '[role="feed"] [role="article"]',
      '[role="main"] [role="article"]',
      '[role="article"]',
      '[data-pagelet*="FeedUnit"]'
    ]) {
      for (const el of document.querySelectorAll(sel)) {
        if (!visible(el) || isInsidePostDialog(el)) continue;
        const root = outermostFeedRoot(el) || el;
        if (visible(root) && !isInsidePostDialog(root)) set.add(root);
      }
    }
    if (set.size) {
      const roots = [...set];
      return roots.filter((root) => !roots.some((other) => other !== root && other.contains(root)));
    }

    for (const btn of document.querySelectorAll('[role="button"]')) {
      if (!visible(btn) || isInsidePostDialog(btn)) continue;
      const n = nameOf(btn).toLowerCase();
      if (!/^(like|লাইক|পছন্দ)($|:|\s)/.test(n)) continue;
      if (btn.closest("nav, header, [role='navigation'], [role='banner']")) continue;
      let cur = btn.parentElement;
      for (let i = 0; i < 20 && cur && cur !== document.body; i++) {
        if (cur.getAttribute("role") === "feed") break;
        const r = cur.getBoundingClientRect();
        if (r.width >= 280 && r.height >= 80) {
          const hasComment = [...cur.querySelectorAll('[role="button"]')].some((b) =>
            matchComment(nameOf(b))
          );
          if (hasComment) {
            set.add(cur);
            break;
          }
        }
        cur = cur.parentElement;
      }
    }
    return [...set];
  }

  function isInsideCommentThread(el, post) {
    if (!el || !post?.contains(el)) return false;
    const n = nameOf(el).toLowerCase();
    if (/like comment|comment by|reply to|react to comment/.test(n)) return true;
    if (el.closest('[aria-label*="Comment by"], [aria-label*="comment by"]')) return true;
    if (post.getAttribute?.("role") === "article") {
      const nested = el.closest('[role="article"]');
      if (nested && nested !== post && post.contains(nested)) return true;
    }
    return false;
  }

  function isPostLikeButton(el, post) {
    if (!visible(el) || isInsideCommentThread(el, post)) return false;
    if (post && isVideoPlayerChrome(el, post)) return false;
    if (post && !isInPostActionBarZone(el, post)) return false;
    if (!isCompactActionControl(el)) return false;
    if (el.getAttribute("aria-pressed") === "true") return false;
    const n = nameOf(el).toLowerCase();
    if (/unlike|remove like|পছন্দ বাতিল/.test(n)) return false;
    if (/^(like|লাইক|পছন্দ)($|:|\s)/.test(n)) return true;
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    return /^(Like|লাইক|পছন্দ)$/i.test(text);
  }

  function isPostCommentButton(el, post) {
    if (!visible(el) || isInsideCommentThread(el, post)) return false;
    if (post && isVideoPlayerChrome(el, post)) return false;
    if (post && !isInPostActionBarZone(el, post)) return false;
    if (!isCompactActionControl(el)) return false;
    return matchComment(nameOf(el));
  }

  function findPostActionBar(post) {
    const map = new Map();
    for (const btn of post.querySelectorAll('[role="button"]')) {
      if (!visible(btn) || isInsideCommentThread(btn, post)) continue;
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
      const buttons = raw.filter(visible);
      if (buttons.length < 2 || buttons.length > 8) continue;
      const tops = buttons.map((b) => b.getBoundingClientRect().top);
      const avgTop = tops.reduce((a, b) => a + b, 0) / tops.length;
      if (!tops.every((t) => Math.abs(t - avgTop) < 48)) continue;
      buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

      let like = null;
      let comment = null;
      for (const b of buttons) {
        const n = nameOf(b);
        if (!like && matchLike(n) && !isInsideCommentThread(b, post)) like = b;
        if (!comment && matchComment(n) && !isInsideCommentThread(b, post)) comment = b;
      }
      if (!like && !comment) continue;

      let depth = 0;
      let cur = container;
      while (cur && cur !== post) {
        depth += 1;
        cur = cur.parentElement;
      }
      const score = depth * 500 + Math.abs(avgTop - innerHeight * 0.52);
      if (score < bestScore) {
        bestScore = score;
        best = { like, comment };
      }
    }
    return best;
  }

  function findLikeButton(excludeIds) {
    for (const post of feedPosts()) {
      const id = getPostId(post);
      if (id && excludeIds.includes(id)) continue;
      for (const btn of post.querySelectorAll('[role="button"], [aria-label][role="button"]')) {
        if (!isPostLikeButton(btn, post)) continue;
        if (!isActed(btn, excludeIds, "like")) return btn;
      }
    }
    return null;
  }

  function findCommentButton(excludeIds) {
    for (const post of feedPosts()) {
      const id = getPostId(post);
      if (id && excludeIds.includes(id)) continue;
      for (const btn of post.querySelectorAll('[role="button"], [aria-label]')) {
        if (!isPostCommentButton(btn, post)) continue;
        if (!isActed(btn, excludeIds, "comment")) return btn;
      }
    }
    return null;
  }

  function probe(excludeIds) {
    const posts = feedPosts();
    const likes = [];
    const comments = [];
    const samples = [];
    for (const post of posts) {
      for (const el of post.querySelectorAll('[role="button"]')) {
        if (!visible(el)) continue;
        const n = nameOf(el);
        if (!n) continue;
        samples.push(n.slice(0, 60));
        if (matchLike(n) && !isInsideCommentThread(el, post)) likes.push(n.slice(0, 60));
        if (matchComment(n) && !isInsideCommentThread(el, post)) comments.push(n.slice(0, 60));
      }
    }
    return {
      posts: posts.length,
      likeMatches: likes.slice(0, 8),
      commentMatches: comments.slice(0, 8),
      actionBars: posts.length,
      sampleButtons: samples.slice(0, 12),
      hasLike: Boolean(findLikeButton(excludeIds)),
      hasComment: Boolean(findCommentButton(excludeIds))
    };
  }

  window.__fbhFindClick = function __fbhFindClick(action, excludeIds) {
    const list = Array.isArray(excludeIds) ? excludeIds : [];
    const el = action === "comment" ? findCommentButton(list) : findLikeButton(list);
    if (!el) {
      return { ok: false, reason: "no-target", probe: probe(list) };
    }
    const post = getArticle(el);
    const target = resolveActionButton(el) || el;
    if (!isFeedActionButton(target, post) && !/\/reel\/|\/reels|\/watch/i.test(location.pathname)) {
      return { ok: false, reason: "unsafe-target", probe: probe(list) };
    }
    const label = nameOf(target);
    const postId = getPostId(target);
    if (!clickEl(target)) {
      return { ok: false, reason: "click-blocked", probe: probe(list) };
    }
    // Like is complete on click. Comment only opens the composer — content.js
    // marks the post after a successful submit so failed types can retry.
    if (action !== "comment") markActed(target, "like");
    else if (postId) {
      const article = getArticle(target);
      if (article) article.setAttribute("data-fbh-post-id", postId);
    }
    return { ok: true, label, postId, probe: probe(list) };
  };

  window.__fbhProbe = function __fbhProbe(excludeIds) {
    return probe(Array.isArray(excludeIds) ? excludeIds : []);
  };
})();
