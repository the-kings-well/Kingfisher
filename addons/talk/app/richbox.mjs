/*
 * The input box of the Talk page, as in Teams: it shows the formatting (bold, lists, quotes, code, mentions) and no
 * Markdown signs. The box is a contenteditable <div>; its value is the Markdown of what it shows
 * (core/talkRichText.mjs). Markdown that you type becomes its format at once. The edit commands keep each change
 * in the undo history: Ctrl+Z gives the signs back. A known custom emoji (":name:") shows as its image, with the
 * text as its alt text.
 */
import { splitCustomEmoji } from "../core/talkCustomEmoji.mjs";
import {
  blockShortcut,
  fenceOf,
  inlineShortcut,
  markdownOf,
  mentionNode,
  parseMarkdown,
} from "../core/talkRichText.mjs";
import { customAttrs } from "./customEmoji.mjs";

const BLOCKS = new Set(["div", "p", "blockquote", "ul", "ol", "li", "pre"]);
// Keys that scroll the messages when the box is empty.
const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);

// No emoji images in these elements (span: a mention).
const NO_EMOJI = new Set(["code", "pre", "a", "span"]);
const NONE = new Map();
const emojiTree = name => ({ tag: "img", attrs: customAttrs(name), children: [] });

/**
 * The DOM nodes of a tree of parseMarkdown. Text goes in as text nodes, attributes as attributes. known: the custom
 * emoji that become images (RichBox loads the pictures).
 */
function build(n, known = NONE) {
  if (typeof n === "string") {
    const parts = splitCustomEmoji(n, known);
    return parts.some(p => p.emoji)
      ? parts.flatMap(p => build(p.emoji ? emojiTree(p.emoji) : p.text))
      : [document.createTextNode(n)];
  }
  const el = document.createElement(n.tag);
  for (const [k, v] of Object.entries(n.attrs || {})) {
    el.setAttribute(k, v);
  }
  el.append(...n.children.flatMap(c => build(c, NO_EMOJI.has(n.tag) ? NONE : known)));
  return [el];
}

/** The HTML of trees of parseMarkdown, for execCommand("insertHTML"): the DOM escapes the text. */
function htmlOf(trees, known = NONE) {
  const holder = document.createElement("div");
  holder.append(...trees.flatMap(t => build(t, known)));
  return holder.innerHTML;
}

