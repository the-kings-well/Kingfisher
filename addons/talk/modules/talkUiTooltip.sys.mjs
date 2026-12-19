/*
 * The card of a Talk chat in the conversation list (Thunderbird's chat tooltip, imTooltip): the Nextcloud status,
 * the last message, unread messages and, for groups, members, a running call and the next meeting.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { IMServices } from "resource:///modules/IMServices.sys.mjs";
import { plainText, stripBidi } from "../core/talkFormat.mjs";
import { presenceTitle } from "./talkUiList.sys.mjs";
import { meetingWhen } from "./talkUiMeeting.sys.mjs";
import { PRPL, signalOf, talkConvOf } from "./talkUiCommon.sys.mjs";

const T_DIRECT = new Set([1, 5]); // one-to-one, former one-to-one
const T_NOTE = 6;
const IN_CALL = 1; // participant flag: in the call
const PREVIEW_MAX = 80; // characters of the last message
const CALL_NAMES = 2; // names before "and N more"

// Nextcloud status -> the status icon of Thunderbird's chat tooltip
const STATUS_ICON = { online: "available", away: "away", busy: "unavailable", dnd: "unavailable" };

function sameId(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** True for your own user. */
const isMe = (p, myId) => p.actorType === "users" && !!myId && sameId(p.actorId, myId);

function sameDay(a, b) {
  return a.toDateString() === b.toDateString();
}

/** "14:02", "Yesterday 14:02", "Mon 14:02" (this week), else "12 Dec". */
export function whenLabel(time, nowMs = Date.now()) {
  const date = new Date(time * 1000);
  const now = new Date(nowMs);
  const hm = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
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
 * The content of the card. room: Talk's room data. thread: the thread title, for a thread. partList: the
 * participants that the account knows (or none). event: the next meeting ({start, summary}) or none. account: the
 * account name, only when there are 2 or more Talk accounts. Returns {status, message, rows: [[label, value]]}.
 * status: a status of Thunderbird's chat tooltip.
 */
export function cardFor(room, opts = {}) {
  const { thread = "", myId = "", account = "", now = Date.now() } = opts;
  const r = room || {};
  let card;
  if (thread) {
    card = { status: "chat", message: `Thread in ${stripBidi(r.displayName || r.name || "a group")}`, rows: [] };
  } else if (T_DIRECT.has(r.type)) {
    card = { ...directHead(r, now), rows: activityRows(r, myId, now) };
  } else if (r.type === T_NOTE) {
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

/** The card for one Talk conversation, from the data in memory. No request to the server. */
function cardOfConv(c) {
  const acc = c.talkAccount;
  const room = acc.rooms?.get(c.token) || c.room || {};
  const talkAccounts = IMServices.accounts.getAccounts().filter(a => a.protocol?.id === PRPL);
  return cardFor(room, {
    thread: c.threadId ? c.title || "Thread" : "",
    partList: acc.sync?.participantsOf(c.token) || null,
    event: acc.events?.cached(c.token) || null,
    myId: acc.myId,
    account: talkAccounts.length > 1 ? acc.imAccount?.name || "" : "",
  });
}

/**
 * Talk chats in the conversation list get the Talk card in Thunderbird's chat tooltip. It keeps the look of the
 * tooltip and fills it with the tooltip's own methods. Thunderbird's card for them has no status and no details.
 */
export function setupChatCard(win) {
  const doc = win.document;
  const tip = doc.getElementById("imTooltip");
  if (!tip) {
    return;
  }
  const onShowing = e => {
    if (e.target !== tip) {
      return;
    }
    const node = tip.triggerNode;
    const item = (node?.nodeType === node?.TEXT_NODE ? node.parentElement : node)?.closest?.(
      'richlistitem[is="chat-imconv-richlistitem"]',
    );
    const c = talkConvOf(item?.conv);
    if (!c || item.hasAttribute("is-search-result")) {
      return;
    }
    e.stopPropagation(); // the chat tooltip's own handler must not fill it
    const card = cardOfConv(c);
    tip.removeAttribute("label");
    tip.querySelector(".htmlTooltip").hidden = true;
    tip.querySelector(".largeTooltip").hidden = false;
    tip.hasBestAvatar = false;
    tip.reset();
    tip.setAttribute("displayname", item.conv.title || c.title || "");
    tip.setProtocolIcon(c.talkAccount.imAccount?.protocol || item.conv.account?.protocol);
    tip.setUserIcon(c.convIconFilename || "", !c.isChat);
    tip.setStatusIcon(card.status);
    tip.setMessage(card.message);
    for (const [label, value] of card.rows) {
      tip.addRow(label, value);
    }
  };
  doc.addEventListener("popupshowing", onShowing, { capture: true, signal: signalOf(win) });
}
