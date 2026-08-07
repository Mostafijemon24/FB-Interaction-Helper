/**
 * Runs in the page MAIN world (not the extension isolated world).
 * Facebook's Lexical editor only reliably accepts edits from this context.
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
      el.getAttribute("placeholder") ||
      el.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
  }

  function isCommentBox(el) {
    if (!el || el.getAttribute("contenteditable") !== "true") return false;
    if (!visible(el)) return false;
    const label = labelOf(el).toLowerCase();
    if (/what's on your mind|আপনার মনে|create a post|search|messenger/.test(label)) {
      return false;
    }
    if (/comment|মন্তব্য|comentario|commentaire/.test(label)) return true;
    if (el.getAttribute("data-lexical-editor") === "true") {
      return Boolean(el.closest('[role="article"], [role="dialog"], [data-pagelet*="FeedUnit"]'));
    }
    if (el.getAttribute("role") === "textbox") {
      return Boolean(el.closest('[role="article"], [role="dialog"]'));
    }
    return el.hasAttribute("data-fbh-target");
  }

  function findBox() {
    const marked = document.querySelector('[data-fbh-target="comment"]');
    if (marked && isCommentBox(marked)) return marked;

    const active = document.activeElement;
    if (active && isCommentBox(active)) return active;

    const nodes = [
      ...document.querySelectorAll('[data-lexical-editor="true"]'),
      ...document.querySelectorAll('[role="textbox"][contenteditable="true"]'),
      ...document.querySelectorAll('[contenteditable="true"]')
    ];
    return nodes.find((n) => isCommentBox(n)) || null;
  }

  function selectAll(el) {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function readText(el) {
    return (el.innerText || el.textContent || "").replace(/\u200b/g, "").trim();
  }

  function pasteText(el, text) {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    data.setData("text/html", text);
    try {
      el.dispatchEvent(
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
      el.dispatchEvent(evt);
    }
  }

  function tryLexicalPaste(el, text) {
    const root = el.closest("[data-lexical-editor]") || el;
    const editor = root.__lexicalEditor;
    if (!editor) return false;
    try {
      const keys = editor._commands ? [...editor._commands.keys()] : [];
      const pasteCmd = keys.find(
        (c) => c && (c.type === "PASTE_COMMAND" || String(c).includes("PASTE"))
      );
      if (!pasteCmd) return false;
      const data = new DataTransfer();
      data.setData("text/plain", text);
      editor.dispatchCommand(pasteCmd, new ClipboardEvent("paste", { clipboardData: data }));
      return readText(el).length > 0;
    } catch {
      return false;
    }
  }

  function submit(el) {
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

    const scope =
      el.closest("form") ||
      el.closest('[role="article"]') ||
      el.closest('[role="dialog"]') ||
      el.parentElement?.parentElement;
    if (!scope) return;
    const btn = [...scope.querySelectorAll('[role="button"], button')].find((b) => {
      if (!visible(b)) return false;
      const label = labelOf(b).toLowerCase();
      if (/gif|emoji|sticker|photo|attach/.test(label)) return false;
      return /^(comment|post|send|publish|মন্তব্য|পোস্ট)($|\s|:)/i.test(label);
    });
    if (btn) btn.click();
  }

  window.__fbhFillComment = function __fbhFillComment(text) {
    const el = findBox();
    if (!el) return { ok: false, reason: "no-box", textLen: 0 };

    el.focus();
    selectAll(el);
    try {
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }

    if (tryLexicalPaste(el, text) && readText(el).length) {
      submit(el);
      return { ok: true, reason: "lexical", textLen: readText(el).length };
    }

    selectAll(el);
    pasteText(el, text);
    if (readText(el).includes(text) || readText(el).length >= Math.min(2, text.length)) {
      submit(el);
      return { ok: true, reason: "paste", textLen: readText(el).length };
    }

    selectAll(el);
    try {
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }
    const inserted = document.execCommand("insertText", false, text);
    if (inserted && readText(el).length) {
      submit(el);
      return { ok: true, reason: "insertText", textLen: readText(el).length };
    }

    // Slow type fallback
    selectAll(el);
    try {
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }
    for (const ch of String(text)) {
      document.execCommand("insertText", false, ch);
    }
    const len = readText(el).length;
    if (len >= Math.min(2, text.length)) {
      submit(el);
      return { ok: true, reason: "typed", textLen: len };
    }

    return { ok: false, reason: "type-failed", textLen: len };
  };
})();
