// A fake Nextcloud Talk server behind fetch(), with new state for each test. The add-on talks to it through its
// real client (talkClient), so a test checks the behaviour by the requests (talk.requests) and by what the account
// writes into its conversations. Made-up rooms, people and messages only.
//
// Answers have the formats of Talk 22+ (as devtest/mockserver.py). A test changes an answer with
// talk.route(method, pathPattern, handler): the newest route first; a handler that returns undefined passes the
// request on.
import { readFileSync } from "node:fs";
import { clock } from "./clock.mjs";
import { WebSocket, sockets } from "./sockets.mjs";

export const SERVER = "https://cloud.example";
const PUSH_URL = "wss://cloud.example/push/ws";
const ADDON = new URL("../../", import.meta.url);
const SPREED = "/ocs/v2.php/apps/spreed/api";
const US = "/ocs/v2.php/apps/user_status/api/v1";
/** The check of Nextcloud (EmojiHelper::isValidSingleEmoji) and the length of its database column. */
export const isReaction = text =>
  [...new Intl.Segmenter("en").segment(text)].length === 1 &&
  /^[\p{Emoji}\p{Emoji_Component}\p{Extended_Pictographic}]{1,32}$/u.test(text) &&
  !/^[\d#*]$/.test(text);

const HIDDEN = new Set(["message_edited", "message_deleted", "reaction", "reaction_deleted", "reaction_revoked"]);
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=="),
  c => c.charCodeAt(0),
);

/** A chat message as Talk sends it. */
export function message(id, text, extra = {}) {
  return {
    id,
    actorType: "users",
    actorId: "bob",
    actorDisplayName: "Bob",
    timestamp: Math.floor(Date.now() / 1000) - 60,
    message: text,
    messageParameters: [],
    systemMessage: "",
    messageType: "comment",
    reactions: {},
    threadId: id,
    ...extra,
  };
}

/** A room as the room list gives it. type: 1 one-to-one, 2 group, 6 note to self. */
export function room(token, type, displayName, extra = {}) {
  return {
    token,
    type,
    name: type === 1 ? displayName.toLowerCase() : token,
    displayName,
    lastMessage: [],
    lastActivity: Math.floor(Date.now() / 1000),
    unreadMessages: 0,
    lastReadMessage: 0,
    readOnly: 0,
    participantType: 3,
    ...extra,
  };
}

/** An OCS answer for talk.route(): the status, the data and the headers. */
export const ocs = (status, data = null, headers = {}) => ({ status, data, headers });
const json = ocs;
const clone = o => JSON.parse(JSON.stringify(o));

function folderXml(entries) {
  const props = e =>
    `<d:propstat><d:prop><d:getetag>&quot;${e.etag || "e"}&quot;</d:getetag>` +
    (e.bytes ? `<d:getcontentlength>${e.bytes.length}</d:getcontentlength>` : "") +
    (e.id ? `<oc:fileid>${e.id}</oc:fileid>` : "") +
    `<oc:share-types>${(e.shareTypes || []).map(t => `<oc:share-type>${t}</oc:share-type>`).join("")}</oc:share-types>` +
    `<oc:permissions>${e.permissions ?? "RGDNVCK"}</oc:permissions><nc:mount-type>${e.mount || ""}</nc:mount-type>` +
    `</d:prop></d:propstat>`;
  return (
    '<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">' +
    entries.map(e => `<d:response><d:href>${e.href}</d:href>${props(e)}</d:response>`).join("") +
    "</d:multistatus>"
  );
}

