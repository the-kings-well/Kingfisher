/*
 * One conversation of the Talk page: the messages that the page shows, in order, with the history, your messages on
 * their way, the delivery ticks, the start mark and the lines of the add-on. It keeps data only: the page draws it
 * (app/conversation.mjs). The session (core/talkSession.mjs) makes it and gives it the messages of its room.
 *
 * Entries (conv.entries, in display order). rid: the id of the entry in the view.
 * - A message: {kind: "msg", rid: "<id>", id, who, actorType, alias, own, incoming, time, delayed, mention, deleted,
 *   edited, text, params, markdown, quote, reactions, reactionsSelf, threadTitle, threadReplies, images, raw, plain,
 *   snippet}. incoming: a message of another person that you have not read. quote: {name, snippet} or
 *   {deleted: true}. images: the picture files (core/talkImages.mjs imagesOf).
 * - A line: {kind: "system", rid, time, text | tree, error, retry}. A Talk system message has its tree (rid "s<id>");
 *   a line of the add-on has its text. retry: the send that the line can try again.
 * - Your message on its way: a message entry with pending: "sending" or "failed" (rid "p<referenceId>"). A GIF or
 *   a sticker on its way has its picture (images, shown from the local copy).
 * - The start mark: a line with rid "nctalk-start" (msgstyle/main.css shows the Kingfisher on it).
 *
 * Events (on(type, fn)): reset (), older (entries: they go above the others), add (entry), update (entry), remove (rid), ticks (), title (), reply (), edit (),
 * unseen () (the count of new messages that the page did not show yet changed).
 * Nothing here logs message text or file names.
 */
import { fromReaction, fromReactions } from "./talkCustomEmoji.mjs";
import { ROOM_TYPE as T, TOKEN_RE, randomReferenceId } from "./talkApi.mjs";
import { Emitter } from "./talkEmitter.mjs";
import * as fmt from "./talkFormat.mjs";
import { ATTACH_MAX, pictureTypeOf, safeFileName, sizeLabel } from "./talkFiles.mjs";
import { MEDIA_MAX, imagesOf } from "./talkImages.mjs";
import { editDraft, mentionText } from "./talkMentions.mjs";
import { messageTree, roomName } from "./talkMessageTree.mjs";
import { isHidden, isOneToOne, isThreadReply, runPool, sameId, threadOf } from "./talkSync.mjs";

export const HISTORY_STEP = 100;
export const HISTORY_MAX = 1000;
const ENTRIES_MAX = HISTORY_MAX * 3;
const SEEN_MAX = 3000;
const READ_DELAY_MS = 1500;
const DELAYED_MS = 120000; // a message older than this when it arrives is history (class "delayed")
export const EDIT_MAX_AGE_S = 24 * 3600; // Talk refuses edits of older messages
const PENDING_FILE_MS = 60 * 1000; // a shared file: its local copy goes when the server's copy is not seen
const UPLOADS = 3; // files of a send that upload at the same time

let localIds = 0;

const convKey = (token, threadId) => (threadId ? `${token}/${threadId}` : token);
const typeName = type =>
  ({ 1: "one-to-one", 2: "group", 3: "public", 4: "Talk updates", 5: "former one-to-one", 6: "note to self" })[type] ||
  "conversation";

/** The name of the author: "Name", "Name (guest)", "Name (federated)". */
function aliasOf(m) {
  const alias = fmt.stripBidi(m.actorDisplayName || m.actorId);
  if (m.actorType === "guests") {
    return `${alias} (guest)`;
  }
  return m.actorType === "federated_users" ? `${alias} (federated)` : alias;
}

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

/** Keep at most max entries in a map: the oldest go first. */
function bounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    map.delete(map.keys().next().value);
  }
}

/** The picture of a file on its way (an entry of images), or null when it is no picture that the chat can show. */
function pendingImage(rid, file) {
  const type = pictureTypeOf(safeFileName(file.name));
  if (!type || (!file.ready && file.blob.size > MEDIA_MAX)) {
    return null;
  }
  const { name, size = 0, width = 0, height = 0 } = file;
  const source = file.ready ? { url: file.thumb || "" } : { blob: file.blob };
  return { id: rid, name, path: "", link: "", etag: "local", mimetype: type, size, width, height, ...source };
}

export class Conversation extends Emitter {
  /** The messages in the view, in order. */
  entries = [];
  /** "p" + referenceId -> {state: "sending" | "failed"}: your messages on their way. */
  pending = new Map();
  /** Talk's lastCommonReadMessage: your messages up to this id are read by everyone. */
  readByAll = 0;
  /** The history is loaded. */
  loaded = false;
  /** You are no longer a member of the room. */
  gone = false;
  /** The thread was deleted (a send went to the main conversation). */
  threadGone = false;
  /** The reply that the next message quotes: {id, name, snippet}, or null. */
  replyTo = null;
  /** The people you picked in the @ list for the next message. */
  pickedMentions = [];
  /** The edit of your message in the input box: {id, text, mentions} (editDraft), or null. */
  editing = null;
  /** New messages of other people since the page showed this conversation the last time. */
  unseen = 0;

