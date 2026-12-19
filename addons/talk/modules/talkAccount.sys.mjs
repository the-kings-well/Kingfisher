/*
 * Nextcloud Talk account, conversation and message for Thunderbird's chat core.
 *
 * Sync: the room list is polled every pollSeconds (modifiedSince, full refresh every 5 min, the partners' status
 * every 30 s).
 * Every open room is also checked with a zero-wait request (edits, deletes and reactions do not change
 * the room list). The conversation in use gets a long poll. All messages of a room arrive in one feed:
 * _route() sends thread replies to a thread conversation ("Room › 🧵 Title") and the rest to the room. No room session is joined, so phone
 * push notifications and presence are not affected. Closing a conversation never leaves the room.
 *
 * Send safety: every outgoing action goes through _guard(). sendMode "note-to-self" (safe mode, off by default) allows only the Note to self room.
 * No queue, no automatic retry. Long or secret-looking text needs a confirmation, and so does text that
 * contains a message from another conversation (copy and paste between chats).
 * Logs contain ids and HTTP status only, never message text.
 *
 * Fixed rule: a TalkConversation never sets `buddy`. Thunderbird joins one-to-one conversations that share a
 * contact into one view and sends through whichever account wrote last (imConversations). Without `buddy`,
 * a Talk chat can never be merged with a chat of another account. Contacts exist for the list and status only.
 */
import {
  GenericAccountBuddyPrototype,
  GenericAccountPrototype,
  GenericConvChatBuddyPrototype,
  GenericConvChatPrototype,
  GenericConvIMPrototype,
  GenericConversationPrototype,
  GenericMessagePrototype,
} from "resource:///modules/jsProtoHelper.sys.mjs";
import { IMServices } from "resource:///modules/IMServices.sys.mjs";
import { nsSimpleEnumerator } from "resource:///modules/imXPCOMUtils.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { ROOM_TYPE, TOKEN_RE, TalkApi, TalkError, normalizeServer, randomReferenceId } from "./talkApi.sys.mjs";
import { IMAGE_TYPES } from "./talkMedia.sys.mjs";
import { settingValue } from "./talkConfig.sys.mjs";
import { StatusMethods } from "./talkStatus.sys.mjs";
import { FileMethods } from "./talkFiles.sys.mjs";
import { EmojiMethods } from "./talkCustomEmoji.sys.mjs";
import { StickerMethods } from "./talkStickers.sys.mjs";
import { GifMethods } from "./talkGifs.sys.mjs";
import { AvatarMethods } from "./talkAvatars.sys.mjs";
import { MentionMethods, editDraft, mentionText } from "./talkMentions.sys.mjs";
import { PushMethods } from "./talkPush.sys.mjs";
import { CallMethods } from "./talkCall.sys.mjs";
import { EventMethods } from "./talkEvents.sys.mjs";
export { folderPrivacy, safeFileName } from "./talkFiles.sys.mjs";
import * as fmt from "./talkFormat.sys.mjs";
import { loadEmoji } from "./talkEmoji.sys.mjs";
import { diag } from "./talkDiag.sys.mjs";

const SPREED1 = "/ocs/v2.php/apps/spreed/api/v1";
const SPREED4 = "/ocs/v2.php/apps/spreed/api/v4";
const T = ROOM_TYPE;
const FULL_REFRESH_MS = 5 * 60 * 1000;
// The partners' status in the room list (includeStatus) at most this often, as the Talk web client. With it, Talk
// returns every one-to-one room, also the unchanged ones.
const STATUS_REFRESH_MS = 30 * 1000;
const STATUS_FIELDS = ["status", "statusIcon", "statusMessage", "statusClearAt"];
const STATE_PREF = "nctalkState";
const CACHE_MAX = 500;
// true while the add-on's message style shows reactions as pills on the bubble (talkUi). Then the message text
// does not repeat them. Without it (for example the default style) they stay a line in the text.
let inlineReactions = false;
export function setInlineReactions(on) {
  inlineReactions = !!on;
}
const SEEN_MAX = 3000;
const REACTORS_MAX = 300; // cached lists of the people who reacted (one for each message and emoji)
const PAGE = 100;
const HISTORY_PAGE = 200; // Talk maximum per request
const HISTORY_STEP = 100;
const HISTORY_MAX = 1000;
const MAX_PAGES = 5;
const SYSTEM_WHO = "Talk";
const ACTIVE_MS = 10 * 60 * 1000; // a conversation stays "active" (long-polled) this long after use
const EDIT_MAX_AGE_S = 24 * 3600; // Talk refuses edits of older messages

