/*
 * The text of a Talk message as a tree of plain data nodes, for the Talk page. The page makes DOM nodes from the tree
 * (app/render.mjs): text goes in as text nodes only, so a message can never add HTML.
 *
 * Nodes: {t: "text", v}, {t: "br"}, {t: "a", href, c}, and {t: TAG, c} for the tags b, i, u, del, code, pre and
 * tag. "u" is an underscore phrase, "tag" is the visible mark of a phrase (*, /, _). c: the child nodes.
 *
 * The steps: the Talk text with its parameters and a Markdown subset, then the phrases (*bold*, /italic/,
 * _underline_) and links of the plain text, as in the plain-text messages of Thunderbird, and a line break for each
 * new line.
 */
import { MENTION_TYPES, cleanRoomName, stripBidi } from "./talkFormat.mjs";

const isHttp = u => /^https?:\/\//i.test(u || "");
/** The URL as a browser reads it ("\\" is "/" there), or null. */
const parsed = url => {
  try {
    return new URL(url);
  } catch (e) {
    return null;
  }
};
const hostNote = url => text(` (→ ${parsed(url)?.host || "invalid address"})`);
// Stash markers: \u0000<index>\u0000. A message cannot contain them (removed from the input).
// eslint-disable-next-line no-control-regex -- \u0000 is the stash marker
const MARK_RE = /\u0000(\d+)\u0000/g;

const text = v => ({ t: "text", v });
const el = (t, c) => ({ t, c });

/** A link of a parameter. Its name can claim anything, so a link to another host than `home` shows its host. */
function paramLink(name, url, home) {
  const link = { t: "a", href: url, c: [text(name)] };
  const own = parsed(home)?.origin;
  return own && parsed(url)?.origin === own ? [link] : [link, hostNote(url)];
}

/** The nodes of one rich-object parameter of a message. home: the address of the Nextcloud server. */
export function paramNodes(p, home = "") {
  if (!p || typeof p !== "object") {
    return [];
  }
  const name = stripBidi(p.name ?? p.id ?? "");
  if (MENTION_TYPES.has(p.type)) {
    return [el("b", [text(`@${name}`)])];
  }
  if (p.type === "file") {
    return [text("📎 "), ...(isHttp(p.link) ? paramLink(name, p.link, home) : [text(name)])];
  }
  if (isHttp(p.link)) {
    return paramLink(name, p.link, home);
  }
  return name ? [text(name)] : [];
}

/** Parts of a message text: a string with stash markers, and the stashed node lists. */
class Stash {
  parts = [];

  put(nodes) {
    this.parts.push(nodes);
    return `\u0000${this.parts.length - 1}\u0000`;
  }

  /** The nodes of a string with markers. Plain text: scan(text) gives its nodes. */
  nodes(s, scan) {
    const out = [];
    let last = 0;
    for (const m of s.matchAll(MARK_RE)) {
      if (m.index > last) {
        out.push(...scan(s.slice(last, m.index)));
      }
      out.push(...this.parts[Number(m[1])]);
      last = m.index + m[0].length;
    }
    if (last < s.length) {
      out.push(...scan(s.slice(last)));
    }
    return out;
  }
}

/**
 * A Markdown link. The link text can claim any address, so the real host follows it unless the text is that same
 * URL and starts with the host: "bank.example (→ evil.example)".
 */
