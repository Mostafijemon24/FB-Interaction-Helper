/**
 * MAIN-world helpers for Facebook engagement controls.
 * Structural detection (Like/Comment/Share row) works across languages.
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

  function actionBars() {
    const buttons = [...document.querySelectorAll('[role="button"]')].filter(visible);
    const map = new Map();
    for (const btn of buttons) {
      let p = btn.parentElement;
      // Walk up a bit — FB often wraps each control in nested spans.
      for (let i = 0; i < 4 && p; i++) {
        if (!map.has(p)) map.set(p, []);
        // Only push once per top-level control under this parent
        if (!map.get(p).includes(btn) && p.contains(btn)) {
          const siblings = map.get(p);
          // Prefer direct-ish controls: skip if another already contains this btn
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
      // Horizontal-ish toolbar
      const tops = unique.map((b) => b.getBoundingClientRect().top);
      const avg = tops.reduce((a, b) => a + b, 0) / tops.length;
      if (tops.every((t) => Math.abs(t - avg) < 40)) {
        unique.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        bars.push({ parent, buttons: unique });
      }
    }

    // Prefer bars in viewport center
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

  function findLikeButton() {
    // 1) aria / text match anywhere
    for (const el of document.querySelectorAll('[role="button"], [aria-label]')) {
      if (!visible(el)) continue;
      if (el.getAttribute("aria-pressed") === "true") continue;
      if (matchLike(nameOf(el))) return el;
    }
    // 2) structural: first control in Like/Comment/Share row
    for (const bar of actionBars()) {
      const first = bar.buttons[0];
      const second = bar.buttons[1];
      const n1 = nameOf(first).toLowerCase();
      const n2 = nameOf(second).toLowerCase();
      // If second looks like comment/share, first is likely like even with empty name
      if (matchComment(n2) || /share|শেয়ার/.test(n2) || matchLike(n1) || !n1) {
        if (first.getAttribute("aria-pressed") === "true") continue;
        return first;
      }
    }
    return null;
  }

  function findCommentButton() {
    for (const el of document.querySelectorAll('[role="button"], [aria-label]')) {
      if (!visible(el)) continue;
      if (matchComment(nameOf(el))) return el;
    }
    for (const bar of actionBars()) {
      if (bar.buttons[1]) return bar.buttons[1];
    }
    return null;
  }

  function probe() {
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
      hasLike: Boolean(findLikeButton()),
      hasComment: Boolean(findCommentButton())
    };
  }

  window.__fbhFindClick = function __fbhFindClick(action) {
    const el = action === "comment" ? findCommentButton() : findLikeButton();
    if (!el) {
      return { ok: false, reason: "no-target", probe: probe() };
    }
    const label = nameOf(el);
    clickEl(el);
    return { ok: true, label, probe: probe() };
  };

  window.__fbhReact = function __fbhReact(reaction) {
    const key = String(reaction || "like").toLowerCase();
    const likeBtn = findLikeButton();
    if (!likeBtn) return { ok: false, reason: "no-target", probe: probe() };

    if (key === "like") {
      clickEl(likeBtn);
      return { ok: true, reaction: "like", label: nameOf(likeBtn) };
    }

    // Long-press / hover to open reaction bar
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
      return { ok: true, reaction: key, label: nameOf(option) };
    }

    clickEl(likeBtn);
    return { ok: true, reaction: "like", label: nameOf(likeBtn), fallback: true };
  };

  window.__fbhProbe = function __fbhProbe() {
    return probe();
  };
})();
