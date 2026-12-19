/*
 * The input box of a Talk conversation, as in Teams: it shows the formatting (bold, lists, quotes, code, mentions)
 * and no Markdown signs. The box is a contenteditable <div> in Thunderbird's input area. Thunderbird's text box
 * stays there, hidden, and keeps the text: its value is always the Markdown of the box (talkRichText). So
 * Thunderbird's send (sendMsg, resetInput) and its typing notifications work without change. Code that sets the
 * value (the edit of a message) changes the box too. Markdown that you type becomes its format at once.
 */
import {
  blockShortcut,
  fenceOf,
  inlineShortcut,
  markdownOf,
  mentionNode,
  parseMarkdown,
} from "../core/talkRichText.mjs";
import { h, signalOf, talkConvOf } from "./talkUiCommon.sys.mjs";

// Keys that scroll the messages when the box is empty, as in Thunderbird's own text box.
const NAV_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);

/** The DOM of a tree of parseMarkdown. */
function build(doc, n) {
  return typeof n === "string"
    ? doc.createTextNode(n)
    : h(
        doc,
        n.tag,
        n.attrs,
        n.children.map(c => build(doc, c)),
      );
}

/** The HTML of trees of parseMarkdown, for execCommand("insertHTML"): the text is escaped by the DOM. */
function htmlOf(doc, trees) {
  const holder = h(
    doc,
    "div",
    {},
    trees.map(n => build(doc, n)),
  );
  return holder.innerHTML;
}

const labelsOf = view => (talkConvOf(view._conv)?.pickedMentions || []).map(p => p.label);

/** The element of tag that contains the node, inside box, or null. */
function within(box, n, tag) {
  for (let e = n?.nodeType === 1 ? n : n?.parentNode; e && e !== box; e = e.parentNode) {
    if (e.localName === tag) {
      return e;
    }
  }
  return null;
}

/** The cursor of the box: the window's selection, when it is in the box. */
function rangeIn(box) {
  const sel = box.ownerDocument.defaultView.getSelection();
  return sel.rangeCount && box.contains(sel.getRangeAt(0).commonAncestorContainer) ? sel.getRangeAt(0) : null;
}

const BLOCKS = new Set(["div", "p", "blockquote", "ul", "ol", "li", "pre"]);

/**
 * Put the cursor at the end of the last line of box. The text that you type next has no inline format: after
 * code or a link, an empty mark (U+200B) takes the cursor.
 */
function cursorToEnd(box) {
  let n = box;
  while (BLOCKS.has(n.lastChild?.localName) && n.localName !== "pre") {
    n = n.lastChild;
  }
  const sel = box.ownerDocument.defaultView.getSelection();
  let last = n.lastChild;
  if (last?.nodeType === 1 && last.localName !== "br" && n.localName !== "pre") {
    last = box.ownerDocument.createTextNode("\u200b");
    n.append(last);
  }
  if (last?.nodeType === 3) {
    sel.collapse(last, last.length);
  } else {
    sel.collapse(n, n.childNodes.length - (last?.localName === "br" ? 1 : 0));
  }
}

/**
 * Focus the box and put the cursor back where it was. A click on a format button or on the picker takes the
 * focus, and the cursor can move out of the box.
 */
export function focusBox(box) {
  box.focus();
  if (box._nctalkRange && !rangeIn(box)) {
    const sel = box.ownerDocument.defaultView.getSelection();
    sel.removeAllRanges();
    sel.addRange(box._nctalkRange);
  }
}

/**
 * Each line of the box is a <div>, so that the format commands (list, quote, code block) change one line. Text
 * directly in the box has no line: Gecko then cannot make a list of it.
 */
function ensureLine(box) {
  const only = box.childNodes.length === 1 ? box.firstChild : null;
  if (box.childNodes.length && only?.localName !== "br") {
    return;
  }
  const line = h(box.ownerDocument, "div", {}, [h(box.ownerDocument, "br")]);
  box.replaceChildren(line);
  if (box.ownerDocument.activeElement === box) {
    box.ownerDocument.defaultView.getSelection().collapse(line, 0);
  }
}

/** Show Markdown in the box, the cursor at the end. labels: the names of the people that are mentioned. */
export function showMarkdown(box, md, labels) {
  const doc = box.ownerDocument;
  box.replaceChildren(...(md ? parseMarkdown(md, labels).map(n => build(doc, n)) : []));
  ensureLine(box);
  box.toggleAttribute("empty", !md);
  box._nctalkRange = null;
  if (doc.activeElement === box) {
    cursorToEnd(box);
  }
}