/** The element of tag that contains the node, inside box, or null. */
function within(box, n, tag) {
  for (let e = n?.nodeType === 1 ? n : n?.parentNode; e && e !== box; e = e.parentNode) {
    if (e.localName === tag) {
      return e;
    }
  }
  return null;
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

/** The text of a code block, with "\n" for each <br>, without the <br> that only keeps the last line open. */
function codeText(pre) {
  const text = [...pre.childNodes].map(n => (n.localName === "br" ? "\n" : n.textContent)).join("");
  return pre.lastChild?.localName === "br" ? text.replace(/\n$/, "") : text;
}

/** Select the range: the next edit command changes the selection. */
function select(range) {
  const sel = window.getSelection();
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
const STATE_COMMANDS = { bold: "bold", italic: "italic", strike: "strikeThrough" };
const STATE_TAGS = { code: "code", codeblock: "pre", quote: "blockquote", link: "a" };

export class RichBox {
  /** The contenteditable element. */
  el;
  #range = null; // the cursor when the box lost the focus
  #labels;
  #onEnter;
  #onPaste;
  #onScrollKey;
  #onChange;
  #askLink;
  #emoji;

  /**
   * el: the contenteditable element. labels(): the names of the people that are mentioned (the @ list).
   * onEnter(): Enter (send). onPaste(event): files of a paste; true when it took them. onScrollKey(key): a scroll
   * key in the empty box. onChange(): the text changed. askLink(text): Promise of the address of a link, or "".
   * emoji: the custom emoji {known(): Map with the names, load(img): load the picture of an image}.
   */
  constructor(el, { labels, onEnter, onPaste, onScrollKey, onChange, askLink, emoji }) {
    this.el = el;
    this.#labels = labels;
    this.#onEnter = onEnter;
    this.#onPaste = onPaste;
    this.#onScrollKey = onScrollKey;
    this.#onChange = onChange;
    this.#askLink = askLink;
    this.#emoji = emoji;
    this.#ensureLine();
    el.addEventListener("input", e => this.#input(e));
    el.addEventListener("keydown", e => this.#key(e));
    el.addEventListener("paste", e => this.#paste(e));
    el.addEventListener("drop", e => this.#drop(e));
    el.addEventListener("blur", () => (this.#range = this.#rangeIn()?.cloneRange() || this.#range));
    el.addEventListener("focus", () => {
      this.#range = null;
      this.#ensureLine();
    });
  }

  /** The Markdown of the box. */
  get value() {
    return markdownOf(this.el);
  }

  /** Show Markdown in the box, the cursor at the end. */
  set value(md) {
    const box = this.el;
    const known = this.#emoji.known();
    box.replaceChildren(...(md ? parseMarkdown(md, this.#labels()).flatMap(t => build(t, known)) : []));
    this.#loadEmoji();
    this.#ensureLine();
    this.#markEmpty();
    this.#range = null;
    if (document.activeElement === box) {
      this.#cursorToEnd();
    }
  }

  /** Focus the box and put the cursor back where it was: a click on a button can take the focus. */
  focus() {
    const range = this.#range; // the focus event clears it
    this.el.focus();
    if (range && this.el.contains(range.startContainer)) {
      select(range);
    }
  }

  /** Insert text at the cursor, as if typed. Known custom emoji become images. */
  insertText(text) {
    this.focus();
    const code = text.includes("`") || this.#noEmojiAt(this.#rangeIn()?.startContainer);
    const known = code ? NONE : this.#emoji.known();
    const parts = splitCustomEmoji(text, known);
    if (!parts.some(p => p.emoji)) {
      document.execCommand("insertText", false, text);
      return;
    }
    for (const p of parts) {
      if (p.emoji) {
        document.execCommand("insertHTML", false, htmlOf([emojiTree(p.emoji)]));
      } else {
        document.execCommand("insertText", false, p.text);
      }
    }
  }

  /**
   * Insert Markdown at the cursor, with its formatting (a paste). One line goes into the current line; more lines
   * become lines and blocks of their own.
   */
  insertMarkdown(md) {
    if (!md) {
      return;
    }
    const trees = parseMarkdown(md, this.#labels());
    this.focus();
    const inline = trees.length === 1 && trees[0].tag === "div";
    document.execCommand("insertHTML", false, htmlOf(inline ? trees[0].children : trees, this.#emoji.known()));
  }

  /** Insert a mention (a unit with the person's name) in place of range: the @word that you typed. */
  insertMention(range, label) {
    this.focus();
    select(range);
    document.execCommand("insertHTML", false, htmlOf([mentionNode(label)]) + "\u00a0");
    // insertHTML drops contenteditable: set it again, so that the mention stays one unit.
    for (const m of this.el.querySelectorAll("[data-mention]:not([contenteditable])")) {
      m.setAttribute("contenteditable", "false");
    }
  }

  /**
   * The @word before the cursor: {range, query} (range: from "@" to the cursor), or null. The word is in one text
   * node: "@" at the start of a line or after a space (Nextcloud's rule).
   */
  mentionAtCursor() {
    const box = this.el;
    const r = this.#rangeIn();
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

  /** A format command of the format row or of a shortcut (core/talkRichText.mjs FORMATS). */
  async format(kind) {
    this.focus();
    document.execCommand("styleWithCSS", false, false);
    if (STATE_COMMANDS[kind]) {
      document.execCommand(STATE_COMMANDS[kind]);
    } else if (kind === "ul" || kind === "ol") {
      document.execCommand(kind === "ul" ? "insertUnorderedList" : "insertOrderedList");
    } else if (kind === "code") {
      this.#toggleCode();
    } else if (kind === "codeblock") {
      this.#toggleBlock("pre");
    } else if (kind === "quote") {
      this.#toggleBlock("blockquote");
    } else if (kind === "link") {
      await this.#addLink();
    }
  }

  /**
   * The formats (kinds of format()) at the cursor. Bold, italic and strikethrough come from the editor: after
   * Ctrl+B with no selection, the text that you type next is bold.
   */
  activeFormats() {
    const on = new Set();
    const r = this.#rangeIn();
    if (!r) {
      return on;
    }
    for (const [kind, command] of Object.entries(STATE_COMMANDS)) {
      try {
        if (document.queryCommandState(command)) {
          on.add(kind);
        }
      } catch {
        // no editor state: the format is off
      }
    }
    for (const [kind, tag] of Object.entries(STATE_TAGS)) {
      if (within(this.el, r.startContainer, tag)) {
        on.add(kind);
      }
    }
    const list = within(this.el, r.startContainer, "li")?.parentNode?.localName;
    if (list === "ul" || list === "ol") {
      on.add(list);
    }
    return on;
  }

  /** Text of a paste or a drop (a DataTransfer), at the cursor. HTML keeps its formatting, as Markdown. */
  insertPasted(dt) {
    const html = dt?.getData("text/html") || "";
    if (html) {
      // An inert document: it runs no scripts and loads no pictures. Only its text and formatting are read.
      const pasted = new DOMParser().parseFromString(html, "text/html");
      this.insertMarkdown(markdownOf(pasted.body));
      return;
    }
    const text = dt?.getData("text/plain") || "";
    if (text) {
      this.insertText(text);
    }
  }

  // --- the cursor ---

  /** The cursor of the box: the selection of the page, when it is in the box. */
  #rangeIn() {
    const sel = window.getSelection();
    return sel.rangeCount && this.el.contains(sel.getRangeAt(0).commonAncestorContainer) ? sel.getRangeAt(0) : null;
  }

  /**
   * Each line of the box is a <div>, so that the format commands (list, quote, code block) change one line. Text
   * directly in the box has no line: Gecko then cannot make a list of it.
   */
  #ensureLine() {
    const box = this.el;
    const only = box.childNodes.length === 1 ? box.firstChild : null;
    if (box.childNodes.length && only?.localName !== "br") {
      return;
    }
    const line = document.createElement("div");
    line.append(document.createElement("br"));
    box.replaceChildren(line);
    if (document.activeElement === box) {
      window.getSelection().collapse(line, 0);
    }
  }

  /** True when text at node n shows no emoji images: code and links. */
  #noEmojiAt(n) {
    return [...NO_EMOJI].some(tag => within(this.el, n, tag));
  }

  /** Load the pictures of the new custom emoji. The images come from HTML, which has only their names. */
  #loadEmoji() {
    for (const img of this.el.querySelectorAll("img.nctalk-custom-emoji:not([src])")) {
      this.#emoji.load(img);
    }
  }

  #markEmpty() {
    this.el.toggleAttribute("empty", !this.value && !this.el.querySelector("li, pre, blockquote"));
  }

  /**
   * Put the cursor at the end of the last line. The text that you type next has no inline format: after code or a
   * link, an empty mark (U+200B) takes the cursor.
   */
  #cursorToEnd() {
    let n = this.el;
    while (BLOCKS.has(n.lastChild?.localName) && n.localName !== "pre") {
      n = n.lastChild;
    }
    const sel = window.getSelection();
    let last = n.lastChild;
    if (last?.nodeType === 1 && last.localName !== "br" && n.localName !== "pre") {
      last = document.createTextNode("\u200b");
      n.append(last);
    }
    if (last?.nodeType === 3) {
      sel.collapse(last, last.length);
    } else {
      sel.collapse(n, n.childNodes.length - (last?.localName === "br" ? 1 : 0));
    }
  }

  // --- the format commands ---

  /**
   * Wrap the selection in <code>, or take the code format away. With the cursor in code and no selection, the text
   * that you type next is after the code.
   */
  #toggleCode() {
    const r = this.#rangeIn();
    const code = r && within(this.el, r.startContainer, "code");
    if (code && r.collapsed) {
      const after = document.createTextNode("\u200b");
      code.after(after);
      window.getSelection().collapse(after, 1);
      return;
    }
    if (code) {
      window.getSelection().selectAllChildren(code);
      document.execCommand("insertText", false, code.textContent);
      return;
    }
    const text = r ? r.toString() : "";
    document.execCommand("insertHTML", false, htmlOf([{ tag: "code", attrs: {}, children: [text || "\u200b"] }]));
  }

  /** A block format (quote, code block): set it, or take it away when the cursor is in one. */
  #toggleBlock(tag) {
    const r = this.#rangeIn();
    if (r && within(this.el, r.startContainer, tag)) {
      document.execCommand(tag === "blockquote" ? "outdent" : "formatBlock", false, "div");
    } else {
      document.execCommand("formatBlock", false, tag);
    }
  }

  /** A link: the selected text links to an address that you type. No selection: the address is the text. */
  async #addLink() {
    const r = this.#rangeIn();
    const range = r?.cloneRange();
    const text = r ? r.toString() : "";
    const href = String((await this.#askLink(/^https?:\/\//i.test(text) ? text : "https://")) || "").trim();
    if (!/^https?:\/\/[^\s]+$/i.test(href)) {
      this.focus();
      return;
    }
    this.el.focus();
    if (range) {
      select(range);
    }
    if (text) {
      document.execCommand("createLink", false, href);
    } else {
      document.execCommand("insertHTML", false, htmlOf([{ tag: "a", attrs: { href }, children: [href] }]));
    }
  }

  // --- typing ---

  #input(e) {
    this.#autoFormat(e);
    this.#ensureLine(); // after "select all" and Delete
    this.#loadEmoji();
    this.#markEmpty();
    this.#onChange();
  }

  /**
   * Markdown that you typed becomes its format, as in Teams: "**bold**" when you type the last sign, "- ", "1. "
   * and "> " at the start of a line. The last ":" of a custom emoji makes its image.
   */
  #autoFormat(e) {
    if (!/^insert(Composition)?Text$/.test(e.inputType || "")) {
      return;
    }
    const box = this.el;
    const r = this.#rangeIn();
    const n = r?.endContainer;
    if (!r?.collapsed || n.nodeType !== 3 || within(box, n, "code") || within(box, n, "pre")) {
      return;
    }
    const line = lineOf(box, n);
    if (/ $/.test((e.data || "").replace(/\u00a0/g, " ")) && line?.localName !== "li") {
      const head = document.createRange();
      head.setStart(line || box, 0);
      head.setEnd(n, r.endOffset);
      const kind = blockShortcut(head.toString());
      if (kind && !(kind === "quote" && within(box, n, "blockquote"))) {
        select(head);
        document.execCommand("delete");
        this.#ensureLine();
        this.format(kind);
        return;
      }
    }
    const before = n.nodeValue.slice(0, r.endOffset);
    const openCode = before.split("`").length % 2 === 0; // "`:name:" becomes code with the next "`"
    const name = openCode || this.#noEmojiAt(n) ? "" : /:([\w-]+):$/.exec(before)?.[1];
    if (name && this.#emoji.known().has(name)) {
      const text = document.createRange();
      text.setStart(n, before.length - name.length - 2);
      text.setEnd(n, r.endOffset);
      select(text);
      document.execCommand("insertHTML", false, htmlOf([emojiTree(name)]));
      return;
    }
    const found = inlineShortcut(before);
    if (found) {
      const signs = document.createRange();
      signs.setStart(n, found.start);
      signs.setEnd(n, r.endOffset);
      select(signs);
      // The empty mark after the format takes the cursor: the text that you type next has no format.
      document.execCommand("insertHTML", false, htmlOf([INLINE_TREES[found.format](found.text), "\u200b"]));
    }
  }

  #key(e) {
    if (e.defaultPrevented || e.isComposing) {
      return;
    }
    const mods = e.ctrlKey || e.altKey || e.metaKey;
    if (e.key === "Enter" && !e.shiftKey && !mods) {
      this.#enterKey(e);
    } else if (e.key === "Enter" && (e.shiftKey || e.ctrlKey) && !e.altKey && !e.metaKey) {
      this.#newLineKey(e);
    } else if (SCROLL_KEYS.has(e.key) && !mods && !e.shiftKey && !this.value) {
      if (!this.el.querySelector("li, pre, blockquote")) {
        e.preventDefault();
        this.#onScrollKey(e.key);
      }
    }
  }

  /**
   * Enter: in a list or a code block a new line, as in Teams (an empty list item ends the list, an empty last line
   * ends the code block). On a line "```" or "```python": a code block. Else onEnter() (send).
   */
  #enterKey(e) {
    const box = this.el;
    const r = this.#rangeIn();
    const pre = r && within(box, r.startContainer, "pre");
    if (pre) {
      const tail = r.cloneRange();
      tail.setEnd(pre, pre.childNodes.length);
      if (r.collapsed && !tail.toString() && /(^|\n)$/.test(codeText(pre))) {
        e.preventDefault();
        this.#leaveCodeBlock(pre);
      }
      return;
    }
    if (r && within(box, r.startContainer, "li")) {
      return;
    }
    e.preventDefault();
    if (!this.#openCodeBlock()) {
      this.#onEnter();
    }
  }

  /** Shift+Enter, Ctrl+Enter: a new line. In a list item or a code block a line break in it. */
  #newLineKey(e) {
    const r = this.#rangeIn();
    if (r && (within(this.el, r.startContainer, "li") || within(this.el, r.startContainer, "pre"))) {
      return;
    }
    e.preventDefault();
    document.execCommand("insertParagraph");
  }

  /** Enter on a line "```" or "```python": the line becomes a code block with this language. */
  #openCodeBlock() {
    const box = this.el;
    const r = this.#rangeIn();
    const line = r?.collapsed && lineOf(box, r.startContainer);
    const lang = line && line.localName !== "li" ? fenceOf(line.textContent) : null;
    if (lang === null) {
      return false;
    }
    const all = document.createRange();
    all.selectNodeContents(line);
    select(all);
    document.execCommand("delete");
    this.#ensureLine();
    document.execCommand("formatBlock", false, "pre");
    const pre = within(box, this.#rangeIn()?.startContainer, "pre");
    if (pre && lang) {
      pre.setAttribute("data-lang", lang);
      this.#onChange(); // the Markdown gets the language
    }
    return true;
  }

  /** Enter in a code block on its empty last line: the code block ends, the cursor goes to a new line after it. */
  #leaveCodeBlock(pre) {
    pre.textContent = codeText(pre).replace(/\n$/, "");
    const line = document.createElement("div");
    line.append(document.createElement("br"));
    pre.after(line);
    window.getSelection().collapse(line, 0);
    this.#onChange();
  }

  // --- paste and drop ---

  #paste(e) {
    if (this.#onPaste(e)) {
      return;
    }
    e.preventDefault();
    this.insertPasted(e.clipboardData);
  }

  /** Text that you drop: as a paste, at the drop place. Files: the input card takes them. */
  #drop(e) {
    const dt = e.dataTransfer;
    if ([...(dt?.types || [])].includes("Files")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const at = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    if (at && this.el.contains(at.offsetNode)) {
      this.el.focus();
      window.getSelection().collapse(at.offsetNode, at.offset);
    }
    this.insertPasted(dt);
  }
}