/** The state of the fake server and the methods that tests use. */
function newState({ me, users, participants }) {
  const waiting = new Set(); // long polls: {token, wake}
  const talk = {
    me,
    rooms: new Map(),
    feed: {},
    users,
    participants,
    notifications: [],
    events: [],
    shares: [],
    files: new Map(), // DAV path -> {bytes, type, etag}
    folders: new Map(), // DAV path -> {shareTypes, permissions, mount}
    status: { status: "online", statusIsUserDefined: false, icon: null, message: null, messageId: null, clearAt: null },
    predefined: [
      { id: "meeting", icon: "📅", message: "In a meeting", clearAt: { type: "period", time: 3600 } },
      { id: "call", icon: "💬", message: "In a call", clearAt: null, visible: false },
    ],
    /**
     * Every request: {method, path, query, body, at, headers, redirect, credentials, host}. at: the fake time.
     * host: only for requests to other hosts.
     */
    requests: [],
    rev: 1,
    nextId: 1,
    open: 0,

    /** Change the answer to some requests. pattern: a RegExp or the exact path. */
    route(method, pattern, handler) {
      talk._routes.unshift({ method, pattern, handler });
      return talk;
    },

    /** The requests that change something (all but GET), optionally only those to paths with `part`. */
    sent(part = "") {
      return talk.requests.filter(r => r.method !== "GET" && !r.host && r.path.includes(part));
    },

    /** The GET requests to paths with `part`. */
    got(part = "") {
      return talk.requests.filter(r => r.method === "GET" && !r.host && r.path.includes(part));
    },

    /** A new message in a room, from another person unless extra.actorId is given. Returns the message. */
    say(token, text, extra = {}) {
      const m = message(extra.id || talk.nextId, text, { timestamp: Math.floor(Date.now() / 1000), ...extra });
      talk.addMessage(token, m);
      return m;
    },

    addMessage(token, m) {
      (talk.feed[token] ||= []).push(m);
      talk.nextId = Math.max(talk.nextId, m.id + 1);
      const r = talk.rooms.get(token);
      if (r && !HIDDEN.has(m.systemMessage)) {
        r.lastMessage = clone(m);
        r.lastActivity = m.timestamp;
        if (m.actorId !== me) {
          r.unreadMessages = (r.unreadMessages || 0) + 1;
        }
        talk.touch(token); // Talk does not change the room list for edits and reactions
      }
      for (const w of [...talk._waiting]) {
        if (w.token === token) {
          w.wake();
        }
      }
    },

    /** A Talk notification about a room, and a push of it to the open notify_push websockets. */
    push(token) {
      const id = talk.notifications.reduce((n, x) => Math.max(n, x.notification_id), 0) + 1;
      talk.notifications.push({ notification_id: id, app: "spreed", object_type: "chat", object_id: token });
      for (const s of sockets) {
        if (s.url === PUSH_URL && s.authenticated) {
          s.receive("notify_notification");
        }
      }
    },

    /** A change of a room: it shows in the next room list with modifiedSince. */
    update(token, patch = {}) {
      Object.assign(talk.rooms.get(token), patch);
      talk.touch(token);
    },

    touch(token) {
      const r = talk.rooms.get(token);
      if (r) {
        r._rev = ++talk.rev;
      }
    },

    /** The most requests that were open at the same time, of those that `filter` accepts. */
    peak(filter = () => true) {
      let open = 0;
      let most = 0;
      for (const e of talk._timeline) {
        if (filter(e.request)) {
          open += e.delta;
          most = Math.max(most, open);
        }
      }
      return most;
    },
    _timeline: [],
    _routes: [],
    _waiting: waiting,
  };
  return talk;
}

function roomList(talk, query) {
  const since = Number(query.modifiedSince || 0);
  const out = [];
  for (const r of talk.rooms.values()) {
    if (since && r._rev <= since && !(query.includeStatus && r.type === 1)) {
      continue;
    }
    const copy = clone(r);
    delete copy._rev;
    if (!query.includeStatus) {
      for (const f of ["status", "statusIcon", "statusMessage", "statusClearAt"]) {
        delete copy[f];
      }
    }
    out.push(copy);
  }
  return json(200, out, { "X-Nextcloud-Talk-Modified-Before": String(talk.rev) });
}

