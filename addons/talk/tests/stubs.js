import GLib from "gi://GLib";
globalThis.btoa ??= s => GLib.base64_encode(Uint8Array.from(s, c => c.charCodeAt(0)));
// URL for gjs (Thunderbird has it built in): parsed by GLib.Uri, an independent RFC 3986 parser.
if (typeof globalThis.URL === "undefined") {
  globalThis.URL = class {
    constructor(s) {
      let u;
      try {
        u = GLib.Uri.parse(String(s), GLib.UriFlags.HAS_PASSWORD | GLib.UriFlags.ENCODED);
      } catch (e) {
        throw new TypeError("Invalid URL: " + s, { cause: e });
      }
      this.protocol = u.get_scheme() + ":";
      this.username = u.get_user() || "";
      this.password = u.get_password() || "";
      this.hostname = u.get_host() || "";
      const port = u.get_port();
      this.port = port > 0 ? String(port) : "";
      this.pathname = u.get_path() || "/";
      const q = u.get_query();
      this.search = q ? "?" + q : "";
      const f = u.get_fragment();
      this.hash = f ? "#" + f : "";
      const self = this;
      this.searchParams = {
        set(k, v) {
          self.search += (self.search ? "&" : "?") + encodeURIComponent(k) + "=" + encodeURIComponent(v);
        },
      };
    }
    get href() {
      return this.toString();
    }
    get origin() {
      return `${this.protocol}//${this.hostname}${this.port ? ":" + this.port : ""}`;
    }
    toString() {
      return this.origin + this.pathname + this.search + this.hash;
    }
  };
}
const anyProxy = () =>
  new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 1 : anyProxy()),
    apply: () => anyProxy(),
    construct: () => anyProxy(),
  });
globalThis.Ci = anyProxy();
globalThis.Cc = anyProxy();
globalThis.Services = anyProxy();
globalThis.Components = anyProxy();
globalThis.ChromeUtils = anyProxy();
globalThis.crypto ??= {
  getRandomValues(a) {
    for (let i = 0; i < a.length; i++) {
      a[i] = (Math.random() * 256) | 0;
    }
    return a;
  },
};
// talkMedia (image cache): in-memory fakes
globalThis.crypto.subtle ??= {
  async digest(alg, data) {
    const out = new Uint8Array(32);
    new Uint8Array(data).forEach((b, i) => {
      out[i % 32] = (out[i % 32] * 31 + b) & 255;
    });
    return out.buffer;
  },
};
globalThis.PathUtils ??= {
  profileDir: "/tmp/nctalk-test-profile",
  join: (...p) => p.join("/"),
  filename: p => p.split("/").pop(),
};
globalThis.IOUtils ??= {
  files: new Map(),
  async makeDirectory() {},
  async write(p, b) {
    this.files.set(p, b);
  },
  async remove(p) {
    for (const k of [...this.files.keys()]) {
      if (k === p || k.startsWith(p + "/")) {
        this.files.delete(k);
      }
    }
  },
  async exists(p) {
    return this.files.has(p);
  },
  async readJSON(p) {
    if (!this.files.has(p)) {
      throw new Error("absent");
    }
    return JSON.parse(this.files.get(p));
  },
  async writeJSON(p, o) {
    this.files.set(p, JSON.stringify(o));
  },
  async getChildren(dir) {
    const out = new Set();
    for (const k of this.files.keys()) {
      if (k.startsWith(dir + "/")) {
        out.add(dir + "/" + k.slice(dir.length + 1).split("/")[0]);
      }
    }
    return [...out];
  },
};
export const GenericConversationPrototype = {
  _init(acc, name) {
    this._account = acc;
    this._name = name;
    this.log = [];
    this.notes = [];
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
    this.notes?.push({ subject, topic, data });
  },
  setTopic() {},
  close() {},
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
  _init(acc, name, nick) {
    this._participants = new Map();
    this.nick = nick;
    GenericConversationPrototype._init.call(this, acc, name);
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
  _init(acc, buddy, tag, userName) {
    this._account = acc;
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
  setStatus(t, m) {
    this.status = [t, m];
  },
  remove() {},
};
export function nsSimpleEnumerator(items) {
  this.items = items;
}
export const GenericConvIMPrototype = {},
  GenericMessagePrototype = { _init() {} },
  GenericProtocolPrototype = {};
export const GenericAccountPrototype = {
  _init() {},
  getInt(n) {
    return this._opts[n];
  },
  getString(n) {
    return this._opts[n];
  },
  getBool(n) {
    return this._opts[n];
  },
  LOG() {},
  WARN(m) {
    print("WARN", m);
  },
  get connected() {
    return true;
  },
  normalize(n) {
    return String(n).toLowerCase();
  },
};
export const IMServices = {
  conversations: { getUIConversation: () => null },
  contacts: {
    added: [],
    accountBuddyAdded(b) {
      this.added.push(b);
    },
    getAccountBuddyByNameAndAccount() {
      return null;
    },
  },
  tags: { defaultTag: { id: 1 } },
};
export const setTimeout = () => 0,
  clearTimeout = () => {},
  setInterval = () => 0,
  clearInterval = () => {};