/** Insert text at the cursor, as if typed. */
export function insertText(box, text) {
  focusBox(box);
  box.ownerDocument.execCommand("insertText", false, text);
}

/**
 * Insert Markdown at the cursor, with its formatting (a paste). One line goes into the current line; more lines
 * become lines and blocks of their own.
 */
export function insertMarkdown(box, md, labels) {
  const doc = box.ownerDocument;
  const trees = parseMarkdown(md, labels);
  if (!md) {
    return;
  }
  focusBox(box);
  const inline = trees.length === 1 && trees[0].tag === "div";
  doc.execCommand("insertHTML", false, htmlOf(doc, inline ? trees[0].children : trees));
}

/** Insert a mention (a unit with the person's name) in place of range: the @word that you typed. */
export function insertMention(box, range, label) {
  const doc = box.ownerDocument;
  focusBox(box);
  const sel = doc.defaultView.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  doc.execCommand("insertHTML", false, htmlOf(doc, [mentionNode(label)]) + "\u00a0");
  // insertHTML drops contenteditable: set it again, so that the mention stays one unit.
  for (const m of box.querySelectorAll("[data-mention]:not([contenteditable])")) {
    m.setAttribute("contenteditable", "false");
  }
}

/**
 * The @word before the cursor: {range, query} (range: from "@" to the cursor), or null. The word is in one text
 * node: "@" at the start of a line or after a space (Nextcloud's rule).
 */
