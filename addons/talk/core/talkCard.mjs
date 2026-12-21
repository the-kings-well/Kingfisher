/*
 * The texts of the chat card (the card of a conversation in the list) and of the meeting card (the next meeting of a
 * group, in the participants pane), for both versions: the Chat tab (modules/talkUiTooltip.sys.mjs,
 * modules/talkUiMeeting.sys.mjs) and the Talk page (app/chatCard.mjs, app/pane.mjs). No requests: the data comes
 * from the room list, the participants and the EventService (core/talkEvents.mjs).
 */
import { ROOM_TYPE as T } from "./talkApi.mjs";
import { plainText, stripBidi } from "./talkFormat.mjs";
import { presenceTitle } from "./talkStatus.mjs";
import { isOneToOne, sameId } from "./talkSync.mjs";

const IN_CALL = 1; // participant flag: in the call
const PREVIEW_MAX = 80; // characters of the last message
const CALL_NAMES = 2; // names before "and N more"
const SOON_S = 60 * 60; // "in n min" for a start within this time

// Nextcloud status -> the status icon of the chat card (Thunderbird's chat statuses)
const STATUS_ICON = { online: "available", away: "away", busy: "unavailable", dnd: "unavailable" };

/** True for your own user. */
const isMe = (p, myId) => p.actorType === "users" && !!myId && sameId(p.actorId, myId);

function sameDay(a, b) {
  return a.toDateString() === b.toDateString();
}

function timeLabel(date) {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
}

/** "14:02", "Yesterday 14:02", "Mon 14:02" (this week), else "12 Dec". */
export function whenLabel(time, nowMs = Date.now()) {
  const date = new Date(time * 1000);
  const now = new Date(nowMs);
  const hm = timeLabel(date);
  if (sameDay(date, now)) {
    return hm;
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(date, yesterday)) {
    return `Yesterday ${hm}`;
  }
  if (nowMs - date.getTime() < 6 * 86400000 && date.getTime() < nowMs) {
    return `${new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(date)} ${hm}`;
  }
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(date);
}

/** "Today", "Tomorrow" or "Mon 22 Dec" (the date in your locale). */
function dayLabel(date, now) {
  if (sameDay(date, now)) {
    return "Today";
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(date, tomorrow)) {
    return "Tomorrow";
  }
  return new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(date);
}

/**
 * The text under the title of the meeting card: "Today · 14:00 · in 25 min", or "Now · started 5 min ago" after the
 * start. start: Unix time (s). Returns {now: started, text}.
 */
export function meetingWhen(start, nowMs = Date.now()) {
  const date = new Date(start * 1000);
  const now = new Date(nowMs);
  const diff = Math.round(start - nowMs / 1000); // s, negative after the start
  if (diff <= 0) {
    const min = Math.floor(-diff / 60);
    const since = min < 1 ? "started just now" : min < 60 ? `started ${min} min ago` : `started at ${timeLabel(date)}`;
    return { now: true, text: `Now · ${since}` };
  }
  let text = `${dayLabel(date, now)} · ${timeLabel(date)}`;
  if (diff < SOON_S) {
    text += ` · in ${Math.max(1, Math.round(diff / 60))} min`;
  }
  return { now: false, text };
}

/** The tooltip of the meeting card: the title and the full date. */
export function meetingTitle(event) {
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" }).format(
    new Date(event.start * 1000),
  );
  return `${event.summary || "Meeting"}\n${full}`;
}

/** True for a room that can have a meeting card: a group or a public room. */
export function hasMeetings(room) {
  return room?.type === T.GROUP || room?.type === T.PUBLIC;
}

/** "until 15:00" today, else "until 2 Jan". */
function untilLabel(time, nowMs) {
  const date = new Date(time * 1000);
  const fmt = sameDay(date, new Date(nowMs))
    ? { hour: "numeric", minute: "2-digit" }
    : { day: "numeric", month: "short" };
  return `until ${new Intl.DateTimeFormat(undefined, fmt).format(date)}`;
}

function cut(text, max) {
  const t = String(text).replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}

