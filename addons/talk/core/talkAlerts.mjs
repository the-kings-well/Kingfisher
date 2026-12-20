/*
 * New-message alerts and the unread count, from the room list. No extra request: each answer of the room list has
 * the last message, the unread count and the mention flag of each room.
 *
 * Rules (as Thunderbird's chat notifications):
 * - A message for you is a new message of another person in a one-to-one room, or a group message that mentions
 *   you (or @all).
 * - The unread count (the badge) is the sum of the unread messages of the one-to-one rooms, plus one for each group
 *   room with an unread mention.
 */
import { ROOM_TYPE as T } from "./talkApi.mjs";
import { mentionsMe, plainText } from "./talkFormat.mjs";

const PREVIEW_MAX = 50;
const NO_ALERT_TYPES = new Set(["system", "command", "comment_deleted"]);

const isOneToOne = type => type === T.ONE_TO_ONE || type === T.FORMER_ONE_TO_ONE;
const lastOf = room => (room?.lastMessage && !Array.isArray(room.lastMessage) ? room.lastMessage : null);
const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();

/** What an alert compares: {lastId, unread, mention} of a room. */
export function roomMark(room) {
  return {
    lastId: Number(lastOf(room)?.id) || 0,
    unread: Number(room?.unreadMessages) || 0,
    mention: !!room?.unreadMention,
  };
}

/**
 * The alert for a new message of a room, or null. prev: the roomMark of the last answer (undefined for a room that
 * is new in the list).
 *
 * @returns {{token, room: string, sender: string, text: string, more: number}|null} more: the number of other new
 *   messages in the same answer.
 */
export function newMessageAlert(prev, room, myId) {
  const last = lastOf(room);
  const now = roomMark(room);
  if (!last || now.lastId <= (prev?.lastId || 0)) {
    return null;
  }
  if (last.systemMessage || NO_ALERT_TYPES.has(last.messageType) || same(last.actorId, myId)) {
    return null;
  }
  const mention = mentionsMe(last.messageParameters, myId) || (now.mention && !prev?.mention);
  if (!isOneToOne(room.type) && !mention) {
    return null;
  }
  return {
    token: room.token,
    room: String(room.displayName || ""),
    sender: String(last.actorDisplayName || last.actorId || ""),
    text: plainText(last.message, last.messageParameters).replace(/\s+/g, " ").trim(),
    more: Math.max(0, now.unread - (prev?.unread || 0) - 1),
  };
}

/**
 * Title and text of the notification. info: "all" (name and text), "name" (name only), "none" (nothing).
 *
 * @returns {{title: string, message: string}}
 */
export function alertContent(alert, info = "all") {
  if (info === "none") {
    return { title: "Kingfisher Talk", message: "New message" };
  }
  if (info === "name") {
    return { title: alert.sender, message: "New message" };
  }
  let text = alert.text;
  if (text.length > PREVIEW_MAX) {
    text = text.slice(0, PREVIEW_MAX) + (alert.more ? "" : "…");
  }
  return { title: alert.sender, message: alert.more ? `${text} (and ${alert.more} more)` : text };
}

/** The unread count of the badge. shown(room): false for a room that the list hides. */
export function unreadCount(rooms, shown = () => true) {
  let n = 0;
  for (const room of rooms) {
    if (!shown(room)) {
      continue;
    }
    if (isOneToOne(room.type)) {
      n += Number(room.unreadMessages) || 0;
    } else if (room.unreadMention) {
      n += 1;
    }
  }
  return n;
}
