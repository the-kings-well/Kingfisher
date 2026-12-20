/*
 * Pure formatting helpers (no Thunderbird APIs), so selfTest() can run anywhere.
 * Talk message text is plain text with {placeholders} and optional markdown.
 * Thunderbird treats message text as HTML: always escape first, then add markup.
 */

/**
 * Without the Unicode direction controls (embeddings, overrides, isolates). Arabic and Hebrew text needs none of
 * them, but they can reverse what a name or a link shows: "invoice\u202efdp.exe" looks like "invoiceexe.pdf".
 */
export function stripBidi(s) {
  return String(s ?? "").replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHTML(s) {
  return stripBidi(s).replace(/[&<>"']/g, c => ESC[c]);
}

const isHttp = u => /^https?:\/\//i.test(u || "");

// System messages that only signal a change of another message. Not shown as lines.
export const HIDDEN_SYSTEM = new Set([
  "message_edited",
  "message_deleted",
  "reaction",
  "reaction_deleted",
  "reaction_revoked",
  "poll_voted",
  "call_joined",
  "call_left",
  "thread_created",
]);

export const MENTION_TYPES = new Set([
  "user",
  "guest",
  "call",
  "user-group",
  "group",
  "federated_user",
  "circle",
  "team",
  "email",
]);

/**
 * Render one rich-object parameter.
 *
 * @param {object} p - {type, id, name, link, ...}
 * @returns {string} HTML
 */
export function renderParam(p) {
  if (!p || typeof p !== "object") {
    return "";
  }
  const name = escapeHTML(p.name ?? p.id ?? "");
  if (MENTION_TYPES.has(p.type)) {
    return `<b>@${name}</b>`;
  }
  if (p.type === "file") {
    return "📎 " + (isHttp(p.link) ? `<a href="${escapeHTML(p.link)}">${name}</a>` : name);
  }
  if (isHttp(p.link)) {
    return `<a href="${escapeHTML(p.link)}">${name}</a>`;
  }
  return name;
}

/** True if the parameters mention this user or everybody (@all). */
export function mentionsMe(params, myId) {
  for (const p of Object.values(params || {})) {
    if (!p || typeof p !== "object") {
      continue;
    }
    if (p.type === "call") {
      return true;
    }
    if (p.type === "user" && myId && String(p.id).toLowerCase() === String(myId).toLowerCase()) {
      return true;
    }
  }
  return false;
}

// Stash for already-rendered fragments, so later steps do not touch them.
function makeStash() {
  const parts = [];
  return {
    put(html) {
      parts.push(html);
      return `\u0000${parts.length - 1}\u0000`;
    },
    restore(s) {
      // Fragments can contain other fragments: loop until stable.
      let prev;
      do {
        prev = s;
        // eslint-disable-next-line no-control-regex -- \u0000 is the stash marker
        s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => parts[Number(i)]);
      } while (s !== prev);
      return s;
    },
  };
}

const UNESC = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescapeHTML = s => String(s).replace(/&(amp|lt|gt|quot|#39);/g, m => UNESC[m]);
const hostOf = url => (/^https?:\/\/([^/?#]+)/i.exec(url)?.[1] || "").replace(/^[^@]*@/, "").toLowerCase();

/**
 * Markdown link (text and url already escaped). The link text can claim any address, so the real host is
 * shown after it unless the text is that same URL: "bank.example (→ evil.example)".
 */
function mdLink(text, url) {
  const realHost = hostOf(unescapeHTML(url));
  const plain = unescapeHTML(text).trim().replace(/\/+$/, "");
  const sameUrl =
    plain === unescapeHTML(url).replace(/\/+$/, "") ||
    plain ===
      unescapeHTML(url)
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
  const suffix = sameUrl ? "" : ` (→ ${escapeHTML(realHost)})`;
  return `<a href="${url}">${text}</a>${suffix}`;
}

/**
 * Small markdown subset on already escaped text: code blocks, inline code, **bold**, ~~strike~~,
 * [text](https://url), headings. Single *x* and _x_ stay: Thunderbird's own text scan renders them.
 */
export function renderMarkdown(escaped, stash) {
  let s = escaped;
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => stash.put(`<pre>${code.replace(/\n$/, "")}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => stash.put(`<code>${code}</code>`));
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, text, url) => stash.put(mdLink(text, url)));
  s = s.replace(/^#{1,6} +(.+)$/gm, "<b>$1</b>");
  return s;
}

/**
 * Render a Talk message text with its parameters to HTML.
 *
 * @param {string} text - message with {placeholders}
 * @param {object|Array} params - messageParameters (an empty array when none)
 * @param {boolean} markdown
 */
export function renderText(text, params, markdown = false) {
  const stash = makeStash();
  // \u0000 marks stashed parts: remove it from the input, so a message cannot address them.
  // eslint-disable-next-line no-control-regex -- remove the stash marker from the input
  let s = escapeHTML(String(text ?? "").replace(/\u0000/g, ""));
  const p = params && !Array.isArray(params) ? params : {};
  const used = new Set();
  // Placeholders survive escaping ({, }, -, _ are not escaped).
  s = s.replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) => {
    if (!(key in p)) {
      return m;
    }
    used.add(key);
    return stash.put(renderParam(p[key]));
  });
  if (markdown) {
    s = renderMarkdown(s, stash);
  }
  // A file with a caption: Talk sends the caption as the text and the file as a parameter without a placeholder.
  const files = Object.keys(p)
    .filter(key => !used.has(key) && p[key]?.type === "file")
    .map(key => renderParam(p[key]));
  return [stash.restore(s), ...files].filter(Boolean).join("<br>");
}

/** "👍 3 · ❤️ 1", own reactions bold. */
export function reactionsLine(reactions, self) {
  const mine = new Set(self || []);
  const parts = Object.entries(reactions || {})
    .filter(([, n]) => n > 0)
    .map(([emoji, n]) => {
      const t = `${escapeHTML(emoji)} ${n}`;
      return mine.has(emoji) ? `<b>${t}</b>` : t;
    });
  return parts.join(" · ");
}

/**
 * The people who reacted with one emoji, for the card on a reaction pill: you first ("You"), then the others in
 * the order of the server. At most max people; more: the number of the others. Plain text, not HTML.
 */
export function reactorNames(actors, myId, max = 12) {
  const me = String(myId || "").toLowerCase();
  const people = (Array.isArray(actors) ? actors : []).filter(a => a && a.actorId);
  const isMe = a => a.actorType === "users" && !!me && String(a.actorId).toLowerCase() === me;
  const list = [
    ...people.filter(isMe).map(a => ({ me: true, name: "You", actorType: a.actorType, actorId: String(a.actorId) })),
    ...people
      .filter(a => !isMe(a))
      .map(a => ({
        me: false,
        name: stripBidi(a.actorDisplayName || a.actorId).trim() || String(a.actorId),
        actorType: String(a.actorType || ""),
        actorId: String(a.actorId),
      })),
  ];
  return { people: list.slice(0, max), more: Math.max(0, list.length - max) };
}

/** Short one-line preview of a parent message for replies. */
export function replySnippet(parent, max = 60) {
  const plain = String(parent?.message ?? "").replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) => {
    const p = parent?.messageParameters?.[key];
    return p?.name ?? m;
  });
  const one = plain.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

// --- Emoji shortcodes ---

/**
 * Replace :alias: with the emoji (aliases from github/gemoji). Unknown :words: stay as typed.
 * Code blocks (```...```) and inline code (`...`) are not changed.
 *
 * @param {string} text
 * @param {Map<string,string>} map - alias -> emoji
 */
export function expandShortcodes(text, map) {
  if (!map?.size || !String(text).includes(":")) {
    return text;
  }
  return String(text)
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/:([a-z0-9_+-]{1,40}):/gi, (m, a) => map.get(a.toLowerCase()) ?? m)))
    .join("");
}

// --- Send guard helpers ---

/** Plain text of a Talk message (placeholders replaced by names), for comparisons only. */
export function plainText(message, params) {
  const p = params && !Array.isArray(params) ? params : {};
  return String(message ?? "").replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) => p[key]?.name ?? m);
}

/**
 * Normalized form for "is this text copied from another conversation?":
 * lower case, markdown signs removed, whitespace collapsed. Returns "" when too short to be meaningful.
 */
export const MATCH_MIN = 20;
export function matchKey(text) {
  const k = String(text ?? "")
    .toLowerCase()
    .replace(/[*_~`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return k.length >= MATCH_MIN ? k : "";
}

/** Room names must not imitate the note-to-self marker that Thunderbird adds. */
export function cleanRoomName(name) {
  return stripBidi(name).replace(/^(?:\s|\u{1F4DD}|\uFE0F)+/u, "") || "(no name)";
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(password|passwd|passwort|pwd|token|secret|api[ _-]?key|apikey)\b\s*[:=]/i,
  /otpauth:\/\//i,
  /\b[A-Za-z0-9+/]{32,}={0,2}(?![A-Za-z0-9+/=])/, // long base64
  /\b[0-9a-fA-F]{32,}\b/, // long hex
];

export function looksSecret(text) {
  // URLs often contain long ids: test the text without them.
  const t = String(text || "").replace(/https?:\/\/\S+/g, " ");
  return SECRET_PATTERNS.some(re => re.test(t));
}

export function isLong(text) {
  const t = String(text || "");
  return t.split("\n").length > 5 || t.length > 1000;
}

// --- Self test (Browser Console) ---

export function selfTest() {
  const results = [];
  const eq = (name, got, want) => results.push({ name, ok: got === want, got, want });
  eq("escape", escapeHTML(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  eq(
    "mention",
    renderText("hi {mention-user1}", { "mention-user1": { type: "user", id: "bob", name: "Bob <B>" } }),
    "hi <b>@Bob &lt;B&gt;</b>",
  );
  eq("unknown placeholder stays", renderText("{x} y", []), "{x} y");
  eq(
    "file",
    renderText("{file}", { file: { type: "file", name: "a.gif", link: "https://h/f/1" } }),
    '📎 <a href="https://h/f/1">a.gif</a>',
  );
  eq("file js link refused", renderText("{file}", { file: { type: "file", name: "a", link: "javascript:x" } }), "📎 a");
  eq(
    "file with caption",
    renderText("see **this**", { file: { type: "file", name: "a.xpi", link: "https://h/f/1" } }, true),
    'see <b>this</b><br>📎 <a href="https://h/f/1">a.xpi</a>',
  );
  eq(
    "file without placeholder, empty text",
    renderText("", { file: { type: "file", name: "a.xpi", link: "https://h/f/1" } }),
    '📎 <a href="https://h/f/1">a.xpi</a>',
  );
  eq("only files are added", renderText("hi", { "mention-user1": { type: "user", id: "bob", name: "Bob" } }), "hi");
  eq("md code", renderText("a `**b**` **c**", [], true), "a <code>**b**</code> <b>c</b>");
  eq("md block", renderText("```\n<x>\n```", [], true), "<pre>&lt;x&gt;</pre>");
  eq("md link", renderText("[t](https://e.x/a)", [], true), '<a href="https://e.x/a">t</a> (→ e.x)');
  eq(
    "md link same url",
    renderText("[https://e.x/a](https://e.x/a)", [], true),
    '<a href="https://e.x/a">https://e.x/a</a>',
  );
  eq(
    "md link spoof",
    renderText("[https://bank.example](https://evil.example/x)", [], true),
    '<a href="https://evil.example/x">https://bank.example</a> (→ evil.example)',
  );
  eq("stash marker removed", renderText("a\u00000\u0000b `c`", [], true), "a0b <code>c</code>");
  eq("matchKey", matchKey("  The **Plan**\n is   ready for review "), "the plan is ready for review");
  eq("matchKey short", matchKey("ok thanks"), "");
  eq("cleanRoomName", cleanRoomName("📝 Notiz an mich"), "Notiz an mich");
  eq("cleanRoomName: no direction override", cleanRoomName("Team \u202egnp.exe"), "Team gnp.exe");
  eq("escapeHTML: no direction controls", escapeHTML("a\u202eb\u2067c\u2069"), "abc");
  eq("plainText", plainText("hi {u}", { u: { name: "Ann" } }), "hi Ann");
  const sc = new Map([
    ["tada", "🎉"],
    ["+1", "👍"],
  ]);
  eq("shortcode", expandShortcodes("done :tada: :+1: :nope:", sc), "done 🎉 👍 :nope:");
  eq(
    "shortcode not in code",
    expandShortcodes("`:tada:` and ```\n:tada:\n``` :tada:", sc),
    "`:tada:` and ```\n:tada:\n``` 🎉",
  );
  eq("shortcode time", expandShortcodes("at 12:30:45", sc), "at 12:30:45");
  eq("md link js refused", renderText("[t](javascript:alert(1))", [], true), "[t](javascript:alert(1))");
  eq("mentionsMe", mentionsMe({ a: { type: "user", id: "Me" } }, "me"), true);
  eq("mentionsMe all", mentionsMe({ a: { type: "call", id: "tok" } }, "me"), true);
  eq("mentionsMe no", mentionsMe({ a: { type: "user", id: "x" } }, "me"), false);
  eq("reactions", reactionsLine({ "👍": 3, "❤️": 1 }, ["❤️"]), "👍 3 · <b>❤️ 1</b>");
  eq("secret pw", looksSecret("password: hunter2"), true);
  eq("secret key", looksSecret("-----BEGIN OPENSSH PRIVATE KEY-----"), true);
  eq("secret hex", looksSecret("abc 0123456789abcdef0123456789abcdef"), true);
  eq("no secret url", looksSecret("see https://h/x/0123456789abcdef0123456789abcdef0"), false);
  eq("no secret", looksSecret("lunch at 12?"), false);
  eq("long lines", isLong("1\n2\n3\n4\n5\n6"), true);
  eq("short", isLong("hello"), false);
  eq(
    "snippet",
    replySnippet({ message: "hello {u}  world", messageParameters: { u: { name: "Ann" } } }),
    "hello Ann world",
  );
  const failed = results.filter(r => !r.ok);
  return { passed: results.length - failed.length, failed };
}
