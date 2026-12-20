/*
 * "New conversation": suggestions while you type a name, as the Join Chat dialog of 1.x. First the rooms whose name
 * contains the text, then the people of Nextcloud's user search. A person with a one-to-one room suggests that room;
 * a person without one gets a room when you pick them (TalkSession.roomOfPick).
 */
import { ROOM_TYPE as T } from "./talkApi.mjs";
import { roomName } from "./talkMessageTree.mjs";
import { sameId } from "./talkSync.mjs";

/** Fewer characters give no suggestions. */
export const MIN_CHARS = 2;
const ROOMS_MAX = 8;
const MAX = 12;

const TYPE_NAMES = {
  [T.ONE_TO_ONE]: "one-to-one",
  [T.GROUP]: "group",
  [T.PUBLIC]: "public",
  [T.CHANGELOG]: "Talk updates",
  [T.FORMER_ONE_TO_ONE]: "former one-to-one",
  [T.NOTE_TO_SELF]: "note to self",
};

export const typeName = type => TYPE_NAMES[type] || "conversation";

/** Your one-to-one room with a person, or undefined. */
export function directRoomOf(rooms, userId) {
  for (const r of rooms) {
    if (r.type === T.ONE_TO_ONE && sameId(r.name, userId)) {
      return r;
    }
  }
  return undefined;
}

/** The rooms whose name contains the text (a one-to-one room: also the user id). Names that start with it first. */
export function matchRooms(rooms, query) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  const name = r => roomName(r).toLowerCase();
  return [...rooms]
    .filter(r => name(r).includes(q) || (r.type === T.ONE_TO_ONE && String(r.name).toLowerCase().includes(q)))
    .sort((a, b) => {
      const sa = name(a).startsWith(q) ? 0 : 1;
      const sb = name(b).startsWith(q) ? 0 : 1;
      return sa - sb || (b.lastActivity || 0) - (a.lastActivity || 0);
    })
    .slice(0, ROOMS_MAX);
}

/**
 * The suggestions: {label, detail, token} for a room, {label, detail, userId} for a person without a one-to-one
 * room. rooms: the rooms that the add-on shows; users: the answer of the user search ([{id, label, source}]).
 */
export function suggestions(rooms, query, users, myId) {
  if (String(query || "").trim().length < MIN_CHARS) {
    return [];
  }
  const all = [...rooms];
  const found = matchRooms(all, query);
  const out = found.map(r => ({ label: roomName(r), detail: typeName(r.type), token: r.token }));
  for (const u of users || []) {
    if (!u || u.source !== "users" || !u.id || sameId(u.id, myId)) {
      continue;
    }
    const direct = directRoomOf(all, u.id);
    if (!direct) {
      out.push({ label: String(u.label || u.id), detail: "person · new conversation", userId: String(u.id) });
    } else if (!found.includes(direct)) {
      out.push({ label: roomName(direct), detail: typeName(direct.type), token: direct.token });
    }
  }
  return out.slice(0, MAX);
}
