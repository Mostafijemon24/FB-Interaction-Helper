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

  function readText(el) {
    return (el.innerText || el.textContent || "").replace(/\u200b/g, "").trim();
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

  /** Wipe composer so later fill methods cannot concatenate. */
  function clearBox(el) {
    el.focus();
    selectAll(el);
    try {
      document.execCommand("selectAll", false, null);
    } catch {
      // ignore
    }
    try {
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }
    try {
      document.execCommand("insertText", false, "");
    } catch {
      // ignore
    }

    const editor = getLexical(el);
    if (editor) {
      try {
        // Replace full editor state with empty paragraph when API is available.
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

    if (readText(el)) {
      try {
        el.textContent = "";
        el.dispatchEvent(
          new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" })
        );
      } catch {
        // ignore
      }
    }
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
    const editor = getLexical(el);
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
      return true;
    } catch {
      return false;
    }
  }

  /** If fill methods concatenated "Nice! RoxNice! Rox…", collapse to one copy. */
  function dedupeRepeated(current, intended) {
    const want = String(intended || "").trim();
    const got = String(current || "").trim();
    if (!want || !got) return got;
    if (got === want) return got;
    if (got.startsWith(want) && got.length % want.length === 0) {
      const times = got.length / want.length;
      if (times > 1 && want.repeat(times) === got) return want;
    }
    // Soft check: repeated concatenation without exact modulus (truncated UI)
    if (got.startsWith(want + want.slice(0, Math.min(4, want.length)))) {
      return want;
    }
    return got;
  }

  function ensureExactText(el, text) {
    const want = String(text || "");
    let got = readText(el);
    const fixed = dedupeRepeated(got, want);
    if (fixed === want && got === want) return true;
    if (fixed === want && got !== want) {
      clearBox(el);
      selectAll(el);
      document.execCommand("insertText", false, want);
      got = readText(el);
    }
    if (got === want) return true;
    if (got.includes(want) && got.length > want.length) {
      clearBox(el);
      selectAll(el);
      document.execCommand("insertText", false, want);
      return readText(el) === want || readText(el).length === want.length;
    }
    return got.length > 0 && got.length <= want.length * 1.15;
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

  function fillOnce(el, text) {
    clearBox(el);
    selectAll(el);

    // Prefer a single insertText (replaces selection).
    try {
      if (document.execCommand("insertText", false, text) && readText(el)) {
        return "insertText";
      }
    } catch {
      // continue
    }

    clearBox(el);
    selectAll(el);
    if (tryLexicalPaste(el, text) && readText(el)) {
      return "lexical";
    }

    clearBox(el);
    selectAll(el);
    pasteText(el, text);
    if (readText(el)) {
      return "paste";
    }

    clearBox(el);
    selectAll(el);
    for (const ch of String(text)) {
      document.execCommand("insertText", false, ch);
    }
    if (readText(el)) {
      return "typed";
    }
    return null;
  }

  window.__fbhFillComment = function __fbhFillComment(text) {
    const want = String(text || "");
    if (!want.trim()) return { ok: false, reason: "empty", textLen: 0 };

    const el = findBox();
    if (!el) return { ok: false, reason: "no-box", textLen: 0 };

    // Prevent overlapping fills into the same composer.
    if (el.getAttribute("data-fbh-filling") === "1") {
      return { ok: false, reason: "busy", textLen: readText(el).length };
    }
    el.setAttribute("data-fbh-filling", "1");

    try {
      el.focus();
      const method = fillOnce(el, want);
      if (!method) {
        return { ok: false, reason: "type-failed", textLen: readText(el).length };
      }

      if (!ensureExactText(el, want)) {
        clearBox(el);
        selectAll(el);
        document.execCommand("insertText", false, want);
      }

      const finalText = dedupeRepeated(readText(el), want);
      if (finalText !== readText(el)) {
        clearBox(el);
        selectAll(el);
        document.execCommand("insertText", false, want);
      }

      const len = readText(el).length;
      if (len < Math.min(2, want.length)) {
        return { ok: false, reason: "type-failed", textLen: len };
      }

      // Hard guard: never submit concatenated spam.
      const current = readText(el);
      if (current.length > want.length * 1.5) {
        clearBox(el);
        selectAll(el);
        document.execCommand("insertText", false, want);
      }
      if (readText(el).length > want.length * 1.5) {
        return { ok: false, reason: "duplicate-blocked", textLen: readText(el).length };
      }

      submit(el);
      return { ok: true, reason: method, textLen: readText(el).length || want.length };
    } finally {
      el.removeAttribute("data-fbh-filling");
    }
  };
})();
