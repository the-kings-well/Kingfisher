// Fakes of the Thunderbird modules that the add-on imports with resource: URLs (see register.mjs): the chat core
// (jsProtoHelper, IMServices, imXPCOMUtils) and the Timer module. The chat core part does what the tests need: it
// keeps the settings of an account and records what the add-on writes into a conversation.
import { clock } from "./clock.mjs";

export const { setTimeout, clearTimeout, setInterval, clearInterval } = clock;

/** Every conversation that the add-on made, in order (IMServices.conversations.getConversations). */
const conversations = [];
const uiConversations = new WeakMap(); // conversation -> the chat core's UI conversation for it
let uiIds = 1;

export const IMServices = {
  conversations: {
    addConversation: c => conversations.push(c),
    removeConversation(c) {
      const i = conversations.indexOf(c);
      if (i >= 0) {
        conversations.splice(i, 1);
      }
    },
    getConversations: () => [...conversations],
    getUIConversation(c) {
      if (!uiConversations.has(c)) {
        uiConversations.set(c, {
          id: uiIds++,
          target: c,
          unreadIncomingMessageCount: 0,
          markAsRead() {
            this.unreadIncomingMessageCount = 0;
          },
        });
      }
      return uiConversations.get(c);
    },
  },
  contacts: {
    added: [],
    accountBuddyAdded(b) {
      this.added.push(b);
    },
    getAccountBuddyByNameAndAccount: () => null,
  },
  accounts: { getAccounts: () => [] },
  tags: { defaultTag: { id: 1 } },
};

export function nsSimpleEnumerator(items) {
  this.items = items;
}

/**
 * Each conversation records the add-on's writes in `log`: {op: "new" | "upd" | "rm", who, text, props, rid}.
 * `notes` records its notifications to the UI.
 */
export const GenericConversationPrototype = {
  _init(account, name) {
    this._account = account;
    this._name = name;
    this.log = [];
    this.notes = [];
    IMServices.conversations.addConversation(this);
  },
  get name() {
    return this._name;
  },
  get account() {
    return this._account?.imAccount;
  },
  writeMessage(who, text, props) {
    this.log.push({ op: "new", who, text, props });
  },
  updateMessage(who, text, props) {
    this.log.push({ op: "upd", who, text, props });
  },
  removeMessage(rid) {
    this.log.push({ op: "rm", rid });
  },
  notifyObservers(subject, topic, data) {
    this.notes.push({ subject, topic, data });
  },
  setTopic(topic) {
    this.topic = topic;
  },
  close() {
    IMServices.conversations.removeConversation(this);
  },
  unInit() {},
  _convIconFilename: "",
  get convIconFilename() {
    return this._convIconFilename;
  },
  set convIconFilename(v) {
    this._convIconFilename = v;
    this.notifyObservers(this, "update-conv-icon");
  },
};

export const GenericConvChatPrototype = {
  __proto__: GenericConversationPrototype,
  _init(account, name, nick) {
    this._participants = new Map();
    this.nick = nick;
    GenericConversationPrototype._init.call(this, account, name);
  },
  getParticipants() {
    return [...this._participants.values()];
  },
  removeParticipant(n) {
    if (this._participants.has(n)) {
      this.notifyObservers(null, "chat-buddy-remove", n);
      this._participants.delete(n);
    }
  },
};

export const GenericConvChatBuddyPrototype = {
  alias: "",
  moderator: false,
  founder: false,
  get name() {
    return this._name;
  },
};

export const GenericAccountBuddyPrototype = {
  _init(account, buddy, tag, userName) {
    this._account = account;
    this._buddy = buddy;
    this._tag = tag;
    this._userName = userName;
  },
  get userName() {
    return this._userName;
  },
  get normalizedName() {
    return String(this._userName).toLowerCase();
  },
  setStatus(type, message) {
    this.status = [type, message];
  },
  remove() {
    this.removed = true;
  },
};

export const GenericConvIMPrototype = {};
export const GenericMessagePrototype = { _init() {} };
export const GenericProtocolPrototype = {};

/**
 * The account part of the chat core. The settings come from imAccount.options, else from the protocol defaults.
 * imAccount.events records the connection reports.
 */
export const GenericAccountPrototype = {
  _init(protocol, imAccount) {
    this.protocol = protocol;
    this.imAccount = imAccount;
    this._connected = false;
  },
  get name() {
    return this.imAccount?.name;
  },
  get prefs() {
    return this.imAccount?.prefs;
  },
  _option(name) {
    const options = this.imAccount?.options || {};
    return name in options ? options[name] : this.protocol?.options?.[name]?.default;
  },
  getInt(name) {
    return this._option(name);
  },
  getString(name) {
    return this._option(name);
  },
  getBool(name) {
    return this._option(name);
  },
  LOG() {},
  WARN() {},
  get connected() {
    return this._connected;
  },
  reportConnecting() {
    this.imAccount?.events.push("connecting");
  },
  reportConnected() {
    this._connected = true;
    this.imAccount?.events.push("connected");
  },
  reportDisconnecting(reason, message) {
    this._connected = false;
    this.imAccount?.events.push(`disconnecting: ${message}`);
  },
  reportDisconnected() {
    this._connected = false;
    this.imAccount?.events.push("disconnected");
  },
  normalize(n) {
    return String(n).toLowerCase();
  },
};