/** The reason why Talk refused an edit, from its answer ({error: "age"} and others). */
export function editRefusal(e) {
  const reasons = {
    age: "Talk allows edits only for 24 hours.",
    message: "Talk cannot edit this message.",
  };
  if (e?.status === 403) {
    return "you can edit only your own messages.";
  }
  if (e?.status === 413) {
    return "the text is too long.";
  }
  return reasons[e?.data?.error] || e?.message || "unknown error.";
}
const CATCHUP_PARALLEL = 3; // + 1 long poll: 4 of Gecko's 6 connections per host (CalDAV shares them)
const PARTICIPANTS_TTL = 5 * 60 * 1000;
// New messages come with the room list. The catch-up only finds edits, reactions and deletions: it checks the
// rooms that the room list reports as changed at each tick, and every open room once in this interval.
const SWEEP_MS = 60 * 1000;
// A tick with a network error (no connection, timeout, HTTP 429 or 5xx) does not disconnect the account: at each
// disconnect, Thunderbird writes "Your account is disconnected." into every open one-to-one conversation. The tick
// tries again after RETRY_MS. The account disconnects only after OUTAGE_MS of network errors in sequence.
const RETRY_MS = [10000, 30000, 60000];
const OUTAGE_MS = 3 * 60 * 1000;
// System messages after which the participant list is loaded again.
const PARTICIPANT_EVENTS = new Set([
  "user_added",
  "user_removed",
  "moderator_promoted",
  "moderator_demoted",
  "guest_moderator_promoted",
  "guest_moderator_demoted",
  "guest_added",
  "federated_user_added",
  "federated_user_removed",
  "group_added",
  "group_removed",
  "circle_added",
  "circle_removed",
]);
const isHidden = m => !!m.systemMessage && fmt.HIDDEN_SYSTEM.has(m.systemMessage);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Run fn for each item, at most n at a time. The first error that is not handled by fn stops the queue. */
export async function runPool(items, n, fn, stopped = () => false) {
  const queue = [...items];
  let firstError = null;
  const worker = async () => {
    while (queue.length && !stopped() && !firstError) {
      const item = queue.shift();
      try {
        await fn(item);
      } catch (e) {
        firstError ||= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, worker));
  if (firstError) {
    throw firstError;
  }
}

const sameId = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
const isOneToOne = type => type === T.ONE_TO_ONE || type === T.FORMER_ONE_TO_ONE;
const typeName = type =>
  ({ 1: "one-to-one", 2: "group", 3: "public", 4: "Talk updates", 5: "former one-to-one", 6: "note to self" })[type] ||
  "conversation";
const lastIdOf = room => (room?.lastMessage && room.lastMessage.id) || 0;
const threadOf = m => (m?.isThread && m.threadId ? m.threadId : 0);
const isThreadReply = m => !!threadOf(m) && m.threadId !== m.id;
const convKey = (token, threadId) => (threadId ? `${token}/${threadId}` : token);
let localIdCounter = 0;

// ---------------------------------------------------------------------------
// Message

function TalkMessage(who, text, props, conv) {
  this._init(who, text, props, conv);
}
TalkMessage.prototype = {
  __proto__: GenericMessagePrototype,
  _talkId: 0,
  _retry: null,
  getActions() {
    try {
      return this.conversation?._actionsFor?.(this) ?? [];
    } catch (e) {
      console.error("nctalk: getActions", e);
      return [];
    }
  },
  whenDisplayed() {
    this.conversation?._onDisplayed?.(this._talkId);
  },
};

// ---------------------------------------------------------------------------
// Participant (right side panel of a group conversation)

// Talk participantType: 1 owner, 2 moderator, 3 user, 4 guest, 5 user via public link, 6 guest moderator.
const participantName = p => (p.actorType === "users" ? p.actorId : `${p.actorType}/${p.actorId}`);
function participantAlias(p) {
  let a = fmt.stripBidi(p.displayName || p.actorId || "?");
  if (p.actorType === "guests" || p.actorType === "emails") {
    a += " (guest)";
  } else if (p.actorType === "federated_users") {
    a += " (federated)";
  }
  return a;
}

function TalkParticipant(p) {
  this._name = participantName(p);
  this._apply(p);
}
TalkParticipant.prototype = {
  __proto__: GenericConvChatBuddyPrototype,
  get wrappedJSObject() {
    return this;
  },
  _apply(p) {
    const key = () =>
      `${this.alias}|${this.moderator}|${this.founder}|${this._status}|${this._statusIcon}|${this._statusMessage}`;
    const before = key();
    this.alias = participantAlias(p);
    this.founder = p.participantType === 1;
    this.moderator = p.participantType === 1 || p.participantType === 2 || p.participantType === 6;
    // Nextcloud user status (includeStatus): only for users, and only below the server's limit of participants.
    this._status = p.actorType === "users" && typeof p.status === "string" ? p.status : "";
    this._statusIcon = this._status ? p.statusIcon || "" : "";
    this._statusMessage = this._status ? p.statusMessage || "" : "";
    return before !== key();
  },
};

// ---------------------------------------------------------------------------
// Contact (one-to-one partner). Never linked to a conversation (see the rule at the top).

function TalkBuddy(account, buddy, tag, userName) {
  this._init(account, buddy, tag, userName);
}
TalkBuddy.prototype = {
  __proto__: GenericAccountBuddyPrototype,
  get wrappedJSObject() {
    return this;
  },
  get canSendMessage() {
    return true;
  },
  createConversation() {
    return this._account.createConversation(this.userName);
  },
  remove() {
    // Removes the contact in Thunderbird only. The Talk room stays.
    this._account._buddies?.delete(this.normalizedName);
    GenericAccountBuddyPrototype.remove.call(this);
  },
};

/** Image files in a message (rich-object parameters of type "file"), for inline display. */
function imagesOf(m) {
  const params = m?.messageParameters && !Array.isArray(m.messageParameters) ? m.messageParameters : {};
  return Object.values(params)
    .filter(p => p && p.type === "file" && IMAGE_TYPES.has(p.mimetype)) // big ones: the preview only (talkAvatars)
    .map(p => ({
      id: String(p.id),
      name: String(p.name || ""),
      path: String(p.path || ""),
      link: String(p.link || ""),
      etag: String(p.etag || ""),
      mimetype: p.mimetype,
      size: Number(p.size || 0),
      width: Number(p.width || 0),
      height: Number(p.height || 0),
    }));
}

function copyText(text) {
  Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(String(text));
}

const STATUS_MAP = {
  online: "STATUS_AVAILABLE",
  away: "STATUS_AWAY",
  dnd: "STATUS_UNAVAILABLE",
  busy: "STATUS_UNAVAILABLE",
  offline: "STATUS_OFFLINE",
  invisible: "STATUS_OFFLINE",
};

// ---------------------------------------------------------------------------
// Conversation (one Talk room). One class for groups and one-to-one rooms, like Matrix.

function TalkConversation(account, room, threadId = 0, threadTitle = "") {
  this._token = room.token;
  this._threadId = threadId;
  this._threadTitle = threadTitle || "Thread";
  this._key = convKey(room.token, threadId);
  this._room = room;
  this._isChat = !isOneToOne(room.type);
  this._cache = new Map(); // talk id -> entry (for edits, deletes, reactions)
  this._seen = new Set(); // talk ids written to this conversation
  this._written = []; // remoteIds in display order (for "Load older messages")
  this._historyShown = 0;
  this._displayedMax = 0;
  this._readTimer = null;
  this._quietDisplay = false;
  this._fingerprints = new Map(); // matchKey(plain text) -> true, for the cross-conversation paste check
  this._media = new Map(); // remoteId -> image files of that message (inline display, see talkUi)
  this._reactionData = new Map(); // remoteId -> {reactions, self} (pills on the bubble, see talkUi)
  this._audience = null; // {count, guests, federated} from the participant list
  this._threadGone = false;
  this._gone = false; // the room is no longer in the room list
  this._pending = new Map(); // "p" + referenceId -> {state: "sending"|"failed"}: your messages on their way
  this._readByAll = 0; // Talk's lastCommonReadMessage: your messages up to this id are read by everyone
  this._init(account, this._key, account._myId);
  this._applyRoom(room);
}

TalkConversation.prototype = {
  __proto__: GenericConvChatPrototype,
  _interfaces: [Ci.prplIConversation, Ci.prplIConvIM, Ci.prplIConvChat],
  get isChat() {
    return this._isChat;
  },
  buddy: null, // never set: see the rule at the top of this file
  typingState: Ci.prplIConvIM.NOT_TYPING,
  updateTyping: GenericConvIMPrototype.updateTyping,

  get wrappedJSObject() {
    return this;
  },

  /**
   * The title always shows who reads along: "Team · 5 people · guests". Room names are cleaned (no leading 📝),
   * so no other room can look like the note-to-self room: only that one gets the 📝 avatar (talkUiList).
   */
  get title() {
    const r = this._room || {};
    let t = this.shortTitle;
    if (r.type === T.NOTE_TO_SELF) {
      return t;
    }
    if (this._isChat) {
      if (this._audience) {
        t += ` · ${this._audience.count} ${this._audience.count === 1 ? "person" : "people"}`;
      }
      if (r.type === T.PUBLIC) {
        t += " · public";
      }
      if (this._audience?.guests) {
        t += " · guests";
      }
      if (this._audience?.federated) {
        t += " · federated";
      }
    }
    return t;
  },

  /** The title without who reads along: "Team", or "Team › 🧵 Thread" (the participants pane, talkUiList). */
  get shortTitle() {
    const r = this._room || {};
    const name = fmt.cleanRoomName(r.displayName || r.name || this._token);
    return this._threadId ? `${name} › 🧵 ${this._threadTitle}` : name;
  },

  _titleChanged(oldTitle) {
    if (this.title !== oldTitle) {
      this.notifyObservers(this, "update-conv-title");
    }
  },

  _applyRoom(room) {
    const oldTitle = this.title;
    const favChanged = !!this._room?.isFavorite !== !!room.isFavorite;
    // Presence or picture changed: the list updates the avatar (talkUi.markSections runs on list changes).
    const look = r => [r?.status, r?.statusIcon, r?.statusMessage, r?.avatarVersion].map(v => v || "").join("|");
    const lookChanged = look(this._room) !== look(room);
    const lastOf = r => `${r?.lastActivity || 0}|${(r?.lastMessage && r.lastMessage.id) || 0}`;
    const active = this._room && !this._threadId && lastOf(this._room) !== lastOf(room);
    this._room = room;
    const readByAll = Number(room.lastCommonReadMessage) || 0;
    if (readByAll > this._readByAll) {
      this._readByAll = readByAll;
      this._ticksChanged();
    }
    if (active) {
      this._account._queueResort(this._token); // the "recent" order of the list
    }
    this._gone = false;
    this._titleChanged(oldTitle);
    if (favChanged || lookChanged) {
      this.notifyObservers(this, "update-conv-title"); // lets the list sort the room into its section again
    }
    if (this._isChat && !this._threadId && (room.description || "") !== (this.topic || "")) {
      this.setTopic(room.description || "", "", true);
    }
  },

  createMessage(who, text, props) {
    return new TalkMessage(who, text, props, this);
  },

  writeMessage(who, text, props) {
    if (!props.remoteId) {
      props.remoteId = "local-" + ++localIdCounter;
    }
    this._written.push(props.remoteId);
    if (this._written.length > HISTORY_MAX * 3) {
      this._written.splice(0, this._written.length - HISTORY_MAX * 3);
    }
    GenericConversationPrototype.writeMessage.call(this, who, text, props);
  },

  /** Remove everything from the view, so a longer history can be written in order. */
  _clearDisplay() {
    for (const rid of this._written) {
      this.removeMessage(rid);
    }
    this._written = [];
    this._seen.clear();
    this._cache.clear();
  },

  /** The people you picked in the @ list for the next message (talkUiMention): taken once, by its send. */
  _takeMentions() {
    const list = this._mentions || [];
    this._mentions = [];
    return list;
  },

  dispatchMessage(text, action) {
    this._account._send(this, text, action).catch(e => {
      console.error("nctalk: send", e);
      this._systemLine("Not sent: internal error.", { error: true });
    });
  },

  close() {
    // Only forget the conversation in Thunderbird. Never leave the Talk room.
    this._account?._forgetConv(this);
    clearTimeout(this._readTimer);
    GenericConversationPrototype.close.call(this);
  },

  unInit() {
    clearTimeout(this._readTimer);
    GenericConversationPrototype.unInit.call(this);
  },

  // --- your messages on their way: shown at once, replaced by the server's copy (see _post, _handleMessage) ---

  /**
   * Show a message you send before the server has it. Only in this conversation, never logged.
   * picture: a GIF or sticker that you send ({path, size, type, name}): shown from its local copy (_localImage).
   */
  _showPending(text, referenceId, replyTo = 0, picture = null) {
    const rid = "p" + referenceId;
    const parent = replyTo ? this._cache.get(replyTo) : null;
    const reply = parent
      ? `<i>↳ ${fmt.escapeHTML(parent.props?._alias || parent.who)}: ${fmt.escapeHTML(parent.snippet || "")}</i><br>`
      : "";
    const path = picture ? String(picture.path).replace(/^\/+/, "") : "";
    this._pending.set(rid, { state: "sending", path });
    if (picture) {
      this._media.set(rid, [
        { id: rid, name: picture.name, path, link: "", etag: "local", mimetype: picture.type, size: picture.size },
      ]);
    }
    const acc = this._account;
    this.writeMessage(acc._myId || SYSTEM_WHO, reply + fmt.renderText(text, null, true), {
      outgoing: true,
      time: Math.floor(Date.now() / 1000),
      remoteId: rid,
      noLog: true,
      _alias: acc._myName || acc._myId,
      _own: true,
    });
  },

  /** The server's copy is shown (or the message is gone): remove the local one. */
  _dropPending(referenceId) {
    const rid = "p" + referenceId;
    if (this._pending.delete(rid)) {
      this._media.delete(rid);
      this.removeMessage(rid);
    }
  },

  /** A picture of yours arrived without its referenceId (an older Talk): its file path finds the local copy. */
  _dropPendingPicture(m) {
    const paths = new Set(imagesOf(m).map(f => f.path.replace(/^\/+/, "")));
    for (const [rid, p] of this._pending) {
      if (p.path && paths.has(p.path)) {
        this._dropPending(rid.slice(1));
      }
    }
  },

  _pendingState(referenceId, state) {
    const p = this._pending.get("p" + referenceId);
    if (p && p.state !== state) {
      p.state = state;
      this._ticksChanged();
    }
  },

  /** The delivery ticks of this conversation changed (talkUiMessages redraws them). */
  _ticksChanged() {
    try {
      Services.obs.notifyObservers(null, "nctalk-ticks", this._key);
    } catch (e) {
      // no observer service (tests)
    }
  },

  /**
   * The first line of a history that goes back to the first message. msgstyle/main.css shows the Kingfisher on it.
   * Not in a thread: its first message is the thread start.
   */
  _startMark() {
    if (this._threadId) {
      return;
    }
    this._systemLine("Start of the conversation.", { remoteId: "nctalk-start" });
  },

  _systemLine(text, props = {}) {
    this.writeMessage(SYSTEM_WHO, fmt.escapeHTML(text), { system: true, noLog: true, ...props });
  },

  // --- incoming ---

  _entryFromMessage(m) {
    const acc = this._account;
    const own = m.actorType === "users" && sameId(m.actorId, acc._myId);
    // Read already (Talk's read marker, from any device): written as history, not as an incoming message,
    // so Thunderbird neither counts it as unread nor shows a notification for it again.
    const read = !own && m.id <= acc._readUpTo(this._token);
    const deleted = m.messageType === "comment_deleted" || m.deleted === true;
    let reply = "";
    if (m.parent?.deleted) {
      reply = "<i>↳ (deleted message)</i><br>";
    } else if (m.parent?.id && !(this._threadId && m.parent.id === this._threadId)) {
      // In a thread, Talk sets the thread start as the parent of every reply: no quote for that.
      reply = `<i>↳ ${fmt.escapeHTML(m.parent.actorDisplayName || m.parent.actorId)}: ${fmt.escapeHTML(
        fmt.replySnippet(m.parent),
      )}</i><br>`;
    }
    const body = deleted ? "<i>(message deleted)</i>" : fmt.renderText(m.message, m.messageParameters, !!m.markdown);
    let alias = fmt.stripBidi(m.actorDisplayName || m.actorId);
    if (m.actorType === "guests") {
      alias += " (guest)";
    } else if (m.actorType === "federated_users") {
      alias += " (federated)";
    }
    return {
      who: m.actorId || SYSTEM_WHO,
      actorType: m.actorType || "",
      reply,
      body,
      edited: !!m.lastEditTimestamp && !deleted,
      raw: typeof m.message === "string" ? m.message : "",
      plain: deleted ? "" : fmt.plainText(m.message, m.messageParameters),
      snippet: deleted ? "" : fmt.replySnippet(m),
      params: m.messageParameters && !Array.isArray(m.messageParameters) ? m.messageParameters : {},
      reactions: m.reactions || {},
      reactionsSelf: m.reactionsSelf || [],
      threadTitle: threadOf(m) === m.id ? m.threadTitle || "Thread" : "",
      threadReplies: m.threadReplies || 0,
      props: {
        incoming: !own && !read,
        outgoing: own,
        time: m.timestamp,
        remoteId: String(m.id),
        _alias: alias,
        containsNick: !own && fmt.mentionsMe(m.messageParameters, acc._myId),
        _talkId: m.id,
        _own: own,
        _deleted: deleted,
      },
    };
  },

  _compose(entry) {
    let label = "";
    if (entry.threadTitle) {
      label = this._threadId
        ? `🧵 <b>${fmt.escapeHTML(entry.threadTitle)}</b><br>`
        : `🧵 <b>${fmt.escapeHTML(entry.threadTitle)}</b> · ${entry.threadReplies} ${
            entry.threadReplies === 1 ? "reply" : "replies"
          } (right-click: Open thread)<br>`;
    }
    let html = label + entry.reply + entry.body;
    if (entry.edited) {
      html += " <i>(edited)</i>";
    }
    const id = entry.props?._talkId;
    if (id) {
      this._reactionData.delete(String(id));
      this._reactionData.set(String(id), { reactions: entry.reactions || {}, self: entry.reactionsSelf || [] });
      if (this._reactionData.size > SEEN_MAX) {
        this._reactionData.delete(this._reactionData.keys().next().value);
      }
    }
    if (inlineReactions) {
      return html;
    }
    const r = fmt.reactionsLine(entry.reactions, entry.reactionsSelf);
    return r ? `${html}<br>${r}` : html;
  },

  _cacheSet(id, entry) {
    this._cache.delete(id);
    this._cache.set(id, entry);
    if (this._cache.size > CACHE_MAX) {
      this._cache.delete(this._cache.keys().next().value);
    }
  },

  _markSeen(id) {
    this._seen.add(id);
    if (this._seen.size > SEEN_MAX) {
      this._seen.delete(this._seen.values().next().value);
    }
  },

  _handleMessage(m, extra = {}) {
    if (m?.referenceId && this._pending.size) {
      this._dropPending(m.referenceId); // the server's copy of a message you sent from here takes its place
    }
    if (this._pending.size && m?.actorType === "users" && sameId(m.actorId, this._account._myId)) {
      this._dropPendingPicture(m);
    }
    if (!m?.id || this._seen.has(m.id)) {
      return;
    }
    this._markSeen(m.id);
    if (m.systemMessage) {
      if (isHidden(m)) {
        return; // handled by the account (_route)
      }
      this.writeMessage(m.actorId || SYSTEM_WHO, fmt.renderText(m.message, m.messageParameters), {
        system: true,
        time: m.timestamp,
        remoteId: "s" + m.id,
        _talkId: m.id,
        ...extra,
      });
      return;
    }
    const entry = this._entryFromMessage(m);
    this._cacheSet(m.id, entry);
    this._remember(m);
    this._account._noteActivity(this._token, m.timestamp);
    const images = imagesOf(m);
    if (images.length) {
      this._media.set(String(m.id), images);
      if (this._media.size > CACHE_MAX) {
        this._media.delete(this._media.keys().next().value);
      }
    }
    this.writeMessage(entry.who, this._compose(entry), { ...entry.props, ...extra });
  },

  _updateFromParent(parent) {
    const old = this._cache.get(parent.id);
    if (!old) {
      return; // not shown in Thunderbird
    }
    let fresh;
    if (parent.deleted && !parent.actorId) {
      fresh = { ...old, body: "<i>(message deleted)</i>", edited: false, reactions: {}, reactionsSelf: [] };
      fresh.props = { ...old.props, _deleted: true };
    } else {
      fresh = this._entryFromMessage(parent);
      this._remember(parent); // an edit: the new text counts as well
    }
    fresh.reply = old.reply; // a parent object never carries its own parent
    fresh.threadTitle = fresh.threadTitle || old.threadTitle; // a message can become a thread start later
    fresh.threadReplies = Math.max(fresh.threadReplies || 0, old.threadReplies || 0);
    if (!("reactions" in parent)) {
      fresh.reactions = old.reactions;
      fresh.reactionsSelf = old.reactionsSelf;
    }
    this._cacheSet(parent.id, fresh);
    this.updateMessage(fresh.who, this._compose(fresh), fresh.props);
  },

  _bumpReplies(threadId, title) {
    const entry = this._cache.get(threadId);
    if (!entry) {
      return;
    }
    if (!entry.threadTitle) {
      // The start message arrived before Talk registered the thread: label it now.
      entry.threadTitle = title || "Thread";
      entry.threadReplies = 0;
    }
    entry.threadReplies++;
    this.updateMessage(entry.who, this._compose(entry), entry.props);
  },

  _setReactions(id, reactions, self) {
    const entry = this._cache.get(id);
    if (!entry) {
      return;
    }
    entry.reactions = reactions;
    entry.reactionsSelf = self;
    this.updateMessage(entry.who, this._compose(entry), entry.props);
  },

  // --- participants ---

  _setParticipants(list) {
    if (!this._isChat) {
      return;
    }
    const oldTitle = this.title;
    const next = new Map(list.map(p => [participantName(p), p]));
    for (const name of [...this._participants.keys()]) {
      if (!next.has(name)) {
        this.removeParticipant(name);
      }
    }
    const added = [];
    for (const [name, p] of next) {
      const known = this._participants.get(name);
      if (!known) {
        const tp = new TalkParticipant(p);
        tp._account = this._account; // for the avatar in the participants pane (talkUi)
        this._participants.set(name, tp);
        added.push(tp);
      } else if (known._apply(p)) {
        this.notifyObservers(known, "chat-buddy-update", name);
      }
    }
    if (added.length) {
      this.notifyObservers(new nsSimpleEnumerator(added), "chat-buddy-add");
    }
    this._audience = {
      count: next.size,
      guests: list.some(p => p.actorType === "guests" || p.actorType === "emails"),
      federated: list.some(p => p.actorType === "federated_users"),
    };
    this._titleChanged(oldTitle);
  },

  // --- cross-conversation paste check (memory only, never stored or sent) ---

  _remember(m) {
    const k = fmt.matchKey(fmt.plainText(m.message, m.messageParameters));
    if (!k) {
      return;
    }
    this._fingerprints.delete(k);
    this._fingerprints.set(k, true);
    if (this._fingerprints.size > CACHE_MAX) {
      this._fingerprints.delete(this._fingerprints.keys().next().value);
    }
  },

  /** True if `key` (outgoing text) contains one of this conversation's messages, or is a part of one. */
  _contains(key) {
    for (const fp of this._fingerprints.keys()) {
      if (key.includes(fp) || fp.includes(key)) {
        return true;
      }
    }
    return false;
  },

  // --- read marker: Thunderbird -> Talk ---

  _onDisplayed(id) {
    if (!this._quietDisplay) {
      this._account?._setActive(this);
    }
    if (!id || id <= this._displayedMax) {
      return;
    }
    this._displayedMax = id;
    clearTimeout(this._readTimer);
    this._readTimer = setTimeout(() => this._account?._sendReadMarker(this._token, this._displayedMax), 1500);
  },

  // --- context menu ---

  _actionsFor(msg) {
    const acc = this._account;
    if (!acc?.connected) {
      return [];
    }
    if (msg._retry) {
      return [{ kind: "retry", label: "Retry sending", run: () => acc._retry(this, msg._retry) }];
    }
    const more =
      this._historyShown && this._historyShown < HISTORY_MAX
        ? [{ kind: "more", label: "Load older messages", run: () => acc._loadMore(this) }]
        : [];
    const id = msg._talkId;
    if (!id || msg.system) {
      return more;
    }
    const entry = this._cache.get(id);
    if (!entry || entry.props._deleted) {
      return more;
    }
    const self = new Set(entry.reactionsSelf || []);
    const actions = acc._quickReactions().map(emoji => ({
      kind: "react",
      label: (self.has(emoji) ? "Remove my " : "React ") + emoji,
      run: () => acc._react(this, id, emoji, self.has(emoji)),
    }));
    actions.push({ kind: "reply", label: "Reply", run: () => this._setReply(id) });
    if (entry.props._own) {
      if (acc._canEdit(this, entry)) {
        actions.push({ kind: "edit", label: "Edit message", run: () => this._startEdit(id) });
      }
      actions.push({ kind: "delete", label: "Delete message…", run: () => acc._deleteMessage(this, id) });
    }
    if (entry.threadTitle && !this._threadId) {
      actions.push({ kind: "thread", label: "Open thread", run: () => acc._openThread(this, id, entry.threadTitle) });
    }
    if (entry.plain) {
      actions.push({ kind: "copy", label: "Copy text", run: () => copyText(entry.plain) });
    }
    return actions.concat(more);
  },

  // --- edit of your own message: in the input box (talkUiComposer), Enter saves, Escape cancels ---

  /** Start the edit of message `id`. The input box shows its text (editDraft). */
  _startEdit(id) {
    const entry = this._cache.get(id);
    const draft = entry && editDraft(entry.raw, entry.params);
    if (!draft || !entry.props._own) {
      return false;
    }
    this._clearReply();
    this._editing = { id, ...draft };
    this._onEditChange?.();
    return true;
  },

  _endEdit() {
    if (this._editing) {
      this._editing = null;
      this._onEditChange?.();
    }
  },

  // --- quote reply (one per conversation; talkUi shows it as a banner above the input box) ---

  /** Reply to message `id` of this conversation. Only ids in this conversation's own cache are accepted. */
  _setReply(id) {
    const entry = Number.isSafeInteger(id) && id > 0 ? this._cache.get(id) : null;
    if (!entry || entry.props._deleted) {
      return false;
    }
    this._replyTo = { id, name: entry.props._alias || entry.who, snippet: entry.snippet || "" };
    this._onReplyChange?.();
    return true;
  },

  _clearReply(id) {
    if (this._replyTo && (id === undefined || this._replyTo.id === id)) {
      this._replyTo = null;
      this._onReplyChange?.();
    }
  },

  /** The reply id to send, checked again: an integer from this conversation's cache, or 0. */
  _replyId() {
    const id = this._replyTo?.id;
    return Number.isSafeInteger(id) && id > 0 && this._cache.has(id) ? id : 0;
  },
};

// ---------------------------------------------------------------------------
// Account

export function TalkAccount(protocol, imAccount) {
  this._init(protocol, imAccount);
  this._convs = new Map(); // conv key (token, or token/threadId) -> TalkConversation
  this._rooms = new Map(); // token -> room data
  this._routeSeen = new Map(); // token -> Set of routed message ids
  this._readSent = new Map(); // token -> last read marker sent
  this._confirmedRooms = new Set();
  this._buddies = new Map(); // normalized user id -> TalkBuddy
  this._partList = new Map(); // token -> last participant list
  this._partAt = new Map(); // token -> time of the last participant request
  this._partBusy = new Set();
  this._stopped = true;
  this._failingSince = 0; // time of the first network error in sequence (0: no error)
  this._failures = 0; // number of ticks with a network error in sequence
}

TalkAccount.prototype = {
  __proto__: GenericAccountPrototype,

  get wrappedJSObject() {
    return this;
  },

  // --- lifecycle ---

  connect() {
    this._stopped = false;
    this.reportConnecting();
    this._connect().catch(e => this._fail(e));
  },

  async _connect() {
    const server = normalizeServer(this._setting("server"));
    if (!server) {
      throw new TalkError("config", 0, "Set the server address (https://…) in the account settings.");
    }
    this._api = new TalkApi(server, this.name, this.imAccount.password);
    this._server = server;
    this._abort = new AbortController();
    const signal = this._abort.signal;

    // In parallel: the contacts leave "Offline" sooner after a start.
    const [user, caps] = await Promise.all([
      this._api.ocs("GET", "/ocs/v2.php/cloud/user", { signal }),
      this._api.ocs("GET", "/ocs/v2.php/cloud/capabilities", { signal }),
    ]);
    this._myId = user.data?.id;
    this._myName = user.data?.displayname || user.data?.["display-name"] || this._myId;
    const spreed = caps.data?.capabilities?.spreed;
    if (!spreed) {
      throw new TalkError("config", 0, "Nextcloud Talk is not enabled on this server.");
    }
    this._features = new Set(spreed.features || []);
    this._initCalls(spreed.config); // calls and ringing (talkCall)
    const us = caps.data?.capabilities?.user_status;
    this._userStatusCaps = us?.enabled ? us : null; // Nextcloud's user status app (talkStatus.sys.mjs)
    if (this._features.has("note-to-self")) {
      // Creates the private "Note to self" room if it does not exist yet (only the user is in it).
      // It is the only room that test mode can send to, so it must always be available.
      try {
        await this._api.ocs("GET", SPREED4 + "/room/note-to-self", { query: { noStatusUpdate: 1 }, signal });
      } catch (e) {
        if (!(e instanceof TalkError) || e.kind !== "client") {
          throw e;
        }
        this.WARN(`note-to-self: HTTP ${e.status}`);
      }
    }
    this._state = this._loadState();
    try {
      this._shortcodes = (await loadEmoji()).shortcodes;
    } catch (e) {
      this.WARN(`emoji data: ${e.message}`);
      this._shortcodes = null;
    }
    // The custom emoji list before the first messages show: then pills and texts show the images at once.
    if (this.hasCustomEmoji()) {
      await this.customEmoji().catch(e => this.WARN(`custom emoji: ${e.message}`));
    }
    this._modifiedSince = null;
    this._lastFull = 0;
    this._lastStatus = 0;
    this._failingSince = 0;
    this._failures = 0;
    this.LOG(`connected, talk features: ${this._features.size}`);

    this.reportConnected();
    for (const conv of this._convs.values()) {
      if (conv._isChat) {
        conv.left = false;
      }
    }
    // Your Nextcloud status and the heartbeat: in the background, a failure does not stop the chat.
    this._ownStatus = null;
    this._fetchPredefined();
    this._fetchOwnStatus();
    this._startPresence();
    await this._refreshRooms(true);
    this._state.initialized = true;
    this._saveState(true);
    this._scheduleTick();
    this._startPush(caps.data?.capabilities); // news at once, where the server has notify_push (talkPush)
  },

  _fail(e) {
    if (e?.name === "AbortError" || this._stopped) {
      return;
    }
    const kind = e instanceof TalkError ? e.kind : "other";
    if (!(e instanceof TalkError)) {
      console.error("nctalk:", e);
    }
    this.WARN(`connection error: ${kind} ${e?.status || ""}`);
    this._stop();
    const reason =
      kind === "auth"
        ? Ci.prplIAccount.ERROR_AUTHENTICATION_FAILED
        : kind === "network"
          ? Ci.prplIAccount.ERROR_NETWORK_ERROR
          : Ci.prplIAccount.ERROR_OTHER_ERROR;
    this._setLeft(true);
    this.reportDisconnecting(reason, e?.message || "Error");
    this.reportDisconnected();
  },

  _stop() {
    this._stopped = true;
    this._stopCalls(false);
    this._stopPush();
    this._stopPresence();
    clearTimeout(this._tickTimer);
    this._tickTimer = null;
    this._abort?.abort();
    this._abort = null;
    this._lpAbort?.abort();
    this._lpAbort = null;
    this._activeConv = null;
    if (this._state) {
      this._saveState(true);
    }
  },

  _setLeft(left) {
    for (const conv of this._convs.values()) {
      if (conv._isChat) {
        conv.left = left;
      }
    }
    if (left) {
      for (const b of this._buddies.values()) {
        try {
          b.setStatus(Ci.imIStatusInfo.STATUS_OFFLINE, "");
        } catch (e) {
          // contact not attached yet
        }
      }
    }
  },

  disconnect() {
    this._stopCalls(true);
    this._stop();
    this._setLeft(true);
    this.reportDisconnecting(Ci.prplIAccount.NO_ERROR, "");
    this.reportDisconnected();
  },

  unInit() {
    this._stopCalls(true);
    this._stop();
    for (const conv of this._convs.values()) {
      clearTimeout(conv._readTimer);
    }
    this._convs.clear();
  },

  remove() {
    this._stop();
    for (const conv of [...this._convs.values()]) {
      conv.close();
    }
    this.prefs.clearUserPref(STATE_PREF);
  },

  // createConversation, joinChat and contacts: see "starting chats" below.

  // --- state (last message id per room, so restarts do not log messages twice) ---

  _loadState() {
    try {
      const s = JSON.parse(this.prefs.getStringPref(STATE_PREF, "{}"));
      s.lastSeen ||= {};
      return s;
    } catch (e) {
      return { lastSeen: {} };
    }
  },

  _saveState(now = false) {
    const write = () => {
      this._saveTimer = null;
      this.prefs.setStringPref(STATE_PREF, JSON.stringify(this._state));
    };
    if (now) {
      clearTimeout(this._saveTimer);
      write();
    } else if (!this._saveTimer) {
      this._saveTimer = setTimeout(write, 20000);
    }
  },

  // --- polling ---

  /**
   * Next tick `pollSeconds` (or `ms`) after the start of the last one (not after its end). Ticks never overlap.
   */
  _scheduleTick(startedAt = Date.now(), ms = Math.max(5, this.getInt("pollSeconds") || 10) * 1000) {
    clearTimeout(this._tickTimer);
    if (this._stopped) {
      return;
    }
    this._tickTimer = setTimeout(() => this._tick(), Math.max(0, startedAt + ms - Date.now()));
  },

  /**
   * A check now (a push, talkPush): the room list, and the conversations of tokens even when the room list does
   * not show them as changed (Talk leaves it unchanged for reactions). all: every open conversation. During a
   * tick, one more tick follows it.
   */
  _tickNow(tokens = [], { all = false } = {}) {
    if (this._stopped || !this._api) {
      return;
    }
    this._pushTokens ||= new Set();
    tokens.forEach(t => this._pushTokens.add(t));
    this._pushAll ||= all;
    if (this._ticking) {
      this._tickAgain = true;
      return;
    }
    clearTimeout(this._tickTimer);
    this._tick();
  },

  async _tick() {
    const started = Date.now();
    this._ticking = true;
    this._requests = 0;
    this._changed = new Set(); // rooms in the room list answer (modifiedSince)
    this._fetched = new Set(); // rooms whose new messages _processRoom fetched in this tick
    let rooms = 0;
    this._maybeFetchOwnStatus();
    try {
      await this._refreshRooms(false);
      const pushed = this._pushTokens || new Set();
      pushed.forEach(t => this._changed.add(t)); // pushed: checked although the room list is the same
      this._pushTokens = new Set();
      const all = this._pushAll || !this._lastSweep || started - this._lastSweep >= SWEEP_MS;
      this._pushAll = false;
      if (all) {
        this._lastSweep = started;
      }
      rooms = await this._catchUpAll({ all, first: pushed });
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        this.WARN(`room list: HTTP ${e.status}`);
      } else {
        this._ticking = false;
        if (!this._retryLater(e)) {
          this._fail(e);
        }
        return;
      }
    }
    this._ticking = false;
    if (this._failures) {
      this.LOG(`tick: connection is back after ${this._failures} network errors`);
      this._failures = 0;
      this._failingSince = 0;
    }
    if (this.getBool("debugLog")) {
      console.log(`nctalk: tick ${Date.now() - started} ms, ${rooms} rooms checked`);
    }
    if (this._tickAgain && !this._stopped) {
      this._tickAgain = false;
      this._tick();
      return;
    }
    this._scheduleTick(started);
  },

  /**
   * A network error in a tick: the account stays connected and the tick tries again after RETRY_MS (see there).
   * Returns false when the account must disconnect: another kind of error, or network errors for OUTAGE_MS.
   */
  _retryLater(e) {
    if (!(e instanceof TalkError) || e.kind !== "network" || this._stopped) {
      return false;
    }
    const now = Date.now();
    this._failingSince ||= now;
    if (now - this._failingSince >= OUTAGE_MS) {
      return false;
    }
    const wait = RETRY_MS[Math.min(this._failures, RETRY_MS.length - 1)];
    this._failures++;
    this._lastSweep = 0; // the next tick checks every open conversation: an error can stop a catch-up
    this._tickAgain = false;
    this.WARN(`tick: network error ${e.status || ""}, next try in ${wait / 1000} s`);
    this._scheduleTick(now, wait);
    return true;
  },

  async _refreshRooms(initial) {
    const now = Date.now();
    const full = initial || !this._modifiedSince || now - this._lastFull > FULL_REFRESH_MS;
    const withStatus = full || !(now - this._lastStatus < STATUS_REFRESH_MS);
    const query = { noStatusUpdate: 1 };
    if (withStatus) {
      query.includeStatus = 1;
    }
    if (!full) {
      query.modifiedSince = this._modifiedSince;
    }
    const res = await this._api.ocs("GET", SPREED4 + "/room", { query, signal: this._abort?.signal, background: true });
    const mb = res.headers.get("X-Nextcloud-Talk-Modified-Before");
    if (mb) {
      this._modifiedSince = mb;
    }
    if (full) {
      this._lastFull = now;
    }
    if (withStatus) {
      this._lastStatus = now;
    }
    const all = Array.isArray(res.data) ? res.data : [];
    const rooms = all.filter(r => TOKEN_RE.test(String(r?.token)));
    if (!withStatus) {
      // An answer without status: the partner keeps the last known status.
      for (const room of rooms) {
        const known = this._rooms.get(room.token);
        if (room.type === T.ONE_TO_ONE && known && !("status" in room)) {
          STATUS_FIELDS.forEach(f => f in known && (room[f] = known[f]));
        }
      }
    }
    if (rooms.length < all.length) {
      // Visible in the Error Console (not only in the account log). Count only, no room data.
      console.error(`nctalk: ${all.length - rooms.length} of ${all.length} rooms ignored: unexpected token format`);
    }
    if (full) {
      const present = new Set(rooms.map(r => r.token));
      for (const token of [...this._rooms.keys()]) {
        if (!present.has(token)) {
          this._rooms.delete(token); // _guard() refuses every write to it from now on
        }
      }
      for (const conv of this._convs.values()) {
        if (!present.has(conv._token) && !conv._gone) {
          conv._gone = true;
          conv._systemLine("You are no longer a member of this conversation. Nothing can be sent here.");
          if (conv._isChat) {
            conv.left = true;
          }
        }
      }
      this._syncBuddies(rooms);
    }
    const one = async room => {
      try {
        await this._processRoom(room, initial);
      } catch (e) {
        if (e instanceof TalkError && e.kind === "client") {
          this.WARN(`room ${room.token}: HTTP ${e.status}`);
        } else {
          throw e;
        }
      }
    };
    if (initial) {
      // Start: first all conversations appear in the list in one step (no jumping list), then their
      // histories load in parallel, so that no room waits for the history of another room.
      for (const room of rooms) {
        this._preOpen(room);
      }
      await runPool(rooms, CATCHUP_PARALLEL, one, () => this._stopped);
      return;
    }
    for (const room of rooms) {
      if (this._stopped) {
        return;
      }
      if (!full) {
        this._changed?.add(room.token);
      }
      await one(room);
    }
  },

  /** At start: open the conversation of a room now if _processRoom will show it. Its history loads later. */
  _preOpen(room) {
    this._rooms.set(room.token, room);
    if (this._convs.has(room.token) || (room.type === T.CHANGELOG && !this.getBool("showChangelog"))) {
      return;
    }
    const seen = this._state.lastSeen[room.token];
    const lastId = lastIdOf(room);
    const show =
      seen === undefined
        ? (room.type === T.NOTE_TO_SELF && !lastId) || (this._isActive(room) && !!lastId)
        : lastId > seen || this._isActive(room);
    if (show) {
      this._openConv(room)._preOpened = true;
    } else if (room.type === T.ONE_TO_ONE && this.getBool("allDirect") !== false) {
      // Every one-to-one chat is listed under Direct messages (instead of Thunderbird's contact groups).
      // Its history loads when you open it (_onSelected): a fast start, no requests for old chats.
      this._openConv(room)._lazy = true;
    }
  },

  _isActive(room) {
    if (room.type === T.NOTE_TO_SELF) {
      return true;
    }
    const days = Math.max(1, this.getInt("activeDays") || 30);
    return room.unreadMessages > 0 || (room.lastActivity || 0) * 1000 > Date.now() - days * 86400000;
  },

  async _processRoom(room, initial) {
    this._rooms.set(room.token, room);
    this._callRoomUpdate(room);
    if (room.type === T.CHANGELOG && !this.getBool("showChangelog")) {
      return;
    }
    for (const c of this._convsOf(room.token)) {
      c._applyRoom(room);
      if (c._isChat && c.left) {
        c.left = false;
      }
    }
    let main = this._convs.get(room.token);
    // Opened by _preOpen without history: handled here as a new conversation.
    const fresh = !main || main._preOpened;
    if (main) {
      main._preOpened = false;
    }
    const seen = this._state.lastSeen[room.token];
    const lastId = lastIdOf(room);

    if (seen === undefined) {
      // First time this room is seen by this account.
      if (room.type === T.NOTE_TO_SELF && !lastId) {
        if (!main) {
          this._openConv(room); // empty, but must be usable for test sends
        }
        this._state.lastSeen[room.token] = 0;
        this._saveState();
      } else if (this._isActive(room) && lastId) {
        main ||= this._openConv(room);
        await this._loadHistory(room, main, this._historyCount(), true);
      } else {
        this._state.lastSeen[room.token] = lastId;
        this._saveState();
      }
    } else if (lastId > seen) {
      if (fresh && initial) {
        main ||= this._openConv(room);
        await this._loadHistory(room, main, this._historyCount(), false); // context only, not logged again
      }
      if (!this._isLongPolled(room.token)) {
        await this._fetchNew(room);
        this._fetched?.add(room.token);
      }
    } else if (fresh && initial && this._isActive(room)) {
      // Known room without news at startup: show recent context, not logged again.
      main ||= this._openConv(room);
      if (lastId) {
        await this._loadHistory(room, main, this._historyCount(), false);
      }
    }

    if (room.unreadMessages === 0) {
      for (const c of this._convsOf(room.token)) {
        const ui = IMServices.conversations.getUIConversation(c);
        if (ui && ui.unreadIncomingMessageCount > 0) {
          c._quietDisplay = true; // markAsRead calls whenDisplayed: not a user action
          try {
            ui.markAsRead(); // read on another device
          } finally {
            c._quietDisplay = false;
          }
        }
      }
    }
  },

  _convsOf(token) {
    return [...this._convs.values()].filter(c => c._token === token);
  },

  /**
   * Time (s) of the newest real message known for a room: the room list's last message if it is not a system
   * message, a message seen in this session, or one saved by an earlier session (state.msgTime).
   * A call ("call started", "call ended") is a system message: it must not move a room up.
   */
  _messageTime(token, room) {
    const last = room?.lastMessage;
    const listed = last && !Array.isArray(last) && !last.systemMessage ? Number(last.timestamp) || 0 : 0;
    return Math.max(listed, this._lastActivity?.get(token) || 0, this._state?.msgTime?.[token] || 0);
  },

  /**
   * Time (s) for the "recent" sort: the newest real message. Not Talk's lastActivity: calls also change it.
   * Only for a room without any known real message: the time of its last system message, else lastActivity.
   */
  _activityOf(token, fallbackRoom = null) {
    const room = this._convs.get(token)?._room || fallbackRoom; // the room's own conversation, also for its threads
    const last = room?.lastMessage;
    return (
      this._messageTime(token, room) ||
      (last && !Array.isArray(last) && Number(last.timestamp)) ||
      room?.lastActivity ||
      0
    );
  },

  /** A message in a room: if it is newer than the known real messages, the list puts the room in its new place. */
  _noteActivity(token, time) {
    if (!time || time <= this._messageTime(token, this._convs.get(token)?._room)) {
      return;
    }
    (this._lastActivity ||= new Map()).set(token, time);
    if (this._state) {
      (this._state.msgTime ||= {})[token] = time; // the right order at the next start, before any history loads
      this._saveState();
    }
    this._queueResort(token);
  },

  /** One list update per room, also when many messages come at a time. */
  _queueResort(token) {
    (this._resortTokens ||= new Set()).add(token);
    if (this._resortTimer) {
      return;
    }
    this._resortTimer = setTimeout(() => {
      this._resortTimer = null;
      const tokens = this._resortTokens;
      this._resortTokens = new Set();
      for (const t of tokens) {
        for (const c of this._convsOf(t)) {
          try {
            c.notifyObservers(c, "update-conv-title"); // Thunderbird moves the item (updateContactPosition)
          } catch (e) {
            console.error("nctalk: list order", e);
          }
        }
      }
    }, 50);
  },

  /** The conversation that you opened last: its requests do not wait behind background work (TalkApi._fetch). */
  _inUse(token) {
    return !!token && this._activeConv?._token === token;
  },

  _isLongPolled(token) {
    return this._lpRunning && this._activeConv?._token === token;
  },

  _openConv(room, threadId = 0, threadTitle = "") {
    const conv = new TalkConversation(this, room, threadId, threadTitle);
    this._convs.set(conv._key, conv);
    if (room.type !== T.NOTE_TO_SELF && this._api) {
      this._avatarFor(room.token)
        .then(url => {
          conv.convIconFilename = url;
        })
        .catch(() => {});
    }
    if (conv._isChat) {
      const known = this._partList.get(room.token);
      if (known) {
        conv._setParticipants(known);
      }
      this._refreshParticipants(room.token);
    }
    return conv;
  },

  /** Load the participant list of a group room (at most every 5 min unless forced). */
  _refreshParticipants(token, force = false) {
    const room = this._rooms.get(token);
    if (!room || isOneToOne(room.type) || room.type === T.NOTE_TO_SELF || room.type === T.CHANGELOG) {
      return;
    }
    if (!this._api || this._stopped) {
      return;
    }
    if (this._partBusy.has(token) || (!force && Date.now() - (this._partAt.get(token) || 0) < PARTICIPANTS_TTL)) {
      return;
    }
    this._partBusy.add(token);
    this._partAt.set(token, Date.now());
    this._api
      .ocs("GET", `${SPREED4}/room/${token}/participants`, {
        query: this._statusOn() ? { includeStatus: "true" } : undefined,
        signal: this._abort?.signal,
        background: !this._inUse(token),
      })
      .then(res => {
        // Invited groups and teams are listed as entries of their own: show people only.
        const list = (Array.isArray(res.data) ? res.data : []).filter(
          p => p && p.actorId && !["groups", "circles"].includes(p.actorType),
        );
        this._partList.set(token, list);
        for (const c of this._convsOf(token)) {
          c._setParticipants(list);
        }
      })
      .catch(e => {
        if (e?.name !== "AbortError") {
          this.WARN(`participants ${token}: ${e?.status || e?.message}`);
        }
      })
      .finally(() => this._partBusy.delete(token));
  },

  /**
   * Called by the window code when the user selects a Talk conversation in the list. A conversation without its
   * history yet loads it now: a listed chat (_lazy), or a room that the start queue has not come to (_preOpened).
   */
  _onSelected(conv) {
    if (this._convs.get(conv._key) !== conv) {
      return;
    }
    const t0 = Date.now();
    const open = this._api?.open || 0; // requests in front of this one
    this._setActive(conv); // first: its requests then skip the background queue
    let load = null;
    let source = "ready";
    if (conv._lazy) {
      conv._lazy = false;
      source = "listed";
      load = this._showHistory(conv, this._historyCount());
    } else if (conv._preOpened && this._rooms.has(conv._token)) {
      source = "start-queue";
      load = this._processRoom(this._rooms.get(conv._token), true); // the queue then skips its history
    }
    Promise.resolve(load)
      .catch(e => console.error("nctalk: history", e))
      .finally(() => diag("open", { source, ms: Date.now() - t0, requestsOpen: open }));
    this._refreshParticipants(conv._token);
  },

  _forgetConv(conv) {
    if (this._convs.get(conv._key) === conv) {
      this._convs.delete(conv._key);
    }
  },

  _routeSeenSet(token) {
    let set = this._routeSeen.get(token);
    if (!set) {
      set = new Set();
      this._routeSeen.set(token, set);
    }
    return set;
  },

  /**
   * Send one message of a room feed to the right conversation.
   * Hidden signals update the message they point to. Thread replies go to the thread conversation,
   * which opens (with its recent history) when a reply arrives. Everything else goes to the room.
   */
  async _route(room, m, extra = {}) {
    const token = room.token;
    const seenSet = this._routeSeenSet(token);
    if (!m?.id || seenSet.has(m.id)) {
      return;
    }
    seenSet.add(m.id);
    if (seenSet.size > SEEN_MAX) {
      seenSet.delete(seenSet.values().next().value);
    }
    if (this.getBool("debugLog")) {
      // Structure only, never message text.
      console.log(
        `nctalk: msg room=${token} id=${m.id} type=${m.messageType} sys=${m.systemMessage || "-"} ` +
          `threadId=${m.threadId} isThread=${!!m.isThread} title=${m.threadTitle ? "yes" : "no"} ` +
          `replies=${m.threadReplies ?? "-"} parent=${m.parent?.id ?? "-"} parentThread=${m.parent?.threadId ?? "-"} ` +
          `-> ${isHidden(m) ? "update" : isThreadReply(m) ? "thread " + m.threadId : "room"}`,
      );
    }

    if (isHidden(m)) {
      if (m.parent?.id) {
        this._applyParent(token, m.parent);
      }
      return;
    }
    if (m.systemMessage && PARTICIPANT_EVENTS.has(m.systemMessage)) {
      this._refreshParticipants(token, true);
    }

    if (isThreadReply(m)) {
      const tid = m.threadId;
      const key = convKey(token, tid);
      let tc = this._convs.get(key);
      if (!tc) {
        tc = this._openConv(room, tid, m.threadTitle);
        await this._loadHistory(room, tc, this._historyCount(), this._state.lastSeen[key] === undefined);
      }
      tc._handleMessage(m, extra);
      this._kickView(tc);
      this._state.lastSeen[key] = Math.max(this._state.lastSeen[key] || 0, m.id);
      const main = this._convs.get(token);
      if (main && m.id > (main._loadedUpTo || 0)) {
        main._bumpReplies(tid, m.threadTitle);
      }
      return;
    }

    let main = this._convs.get(token);
    if (!main) {
      // The room was closed in Thunderbird: open it again with some context.
      main = this._openConv(room);
      await this._loadHistory(room, main, Math.min(this._historyCount(), 20), false);
    }
    main._handleMessage(m, extra);
  },

  _applyParent(token, parent) {
    for (const c of this._convsOf(token)) {
      c._updateFromParent(parent);
    }
  },

  /** Open the thread conversation for a thread start message (context menu "Open thread"). */
  async _openThread(conv, threadId, title) {
    const key = convKey(conv._token, threadId);
    const open = this._convs.get(key);
    if (open) {
      this._focus(open);
      return;
    }
    const room = this._rooms.get(conv._token) || conv._room;
    const tc = this._openConv(room, threadId, title);
    this._focus(tc); // show it at once; the history fills in
    try {
      await this._loadHistory(room, tc, this._historyCount(), this._state.lastSeen[key] === undefined);
    } catch (e) {
      tc._systemLine(`Could not load the thread (${e.message}).`, { error: true });
    }
  },

  /** Page backwards through a room (or thread) until `want` visible messages are found. */
  /** Up to `pages` requests (newest first) until `want` visible messages are there. */
  async _fetchHistory(conv, want, pages = 10) {
    // A thread conversation shows only its own thread, even if the server ignored the threadId filter.
    const isVisible = m => !isHidden(m) && (conv._threadId ? threadOf(m) === conv._threadId : !isThreadReply(m));
    const out = [];
    let before = 0;
    let complete = false;
    for (let page = 0; page < pages; page++) {
      const query = {
        lookIntoFuture: 0,
        limit: HISTORY_PAGE,
        setReadMarker: 0,
        markNotificationsAsRead: 0,
        noStatusUpdate: 1,
      };
      if (before) {
        query.lastKnownMessageId = before;
      }
      if (conv._threadId) {
        query.threadId = conv._threadId;
      }
      const res = await this._api.ocs("GET", `${SPREED1}/chat/${conv._token}`, {
        query,
        signal: this._abort?.signal,
        background: !this._inUse(conv._token),
      });
      const batch = res.status === 304 || !Array.isArray(res.data) ? [] : res.data;
      out.push(...batch);
      if (batch.length < HISTORY_PAGE) {
        complete = true;
        break;
      }
      before = Math.min(...batch.map(m => m.id));
      if (out.filter(isVisible).length >= want) {
        break;
      }
    }
    out.sort((a, b) => a.id - b.id);
    return { all: out, isVisible, complete };
  },

  /**
   * Show the newest `count` visible messages. firstTime: new to Thunderbird, so they are logged.
   * Otherwise they were logged in an earlier session: shown as context only (noLog).
   * History already holds the current state (edits, reactions, deletes): hidden signals are skipped.
   */
  async _loadHistory(room, conv, count, firstTime) {
    // One request: the newest 200 messages (fast at start, with many rooms). "Load older messages" goes further back.
    const { all, isVisible, complete } = await this._fetchHistory(conv, count, 1);
    const seen = this._state.lastSeen[conv._key] ?? 0;
    const pool = firstTime ? all : all.filter(m => m.id <= seen);
    if (complete && pool.filter(isVisible).length <= count) {
      conv._startMark();
    }
    const show = new Set(
      pool
        .filter(isVisible)
        .slice(-count)
        .map(m => m.id),
    );
    for (const m of pool) {
      if (show.has(m.id)) {
        conv._handleMessage(m, { delayed: true, noLog: !firstTime });
      } else {
        conv._markSeen(m.id);
      }
    }
    conv._historyShown = count;
    // Reply counts in this history are current up to here: only later replies may increase them.
    conv._loadedUpTo = Math.max(conv._loadedUpTo || 0, ...all.map(m => m.id), 0);
    if (all.length && firstTime) {
      this._state.lastSeen[conv._key] = Math.max(seen, all[all.length - 1].id);
      this._saveState();
    }
  },

  /** Context menu "Load older messages": rewrite the conversation with 100 more messages. */
  _loadMore(conv) {
    return this._showHistory(conv, Math.min((conv._historyShown || this._historyCount()) + HISTORY_STEP, HISTORY_MAX));
  },

  /** Rewrite the conversation with its newest `count` messages (Load older, and the first open of a listed chat). */
  async _showHistory(conv, count) {
    let result;
    try {
      result = await this._fetchHistory(conv, count);
    } catch (e) {
      conv._systemLine(`Could not load the messages (${e.message}).`, { error: true });
      return;
    }
    const { all, isVisible, complete } = result;
    const visible = all.filter(isVisible);
    conv._clearDisplay();
    if (complete && visible.length <= count) {
      conv._startMark();
    }
    const show = new Set(visible.slice(-count).map(m => m.id));
    for (const m of all) {
      if (show.has(m.id)) {
        conv._handleMessage(m, { delayed: true, noLog: true });
      } else {
        conv._markSeen(m.id);
      }
    }
    conv._historyShown = complete && visible.length <= count ? HISTORY_MAX : count;
    const ui = IMServices.conversations.getUIConversation(conv);
    if (ui) {
      conv._quietDisplay = true;
      try {
        ui.markAsRead(); // old messages, not new ones
      } finally {
        conv._quietDisplay = false;
      }
    }
  },

  /** Fetch all messages of a room after lastSeen (oldest first) and route them. */
  async _fetchNew(room, { timeout = 0, signal } = {}) {
    let since = this._state.lastSeen[room.token] ?? 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await this._api.ocs("GET", `${SPREED1}/chat/${room.token}`, {
        query: {
          lookIntoFuture: 1,
          lastKnownMessageId: since,
          limit: PAGE,
          timeout: page === 0 ? timeout : 0,
          setReadMarker: 0,
          markNotificationsAsRead: 0,
          noStatusUpdate: 1,
        },
        signal: signal || this._abort?.signal,
        background: !this._inUse(room.token),
      });
      if (res.status === 304 || !Array.isArray(res.data) || !res.data.length) {
        break;
      }
      const msgs = res.data.slice().sort((a, b) => a.id - b.id);
      const now = Date.now();
      for (const m of msgs) {
        await this._route(room, m, { delayed: now - m.timestamp * 1000 > 120000 });
      }
      since = Math.max(since, msgs[msgs.length - 1].id);
      this._state.lastSeen[room.token] = since;
      this._saveState();
      if (msgs.length < PAGE) {
        break;
      }
      if (page === MAX_PAGES - 1) {
        this._convs
          .get(room.token)
          ?._systemLine("More new messages exist. Open Talk in the browser for the full history.");
      }
    }
  },

  _historyCount() {
    return Math.min(Math.max(this.getInt("historyCount") || 100, 1), HISTORY_MAX);
  },

  /**
   * Check every open room for new messages, edits, deletes and reactions.
   * Talk does not update the room list for edits, deletes and reactions (shouldSkipLastMessageUpdate),
   * so each open room is asked directly. timeout=0: one quick check, answered from Talk's cache
   * when nothing changed. The long-polled room is skipped.
   */
  /**
   * all: every open room. Otherwise only the rooms that changed and were not fetched already in this tick.
   * first: rooms to check before the others (a push named them).
   */
  async _catchUpAll({ all = true, first = new Set() } = {}) {
    const tokens = new Set();
    for (const c of this._convs.values()) {
      // Listed chats without history (_lazy) get their news from the room list, not from the catch-up.
      if (!c._gone && !c._lazy && (all || (this._changed?.has(c._token) && !this._fetched?.has(c._token)))) {
        tokens.add(c._token);
      }
    }
    const now = Date.now();
    this._lobby ||= new Map(); // token -> time of the next try (HTTP 412: lobby closed for you)
    const queue = [...tokens].filter(t => !this._isLongPolled(t) && this._rooms.has(t) && !(this._lobby.get(t) > now));
    queue.sort((a, b) => first.has(b) - first.has(a));
    let firstError = null;
    const worker = async () => {
      while (queue.length && !this._stopped && !firstError) {
        const token = queue.shift();
        try {
          await this._fetchNew(this._rooms.get(token), { timeout: 0 });
        } catch (e) {
          if (e instanceof TalkError && e.status === 412) {
            // Talk answers 412 while the conversation's lobby is closed to you. Try again in 5 minutes, warn once.
            if (!this._lobby.has(token)) {
              this.LOG(`catch-up ${token}: lobby closed (HTTP 412), next try in 5 min`);
              const c = [...this._convs.values()].find(x => x._token === token && !x._threadId);
              c?._systemLine("The lobby of this conversation is closed. New messages show when a moderator opens it.");
            }
            this._lobby.set(token, Date.now() + 5 * 60 * 1000);
          } else if (e instanceof TalkError && e.kind === "client") {
            this.WARN(`catch-up ${token}: HTTP ${e.status}`);
          } else {
            firstError = e;
          }
        }
      }
    };
    const count = queue.length;
    await Promise.all(Array.from({ length: Math.min(CATCHUP_PARALLEL, count) }, worker));
    if (firstError) {
      throw firstError;
    }
    return count;
  },

  /** The conversation the user works in gets a long poll: new messages, edits and reactions appear at once. */
  _setActive(conv) {
    if (this._stopped || !this.connected) {
      return;
    }
    if (this._activeConv?._token !== conv._token) {
      this._lpAbort?.abort(); // the loop continues with the new room
    }
    this._activeConv = conv;
    this._activeAt = Date.now();
    if (!this._lpRunning) {
      this._lpRunning = true;
      this._longPollLoop()
        .catch(e => console.error("nctalk: long poll", e))
        .finally(() => {
          this._lpRunning = false;
        });
    }
  },

  async _longPollLoop() {
    while (!this._stopped) {
      const conv = this._activeConv;
      if (!conv || this._convs.get(conv._key) !== conv || Date.now() - this._activeAt > ACTIVE_MS) {
        return;
      }
      const room = this._rooms.get(conv._token);
      const outer = this._abort?.signal;
      if (!room || !outer || outer.aborted) {
        return;
      }
      const ctl = new AbortController();
      this._lpAbort = ctl;
      const onAbort = () => ctl.abort();
      outer.addEventListener("abort", onAbort, { once: true });
      try {
        await this._fetchNew(room, { timeout: 30, signal: ctl.signal });
      } catch (e) {
        if (e?.name === "AbortError") {
          continue; // room switched, or account stopped (loop condition)
        }
        if (e instanceof TalkError && e.kind === "auth") {
          this._fail(e);
          return;
        }
        this.WARN(`long poll ${conv._token}: ${e?.status || e?.message}`);
        await sleep(10000);
      } finally {
        outer.removeEventListener("abort", onAbort);
      }
    }
  },

  /** Id of the last message read in this room (Talk's read marker, or the last one this add-on sent). */
  _readUpTo(token) {
    return Math.max(Number(this._rooms.get(token)?.lastReadMessage) || 0, this._readSent.get(token) || 0);
  },

  async _sendReadMarker(token, id) {
    const sent = this._readSent.get(token) ?? this._rooms.get(token)?.lastReadMessage ?? 0;
    if (!this.connected || !this._api || !id || id <= sent) {
      return;
    }
    try {
      await this._api.ocs("POST", `${SPREED1}/chat/${token}/read`, { body: { lastReadMessage: id } });
      this._readSent.set(token, id);
    } catch (e) {
      this.WARN(`read marker ${token}: ${e.status || e.message}`);
    }
  },

  // --- outgoing: every write action passes _guard() ---

  /** @returns {string|null} reason to refuse, or null if allowed */
  _guard(conv) {
    if (!this.connected || !this._api) {
      return "not connected.";
    }
    if (this._convs.get(conv._key) !== conv) {
      return "this conversation was closed. Open it again from the list.";
    }
    const room = this._rooms.get(conv._token);
    if (!room || conv._gone) {
      return "you are no longer a member of this conversation.";
    }
    if (conv._threadGone) {
      return "this thread no longer exists. Write in the main conversation.";
    }
    if (!TOKEN_RE.test(conv._token)) {
      return "invalid conversation.";
    }
    if (this.getString("sendMode") !== "all" && room.type !== T.NOTE_TO_SELF) {
      return 'sending is limited to "Note to self" (account setting "Sending").';
    }
    if (room.readOnly) {
      return "the conversation is read-only.";
    }
    return null;
  },

  /** An account option that the build can set for the organisation (talkConfig): then the build value wins. */
  _setting(name) {
    return settingValue(name, this.getString(name));
  },

  _quickReactions() {
    return (this.getString("quickReactions") || "").split(/\s+/).filter(Boolean).slice(0, 10);
  },

  _confirm(conv, room, title, reasons, text) {
    const win = Services.wm.getMostRecentWindow("mail:3pane");
    const lines = String(text || "").split("\n");
    let preview = lines.slice(0, 6).join("\n");
    if (preview.length > 400) {
      preview = preview.slice(0, 400);
    }
    if (preview.length < String(text || "").length) {
      preview += "\n…";
    }
    const body =
      `Conversation: ${conv.title} (${typeName(room.type)})\n\n` +
      reasons.join("\n") +
      (text ? `\n\n────────\n${preview}` : "");
    const P = Services.prompt;
    const flags =
      P.BUTTON_POS_0 * P.BUTTON_TITLE_IS_STRING + P.BUTTON_POS_1 * P.BUTTON_TITLE_CANCEL + P.BUTTON_POS_1_DEFAULT;
    return P.confirmEx(win, title, body, flags, title.split(" ")[0], null, null, null, {}) === 0;
  },

  /** The other conversation whose message is part of `text`, or null. Rooms of the same token count as one. */
  _foreignSource(conv, text) {
    const key = fmt.matchKey(text);
    if (!key) {
      return null;
    }
    for (const c of this._convs.values()) {
      if (c._token !== conv._token && c._contains(key)) {
        return c;
      }
    }
    return null;
  },

  async _send(conv, text, action) {
    const refuse = why => conv._systemLine("Not sent: " + why, { error: true });
    const blocked = this._guard(conv);
    if (blocked) {
      return refuse(blocked);
    }
    if (action) {
      return refuse("/me is not supported by Talk.");
    }
    if (/^\/(?!\/)/.test(text)) {
      return refuse("a text that starts with / is a Talk command. Start with // to send a slash.");
    }
    if (text.startsWith("//")) {
      text = text.slice(1);
    }
    // :tada: -> 🎉 (gemoji aliases, not inside code). The server echo shows the result in the conversation.
    text = fmt.expandShortcodes(text, this._shortcodes);
    if (!this._checkOutgoing(conv, text, "Send this message?")) {
      return refuse("cancelled.");
    }
    this._setActive(conv);
    const replyTo = conv._replyId();
    const referenceId = randomReferenceId();
    conv._showPending(text, referenceId, replyTo); // at once, with a "sending" mark; the server's copy replaces it
    text = mentionText(text, conv._takeMentions()); // "@Name" of a person you picked: @"id" (talkMentions)
    if (await this._post(conv, text, referenceId, replyTo)) {
      conv._clearReply(replyTo || undefined);
    }
  },

  /**
   * The checks every outgoing text runs (message, or caption of files): long text, secrets, public room,
   * text from another conversation. Asks with Cancel as default when one applies. Call _guard() first.
   *
   * @returns {boolean} true: go ahead
   */
  _checkOutgoing(conv, text, title, extraReasons = []) {
    const room = this._rooms.get(conv._token) || conv._room;
    const reasons = [...extraReasons];
    if (fmt.isLong(text)) {
      reasons.push(`The message is long (${text.split("\n").length} lines, ${text.length} characters).`);
    }
    if (fmt.looksSecret(text)) {
      reasons.push("The message looks like it contains a password, key or token.");
    }
    if (room.type === T.PUBLIC && !this._confirmedRooms.has(conv._token)) {
      reasons.push("This conversation is public: anyone with the link can read it.");
    }
    const source = text && this._foreignSource(conv, text);
    if (source) {
      reasons.push(`The text contains a message from «${source.title}». Check that it belongs in this conversation.`);
    }
    if (reasons.length && !this._confirm(conv, room, title, reasons, text)) {
      return false;
    }
    if (room.type === T.PUBLIC) {
      this._confirmedRooms.add(conv._token);
    }
    return true;
  },

  // --- attachments: a private folder of yours, never Talk/ (that folder can be shared) ---

  /** @returns {Promise<boolean>} true when Talk accepted the message */
  async _post(conv, text, referenceId, replyTo = 0) {
    try {
      const body = { message: text, referenceId };
      if (conv._threadId) {
        body.threadId = conv._threadId;
      }
      if (replyTo && conv._cache.has(replyTo)) {
        body.replyTo = replyTo; // a message of this conversation only (see _setReply)
      }
      const res = await this._api.ocs("POST", `${SPREED1}/chat/${conv._token}`, { body });
      this.LOG(`sent ${conv._token} id ${res.data?.id}`);
      if (conv._threadId && res.data?.id && threadOf(res.data) !== conv._threadId) {
        // Talk posts into the main conversation when the thread no longer exists (same room, same people).
        conv._threadGone = true;
        conv._systemLine(
          "Posted in the main conversation: this thread no longer exists. Nothing more can be sent here.",
          {
            error: true,
          },
        );
      }
      if (res.data?.id) {
        await this._route(this._rooms.get(conv._token) || conv._room, res.data);
      }
      conv._dropPending(referenceId); // also when Talk posted it elsewhere (thread gone) or the copy was seen before
      return true;
    } catch (e) {
      conv._pendingState(referenceId, "failed");
      this.WARN(`send ${conv._token}: ${e.status || e.message}`);
      conv.writeMessage(SYSTEM_WHO, fmt.escapeHTML(`Not sent (${e.message}). Right-click this line to retry.`), {
        system: true,
        error: true,
        noLog: true,
        _retry: { text, referenceId, replyTo },
      });
      return false;
    }
  },

  async _retry(conv, r) {
    const blocked = this._guard(conv);
    if (blocked) {
      conv._systemLine("Not sent: " + blocked, { error: true });
      return;
    }
    // After a timeout the first attempt may have arrived: look for its referenceId first.
    try {
      const res = await this._api.ocs("GET", `${SPREED1}/chat/${conv._token}`, {
        query: { lookIntoFuture: 0, limit: 30, setReadMarker: 0, markNotificationsAsRead: 0, noStatusUpdate: 1 },
      });
      const found = (res.data || []).find(m => m.referenceId === r.referenceId);
      if (found) {
        await this._route(this._rooms.get(conv._token) || conv._room, found);
        conv._dropPending(r.referenceId);
        conv._systemLine("The message was already delivered. It was not sent again.");
        return;
      }
    } catch (e) {
      conv._systemLine("Not sent: cannot check whether the first attempt arrived.", { error: true });
      return;
    }
    conv._pendingState(r.referenceId, "sending");
    if (await this._post(conv, r.text, r.referenceId, r.replyTo || 0)) {
      conv._clearReply(r.replyTo || undefined);
    }
  },

  async _react(conv, id, emoji, remove) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv._systemLine("Reaction not sent: " + blocked, { error: true });
      return;
    }
    try {
      const path = `${SPREED1}/reaction/${conv._token}/${id}`;
      const res = remove
        ? await this._api.ocs("DELETE", path, { query: { reaction: emoji } })
        : await this._api.ocs("POST", path, { body: { reaction: emoji } });
      const counts = {};
      const self = [];
      for (const [e, actors] of Object.entries(res.data || {})) {
        counts[e] = Array.isArray(actors) ? actors.length : 0;
        if (Array.isArray(actors) && actors.some(a => a.actorType === "users" && sameId(a.actorId, this._myId))) {
          self.push(e);
        }
        this._keepReactors(conv._token, id, e, actors);
      }
      for (const c of this._convsOf(conv._token)) {
        c._setReactions(id, counts, self);
      }
    } catch (e) {
      this.WARN(`reaction ${conv._token}/${id}: ${e.status || e.message}`);
      conv._systemLine(`Reaction failed (${e.message}).`, { error: true });
    }
  },

  /** Keep the people who reacted with one emoji: the cache entry is valid while their count stays the same. */
  _keepReactors(token, id, emoji, actors) {
    if (!Array.isArray(actors)) {
      return;
    }
    this._reactors ||= new Map();
    const key = `${token}/${id}/${emoji}`;
    this._reactors.delete(key);
    this._reactors.set(
      key,
      actors.filter(a => a && typeof a === "object"),
    );
    if (this._reactors.size > REACTORS_MAX) {
      this._reactors.delete(this._reactors.keys().next().value);
    }
  },

  /**
   * The people who reacted to message id with emoji: [{actorType, actorId, actorDisplayName}]. n: the count that the
   * pill shows. A cached list with this count is used; else the server is asked.
   */
  async reactorsOf(conv, id, emoji, n) {
    const key = `${conv._token}/${id}/${emoji}`;
    const known = this._reactors?.get(key);
    if (known && known.length === n) {
      return known;
    }
    if (this._guard(conv) || !(Number.isSafeInteger(id) && id > 0)) {
      return [];
    }
    try {
      const res = await this._api.ocs("GET", `${SPREED1}/reaction/${conv._token}/${id}`, {
        query: { reaction: emoji },
        signal: this._abort?.signal,
        background: true,
      });
      const actors = res.data?.[emoji];
      this._keepReactors(conv._token, id, emoji, actors);
      return this._reactors?.get(key) || [];
    } catch (e) {
      if (e?.name !== "AbortError") {
        this.WARN(`reactors ${conv._token}/${id}: ${e.status || e.message}`);
      }
      return [];
    }
  },

  /**
   * Talk's rules for an edit: your own message with a text, at most 24 hours old (Note to self: any age, if the
   * server has the feature).
   */
  _canEdit(conv, entry) {
    const room = this._rooms.get(conv._token) || conv._room;
    const age = Date.now() / 1000 - (entry.props.time || 0);
    const noLimit = room?.type === T.NOTE_TO_SELF && this._features?.has("edit-messages-note-to-self");
    return (
      !!entry.props._own &&
      !!this._features?.has("edit-messages") &&
      (age < EDIT_MAX_AGE_S || noLimit) &&
      editDraft(entry.raw, entry.params) !== null
    );
  },

  /**
   * Save the edit of message `id` with the text of the input box (mentions: the people in it, see editDraft).
   *
   * @returns {Promise<boolean>} true when the edit is done (saved, or no change)
   */
  async _editMessage(conv, id, newText, mentions = []) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv._systemLine("Not edited: " + blocked, { error: true });
      return false;
    }
    const entry = conv._cache.get(id);
    if (!entry) {
      return false;
    }
    const typed = String(newText ?? "").trim();
    if (!typed) {
      return false;
    }
    if (typed === editDraft(entry.raw, entry.params)?.text.trim()) {
      return true; // no change
    }
    const text = mentionText(typed, mentions);
    const room = this._rooms.get(conv._token) || conv._room;
    const reasons = [];
    if (fmt.looksSecret(text)) {
      reasons.push("The new text looks like it contains a password, key or token.");
    }
    const source = this._foreignSource(conv, text);
    if (source) {
      reasons.push(
        `The new text contains a message from «${source.title}». Check that it belongs in this conversation.`,
      );
    }
    if (reasons.length && !this._confirm(conv, room, "Save this edit?", reasons, text)) {
      return false;
    }
    try {
      const res = await this._api.ocs("PUT", `${SPREED1}/chat/${conv._token}/${id}`, { body: { message: text } });
      if (res.data?.parent) {
        this._applyParent(conv._token, res.data.parent);
      }
      return true;
    } catch (e) {
      this.WARN(`edit ${conv._token}/${id}: ${e.status || e.message}`);
      conv._systemLine(`Not edited: ${editRefusal(e)}`, { error: true });
      return false;
    }
  },

  async _deleteMessage(conv, id) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv._systemLine("Not deleted: " + blocked, { error: true });
      return;
    }
    const room = this._rooms.get(conv._token) || conv._room;
    if (!this._confirm(conv, room, "Delete this message for everyone?", ["This cannot be undone."], "")) {
      return;
    }
    try {
      const res = await this._api.ocs("DELETE", `${SPREED1}/chat/${conv._token}/${id}`);
      if (res.data?.parent) {
        this._applyParent(conv._token, res.data.parent);
      }
    } catch (e) {
      conv._systemLine(`Delete failed (${e.message}).`, { error: true });
    }
  },

  // --- images, GIF and sticker library ---

  // --- starting chats: Join Chat dialog, contacts ---

  chatRoomFields: {
    target: { label: "Conversation or person", required: true },
  },

  get canJoinChat() {
    return true;
  },

  _window() {
    return Services.wm.getMostRecentWindow("mail:3pane");
  },

  _alert(title, text) {
    Services.prompt.alert(this._window(), title, text);
  },

  /** Yes/No question with "Cancel" as the default button. */
  _ask(title, text, yesLabel) {
    const P = Services.prompt;
    const flags =
      P.BUTTON_POS_0 * P.BUTTON_TITLE_IS_STRING + P.BUTTON_POS_1 * P.BUTTON_TITLE_CANCEL + P.BUTTON_POS_1_DEFAULT;
    return P.confirmEx(this._window(), title, text, flags, yesLabel, null, null, null, {}) === 0;
  },

  _focus(conv) {
    try {
      // Thunderbird's focusConversation looks up the list item by the id of the UI conversation, not of ours.
      const ui = IMServices.conversations.getUIConversation(conv);
      const win = this._window();
      if (ui) {
        win?.document.getElementById("tabmail")?.openTab("chat", { convType: "focus", conv: ui });
      }
    } catch (e) {
      this.WARN(`focus: ${e.message}`);
    }
  },

  /** The open view of a conversation (chat-conversation element), or null. */
  _viewOf(conv) {
    try {
      const ui = IMServices.conversations.getUIConversation(conv);
      const doc = this._window()?.document;
      return (ui && doc?.getElementById("conversationsGroup")?.contactsById?.[ui.id]?.convView) || null;
    } catch (e) {
      return null;
    }
  },

  /**
   * A message was written into a conversation that is on screen: make sure the view shows it. Thunderbird only
   * displays queued messages while the view is "loaded" and its browser is active. A thread opened by the add-on
   * could stay in a state where new messages wait until you leave the conversation and come back.
   */
  _kickView(conv) {
    setTimeout(() => {
      const view = this._viewOf(conv);
      const b = view?.convBrowser;
      if (!view || !b || view.hidden) {
        return;
      }
      const state = {
        thread: !!conv._threadId,
        loaded: !!view.loaded,
        active: !!b.browsingContext?.isActive,
        pending: b._pendingMessages?.length || 0,
        displaying: !!b._messageDisplayPending,
      };
      diag("view-state", state);
      try {
        if (!view.loaded && b.contentDocument?.readyState === "complete" && b._conv) {
          Services.obs.removeObserver(view.observer, "conversation-loaded");
          view._showFirstMessages();
        } else if (state.pending && !state.active) {
          b.isActive = true;
        }
      } catch (e) {
        this.WARN(`view: ${e.message}`);
      }
    }, 400);
  },

  _roomLabel(room) {
    return fmt.cleanRoomName(room.displayName || room.name);
  },

  /** Open (or show) the conversation of a known room. Opening never sends anything. */
  async _openRoom(room) {
    let conv = this._convs.get(room.token);
    if (!conv) {
      conv = this._openConv(room);
      const firstTime = this._state.lastSeen[room.token] === undefined;
      if (lastIdOf(room)) {
        await this._loadHistory(room, conv, this._historyCount(), firstTime);
      } else if (firstTime) {
        this._state.lastSeen[room.token] = 0;
        this._saveState();
      }
    }
    this._focus(conv);
    return conv;
  },

  joinChat(components) {
    const query = String(components.getValue("target") || "").trim();
    if (query) {
      this._joinChat(query).catch(e => {
        this.WARN(`join chat: ${e?.status || e?.message}`);
        this._alert("Join Chat", `Could not open the conversation (${e?.message || "error"}).`);
      });
    }
    return null;
  },

  /**
   * Suggestions for the Join Chat field (see talkUi): rooms by name, then people from the Nextcloud user search.
   * `fill` is the field text that _joinChat() resolves without a question: "Name <#token>" or "Name <@userid>".
   */
  async _suggest(query) {
    const q = String(query || "")
      .trim()
      .toLowerCase();
    if (q.length < 2 || !this.connected) {
      return [];
    }
    const rooms = [...this._rooms.values()]
      .filter(r => r.type !== T.CHANGELOG || this.getBool("showChangelog"))
      .filter(
        r =>
          this._roomLabel(r).toLowerCase().includes(q) ||
          (isOneToOne(r.type) && String(r.name).toLowerCase().includes(q)),
      )
      .sort((a, b) => {
        const sa = this._roomLabel(a).toLowerCase().startsWith(q) ? 0 : 1;
        const sb = this._roomLabel(b).toLowerCase().startsWith(q) ? 0 : 1;
        return sa - sb || (b.lastActivity || 0) - (a.lastActivity || 0);
      })
      .slice(0, 8);
    const out = rooms.map(r => ({
      label: this._roomLabel(r),
      detail: typeName(r.type),
      fill: `${this._roomLabel(r)} <#${r.token}>`,
    }));
    for (const u of await this._searchUsers(query)) {
      const direct = [...this._rooms.values()].find(r => r.type === T.ONE_TO_ONE && sameId(r.name, u.id));
      if (direct) {
        if (!rooms.includes(direct)) {
          out.push({
            label: this._roomLabel(direct),
            detail: "one-to-one",
            fill: `${this._roomLabel(direct)} <#${direct.token}>`,
          });
        }
      } else {
        out.push({ label: u.label, detail: "person · new conversation", fill: `${u.label} <@${u.id}>` });
      }
    }
    return out.slice(0, 12);
  },

  async _joinChat(query) {
    if (!this.connected) {
      this._alert("Join Chat", "The Talk account is not connected.");
      return;
    }
    // A pick from the suggestions: "Name <#token>" or "Name <@userid>".
    const picked = /^(.*?)\s*<([#@])([^<>]+)>\s*$/.exec(query);
    if (picked) {
      const [, label, kind, id] = picked;
      if (kind === "#") {
        const room = this._rooms.get(id);
        if (!room) {
          this._alert("Join Chat", `The conversation «${label}» is not available.`);
          return;
        }
        await this._openRoom(room);
      } else {
        await this._startDirect(id, label || id);
      }
      return;
    }
    const q = query.toLowerCase();
    const rooms = [...this._rooms.values()].filter(r => r.type !== T.CHANGELOG || this.getBool("showChangelog"));
    let found = rooms.filter(
      r => this._roomLabel(r).toLowerCase() === q || (isOneToOne(r.type) && sameId(r.name, query)),
    );
    const exact = found.length > 0;
    if (!exact) {
      found = rooms.filter(r => this._roomLabel(r).toLowerCase().includes(q));
    }
    const choices = found.map(r => ({ room: r, label: `${this._roomLabel(r)} (${typeName(r.type)})` }));
    if (!exact) {
      for (const u of await this._searchUsers(query)) {
        const direct = rooms.find(r => r.type === T.ONE_TO_ONE && sameId(r.name, u.id));
        if (direct) {
          if (!choices.some(c => c.room === direct)) {
            choices.push({ room: direct, label: `${this._roomLabel(direct)} (one-to-one)` });
          }
        } else {
          choices.push({ user: u, label: `${u.label} (person: new one-to-one conversation)` });
        }
      }
    }
    if (!choices.length) {
      this._alert("Join Chat", `No conversation or person found for «${query}».`);
      return;
    }
    let pick = choices[0];
    if (choices.length > 1) {
      const sel = {};
      if (
        !Services.prompt.select(
          this._window(),
          "Join Chat",
          "Select the conversation:",
          choices.map(c => c.label),
          sel,
        )
      ) {
        return;
      }
      pick = choices[sel.value];
    }
    if (pick.room) {
      await this._openRoom(pick.room);
    } else {
      await this._startDirect(pick.user.id, pick.user.label);
    }
  },

  /** Nextcloud user search (the same search Talk web uses for "new conversation"). */
  async _searchUsers(query) {
    try {
      const res = await this._api.ocs("GET", "/ocs/v2.php/core/autocomplete/get", {
        query: { search: query, itemType: "call", itemId: "new", "shareTypes[]": 0, limit: 10 },
        signal: this._abort?.signal,
      });
      return (Array.isArray(res.data) ? res.data : [])
        .filter(u => u && u.source === "users" && u.id && !sameId(u.id, this._myId))
        .map(u => ({ id: String(u.id), label: String(u.label || u.id) }));
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        return [];
      }
      throw e;
    }
  },

  /**
   * Open the one-to-one room with a person. Creates it on the server when there is none, never in safe mode. Creating a room sends no message, but the other person sees the new conversation in Talk.
   */
  async _startDirect(userId, label) {
    const existing = [...this._rooms.values()].find(r => r.type === T.ONE_TO_ONE && sameId(r.name, userId));
    if (existing) {
      return this._openRoom(existing);
    }
    if (this.getString("sendMode") !== "all") {
      this._alert(
        "Start a conversation",
        `Not created: the account setting "Sending" is "Note to self only".\nA new conversation with ${label} is not possible in this mode.`,
      );
      return null;
    }
    // No question: you picked the person. Creating the room sends no message.
    const res = await this._api.ocs("POST", `${SPREED4}/room`, { body: { roomType: T.ONE_TO_ONE, invite: userId } });
    const room = res.data;
    if (!room || !TOKEN_RE.test(String(room.token))) {
      throw new TalkError("client", 0, "unexpected answer from the server");
    }
    this._rooms.set(room.token, room);
    this.LOG(`one-to-one room ${room.token} opened`);
    return this._openRoom(room);
  },

  /** Talk can mark rooms as favourites (POST/DELETE room/{token}/favorite). */
  canFavorite() {
    return !!this.connected && !!this._api && !!this._features?.has("favorites");
  },

  /**
   * Add a room to your favourites or remove it. The list moves the room at once. If the server refuses, the room
   * goes back and its conversation tells why.
   */
  async _setFavorite(token, on) {
    const room = this._rooms.get(token);
    if (!room || !TOKEN_RE.test(String(token)) || !this.canFavorite() || !!room.isFavorite === !!on) {
      return false;
    }
    const apply = value => {
      const next = { ...this._rooms.get(token), isFavorite: value };
      this._rooms.set(token, next);
      for (const c of this._convsOf(token)) {
        c._applyRoom(next);
      }
    };
    apply(!!on);
    try {
      await this._api.ocs(on ? "POST" : "DELETE", `${SPREED4}/room/${token}/favorite`);
      return true;
    } catch (e) {
      this.WARN(`favorite ${token}: HTTP ${e?.status || e?.message}`);
      apply(!on);
      const what = on ? "Not added to favourites" : "Not removed from favourites";
      this._convs.get(token)?._systemLine(`${what}: ${e?.message || "error"}.`, { error: true });
      return false;
    }
  },

  /** The one-to-one room with a person, or undefined. */
  _directRoomOf(userId) {
    return [...this._rooms.values()].find(r => r.type === T.ONE_TO_ONE && sameId(r.name, userId));
  },

  /**
   * Participants pane: add your one-to-one chat with a person to your favourites, or remove it. A missing room is
   * created first (never in "Note to self only" mode), and listed without a switch to it.
   */
  async _favoritePerson(userId, label, on) {
    if (!userId || sameId(userId, this._myId) || !this.canFavorite()) {
      return false;
    }
    let room = this._directRoomOf(userId);
    if (!room) {
      if (!on) {
        return false;
      }
      if (this.getString("sendMode") !== "all") {
        this._alert(
          "Favourites",
          `Not added: the account setting "Sending" is "Note to self only".\nA new conversation with ${label} is not possible in this mode.`,
        );
        return false;
      }
      const res = await this._api.ocs("POST", `${SPREED4}/room`, { body: { roomType: T.ONE_TO_ONE, invite: userId } });
      room = res.data;
      if (!room || !TOKEN_RE.test(String(room.token))) {
        throw new TalkError("client", 0, "unexpected answer from the server");
      }
      this._rooms.set(room.token, room);
      this.LOG(`one-to-one room ${room.token} opened`);
    }
    if (!this._convs.has(room.token)) {
      this._openConv(room)._lazy = true; // its history loads when you open it
    }
    return this._setFavorite(room.token, on);
  },

  /** Contacts: double-click on a Talk contact. Must return at once: a new room is created in the background. */
  createConversation(userName) {
    const name = String(userName || "").trim();
    if (!name || !this.connected || sameId(name, this._myId)) {
      return null;
    }
    const room = [...this._rooms.values()].find(r => r.type === T.ONE_TO_ONE && sameId(r.name, name));
    if (room) {
      let conv = this._convs.get(room.token);
      if (!conv) {
        conv = this._openConv(room);
        const firstTime = this._state.lastSeen[room.token] === undefined;
        if (lastIdOf(room)) {
          this._loadHistory(room, conv, this._historyCount(), firstTime).catch(e =>
            this.WARN(`history: ${e?.message}`),
          );
        }
      }
      return conv;
    }
    this._startDirect(name, this._buddies.get(this.normalize(name))?.displayName || name).catch(e => {
      this.WARN(`start conversation: ${e?.status || e?.message}`);
      this._alert("Start a conversation", `Could not start the conversation (${e?.message || "error"}).`);
    });
    return null;
  },

  loadBuddy(aBuddy, aTag) {
    const b = new TalkBuddy(this, aBuddy, aTag);
    this._buddies.set(b.normalizedName, b);
    return b;
  },

  /** "Add contact" in Thunderbird: local only. A room is created only when a chat is started (with a question). */
  addBuddy(aTag, aName) {
    const name = String(aName || "").trim();
    if (!name || sameId(name, this._myId) || this._buddies.has(this.normalize(name))) {
      return;
    }
    const b = new TalkBuddy(this, null, aTag, name);
    IMServices.contacts.accountBuddyAdded(b);
    this._buddies.set(b.normalizedName, b);
  },

  /**
   * A contact stored by Thunderbird, loaded before this add-on registered the protocol, is a placeholder
   * ("unknown protocol"). Replace it with a TalkBuddy so status and double-click work.
   */
  _adoptBuddy(userId) {
    try {
      const ab = IMServices.contacts.getAccountBuddyByNameAndAccount(this.normalize(userId), this.imAccount);
      if (!ab) {
        return null;
      }
      const real = ab.wrappedJSObject || ab;
      if (real instanceof TalkBuddy) {
        this._buddies.set(real.normalizedName, real);
        return real;
      }
      const buddy = real.buddy;
      const list = buddy?._accounts;
      const i = Array.isArray(list) ? list.indexOf(real) : -1;
      if (i < 0) {
        return null;
      }
      const tb = new TalkBuddy(this, buddy, real.tag);
      list[i] = tb;
      if (buddy._preferredAccount === real) {
        buddy._preferredAccount = tb;
      }
      this._buddies.set(tb.normalizedName, tb);
      return tb;
    } catch (e) {
      this.WARN(`contact ${userId}: ${e.message}`);
      return null;
    }
  },

  /**
   * Every one-to-one partner is a contact, with the Talk user status. With the option "List every one-to-one
   * chat under Direct messages" (default), the partners are under Direct messages instead: the contacts that
   * this add-on made for them are removed from Thunderbird's contact list (Thunderbird only, the Talk rooms stay).
   */
  _syncBuddies(rooms) {
    const direct = this.getBool("allDirect") !== false;
    for (const room of rooms) {
      if (room.type !== T.ONE_TO_ONE || !room.name) {
        continue;
      }
      try {
        const norm = this.normalize(room.name);
        if (direct) {
          const old = this._buddies.get(norm) || this._adoptBuddy(room.name);
          if (old) {
            this._buddies.delete(norm);
            old.remove();
          }
          continue;
        }
        let b = this._buddies.get(norm) || this._adoptBuddy(room.name);
        if (!b) {
          b = new TalkBuddy(this, null, IMServices.tags.defaultTag, room.name);
          IMServices.contacts.accountBuddyAdded(b);
          this._buddies.set(norm, b);
        }
        const shown = fmt.stripBidi(room.displayName);
        if (shown && b.serverAlias !== shown) {
          b.serverAlias = shown;
        }
        const st = Ci.imIStatusInfo[STATUS_MAP[room.status] || "STATUS_OFFLINE"];
        b.setStatus(st, room.statusMessage || "");
      } catch (e) {
        this.WARN(`contact sync: ${e.message}`);
      }
    }
  },
};

// Attachments and the sticker library (talkFiles), avatars and images (talkAvatars), meetings (talkEvents).
Object.assign(
  TalkAccount.prototype,
  FileMethods,
  EmojiMethods,
  StickerMethods,
  GifMethods,
  AvatarMethods,
  StatusMethods,
  MentionMethods,
  PushMethods,
  CallMethods,
  EventMethods,
);
