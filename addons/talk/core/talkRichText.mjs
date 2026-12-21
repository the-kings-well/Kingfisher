/*
 * The text of the input box, as in Teams: the box shows the formatting, Talk gets Markdown. markdownOf() reads the
 * box (a DOM tree) as Markdown. parseMarkdown() makes a tree from Markdown, which the box shows (app/richbox.mjs).
 * Both use the same subset: bold, italic, strikethrough, code, code blocks (with a language), quotes, lists, links
 * and mentions. inlineShortcut(), blockShortcut() and fenceOf() find the Markdown that you type, so that the box
 * can format it at once. FORMATS and shortcutOf() are the formats of the format row and their shortcuts.
 * The module has no DOM, so that the unit tests can run it without Thunderbird.
 */

const BLOCK = new Set(["div", "p", "blockquote", "ul", "ol", "li", "pre", "h1", "h2", "h3", "h4", "h5", "h6"]);
const MARKS = { b: "**", strong: "**", i: "*", em: "*", s: "~~", strike: "~~", del: "~~" };
const HTTP = /^https?:\/\/[^\s]+$/i;
const SKIP = new Set(["script", "style", "template", "head", "title", "noscript"]); // in a paste: no text
/** The language of a code block ("```python"): a name for syntax highlighting, as the Talk apps read it. */
export const CODE_LANGUAGE = /^[\w+#.-]{1,32}$/;

const tagOf = n => (n?.nodeType === 1 ? String(n.localName || n.nodeName || "").toLowerCase() : "");
const kidsOf = n => [...(n?.childNodes || [])];
const attr = (n, name) => n.getAttribute?.(name) ?? null;

/** Text as Markdown sees it: the box has no-break spaces where you typed spaces, and zero-width marks. */
function cleanText(s) {
  return String(s ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/[\u200b\ufeff]/g, "");
}

/** The text of a node, with "\n" for each <br>. */
function textOf(n) {
  if (n.nodeType === 3) {
    return cleanText(n.nodeValue);
  }
  if (tagOf(n) === "br") {
    return "\n";
  }
  return kidsOf(n).map(textOf).join("");
}

/** Signs around each line of text. Spaces at the ends stay outside: Markdown makes no bold of "** a **". */
function mark(text, sign) {
  return text
    .split("\n")
    .map(line => {
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(line);
      return m[2] ? m[1] + sign + m[2] + sign + m[3] : line;
    })
    .join("\n");
}

function codeSpan(text) {
  const sign = text.includes("`") ? "``" : "`";
  return text ? sign + text + sign : "";
}

/** The Markdown of an inline node. A line break is "\n". */
function inline(n) {
  if (n.nodeType === 3) {
    return cleanText(n.nodeValue);
  }
  const tag = tagOf(n);
  if (!tag || SKIP.has(tag)) {
    return "";
  }
  const mention = attr(n, "data-mention");
  if (mention && textOf(n) === `@${mention}`) {
    return `@${mention}`;
  }
  switch (tag) {
    case "br":
      return "\n";
    case "img":
      return cleanText(attr(n, "alt") || "");
    case "code":
      return textOf(n).split("\n").map(codeSpan).join("\n");
    case "a": {
      const href = attr(n, "href") || "";
      const text = kidsOf(n).map(inline).join("");
      if (!HTTP.test(href) || text.trim() === href) {
        return text;
      }
      return text.trim() ? `[${text.trim()}](${href})` : href;
    }
    default: {
      const inner = kidsOf(n).map(inline).join("");
      return MARKS[tag] ? mark(inner, MARKS[tag]) : inner;
    }
  }
}

/**
 * The language of a code block in the box (data-lang), or of a paste: <pre class="language-x"> or
 * <pre><code class="language-x">.
 */
function languageOf(pre) {
  const code = kidsOf(pre).find(n => tagOf(n) === "code");
  for (const n of [pre, code].filter(Boolean)) {
    const lang = attr(n, "data-lang") || /(?:^|\s)(?:language|lang)-(\S+)/.exec(attr(n, "class") || "")?.[1] || "";
    if (CODE_LANGUAGE.test(lang)) {
      return lang;
    }
  }
  return "";
}

/** Indent each line after the first by the width of the list sign. */
function listItem(sign, lines) {
  const pad = " ".repeat(sign.length);
  return (lines.length ? lines : [""]).map((l, i) => (i ? (l ? pad + l : "") : sign + l));
}

/** The lines of a block element. */
function blockLines(el) {
  const tag = tagOf(el);
  switch (tag) {
    case "blockquote":
      return lines(el).map(l => (l ? `> ${l}` : ">"));
    case "ul":
    case "ol": {
      let n = Number(attr(el, "start")) || 1;
      const out = [];
      for (const li of kidsOf(el)) {
        if (li.nodeType === 3 && !cleanText(li.nodeValue).trim()) {
          continue;
        }
        out.push(...listItem(tag === "ol" ? `${n++}. ` : "- ", tagOf(li) === "li" ? lines(li) : blockOrLine(li)));
      }
      return out;
    }
    case "li":
      return listItem("- ", lines(el));
    case "pre":
      return ["```" + languageOf(el), ...textOf(el).replace(/\n$/, "").split("\n"), "```"];
    default:
      if (/^h[1-6]$/.test(tag)) {
        return lines(el).map(l => (l ? `${"#".repeat(Number(tag[1]))} ${l}` : l));
      }
      return lines(el);
  }
}

function blockOrLine(n) {
  return BLOCK.has(tagOf(n)) ? blockLines(n) : inline(n).split("\n");
}

/**
 * The lines of the content of a block. Gecko puts a <br> at the end of a line so that the line keeps its height:
 * the last <br> of a block makes no new line.
 */
function lines(el) {
  const out = [];
  let cur = null; // the open line, or null
  const flush = () => {
    if (cur !== null) {
      out.push(...cur.replace(/\n$/, "").split("\n"));
      cur = null;
    }
  };
  for (const n of kidsOf(el)) {
    if (BLOCK.has(tagOf(n)) && !attr(n, "data-mention")) {
      flush();
      out.push(...blockLines(n));
    } else if (n.nodeType === 3 && cur === null && /^[ \t\r]*\n\s*$/.test(n.nodeValue)) {
      continue; // the line breaks of HTML source between blocks (a paste)
    } else {
      cur = (cur ?? "") + inline(n);
    }
  }
  flush();
  return out;
}

/** The Markdown of the content of a node (the input box): what Talk gets. */
export function markdownOf(root) {
  return lines(root)
    .map(l => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\*\*\*\*|~~~~/g, "") // two marked parts next to each other: one part
    .replace(/\s+$/, "");
}

// --- Markdown to a tree: {tag, attrs, children}, the children are trees or strings. ---

const node = (tag, attrs = {}, children = []) => ({ tag, attrs, children });

/** A mention in the box: one unit (you cannot type into it), its label in data-mention. */
export function mentionNode(label) {
  return node("span", { class: "nctalk-box-mention", "data-mention": label, contenteditable: "false" }, [`@${label}`]);
}

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function inlineRegExp(labels) {
  const names = [...new Set(labels)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(esc);
  const parts = [
    "`([^`\\n]+)`",
    "\\*\\*\\*(?![\\s*])(.+?)(?<![\\s*])\\*\\*\\*",
    "\\*\\*(?![\\s*])(.+?)(?<![\\s*])\\*\\*",
    "~~(?![\\s~])(.+?)(?<![\\s~])~~",
    "\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)",
    "(?<![\\p{L}\\p{N}*])\\*(?![\\s*])(.+?)(?<![\\s*])\\*(?![\\p{L}\\p{N}*])",
    "(?<![\\p{L}\\p{N}_])_(?![\\s_])(.+?)(?<![\\s_])_(?![\\p{L}\\p{N}_])",
  ];
  if (names.length) {
    parts.push(`(?<=^|\\s)@(${names.join("|")})(?=$|[\\s.,!?;:)])`);
  }
  return new RegExp(parts.join("|"), "gu");
}

/** The inline parts of one line. labels: the names of the people you mention ("@Name" becomes a mention). */
function inlineMarkdown(text, labels) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(inlineRegExp(labels))) {
    if (m.index > last) {
      out.push(text.slice(last, m.index));
    }
    const [, code, boldItalic, bold, strike, linkText, href, star, underscore, mention] = m;
    if (code !== undefined) {
      out.push(node("code", {}, [code]));
    } else if (boldItalic !== undefined) {
      out.push(node("b", {}, [node("i", {}, inlineMarkdown(boldItalic, labels))]));
    } else if (bold !== undefined) {
      out.push(node("b", {}, inlineMarkdown(bold, labels)));
    } else if (strike !== undefined) {
      out.push(node("s", {}, inlineMarkdown(strike, labels)));
    } else if (linkText !== undefined) {
      out.push(node("a", { href }, inlineMarkdown(linkText, labels)));
    } else if (star !== undefined || underscore !== undefined) {
      out.push(node("i", {}, inlineMarkdown(star ?? underscore, labels)));
    } else {
      out.push(mentionNode(mention));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

function listSign(line) {
  const m = /^(?:([-*+])|(\d{1,9})\.) (.*)$/.exec(line);
  return m ? { ordered: !m[1], start: Number(m[2]) || 1, text: m[3] } : null;
}

/** One line in the box: a <div>. An empty line has a <br>, so that it keeps its height. */
const lineNode = (text, labels) => node("div", {}, text ? inlineMarkdown(text, labels) : [node("br")]);

/**
 * The blocks of Markdown text, for the box: lines (<div>), quotes, lists and code blocks.
 *
 * @param {string} md
 * @param {string[]} labels - the names of the people that are mentioned
 */
export function parseMarkdown(md, labels = []) {
  const src = String(md ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks = [];
  let i = 0;
  while (i < src.length) {
    const line = src[i];
    const end = /^```/.test(line) ? src.findIndex((l, k) => k > i && /^```\s*$/.test(l)) : -1;
    if (end > i) {
      const lang = line.slice(3).trim();
      const attrs = CODE_LANGUAGE.test(lang) ? { "data-lang": lang } : {};
      blocks.push(node("pre", attrs, [src.slice(i + 1, end).join("\n")]));
      i = end + 1;
      continue;
    }
    if (/^>( |$)/.test(line)) {
      const quote = [];
      while (i < src.length && /^>( |$)/.test(src[i])) {
        quote.push(src[i++].replace(/^> ?/, ""));
      }
      blocks.push(node("blockquote", {}, parseMarkdown(quote.join("\n"), labels)));
      continue;
    }
    const first = listSign(line);
    if (first) {
      const items = [];
      for (let s = first; s?.ordered === first.ordered; s = i < src.length ? listSign(src[i]) : null) {
        items.push(node("li", {}, s.text ? inlineMarkdown(s.text, labels) : [node("br")]));
        i++;
      }
      const attrs = first.ordered && first.start !== 1 ? { start: String(first.start) } : {};
      blocks.push(node(first.ordered ? "ol" : "ul", attrs, items));
      continue;
    }
    blocks.push(lineNode(line, labels));
    i++;
  }
  return blocks;
}

// --- Markdown that you type: the box formats it at once, as in Teams. ---

// Signs around text, at the end of the text before the cursor. The text has no space at its ends, as in
// inlineRegExp. A sign directly before the first sign makes no match: "***a**" is not "*" and bold.
const SHORTCUTS = [
  ["code", /(?<!`)`([^`]*[^`\s][^`]*)`$/u],
  ["bi", /(?<![*\p{L}\p{N}])\*\*\*([^*\s](?:[^*]*[^*\s])?)\*\*\*$/u],
  ["b", /(?<!\*)\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/u],
  ["s", /(?<!~)~~([^~\s](?:[^~]*[^~\s])?)~~$/u],
  ["i", /(?<![*\p{L}\p{N}])\*([^*\s](?:[^*]*[^*\s])?)\*$/u],
  ["i", /(?<![_\p{L}\p{N}])_([^_\s](?:[^_]*[^_\s])?)_$/u],
];

/**
 * The inline format that the text before the cursor ends with: {start, format, text} (format: b, i, bi, s or code;
 * start: the index of the first sign), or null.
 */
export function inlineShortcut(before) {
  for (const [format, re] of SHORTCUTS) {
    const m = re.exec(before);
    if (m) {
      return { start: m.index, format, text: m[1] };
    }
  }
  return null;
}

const BLOCK_SIGNS = { "- ": "ul", "* ": "ul", "1. ": "ol", "> ": "quote" };

/** The block format of a sign at the start of a line ("- ", "1. ", "> "): ul, ol, quote, or null. */
export function blockShortcut(lineBefore) {
  return BLOCK_SIGNS[cleanText(lineBefore)] || null;
}

/** A line that opens a code block ("```" or "```python"): its language ("" for none), or null. */
export function fenceOf(line) {
  const m = /^```(.*)$/.exec(cleanText(line).trim());
  return m && (!m[1] || CODE_LANGUAGE.test(m[1])) ? m[1] : null;
}

/**
 * The formats of the format row: [title, kind, shortcut]. The kind is the command of the input box and the icon
 * (app/icons/fmt-<kind>.svg). The shortcuts are the ones of Teams; Ctrl+K stays Thunderbird's search.
 */
export const FORMATS = [
  ["Bold", "bold", "Ctrl+B"],
  ["Italic", "italic", "Ctrl+I"],
  ["Strikethrough", "strike", "Ctrl+Shift+X"],
  ["Code", "code"],
  ["Code block", "codeblock"],
  ["Quote", "quote"],
  ["Bulleted list", "ul"],
  ["Numbered list", "ol"],
  ["Link", "link"],
];

/** The shortcut of a key event, in the form of FORMATS ("Ctrl+Shift+X"), or "". mac: Cmd is Ctrl. */
export function shortcutOf(event, mac = false) {
  if (!(mac ? event.metaKey : event.ctrlKey) || event.altKey || !/^[a-z]$/i.test(event.key || "")) {
    return "";
  }
  return `Ctrl+${event.shiftKey ? "Shift+" : ""}${event.key.toUpperCase()}`;
}

/** The text of a shortcut for the computer: "Cmd+B" on macOS. */
export function shortcutLabel(shortcut, mac = false) {
  return mac ? shortcut.replace(/^Ctrl\+/, "Cmd+") : shortcut;
}
