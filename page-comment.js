/**
 * MAIN-world comment fill for Facebook Lexical editors.
 * Inserts the comment text once (no method chaining), then submits.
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

  function compact(value) {
    return normalizeText(value).replace(/\s+/g, "");
  }

  function readText(el) {
    return normalizeText(el.innerText || el.textContent || "");
  }

  function selectAll(el) {
    if (!el) return false;
    try {
      el.focus();
    } catch {
      return false;
    }
    if (document.activeElement !== el && !el.contains(document.activeElement)) return false;
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch {
      return false;
    }
  }

  function collapseSelection() {
    try {
      window.getSelection()?.removeAllRanges();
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

    if (selectAll(el)) {
      try {
        document.execCommand("delete", false, null);
      } catch {
        // ignore
      }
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
    const g = compact(got);
    const w = compact(want);
    if (!w || !g || g === w) return false;
    if (g.length > w.length && g.length % w.length === 0) {
      return w.repeat(g.length / w.length) === g;
    }
    return false;
  }

  function isAcceptable(got, want) {
    if (!got || !want) return false;
    if (normalizeText(got) === normalizeText(want)) return true;
    if (compact(got) === compact(want)) return true;
    // FB sometimes keeps a trailing zero-width / emoji variant
    if (compact(got).startsWith(compact(want)) && compact(got).length <= compact(want).length + 2) {
      return !isDuplicateOf(got, want);
    }
    return false;
  }

  function insertExactlyOnce(el, text) {
    selectAll(el);
    try {
      document.execCommand("insertText", false, text);
    } catch {
      // ignore
    }
    let got = readText(el);
    if (got) return got;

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

      // Leftover draft: try one forced replace via select-all + insert instead of aborting.
      if (readText(el)) {
        selectAll(el);
        try {
          document.execCommand("insertText", false, want);
        } catch {
          // ignore
        }
      } else {
        insertExactlyOnce(el, want);
      }

      const got = readText(el);
      if (!got) return { ok: false, reason: "type-failed", textLen: 0 };

      if (isDuplicateOf(got, want)) {
        clearBox(el);
        selectAll(el);
        try {
          document.execCommand("insertText", false, want);
        } catch {
          // ignore
        }
      }

      const finalGot = readText(el);
      if (isDuplicateOf(finalGot, want)) {
        clearBox(el);
        return { ok: false, reason: "duplicate-blocked", textLen: finalGot.length, got: finalGot };
      }

      if (!isAcceptable(finalGot, want)) {
        clearBox(el);
        return { ok: false, reason: "mismatch", textLen: finalGot.length, got: finalGot, want };
      }

      const how = submit(el);
      collapseSelection();
      return { ok: true, reason: how, textLen: want.length, got: finalGot };
    } finally {
      el.removeAttribute("data-fbh-filling");
      el.removeAttribute("data-fbh-target");
      collapseSelection();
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
    collapseSelection();
    return { ok: true, cleared };
  };
})();
