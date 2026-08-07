/**
 * MAIN-world helpers for Facebook engagement controls.
 * Structural detection (Like/Comment/Share row) works across languages.
 * Skips posts already marked data-fbh-acted / listed in excludeIds.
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

  function clickEl(el) {
    if (!el) return false;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
    el.dispatchEvent(new PointerEvent("pointerdown", { ...opts, buttons: 1 }));
    el.dispatchEvent(new MouseEvent("mousedown", { ...opts, buttons: 1 }));
    el.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...opts, buttons: 0 }));
    if (typeof el.click === "function") el.click();
    return true;
  }

  function simpleHash(str) {
    let h = 0;
    for (let i = 0; i < String(str || "").length; i++) {
      h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    }
    return `h${Math.abs(h)}`;
  }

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
    if (/share|শেয়ার|view \d|see \d|সব মন্তব্য/.test(n)) return false;
    return (
      /(^|\s)(comment|মন্তব্য|comentario|commenter)(\s|:|$)/i.test(n) ||
      /write a comment|leave a comment|add a comment|মন্তব্য লিখ|মন্তব্য কর|comment as/.test(n)
    );
  }

  function findLikeButton(excludeIds) {
    const candidates = [];
    for (const el of document.querySelectorAll('[role="button"], [aria-label]')) {
      if (!visible(el)) continue;
      if (el.getAttribute("aria-pressed") === "true") continue;
      if (isActed(el, excludeIds, "like")) continue;
      if (matchLike(nameOf(el))) candidates.push(el);
    }
    if (candidates.length) return pickBest(candidates);

    for (const bar of actionBars()) {
      const first = bar.buttons[0];
      const second = bar.buttons[1];
      if (!first || isActed(first, excludeIds, "like")) continue;
      if (first.getAttribute("aria-pressed") === "true") continue;
      const n1 = nameOf(first).toLowerCase();
      const n2 = nameOf(second).toLowerCase();
      if (matchComment(n2) || /share|শেয়ার/.test(n2) || matchLike(n1) || !n1) {
        return first;
      }
    }
    return null;
  }

  function findCommentButton(excludeIds) {
    const candidates = [];
    for (const el of document.querySelectorAll('[role="button"], [aria-label]')) {
      if (!visible(el)) continue;
      if (isActed(el, excludeIds, "comment")) continue;
      if (matchComment(nameOf(el))) candidates.push(el);
    }
    if (candidates.length) return pickBest(candidates);

    for (const bar of actionBars()) {
      const btn = bar.buttons[1];
      if (!btn || isActed(btn, excludeIds, "comment")) continue;
      return btn;
    }
    return null;
  }

  function probe(excludeIds) {
    const likes = [];
    const comments = [];
    const samples = [];
    for (const el of document.querySelectorAll('[role="button"]')) {
      if (!visible(el)) continue;
      const n = nameOf(el);
      if (!n) continue;
      samples.push(n.slice(0, 60));
      if (matchLike(n)) likes.push(n.slice(0, 60));
      if (matchComment(n)) comments.push(n.slice(0, 60));
    }
    const bars = actionBars().length;
    return {
      likeMatches: likes.slice(0, 8),
      commentMatches: comments.slice(0, 8),
      actionBars: bars,
      sampleButtons: samples.slice(0, 20),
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
    const label = nameOf(el);
    const postId = getPostId(el);
    clickEl(el);
    // Like is complete on click. Comment only opens the composer — content.js
    // marks the post after a successful submit so failed types can retry.
    if (action !== "comment") markActed(el, "like");
    else if (postId) {
      const article = getArticle(el);
      if (article) article.setAttribute("data-fbh-post-id", postId);
    }
    return { ok: true, label, postId, probe: probe(list) };
  };

  window.__fbhReact = function __fbhReact(reaction, excludeIds) {
    const list = Array.isArray(excludeIds) ? excludeIds : [];
    const key = String(reaction || "like").toLowerCase();
    const likeBtn = findLikeButton(list);
    if (!likeBtn) return { ok: false, reason: "no-target", probe: probe(list) };

    const postId = getPostId(likeBtn);

    if (key === "like") {
      clickEl(likeBtn);
      markActed(likeBtn, "like");
      return { ok: true, reaction: "like", label: nameOf(likeBtn), postId };
    }

    const r = likeBtn.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      button: 0,
      buttons: 1
    };
    likeBtn.scrollIntoView({ block: "center" });
    likeBtn.dispatchEvent(new MouseEvent("mouseover", opts));
    likeBtn.dispatchEvent(new MouseEvent("mouseenter", opts));
    likeBtn.dispatchEvent(new PointerEvent("pointerdown", opts));
    likeBtn.dispatchEvent(new MouseEvent("mousedown", opts));

    const deadline = Date.now() + 1200;
    let option = null;
    const matchers = {
      love: /^(love|ভালোবাসা)/i,
      care: /^(care|যত্ন)/i,
      haha: /^(haha|হাহা)/i,
      wow: /^(wow|ওয়াও)/i,
      sad: /^(sad|দুঃখ)/i,
      angry: /^(angry|রাগ)/i
    };
    const re = matchers[key];
    while (Date.now() < deadline && !option) {
      for (const el of document.querySelectorAll('[role="button"], [role="menuitem"], [aria-label]')) {
        if (!visible(el)) continue;
        const n = nameOf(el);
        if (re && re.test(n)) {
          option = el;
          break;
        }
      }
    }

    likeBtn.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 }));
    likeBtn.dispatchEvent(new MouseEvent("mouseup", { ...opts, buttons: 0 }));

    if (option) {
      clickEl(option);
      markActed(likeBtn, "like");
      return { ok: true, reaction: key, label: nameOf(option), postId };
    }

    clickEl(likeBtn);
    markActed(likeBtn, "like");
    return { ok: true, reaction: "like", label: nameOf(likeBtn), postId, fallback: true };
  };

  window.__fbhProbe = function __fbhProbe(excludeIds) {
    return probe(Array.isArray(excludeIds) ? excludeIds : []);
  };
})();
