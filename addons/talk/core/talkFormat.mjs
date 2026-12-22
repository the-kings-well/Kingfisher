/*
 * Text helpers for Talk messages: plain text with {placeholders} and optional Markdown. No markup is made here:
 * core/talkMessageTree.mjs gives the tree of a message.
 */

/**
 * Without the Unicode direction controls (embeddings, overrides, isolates). Arabic and Hebrew text needs none of
 * them, but they can reverse what a name or a link shows: "invoice\u202efdp.exe" looks like "invoiceexe.pdf".
 */
export function stripBidi(s) {
  return String(s ?? "").replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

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
  return String(message ?? "").replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) =>
    Object.hasOwn(p, key) ? (p[key]?.name ?? m) : m,
  );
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