async function chatGet(talk, req, token) {
  const q = req.query;
  const last = Number(q.lastKnownMessageId || 0);
  const limit = Number(q.limit || 100);
  const pick = () => {
    let list = (talk.feed[token] || []).slice();
    if (q.threadId) {
      list = list.filter(m => m.isThread && m.threadId === Number(q.threadId));
    }
    if (q.lookIntoFuture === "1") {
      return list.filter(m => m.id > last).slice(0, limit);
    }
    if (last) {
      list = list.filter(m => m.id < last);
    }
    return list.slice(-limit).reverse();
  };
  let list = pick();
  if (!list.length && q.lookIntoFuture === "1" && Number(q.timeout) > 0) {
    await new Promise((resolve, reject) => {
      const w = { token };
      const timer = clock.setTimeout(() => w.wake(), Number(q.timeout) * 1000);
      const onAbort = () => {
        w.done();
        reject(new DOMException("Aborted", "AbortError"));
      };
      w.done = () => {
        talk._waiting.delete(w);
        clock.clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
      };
      w.wake = () => {
        w.done();
        resolve();
      };
      talk._waiting.add(w);
      req.signal?.addEventListener("abort", onAbort, { once: true });
    });
    list = pick();
  }
  return list.length ? json(200, clone(list)) : json(304, null);
}

function chatPost(talk, req, token) {
  const b = req.body || {};
  const extra = { actorId: talk.me, actorDisplayName: "Test User", referenceId: b.referenceId || "" };
  if (b.threadId) {
    Object.assign(extra, { isThread: true, threadId: b.threadId });
  }
  if (b.replyTo) {
    const parent = (talk.feed[token] || []).find(m => m.id === b.replyTo);
    if (parent) {
      extra.parent = clone(parent);
    }
  }
  const m = talk.say(token, b.message, extra);
  return json(201, clone(m));
}

const findMessage = (talk, token, id) => (talk.feed[token] || []).find(m => m.id === Number(id));

function dav(talk, req) {
  const path = req.path.replace(/\/$/, "");
  const file = talk.files.get(path);
  const folder = talk.folders.get(path);
  if (req.method === "GET") {
    return file ? { status: 200, bytes: file.bytes, type: file.type || "application/octet-stream" } : json(404);
  }
  if (req.method === "PROPFIND") {
    if (!file && !folder) {
      return { status: 404, text: "" };
    }
    const entries = [{ href: path + (folder ? "/" : ""), ...(folder || file) }];
    if (folder && req.headers.Depth === "1") {
      for (const [p, f] of [...talk.files].sort()) {
        if (p.startsWith(path + "/") && !p.slice(path.length + 1).includes("/")) {
          entries.push({ href: p, ...f });
        }
      }
    }
    return { status: 207, text: folderXml(entries) };
  }
  if (req.method === "MKCOL") {
    if (folder || file) {
      return { status: 405, text: "" };
    }
    talk.folders.set(path, {});
    return { status: 201, text: "" };
  }
  if (req.method === "PUT") {
    if (file && req.headers["If-None-Match"] === "*") {
      return { status: 412, text: "" };
    }
    talk.files.set(path, { bytes: req.raw, type: req.headers["Content-Type"], etag: `e${talk.files.size}` });
    return { status: 201, text: "" };
  }
  if (req.method === "DELETE") {
    return talk.files.delete(path) ? { status: 204, text: "" } : { status: 404, text: "" };
  }
  return { status: 405, text: "" };
}

