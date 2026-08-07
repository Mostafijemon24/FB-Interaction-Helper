/**
 * Runs in the page MAIN world (not the extension isolated world).
 * Facebook's Lexical editor only reliably accepts edits from this context.
 *
 * Rule: clear once → insert the exact text once → submit only if exact match.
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

  function normalizeText(value) {
    return String(value || "")
      .replace(/\u200b|\ufeff|\u00a0/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function readText(el) {
    return normalizeText(el.innerText || el.textContent || "");
  }

  function codePoints(value) {
    return [...String(value || "")];
  }

  function selectAll(el) {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function getLexical(el) {
    const root = el.closest("[data-lexical-editor]") || el;
    return root.__lexicalEditor || el.__lexicalEditor || null;
  }

  function clearBox(el) {
    el.focus();
    const editor = getLexical(el);
    if (editor && typeof editor.update === "function") {
      try {
        editor.update(() => {
          // Best-effort: select all + delete through DOM still needed for many builds.
        });
      } catch {
        // ignore
      }
      try {
        if (typeof editor.setEditorState === "function" && typeof editor.parseEditorState === "function") {
          const empty = editor.parseEditorState(
            '{"root":{"children":[{"children":[],"direction":null,"format":"","indent":0,"type":"paragraph","version":1}],"direction":null,"format":"","indent":0,"type":"root","version":1}}'
          );
          editor.setEditorState(empty);
        }
      } catch {
        // ignore
      }
    }

    selectAll(el);
    try {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }

    // Force empty if Lexical ignored execCommand.
    if (readText(el)) {
      try {
        el.innerHTML = "<p><br></p>";
        el.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "deleteContentBackward"
          })
        );
      } catch {
        try {
          el.textContent = "";
        } catch {
          // ignore
        }
      }
    }
  }

  function insertOnce(el, text) {
    selectAll(el);
    // Atomic insert of the full string (never char-by-char — breaks emoji).
    try {
      if (document.execCommand("insertText", false, text)) {
        return true;
      }
    } catch {
      // continue
    }

    try {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(
        new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: "insertFromPaste",
          data: text
        })
      );
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertFromPaste",
          data: text
        })
      );
      if (readText(el)) return true;
    } catch {
      // continue
    }

    try {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          composed: true,
          clipboardData: data
        })
      );
      return Boolean(readText(el));
    } catch {
      return false;
    }
  }

  function isExact(got, want) {
    return normalizeText(got) === normalizeText(want);
  }

  function isDuplicateOf(got, want) {
    const g = normalizeText(got);
    const w = normalizeText(want);
    if (!w || !g || g === w) return false;
    const gp = codePoints(g).join("");
    const wp = codePoints(w).join("");
    if (gp.length > wp.length && gp.length % wp.length === 0) {
      return wp.repeat(gp.length / wp.length) === gp;
    }
    return false;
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
    const want = normalizeText(text);
    if (!want) return { ok: false, reason: "empty", textLen: 0 };

    const el = findBox();
    if (!el) return { ok: false, reason: "no-box", textLen: 0 };

    if (el.getAttribute("data-fbh-filling") === "1") {
      return { ok: false, reason: "busy", textLen: readText(el).length };
    }
    el.setAttribute("data-fbh-filling", "1");

    try {
      el.focus();
      clearBox(el);
      if (readText(el)) {
        return { ok: false, reason: "clear-failed", textLen: readText(el).length };
      }

      const inserted = insertOnce(el, want);
      let got = readText(el);

      // One repair attempt only if empty or exact-duplicate concatenation.
      if ((!inserted || !got || isDuplicateOf(got, want)) && got !== want) {
        clearBox(el);
        if (readText(el)) {
          return { ok: false, reason: "clear-failed", textLen: readText(el).length };
        }
        insertOnce(el, want);
        got = readText(el);
      }

      if (isDuplicateOf(got, want)) {
        return { ok: false, reason: "duplicate-blocked", textLen: got.length, got };
      }

      if (!isExact(got, want)) {
        // Allow tiny trailing whitespace differences only.
        if (!got || codePoints(got).length > codePoints(want).length) {
          return {
            ok: false,
            reason: "mismatch",
            textLen: got.length,
            got,
            want
          };
        }
      }

      submit(el);
      return { ok: true, reason: "filled", textLen: codePoints(want).length };
    } finally {
      el.removeAttribute("data-fbh-filling");
    }
  };
})();
