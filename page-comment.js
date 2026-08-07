/**
 * MAIN-world comment fill for Facebook Lexical editors.
 * Inserts the comment text exactly once, then submits.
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

  function selectAll(el) {
    el.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {
      // ignore
    }
  }

  function getLexical(el) {
    const root = el.closest("[data-lexical-editor]") || el;
    return root.__lexicalEditor || el.__lexicalEditor || null;
  }

  function clearBox(el) {
    el.focus();
    const editor = getLexical(el);
    try {
      if (editor?.setEditorState && editor?.parseEditorState) {
        const empty = editor.parseEditorState(
          '{"root":{"children":[{"children":[],"direction":null,"format":"","indent":0,"type":"paragraph","version":1}],"direction":null,"format":"","indent":0,"type":"root","version":1}}'
        );
        editor.setEditorState(empty);
      }
    } catch {
      // ignore
    }

    selectAll(el);
    try {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch {
      // ignore
    }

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

  function isDuplicateOf(got, want) {
    const g = normalizeText(got);
    const w = normalizeText(want);
    if (!w || !g || g === w) return false;
    if (g.length > w.length && g.length % w.length === 0) {
      return w.repeat(g.length / w.length) === g;
    }
    return false;
  }

  /**
   * Try a single insert strategy. After EACH attempt, stop if any text appeared.
   * Never chain insertText + beforeinput + paste — that triples the comment.
   */
  function insertExactlyOnce(el, text) {
    selectAll(el);

    // 1) Preferred: native insertText over current selection (replace).
    try {
      document.execCommand("insertText", false, text);
    } catch {
      // ignore
    }
    let got = readText(el);
    if (got) return got;

    // 2) Lexical PASTE_COMMAND only if still empty.
    const editor = getLexical(el);
    if (editor?._commands) {
      try {
        const pasteCmd = [...editor._commands.keys()].find(
          (c) => c && (c.type === "PASTE_COMMAND" || String(c).includes("PASTE"))
        );
        if (pasteCmd) {
          const data = new DataTransfer();
          data.setData("text/plain", text);
          editor.dispatchCommand(pasteCmd, new ClipboardEvent("paste", { clipboardData: data }));
        }
      } catch {
        // ignore
      }
      got = readText(el);
      if (got) return got;
    }

    // 3) ClipboardEvent paste only if still empty.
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
    } catch {
      // ignore
    }
    return readText(el);
  }

  function findSubmitButton(el) {
    const scopes = [
      el.closest("form"),
      el.closest('[role="article"]'),
      el.closest('[role="dialog"]'),
      el.parentElement,
      el.parentElement?.parentElement,
      el.parentElement?.parentElement?.parentElement
    ].filter(Boolean);

    for (const scope of scopes) {
      for (const btn of scope.querySelectorAll('[role="button"], button')) {
        if (!visible(btn)) continue;
        if (btn === el || btn.contains(el)) continue;
        const label = labelOf(btn).toLowerCase();
        if (!label) continue;
        if (/gif|emoji|sticker|photo|attach|live|avatar|profile|mention/.test(label)) continue;
        if (/^(comment|post|send|publish|মন্তব্য|পোস্ট)($|\s|:)/i.test(label)) {
          return btn;
        }
      }
    }
    return null;
  }

  function submit(el) {
    // Prefer explicit Comment/Post button — Enter alone often leaves a draft.
    const btn = findSubmitButton(el);
    if (btn) {
      btn.click();
      return "button";
    }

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
    return "enter";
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

      // If clear failed, abort — never append onto leftover draft.
      if (readText(el)) {
        return { ok: false, reason: "clear-failed", textLen: readText(el).length };
      }

      const got = insertExactlyOnce(el, want);

      if (!got) {
        return { ok: false, reason: "type-failed", textLen: 0 };
      }

      if (isDuplicateOf(got, want)) {
        clearBox(el);
        return { ok: false, reason: "duplicate-blocked", textLen: got.length, got };
      }

      if (normalizeText(got) !== want) {
        // Wrong/partial text — clear draft so scroll won't show Leave page.
        clearBox(el);
        return { ok: false, reason: "mismatch", textLen: got.length, got, want };
      }

      const how = submit(el);
      return { ok: true, reason: how, textLen: want.length };
    } finally {
      el.removeAttribute("data-fbh-filling");
    }
  };

  window.__fbhClearCommentDraft = function __fbhClearCommentDraft() {
    let cleared = 0;
    for (const el of document.querySelectorAll('[contenteditable="true"]')) {
      if (!isCommentBox(el)) continue;
      if (!readText(el)) continue;
      clearBox(el);
      cleared += 1;
    }
    return { ok: true, cleared };
  };
})();
