/*
 * Mentions (@name), as in Teams: type @ in the input box and pick a person (or everyone) from the list
 * (talkUiMention). The input box shows "@Name". The message goes out with Talk's form @"id": the server makes a
 * mention of it ({mention-user1}: the person gets a notification, all Talk apps show the name).
 * MentionService: the suggestions, one for each connection of an account (TalkAccount.mentions).
 */
import { TalkError } from "./talkApi.mjs";

export const MENTION_MAX = 8; // suggestions in the list
const QUERY_MAX = 32;

// Talk's mention ids by source, for a server that does not send mentionId (Talk before 20).
const PREFIX = {
  guests: "guest/",
  groups: "group/",
  circles: "team/",
  teams: "team/",
  federated_users: "federated_user/",
};

/** The @word that you type at the cursor: {start, query} (start: the place of "@"), or null. */
export function mentionAt(text, cursor) {
  const before = String(text).slice(0, cursor);
  const m = /(^|\s)@([^\s@"]{0,32})$/u.exec(before); // Nextcloud: a mention starts the text or follows a space
  return m ? { start: before.length - m[2].length - 1, query: m[2] } : null;
}

/** One suggestion of Talk's mentions endpoint: {mentionId, label, source, id}, or null. */
export function mentionItem(x) {
  if (!x || typeof x !== "object" || !x.id) {
    return null;
  }
  const id = String(x.id);
  const source = String(x.source || "users");
  let mentionId = x.mentionId ? String(x.mentionId) : "";
  if (!mentionId) {
    const prefix = PREFIX[source] || "";
    mentionId = source === "calls" ? "all" : id.startsWith(prefix) ? id : prefix + id;
  }
  return { mentionId, label: String(x.label || id), source, id };
}

/**
 * The text for the server: each "@Label" of a person you picked becomes @"id" (Talk's mention form), @all for
 * everyone. Only whole words: "@Anna" in "@Annabel" stays. Longer names first ("@Anna Maria" before "@Anna").
 *
 * @param {string} text
 * @param {Array<{label: string, mentionId: string}>} picked
 */
export function mentionText(text, picked) {
  let out = String(text);
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const p of [...(picked || [])].sort((a, b) => b.label.length - a.label.length)) {
    if (!p?.label || !p.mentionId || p.mentionId.includes('"')) {
      continue;
    }
    const form = p.mentionId === "all" ? "@all" : `@"${p.mentionId}"`;
    const re = new RegExp(`(^|\\s)@${esc(p.label)}(?=$|[\\s.,!?;:)])`, "gu");
    out = out.replace(re, (all, lead) => lead + form);
  }
  return out;
}

/** Talk's mention id of a mention parameter of a message, or "" when it is not a mention. */
function mentionIdOf(p) {
  const id = String(p?.id ?? "");
  if (p?.type === "call") {
    return "all";
  }
  if (!id || id.includes('"')) {
    return "";
  }
  switch (p.type) {
    case "user":
      return p.server ? `federated_user/${id}@${p.server}` : id;
    case "guest":
      return id.startsWith("guest/") ? id : "guest/" + id;
    case "user-group":
      return "group/" + id;
    case "circle":
      return "team/" + id;
    default:
      return "";
  }
}

/**
 * The text of your message for an edit in the input box: each mention placeholder ({mention-user1}) becomes
 * "@Name", and mentions lists them (as the @ list does), so that mentionText makes Talk's form again.
 * Returns null when the text has a placeholder that is not a mention (a file, a poll): the box cannot show it.
 *
 * @returns {{text: string, mentions: Array<{label: string, mentionId: string}>} | null}
 */
export function editDraft(raw, params) {
  const p = params && !Array.isArray(params) ? params : {};
  const mentions = [];
  let editable = true;
  const text = String(raw ?? "").replace(/\{([a-zA-Z0-9_-]+)\}/g, (m, key) => {
    if (!(key in p)) {
      return m; // the text itself has the braces
    }
    const mentionId = mentionIdOf(p[key]);
    const label = String(p[key]?.name || "").trim();
    const same = mentions.find(x => x.label === label);
    // Two people with the same name: "@Name" cannot tell them apart.
    if (!mentionId || !label || (same && same.mentionId !== mentionId)) {
      editable = false;
      return m;
    }
    if (!same) {
      mentions.push({ label, mentionId });
    }
    return "@" + label;
  });
  return editable && text.trim() ? { text, mentions } : null;
}

/**
 * Talk offers "everyone" (@all) when the query is the start of "all": "@al" then lists everyone before Alex, and
 * Enter would mention everyone. Everyone goes last unless its name (the conversation's) has the query.
 */
export function everyoneLast(list, query) {
  const q = String(query || "").toLowerCase();
  const late = x => x.source === "calls" && q && !x.label.toLowerCase().includes(q);
  return [...list.filter(x => !late(x)), ...list.filter(late)];
}

/** Talk's list of the people that you can mention in a conversation. */
export class MentionService {
  #client;
  #signal;
  #myId;

  constructor({ client, signal, myId }) {
    this.#client = client;
    this.#signal = signal;
    this.#myId = String(myId);
  }

  /**
   * Who you can mention in a conversation (its members, and everyone in a group). conv: {token, threadId}.
   *
   * @returns {Promise<Array<{mentionId, label, source, id}>>}
   */
  async suggest(conv, query) {
    if (!conv?.token) {
      return [];
    }
    const q = String(query || "").slice(0, QUERY_MAX);
    try {
      const found = await this.#client.mentions(conv.token, {
        search: q,
        limit: MENTION_MAX + 1,
        threadId: conv.threadId,
        signal: this.#signal,
      });
      const me = this.#myId.toLowerCase();
      const list = found.map(mentionItem).filter(x => x && !(x.source === "users" && x.id.toLowerCase() === me));
      return everyoneLast(list, q).slice(0, MENTION_MAX);
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        return [];
      }
      throw e;
    }
  }
}