/** "You: see you tomorrow · 14:02". Empty without a last message. */
function lastLine(last, myId, nowMs) {
  if (!last || typeof last !== "object" || Array.isArray(last) || !last.timestamp) {
    return "";
  }
  const mine = isMe(last, myId);
  const text = cut(stripBidi(plainText(last.message, last.messageParameters)), PREVIEW_MAX);
  // A system message ("Alex started a call") already names the person.
  const who = last.systemMessage ? "" : mine ? "You" : stripBidi(last.actorDisplayName || last.actorId || "");
  return [who ? `${who}: ${text}` : text, whenLabel(last.timestamp, nowMs)].filter(Boolean).join(" · ");
}

/** "Alex, Bo and 2 more". */
function namesLine(names) {
  if (names.length <= CALL_NAMES) {
    return names.join(" and ");
  }
  return `${names.slice(0, CALL_NAMES).join(", ")} and ${names.length - CALL_NAMES} more`;
}

/** Direct chat: the Nextcloud status of the other person, with its end. */
function directHead(r, now) {
  const presence = STATUS_ICON[r.status] ? r.status : "offline";
  let message = presenceTitle(presence, r.statusIcon, stripBidi(r.statusMessage || ""));
  if (r.statusClearAt && r.statusClearAt * 1000 > now && (r.statusIcon || r.statusMessage)) {
    message += ` · ${untilLabel(r.statusClearAt, now)}`;
  }
  return { status: STATUS_ICON[presence] || "offline", message };
}

/** Group: members, a running call and the next meeting. */
function groupRows(r, { partList, event, myId, now }) {
  const rows = [];
  const people = Array.isArray(partList) ? partList : [];
  if (people.length) {
    const online = people.filter(p => p.status === "online").length;
    rows.push(["Members", online ? `${people.length} · ${online} online` : String(people.length)]);
  }
  if (r.hasCall) {
    const names = people
      .filter(p => (Number(p.inCall) || 0) & IN_CALL)
      .map(p => (isMe(p, myId) ? "You" : stripBidi(p.displayName || p.actorId)));
    rows.push(["Call", names.length ? `Running · ${namesLine(names)}` : "Running"]);
  }
  if (event?.start) {
    rows.push(["Next meeting", `${stripBidi(event.summary || "Meeting")} · ${meetingWhen(event.start, now).text}`]);
  }
  return rows;
}

/** All chats: the last message and the unread messages. */
function activityRows(r, myId, now) {
  const rows = [];
  const last = lastLine(r.lastMessage, myId, now);
  if (last) {
    rows.push(["Last message", last]);
  }
  const unread = Number(r.unreadMessages) || 0;
  if (unread > 0) {
    rows.push(["Unread", r.unreadMention ? `${unread} · mentioned` : String(unread)]);
  }
  return rows;
}

/**
 * The content of the chat card. room: Talk's room data. thread: the thread title, for a thread. partList: the
 * participants that the session knows (or none). event: the next meeting ({start, summary}) or none. account: the
 * account name, only when there are 2 or more Talk accounts. Returns {status, message, rows: [[label, value]]}.
 * status: a chat status of Thunderbird (available, away, unavailable, offline, chat).
 */
export function cardFor(room, opts = {}) {
  const { thread = "", myId = "", account = "", now = Date.now() } = opts;
  const r = room || {};
  let card;
  if (thread) {
    card = { status: "chat", message: `Thread in ${stripBidi(r.displayName || r.name || "a group")}`, rows: [] };
  } else if (isOneToOne(r.type)) {
    card = { ...directHead(r, now), rows: activityRows(r, myId, now) };
  } else if (r.type === T.NOTE_TO_SELF) {
    card = { status: "chat", message: "Your notes", rows: activityRows(r, myId, now) };
  } else {
    card = {
      status: "chat",
      message: cut(stripBidi(r.description || ""), PREVIEW_MAX) || "Group chat",
      rows: [...groupRows(r, { ...opts, myId, now }), ...activityRows(r, myId, now)],
    };
  }
  if (account) {
    card.rows.push(["Account", account]);
  }
  return card;
}