  #session;
  #byRid = new Map();
  #cache = new Map(); // talk id -> message entry
  #seen = new Set(); // talk ids in the view
  #fingerprints = new Map(); // matchKey of a message -> true: the paste check between conversations
  #historyShown = 0;
  #loadedUpTo = 0; // the newest id of the loaded history: reply counts are current up to here
  #filling = false; // #show() gives the messages of the history
  #loading = null;
  #loadingOlder = null;
  #newest = 0; // the newest id of a message in the view
  #displayedMax = 0;
  #readTimer = null;
  #sharing = Promise.resolve(); // the files of one send after the files of the send before
  #posting = Promise.resolve(); // Talk numbers the messages in the order they arrive: one post after the other

  constructor(session, room, threadId = 0, threadTitle = "") {
    super((type, e) => session.log.error(`${type} handler`, e));
    this.#session = session;
    this.token = room.token;
    this.threadId = threadId;
    this.threadTitle = threadTitle || "Thread";
    this.key = convKey(room.token, threadId);
    this.room = room;
    this.readByAll = Number(room.lastCommonReadMessage) || 0;
  }

  /** The newest id of the loaded history. */
  get loadedUpTo() {
    return this.#loadedUpTo;
  }

  get isChat() {
    return !isOneToOne(this.room?.type);
  }

  /** "Team", or "Team › 🧵 Thread". */
  get shortTitle() {
    const name = roomName(this.room);
    return this.threadId ? `${name} › 🧵 ${this.threadTitle}` : name;
  }

  /** The title with who reads along: "Team · 5 people · guests". */
  get title() {
    return this.#session.titleOf(this.room, this.shortTitle);
  }

  /** The message entry of a Talk id, or undefined. */
  message(id) {
    return this.#cache.get(id);
  }

  entry(rid) {
    return this.#byRid.get(rid);
  }

  /** A new state of the room from the room list. */
  applyRoom(room) {
    this.room = room;
    this.gone = false;
    const readByAll = Number(room.lastCommonReadMessage) || 0;
    if (readByAll > this.readByAll) {
      this.readByAll = readByAll;
      this.emit("ticks");
    }
  }

  // --- the view ---