/** The user, the capabilities and the rooms. */
function roomRoutes(talk, { features, userStatus, push, call }) {
  return [
    ["GET", "/ocs/v2.php/cloud/user", () => json(200, { id: talk.me, displayname: "Test User" })],
    [
      "GET",
      "/ocs/v2.php/cloud/capabilities",
      () =>
        json(200, {
          capabilities: {
            spreed: { features, config: { call, chat: { "max-length": 32000 } } },
            ...(userStatus ? { user_status: { enabled: true, restore: true, supports_busy: true } } : {}),
            ...(push ? { notify_push: { endpoints: { websocket: PUSH_URL } } } : {}),
          },
        }),
    ],
    [
      "GET",
      `${SPREED}/v4/room/note-to-self`,
      () => {
        const note = [...talk.rooms.values()].find(r => r.type === 6);
        return note ? json(200, clone(note)) : json(404, null);
      },
    ],
    ["GET", `${SPREED}/v4/room`, req => roomList(talk, req.query)],
    [
      "POST",
      `${SPREED}/v4/room`,
      req => {
        const id = req.body?.invite;
        const user = talk.users.find(u => u.id === id);
        const token = ("Dm" + id + "00000000").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
        const made = room(token, 1, user?.label || id, { name: id, lastActivity: 0 });
        talk.rooms.set(token, { ...made, _rev: ++talk.rev });
        return json(200, made);
      },
    ],
    [
      "GET",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v4\/room\/([^/]+)\/participants$/,
      (req, [, token]) =>
        json(
          200,
          talk.participants[token] || [
            { actorType: "users", actorId: talk.me, displayName: "Test User", participantType: 1 },
            { actorType: "users", actorId: "bob", displayName: "Bob", participantType: 3 },
          ],
        ),
    ],
    [
      "*",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v4\/room\/([^/]+)\/favorite$/,
      (req, [, token]) => {
        talk.update(token, { isFavorite: req.method === "POST" });
        return json(200, null);
      },
    ],
  ];
}

/** The chat, the reactions, the mentions, the notifications and the events. */
function chatRoutes(talk) {
  return [
    ["GET", /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)$/, (req, [, token]) => chatGet(talk, req, token)],
    ["POST", /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)$/, (req, [, token]) => chatPost(talk, req, token)],
    [
      "POST",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)\/read$/,
      (req, [, token]) => {
        talk.update(token, { lastReadMessage: req.body?.lastReadMessage, unreadMessages: 0 });
        return json(200, null);
      },
    ],
    [
      "PUT",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)\/(\d+)$/,
      (req, [, token, id]) => {
        const m = findMessage(talk, token, id);
        if (!m) {
          return json(404, null);
        }
        m.message = req.body?.message;
        m.lastEditTimestamp = Math.floor(Date.now() / 1000);
        return json(200, { ...clone(m), parent: clone(m) });
      },
    ],
    [
      "DELETE",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)\/(\d+)$/,
      (req, [, token, id]) => {
        const m = findMessage(talk, token, id);
        if (!m) {
          return json(404, null);
        }
        Object.assign(m, { message: "Message deleted by you", messageType: "comment_deleted" });
        return json(200, { ...clone(m), parent: clone(m) });
      },
    ],
    [
      "*",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/reaction\/([^/]+)\/(\d+)$/,
      (req, [, token, id]) => {
        const m = findMessage(talk, token, id);
        if (!m) {
          return json(404, null);
        }
        const emoji = req.body?.reaction || req.query.reaction;
        if (req.method === "POST" && !isReaction(emoji)) {
          return json(400, null); // as Nextcloud: a reaction is one standard emoji
        }
        // The people of each emoji: Bob for the reactions that the test data has, then yours.
        m._reactors ||= Object.fromEntries(
          Object.entries(m.reactions).map(([e, n]) => [
            e,
            Array.from({ length: n }, () => ({ actorType: "users", actorId: "bob", actorDisplayName: "Bob" })),
          ]),
        );
        if (req.method === "GET") {
          return json(200, { [emoji]: clone(m._reactors[emoji] || []) });
        }
        const others = (m._reactors[emoji] || []).filter(a => a.actorId !== talk.me);
        const mine =
          req.method === "POST" ? [{ actorType: "users", actorId: talk.me, actorDisplayName: "Test User" }] : [];
        m._reactors[emoji] = [...mine, ...others];
        if (!m._reactors[emoji].length) {
          delete m._reactors[emoji];
        }
        m.reactions = Object.fromEntries(Object.entries(m._reactors).map(([e, list]) => [e, list.length]));
        return json(200, clone(m._reactors));
      },
    ],
    [
      "GET",
      "/ocs/v2.php/core/autocomplete/get",
      req =>
        json(
          200,
          talk.users
            .filter(u => (u.id + " " + u.label).toLowerCase().includes(String(req.query.search).toLowerCase()))
            .map(u => ({ id: u.id, label: u.label, source: "users" })),
        ),
    ],
    [
      "GET",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/chat\/([^/]+)\/mentions$/,
      () =>
        json(
          200,
          talk.users.map(u => ({ id: u.id, label: u.label, source: "users", mentionId: u.id })),
        ),
    ],
    ["GET", "/ocs/v2.php/apps/notifications/api/v2/notifications", () => json(200, clone(talk.notifications))],
    ["GET", "/ocs/v2.php/apps/dav/api/v1/events/upcoming", () => json(200, { events: clone(talk.events) })],
  ];
}

