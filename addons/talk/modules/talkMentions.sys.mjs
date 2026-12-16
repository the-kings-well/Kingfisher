/*
 * Mentions (@name), as in Teams: type @ in the input box and pick a person (or everyone) from the list
 * (talkUiMention). The input box shows "@Name". The message goes out with Talk's form @"id": the server makes a
 * mention of it ({mention-user1}: the person gets a notification, all Talk apps show the name).
 * Methods of TalkAccount (talkAccount.sys.mjs), mixed in with Object.assign.
 */
import { TalkError } from "./talkApi.sys.mjs";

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

/**
 * Talk offers "everyone" (@all) when the query is the start of "all": "@al" then lists everyone before Alex, and
 * Enter would mention everyone. Everyone goes last unless its name (the conversation's) has the query.
 */
export function everyoneLast(list, query) {
  const q = String(query || "").toLowerCase();
  const late = x => x.source === "calls" && q && !x.label.toLowerCase().includes(q);
  return [...list.filter(x => !late(x)), ...list.filter(late)];
}

export const MentionMethods = {
  /**
   * Who you can mention in this conversation (Talk's own list: its members, and everyone in a group).
   *
   * @returns {Promise<Array<{mentionId, label, source, id}>>}
   */
  async mentionSuggestions(conv, query) {
    if (!this._api || !conv?._token) {
      return [];
    }
    const q = String(query || "").slice(0, QUERY_MAX);
    const query_ = { search: q, limit: MENTION_MAX + 1, includeStatus: 0 };
    if (conv._threadId) {
      query_.threadId = conv._threadId;
    }
    try {
      const res = await this._api.ocs("GET", `/ocs/v2.php/apps/spreed/api/v1/chat/${conv._token}/mentions`, {
        query: query_,
        signal: this._abort?.signal,
      });
      const list = (Array.isArray(res.data) ? res.data : [])
        .map(mentionItem)
        .filter(x => x && !(x.source === "users" && x.id.toLowerCase() === String(this._myId).toLowerCase()));
      return everyoneLast(list, q).slice(0, MENTION_MAX);
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        return [];
      }
      throw e;
    }
  },
};
