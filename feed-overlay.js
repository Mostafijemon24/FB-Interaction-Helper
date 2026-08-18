/**
 * Detect / close Facebook post pop-out layers (feed-overlay.js).
 * Loaded in the content-script world and injected into MAIN before page-actions.js.
 *
 * Never treat the home-feed chrome (fixed body shell) as a post modal —
 * that used to hide every visible post as "inside overlay".
 */
(() => {
  function visible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function labelOf(el) {
    return (
      el.getAttribute("aria-label") ||
      el.getAttribute("aria-placeholder") ||
      el.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
  }

  function isLeavePageDialog(el) {
    const text = (el.textContent || "").replace(/\s+/g, " ");
    return /leave page|haven't finished your comment|মন্তব্য.*শেষ|ছেড়ে যেতে|ছেড়ে যেতে/i.test(text);
  }

  function overlaySizeOk(el) {
    const r = el.getBoundingClientRect();
    return r.width >= window.innerWidth * 0.35 && r.height >= window.innerHeight * 0.28;
  }

  function isMessengerUi(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const blob = `${el.getAttribute?.("aria-label") || ""} ${(el.textContent || "").slice(0, 280)}`;
    if (/'s post|এর পোস্ট|comment as|মন্তব্য কর/i.test(blob)) return false;
    if (
      el.closest?.(
        '[data-pagelet*="Chat"], [data-pagelet*="MWChat"], [aria-label*="Messenger"], a[href*="/messages"]'
      )
    ) {
      return true;
    }
    const label = (el.getAttribute?.("aria-label") || "").toLowerCase();
    if (/chat with|messenger|new message|inbox|responding to a comment/.test(label)) return true;
    const text = (el.textContent || "").replace(/\s+/g, " ").slice(0, 200).toLowerCase();
    if (/is responding to a comment you made/.test(text)) return true;
    return false;
  }

  function looksLikeFeedRoot(el) {
    if (!el) return false;
    const role = el.getAttribute("role");
    if (role === "dialog" || role === "alertdialog" || el.getAttribute("aria-modal") === "true") {
      return false;
    }
    if (el.querySelector('[data-pagelet*="FeedUnit"], [role="feed"]')) return true;
    if (el.querySelectorAll('[role="article"]').length > 2) return true;
    return false;
  }

  function overlayLooksLikePost(el) {
    const labelled = (el.getAttribute("aria-label") || "").replace(/\s+/g, " ");
    const heading = el.querySelector("h1, h2, [role='heading']");
    const title = (heading?.textContent || "").replace(/\s+/g, " ");
    return /'s post|এর পোস্ট|'s photo|'s video/i.test(`${labelled} ${title}`);
  }

  function isReelsOrWatchChrome(el) {
    const labelled = (el.getAttribute("aria-label") || "").toLowerCase();
    if (/'s post|এর পোস্ট/.test(labelled)) return false;
    return /reel|রিল|\bwatch\b|photo viewer|view photo|open photo/i.test(labelled);
  }

  function isPhotoViewerOverlay(el) {
    if (!el || el === document.body) return false;
    const label = (el.getAttribute("aria-label") || "").toLowerCase();
    if (/photo viewer|view photo|open photo|image viewer|full.?screen photo/i.test(label)) return true;
    if (overlayLooksLikePost(el)) return false;
    const role = el.getAttribute("role");
    if (role !== "dialog" && el.getAttribute("aria-modal") !== "true") return false;
    const r = el.getBoundingClientRect();
    if (r.width < window.innerWidth * 0.45 || r.height < window.innerHeight * 0.35) return false;
    const img = el.querySelector('img[src*="fbcdn"], img[src*="scontent"]');
    return Boolean(img && img.getBoundingClientRect().height > window.innerHeight * 0.25);
  }

  function isPostOverlayRoot(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (isLeavePageDialog(el)) return false;
    if (isMessengerUi(el)) return false;
    if (looksLikeFeedRoot(el)) return false;
    if (isReelsOrWatchChrome(el)) return false;
    if (isPhotoViewerOverlay(el)) return false;
    if (!visible(el) || !overlaySizeOk(el)) return false;

    const role = el.getAttribute("role");
    if (role === "dialog" || role === "alertdialog" || el.getAttribute("aria-modal") === "true") {
      return overlayLooksLikePost(el);
    }
    return false;
  }

  function collectOverlayCandidates() {
    return [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')];
  }

  function getBlockingOverlays() {
    return collectOverlayCandidates().filter(isPostOverlayRoot);
  }

  function isInsideBlockingOverlay(el) {
    if (!el) return false;
    const modalHost = el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    if (!modalHost) return false;
    if (looksLikeFeedRoot(modalHost)) return false;
    if (isReelsOrWatchChrome(modalHost)) return false;
    if (isPostOverlayRoot(modalHost)) return true;
    return overlayLooksLikePost(modalHost) && overlaySizeOk(modalHost);
  }

  function findCloseButton(root) {
    if (!root) return null;
    for (const sel of [
      '[aria-label="Close"]',
      '[aria-label="বন্ধ"]',
      '[aria-label="Back to previous page"]'
    ]) {
      for (const btn of root.querySelectorAll(sel)) {
        if (visible(btn)) return btn;
      }
    }
    for (const btn of root.querySelectorAll('[role="button"], button')) {
      if (!visible(btn)) continue;
      const label = (btn.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (/^close$|^close dialog$|^close post$|^বন্ধ$|^বন্ধ করুন$|^back to previous page$/i.test(label)) {
        return btn;
      }
    }
    return null;
  }

  window.__fbhOverlay = {
    visible,
    labelOf,
    isLeavePageDialog,
    isPostOverlayRoot,
    getBlockingOverlays,
    isInsideBlockingOverlay,
    findCloseButton,
    looksLikeFeedRoot,
    isMessengerUi
  };
})();