/** The shares, the WebDAV files, the previews and the avatars. */
function fileRoutes(talk) {
  return [
    [
      "POST",
      "/ocs/v2.php/apps/files_sharing/api/v1/shares",
      req => {
        if (talk.shares.some(s => s.path === req.body.path && s.shareWith === req.body.shareWith)) {
          return json(403, null); // Talk: "Path is already shared with this room"
        }
        talk.shares.push({ ...req.body });
        return json(200, {});
      },
    ],
    [
      "GET",
      "/ocs/v2.php/apps/files_sharing/api/v1/shares",
      req =>
        json(
          200,
          talk.shares
            .filter(s => s.path === req.query.path)
            .map(s => ({ share_type: s.shareType, share_with: s.shareWith })),
        ),
    ],
    ["*", /^\/remote\.php\/dav\/files\//, req => dav(talk, req)],
    ["GET", "/index.php/core/preview", () => ({ status: 200, bytes: PNG, type: "image/png" })],
    ["GET", /^\/index\.php\/avatar\//, () => ({ status: 200, bytes: PNG, type: "image/png" })],
    [
      "GET",
      /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/room\/[^/]+\/avatar$/,
      () => ({ status: 200, bytes: PNG, type: "image/png" }),
    ],
  ];
}

/** Nextcloud's user status. */
function statusRoutes(talk) {
  return [
    ["GET", `${US}/user_status`, () => json(200, clone(talk.status))],
    ["GET", `${US}/predefined_statuses`, () => json(200, clone(talk.predefined))],
    ["GET", /^\/ocs\/v2\.php\/apps\/user_status\/api\/v1\/statuses\/_/, () => json(200, { status: "online" })],
    [
      "PUT",
      `${US}/user_status/status`,
      req => {
        Object.assign(talk.status, { status: req.body.statusType, statusIsUserDefined: true });
        return json(200, clone(talk.status));
      },
    ],
    [
      "PUT",
      /^\/ocs\/v2\.php\/apps\/user_status\/api\/v1\/user_status\/message\/(predefined|custom)$/,
      req => {
        const p = talk.predefined.find(x => x.id === req.body.messageId);
        Object.assign(talk.status, {
          icon: p?.icon ?? req.body.statusIcon ?? null,
          message: p?.message ?? req.body.message ?? null,
          messageId: req.body.messageId || null,
          clearAt: req.body.clearAt ?? null,
        });
        return json(200, clone(talk.status));
      },
    ],
    [
      "DELETE",
      /^\/ocs\/v2\.php\/apps\/user_status\/api\/v1\/user_status\/(message|revert\/.+)$/,
      () => {
        Object.assign(talk.status, { icon: null, message: null, messageId: null, clearAt: null });
        return json(200, null);
      },
    ],
    [
      "PUT",
      `${US}/heartbeat`,
      req =>
        json(200, {
          ...clone(talk.status),
          status: talk.status.statusIsUserDefined ? talk.status.status : req.body.status,
        }),
    ],
  ];
}

async function answer(talk, req) {
  for (const r of talk._routes) {
    if (r.method !== "*" && r.method !== req.method) {
      continue;
    }
    const m = typeof r.pattern === "string" ? (r.pattern === req.path ? [req.path] : null) : r.pattern.exec(req.path);
    if (!m) {
      continue;
    }
    const out = await r.handler(req, m);
    if (out !== undefined) {
      return out;
    }
  }
  return json(404, null);
}

function toResponse(out) {
  if (out instanceof Response) {
    return out;
  }
  const headers = new Headers(out.headers || {});
  if (out.bytes) {
    headers.set("Content-Type", out.type);
    headers.set("Content-Length", String(out.bytes.length));
    return new Response(out.bytes, { status: out.status, headers });
  }
  if ("text" in out) {
    return new Response([204, 304].includes(out.status) ? null : out.text, { status: out.status, headers });
  }
  if (out.status === 304 || out.status === 204) {
    return new Response(null, { status: out.status, headers });
  }
  headers.set("Content-Type", "application/json");
  const body = {
    ocs: { meta: { status: out.status < 300 ? "ok" : "failure", statuscode: out.status }, data: out.data ?? null },
  };
  return new Response(JSON.stringify(body), { status: out.status, headers });
}

/** The fetch() of the fake server. */
async function serve(talk, input, init = {}) {
  const url = new URL(String(input));
  if (url.protocol === "resource:" || url.protocol === "file:") {
    const file = url.protocol === "file:" ? url : new URL(url.pathname.replace(/^\/+/, ""), ADDON);
    return new Response(readFileSync(file), { status: 200 });
  }
  const raw = init.body;
  let body = raw;
  if (typeof raw === "string" && init.headers?.["Content-Type"] === "application/json") {
    body = JSON.parse(raw);
  }
  const req = {
    method: init.method || "GET",
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body,
    raw,
    headers: init.headers || {},
    signal: init.signal,
  };
  if (url.origin !== SERVER) {
    talk.requests.push({ method: req.method, path: req.path, query: req.query, host: url.origin });
    throw new TypeError("NetworkError: the test allows no other host");
  }
  const record = {
    method: req.method,
    path: req.path,
    query: req.query,
    body,
    at: Date.now(),
    headers: req.headers,
    redirect: init.redirect,
    credentials: init.credentials,
  };
  talk.requests.push(record);
  talk._timeline.push({ request: record, delta: 1 });
  talk.open++;
  try {
    if (req.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    await new Promise(r => setImmediate(r)); // other requests can start before this one answers
    return toResponse(await answer(talk, req));
  } finally {
    talk.open--;
    talk._timeline.push({ request: record, delta: -1 });
  }
}

/**
 * options:
 * - rooms: room objects (see room()); feed: {token: [messages]}
 * - features: Talk's feature list; userStatus: true for Nextcloud's user status app
 * - users: people for the user search [{id, label}]; participants: {token: [participants]}
 * - push: the server has notify_push (talk.push() sends a notification)
 * - call: the call settings of the server (capabilities spreed config.call)
 */
export function fakeTalk({
  rooms = [],
  feed = {},
  features = ["note-to-self", "favorites", "edit-messages"],
  userStatus = false,
  users = [],
  participants = {},
  me = "me",
  push = false,
  call = { enabled: false },
} = {}) {
  const talk = newState({ me, users, participants });
  for (const r of rooms) {
    talk.rooms.set(r.token, { ...r, _rev: 1 });
  }
  for (const [token, list] of Object.entries(feed)) {
    talk.feed[token] = list.slice();
    for (const m of list) {
      talk.nextId = Math.max(talk.nextId, m.id + 1);
    }
  }
  const userRoot = `/remote.php/dav/files/${me}`;
  talk.folders.set(userRoot, {});
  const builtin = [
    ...roomRoutes(talk, { features, userStatus, push, call }),
    ...chatRoutes(talk),
    ...fileRoutes(talk),
    ...statusRoutes(talk),
  ];
  for (const [method, pattern, handler] of builtin) {
    talk._routes.push({ method, pattern, handler });
  }
  talk.fetch = (input, init) => serve(talk, input, init);
  globalThis.fetch = talk.fetch;
  WebSocket.server = (socket, data) => {
    // notify_push: the login name, then the password; then "authenticated"
    if (socket.url === PUSH_URL && socket.sent.length === 2) {
      socket.authenticated = socket.sent[0] === me && data === "app-password";
      socket.receive(socket.authenticated ? "authenticated" : "err: Invalid credentials");
    }
  };
  return talk;
}
