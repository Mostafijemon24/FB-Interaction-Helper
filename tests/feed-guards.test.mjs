/**
 * Offline checks for feed vs post pop-out guards.
 * Mirrors content.js / page-actions.js rules — update if those change.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

function visible(el) {
  if (!el) return false;
  if (el._hidden) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function labelOf(el) {
  return (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
}

function isLeavePageDialog(dlg) {
  const text = (dlg.textContent || "").replace(/\s+/g, " ");
  return /leave page|haven't finished your comment|মন্তব্য.*শেষ|ছেড়ে যেতে|ছেড়ে যেতে/i.test(text);
}

function isInsidePostDialog(el) {
  return Boolean(el?.closest?.('[role="dialog"], [role="alertdialog"]'));
}

function isPostDetailDialog(dlg) {
  if (!dlg || dlg.getAttribute("role") !== "dialog") return false;
  if (isLeavePageDialog(dlg)) return false;
  if (!visible(dlg)) return false;
  const labelled = (dlg.getAttribute("aria-label") || "").replace(/\s+/g, " ");
  const heading = dlg.querySelector?.("h1, h2, [role='heading']");
  const title = (heading?.textContent || "").replace(/\s+/g, " ");
  if (/'s post|এর পোস্ট|'s photo|'s video/i.test(`${labelled} ${title}`)) return true;
  if (/reel|রিল|\bwatch\b/i.test(labelled)) return false;
  return false;
}

function getArticle(el) {
  return (
    el?.closest?.('[role="article"]') ||
    el?.closest?.('[data-pagelet*="FeedUnit"]') ||
    null
  );
}

function isInMainFeed(el) {
  if (!el || isInsidePostDialog(el)) return false;
  const article = getArticle(el);
  if (!article || isInsidePostDialog(article)) return false;
  return true;
}

function isLikeControl(el) {
  if (!el || !isInMainFeed(el)) return false;
  const label = labelOf(el).toLowerCase();
  return /^(like|লাইক|পছন্দ)($|\s|:)/i.test(label);
}

function createNode(type, { attrs = {}, text = "", children = [], rect, hidden = false } = {}) {
  const node = {
    nodeType: 1,
    tagName: type.toUpperCase(),
    textContent: text,
    children: [],
    _hidden: hidden,
    parentElement: null,
    getAttribute(name) {
      return attrs[name] ?? null;
    },
    setAttribute(name, value) {
      attrs[name] = value;
    },
    getBoundingClientRect() {
      return rect || { width: 40, height: 40, top: 100, left: 100, right: 140, bottom: 140 };
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector.includes("dialog") && cur.getAttribute?.("role") === "dialog") return cur;
        if (selector.includes("alertdialog") && cur.getAttribute?.("role") === "alertdialog") return cur;
        if (selector.includes("article") && cur.getAttribute?.("role") === "article") return cur;
        if (selector.includes("FeedUnit") && cur.getAttribute?.("data-pagelet")?.includes("FeedUnit")) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      const walk = (n) => {
        if (sel.includes("contenteditable") && n.getAttribute?.("contenteditable") === "true") return n;
        if (sel.includes("article") && n.getAttribute?.("role") === "article") return n;
        for (const c of n.children || []) {
          const hit = walk(c);
          if (hit) return hit;
        }
        return null;
      };
      return walk(this);
    },
    querySelectorAll(sel) {
      const out = [];
      const matches = (n) => {
        if (sel.includes("role=\"button\"") && n.getAttribute?.("role") === "button") return true;
        const tag = (n.tagName || "").toLowerCase();
        return Boolean(tag) && new RegExp(`(^|[\\s,])${tag}([\\s,.\\[]|$)`).test(sel);
      };
      const walk = (n) => {
        if (n !== this && matches(n)) out.push(n);
        for (const c of n.children || []) walk(c);
      };
      walk(this);
      return out;
    }
  };
  for (const child of children) {
    child.parentElement = node;
    node.children.push(child);
  }
  return node;
}

function attach(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

describe("post pop-out detection", () => {
  it("detects BBC-style post dialog", () => {
    const dlg = createNode("div", {
      attrs: { role: "dialog", "aria-label": "BBC News বাংলা's Post" },
      text: "Comments Comment as Ayra"
    });
    assert.equal(isPostDetailDialog(dlg), true);
  });

  it("ignores reels viewer dialog", () => {
    const dlg = createNode("div", {
      attrs: { role: "dialog", "aria-label": "Reels" },
      text: "Comment as Ayra Write a comment Trouble playing this video"
    });
    assert.equal(isPostDetailDialog(dlg), false);
  });

  it("ignores leave-page warning", () => {
    const dlg = createNode("div", {
      attrs: { role: "dialog" },
      text: "Leave page? You haven't finished your comment."
    });
    assert.equal(isPostDetailDialog(dlg), false);
  });

  it("ignores hidden dialogs", () => {
    const dlg = createNode("div", {
      attrs: { role: "dialog", "aria-label": "Someone's Post" },
      text: "Someone's Post",
      hidden: true,
      rect: { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }
    });
    assert.equal(isPostDetailDialog(dlg), false);
  });
});

describe("main feed vs dialog targeting", () => {
  it("allows like on feed article action bar", () => {
    const article = createNode("div", { attrs: { role: "article" } });
    const like = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(article, like);
    assert.equal(isInMainFeed(like), true);
    assert.equal(isLikeControl(like), true);
  });

  it("blocks like inside post pop-out", () => {
    const dialog = createNode("div", { attrs: { role: "dialog" }, text: "Page's Post" });
    const article = createNode("div", { attrs: { role: "article" } });
    const commentLike = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(dialog, article);
    attach(article, commentLike);
    assert.equal(isInMainFeed(commentLike), false);
    assert.equal(isLikeControl(commentLike), false);
  });

  it("blocks nav/header buttons without article", () => {
    const close = createNode("div", { attrs: { role: "button", "aria-label": "Close" } });
    assert.equal(isInMainFeed(close), false);
    assert.equal(isLikeControl(close), false);
  });
});

// Mirrors content.js outermostFeedRoot — Facebook marks comments as articles too.
function outermostFeedRoot(el) {
  let article = null;
  let unit = null;
  let cur = el;
  for (let depth = 0; cur && depth < 30; depth++) {
    if (cur.getAttribute?.("role") === "feed") break;
    if (cur.getAttribute?.("role") === "article") article = cur;
    else if (!unit && /FeedUnit/i.test(cur.getAttribute?.("data-pagelet") || "")) unit = cur;
    cur = cur.parentElement;
  }
  return article || unit;
}

describe("post root resolution", () => {
  it("treats a nested comment article as part of its parent post", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const post = createNode("div", { attrs: { role: "article" } });
    const comment = createNode("div", { attrs: { role: "article" } });
    const commentLike = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(feed, post);
    attach(post, comment);
    attach(comment, commentLike);

    assert.equal(outermostFeedRoot(comment), post);
    assert.equal(outermostFeedRoot(commentLike), post);
  });

  it("prefers the article over a FeedUnit wrapper", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const unit = createNode("div", { attrs: { "data-pagelet": "FeedUnit_0" } });
    const post = createNode("div", { attrs: { role: "article" } });
    const like = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(feed, unit);
    attach(unit, post);
    attach(post, like);

    // Returning the wrapper would make the post's own article look like a comment.
    assert.equal(outermostFeedRoot(like), post);
  });

  it("falls back to the FeedUnit wrapper when there is no article", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const unit = createNode("div", { attrs: { "data-pagelet": "FeedUnit_1" } });
    const like = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(feed, unit);
    attach(unit, like);

    assert.equal(outermostFeedRoot(like), unit);
  });

  it("keeps a top-level post as its own root", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const post = createNode("div", { attrs: { role: "article" } });
    const like = createNode("div", { attrs: { role: "button", "aria-label": "Like" } });
    attach(feed, post);
    attach(post, like);

    assert.equal(outermostFeedRoot(like), post);
  });
});

// Mirrors content.js climbToPostBlock — the innermost match is only the
// counts + Like/Comment row, which logs as "Unknown / 53.8K".
function countActionBarButtons(root) {
  let likes = 0;
  let comments = 0;
  for (const btn of root.querySelectorAll('[role="button"]')) {
    const r = btn.getBoundingClientRect();
    if (r.width < 48 || r.height < 22) continue;
    const label = labelOf(btn).toLowerCase();
    if (/^(like|unlike|remove like|লাইক|পছন্দ)($|:|\s)/.test(label)) likes += 1;
    if (/^(comment|মন্তব্য)($|:|\s)/.test(label)) comments += 1;
  }
  return { likes, comments };
}

function climbToPostBlock(el, view = { innerWidth: 1440, innerHeight: 900 }) {
  let cur = el;
  let best = null;
  const maxW = Math.max(920, view.innerWidth * 0.72);
  const maxH = view.innerHeight * 3.5;
  for (let i = 0; i < 24 && cur; i++) {
    if (cur.getAttribute?.("role") === "feed") break;
    const r = cur.getBoundingClientRect();
    if (r.width > maxW) break;
    if (r.width >= 280 && r.height >= 80 && r.height <= maxH) {
      const counts = countActionBarButtons(cur);
      if (counts.likes > 1) break;
      if (counts.likes === 1 && counts.comments >= 1 && counts.comments <= 2) best = cur;
    }
    cur = cur.parentElement;
  }
  return best;
}

// Mirrors content.js postAuthorText.
function postAuthorText(root) {
  const nodes = root?.querySelectorAll?.('h2, h3, strong, a[role="link"] span, span[dir="auto"]');
  for (const node of nodes || []) {
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 60) continue;
    if (!/[A-Za-z\u0980-\u09FF]/.test(text)) continue;
    if (/^\d[\d.,]*\s*[KMB]?$/i.test(text)) continue;
    if (/^(like|comment|share|send|all reactions|লাইক|মন্তব্য|শেয়ার)$/i.test(text)) continue;
    return text.slice(0, 60);
  }
  return "";
}

describe("post block resolution from the action bar", () => {
  const bar = (labels) =>
    labels.map((label) =>
      createNode("div", {
        attrs: { role: "button", "aria-label": label },
        rect: { width: 150, height: 36, top: 540, left: 0, right: 150, bottom: 576 }
      })
    );

  it("climbs past the counts row to the whole post", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const post = createNode("div", {
      rect: { width: 500, height: 620, top: 0, left: 0, right: 500, bottom: 620 }
    });
    const countsRow = createNode("div", {
      rect: { width: 500, height: 92, top: 520, left: 0, right: 500, bottom: 612 }
    });
    const [like, comment] = bar(["Like", "Comment"]);
    attach(feed, post);
    attach(post, countsRow);
    attach(countsRow, like);
    attach(countsRow, comment);

    // countsRow alone qualifies on size, but the post is the outermost match.
    assert.equal(climbToPostBlock(like), post);
  });

  it("stops before swallowing the whole feed column", () => {
    const column = createNode("div", {
      rect: { width: 500, height: 2400, top: 0, left: 0, right: 500, bottom: 2400 }
    });
    const postA = createNode("div", {
      rect: { width: 500, height: 600, top: 0, left: 0, right: 500, bottom: 600 }
    });
    const postB = createNode("div", {
      rect: { width: 500, height: 600, top: 600, left: 0, right: 500, bottom: 1200 }
    });
    attach(column, postA);
    attach(column, postB);
    for (const post of [postA, postB]) for (const btn of bar(["Like", "Comment"])) attach(post, btn);

    const like = postA.querySelectorAll('[role="button"]')[0];
    assert.equal(climbToPostBlock(like), postA);
  });

  it("ignores the small Like links under each comment", () => {
    const post = createNode("div", {
      rect: { width: 500, height: 620, top: 0, left: 0, right: 500, bottom: 620 }
    });
    const [like, comment] = bar(["Like", "Comment"]);
    attach(post, like);
    attach(post, comment);
    const thread = createNode("div", {
      rect: { width: 500, height: 120, top: 600, left: 0, right: 500, bottom: 720 }
    });
    attach(post, thread);
    for (let i = 0; i < 3; i++) {
      attach(
        thread,
        createNode("div", {
          attrs: { role: "button" },
          text: "Like",
          rect: { width: 26, height: 16, top: 610, left: 0, right: 26, bottom: 626 }
        })
      );
    }

    assert.equal(climbToPostBlock(like), post);
  });
});

// Mirrors content.js widenToNamedPost.
function widenToNamedPost(root) {
  let cur = root;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.getAttribute?.("role") === "feed") break;
    if (postAuthorText(cur)) return cur;
    const next = cur.parentElement;
    if (!next) break;
    if (countActionBarButtons(next).likes > 1) break;
    cur = next;
  }
  return root;
}

describe("logged post root", () => {
  const bar = () =>
    ["Like", "Comment"].map((label) =>
      createNode("div", {
        attrs: { role: "button", "aria-label": label },
        rect: { width: 150, height: 36, top: 540, left: 0, right: 150, bottom: 576 }
      })
    );

  it("widens from the counts row to the block holding the author", () => {
    const feed = createNode("div", { attrs: { role: "feed" } });
    const post = createNode("div");
    const header = createNode("div");
    attach(header, createNode("strong", { text: "BBC News বাংলা" }));
    const countsRow = createNode("div");
    attach(countsRow, createNode("span", { attrs: { dir: "auto" }, text: "1.3K" }));
    for (const btn of bar()) attach(countsRow, btn);
    attach(feed, post);
    attach(post, header);
    attach(post, countsRow);

    assert.equal(postAuthorText(countsRow), "");
    assert.equal(widenToNamedPost(countsRow), post);
  });

  it("never borrows the next post's author", () => {
    const column = createNode("div");
    const postA = createNode("div");
    const countsRow = createNode("div");
    attach(countsRow, createNode("span", { attrs: { dir: "auto" }, text: "1.3K" }));
    for (const btn of bar()) attach(countsRow, btn);
    attach(postA, countsRow);
    const postB = createNode("div");
    attach(postB, createNode("strong", { text: "Another Page" }));
    for (const btn of bar()) attach(postB, btn);
    attach(column, postA);
    attach(column, postB);

    // postA has no name of its own, and the column holds two action bars.
    assert.equal(widenToNamedPost(countsRow), countsRow);
  });
});

describe("post author text", () => {
  it("skips reaction counts and action labels", () => {
    const post = createNode("div");
    attach(post, createNode("span", { attrs: { dir: "auto" }, text: "53.8K" }));
    attach(post, createNode("span", { attrs: { dir: "auto" }, text: "Like" }));
    attach(post, createNode("strong", { text: "BBC News বাংলা" }));

    assert.equal(postAuthorText(post), "BBC News বাংলা");
  });

  it("returns empty when only counts are present", () => {
    const post = createNode("div");
    attach(post, createNode("span", { attrs: { dir: "auto" }, text: "1.2M" }));

    assert.equal(postAuthorText(post), "");
  });
});

// Mirrors content.js isCommentComposer — Reels use a plain <textarea>.
function isCommentComposer(box, { videoSurface = false, hasArticle = false } = {}) {
  if (!box) return false;
  const editable = box.isContentEditable || box.getAttribute?.("contenteditable") === "true";
  const plainField = box.tagName === "TEXTAREA" || box.tagName === "INPUT";
  const roleTextbox = box.getAttribute?.("role") === "textbox";
  if (!editable && !plainField && !roleTextbox) return false;
  if (!editable && !plainField && !videoSurface) return false;

  const aria = (box.getAttribute("aria-label") || "").toLowerCase();
  const placeholder = (
    box.getAttribute("placeholder") ||
    box.getAttribute("aria-placeholder") ||
    ""
  ).toLowerCase();
  const joined = `${aria} ${placeholder}`;
  if (/search|messenger|message|what's on your mind|create post/.test(joined)) return false;
  if (/write a comment|comment as|add a comment|মন্তব্য|comment/.test(joined)) return true;
  if (!editable) return false;
  const inPostScope = hasArticle || videoSurface;
  if (box.getAttribute("data-lexical-editor") === "true" && inPostScope) return true;
  if (roleTextbox && inPostScope) return true;
  return false;
}

describe("reels comment composer", () => {
  it("accepts the Reels textarea", () => {
    const field = createNode("textarea", { attrs: { "aria-label": "Comment as HowToo" } });
    assert.equal(isCommentComposer(field, { videoSurface: true }), true);
  });

  it("rejects an unlabelled plain field", () => {
    const field = createNode("textarea", { attrs: {} });
    assert.equal(isCommentComposer(field, { videoSurface: true }), false);
  });

  it("rejects the search box even on Reels", () => {
    const field = createNode("input", { attrs: { "aria-label": "Search Facebook" } });
    assert.equal(isCommentComposer(field, { videoSurface: true }), false);
  });

  it("accepts a Reels click-to-activate placeholder", () => {
    const placeholder = createNode("div", {
      attrs: { role: "textbox", "aria-label": "Comment as HowToo" }
    });
    assert.equal(isCommentComposer(placeholder, { videoSurface: true }), true);
  });

  it("ignores the same placeholder on the feed", () => {
    const placeholder = createNode("div", {
      attrs: { role: "textbox", "aria-label": "Write a comment" }
    });
    assert.equal(isCommentComposer(placeholder, { hasArticle: true }), false);
  });

  it("still accepts a feed Lexical editor", () => {
    const box = createNode("div", {
      attrs: { contenteditable: "true", "data-lexical-editor": "true" }
    });
    assert.equal(isCommentComposer(box, { hasArticle: true }), true);
  });
});

describe("comment flow contract", () => {
  it("comment composer in dialog is valid pop-out target when commenting", () => {
    const dialog = createNode("div", {
      attrs: { role: "dialog", "aria-label": "News's Post" },
      text: "News Post Comment as User"
    });
    const editor = createNode("div", {
      attrs: { contenteditable: "true", "aria-label": "Write a comment…" }
    });
    attach(dialog, editor);
    assert.equal(isPostDetailDialog(dialog), true);
    assert.equal(isInMainFeed(editor), false);
  });
});