export function mentionAtCursor(box) {
  const r = rangeIn(box);
  const n = r?.endContainer;
  if (!r || !r.collapsed || n.nodeType !== 3 || within(box, n, "code") || within(box, n, "pre")) {
    return null;
  }
  const before = n.nodeValue.slice(0, r.endOffset).replace(/\u00a0/g, " ");
  const m = /(^|\s)@([^\s@"]{0,32})$/u.exec(before);
  if (!m) {
    return null;
  }
  const range = r.cloneRange();
  range.setStart(n, before.length - m[2].length - 1);
  return { range, query: m[2] };
}

/**
 * Wrap the selection in <code>, or take the code format away. With the cursor in code and no selection, the text
 * that you type next is after the code.
 */
function toggleCode(box) {
  const doc = box.ownerDocument;
  const r = rangeIn(box);
  const code = r && within(box, r.startContainer, "code");
  if (code && r.collapsed) {
    const after = doc.createTextNode("\u200b");
    code.after(after);
    doc.defaultView.getSelection().collapse(after, 1);
    return;
  }
  if (code) {
    const sel = doc.defaultView.getSelection();
    sel.selectAllChildren(code);
    doc.execCommand("insertText", false, code.textContent);
    return;
  }
  const text = r ? r.toString() : "";
  doc.execCommand("insertHTML", false, htmlOf(doc, [{ tag: "code", attrs: {}, children: [text || "\u200b"] }]));
}

/** A block format (quote, code block): set it, or take it away when the cursor is in one. */
function toggleBlock(box, tag) {
  const doc = box.ownerDocument;
  const r = rangeIn(box);
  if (r && within(box, r.startContainer, tag)) {
    doc.execCommand(tag === "blockquote" ? "outdent" : "formatBlock", false, "div");
  } else {
    doc.execCommand("formatBlock", false, tag);
  }
}

/** A link: the selected text links to an address that you type. No selection: the address is the text. */
function addLink(box) {
  const doc = box.ownerDocument;
  const win = doc.defaultView;
  const r = rangeIn(box);
  const text = r ? r.toString() : "";
  const value = { value: /^https?:\/\//i.test(text) ? text : "https://" };
  if (!Services.prompt.prompt(win, "Link", "Address of the link (https://…):", value, null, {})) {
    return;
  }
  const href = value.value.trim();
  if (!/^https?:\/\/[^\s]+$/i.test(href)) {
    return;
  }
  focusBox(box);
  if (text) {
    doc.execCommand("createLink", false, href);
  } else {
    doc.execCommand("insertHTML", false, htmlOf(doc, [{ tag: "a", attrs: { href }, children: [href] }]));
  }
}

/** The format commands of the format row and of the shortcuts. */
export function formatBox(box, kind) {
  const doc = box.ownerDocument;
  focusBox(box);
  doc.execCommand("styleWithCSS", false, false);
  const commands = { bold: "bold", italic: "italic", strike: "strikeThrough" };
  if (commands[kind]) {
    doc.execCommand(commands[kind]);
  } else if (kind === "ul" || kind === "ol") {
    doc.execCommand(kind === "ul" ? "insertUnorderedList" : "insertOrderedList");
  } else if (kind === "code") {
    toggleCode(box);
  } else if (kind === "codeblock") {
    toggleBlock(box, "pre");
  } else if (kind === "quote") {
    toggleBlock(box, "blockquote");
  } else if (kind === "link") {
    addLink(box);
  }
}

const STATE_COMMANDS = { bold: "bold", italic: "italic", strike: "strikeThrough" };
const STATE_TAGS = { code: "code", codeblock: "pre", quote: "blockquote", link: "a" };

/**
 * The formats (kinds of formatBox) at the cursor of the box, for the format row. Bold, italic and strikethrough come
 * from the editor: after Ctrl+B with no selection, the text that you type next is bold.
 */
export function activeFormats(box) {
  const on = new Set();
  const r = rangeIn(box);
  if (!r) {
    return on;
  }
  const doc = box.ownerDocument;
  for (const [kind, command] of Object.entries(STATE_COMMANDS)) {
    try {
      if (doc.queryCommandState(command)) {
        on.add(kind);
      }
    } catch {
      // no editor state (the box is not focused): the format is off
    }
  }
  for (const [kind, tag] of Object.entries(STATE_TAGS)) {
    if (within(box, r.startContainer, tag)) {
      on.add(kind);
    }
  }
  const list = within(box, r.startContainer, "li")?.parentNode?.localName;
  if (list === "ul" || list === "ol") {
    on.add(list);
  }
  return on;
}

/** The text of a code block, with "\n" for each <br>, without the <br> that only keeps the last line open. */
function codeText(pre) {
  const text = [...pre.childNodes].map(n => (n.localName === "br" ? "\n" : n.textContent)).join("");
  return pre.lastChild?.localName === "br" ? text.replace(/\n$/, "") : text;
}

/** The line (a block) of the box that contains node n, or null. */
function lineOf(box, n) {
  for (let e = n?.nodeType === 1 ? n : n?.parentNode; e && e !== box; e = e.parentNode) {
    if (BLOCKS.has(e.localName)) {
      return e;
    }
  }
  return null;
}

/** Select the range, as the next edit command changes the selection. */
function select(box, range) {
  const sel = box.ownerDocument.defaultView.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

const INLINE_TREES = {
  b: t => ({ tag: "b", attrs: {}, children: [t] }),
  i: t => ({ tag: "i", attrs: {}, children: [t] }),
  bi: t => ({ tag: "b", attrs: {}, children: [{ tag: "i", attrs: {}, children: [t] }] }),
  s: t => ({ tag: "s", attrs: {}, children: [t] }),
  code: t => ({ tag: "code", attrs: {}, children: [t] }),
};

/**
 * Markdown that you typed becomes its format, as in Teams: "**bold**" when you type the last sign, "- ", "1. " and
 * "> " at the start of a line. The edit commands keep the change in the undo history: Ctrl+Z gives the signs back.
 */
function autoFormat(box, event) {
  if (!/^insert(Composition)?Text$/.test(event.inputType || "")) {
    return;
  }
  const doc = box.ownerDocument;
  const r = rangeIn(box);
  const n = r?.endContainer;
  if (!r?.collapsed || n.nodeType !== 3 || within(box, n, "code") || within(box, n, "pre")) {
    return;
  }
  const line = lineOf(box, n);
  if (/ $/.test((event.data || "").replace(/\u00a0/g, " ")) && line?.localName !== "li") {
    const head = doc.createRange();
    head.setStart(line || box, 0);
    head.setEnd(n, r.endOffset);
    const kind = blockShortcut(head.toString());
    if (kind && !(kind === "quote" && within(box, n, "blockquote"))) {
      select(box, head);
      doc.execCommand("delete");
      ensureLine(box);
      formatBox(box, kind);
      return;
    }
  }
  const found = inlineShortcut(n.nodeValue.slice(0, r.endOffset));
  if (found) {
    const signs = doc.createRange();
    signs.setStart(n, found.start);
    signs.setEnd(n, r.endOffset);
    select(box, signs);
    // The empty mark after the format takes the cursor: the text that you type next has no format.
    doc.execCommand("insertHTML", false, htmlOf(doc, [INLINE_TREES[found.format](found.text), "\u200b"]));
  }
}

/**
 * Enter on a line "```" or "```python": the line becomes a code block with this language. Returns true when it
 * did.
 */
function openCodeBlock(box) {
  const doc = box.ownerDocument;
  const r = rangeIn(box);
  const line = r?.collapsed && lineOf(box, r.startContainer);
  const lang = line && line.localName !== "li" ? fenceOf(line.textContent) : null;
  if (lang === null) {
    return false;
  }
  const all = doc.createRange();
  all.selectNodeContents(line);
  select(box, all);
  doc.execCommand("delete");
  ensureLine(box);
  doc.execCommand("formatBlock", false, "pre");
  const pre = within(box, rangeIn(box)?.startContainer, "pre");
  if (pre && lang) {
    pre.setAttribute("data-lang", lang);
    box.dispatchEvent(new doc.defaultView.Event("input", { bubbles: true })); // the Markdown gets the language
  }
  return true;
}

/** Enter in a code block on its empty last line: the code block ends, the cursor goes to a new line after it. */
function leaveCodeBlock(box, pre) {
  const doc = box.ownerDocument;
  pre.textContent = codeText(pre).replace(/\n$/, "");
  const line = h(doc, "div", {}, [h(doc, "br")]);
  pre.after(line);
  doc.defaultView.getSelection().collapse(line, 0);
  box.dispatchEvent(new doc.defaultView.Event("input", { bubbles: true }));
}

/**
 * Enter: in a list or a code block a new line, as in Teams (an empty list item ends the list, an empty last line
 * ends the code block). Else onEnter() (send).
 */
function enterKey(box, event, onEnter) {
  const r = rangeIn(box);
  const pre = r && within(box, r.startContainer, "pre");
  if (pre) {
    const tail = r.cloneRange();
    tail.setEnd(pre, pre.childNodes.length);
    if (r.collapsed && !tail.toString() && /(^|\n)$/.test(codeText(pre))) {
      event.preventDefault();
      leaveCodeBlock(box, pre);
    }
    return;
  }
  if (r && within(box, r.startContainer, "li")) {
    return;
  }
  event.preventDefault();
  if (!openCodeBlock(box)) {
    onEnter();
  }
}

// The arrow keys: [direction, granularity] of Selection.modify(). Left and right go by what you see, also in
// right-to-left text.
const ARROWS = {
  ArrowUp: ["backward", "line"],
  ArrowDown: ["forward", "line"],
  ArrowLeft: ["left", "character"],
  ArrowRight: ["right", "character"],
};

/**
 * An arrow key moves the cursor with Selection.modify(). Gecko's own cursor move in a contenteditable element of
 * Thunderbird's main window takes the focus to the spaces toolbar. Shift extends the selection; Ctrl (macOS: Option)
 * goes by words, Cmd+Left and Cmd+Right on macOS to the ends of the line. Other keys with Ctrl or Cmd (Ctrl+Up:
 * the previous conversation) stay Thunderbird's. Returns true when it moved the cursor.
 */
function arrowKey(box, event) {
  const mac = globalThis.Services?.appinfo?.OS === "Darwin";
  const word = mac ? event.altKey : event.ctrlKey;
  const lineEnd = mac && event.metaKey;
  const other = mac ? event.ctrlKey : event.altKey || event.metaKey;
  const [direction, step] = ARROWS[event.key] || [];
  if (!direction || other || (step === "line" && (word || lineEnd))) {
    return false;
  }
  const granularity = word ? "word" : lineEnd ? "lineboundary" : step;
  const sel = box.ownerDocument.defaultView.getSelection();
  const r = rangeIn(box);
  if (!r) {
    return false;
  }
  const anchor = [sel.anchorNode, sel.anchorOffset];
  const focus = [sel.focusNode, sel.focusOffset];
  sel.modify(event.shiftKey ? "extend" : "move", direction, granularity);
  if (!box.contains(sel.focusNode)) {
    sel.setBaseAndExtent(...anchor, ...focus); // the first or last line: the cursor stays in the box
  }
  return true;
}

/** Shift+Enter, Ctrl+Enter: a new line. In a list item or a code block a line break in it. */
function newLineKey(box, event) {
  const r = rangeIn(box);
  if (r && (within(box, r.startContainer, "li") || within(box, r.startContainer, "pre"))) {
    return;
  }
  event.preventDefault();
  box.ownerDocument.execCommand("insertParagraph");
}

/** Text that you paste or drop: HTML from other programs keeps its formatting, as Markdown. */
function pastedMarkdown(box, dt) {
  const html = dt?.getData("text/html") || "";
  if (html) {
    // An inert document: it runs no scripts and loads no pictures. Only its text and formatting are read.
    const pasted = new box.ownerDocument.defaultView.DOMParser().parseFromString(html, "text/html");
    return { md: markdownOf(pasted.body) };
  }
  return { text: dt?.getData("text/plain") || "" };
}

/** Text of a paste or a drop (a DataTransfer) into the box of view, at the cursor. */
export function insertPasted(box, view, dt) {
  const { md, text } = pastedMarkdown(box, dt);
  if (md) {
    insertMarkdown(box, md, labelsOf(view));
  } else if (text) {
    insertText(box, text);
  }
}

/**
 * The box for the input area of view. onEnter(): Enter (send). onPaste(event): files in a paste (they go into the
 * card); returns true when it took them. Returns the box; detach() takes the box away.
 */
export function attachRichBox(view, { onEnter, onPaste }) {
  const doc = view.ownerDocument;
  const win = doc.defaultView;
  const input = view.inputBox;
  const signal = signalOf(win);
  const box = h(doc, "div", {
    class: "nctalk-box",
    contenteditable: "true",
    role: "textbox",
    "aria-multiline": "true",
    "aria-label": "Type a message",
    "data-placeholder": "Type a message",
    empty: "",
  });
  input.before(box);
  ensureLine(box);

  // The text box keeps the Markdown. A value that code sets shows in the box.
  const store = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value");
  Object.defineProperty(input, "value", {
    configurable: true,
    get: () => store.get.call(input),
    set: v => {
      store.set.call(input, v);
      const md = store.get.call(input);
      if (markdownOf(box) !== md) {
        showMarkdown(box, md, labelsOf(view));
      }
    },
  });
  Object.defineProperty(input, "focus", { configurable: true, value: () => box.focus() });
  if (input.value) {
    showMarkdown(box, input.value, labelsOf(view));
  }

  box.addEventListener(
    "input",
    event => {
      autoFormat(box, event);
      ensureLine(box); // after "select all" and Delete
      const md = markdownOf(box);
      box.toggleAttribute("empty", !md && !box.querySelector("li, pre, blockquote"));
      if (md !== store.get.call(input)) {
        store.set.call(input, md);
        input.dispatchEvent(new win.Event("input", { bubbles: true })); // Thunderbird's typing notification
      }
    },
    { signal },
  );
  box.addEventListener("blur", () => (box._nctalkRange = rangeIn(box)?.cloneRange() || box._nctalkRange), { signal });
  box.addEventListener(
    "focus",
    () => {
      box._nctalkRange = null;
      ensureLine(box);
    },
    { signal },
  );
  box.addEventListener(
    "keypress",
    event => {
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
        enterKey(box, event, onEnter);
      } else if (event.key === "Enter") {
        newLineKey(box, event);
      } else if (!input.value && NAV_KEYS.has(event.key) && !box.querySelector("li, pre, blockquote")) {
        // As Thunderbird's text box: the messages scroll.
        const copy = new win.KeyboardEvent("keypress", event);
        event.preventDefault();
        view.convBrowser.focus();
        view.convBrowser.dispatchEvent(copy);
        box.focus();
      } else if (arrowKey(box, event)) {
        event.preventDefault();
      }
    },
    { signal },
  );
  box.addEventListener(
    "paste",
    event => {
      if (onPaste(event)) {
        return;
      }
      event.preventDefault();
      insertPasted(box, view, event.clipboardData);
    },
    { signal },
  );
  // Text that you drop: as a paste, at the drop place. Files: the card takes them (talkUiDrop).
  box.addEventListener(
    "drop",
    event => {
      const dt = event.dataTransfer;
      if ([...(dt?.types || [])].includes("Files")) {
        return;
      }
      event.preventDefault();
      const at = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
      if (at && box.contains(at.offsetNode)) {
        box.focus();
        win.getSelection().collapse(at.offsetNode, at.offset);
      }
      insertPasted(box, view, dt);
    },
    { signal },
  );
  // Right-click: Thunderbird's menu of its text box (Undo, Cut, Copy, Paste, Select All).
  box.addEventListener(
    "contextmenu",
    event => {
      const menu = doc.getElementById("chatContextMenu");
      if (menu) {
        event.preventDefault();
        menu.openPopupAtScreen(event.screenX, event.screenY, true);
      }
    },
    { signal },
  );
  // Spell check and language as Thunderbird sets them on its text box.
  const copyAttributes = () => {
    box.setAttribute("spellcheck", input.getAttribute("spellcheck") === "true" ? "true" : "false");
    box.setAttribute("lang", input.getAttribute("lang") || "");
  };
  copyAttributes();
  const observer = new win.MutationObserver(copyAttributes);
  observer.observe(input, { attributes: true, attributeFilter: ["spellcheck", "lang"] });
  signal?.addEventListener("abort", () => observer.disconnect());

  box.detach = () => {
    observer.disconnect();
    delete input.value;
    delete input.focus;
    box.remove();
  };
  return box;
}