  #add(entry) {
    this.entries.push(entry);
    this.#byRid.set(entry.rid, entry);
    if (this.entries.length > ENTRIES_MAX) {
      for (const old of this.entries.splice(0, this.entries.length - ENTRIES_MAX)) {
        this.#byRid.delete(old.rid);
      }
    }
    this.#changed("add", entry);
  }

  /** The event of one entry. While a history fills the entries, the view gets one "reset" at the end. */
  #changed(type, value) {
    if (!this.#filling) {
      this.emit(type, value);
    }
  }

  #remove(rid) {
    const entry = this.#byRid.get(rid);
    if (!entry) {
      return;
    }
    this.#byRid.delete(rid);
    this.entries.splice(this.entries.indexOf(entry), 1);
    this.#changed("remove", rid);
  }

  #replace(entry) {
    const old = this.#byRid.get(entry.rid);
    if (!old) {
      return;
    }
    this.entries[this.entries.indexOf(old)] = entry;
    this.#byRid.set(entry.rid, entry);
    this.#changed("update", entry);
  }

  #clear() {
    this.entries = [];
    this.#byRid.clear();
    this.#seen.clear();
    this.#cache.clear();
  }

  #markSeen(id) {
    this.#seen.add(id);
    if (this.#seen.size > SEEN_MAX) {
      this.#seen.delete(this.#seen.values().next().value);
    }
  }

  /** A line of the add-on. retry: the send that the line can try again. */
  systemLine(text, { error = false, retry = null, rid = "" } = {}) {
    this.#add({
      kind: "system",
      rid: rid || `local-${++localIds}`,
      time: Math.floor(Date.now() / 1000),
      text,
      error,
      retry,
    });
  }

  /** The first line of a history that goes back to the first message. Not in a thread: its first message starts it. */
  startMark() {
    if (!this.threadId && !this.#byRid.has("nctalk-start")) {
      this.systemLine("Start of the conversation.", { rid: "nctalk-start" });
    }
  }

  // --- history ---

  /** Load the history once (the first open). */
  load() {
    this.#loading ||= this.#show(this.#session.historyCount()).then(ok => {
      this.loaded = true;
      if (!ok) {
        this.#loading = null; // the next open tries again
      }
    });
    return this.#loading;
  }

  /** "Load older messages": 100 more messages above the others (event "older"). */
  loadMore() {
    this.#loadingOlder ||= this.#showOlder().finally(() => (this.#loadingOlder = null));
    return this.#loadingOlder;
  }

  /** Can "Load older messages" show more? */
  get hasOlder() {
    return !!this.#historyShown && this.#historyShown < HISTORY_MAX;
  }

  /**
   * The newest `count` visible messages of the history, before the message `before` (0: the newest of all).
   * {all, show, start}: start: they begin with the first message of the conversation. null: an error (a line tells it).
   */
  async #history(count, before = 0) {
    try {
      const { all, isVisible, complete } = await this.#session.sync.history(this.token, {
        threadId: this.threadId,
        want: count,
        before,
      });
      const visible = all.filter(isVisible);
      return { all, show: visible.slice(-count), start: complete && visible.length <= count };
    } catch (e) {
      this.systemLine(`Could not load the messages (${e.message}).`, { error: true });
      return null;
    }
  }

  /** Add the messages of the history to the entries. */
  #fill({ show, start }) {
    if (start) {
      this.startMark();
    }
    show.forEach(m => this.handle(m, { delayed: true }));
  }

  async #showOlder() {
    const count = Math.min(HISTORY_STEP, HISTORY_MAX - this.#historyShown);
    const history = await this.#history(count, this.entries.find(e => e.id)?.id);
    if (!history) {
      return;
    }
    const newer = this.entries;
    this.entries = [];
    this.#filling = true;
    let older;
    try {
      this.#fill(history);
    } finally {
      this.#filling = false;
      older = this.entries;
      this.entries = [...older, ...newer];
    }
    this.#historyShown = history.start ? HISTORY_MAX : this.#historyShown + count;
    this.emit("older", older);
  }

  /** Show the newest `count` visible messages of the history. false: they could not be loaded. */
  async #show(count) {
    const sync = this.#session.sync;
    const history = await this.#history(count);
    if (!history) {
      return false;
    }
    const { all } = history;
    const waiting = this.entries.filter(e => e.pending);
    this.#filling = true;
    try {
      this.#clear();
      this.#fill(history);
      waiting.filter(e => this.pending.has(e.rid)).forEach(e => this.#add(e)); // your messages on their way stay at the end
    } finally {
      this.#filling = false;
      this.emit("reset");
    }
    this.#historyShown = history.start ? HISTORY_MAX : count;
    this.#loadedUpTo = Math.max(this.#loadedUpTo, ...all.map(m => m.id), 0);
    const newest = all.length ? all[all.length - 1].id : 0;
    if (newest > (sync.seen(this.key) ?? 0)) {
      sync.setSeen(this.key, newest); // the catch-up starts after the history
    }
    return true;
  }

  // --- messages from the server ---

  /** The entry of a Talk message. */
  #entryOf(m, extra = {}) {
    const session = this.#session;
    const own = m.actorType === "users" && sameId(m.actorId, session.myId);
    const read = !own && m.id <= session.sync.readUpTo(this.token);
    const deleted = m.messageType === "comment_deleted" || m.deleted === true;
    const params = m.messageParameters && !Array.isArray(m.messageParameters) ? m.messageParameters : {};
    return {
      kind: "msg",
      rid: String(m.id),
      id: m.id,
      who: m.actorId || "Talk",
      actorType: m.actorType || "",
      alias: aliasOf(m),
      own,
      incoming: !own && !read,
      time: m.timestamp,
      delayed: !!extra.delayed,
      mention: !own && fmt.mentionsMe(params, session.myId),
      deleted,
      edited: !!m.lastEditTimestamp && !deleted,
      text: deleted ? "" : typeof m.message === "string" ? m.message : "",
      params,
      markdown: !!m.markdown,
      quote: this.#quoteOf(m),
      reactions: fromReactions(m.reactions),
      reactionsSelf: (m.reactionsSelf || []).map(fromReaction),
      threadTitle: threadOf(m) === m.id ? m.threadTitle || "Thread" : "",
      threadReplies: m.threadReplies || 0,
      images: deleted ? [] : imagesOf(m),
      raw: typeof m.message === "string" ? m.message : "",
      plain: deleted ? "" : fmt.plainText(m.message, m.messageParameters),
      snippet: deleted ? "" : fmt.replySnippet(m),
    };
  }

  /** The quote of a reply: {name, snippet}, {deleted: true}, or null. */
  #quoteOf(m) {
    if (m.parent?.deleted) {
      return { deleted: true };
    }
    // In a thread, Talk sets the thread start as the parent of every reply: no quote for that.
    if (!m.parent?.id || (this.threadId && m.parent.id === this.threadId)) {
      return null;
    }
    return { name: fmt.stripBidi(m.parent.actorDisplayName || m.parent.actorId), snippet: fmt.replySnippet(m.parent) };
  }

  /** A message of this conversation (history or new). Each id one time. */
  handle(m, extra = {}) {
    const pending = this.pending.size ? this.#pendingOf(m) : ""; // the server's copy takes the place of this one
    if (!m?.id || this.#seen.has(m.id) || isHidden(m)) {
      this.#dropPendingRid(pending);
      return;
    }
    if (!this.#filling && m.id <= this.#loadedUpTo) {
      this.#dropPendingRid(pending);
      return; // older than the history in the view (a request that started before the history came)
    }
    this.#markSeen(m.id);
    const delayed = extra.delayed ?? Date.now() - m.timestamp * 1000 > DELAYED_MS;
    if (m.systemMessage) {
      this.#add({
        kind: "system",
        rid: `s${m.id}`,
        id: m.id,
        time: m.timestamp,
        tree: messageTree(m.message, m.messageParameters, false, this.#session.server),
        delayed,
      });
      return;
    }
    const entry = this.#entryOf(m, { delayed });
    bounded(this.#cache, m.id, entry, ENTRIES_MAX);
    this.#newest = Math.max(this.#newest, m.id);
    this.#remember(m);
    this.#session.noteActivity(this.token, m.timestamp);
    if (!this.#filling && entry.incoming) {
      this.unseen++;
      this.emit("unseen");
    }
    if (!this.#takePlace(pending, entry)) {
      this.#dropPendingRid(pending);
      this.#add(entry);
    }
  }

  /** The new state of a message (edit, delete, reaction). */
  updateFromParent(parent) {
    const old = this.#cache.get(parent.id);
    if (!old) {
      return; // not in the view
    }
    let fresh;
    if (parent.deleted && !parent.actorId) {
      fresh = {
        ...old,
        deleted: true,
        edited: false,
        text: "",
        plain: "",
        snippet: "",
        reactions: {},
        reactionsSelf: [],
        images: [],
      };
    } else {
      fresh = this.#entryOf(parent, { delayed: old.delayed });
      fresh.incoming = old.incoming;
      this.#remember(parent); // an edit: the new text counts as well
    }
    fresh.quote = old.quote; // a parent object never carries its own parent
    fresh.threadTitle ||= old.threadTitle; // a message can become a thread start later
    fresh.threadReplies = Math.max(fresh.threadReplies || 0, old.threadReplies || 0);
    if (!("reactions" in parent)) {
      fresh.reactions = old.reactions;
      fresh.reactionsSelf = old.reactionsSelf;
    }
    bounded(this.#cache, parent.id, fresh, ENTRIES_MAX);
    this.#replace(fresh);
  }

  /** A new reply in a thread of this room: its start message counts it. */
  bumpReplies(m) {
    const entry = this.#cache.get(m.threadId);
    if (!entry || m.id <= this.#loadedUpTo) {
      return;
    }
    const fresh = { ...entry, threadTitle: entry.threadTitle || m.threadTitle || "Thread" };
    fresh.threadReplies = (entry.threadTitle ? entry.threadReplies : 0) + 1;
    bounded(this.#cache, entry.id, fresh, ENTRIES_MAX);
    this.#replace(fresh);
  }

  /** The reactions of message id now (the answer to your reaction). */
  setReactions(id, reactions, self) {
    const entry = this.#cache.get(id);
    if (!entry) {
      return;
    }
    const fresh = { ...entry, reactions, reactionsSelf: self };
    bounded(this.#cache, id, fresh, ENTRIES_MAX);
    this.#replace(fresh);
  }

  /** Add your reaction to message id, or remove it (remove: true). */
  react(id, emoji, remove) {
    return this.#session.react(this, id, emoji, remove);
  }

  /** The people who reacted to message id with emoji (n: the count that the page shows). */
  reactorsOf(id, emoji, n) {
    return this.#session.reactorsOf(this, id, emoji, n);
  }

  /** Does the message belong into this conversation? A room shows no thread replies. */
  owns(m) {
    return this.threadId ? threadOf(m) === this.threadId : !isThreadReply(m);
  }

  // --- the paste check between conversations (memory only, never stored or sent) ---

  #remember(m) {
    const k = fmt.matchKey(fmt.plainText(m.message, m.messageParameters));
    if (k) {
      bounded(this.#fingerprints, k, true, ENTRIES_MAX);
    }
  }

  /** True if `key` (outgoing text) contains one of this conversation's messages, or is a part of one. */
  contains(key) {
    for (const fp of this.#fingerprints.keys()) {
      if (key.includes(fp) || fp.includes(key)) {
        return true;
      }
    }
    return false;
  }

  // --- the read marker ---

  /** The page shows the messages up to the newest: Talk gets the read marker 1.5 s later. */
  displayed() {
    if (this.unseen) {
      this.unseen = 0;
      this.emit("unseen");
    }
    const newest = this.#newest;
    if (!newest || newest <= this.#displayedMax) {
      return;
    }
    this.#displayedMax = newest;
    this.#session.platform.clearTimeout(this.#readTimer);
    this.#readTimer = this.#session.platform.setTimeout(
      () => this.#session.markRead(this.token, this.#displayedMax),
      READ_DELAY_MS,
    );
  }

  // --- delivery ticks ---

  /** The tick of an entry: "sending", "failed", "sent", "read", or null (other people, lines). */
  tickOf(entry) {
    if (entry?.pending) {
      return this.pending.get(entry.rid)?.state || null;
    }
    if (entry?.kind !== "msg" || !entry.own || entry.deleted) {
      return null;
    }
    return entry.id <= this.readByAll ? "read" : "sent";
  }

  // --- sending: every write goes through session.guard() ---

  /**
   * Show a message you send before the server has it (only here, never logged). file: a file that you send (sendFiles):
   * a picture shows from your computer, another file with its name and size.
   */
  #showPending(text, referenceId, replyTo, file = null) {
    const rid = `p${referenceId}`;
    const parent = replyTo ? this.#cache.get(replyTo) : null;
    const image = file && pendingImage(rid, file);
    const label = file && `${file.name}${file.size ? ` (${sizeLabel(file.size)})` : ""}`;
    this.pending.set(rid, { state: "sending", path: "" });
    this.#add({
      kind: "msg",
      rid,
      id: 0,
      pending: true,
      who: this.#session.myId || "Talk",
      actorType: "users",
      alias: this.#session.myName || this.#session.myId,
      own: true,
      incoming: false,
      time: Math.floor(Date.now() / 1000),
      delayed: false,
      mention: false,
      deleted: false,
      edited: false,
      text,
      params: file && !image ? { file: { type: "file", name: label } } : {},
      markdown: true,
      quote: parent ? { name: parent.alias || parent.who, snippet: parent.snippet || "" } : null,
      reactions: {},
      reactionsSelf: [],
      threadTitle: "",
      threadReplies: 0,
      images: image ? [image] : [],
      raw: text,
      plain: text,
      snippet: "",
    });
  }

  /** The server's copy is shown (or the message is gone): remove the local one. */
  dropPending(referenceId) {
    this.#dropPendingRid(`p${referenceId}`);
  }

  #dropPendingRid(rid) {
    if (this.pending.delete(rid)) {
      this.#remove(rid);
    }
  }

  /**
   * The rid of your message on its way that m is the server's copy of, or "". A file that arrives without its
   * referenceId (an older Talk): its path tells.
   */
  #pendingOf(m) {
    const rid = `p${m?.referenceId}`;
    if (m?.referenceId && this.pending.has(rid)) {
      return rid;
    }
    if (m?.actorType !== "users" || !sameId(m.actorId, this.#session.myId)) {
      return "";
    }
    const paths = new Set(
      Object.values(m.messageParameters || {})
        .filter(p => p?.type === "file" && p.path)
        .map(p => String(p.path).replace(/^\/+/, "")),
    );
    return [...this.pending].find(([, p]) => p.path && paths.has(p.path))?.[0] || "";
  }

  /**
   * The server's copy goes into the place of your message on its way (rid), when the order of the ids stays right.
   * The view keeps the elements, so the message does not flash. false: not possible.
   */
  #takePlace(rid, entry) {
    const old = this.#byRid.get(rid);
    const at = old ? this.entries.indexOf(old) : -1;
    if (this.#filling || at < 0 || this.entries.some((e, i) => e.id > 0 && i > at !== e.id > entry.id)) {
      return false;
    }
    this.pending.delete(rid);
    this.#byRid.delete(rid);
    this.entries[at] = entry;
    this.#byRid.set(entry.rid, entry);
    this.emit("replace", rid, entry);
    return true;
  }

  #pendingState(referenceId, state) {
    const p = this.pending.get(`p${referenceId}`);
    if (p && p.state !== state) {
      p.state = state;
      this.emit("ticks");
    }
  }

  /** The reply id to send: an integer from this conversation's messages, or 0. */
  #replyId() {
    const id = this.replyTo?.id;
    return Number.isSafeInteger(id) && id > 0 && this.#cache.has(id) ? id : 0;
  }

  /** Reply to message `id` of this conversation. */
  setReply(id) {
    const entry = Number.isSafeInteger(id) && id > 0 ? this.#cache.get(id) : null;
    if (!entry || entry.deleted) {
      return false;
    }
    this.replyTo = { id, name: entry.alias || entry.who, snippet: entry.snippet || "" };
    this.emit("reply");
    return true;
  }

  clearReply(id) {
    if (this.replyTo && (id === undefined || this.replyTo.id === id)) {
      this.replyTo = null;
      this.emit("reply");
    }
  }

  /**
   * Send a message. confirm(title, body): the page asks you (a Promise of true or false). A refused or cancelled
   * send writes a line that tells why.
   */
  async send(text, { confirm }) {
    const session = this.#session;
    const refuse = why => this.systemLine(`Not sent: ${why}`, { error: true });
    const blocked = session.guard(this);
    if (blocked) {
      return refuse(blocked);
    }
    if (/^\/(?!\/)/.test(text)) {
      return refuse("a text that starts with / is a Talk command. Start with // to send a slash.");
    }
    if (text.startsWith("//")) {
      text = text.slice(1);
    }
    // :tada: -> 🎉 (gemoji aliases, not inside code). The server's copy shows the result.
    text = fmt.expandShortcodes(text, session.shortcodes);
    if (!(await session.checkOutgoing(this, text, "Send this message?", confirm))) {
      return refuse("cancelled.");
    }
    session.setActive(this.token);
    const replyTo = this.#replyId();
    const referenceId = randomReferenceId();
    this.#showPending(text, referenceId, replyTo); // at once, with a "sending" tick; the server's copy replaces it
    const picked = this.pickedMentions;
    this.pickedMentions = [];
    if (await this.#post(mentionText(text, picked), referenceId, replyTo)) {
      this.clearReply(replyTo || undefined);
    }
  }

  /** @returns {Promise<boolean>} true when Talk accepted the message */
  #post(text, referenceId, replyTo = 0) {
    const result = this.#posting.then(() => this.#postNow(text, referenceId, replyTo));
    this.#posting = result.catch(() => {});
    return result;
  }

  async #postNow(text, referenceId, replyTo) {
    const session = this.#session;
    try {
      const posted = await session.sync.post(this.token, {
        message: session.emoji.toMessage(text),
        referenceId,
        threadId: this.threadId,
        replyTo: replyTo && this.#cache.has(replyTo) ? replyTo : 0,
      });
      session.log.info(`sent ${this.token} id ${posted?.id}`);
      if (this.threadId && posted?.id && threadOf(posted) !== this.threadId) {
        // Talk posts into the main conversation when the thread no longer exists (same room, same people).
        this.threadGone = true;
        this.systemLine(
          "Posted in the main conversation: this thread no longer exists. Nothing more can be sent here.",
          {
            error: true,
          },
        );
      }
      if (posted?.id) {
        await session.sync.deliver(session.rooms.get(this.token) || this.room, posted);
      }
      this.dropPending(referenceId); // also when Talk posted it elsewhere, or the copy was there before
      return true;
    } catch (e) {
      this.#pendingState(referenceId, "failed");
      session.log.warn(`send ${this.token}`, e);
      this.systemLine(`Not sent (${e.message}). Right-click this line to retry.`, {
        error: true,
        retry: { text, referenceId, replyTo },
      });
      return false;
    }
  }

  /** Send again. After a timeout the first try may have arrived: its referenceId tells. */
  async retry(line) {
    const r = line?.retry;
    if (!r) {
      return;
    }
    const session = this.#session;
    const blocked = session.guard(this);
    if (blocked) {
      this.systemLine(`Not sent: ${blocked}`, { error: true });
      return;
    }
    if (r.jobs) {
      r.jobs.forEach(job => this.#pendingState(job.referenceId, "sending"));
      line.retry = null; // a new failure writes a new line
      await this.#sendJobs(r.jobs);
      return;
    }
    try {
      if (await this.#arrived(r.referenceId)) {
        this.systemLine("The message was already delivered. It was not sent again.");
        return;
      }
    } catch (e) {
      this.systemLine("Not sent: cannot check whether the first attempt arrived.", { error: true });
      return;
    }
    this.#pendingState(r.referenceId, "sending");
    if (await this.#post(r.text, r.referenceId, r.replyTo || 0)) {
      this.clearReply(r.replyTo || undefined);
    }
  }

  /** Did an earlier try of this send arrive? Then its message shows. */
  async #arrived(referenceId) {
    const { sync, rooms } = this.#session;
    const found = await sync.findSent(this.token, referenceId);
    if (found) {
      await sync.deliver(rooms.get(this.token) || this.room, found);
      this.dropPending(referenceId);
    }
    return !!found;
  }

  /**
   * The actions of the context menu of an entry: [{kind, label, run}]. confirm(title, body): the page asks you
   * (delete). show(conv): the page shows a conversation (Open thread).
   */
  actionsFor(entry, { confirm, show } = {}) {
    if (!this.#session.connected) {
      return [];
    }
    if (entry?.retry) {
      return [{ kind: "retry", label: "Retry sending", run: () => this.retry(entry) }];
    }
    const more = this.hasOlder ? [{ kind: "more", label: "Load older messages", run: () => this.loadMore() }] : [];
    const message = entry?.kind === "msg" && entry.id ? this.#cache.get(entry.id) : null;
    if (!message || message.deleted) {
      return more;
    }
    const id = message.id;
    const self = new Set(message.reactionsSelf || []);
    const actions = this.#session.quickReactions().map(emoji => ({
      kind: "react",
      label: (self.has(emoji) ? "Remove my " : "React ") + emoji,
      emoji,
      run: () => this.react(id, emoji, self.has(emoji)),
    }));
    actions.push({ kind: "reply", label: "Reply", run: () => this.setReply(id) });
    if (message.own) {
      if (this.canEdit(message)) {
        actions.push({ kind: "edit", label: "Edit message", run: () => this.startEdit(id) });
      }
      actions.push({ kind: "delete", label: "Delete message…", run: () => this.deleteMessage(id, { confirm }) });
    }
    if (message.threadTitle && !this.threadId) {
      const title = message.threadTitle;
      actions.push({
        kind: "thread",
        label: "Open thread",
        run: () => show?.(this.#session.thread(this.token, id, title)),
      });
    }
    if (message.plain) {
      actions.push({ kind: "copy", label: "Copy text", text: message.plain });
    }
    return actions.concat(more);
  }

  // --- the edit of your own message: in the input box, Enter saves, Escape cancels ---

  /**
   * Talk's rules for an edit: your own message with a text that the input box can show, at most 24 hours old
   * (Note to self: any age, if the server has the feature).
   */
  canEdit(message) {
    const features = this.#session.features;
    const room = this.#session.rooms.get(this.token) || this.room;
    const age = Date.now() / 1000 - (message?.time || 0);
    const noLimit = room?.type === T.NOTE_TO_SELF && features.has("edit-messages-note-to-self");
    return (
      !!message?.own &&
      !message.deleted &&
      features.has("edit-messages") &&
      (age < EDIT_MAX_AGE_S || noLimit) &&
      editDraft(message.raw, message.params) !== null
    );
  }

  /** Start the edit of message `id`: the input box shows its text (editing). */
  startEdit(id) {
    const message = this.#cache.get(id);
    const draft = message && this.canEdit(message) ? editDraft(message.raw, message.params) : null;
    if (!draft) {
      return false;
    }
    this.clearReply();
    this.editing = { id, ...draft };
    this.emit("edit");
    return true;
  }

  endEdit() {
    if (this.editing) {
      this.editing = null;
      this.emit("edit");
    }
  }

  /**
   * Save the edit with the text of the input box. mentions: the people in the text (the @ list and editDraft).
   * confirm(title, body): the page asks you (a secret, text from another conversation).
   *
   * @returns {Promise<boolean>} true when the edit is done (saved, or no change): the edit ends
   */
  async saveEdit(newText, mentions, { confirm }) {
    const id = this.editing?.id;
    const session = this.#session;
    const blocked = session.guard(this) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      this.systemLine(`Not edited: ${blocked}`, { error: true });
      return false;
    }
    const message = this.#cache.get(id);
    const typed = String(newText ?? "").trim();
    if (!message || !typed) {
      return false;
    }
    if (typed === editDraft(message.raw, message.params)?.text.trim()) {
      this.endEdit();
      return true;
    }
    const text = mentionText(typed, mentions);
    if (!(await session.checkEdit(this, text, confirm))) {
      return false;
    }
    try {
      await session.sync.edit(this.token, id, session.emoji.toMessage(text));
    } catch (e) {
      session.log.warn(`edit ${this.token}/${id}`, e);
      this.systemLine(`Not edited: ${editRefusal(e)}`, { error: true });
      return false;
    }
    if (this.editing?.id === id) {
      this.endEdit();
    }
    return true;
  }

  /** Delete your message `id` for everyone, after the question. */
  async deleteMessage(id, { confirm }) {
    const session = this.#session;
    const blocked = session.guard(this) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      this.systemLine(`Not deleted: ${blocked}`, { error: true });
      return;
    }
    const room = session.rooms.get(this.token) || this.room;
    const title = "Delete this message for everyone?";
    if (!(await confirm(title, this.confirmBody(room, ["This cannot be undone."], "")))) {
      return;
    }
    try {
      await session.sync.deleteMessage(this.token, id);
      if (this.editing?.id === id) {
        this.endEdit();
      }
    } catch (e) {
      session.log.warn(`delete ${this.token}/${id}`, e);
      this.systemLine(`Delete failed (${e.message}).`, { error: true });
    }
  }

  // --- files: upload into your private attachment folder (FileService), then the share into this conversation ---

  /**
   * Send files: each one goes into your private attachment folder, then into the room as a share (Talk shows each
   * file as a message). The conversation shows them at once. files: [{name, size, blob, width, height}], or a picture
   * from the picker that is in your files already: [{name, thumb, ready: async () => ({path, size})}]. The caption
   * (the text of the input box, with the people you picked) and the reply go with the first file. accepted(): the
   * checks are done and the files show, so the input card can take the next message.
   *
   * @returns {Promise<boolean>} true when all files were shared
   */
  async sendFiles(files, caption, { confirm, accepted = () => {} }) {
    const session = this.#session;
    const refuse = why => {
      this.systemLine(`Not sent: ${why}`, { error: true });
      return false;
    };
    const blocked = session.guard(this);
    if (blocked) {
      return refuse(blocked);
    }
    if (!files?.length) {
      return false;
    }
    if (files.some(f => !f.ready && (!(f.size >= 0) || f.size > ATTACH_MAX))) {
      return refuse("a file is larger than 100 MB.");
    }
    caption = fmt.expandShortcodes(String(caption || "").trim(), session.shortcodes);
    const room = session.rooms.get(this.token) || this.room;
    const list = files.map(f => `«${safeFileName(f.name)}» (${Math.ceil((f.size || 0) / 1024)} kB)`).join(", ");
    const extra = room.type === T.PUBLIC ? [`Files: ${list}`] : [];
    const title = files.length > 1 ? "Send these files?" : "Send this file?";
    if (!(await session.checkOutgoing(this, caption, title, confirm, extra))) {
      return refuse("cancelled.");
    }
    try {
      if (files.some(f => !f.ready)) {
        session.files.attachRoot(); // the setting of the folder is valid
      }
    } catch (e) {
      return refuse(e.message);
    }
    session.setActive(this.token);
    const replyTo = this.#replyId();
    const mentions = this.pickedMentions;
    this.pickedMentions = [];
    const jobs = files.map((file, i) => {
      const first = i === 0;
      const job = { file, referenceId: randomReferenceId(), path: "", upload: null, shared: false, meta: {} };
      if (this.threadId) {
        job.meta.threadId = this.threadId;
      }
      if (first && caption) {
        job.meta.caption = session.emoji.toMessage(mentionText(caption, mentions));
      }
      if (first && replyTo) {
        job.meta.replyTo = replyTo;
      }
      this.#showPending(first ? caption : "", job.referenceId, first ? replyTo : 0, file);
      return job;
    });
    if (replyTo) {
      this.clearReply(replyTo);
    }
    accepted();
    return this.#sendJobs(jobs);
  }

  /**
   * Upload the files of a send (some at the same time) and share them in their order. A failure stops the send: a line
   * offers Retry for the files that are not shared.
   */
  async #sendJobs(jobs) {
    const session = this.#session;
    const service = session.files;
    let folder = null; // the check of the folder: once for each try
    const target = () =>
      (folder ||= (async () => {
        const t = service.attachRoot();
        await service.ensurePrivateFolder(t.root);
        return t;
      })());
    const upload = job =>
      (job.upload ||= (async () => {
        try {
          job.path = job.file.ready
            ? (await job.file.ready()).path
            : await service.uploadFile(await target(), job.file);
          const pending = this.pending.get(`p${job.referenceId}`);
          if (pending) {
            pending.path = job.path.replace(/^\/+/, "");
          }
        } catch (e) {
          job.upload = null;
          throw e;
        }
      })());
    let stopped = false;
    runPool(jobs, UPLOADS, upload, () => stopped).catch(() => {}); // the shares below get the error
    const shares = this.#sharing.then(async () => {
      let sent = 0;
      try {
        for (const job of jobs) {
          await upload(job);
          await this.#shareJob(job);
          sent++;
        }
        return true;
      } catch (e) {
        stopped = true;
        session.log.warn(`file ${this.token}`, e);
        const rest = jobs.slice(sent);
        rest.forEach(job => this.#pendingState(job.referenceId, "failed"));
        const some = sent ? `${sent} of ${jobs.length} files were sent. ` : "";
        const why = e.message.replace(/^Not sent: /, "").replace(/[.\s]*$/, ".");
        this.systemLine(`Not sent: ${some}${why} Right-click this line to retry.`, {
          error: true,
          retry: { jobs: rest },
        });
        return false;
      }
    });
    this.#sharing = shares;
    return shares;
  }

  /** Share an uploaded file into the room. After a timeout, an earlier try may have arrived. */
  async #shareJob(job) {
    const session = this.#session;
    const blocked = session.guard(this);
    if (blocked) {
      throw new Error(blocked);
    }
    if (job.shared && (await this.#arrived(job.referenceId))) {
      return;
    }
    job.shared = true;
    await session.files.shareIntoRoom(this.token, job.path, job.meta, job.referenceId);
    // The server's copy replaces the local one (#pendingOf). Not seen in time: it goes.
    session.platform.setTimeout(() => this.dropPending(job.referenceId), PENDING_FILE_MS);
  }

  /** The text of the confirmation of an outgoing text. */
  confirmBody(room, reasons, text) {
    const lines = String(text || "").split("\n");
    let preview = lines.slice(0, 6).join("\n");
    if (preview.length > 400) {
      preview = preview.slice(0, 400);
    }
    if (preview.length < String(text || "").length) {
      preview += "\n…";
    }
    return (
      `Conversation: ${this.title} (${typeName(room.type)})\n\n` +
      reasons.join("\n") +
      (text ? `\n\n────────\n${preview}` : "")
    );
  }

  /** Can the session send here? The reason why not, or null. */
  writeCheck(room) {
    if (!room || this.gone) {
      return "you are no longer a member of this conversation.";
    }
    if (this.threadGone) {
      return "this thread no longer exists. Write in the main conversation.";
    }
    if (!TOKEN_RE.test(this.token)) {
      return "invalid conversation.";
    }
    if (room.type !== T.NOTE_TO_SELF && this.#session.setting("sendMode") !== "all") {
      return 'the setting "Where you can send messages" is "Only Note to self".';
    }
    if (room.readOnly) {
      return "the conversation is read-only.";
    }
    return null;
  }

  /** The conversation is not shown any more: no read marker. */
  close() {
    this.#session.platform.clearTimeout(this.#readTimer);
  }
}
