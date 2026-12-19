// The chrome globals that the add-on uses (Services, Ci, Cc, ChromeUtils, IOUtils, PathUtils), as fakes. Services
// keeps the prefs in memory and records the dialogs and the observer notifications (see dialogs, notified).
// IOUtils keeps files in memory (IOUtils.files). Cc gives a fake idle service (idle); other XPCOM objects are
// inert proxies.

const inert = () =>
  new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 1 : k === "then" ? undefined : inert()),
    apply: () => inert(),
    construct: () => inert(),
  });

/**
 * The dialogs that the add-on opened, and the answers that the next dialogs give. confirm: the button index
 * (1 = Cancel, the default button). select: the index of the picked item, or null for Cancel.
 */
export const dialogs = { list: [], confirm: 1, select: null, prompt: null };
/** The topics of all observer notifications. */
export const notified = [];
/** The conversations that the mail window opened in the chat tab (their names), in order. */
export const focused = [];
/** The chrome windows that the add-on opened (Services.ww.openWindow): {url, name, closed}. */
export const windows = [];

const mailWindow = {
  document: {
    getElementById: id =>
      id === "tabmail" ? { openTab: (type, { conv }) => type === "chat" && focused.push(conv.target.name) } : null,
  },
};

/**
 * The websockets that the add-on opened. A fake server answers through WebSocket.server(socket, data), and
 * sends with socket.receive(data).
 */
export const sockets = [];
class WebSocket {
  static server = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0;
    sockets.push(this);
    setImmediate(() => {
      if (!this.closed) {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }
  send(data) {
    this.sent.push(String(data));
    WebSocket.server?.(this, String(data));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  receive(data) {
    if (!this.closed) {
      this.onmessage?.({ data });
    }
  }
}
export { WebSocket };

const prefs = new Map();
const observers = new Map(); // topic -> Set of observers
const getter = (k, d) => (prefs.has(k) ? prefs.get(k) : d);
const setter = (k, v) => void prefs.set(k, v);

globalThis.Services = {
  prefs: {
    getBoolPref: getter,
    getIntPref: getter,
    getStringPref: getter,
    getCharPref: getter,
    setBoolPref: setter,
    setIntPref: setter,
    setStringPref: setter,
    setCharPref: setter,
    clearUserPref: k => void prefs.delete(k),
    prefHasUserValue: k => prefs.has(k),
  },
  obs: {
    addObserver(o, topic) {
      (observers.get(topic) || observers.set(topic, new Set()).get(topic)).add(o);
    },
    removeObserver(o, topic) {
      observers.get(topic)?.delete(o);
    },
    notifyObservers(subject, topic, data) {
      notified.push(topic);
      for (const o of [...(observers.get(topic) || [])]) {
        (typeof o === "function" ? o : o.observe.bind(o))(subject, topic, data);
      }
    },
  },
  prompt: {
    BUTTON_POS_0: 1,
    BUTTON_POS_1: 256,
    BUTTON_TITLE_IS_STRING: 127,
    BUTTON_TITLE_CANCEL: 1,
    BUTTON_POS_1_DEFAULT: 256,
    confirmEx(w, title, body) {
      dialogs.list.push({ kind: "confirm", title, body });
      return dialogs.confirm;
    },
    confirm(w, title, body) {
      dialogs.list.push({ kind: "confirm", title, body });
      return dialogs.confirm === 0;
    },
    alert(w, title, body) {
      dialogs.list.push({ kind: "alert", title, body });
    },
    select(w, title, text, labels, out) {
      dialogs.list.push({ kind: "select", title, labels });
      if (dialogs.select === null) {
        return false;
      }
      out.value = dialogs.select;
      return true;
    },
    prompt(w, title, text, value) {
      dialogs.list.push({ kind: "prompt", title, body: text });
      if (dialogs.prompt === null) {
        return false;
      }
      value.value = dialogs.prompt;
      return true;
    },
  },
  wm: { getMostRecentWindow: type => (type === "mail:3pane" ? mailWindow : null), getEnumerator: () => [] },
  appShell: { createWindowlessBrowser: () => ({ document: { defaultView: { WebSocket } }, close() {} }) },
  ww: {
    openWindow(parent, url, name) {
      const win = {
        url,
        name,
        closed: false,
        close() {
          this.closed = true;
        },
        focus() {},
      };
      windows.push(win);
      return win;
    },
  },
  xulStore: inert(),
};
globalThis.Ci = inert();
/** Thunderbird's idle service: idle.set(true) tells its observers that the computer is idle. */
export const idle = {
  idleTime: 0,
  observers: new Set(),
  addIdleObserver(o) {
    this.observers.add(o);
  },
  removeIdleObserver(o) {
    this.observers.delete(o);
  },
  set(on) {
    for (const o of [...this.observers]) {
      o.observe(null, on ? "idle" : "active");
    }
  },
};
const XPCOM_SERVICES = { "@mozilla.org/widget/useridleservice;1": idle };
globalThis.Cc = new Proxy(
  {},
  { get: (t, id) => (id in XPCOM_SERVICES ? { getService: () => XPCOM_SERVICES[id] } : inert()) },
);
globalThis.Cr = inert();
globalThis.Components = inert();
globalThis.ChromeUtils = inert();

globalThis.PathUtils = {
  profileDir: "/profile",
  join: (...p) => p.join("/"),
  filename: p => p.split("/").pop(),
};
globalThis.IOUtils = {
  files: new Map(),
  async makeDirectory() {},
  async write(p, b) {
    this.files.set(p, b);
  },
  async read(p) {
    if (!this.files.has(p)) {
      throw new Error("absent");
    }
    return this.files.get(p);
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
    return JSON.parse(await this.read(p));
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
