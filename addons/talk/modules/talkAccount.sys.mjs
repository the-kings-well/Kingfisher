/*
 * Nextcloud Talk account, conversation and message for Thunderbird's chat core.
 *
 * Sync: TalkSync (core/talkSync.mjs) polls Talk and gives its events to the conversations here. All messages of a
 * room arrive in one feed: _route() sends thread replies to a thread conversation ("Room › 🧵 Title") and the rest
 * to the room. Closing a conversation never leaves the room.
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
import { ROOM_TYPE, TOKEN_RE, TalkError, normalizeServer, randomReferenceId } from "../core/talkApi.mjs";
import { TalkClient } from "../core/talkClient.mjs";
import { consoleSink, platform } from "./platformChrome.sys.mjs";
import { Logger } from "../core/talkLog.mjs";
import { settingValue } from "./talkConfig.sys.mjs";
import { StatusService } from "../core/talkStatus.mjs";
import { ATTACH_MAX, FileService, libraryFolderOf, safeFileName } from "../core/talkFiles.mjs";
import { EmojiService } from "../core/talkCustomEmoji.mjs";
import { GifService } from "../core/talkGifs.mjs";
import { IMAGE_TYPES, ImageService } from "../core/talkImages.mjs";
import { MentionService, editDraft, mentionText } from "../core/talkMentions.mjs";
import { PushService } from "../core/talkPush.mjs";
import { CallService } from "./talkCall.sys.mjs";
import { EventService } from "../core/talkEvents.mjs";
import { TalkSync, isHidden, isOneToOne, isThreadReply, lastIdOf, sameId, threadOf } from "../core/talkSync.mjs";
export { folderPrivacy, safeFileName } from "../core/talkFiles.mjs";
import * as fmt from "../core/talkFormat.mjs";
import { loadEmoji } from "../core/talkEmojiData.mjs";
import { diag } from "./talkDiag.sys.mjs";

const T = ROOM_TYPE;
const STATE_PREF = "nctalkState";
const CACHE_MAX = 500;
// true while the add-on's message style shows reactions as pills on the bubble (talkUi). Then the message text
// does not repeat them. Without it (for example the default style) they stay a line in the text.
let inlineReactions = false;
export function setInlineReactions(on) {
  inlineReactions = !!on;
}
const SEEN_MAX = 3000; // message ids that a conversation keeps as seen
const HISTORY_STEP = 100;
const HISTORY_MAX = 1000;
const SYSTEM_WHO = "Talk";
const ACTIVE_MS = 10 * 60 * 1000; // a conversation stays "active" (long-polled) this long after use
const ACTIVE_NOTE_MS = 30 * 1000;
const EDIT_MAX_AGE_S = 24 * 3600; // Talk refuses edits of older messages
const PENDING_PICTURE_MS = 60 * 1000; // a picture on its way: its local copy goes when the server's copy is not seen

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

const typeName = type =>
  ({ 1: "one-to-one", 2: "group", 3: "public", 4: "Talk updates", 5: "former one-to-one", 6: "note to self" })[type] ||
  "conversation";
const convKey = (token, threadId) => (threadId ? `${token}/${threadId}` : token);
let localIdCounter = 0;

// The Talk accounts by the id of their imIAccount. Thunderbird gives an account to other code as an XPCOM wrapper
// (imIAccount.prplAccount): talkAccountOf() gives the object of this module.
const accounts = new Map();

/** The TalkAccount of an imIAccount, or null. */
export function talkAccountOf(imAccount) {
  return (imAccount?.id && accounts.get(imAccount.id)) || null;
}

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
      return this.conversation?.actionsFor?.(this) ?? [];
    } catch (e) {
      this.conversation?._account?.log.error("getActions", e);
      return [];
    }
  },
  whenDisplayed() {
    this.conversation?.onDisplayed?.(this._talkId);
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
  /** The TalkAccount, for the avatar in the participants pane (talkUi). */
  get talkAccount() {
    return this._account;
  },
  _apply(p) {
    const key = () =>
      `${this.alias}|${this.moderator}|${this.founder}|${this.status}|${this.statusIcon}|${this.statusMessage}`;
    const before = key();
    this.alias = participantAlias(p);
    this.founder = p.participantType === 1;
    this.moderator = p.participantType === 1 || p.participantType === 2 || p.participantType === 6;
    // Nextcloud user status (includeStatus): only for users, and only below the server's limit of participants.
    this.status = p.actorType === "users" && typeof p.status === "string" ? p.status : "";
    this.statusIcon = this.status ? p.statusIcon || "" : "";
    this.statusMessage = this.status ? p.statusMessage || "" : "";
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
  /** The TalkAccount (the chat core's _account). */
  get talkAccount() {
    return this._account;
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
    .filter(p => p && p.type === "file" && IMAGE_TYPES.has(p.mimetype)) // big ones: the preview only (ImageService)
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
  this.token = room.token;
  this.threadId = threadId;
  this.threadTitle = threadTitle || "Thread";
  this.key = convKey(room.token, threadId);
  this.room = room;
  this._isChat = !isOneToOne(room.type);
  this.cache = new Map(); // talk id -> entry (for edits, deletes, reactions)
  this._seen = new Set(); // talk ids written to this conversation
  this._written = []; // remoteIds in display order (for "Load older messages")
  this._historyShown = 0;
  this._displayedMax = 0;
  this._readTimer = null;
  this._quietDisplay = false;
  this._fingerprints = new Map(); // matchKey(plain text) -> true, for the cross-conversation paste check
  this.media = new Map(); // remoteId -> image files of that message (inline display, see talkUi)
  this.reactionData = new Map(); // remoteId -> {reactions, self} (pills on the bubble, see talkUi)
  this._audience = null; // {count, guests, federated} from the participant list
  this._threadGone = false;
  this._gone = false; // the room is no longer in the room list
  this.pending = new Map(); // "p" + referenceId -> {state: "sending"|"failed"}: your messages on their way
  this.readByAll = 0; // Talk's lastCommonReadMessage: your messages up to this id are read by everyone
  this._init(account, this.key, account.myId);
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

  /** The TalkAccount (the chat core's _account). */
  get talkAccount() {
    return this._account;
  },

  /**
   * The title always shows who reads along: "Team · 5 people · guests". Room names are cleaned (no leading 📝),
   * so no other room can look like the note-to-self room: only that one gets the 📝 avatar (talkUiList).
   */
  get title() {
    const r = this.room || {};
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
    const r = this.room || {};
    const name = fmt.cleanRoomName(r.displayName || r.name || this.token);
    return this.threadId ? `${name} › 🧵 ${this.threadTitle}` : name;
  },

  _titleChanged(oldTitle) {
    if (this.title !== oldTitle) {
      this.notifyObservers(this, "update-conv-title");
    }
  },

  _applyRoom(room) {
    const oldTitle = this.title;
    const favChanged = !!this.room?.isFavorite !== !!room.isFavorite;
    // Presence or picture changed: the list updates the avatar (talkUi.markSections runs on list changes).
    const look = r => [r?.status, r?.statusIcon, r?.statusMessage, r?.avatarVersion].map(v => v || "").join("|");
    const lookChanged = look(this.room) !== look(room);
    const lastOf = r => `${r?.lastActivity || 0}|${(r?.lastMessage && r.lastMessage.id) || 0}`;
    const active = this.room && !this.threadId && lastOf(this.room) !== lastOf(room);
    this.room = room;
    const readByAll = Number(room.lastCommonReadMessage) || 0;
    if (readByAll > this.readByAll) {
      this.readByAll = readByAll;
      this._ticksChanged();
    }
    if (active) {
      this._account._queueResort(this.token); // the "recent" order of the list
    }
    this._gone = false;
    this._titleChanged(oldTitle);
    if (favChanged || lookChanged) {
      this.notifyObservers(this, "update-conv-title"); // lets the list sort the room into its section again
    }
    if (this._isChat && !this.threadId && (room.description || "") !== (this.topic || "")) {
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
    this.cache.clear();
  },

  /** The people you picked in the @ list for the next message (talkUiMention): taken once, by its send. */
  _takeMentions() {
    const list = this.pickedMentions || [];
    this.pickedMentions = [];
    return list;
  },

  dispatchMessage(text, action) {
    this._account._send(this, text, action).catch(e => {
      this._account.log.error("send", e);
      this.systemLine("Not sent: internal error.", { error: true });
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
    const parent = replyTo ? this.cache.get(replyTo) : null;
    const reply = parent
      ? `<i>↳ ${fmt.escapeHTML(parent.props?._alias || parent.who)}: ${fmt.escapeHTML(parent.snippet || "")}</i><br>`
      : "";
    const path = picture ? String(picture.path).replace(/^\/+/, "") : "";
    this.pending.set(rid, { state: "sending", path });
    if (picture) {
      this.media.set(rid, [
        { id: rid, name: picture.name, path, link: "", etag: "local", mimetype: picture.type, size: picture.size },
      ]);
    }
    const acc = this._account;
    this.writeMessage(acc.myId || SYSTEM_WHO, reply + fmt.renderText(text, null, true), {
      outgoing: true,
      time: Math.floor(Date.now() / 1000),
      remoteId: rid,
      noLog: true,
      _alias: acc._myName || acc.myId,
      _own: true,
    });
  },

  /** The server's copy is shown (or the message is gone): remove the local one. */
  dropPending(referenceId) {
    const rid = "p" + referenceId;
    if (this.pending.delete(rid)) {
      this.media.delete(rid);
      this.removeMessage(rid);
    }
  },

  /** A picture of yours arrived without its referenceId (an older Talk): its file path finds the local copy. */
  _dropPendingPicture(m) {
    const paths = new Set(imagesOf(m).map(f => f.path.replace(/^\/+/, "")));
    for (const [rid, p] of this.pending) {
      if (p.path && paths.has(p.path)) {
        this.dropPending(rid.slice(1));
      }
    }
  },

  _pendingState(referenceId, state) {
    const p = this.pending.get("p" + referenceId);
    if (p && p.state !== state) {
      p.state = state;
      this._ticksChanged();
    }
  },

  /** The delivery ticks of this conversation changed (talkUiMessages redraws them). */
  _ticksChanged() {
    try {
      Services.obs.notifyObservers(null, "nctalk-ticks", this.key);
    } catch (e) {
      // no observer service (tests)
    }
  },

  /**
   * The first line of a history that goes back to the first message. msgstyle/main.css shows the Kingfisher on it.
   * Not in a thread: its first message is the thread start.
   */
  startMark() {
    if (this.threadId) {
      return;
    }
    this.systemLine("Start of the conversation.", { remoteId: "nctalk-start" });
  },

  systemLine(text, props = {}) {
    this.writeMessage(SYSTEM_WHO, fmt.escapeHTML(text), { system: true, noLog: true, ...props });
  },

  // --- incoming ---

  _entryFromMessage(m) {
    const acc = this._account;
    const own = m.actorType === "users" && sameId(m.actorId, acc.myId);
    // Read already (Talk's read marker, from any device): written as history, not as an incoming message,
    // so Thunderbird neither counts it as unread nor shows a notification for it again.
    const read = !own && m.id <= acc.sync.readUpTo(this.token);
    const deleted = m.messageType === "comment_deleted" || m.deleted === true;
    let reply = "";
    if (m.parent?.deleted) {
      reply = "<i>↳ (deleted message)</i><br>";
    } else if (m.parent?.id && !(this.threadId && m.parent.id === this.threadId)) {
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
        containsNick: !own && fmt.mentionsMe(m.messageParameters, acc.myId),
        _talkId: m.id,
        _own: own,
        _deleted: deleted,
      },
    };
  },

  _compose(entry) {
    let label = "";
    if (entry.threadTitle) {
      label = this.threadId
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
      this.reactionData.delete(String(id));
      this.reactionData.set(String(id), { reactions: entry.reactions || {}, self: entry.reactionsSelf || [] });
      if (this.reactionData.size > SEEN_MAX) {
        this.reactionData.delete(this.reactionData.keys().next().value);
      }
    }
    if (inlineReactions) {
      return html;
    }
    const r = fmt.reactionsLine(entry.reactions, entry.reactionsSelf);
    return r ? `${html}<br>${r}` : html;
  },

  _cacheSet(id, entry) {
    this.cache.delete(id);
    this.cache.set(id, entry);
    if (this.cache.size > CACHE_MAX) {
      this.cache.delete(this.cache.keys().next().value);
    }
  },

  _markSeen(id) {
    this._seen.add(id);
    if (this._seen.size > SEEN_MAX) {
      this._seen.delete(this._seen.values().next().value);
    }
  },

  _handleMessage(m, extra = {}) {
    if (m?.referenceId && this.pending.size) {
      this.dropPending(m.referenceId); // the server's copy of a message you sent from here takes its place
    }
    if (this.pending.size && m?.actorType === "users" && sameId(m.actorId, this._account.myId)) {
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
    this._account._noteActivity(this.token, m.timestamp);
    const images = imagesOf(m);
    if (images.length) {
      this.media.set(String(m.id), images);
      if (this.media.size > CACHE_MAX) {
        this.media.delete(this.media.keys().next().value);
      }
    }
    this.writeMessage(entry.who, this._compose(entry), { ...entry.props, ...extra });
  },

  _updateFromParent(parent) {
    const old = this.cache.get(parent.id);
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
    const entry = this.cache.get(threadId);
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
    const entry = this.cache.get(id);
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
        tp._account = this._account;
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

  onDisplayed(id) {
    if (!this._quietDisplay) {
      this._account?.setActive(this);
    }
    if (!id || id <= this._displayedMax) {
      return;
    }
    this._displayedMax = id;
    clearTimeout(this._readTimer);
    this._readTimer = setTimeout(() => this._account?.sync.sendReadMarker(this.token, this._displayedMax), 1500);
  },

  // --- context menu ---

  actionsFor(msg) {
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
    const entry = this.cache.get(id);
    if (!entry || entry.props._deleted) {
      return more;
    }
    const self = new Set(entry.reactionsSelf || []);
    const actions = acc.quickReactions().map(emoji => ({
      kind: "react",
      label: (self.has(emoji) ? "Remove my " : "React ") + emoji,
      run: () => acc.react(this, id, emoji, self.has(emoji)),
    }));
    actions.push({ kind: "reply", label: "Reply", run: () => this.setReply(id) });
    if (entry.props._own) {
      if (acc._canEdit(this, entry)) {
        actions.push({ kind: "edit", label: "Edit message", run: () => this.startEdit(id) });
      }
      actions.push({ kind: "delete", label: "Delete message…", run: () => acc._deleteMessage(this, id) });
    }
    if (entry.threadTitle && !this.threadId) {
      actions.push({ kind: "thread", label: "Open thread", run: () => acc.openThread(this, id, entry.threadTitle) });
    }
    if (entry.plain) {
      actions.push({ kind: "copy", label: "Copy text", run: () => copyText(entry.plain) });
    }
    return actions.concat(more);
  },

  // --- edit of your own message: in the input box (talkUiComposer), Enter saves, Escape cancels ---

  /** Start the edit of message `id`. The input box shows its text (editDraft). */
  startEdit(id) {
    const entry = this.cache.get(id);
    const draft = entry && editDraft(entry.raw, entry.params);
    if (!draft || !entry.props._own) {
      return false;
    }
    this.clearReply();
    this.editing = { id, ...draft };
    this.onEditChange?.();
    return true;
  },

  endEdit() {
    if (this.editing) {
      this.editing = null;
      this.onEditChange?.();
    }
  },

  // --- quote reply (one per conversation; talkUi shows it as a banner above the input box) ---

  /** Reply to message `id` of this conversation. Only ids in this conversation's own cache are accepted. */
  setReply(id) {
    const entry = Number.isSafeInteger(id) && id > 0 ? this.cache.get(id) : null;
    if (!entry || entry.props._deleted) {
      return false;
    }
    this.replyTo = { id, name: entry.props._alias || entry.who, snippet: entry.snippet || "" };
    this.onReplyChange?.();
    return true;
  },

  clearReply(id) {
    if (this.replyTo && (id === undefined || this.replyTo.id === id)) {
      this.replyTo = null;
      this.onReplyChange?.();
    }
  },

  /** The reply id to send, checked again: an integer from this conversation's cache, or 0. */
  _replyId() {
    const id = this.replyTo?.id;
    return Number.isSafeInteger(id) && id > 0 && this.cache.has(id) ? id : 0;
  },
};

// ---------------------------------------------------------------------------
// Account

export function TalkAccount(protocol, imAccount) {
  this._init(protocol, imAccount);
  accounts.set(imAccount.id, this);
  this._convs = new Map(); // conv key (token, or token/threadId) -> TalkConversation
  this._confirmedRooms = new Set();
  this._buddies = new Map(); // normalized user id -> TalkBuddy
  this._stopped = true;
  // info and warn: the account log of Thunderbird's chat core. debug and error: the Error Console.
  this.log = new Logger({
    sink: { ...consoleSink, info: text => this.LOG(text), warn: text => this.WARN(text) },
    debugOn: () => this.getBool("debugLog"),
  });
  this.sync = new TalkSync({
    store: {
      load: () => this.prefs.getStringPref(STATE_PREF, "{}"),
      save: text => this.prefs.setStringPref(STATE_PREF, text),
    },
    platform,
    log: this.log,
    pollSeconds: () => this.getInt("pollSeconds"),
    participantStatus: () => !!this.userStatus?.on,
    active: () => {
      const c = this._activeConv;
      return c && this._convs.get(c.key) === c && Date.now() - this._activeAt <= ACTIVE_MS ? c.token : null;
    },
    inUse: token => this._inUse(token),
    openTokens: () => [...this._convs.values()].filter(c => !c._gone && !c._lazy).map(c => c.token),
    pushConnected: () => !!this.push?.connected,
  });
  this._listen();
  this.calls = new CallService({
    rooms: token => this.rooms.get(token),
    sendMode: () => this.setting("sendMode"),
    alert: (title, text) => this._alert(title, text),
    ask: (title, text, yes) => this._ask(title, text, yes),
    log: this.log.child("call"),
  });
}

TalkAccount.prototype = {
  __proto__: GenericAccountPrototype,

  get wrappedJSObject() {
    return this;
  },

  /** token -> room data (TalkSync). */
  get rooms() {
    return this.sync.rooms;
  },

  /** The events of the sync: the conversations show the rooms and the messages. */
  _listen() {
    const sync = this.sync;
    sync.on("room-list", (rooms, { full, initial }) => this._onRoomList(rooms, full, initial));
    sync.on("room-changed", (room, { initial }) => this._processRoom(room, initial));
    sync.on("message", (room, m, extra) => this._route(room, m, extra));
    sync.on("message-changed", (token, parent) => this._applyParent(token, parent));
    sync.on("participants", (token, list) => this._convsOf(token).forEach(c => c._setParticipants(list)));
    sync.on("more-messages", token =>
      this._convs.get(token)?.systemLine("More new messages exist. Open Talk in the browser for the full history."),
    );
    sync.on("lobby-closed", token =>
      this._convs
        .get(token)
        ?.systemLine("The lobby of this conversation is closed. New messages show when a moderator opens it."),
    );
    sync.on("tick", () => this.userStatus?.tick());
    sync.on("error", e => this._fail(e));
  },

  /** Do not disturb in Nextcloud: Thunderbird shows no pop-up and plays no sound for this account. */
  isMuted() {
    return !!this.userStatus?.muted;
  },

  // --- lifecycle ---

  connect() {
    this._stopped = false;
    this.reportConnecting();
    this._connect().catch(e => this._fail(e));
  },

  async _connect() {
    const server = normalizeServer(this.setting("server"));
    if (!server) {
      throw new TalkError("config", 0, "Set the server address (https://…) in the account settings.");
    }
    this._client = new TalkClient({
      server,
      user: this.name,
      password: this.imAccount.password,
      sessionFetch: platform.sessionFetch,
    });
    this._server = server;
    this._abort = new AbortController();
    const signal = this._abort.signal;
    const live = () => this.connected && !this._stopped;
    this.events = new EventService({ client: this._client, signal, live, log: this.log });

    // In parallel: the contacts leave "Offline" sooner after a start.
    const [user, caps] = await Promise.all([this._client.user({ signal }), this._client.capabilities({ signal })]);
    this.myId = user?.id;
    this._myName = user?.displayname || user?.["display-name"] || this.myId;
    this.mentions = new MentionService({ client: this._client, signal, myId: this.myId });
    this.files = new FileService({
      client: this._client,
      myId: this.myId,
      attachmentFolder: () => this.getString("attachmentFolder"),
      libraryFolder: () => libraryFolderOf(this.setting("gifFolder")),
      live,
      media: platform.media,
      log: this.log,
    });
    this.emoji = new EmojiService({
      client: this._client,
      myId: this.myId,
      folder: () => this.setting("emojiFolder"),
      prefs: platform.prefs,
      media: platform.media,
      shortcodes: () => this.shortcodes,
      log: this.log,
    });
    this.gifs = new GifService({
      client: this._client,
      prefs: platform.prefs,
      settings: { giphyKey: () => this.getString("giphyKey"), giphyRating: () => this.getString("giphyRating") },
      files: this.files,
      media: platform.media,
      live,
    });
    this.images = new ImageService({
      client: this._client,
      myId: this.myId,
      media: platform.media,
      room: token => this.rooms.get(token),
      localImage: file => this.files.localImage(file),
      // The header of the conversation (Thunderbird's #conv-top-info) shows convIconFilename.
      onRoomAvatar: (token, url) => {
        for (const c of this._convsOf(token)) {
          if (c.room?.type !== T.NOTE_TO_SELF && c.convIconFilename !== url) {
            c.convIconFilename = url;
          }
        }
      },
    });
    const spreed = caps?.capabilities?.spreed;
    if (!spreed) {
      throw new TalkError("config", 0, "Nextcloud Talk is not enabled on this server.");
    }
    this._features = new Set(spreed.features || []);
    this.calls.connected({
      client: this._client,
      config: spreed.config?.call,
      myId: this.myId,
      myName: this._myName,
      images: this.images,
      signal,
    });
    this.userStatus = new StatusService({
      client: this._client,
      signal,
      caps: caps?.capabilities?.user_status,
      myId: this.myId,
      accountId: this.imAccount?.id || "",
      platform,
      presence: () => this.getBool("reportPresence"),
      log: this.log,
    });
    if (this._features.has("note-to-self")) {
      // Creates the private "Note to self" room if it does not exist yet (only the user is in it).
      // It is the only room that test mode can send to, so it must always be available.
      try {
        await this._client.noteToSelf({ signal });
      } catch (e) {
        if (!(e instanceof TalkError) || e.kind !== "client") {
          throw e;
        }
        this.log.warn("note-to-self", e);
      }
    }
    this.sync.connected({ client: this._client, signal, myId: this.myId });
    try {
      this.shortcodes = (await loadEmoji()).shortcodes;
    } catch (e) {
      this.log.warn(`emoji data`, e);
      this.shortcodes = null;
    }
    // The custom emoji list before the first messages show: then pills and texts show the images at once.
    if (this.emoji.available()) {
      await this.emoji.list().catch(e => this.log.warn(`custom emoji`, e));
    }
    this.log.info(`connected, talk features: ${this._features.size}`);

    this.reportConnected();
    for (const conv of this._convs.values()) {
      if (conv._isChat) {
        conv.left = false;
      }
    }
    // Your Nextcloud status and the heartbeat: in the background, a failure does not stop the chat.
    this.userStatus.start();
    await this.sync.start();
    // News at once, where the server has notify_push.
    this.push = new PushService({
      client: this._client,
      signal,
      caps: caps?.capabilities,
      user: this.name,
      password: this.imAccount.password,
      platform,
      log: this.log,
      onNews: (tokens, opts) => this.sync.tickNow(tokens, opts),
      onNotifications: list => this.calls.ringFromNotifications(list),
    });
    this.push.start();
  },

  _fail(e) {
    if (e?.name === "AbortError" || this._stopped) {
      return;
    }
    const kind = e instanceof TalkError ? e.kind : "other";
    if (!(e instanceof TalkError)) {
      this.log.error("connection", e);
    }
    this.log.warn(`connection error: ${kind} ${e?.status || ""}`);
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
    this.calls.stop(false);
    this.push?.stop();
    this.userStatus?.stop();
    this.sync.stop();
    this._abort?.abort();
    this._abort = null;
    this._activeConv = null;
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
    this.calls.stop(true);
    this._stop();
    this._setLeft(true);
    this.reportDisconnecting(Ci.prplIAccount.NO_ERROR, "");
    this.reportDisconnected();
  },

  unInit() {
    this._unregister();
    this.calls.stop(true);
    this._stop();
    for (const conv of this._convs.values()) {
      clearTimeout(conv._readTimer);
    }
    this._convs.clear();
  },

  remove() {
    this._unregister();
    this._stop();
    for (const conv of [...this._convs.values()]) {
      conv.close();
    }
    this.prefs.clearUserPref(STATE_PREF);
  },

  _unregister() {
    if (accounts.get(this.imAccount?.id) === this) {
      accounts.delete(this.imAccount.id);
    }
  },

  // createConversation, joinChat and contacts: see "starting chats" below.

  /**
   * Each answer of the room list (TalkSync). full: the full list, so a conversation of a room that is not in it is
   * gone. initial: the start, so first all conversations appear in the list in one step (no jumping list), then
   * their histories load.
   */
  _onRoomList(rooms, full, initial) {
    if (full) {
      const present = new Set(rooms.map(r => r.token));
      for (const conv of this._convs.values()) {
        if (!present.has(conv.token) && !conv._gone) {
          conv._gone = true;
          conv.systemLine("You are no longer a member of this conversation. Nothing can be sent here.");
          if (conv._isChat) {
            conv.left = true;
          }
        }
      }
      this._syncBuddies(rooms);
    }
    if (initial) {
      rooms.forEach(room => this._preOpen(room));
    }
  },

  /** At start: open the conversation of a room now if _processRoom will show it. Its history loads later. */
  _preOpen(room) {
    if (this._convs.has(room.token) || (room.type === T.CHANGELOG && !this.getBool("showChangelog"))) {
      return;
    }
    const seen = this.sync.seen(room.token);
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
    this.calls.roomUpdate(room);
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
    const seen = this.sync.seen(room.token);
    const lastId = lastIdOf(room);

    if (seen === undefined) {
      // First time this room is seen by this account.
      if (room.type === T.NOTE_TO_SELF && !lastId) {
        if (!main) {
          this._openConv(room); // empty, but must be usable for test sends
        }
        this.sync.setSeen(room.token, 0);
      } else if (this._isActive(room) && lastId) {
        main ||= this._openConv(room);
        await this._loadHistory(room, main, this._historyCount(), true);
      } else {
        this.sync.setSeen(room.token, lastId);
      }
    } else if (lastId > seen) {
      let delivered = false;
      if (fresh && initial) {
        main ||= this._openConv(room);
        // Context, not logged again. The new messages in the same answer come as new ones: one request.
        delivered = await this._loadHistory(room, main, this._historyCount(), false, { andNew: true });
      }
      if (!delivered && !this.sync.longPolled(room.token)) {
        await this.sync.fetchNew(room);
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
    return [...this._convs.values()].filter(c => c.token === token);
  },

  /**
   * Time (s) of the newest real message known for a room: the room list's last message if it is not a system
   * message, a message seen in this session, or one saved by an earlier session (state.msgTime).
   * A call ("call started", "call ended") is a system message: it must not move a room up.
   */
  _messageTime(token, room) {
    const last = room?.lastMessage;
    const listed = last && !Array.isArray(last) && !last.systemMessage ? Number(last.timestamp) || 0 : 0;
    return Math.max(listed, this._lastActivity?.get(token) || 0, this.sync.msgTime(token));
  },

  /**
   * Time (s) for the "recent" sort: the newest real message. Not Talk's lastActivity: calls also change it.
   * Only for a room without any known real message: the time of its last system message, else lastActivity.
   */
  activityOf(token, fallbackRoom = null) {
    const room = this._convs.get(token)?.room || fallbackRoom; // the room's own conversation, also for its threads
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
    if (!time || time <= this._messageTime(token, this._convs.get(token)?.room)) {
      return;
    }
    (this._lastActivity ||= new Map()).set(token, time);
    this.sync.setMsgTime(token, time);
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
            this.log.error("list order", e);
          }
        }
      }
    }, 50);
  },

  /** The conversation that you opened last: its requests do not wait behind background work (TalkApi._fetch). */
  _inUse(token) {
    return !!token && this._activeConv?.token === token;
  },

  _openConv(room, threadId = 0, threadTitle = "") {
    const conv = new TalkConversation(this, room, threadId, threadTitle);
    this._convs.set(conv.key, conv);
    if (room.type !== T.NOTE_TO_SELF && this.images) {
      this.images
        .roomAvatar(room.token)
        .then(url => {
          conv.convIconFilename = url;
        })
        .catch(() => {});
    }
    if (conv._isChat) {
      const known = this.sync.participantsOf(room.token);
      if (known) {
        conv._setParticipants(known);
      }
      this.sync.refreshParticipants(room.token);
    }
    return conv;
  },

  /**
   * Called by the window code when the user selects a Talk conversation in the list. A conversation without its
   * history yet loads it now: a listed chat (_lazy), or a room that the start queue has not come to (_preOpened).
   */
  onSelected(conv) {
    if (this._convs.get(conv.key) !== conv) {
      return;
    }
    const t0 = Date.now();
    const open = this._client?.open || 0; // requests in front of this one
    this.setActive(conv); // first: its requests then skip the background queue
    let load = null;
    let source = "ready";
    if (conv._lazy) {
      conv._lazy = false;
      source = "listed";
      load = this._showHistory(conv, this._historyCount());
    } else if (conv._preOpened && this.rooms.has(conv.token)) {
      source = "start-queue";
      load = this._processRoom(this.rooms.get(conv.token), true); // the queue then skips its history
    }
    Promise.resolve(load)
      .catch(e => this.log.error("history", e))
      .finally(() => diag("open", { source, ms: Date.now() - t0, requestsOpen: open }));
    this.sync.refreshParticipants(conv.token);
  },

  _forgetConv(conv) {
    if (this._convs.get(conv.key) === conv) {
      this._convs.delete(conv.key);
    }
  },

  /**
   * Send one message of a room feed (TalkSync event message) to the right conversation. Thread replies go to the
   * thread conversation, which opens (with its recent history) when a reply arrives. Everything else goes to the
   * room.
   */
  async _route(room, m, extra = {}) {
    const token = room.token;
    if (isThreadReply(m)) {
      const tid = m.threadId;
      const key = convKey(token, tid);
      let tc = this._convs.get(key);
      if (!tc) {
        tc = this._openConv(room, tid, m.threadTitle);
        await this._loadHistory(room, tc, this._historyCount(), this.sync.seen(key) === undefined);
      }
      tc._handleMessage(m, extra);
      this._kickView(tc);
      this.sync.setSeen(key, Math.max(this.sync.seen(key) || 0, m.id));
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
  async openThread(conv, threadId, title) {
    const key = convKey(conv.token, threadId);
    const open = this._convs.get(key);
    if (open) {
      this._focus(open);
      return;
    }
    const room = this.rooms.get(conv.token) || conv.room;
    const tc = this._openConv(room, threadId, title);
    this._focus(tc); // show it at once; the history fills in
    try {
      await this._loadHistory(room, tc, this._historyCount(), this.sync.seen(key) === undefined);
    } catch (e) {
      tc.systemLine(`Could not load the thread (${e.message}).`, { error: true });
    }
  },

  /**
   * Show the newest `count` visible messages. firstTime: new to Thunderbird, so they are logged.
   * Otherwise they were logged in an earlier session: shown as context only (noLog).
   * History already holds the current state (edits, reactions, deletes): hidden signals are skipped.
   * andNew: also give the messages after the last seen one to the conversation as new messages (logged), if the
   * answer reaches back to it.
   *
   * @returns {Promise<boolean>} true when the new messages were given (andNew)
   */
  async _loadHistory(room, conv, count, firstTime, { andNew = false } = {}) {
    // One request: the newest 200 messages (fast at start, with many rooms). "Load older messages" goes further back.
    const { all, isVisible, complete } = await this.sync.history(conv.token, {
      threadId: conv.threadId,
      want: count,
      pages: 1,
    });
    const seen = this.sync.seen(conv.key) ?? 0;
    const pool = firstTime ? all : all.filter(m => m.id <= seen);
    if (complete && pool.filter(isVisible).length <= count) {
      conv.startMark();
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
      this.sync.setSeen(conv.key, Math.max(seen, all[all.length - 1].id));
    }
    if (!andNew || firstTime || !all.length || !(complete || all[0].id <= seen)) {
      return false;
    }
    const now = Date.now();
    for (const m of all) {
      if (m.id > seen) {
        await this.sync.deliver(room, m, { delayed: now - m.timestamp * 1000 > 120000 });
      }
    }
    this.sync.setSeen(conv.key, Math.max(seen, all[all.length - 1].id));
    return true;
  },

  /** Context menu "Load older messages": rewrite the conversation with 100 more messages. */
  _loadMore(conv) {
    return this._showHistory(conv, Math.min((conv._historyShown || this._historyCount()) + HISTORY_STEP, HISTORY_MAX));
  },

  /** Rewrite the conversation with its newest `count` messages (Load older, and the first open of a listed chat). */
  async _showHistory(conv, count) {
    let result;
    try {
      result = await this.sync.history(conv.token, { threadId: conv.threadId, want: count });
    } catch (e) {
      conv.systemLine(`Could not load the messages (${e.message}).`, { error: true });
      return;
    }
    const { all, isVisible, complete } = result;
    const visible = all.filter(isVisible);
    conv._clearDisplay();
    if (complete && visible.length <= count) {
      conv.startMark();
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

  _historyCount() {
    return Math.min(Math.max(this.getInt("historyCount") || 100, 1), HISTORY_MAX);
  },

  /** Reading counts as use (talkUi watchActivity): at most every 30 s, the conversation gets the long poll again. */
  noteUse(conv) {
    if (this._activeConv !== conv || Date.now() - (this._activeAt || 0) >= ACTIVE_NOTE_MS) {
      this.setActive(conv);
    }
  },

  /** The conversation the user works in gets a long poll: new messages, edits and reactions appear at once. */
  setActive(conv) {
    if (this._stopped || !this.connected) {
      return;
    }
    this._activeConv = conv;
    this._activeAt = Date.now();
    this.sync.longPoll();
  },

  // --- outgoing: every write action passes _guard() ---

  /** @returns {string|null} reason to refuse, or null if allowed */
  _guard(conv) {
    if (!this.connected || !this._client) {
      return "not connected.";
    }
    if (this._convs.get(conv.key) !== conv) {
      return "this conversation was closed. Open it again from the list.";
    }
    const room = this.rooms.get(conv.token);
    if (!room || conv._gone) {
      return "you are no longer a member of this conversation.";
    }
    if (conv._threadGone) {
      return "this thread no longer exists. Write in the main conversation.";
    }
    if (!TOKEN_RE.test(conv.token)) {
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
  setting(name) {
    return settingValue(name, this.getString(name));
  },

  quickReactions() {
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
      if (c.token !== conv.token && c._contains(key)) {
        return c;
      }
    }
    return null;
  },

  async _send(conv, text, action) {
    const refuse = why => conv.systemLine("Not sent: " + why, { error: true });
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
    text = fmt.expandShortcodes(text, this.shortcodes);
    if (!this._checkOutgoing(conv, text, "Send this message?")) {
      return refuse("cancelled.");
    }
    this.setActive(conv);
    const replyTo = conv._replyId();
    const referenceId = randomReferenceId();
    conv._showPending(text, referenceId, replyTo); // at once, with a "sending" mark; the server's copy replaces it
    text = mentionText(text, conv._takeMentions()); // "@Name" of a person you picked: @"id" (talkMentions)
    if (await this._post(conv, text, referenceId, replyTo)) {
      conv.clearReply(replyTo || undefined);
    }
  },

  /**
   * The checks every outgoing text runs (message, or caption of files): long text, secrets, public room,
   * text from another conversation. Asks with Cancel as default when one applies. Call _guard() first.
   *
   * @returns {boolean} true: go ahead
   */
  _checkOutgoing(conv, text, title, extraReasons = []) {
    const room = this.rooms.get(conv.token) || conv.room;
    const reasons = [...extraReasons];
    if (fmt.isLong(text)) {
      reasons.push(`The message is long (${text.split("\n").length} lines, ${text.length} characters).`);
    }
    if (fmt.looksSecret(text)) {
      reasons.push("The message looks like it contains a password, key or token.");
    }
    if (room.type === T.PUBLIC && !this._confirmedRooms.has(conv.token)) {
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
      this._confirmedRooms.add(conv.token);
    }
    return true;
  },

  // --- attachments: a private folder of yours, never Talk/ (that folder can be shared) ---

  /** @returns {Promise<boolean>} true when Talk accepted the message */
  async _post(conv, text, referenceId, replyTo = 0) {
    try {
      const posted = await this.sync.post(conv.token, {
        message: text,
        referenceId,
        threadId: conv.threadId,
        replyTo: replyTo && conv.cache.has(replyTo) ? replyTo : 0, // a message of this conversation only (_setReply)
      });
      this.log.info(`sent ${conv.token} id ${posted?.id}`);
      if (conv.threadId && posted?.id && threadOf(posted) !== conv.threadId) {
        // Talk posts into the main conversation when the thread no longer exists (same room, same people).
        conv._threadGone = true;
        conv.systemLine(
          "Posted in the main conversation: this thread no longer exists. Nothing more can be sent here.",
          {
            error: true,
          },
        );
      }
      if (posted?.id) {
        await this.sync.deliver(this.rooms.get(conv.token) || conv.room, posted);
      }
      conv.dropPending(referenceId); // also when Talk posted it elsewhere (thread gone) or the copy was seen before
      return true;
    } catch (e) {
      conv._pendingState(referenceId, "failed");
      this.log.warn(`send ${conv.token}`, e);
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
      conv.systemLine("Not sent: " + blocked, { error: true });
      return;
    }
    // After a timeout the first attempt may have arrived: look for its referenceId first.
    try {
      const found = await this.sync.findSent(conv.token, r.referenceId);
      if (found) {
        await this.sync.deliver(this.rooms.get(conv.token) || conv.room, found);
        conv.dropPending(r.referenceId);
        conv.systemLine("The message was already delivered. It was not sent again.");
        return;
      }
    } catch (e) {
      conv.systemLine("Not sent: cannot check whether the first attempt arrived.", { error: true });
      return;
    }
    conv._pendingState(r.referenceId, "sending");
    if (await this._post(conv, r.text, r.referenceId, r.replyTo || 0)) {
      conv.clearReply(r.replyTo || undefined);
    }
  },

  async react(conv, id, emoji, remove) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv.systemLine("Reaction not sent: " + blocked, { error: true });
      return;
    }
    try {
      const { counts, self } = await this.sync.react(conv.token, id, emoji, !remove);
      for (const c of this._convsOf(conv.token)) {
        c._setReactions(id, counts, self);
      }
    } catch (e) {
      this.log.warn(`reaction ${conv.token}/${id}`, e);
      conv.systemLine(`Reaction failed (${e.message}).`, { error: true });
    }
  },

  /**
   * The people who reacted to message id with emoji: [{actorType, actorId, actorDisplayName}]. n: the count that the
   * pill shows. A cached list with this count is used; else the server is asked.
   */
  async reactorsOf(conv, id, emoji, n) {
    const known = this.sync.knownReactors(conv.token, id, emoji, n);
    if (known) {
      return known;
    }
    if (this._guard(conv) || !(Number.isSafeInteger(id) && id > 0)) {
      return [];
    }
    try {
      return await this.sync.reactors(conv.token, id, emoji);
    } catch (e) {
      if (e?.name !== "AbortError") {
        this.log.warn(`reactors ${conv.token}/${id}`, e);
      }
      return [];
    }
  },

  /**
   * Talk's rules for an edit: your own message with a text, at most 24 hours old (Note to self: any age, if the
   * server has the feature).
   */
  _canEdit(conv, entry) {
    const room = this.rooms.get(conv.token) || conv.room;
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
  async editMessage(conv, id, newText, mentions = []) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv.systemLine("Not edited: " + blocked, { error: true });
      return false;
    }
    const entry = conv.cache.get(id);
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
    const room = this.rooms.get(conv.token) || conv.room;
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
      await this.sync.edit(conv.token, id, text);
      return true;
    } catch (e) {
      this.log.warn(`edit ${conv.token}/${id}`, e);
      conv.systemLine(`Not edited: ${editRefusal(e)}`, { error: true });
      return false;
    }
  },

  async _deleteMessage(conv, id) {
    const blocked = this._guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv.systemLine("Not deleted: " + blocked, { error: true });
      return;
    }
    const room = this.rooms.get(conv.token) || conv.room;
    if (!this._confirm(conv, room, "Delete this message for everyone?", ["This cannot be undone."], "")) {
      return;
    }
    try {
      await this.sync.deleteMessage(conv.token, id);
    } catch (e) {
      conv.systemLine(`Delete failed (${e.message}).`, { error: true });
    }
  },

  // --- files: upload into the private attachment folder (FileService), then the share into this conversation ---

  /** One file of _sendFiles: upload (or a picture from the picker: uploaded already), then the share. */
  async _sendOneFile(conv, file, target, { caption = "", replyTo = 0 }) {
    const { path, referenceId } = file.ready
      ? await this._pictureOnItsWay(conv, file, caption, replyTo)
      : await this.files.uploadFile(target, file);
    const meta = {};
    if (conv.threadId) {
      meta.threadId = conv.threadId;
    }
    if (caption) {
      meta.caption = mentionText(caption, conv._takeMentions?.() || []); // a mention in the caption (talkMentions)
    }
    if (replyTo) {
      meta.replyTo = replyTo;
    }
    try {
      await this.files.shareIntoRoom(conv.token, path, meta, referenceId);
    } catch (e) {
      conv.dropPending(referenceId);
      throw e;
    }
    // The server's copy replaces the local one (its referenceId, or its path). Not seen in time: it goes.
    setTimeout(() => conv.dropPending(referenceId), PENDING_PICTURE_MS);
  },

  /**
   * A picture from the picker (uploaded already, see _prepareOwnImage): shown in the chat at once, as a text is
   * (_showPending). The server's copy replaces it (referenceId).
   *
   * @returns {Promise<{path: string, referenceId: string}>}
   */
  async _pictureOnItsWay(conv, file, caption, replyTo) {
    const r = await file.ready();
    const referenceId = randomReferenceId();
    const local = this.files.localImage({ path: r.path, size: r.size });
    if (local) {
      const picture = { path: r.path, size: r.size, type: local.type, name: r.path.split("/").pop() };
      conv._showPending(caption, referenceId, replyTo, picture);
    }
    return { path: r.path, referenceId };
  },

  /**
   * Send files into this conversation only: checks, private folder, upload, share (Talk shows them as messages).
   * files: [{name, size, read: async () => Uint8Array}], or a picture from the picker that is already in your files:
   * [{name, ready: async () => ({path, size})}]. The caption goes with the first file.
   *
   * @returns {Promise<boolean>} true when all files were shared
   */
  async sendFiles(conv, files, caption = "") {
    const refuse = why => {
      conv.systemLine("Not sent: " + why, { error: true });
      return false;
    };
    const blocked = this._guard(conv);
    if (blocked) {
      return refuse(blocked);
    }
    if (!files?.length) {
      return false;
    }
    if (files.some(f => !f.ready && (!(f.size >= 0) || f.size > ATTACH_MAX))) {
      return refuse("a file is larger than 100 MB.");
    }
    caption = fmt.expandShortcodes(String(caption || "").trim(), this.shortcodes);
    const list = files.map(f => `«${safeFileName(f.name)}» (${Math.ceil((f.size || 0) / 1024)} kB)`).join(", ");
    const isPublic = (this.rooms.get(conv.token) || conv.room).type === T.PUBLIC;
    const extra = isPublic ? [`Files: ${list}`] : [];
    if (!this._checkOutgoing(conv, caption, files.length > 1 ? "Send these files?" : "Send this file?", extra)) {
      return refuse("cancelled.");
    }
    let target;
    try {
      if (files.some(f => !f.ready)) {
        target = this.files.attachRoot();
        await this.files.ensurePrivateFolder(target.root);
      }
    } catch (e) {
      return refuse(e.message.replace(/^Not sent: /, ""));
    }
    this.setActive(conv);
    const replyTo = conv._replyId();
    for (let i = 0; i < files.length; i++) {
      try {
        // The caption and the reply go with the first file.
        await this._sendOneFile(conv, files[i], target, i === 0 ? { caption, replyTo } : {});
      } catch (e) {
        this.log.warn(`file ${conv.token}`, e);
        return refuse(`${i ? `${i} of ${files.length} files were sent. ` : ""}${e.message}`);
      }
    }
    if (replyTo) {
      conv.clearReply(replyTo);
    }
    return true;
  },

  /** True when the account has a library folder. The stickers button and the picker tabs show only then. */
  hasLibrary() {
    try {
      return Boolean(libraryFolderOf(this.setting("gifFolder")));
    } catch (e) {
      return false;
    }
  },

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
      this.log.warn(`focus`, e);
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
        thread: !!conv.threadId,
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
        this.log.warn(`view`, e);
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
      const firstTime = this.sync.seen(room.token) === undefined;
      if (lastIdOf(room)) {
        await this._loadHistory(room, conv, this._historyCount(), firstTime);
      } else if (firstTime) {
        this.sync.setSeen(room.token, 0);
      }
    }
    this._focus(conv);
    return conv;
  },

  joinChat(components) {
    const query = String(components.getValue("target") || "").trim();
    if (query) {
      this._joinChat(query).catch(e => {
        this.log.warn(`join chat`, e);
        this._alert("Join Chat", `Could not open the conversation (${e?.message || "error"}).`);
      });
    }
    return null;
  },

  /**
   * Suggestions for the Join Chat field (see talkUi): rooms by name, then people from the Nextcloud user search.
   * `fill` is the field text that _joinChat() resolves without a question: "Name <#token>" or "Name <@userid>".
   */
  async suggest(query) {
    const q = String(query || "")
      .trim()
      .toLowerCase();
    if (q.length < 2 || !this.connected) {
      return [];
    }
    const rooms = [...this.rooms.values()]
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
      const direct = this.directRoomOf(u.id);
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
        const room = this.rooms.get(id);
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
    const rooms = [...this.rooms.values()].filter(r => r.type !== T.CHANGELOG || this.getBool("showChangelog"));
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
        const direct = this.directRoomOf(u.id);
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
      const found = await this._client.searchUsers(query, { signal: this._abort?.signal });
      return found
        .filter(u => u && u.source === "users" && u.id && !sameId(u.id, this.myId))
        .map(u => ({ id: String(u.id), label: String(u.label || u.id) }));
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        return [];
      }
      throw e;
    }
  },

  /** Open the one-to-one room with a person. Creates it on the server when there is none (_createDirectRoom). */
  async _startDirect(userId, label) {
    // No question: you picked the person.
    const room =
      this.directRoomOf(userId) || (await this._createDirectRoom(userId, label, "Start a conversation", "Not created"));
    return room ? this._openRoom(room) : null;
  },

  /**
   * Make the one-to-one room with a person on the server, never in safe mode: then an alert (title, and notDone at
   * the start of its text) tells why, and the result is null. Creating a room sends no message, but the other person sees the new conversation
   * in Talk.
   */
  async _createDirectRoom(userId, label, title, notDone) {
    if (this.getString("sendMode") !== "all") {
      this._alert(
        title,
        `${notDone}: the account setting "Sending" is "Note to self only".\nA new conversation with ${label} is not possible in this mode.`,
      );
      return null;
    }
    const room = await this._client.createDirectRoom(userId);
    this.rooms.set(room.token, room);
    this.log.info(`one-to-one room ${room.token} opened`);
    return room;
  },

  /** Talk can mark rooms as favourites (POST/DELETE room/{token}/favorite). */
  canFavorite() {
    return !!this.connected && !!this._client && !!this._features?.has("favorites");
  },

  /**
   * Add a room to your favourites or remove it. The list moves the room at once. If the server refuses, the room
   * goes back and its conversation tells why.
   */
  async setFavorite(token, on) {
    const room = this.rooms.get(token);
    if (!room || !TOKEN_RE.test(String(token)) || !this.canFavorite() || !!room.isFavorite === !!on) {
      return false;
    }
    const apply = value => {
      const next = { ...this.rooms.get(token), isFavorite: value };
      this.rooms.set(token, next);
      for (const c of this._convsOf(token)) {
        c._applyRoom(next);
      }
    };
    apply(!!on);
    try {
      await this._client.setFavorite(token, on);
      return true;
    } catch (e) {
      this.log.warn(`favorite ${token}`, e);
      apply(!on);
      const what = on ? "Not added to favourites" : "Not removed from favourites";
      this._convs.get(token)?.systemLine(`${what}: ${e?.message || "error"}.`, { error: true });
      return false;
    }
  },

  /** The one-to-one room with a person, or undefined. */
  directRoomOf(userId) {
    return [...this.rooms.values()].find(r => r.type === T.ONE_TO_ONE && sameId(r.name, userId));
  },

  /**
   * Participants pane: add your one-to-one chat with a person to your favourites, or remove it. A missing room is
   * created first (never in "Note to self only" mode), and listed without a switch to it.
   */
  async favoritePerson(userId, label, on) {
    if (!userId || sameId(userId, this.myId) || !this.canFavorite()) {
      return false;
    }
    const room =
      this.directRoomOf(userId) || (on ? await this._createDirectRoom(userId, label, "Favourites", "Not added") : null);
    if (!room) {
      return false;
    }
    if (!this._convs.has(room.token)) {
      this._openConv(room)._lazy = true; // its history loads when you open it
    }
    return this.setFavorite(room.token, on);
  },

  /** Contacts: double-click on a Talk contact. Must return at once: a new room is created in the background. */
  createConversation(userName) {
    const name = String(userName || "").trim();
    if (!name || !this.connected || sameId(name, this.myId)) {
      return null;
    }
    const room = this.directRoomOf(name);
    if (room) {
      let conv = this._convs.get(room.token);
      if (!conv) {
        conv = this._openConv(room);
        const firstTime = this.sync.seen(room.token) === undefined;
        if (lastIdOf(room)) {
          this._loadHistory(room, conv, this._historyCount(), firstTime).catch(e => this.log.warn(`history`, e));
        }
      }
      return conv;
    }
    this._startDirect(name, this._buddies.get(this.normalize(name))?.displayName || name).catch(e => {
      this.log.warn(`start conversation`, e);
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
    if (!name || sameId(name, this.myId) || this._buddies.has(this.normalize(name))) {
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
      if (ab instanceof TalkBuddy) {
        this._buddies.set(ab.normalizedName, ab);
        return ab;
      }
      const buddy = ab.buddy;
      const list = buddy?._accounts;
      const i = Array.isArray(list) ? list.indexOf(ab) : -1;
      if (i < 0) {
        return null;
      }
      const tb = new TalkBuddy(this, buddy, ab.tag);
      list[i] = tb;
      if (buddy._preferredAccount === ab) {
        buddy._preferredAccount = tb;
      }
      this._buddies.set(tb.normalizedName, tb);
      return tb;
    } catch (e) {
      this.log.warn(`contact ${userId}`, e);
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
        this.log.warn(`contact sync`, e);
      }
    }
  },
};