function mdLink(label, url, stash) {
  const plain = label.trim().replace(/\/+$/, "");
  const bare = url.replace(/\/+$/, "");
  const address = bare.replace(/^https?:\/\//i, "");
  const host = parsed(url)?.host;
  const same = (plain === bare || plain === address) && !!host && address.toLowerCase().startsWith(host);
  const link = { t: "a", href: url, c: stash.nodes(label, s => [text(s)]) };
  return same ? [link] : [link, hostNote(url)];
}

/** The Markdown subset of Talk: code blocks, inline code, **bold**, ~~strike~~, [text](https://url), headings. */
function markdown(s, stash, scan) {
  const inner = part => stash.nodes(part, scan);
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => stash.put([el("pre", lines(code.replace(/\n$/, "")))]));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash.put([el("code", [text(code)])]));
  s = s.replace(/\*\*([^*\n]+)\*\*/g, (_, b) => stash.put([el("b", inner(b))]));
  s = s.replace(/~~([^~\n]+)~~/g, (_, d) => stash.put([el("del", inner(d))]));
  s = s.replace(/\[([^[\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => stash.put(mdLink(label, url, stash)));
  s = s.replace(/^#{1,6} +(.+)$/gm, (_, h) => stash.put([el("b", inner(h))]));
  return s;
}

/** Text with a line break for each new line. */
function lines(s) {
  const out = [];
  s.split(/\r?\n/).forEach((line, i) => {
    if (i) {
      out.push({ t: "br" });
    }
    if (line) {
      out.push(text(line));
    }
  });
  return out;
}

// --- Thunderbird's scan of plain text: links, then phrases ---
// Each pattern starts at one place of a word only: other people can send a message with one very long word.

const URL_RE =
  /\b(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"]+|\bmailto:[^\s<>"]+|(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
const TRAIL = new Set(".,;:!?'\"");

/** The end of a link: without closing punctuation, and without a ")" that has no "(" in the link. */
function linkEnd(raw) {
  const count = c => raw.split(c).length - 1;
  let extra = count(")") - count("(");
  let end = raw.length;
  while (TRAIL.has(raw[end - 1]) || (raw[end - 1] === ")" && extra-- > 0)) {
    end--;
  }
  return raw.slice(0, end);
}

function hrefOf(s) {
  if (/^(https?|ftp|mailto):/i.test(s)) {
    return s;
  }
  return s.startsWith("www.") ? `http://${s}` : `mailto:${s}`;
}

/** Links in plain text. Other text: phrases(text). */
function links(s, rest) {
  const out = [];
  let last = 0;
  for (const m of s.matchAll(URL_RE)) {
    const found = linkEnd(m[0]);
    if (!found || (m[0].includes("@") && !/^mailto:/i.test(m[0]) && /^(https?|ftp|www)/i.test(m[0]))) {
      continue;
    }
    if (m.index > last) {
      out.push(...rest(s.slice(last, m.index)));
    }
    out.push({ t: "a", href: hrefOf(found), c: [text(found)] });
    last = m.index + found.length;
  }
  if (last < s.length) {
    out.push(...rest(s.slice(last)));
  }
  return out;
}

// *bold*, /italic/, _underline_: the mark must stand at a word start and end, with no space inside at the ends.
// The search for the end is an indexOf: a pattern over the whole phrase needs too much stack in a very long line.
const PHRASE_START_RE = /(^|[^\p{L}\p{N}_*/])([*/_])(?=\S)/gu;
const PHRASE_TAG = { "*": "b", "/": "i", _: "u" };
const WORD_RE = /^[\p{L}\p{N}]/u;

/** The index of the mark that ends the phrase that starts at `start`, or -1. */
function phraseEnd(s, start) {
  const end = s.indexOf(s[start], start + 1);
  const ok = end > start + 1 && /\S/.test(s[end - 1]) && !WORD_RE.test(s.slice(end + 1, end + 3));
  return ok ? end : -1;
}

function phrases(s) {
  const out = [];
  let last = 0;
  for (const m of s.matchAll(PHRASE_START_RE)) {
    const start = m.index + m[1].length;
    const end = start < last ? -1 : phraseEnd(s, start);
    if (end < 0) {
      continue;
    }
    if (start > last) {
      out.push(text(s.slice(last, start)));
    }
    const mark = s[start];
    out.push(el(PHRASE_TAG[mark], [el("tag", [text(mark)]), text(s.slice(start + 1, end)), el("tag", [text(mark)])]));
    last = end + 1;
  }
  if (last < s.length) {
    out.push(text(s.slice(last)));
  }
  return out;
}

/** Plain text of the message: links, phrases and line breaks. */
function scanText(s) {
  const out = [];
  s.split(/\r?\n/).forEach((line, i) => {
    if (i) {
      out.push({ t: "br" });
    }
    if (line) {
      out.push(...links(line, phrases));
    }
  });
  return out;
}

/** Text nodes next to each other become one. */
function merge(nodes) {
  const out = [];
  for (const n of nodes) {
    const prev = out[out.length - 1];
    if (n.t === "text" && prev?.t === "text") {
      prev.v += n.v;
    } else {
      out.push(n.c ? { ...n, c: merge(n.c) } : n);
    }
  }
  return out;
}

/**
 * The nodes of a Talk message text.
 *
 * @param {string} message - text with {placeholders}
 * @param {object|Array} params - messageParameters (an empty array when none)
 * @param {boolean} md - the message uses Markdown
 * @param {string} home - the address of the Nextcloud server: its own links show no host
 */
export function messageTree(message, params, md = false, home = "") {
  const stash = new Stash();
  // eslint-disable-next-line no-control-regex -- remove the stash marker from the input
  let s = stripBidi(String(message ?? "").replace(/\u0000/g, "")).trimEnd();
  const p = params && !Array.isArray(params) ? params : {};
  const used = new Set();
  s = s.replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) => {
    if (!Object.hasOwn(p, key)) {
      return m;
    }
    used.add(key);
    return stash.put(paramNodes(p[key], home));
  });
  if (md) {
    s = markdown(s, stash, scanText);
  }
  const out = stash.nodes(s, scanText);
  // A file with a caption: Talk sends the caption as the text and the file as a parameter without a placeholder.
  for (const key of Object.keys(p)) {
    if (!used.has(key) && p[key]?.type === "file") {
      if (out.length) {
        out.push({ t: "br" });
      }
      out.push(...paramNodes(p[key], home));
    }
  }
  return merge(out);
}

/** The content of a bubble whose text the add-on cannot format: the text as it is. */
export const rawTree = entry => lines(stripBidi(entry.raw || ""));

/** The plain text of nodes (tests and the length of a preview). */
export function treeText(nodes) {
  return nodes.map(n => (n.t === "text" ? n.v : n.t === "br" ? "\n" : treeText(n.c || []))).join("");
}

/**
 * The content of a message bubble: the thread label, the quote of a reply, the text, "(edited)".
 * entry: a message entry of core/talkConversation.mjs. inThread: the bubble is in a thread conversation.
 */
export function bubbleTree(entry, inThread = false, home = "") {
  const out = [];
  if (entry.threadTitle) {
    out.push(text("🧵 "), el("b", [text(entry.threadTitle)]));
    if (!inThread) {
      const n = entry.threadReplies || 0;
      out.push(text(` · ${n} ${n === 1 ? "reply" : "replies"} (right-click: Open thread)`));
    }
    out.push({ t: "br" });
  }
  if (entry.quote) {
    const q = entry.quote.deleted ? "↳ (deleted message)" : `↳ ${entry.quote.name}: ${entry.quote.snippet}`;
    out.push({ t: "quote", c: [text(q)] }, { t: "br" });
  }
  if (entry.deleted) {
    out.push(el("i", [text("(message deleted)")]));
  } else {
    out.push(...messageTree(entry.text, entry.params, entry.markdown, home));
  }
  if (entry.edited && !entry.deleted) {
    out.push(text(" "), el("i", [text("(edited)")]));
  }
  return merge(out);
}

/** The name of a room in the list and the header, without a leading 📝 (only the note to self has that avatar). */
export const roomName = room => cleanRoomName(room?.displayName || room?.name || room?.token || "");
