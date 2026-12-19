// v0.3 features and security checks. Runs with gjs (see run.sh). No network: fetch and Talk are fakes.
import "./stubs.js";
import { TalkAccount, setInlineReactions, folderPrivacy, safeFileName, editRefusal } from "./talkAccount.js";
import { TalkApi, TalkError, davPath, normalizeServer, isUserAvatarPath, userAvatarPath } from "./talkApi.js";
import { avatarURL, clearMedia, mediaDir } from "./talkMedia.js";
import { sortKey, compareKeys, SECTIONS, pillParts } from "./talkUi.js";
import { blockShortcut, fenceOf, inlineShortcut, markdownOf, parseMarkdown } from "./talkRichText.js";
import { loadEmoji, searchEmoji } from "./talkEmoji.js";
import { clearAtFor, clearAtLabel, oneEmoji } from "./talkStatus.js";
import { mutedMessage, statusText } from "./talkUiStatus.js";
import { editDraft, everyoneLast, mentionAt, mentionItem, mentionText } from "./talkMentions.js";
import { pastedName, shortcutOf } from "./talkUiComposer.js";
import { onlyPathsOf, pasteFiles } from "./talkUiDrop.js";
import { newTalkTokens, pushEndpoint } from "./talkPush.js";
import { reactionsLine, reactorNames, renderText } from "./talkFormat.js";
import { moveConversation, roomKey, setSortMode, sortModeOf } from "./talkUiList.js";
import { dropBefore, dropKind } from "./talkUiDrag.js";
import { nextEvent } from "./talkEvents.js";
import { meetingWhen } from "./talkUiMeeting.js";
import { cardFor, whenLabel } from "./talkUiTooltip.js";
import GLib from "gi://GLib";
// The add-on reads resource://nctalk/data/emoji.json. Here: the built file next to this test.
const emojiFile = GLib.build_filenamev([
  GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]),
  "emoji.json",
]);
const emojiFetch = async url => {
  if (String(url) !== "resource://nctalk/data/emoji.json") {
    throw new Error("unexpected fetch " + url);
  }
  const text = new TextDecoder().decode(GLib.file_get_contents(emojiFile)[1]);
  return { json: async () => JSON.parse(text) };
};
globalThis.fetch = emojiFetch;

let fails = 0;
const ok = (name, cond, extra = "") => {
  if (!cond) {
    fails++;
  }
  print((cond ? "ok   " : "FAIL ") + name + (extra ? "  " + extra : ""));
};
const tick = () => new Promise(r => Promise.resolve().then(r));
const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await tick();
  }
};

// --- controllable dialogs
const dialogs = [];
let confirmAnswer = 1; // 1 = Cancel (default button)
let selectAnswer = null;
const notified = [];
globalThis.Services = {
  wm: { getMostRecentWindow: () => null },
  obs: {
    notifyObservers(subject, topic, data) {
      notified.push(topic);
    },
  },
  prefs: {
    getIntPref: (name, dflt) => dflt,
    getStringPref: (name, dflt) => dflt,
    setStringPref: () => {},
    // Custom emoji are "coming soon" (off by default): these tests test them, so they are on here.
    getBoolPref: (name, dflt) =>
      name === "extensions.nctalk.customEmoji" ? globalThis.customEmojiTestOn !== false : dflt,
  },
  prompt: {
    BUTTON_POS_0: 1,
    BUTTON_POS_1: 256,
    BUTTON_TITLE_IS_STRING: 127,
    BUTTON_TITLE_CANCEL: 1,
    BUTTON_POS_1_DEFAULT: 256,
    confirmEx(w, title, body) {
      dialogs.push({ kind: "confirm", title, body });
      return confirmAnswer;
    },
    alert(w, title, body) {
      dialogs.push({ kind: "alert", title, body });
    },
    select(w, title, text, labels, out) {
      dialogs.push({ kind: "select", labels });
      if (selectAnswer === null) {
        return false;
      }
      out.value = selectAnswer;
      return true;
    },
    prompt() {
      return false;
    },
  },
};

// --- fake server
const msg = (id, text, extra = {}) => ({
  id,
  actorType: "users",
  actorId: "bob",
  actorDisplayName: "Bob",
  timestamp: 1000 + id,
  message: text,
  messageParameters: [],
  systemMessage: "",
  messageType: "comment",
  reactions: {},
  threadId: id,
  ...extra,
});
const ROOMS = {
  aB3dEf7H: {
    token: "aB3dEf7H",
    type: 2,
    displayName: "Finance",
    lastMessage: { id: 10 },
    lastActivity: Date.now() / 1000,
    unreadMessages: 0,
  },
  Nt8sELf2: {
    token: "Nt8sELf2",
    type: 6,
    displayName: "Notiz an mich",
    lastMessage: { id: 20 },
    lastActivity: Date.now() / 1000,
    unreadMessages: 0,
  },
  fAk3n0Te: {
    token: "fAk3n0Te",
    type: 2,
    displayName: "📝 Notiz an mich",
    lastMessage: { id: 30 },
    lastActivity: Date.now() / 1000,
    unreadMessages: 0,
    isFavorite: true,
  },
  DmCa7r0L: {
    token: "DmCa7r0L",
    type: 1,
    name: "carol",
    displayName: "Carol",
    lastMessage: { id: 40 },
    lastActivity: Date.now() / 1000,
    unreadMessages: 0,
    status: "away",
    statusMessage: "lunch",
  },
  Fn4nT3aM: {
    token: "Fn4nT3aM",
    type: 2,
    displayName: "Finance team",
    lastMessage: { id: 50 },
    lastActivity: Date.now() / 1000,
    unreadMessages: 0,
  },
};
const FEED = {
  aB3dEf7H: [msg(10, "The Q3 salary figures are attached in the usual folder")],
  Nt8sELf2: [msg(20, "note")],
  fAk3n0Te: [msg(30, "hi")],
  DmCa7r0L: [msg(40, "hello")],
  Fn4nT3aM: [msg(50, "team")],
};
const posts = [];
let inFlight = 0,
  maxInFlight = 0;
const catchUpCalls = {};
let postReply = null;
const api = {
  async ocs(method, path, { query = {}, body } = {}) {
    if (method === "POST" || method === "PUT" || method === "DELETE") {
      posts.push({ method, path, body });
      if (postReply) {
        return postReply(path, body);
      }
      return { status: 201, data: null, headers: new Map() };
    }
    if (path.endsWith("/participants")) {
      return {
        status: 200,
        data: [
          { actorType: "users", actorId: "me", displayName: "Me", participantType: 2 },
          { actorType: "users", actorId: "bob", displayName: "Bob", participantType: 3 },
        ],
        headers: new Map(),
      };
    }
    if (path.includes("/core/autocomplete/get")) {
      return { status: 200, data: [{ id: "dave", label: "Dave Doe", source: "users" }], headers: new Map() };
    }
    const token = path.split("/chat/")[1];
    if (query.lookIntoFuture === 1 && query.timeout === 0) {
      catchUpCalls[token] = (catchUpCalls[token] || 0) + 1;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => (imports.mainloop ? r() : r()));
      await tick();
      await tick();
      inFlight--;
    }
    let list = (FEED[token] || []).slice();
    if (query.lookIntoFuture === 1) {
      list = list.filter(m => m.id > query.lastKnownMessageId);
    } else {
      list = list.reverse();
    }
    return list.length
      ? { status: 200, data: list, headers: new Map() }
      : { status: 304, data: null, headers: new Map() };
  },
};

const acc = new TalkAccount({}, {});
Object.assign(acc, {
  _api: api,
  _myId: "me",
  _stopped: false,
  _features: new Set(),
  _opts: { historyCount: 20, activeDays: 30, sendMode: "note-to-self" },
  _state: { lastSeen: {} },
});
acc._saveState = () => {};
for (const r of Object.values(ROOMS)) {
  await acc._processRoom(r, true);
}
await settle();
const C = t => acc._convs.get(t);

// 1. faster updates: parallel catch-up, at most 3 at a time, each room once
const n = await acc._catchUpAll();
ok(
  "catch-up checks every open room once",
  n === 5 && Object.values(catchUpCalls).every(v => v === 1),
  JSON.stringify(catchUpCalls),
);
ok("catch-up parallel but at most 3", maxInFlight > 1 && maxInFlight <= 3, `max ${maxInFlight}`);

// 2. participants
const fin = C("aB3dEf7H");
ok("participants loaded", fin._participants.size === 2);
ok(
  "moderator flagged",
  fin._participants.get("me")?.moderator === true && fin._participants.get("bob")?.moderator === false,
);
ok("title shows audience", fin.title === "Finance · 2 people", fin.title);
ok("one-to-one has no participant list", C("DmCa7r0L")._participants.size === 0);

// 3. F2: look-alike note-to-self
ok(
  "real note-to-self: plain name (the 📝 is its avatar)",
  C("Nt8sELf2").title === "Notiz an mich",
  C("Nt8sELf2").title,
);
ok(
  "fake note-to-self loses 📝 and shows its audience",
  C("fAk3n0Te").title.startsWith("Notiz an mich ·"),
  C("fAk3n0Te").title,
);

// 4. F1: text from another conversation
dialogs.length = 0;
posts.length = 0;
confirmAnswer = 1;
const note = C("Nt8sELf2");
await acc._send(note, "fyi: The Q3 salary figures are attached in the usual folder");
ok(
  "paste from other chat asks first",
  dialogs.some(d => d.kind === "confirm" && d.body.includes("contains a message from «Finance")),
  JSON.stringify(dialogs.map(d => d.body.slice(0, 120))),
);
ok("cancel → nothing sent", posts.length === 0);
dialogs.length = 0;
await acc._send(note, "a normal note that is long enough");
ok(
  "normal text: no dialog, sent",
  dialogs.length === 0 && posts.length === 1 && posts[0].path.endsWith("/chat/Nt8sELf2"),
);
dialogs.length = 0;
posts.length = 0;
await acc._send(note, "Q3 salary figures are attached");
ok(
  "fragment of another chat's message asks too",
  dialogs.some(d => d.body.includes("contains a message from")),
);

// 5. test mode guard still first
posts.length = 0;
dialogs.length = 0;
await acc._send(fin, "hello finance");
ok(
  "test mode: group refused, no dialog, no post",
  posts.length === 0 && dialogs.length === 0 && fin.log.some(e => e.text.includes("Not sent")),
);

// 6. F4: stale conversations
acc._opts.sendMode = "all";
acc._convs.delete("Fn4nT3aM"); // closed in Thunderbird
const closed = C("Fn4nT3aM") || null;
ok("closed conversation is not registered", closed === null);
const ghost = { _key: "Fn4nT3aM", _token: "Fn4nT3aM" };
ok("guard refuses unregistered conversation", /closed/.test(acc._guard(ghost) || ""));
acc._rooms.delete("DmCa7r0L"); // room removed on the server
ok("guard refuses removed room", /no longer a member/.test(acc._guard(C("DmCa7r0L")) || ""));
acc._rooms.set("DmCa7r0L", ROOMS.DmCa7r0L);

// 7. F5: thread gone
posts.length = 0;
const tconv = acc._openConv(ROOMS.aB3dEf7H, 99, "Old thread");
postReply = () => ({ status: 201, data: msg(60, "x", { actorId: "me", threadId: 60 }), headers: new Map() });
await acc._post(tconv, "x", "ref");
ok(
  "thread mismatch warns",
  tconv._threadGone && tconv.log.some(e => e.text.includes("Posted in the main conversation")),
);
ok("thread send carried threadId", posts[0]?.body?.threadId === 99);
ok("later sends in gone thread refused", /thread no longer exists/.test(acc._guard(tconv) || ""));
postReply = null;

// 8. F9 + join chat
acc._opts.sendMode = "note-to-self";
acc.connected === true;
dialogs.length = 0;
posts.length = 0;
let focused = null;
acc._focus = c => {
  focused = c;
};
await acc._joinChat("finance");
ok("exact room match opens without question", focused === fin && !dialogs.some(d => d.kind === "select"));
dialogs.length = 0;
selectAnswer = 1;
await acc._joinChat("fin");
ok(
  "ambiguous → select dialog",
  dialogs.some(d => d.kind === "select" && d.labels.length >= 2),
);
ok("select picks second", focused === C("Fn4nT3aM") || focused?._token === "Fn4nT3aM", focused?._token);
dialogs.length = 0;
selectAnswer = null;
await acc._joinChat("dave");
ok(
  "person in test mode → refused, no room created",
  dialogs.some(d => d.kind === "alert" && d.body.includes("Not created")) && posts.length === 0,
);
acc._opts.sendMode = "all";
dialogs.length = 0;
confirmAnswer = 1;
postReply = path =>
  path.endsWith("/room")
    ? {
        status: 200,
        data: {
          token: "DmDaVe01",
          type: 1,
          name: "dave",
          displayName: "Dave Doe",
          lastMessage: { id: 0 },
          lastActivity: 0,
          unreadMessages: 0,
        },
        headers: new Map(),
      }
    : { status: 201, data: null, headers: new Map() };
await acc._joinChat("dave");
postReply = null;
ok(
  "person → room opened without a question",
  !dialogs.some(d => d.kind === "confirm") &&
    posts.some(p => p.path.endsWith("/room") && p.body.invite === "dave") &&
    focused?._token === "DmDaVe01",
  JSON.stringify(dialogs),
);
acc._rooms.delete("DmDaVe01");
acc._convs.delete("DmDaVe01");
acc._opts.sendMode = "note-to-self";

// 9. contacts: status, never linked to a conversation
acc._opts.allDirect = false;
acc._syncBuddies(Object.values(ROOMS));
ok("option off: one-to-one partner became contact", acc._buddies.has("carol"));
{
  const carol = acc._buddies.get("carol");
  let removed = 0;
  const orig = carol.remove;
  carol.remove = () => {
    removed++;
  };
  acc._opts.allDirect = true;
  acc._syncBuddies(Object.values(ROOMS));
  ok(
    "option on (default): the contact is removed, Direct messages lists the chat",
    removed === 1 && !acc._buddies.has("carol"),
  );
  carol.remove = orig;
}
ok(
  "conversations never set buddy (no merge)",
  [...acc._convs.values()].every(c => !c.buddy),
);

// 10. list sections (talkUi)
const ui = c => ({ account: { protocol: { id: "prpl-nctalk" } }, target: c, title: c.title });
const order = [C("Nt8sELf2"), fin, tconv, C("fAk3n0Te"), C("DmCa7r0L")]
  .map(ui)
  .sort((a, b) => compareKeys(sortKey(a), sortKey(b)));
const names = order.map(
  u => SECTIONS[sortKey(u).rank] + ":" + (u.target._threadId ? "thread" : u.target._room.displayName),
);
ok(
  "sections: favourite, direct (note first), groups, thread under room",
  JSON.stringify(names) ===
    JSON.stringify([
      "★ Favourites:📝 Notiz an mich",
      "Direct messages:Notiz an mich",
      "Direct messages:Carol",
      "Groups:Finance",
      "Groups:thread",
    ]),
  JSON.stringify(names),
);
ok("other accounts last", sortKey({ account: { protocol: { id: "prpl-irc" } }, title: "x" }).rank === 3);

// 10b. custom order and favourites by drag (talkUiList, talkUiDrag)
{
  const times = { GrpAaaa1: 300, GrpBbbb2: 200, GrpCccc3: 100, GrpNew04: 400 };
  const fakeAcc = { imAccount: { id: "account9" }, _activityOf: t => times[t] || 0 };
  const fake = (token, name, extra = {}) => ({
    _account: fakeAcc,
    _token: token,
    _room: { type: 2, displayName: name, ...extra },
    _threadId: 0,
  });
  const [alpha, beta, gamma] = [fake("GrpAaaa1", "Alpha"), fake("GrpBbbb2", "Beta"), fake("GrpCccc3", "Gamma")];
  const orderOf = list =>
    list
      .map(c => ({ c, k: sortKey(null, c) }))
      .sort((a, b) => compareKeys(a.k, b.k))
      .map(x => x.c._room.displayName + (x.c._threadId ? "/thread" : ""));
  const groups = [beta, gamma, alpha];
  ok("custom order: by name before a drag", orderOf(groups).join() === "Alpha,Beta,Gamma", orderOf(groups).join());
  ok("custom order: the key has the account", roomKey(alpha) === "account9/GrpAaaa1");
  moveConversation(roomKey(gamma), 2, roomKey(alpha), [alpha, beta, gamma].map(roomKey));
  ok("custom order: a drag sets the section to custom", sortModeOf(2) === "custom");
  ok(
    "custom order: the dragged room in its new place",
    orderOf(groups).join() === "Gamma,Alpha,Beta",
    orderOf(groups).join(),
  );
  const delta = fake("GrpNew04", "Delta");
  const thread = { ...fake("GrpAaaa1", "Alpha"), _threadId: 7, _threadTitle: "Topic" };
  const all = [alpha, beta, gamma, delta, thread];
  ok(
    "custom order: a new room at the top, a thread under its room",
    orderOf(all).join() === "Delta,Gamma,Alpha,Alpha/thread,Beta",
    orderOf(all).join(),
  );
  setSortMode(2, "recent");
  ok("custom order: recent ignores it", orderOf(groups).join() === "Alpha,Beta,Gamma", orderOf(groups).join());
  setSortMode(2, "custom");
  ok("custom order: comes back unchanged", orderOf(groups).join() === "Gamma,Alpha,Beta", orderOf(groups).join());
  moveConversation(roomKey(beta), 0, null, []);
  ok("custom order: a room moved to Favourites leaves its old place", sortKey(null, beta).custom === 0);
  beta._room.isFavorite = true;
  ok("custom order: and has its place in Favourites", sortModeOf(0) === "custom" && sortKey(null, beta).custom === 1);
  setSortMode(0, "name");
  setSortMode(2, "name");

  ok("drop: same section moves", dropKind(2, 2, { type: 2 }, false) === "move");
  ok("drop: into Favourites adds", dropKind(2, 0, { type: 2 }, true) === "add");
  ok("drop: a group back into Groups removes", dropKind(0, 2, { type: 2 }, true) === "remove");
  ok("drop: a group into Direct messages refused", dropKind(0, 1, { type: 2 }, true) === "");
  ok("drop: a direct chat into Groups refused", dropKind(1, 2, { type: 1 }, true) === "");
  ok("drop: no favourites on the server, no section change", dropKind(2, 0, { type: 2 }, false) === "");
  const o = ["a", "b", "c"];
  ok("drop place: upper half, before the item", dropBefore(o, "b", false, "a") === "b");
  ok("drop place: lower half, before the next item", dropBefore(o, "b", true, "a") === "c");
  ok("drop place: lower half of the last item, at the end", dropBefore(o, "c", true, "a") === null);
  ok("drop place: just before itself, no move", dropBefore(o, "b", false, "b") === "c");
}

// 10c. the next meeting of a room (talkEvents, talkUiMeeting)
{
  const server = "https://cloud.example";
  const events = [
    {
      start: 2000,
      summary: "Later",
      location: "https://cloud.example/call/abcd1234",
      calendarAppUrl: "https://cloud.example/apps/calendar/edit/x",
    },
    { start: 1000, summary: "Other room", location: "https://cloud.example/call/abcd12345" },
    {
      start: 1500,
      summary: " Planning ",
      location: "Room: https://cloud.example/index.php/call/abcd1234, 2nd floor",
      calendarAppUrl: "https://evil.example/apps/calendar/edit/y",
    },
    { start: "soon", summary: "No time", location: "https://cloud.example/call/abcd1234" },
    { start: 900, summary: "Mallory \u202egnp.exe", location: "https://cloud.example/call/other999" },
  ];
  const next = nextEvent(events, "abcd1234", server);
  ok(
    "meeting: the first event of this room",
    next?.start === 1500 && next.summary === "Planning",
    JSON.stringify(next),
  );
  ok("meeting: no calendar link to another host", next?.link === "");
  ok(
    "meeting: calendar link on the own server",
    nextEvent([events[0]], "abcd1234", server)?.link === "https://cloud.example/apps/calendar/edit/x",
  );
  ok("meeting: another room with a longer token is not this room", nextEvent([events[1]], "abcd1234", server) === null);
  ok(
    "meeting: bad answers",
    nextEvent(null, "abcd1234", server) === null && nextEvent(events, "../x", server) === null,
  );
  const now = new Date(2026, 11, 18, 13, 35).getTime();
  const at = (d, h, m) => new Date(2026, 11, d, h, m).getTime() / 1000;
  const soon = meetingWhen(at(18, 14, 0), now);
  ok(
    "meeting: today, soon",
    !soon.now && soon.text.startsWith("Today · ") && soon.text.endsWith(" · in 25 min"),
    soon.text,
  );
  const tomorrow = meetingWhen(at(19, 9, 30), now);
  ok("meeting: tomorrow", tomorrow.text.startsWith("Tomorrow · ") && !tomorrow.text.includes(" in "), tomorrow.text);
  const later = meetingWhen(at(22, 10, 0), now);
  ok("meeting: a later day", !later.text.startsWith("Today") && !later.text.startsWith("Tomorrow"), later.text);
  const started = meetingWhen(now / 1000 - 5 * 60, now);
  ok("meeting: started", started.now && started.text === "Now · started 5 min ago", started.text);
  ok("meeting: started just now", meetingWhen(now / 1000, now).text === "Now · started just now");
}

// 10d. favourites on the server (talkAccount)
{
  const features = acc._features;
  acc._features = new Set(["favorites"]);
  Object.defineProperty(acc, "connected", { value: true, configurable: true });
  posts.length = 0;
  const done = await acc._setFavorite("aB3dEf7H", true);
  ok(
    "favourite: POST and the room in Favourites at once",
    done && posts[0]?.method === "POST" && posts[0].path.endsWith("/room/aB3dEf7H/favorite") && fin._room.isFavorite,
    JSON.stringify(posts[0]),
  );
  ok("favourite: the list sorts the room into Favourites", sortKey(null, fin).rank === 0);
  posts.length = 0;
  ok("favourite: no request without a change", (await acc._setFavorite("aB3dEf7H", true)) === false && !posts.length);
  postReply = () => {
    throw new TalkError("client", 404, "HTTP 404");
  };
  ok("favourite: refused by the server", (await acc._setFavorite("aB3dEf7H", false)) === false);
  ok("favourite: refused, the room stays a favourite", fin._room.isFavorite === true);
  ok("favourite: refused, the chat tells why", /Not removed from favourites/.test(fin.log.at(-1)?.text || ""));
  postReply = null;
  await acc._setFavorite("aB3dEf7H", false);
  ok("favourite: removed", !fin._room.isFavorite && posts.at(-1)?.method === "DELETE");
  acc._features = new Set();
  ok("favourite: not without the server feature", (await acc._setFavorite("aB3dEf7H", true)) === false);
  delete acc.connected;
  acc._features = features;
}

// 11. F7: network layer with a recording fetch
ok(
  "server https only",
  normalizeServer("http://cloud.example") === "" && normalizeServer("cloud.example") === "https://cloud.example",
);
ok("server with user@ refused", normalizeServer("https://cloud.example@evil.example") === "");
ok("server with query refused", normalizeServer("https://cloud.example/?x=1") === "");
ok("server path kept", normalizeServer("https://example.org/nextcloud/") === "https://example.org/nextcloud");
const seen = [];
globalThis.fetch = async (url, init) => {
  seen.push({
    url: String(url),
    auth: init.headers.Authorization,
    redirect: init.redirect,
    credentials: init.credentials,
  });
  return { status: 200, ok: true, statusText: "OK", headers: new Map(), json: async () => ({ ocs: { data: [] } }) };
};
const real = new TalkApi("https://cloud.example", "u", "p");
await real.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room");
let refused = 0;
for (const bad of ["//evil.example/ocs/x", "/ocs/../../x", "/ocs/x?y=1", "/other", "@evil.example/ocs/x"]) {
  try {
    await real.ocs("GET", bad);
  } catch (e) {
    refused++;
  }
}
ok(
  "bad paths refused before any request",
  refused === 5 && seen.length === 1,
  `refused ${refused}, requests ${seen.length}`,
);
ok(
  "all requests to the server origin",
  seen.every(r => r.url.startsWith("https://cloud.example/")),
);
ok(
  "no redirects, no cookies",
  seen.every(r => r.redirect === "error" && r.credentials === "omit"),
);
ok(
  "bad token never reaches the network",
  (() => {
    try {
      new TalkApi("http://x", "u", "p");
      return false;
    } catch (e) {
      return true;
    }
  })(),
);

// 12. no request body ever holds text of another conversation without a confirmation
ok("no POST body contains Finance text", !posts.some(p => JSON.stringify(p.body || {}).includes("salary")));

// 13. regression (v0.3.0): real tokens have both cases. A full room refresh must keep all rooms.
{
  const a2 = new TalkAccount({}, {});
  Object.assign(a2, {
    _myId: "me",
    _stopped: false,
    _features: new Set(),
    _opts: { historyCount: 5, activeDays: 30, sendMode: "note-to-self" },
    _state: { lastSeen: {} },
  });
  a2._saveState = () => {};
  a2._api = {
    ocs: async (m, p) =>
      p.endsWith("/room") ? { status: 200, data: Object.values(ROOMS), headers: new Map() } : api.ocs(m, p, {}),
  };
  await a2._refreshRooms(true);
  ok("mixed-case tokens: all rooms kept", a2._rooms.size === Object.keys(ROOMS).length, `kept ${a2._rooms.size}`);
}

// 13b. start: all conversations open before the first history request; histories load in parallel (max 3)
{
  const a3 = new TalkAccount({}, {});
  Object.assign(a3, {
    _myId: "me",
    _stopped: false,
    _features: new Set(),
    _opts: { historyCount: 5, activeDays: 30, sendMode: "note-to-self" },
    _state: { lastSeen: {} },
  });
  a3._saveState = () => {};
  let openAtFirstHistory = -1,
    running = 0,
    peak = 0,
    histories = 0;
  a3._api = {
    ocs: async (m, p, o = {}) => {
      if (p.endsWith("/room")) {
        return { status: 200, data: Object.values(ROOMS), headers: new Map() };
      }
      if (p.includes("/chat/")) {
        if (openAtFirstHistory < 0) {
          openAtFirstHistory = a3._convs.size;
        }
        histories++;
        running++;
        peak = Math.max(peak, running);
        await tick();
        await tick();
        running--;
      }
      return api.ocs(m, p, o);
    },
  };
  await a3._refreshRooms(true);
  ok(
    "start: every conversation listed before the first history request",
    openAtFirstHistory === Object.keys(ROOMS).length,
    `open ${openAtFirstHistory}`,
  );
  ok("start: histories in parallel, at most 3", peak > 1 && peak <= 3, `peak ${peak}`);
  ok(
    "start: each room's history loaded once",
    [...a3._convs.values()].every(c => c._historyShown > 0) && histories === Object.keys(ROOMS).length,
    `histories ${histories}`,
  );
}

// 14. (removed in v0.8: no nick colours, avatars instead)

// 15. emoji: search, shortcodes on send (never inside code)
{
  globalThis.fetch = emojiFetch;
  const data = await loadEmoji();
  ok("emoji data loaded", data.list.length > 1500 && data.shortcodes.get("tada") === "🎉");
  ok(
    "search 'party' finds 🎉",
    searchEmoji(data, "party").some(e => e.emoji === "🎉"),
  );
  ok("search 'thumbs' puts 👍 first", searchEmoji(data, "thumbs")[0]?.emoji === "👍");
  acc._shortcodes = data.shortcodes;
  acc._opts.sendMode = "note-to-self";
  posts.length = 0;
  dialogs.length = 0;
  await acc._send(C("Nt8sELf2"), "release done :tada: see `:tada:` :nothing:");
  ok(
    "shortcode expanded on send",
    posts[0]?.body?.message === "release done 🎉 see `:tada:` :nothing:",
    posts[0]?.body?.message,
  );
}

// 16. Join Chat suggestions and picks
{
  const sug = await acc._suggest("fin");
  ok(
    "suggest rooms by name",
    sug.length >= 2 &&
      sug.some(x => x.fill === "Finance <#aB3dEf7H>") &&
      sug.some(x => x.fill === "Finance team <#Fn4nT3aM>"),
    JSON.stringify(sug.map(x => x.fill)),
  );
  const people = await acc._suggest("da");
  ok(
    "suggest person from user search",
    people.some(x => x.fill === "Dave Doe <@dave>" && x.detail.includes("new conversation")),
    JSON.stringify(people),
  );
  ok("short query: no request, no suggestions", (await acc._suggest("d")).length === 0);
  focused = null;
  dialogs.length = 0;
  await acc._joinChat("Finance team <#Fn4nT3aM>");
  ok("picked room opens directly, no question", focused?._token === "Fn4nT3aM" && dialogs.length === 0);
  await acc._joinChat("Ghost <#Zz9zZz9z>");
  ok(
    "unknown picked room refused",
    dialogs.some(d => d.kind === "alert" && d.body.includes("not available")),
  );
  dialogs.length = 0;
  posts.length = 0;
  acc._opts.sendMode = "note-to-self";
  await acc._joinChat("Dave Doe <@dave>");
  ok(
    "picked person in test mode: refused, no room",
    dialogs.some(d => d.body.includes("Not created")) && posts.length === 0,
  );
}

// 17. file downloads (images, library): own server only, only DAV files and previews, size limit
{
  const got = [];
  globalThis.fetch = async (url, init) => {
    got.push({
      url: String(url),
      auth: init.headers.Authorization,
      redirect: init.redirect,
      credentials: init.credentials,
    });
    return {
      status: 200,
      ok: true,
      headers: new Map([
        ["Content-Type", "image/gif"],
        ["Content-Length", "3"],
      ]),
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    };
  };
  const api2 = new TalkApi("https://cloud.example", "u", "p");
  const r = await api2.fetchFile(davPath("me", "Talk/GIFs/stickers/noto/1f600.gif"));
  ok(
    "DAV download from own server",
    got.length === 1 &&
      got[0].url === "https://cloud.example/remote.php/dav/files/me/Talk/GIFs/stickers/noto/1f600.gif" &&
      r.type === "image/gif",
  );
  ok(
    "download: no redirect, no cookies, auth only here",
    got[0].redirect === "error" && got[0].credentials === "omit" && !!got[0].auth,
  );
  await api2.fetchFile("/index.php/core/preview", { query: { fileId: 42, x: 480 } });
  ok("preview by file id", got[1]?.url === "https://cloud.example/index.php/core/preview?fileId=42&x=480", got[1]?.url);
  let refused = 0;
  for (const bad of [
    "/ocs/v2.php/x",
    "//evil.example/remote.php/dav/files/me/a",
    "/remote.php/dav/files/me/../../x",
    "/remote.php/dav/files/me/%2e%2e/x",
    "/remote.php/dav/files/me/a?x=1",
    "/remote.php/dav/files/me/a#x",
    "/remote.php/dav/files\\me",
    "https://evil.example/remote.php/dav/files/me/a",
  ]) {
    try {
      await api2.fetchFile(bad);
    } catch (e) {
      refused++;
    }
  }
  ok(
    "bad download paths refused before any request",
    refused === 8 && got.length === 2,
    `refused ${refused}, requests ${got.length}`,
  );
  await api2.fetchFile("/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/avatar");
  ok(
    "room avatar from own server",
    got[2]?.url === "https://cloud.example/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/avatar",
  );
  let avRefused = 0;
  for (const bad of [
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7k/../../x/avatar",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm-7k/avatar",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/avatar/dark/x",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/participants",
  ]) {
    try {
      await api2.fetchFile(bad);
    } catch (e) {
      avRefused++;
    }
  }
  ok("other OCS paths refused for downloads", avRefused === 4 && got.length === 3, `refused ${avRefused}`);
  let big = false;
  try {
    await api2.fetchFile(davPath("me", "a.gif"), { maxBytes: 2 });
  } catch (e) {
    big = /too large/.test(e.message);
  }
  ok("download size limit", big);
  let dotdot = 0;
  for (const bad of ["../x.gif", "a/../../b", "", "./"]) {
    try {
      davPath("me", bad);
    } catch (e) {
      dotdot++;
    }
  }
  ok("davPath refuses .. and empty paths", dotdot === 4);
  ok(
    "davPath encodes each segment",
    davPath("me x", "Talk/GIFs/a b#.gif") === "/remote.php/dav/files/me%20x/Talk/GIFs/a%20b%23.gif",
  );
}

// 18. GIF and sticker library: index filter, share only into the selected conversation, test mode, threads
{
  acc._opts.gifFolder = "Talk/GIFs";
  acc._opts.sendMode = "note-to-self";
  const files = {};
  acc._api.fetchFile = async path => {
    files[path] = (files[path] || 0) + 1;
    if (path.endsWith("/index.json")) {
      return {
        bytes: new TextEncoder().encode(
          JSON.stringify({
            version: 1,
            items: [
              {
                id: "noto-1f600",
                kind: "sticker",
                file: "stickers/noto/1f600.gif",
                title: "grinning face",
                tags: ["smile"],
              },
              { id: "bad1", kind: "sticker", file: "../../Documents/secret.gif", title: "x" },
              { id: "bad2", kind: "gif", file: "notes.txt", title: "x" },
            ],
          }),
        ),
        type: "application/json",
      };
    }
    throw new Error("unexpected " + path);
  };
  const items = await acc._libraryIndex(true);
  ok("library: index from the configured folder", files["/remote.php/dav/files/me/Talk/GIFs/index.json"] === 1);
  ok(
    "library: items outside the folder or not GIF dropped",
    items.length === 1 && items[0].id === "noto-1f600",
    JSON.stringify(items.map(i => i.id)),
  );
  acc._opts.gifFolder = "../Documents";
  let badFolder = false;
  try {
    await acc._libraryIndex(true);
  } catch (e) {
    badFolder = true;
  }
  ok("library: folder with .. refused", badFolder);
  acc._opts.gifFolder = "";
  const before = Object.keys(files).length;
  const none = await acc._libraryIndex(true);
  ok(
    "library: no folder set, no library and no request",
    !acc.hasLibrary() && none.length === 0 && Object.keys(files).length === before,
  );
  acc._opts.gifFolder = "Talk/GIFs";
  ok("library: folder set", acc.hasLibrary());
  await acc._libraryIndex(true);

  const sticker = items[0];
  // A library item in the input card: its file is already in your files (no upload), Send shares it.
  const libSend = (conv, it) =>
    acc._sendFiles(conv, [{ name: "x.gif", ready: async () => ({ path: acc._libraryPath(it) }) }]);
  posts.length = 0;
  const sentFin = await libSend(fin, sticker);
  ok(
    "sticker in test mode: group refused, nothing shared",
    sentFin === false && posts.length === 0 && fin.log.some(e => e.text.includes("Not sent")),
  );
  const note = C("Nt8sELf2");
  const sentNote = await libSend(note, sticker);
  const share = posts.find(p => p.path === "/ocs/v2.php/apps/files_sharing/api/v1/shares");
  ok("sticker to note-to-self: one share", sentNote === true && posts.length === 1 && !!share);
  ok(
    "share goes only to the selected conversation",
    share?.body.shareType === 10 && share?.body.shareWith === "Nt8sELf2",
  );
  ok("share path is inside the library", share?.body.path === "/Talk/GIFs/stickers/noto/1f600.gif", share?.body.path);
  ok("share in main conversation: no thread id", JSON.parse(share?.body.talkMetaData || "{}").threadId === undefined);
  // second send of the same sticker: Talk posts it again and answers 403
  const origOcs = acc._api.ocs;
  let existing = [{ share_type: 10, share_with: "Nt8sELf2" }];
  acc._api.ocs = async (method, path, opts = {}) => {
    if (method === "POST" && path.endsWith("/shares")) {
      posts.push({ method, path, body: opts.body });
      const e = new Error("Path is already shared with this room");
      e.status = 403;
      throw e;
    }
    if (method === "GET" && path.endsWith("/shares")) {
      return {
        status: 200,
        data: opts.query?.path === "/Talk/GIFs/stickers/noto/1f600.gif" ? existing : [],
        headers: new Map(),
      };
    }
    return origOcs(method, path, opts);
  };
  ok("same sticker again (403, already shared here): reported as sent", (await libSend(note, sticker)) === true);
  existing = [{ share_type: 10, share_with: "aB3dEf7H" }];
  ok(
    "403 without a share in this conversation: not sent",
    (await libSend(note, sticker)) === false && note.log.some(e => e.text.includes("Not sent")),
  );
  acc._api.ocs = origOcs;
  posts.length = 0;
  const evil = await libSend(note, { ...sticker, file: "../../Documents/x.gif" });
  ok("item path with .. refused, nothing shared", evil === false && posts.length === 0);
  acc._opts.sendMode = "all";
  posts.length = 0;
  const lines = [];
  const gone = { _key: "Zz9zZz9z", _token: "Zz9zZz9z", _systemLine: t => lines.push(t) };
  ok(
    "unknown conversation refused",
    (await libSend(gone, sticker)) === false && posts.length === 0 && lines.some(t => t.includes("Not sent")),
  );
  acc._opts.sendMode = "note-to-self";
}

// 19. inline images: only image files of the message, size limit, kept per conversation
{
  const note = C("Nt8sELf2");
  note._media.clear();
  const file = (id, mimetype, size) => ({
    type: "file",
    id,
    name: `f${id}`,
    size,
    path: `Talk/f${id}`,
    link: `https://cloud.example/f/${id}`,
    mimetype,
    etag: "e",
  });
  FEED.Nt8sELf2.push(msg(21, "{file}", { messageParameters: { file: file(7, "image/gif", 1000) } }));
  FEED.Nt8sELf2.push(msg(22, "{file}", { messageParameters: { file: file(8, "application/pdf", 1000) } }));
  FEED.Nt8sELf2.push(msg(23, "{file}", { messageParameters: { file: file(9, "image/png", 50 * 1024 * 1024) } }));
  FEED.Nt8sELf2.push(msg(24, "{file}", { messageParameters: { file: file(10, "image/svg+xml", 1000) } }));
  await acc._catchUpAll();
  await settle();
  ok("GIF in message remembered for inline display", note._media.get("21")?.[0]?.id === "7");
  ok(
    "PDF and SVG not shown inline, huge image shown as a preview",
    !note._media.has("22") && note._media.has("23") && !note._media.has("24"),
    JSON.stringify([...note._media.keys()]),
  );
  ok("other conversations do not get the image", !fin._media.has("21"));
}

// 20. read state: messages up to Talk's read marker do not count as unread and do not notify again
{
  ROOMS.DmCa7r0L.lastReadMessage = 41;
  acc._rooms.set("DmCa7r0L", ROOMS.DmCa7r0L);
  const dm = C("DmCa7r0L");
  const before = dm.log.length;
  dm._handleMessage(msg(41, "read on the phone"));
  dm._handleMessage(msg(42, "new one"));
  const [readMsg, newMsg] = dm.log.slice(before);
  ok(
    "read message: not incoming (no unread count, no notification)",
    readMsg?.props.incoming === false && readMsg?.props.outgoing === false,
    JSON.stringify(readMsg?.props?.incoming),
  );
  ok("unread message: incoming", newMsg?.props.incoming === true);
  acc._readSent.set("DmCa7r0L", 42);
  const before2 = dm.log.length;
  dm._handleMessage(msg(43, "after local read"));
  ok(
    "read marker sent from Thunderbird counts too",
    dm.log.length > before2 && dm.log.at(-1).props.incoming === true && acc._readUpTo("DmCa7r0L") === 42,
  );
}

// 21. reactions as pills: text without the reaction line, data kept per message and conversation
{
  const dm = C("DmCa7r0L");
  setInlineReactions(true);
  const before = dm.log.length;
  dm._handleMessage(msg(960, "hi", { reactions: { "👍": 2 }, reactionsSelf: ["👍"] }));
  const w = dm.log.slice(before).find(e => e.op === "new");
  ok("pill mode: no reaction line in the text", w && !w.text.includes("👍"), w?.text);
  ok(
    "pill mode: reaction data kept for the bubble",
    dm._reactionData.get("960")?.reactions["👍"] === 2 && dm._reactionData.get("960")?.self.includes("👍"),
  );
  ok("reaction data stays in its conversation", !fin._reactionData.has("960"));
  setInlineReactions(false);
  dm._handleMessage(msg(961, "ho", { reactions: { "🎉": 1 } }));
  ok("default style: reaction line in the text", dm.log.at(-1).text.includes("🎉 1"));
}

// 22. quote reply: same conversation only, sent once, test mode still refused
{
  acc._opts.sendMode = "note-to-self";
  const note = C("Nt8sELf2");
  note._handleMessage(msg(970, "the message to answer"));
  fin._handleMessage(msg(971, "a finance message"));
  ok(
    "reply to a message of this conversation",
    note._setReply(970) === true && note._replyTo?.id === 970 && note._replyTo.snippet.includes("answer"),
  );
  ok("reply to a message of another conversation refused", note._setReply(971) === false && note._replyTo?.id === 970);
  ok("reply to a non-integer id refused", note._setReply("970") === false);
  posts.length = 0;
  await acc._send(note, "my answer");
  const p1 = posts.find(p => p.path.endsWith("/chat/Nt8sELf2"));
  ok("send carries replyTo", p1?.body.replyTo === 970, JSON.stringify(p1?.body));
  ok("reply cleared after the send", note._replyTo === null);
  posts.length = 0;
  await acc._send(note, "next message");
  ok("next message is not a reply", posts.find(p => p.path.endsWith("/chat/Nt8sELf2"))?.body.replyTo === undefined);
  note._replyTo = { id: 971, name: "x", snippet: "" }; // forced: an id from another conversation
  posts.length = 0;
  await acc._send(note, "forced");
  ok("foreign replyTo dropped at send", posts.find(p => p.path.endsWith("/chat/Nt8sELf2"))?.body.replyTo === undefined);
  note._replyTo = null;
  fin._setReply(971);
  posts.length = 0;
  await acc._send(fin, "reply in a group");
  ok("test mode: reply in a group refused, nothing posted", posts.length === 0 && fin._replyTo?.id === 971);
  fin._clearReply();
  const th = acc._openConv(ROOMS.Nt8sELf2, 975, "T");
  th._handleMessage(msg(976, "in thread", { threadId: 975 }));
  th._setReply(976);
  posts.length = 0;
  await acc._post(th, "thread reply", "ref2", th._replyId());
  ok(
    "thread reply keeps threadId and replyTo",
    posts[0]?.body.threadId === 975 && posts[0]?.body.replyTo === 976,
    JSON.stringify(posts[0]?.body),
  );
}

// 23. hover bar menu: kinds, no reactions in "More options", Copy text present
{
  const note = C("Nt8sELf2");
  const acts = note._actionsFor({ _talkId: 970, system: false });
  ok(
    "actions have kinds",
    acts.every(a => typeof a.kind === "string"),
  );
  const more = acts.filter(a => a.kind !== "react" && a.kind !== "reply");
  ok(
    "More options: no reactions, has Copy text",
    more.length > 0 && !more.some(a => a.label.startsWith("React")) && more.some(a => a.kind === "copy"),
  );
}

// 24. reaction pills: no count for 1
{
  const parts = pillParts({ "👍": 1, "🎉": 3, x: 0 }, ["🎉"]);
  ok("pill: count hidden for 1", parts.find(p => p.emoji === "👍")?.count === "");
  ok(
    "pill: count shown for 3, mine marked",
    parts.find(p => p.emoji === "🎉")?.count === "3" && parts.find(p => p.emoji === "🎉").mine,
  );
  ok("pill: zero counts dropped", parts.length === 2);
}

// 25. Open thread selects the thread at once (new and already open)
{
  focused = null;
  fin._handleMessage(msg(980, "thread start", { threadTitle: "Budget", threadReplies: 1, threadId: 980 }));
  const p = acc._openThread(fin, 980, "Budget");
  ok("new thread: focused before the history is loaded", focused?._threadId === 980);
  await p;
  focused = null;
  await acc._openThread(fin, 980, "Budget");
  ok("open thread: focused again", focused?._threadId === 980);
}

// 26. WebDAV for attachments: methods, paths, never the Talk folder, never overwrite
{
  const got = [];
  globalThis.fetch = async (url, init) => {
    got.push({
      url: String(url),
      method: init.method,
      headers: init.headers,
      redirect: init.redirect,
      credentials: init.credentials,
    });
    return { status: 201, ok: true, headers: new Map(), text: async () => "" };
  };
  const api3 = new TalkApi("https://cloud.example", "u", "p");
  const root = "/remote.php/dav/files/me/Chat%20attachments";
  await api3.dav("PUT", `${root}/a.txt`, root, { body: new Uint8Array([1]) });
  ok(
    "PUT into the attachment folder, never overwrites",
    got[0]?.method === "PUT" &&
      got[0].headers["If-None-Match"] === "*" &&
      got[0].url === "https://cloud.example" + root + "/a.txt",
  );
  ok("PUT: no redirects, no cookies", got[0].redirect === "error" && got[0].credentials === "omit");
  await api3.dav("PROPFIND", "/remote.php/dav/files/me", root, { body: "x" });
  ok(
    "PROPFIND of a parent folder allowed (share check)",
    got[1]?.method === "PROPFIND" && got[1].headers.Depth === "0",
  );
  let refused = 0;
  const tries = [
    ["DELETE", `${root}/a.txt`, root],
    ["PUT", "/remote.php/dav/files/me/Other/a.txt", root],
    ["PUT", `${root}/../Other/a.txt`, root],
    ["PUT", `${root}/%2e%2e/a.txt`, root],
    ["MKCOL", "/remote.php/dav/files/me", root],
    ["PUT", "/remote.php/dav/files/me/Talk/a.txt", "/remote.php/dav/files/me/Talk"],
    ["PUT", "/remote.php/dav/files/me/talk/x/a.txt", "/remote.php/dav/files/me/talk/x"],
    ["PROPFIND", "/remote.php/dav/files/me/Other", root],
    ["PUT", `${root}/a.txt?x=1`, root],
  ];
  for (const [m, p, r] of tries) {
    try {
      await api3.dav(m, p, r, {});
    } catch (e) {
      refused++;
    }
  }
  ok(
    "other methods, other paths and the Talk folder refused",
    refused === tries.length && got.length === 2,
    `refused ${refused}/${tries.length}, requests ${got.length}`,
  );
}

// 27. folder privacy check fails closed
{
  const xml = (st, perms, mount = "") =>
    `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:response><d:propstat><d:prop><oc:share-types>${st}</oc:share-types><oc:permissions>${perms}</oc:permissions><nc:mount-type>${mount}</nc:mount-type></d:prop></d:propstat></d:response></d:multistatus>`;
  ok("private folder accepted", folderPrivacy(207, xml("", "RGDNVCK")).ok);
  ok("shared with others refused", !folderPrivacy(207, xml("<oc:share-type>0</oc:share-type>", "RGDNVCK")).ok);
  ok("shared link refused", !folderPrivacy(207, xml("<oc:share-type>3</oc:share-type>", "RGDNVCK")).ok);
  ok("shared with you refused", !folderPrivacy(207, xml("", "SRGDNVCK")).ok);
  ok("mounted refused", !folderPrivacy(207, xml("", "RGDNVCKM")).ok);
  ok("group folder refused", !folderPrivacy(207, xml("", "RGDNVCK", "group")).ok);
  ok("no permissions: refused", !folderPrivacy(207, "<d:multistatus/>").ok);
  ok("not 207: refused", !folderPrivacy(404, xml("", "RGDNVCK")).ok);
  ok(
    "safe file names",
    safeFileName("../../etc/passwd") === "_.._etc_passwd" &&
      safeFileName(".hidden") === "hidden" &&
      safeFileName("a\u0000b.txt") === "a_b.txt" &&
      safeFileName("") === "file",
  );
}

// 28. sending files: checks, private folder, no overwrite, share into this conversation only
{
  const note = C("Nt8sELf2");
  acc._opts.sendMode = "note-to-self";
  acc._opts.attachmentFolder = "Chat attachments";
  const priv = `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><oc:permissions>RGDNVCK</oc:permissions></d:multistatus>`;
  const shared = `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><oc:share-types><oc:share-type>0</oc:share-type></oc:share-types><oc:permissions>RGDNVCK</oc:permissions></d:multistatus>`;
  let folderXml = priv,
    davCalls = [];
  const exists = new Set(["/remote.php/dav/files/me/Chat%20attachments/report.pdf"]);
  acc._api.dav = async (method, path, root) => {
    davCalls.push({ method, path, root });
    if (method === "PROPFIND") {
      return { status: 207, text: path.endsWith("attachments") ? folderXml : priv };
    }
    if (method === "PUT") {
      return exists.has(path) ? { status: 412, text: "" } : (exists.add(path), { status: 201, text: "" });
    }
    return { status: 201, text: "" };
  };
  const file = (name, size = 3) => ({ name, size, read: async () => new Uint8Array(size) });
  posts.length = 0;
  const okSend = await acc._sendFiles(note, [file("report.pdf")], "here it is");
  const share = posts.find(p => p.path.endsWith("/shares"));
  ok("file sent", okSend === true && !!share);
  ok(
    "existing name not overwritten: report (2).pdf",
    davCalls.some(c => c.method === "PUT" && c.path.endsWith("/report%20(2).pdf")) &&
      share?.body.path === "/Chat attachments/report (2).pdf",
    share?.body.path,
  );
  ok(
    "shared into this conversation only, with caption",
    share?.body.shareType === 10 &&
      share?.body.shareWith === "Nt8sELf2" &&
      JSON.parse(share.body.talkMetaData).caption === "here it is",
  );
  ok(
    "every DAV call is inside the attachment root or a parent",
    davCalls.every(c => c.root === "/remote.php/dav/files/me/Chat%20attachments"),
  );
  posts.length = 0;
  davCalls = [];
  folderXml = shared;
  const refusedShared = await acc._sendFiles(note, [file("b.txt")], "");
  ok(
    "shared folder: refused, nothing uploaded",
    refusedShared === false &&
      !davCalls.some(c => c.method === "PUT") &&
      posts.length === 0 &&
      note.log.at(-1).text.includes("not private"),
  );
  folderXml = priv;
  acc._opts.attachmentFolder = "Talk/private";
  davCalls = [];
  ok(
    "Talk folder setting refused",
    (await acc._sendFiles(note, [file("c.txt")], "")) === false && davCalls.length === 0,
  );
  acc._opts.attachmentFolder = "Chat attachments";
  davCalls = [];
  posts.length = 0;
  ok(
    "test mode: group refused, nothing uploaded",
    (await acc._sendFiles(fin, [file("d.txt")], "")) === false && davCalls.length === 0 && posts.length === 0,
  );
  ok(
    "too large refused",
    (await acc._sendFiles(note, [file("e.bin", 101 * 1024 * 1024)], "")) === false && davCalls.length === 0,
  );
  note._handleMessage(msg(990, "answer me"));
  note._setReply(990);
  posts.length = 0;
  await acc._sendFiles(note, [file("f.txt")], "");
  const s2 = posts.find(p => p.path.endsWith("/shares"));
  ok(
    "file as a reply: replyTo in talkMetaData, reply cleared",
    JSON.parse(s2?.body.talkMetaData || "{}").replyTo === 990 && note._replyTo === null,
  );
}

// 29. user avatars: own server, plain ids only
{
  ok(
    "user avatar path",
    userAvatarPath("anna.b@x") === "/index.php/avatar/anna.b%40x/64" && isUserAvatarPath(userAvatarPath("anna.b@x")),
  );
  ok(
    "avatar path tricks refused",
    !isUserAvatarPath("/index.php/avatar/..%2F..%2Fx/64") &&
      !isUserAvatarPath("/index.php/avatar/a/b/64") &&
      !isUserAvatarPath("/index.php/avatar/%2e%2e/64") &&
      !isUserAvatarPath("/index.php/avatar/a/128"),
  );
  let calls = 0;
  acc._api.fetchFile = async () => {
    calls++;
    return { bytes: new Uint8Array([1]), type: "image/png" };
  };
  let rejected = 0;
  for (const [t, id] of [
    ["guests", "x"],
    ["federated_users", "a@other.example"],
    ["bots", "b"],
  ]) {
    await acc._userAvatar(t, id).catch(() => rejected++);
  }
  ok("no avatar requests for guests, federated users, bots", rejected === 3 && calls === 0);
  const url = await acc._userAvatar("users", "bob");
  ok(
    "user avatar cached as a local chrome URL",
    /^chrome:\/\/nctalkmedia\/content\/avatars\/[0-9a-f]+\.png$/.test(url) && calls === 1,
    url,
  );
  await acc._userAvatar("users", "bob");
  ok("one request per user", calls === 1);
}

// 30. header avatar: convIconFilename from the room picture
{
  acc._api.fetchFile = async () => ({ bytes: new Uint8Array([2]), type: "image/jpeg" });
  acc._avatars = new Map();
  const dm = acc._openConv(ROOMS.Fn4nT3aM);
  await settle();
  ok(
    "header icon set from the room avatar",
    /^chrome:\/\/nctalkmedia\//.test(dm.convIconFilename),
    dm.convIconFilename,
  );
  const n2 = acc._openConv(ROOMS.Nt8sELf2, 0);
  await settle();
  ok("note to self: no header icon", !n2.convIconFilename);
}

// 31. avatars stay between starts, chat images do not
{
  const load = async () => {
    return { bytes: new Uint8Array(10), type: "image/png" };
  };
  const u1 = await avatarURL("uavatar:test:zed", load);
  IOUtils.files.set(mediaDir() + "/chatimage.png", new Uint8Array(1));
  await clearMedia();
  ok(
    "start: chat images removed, avatars kept",
    !IOUtils.files.has(mediaDir() + "/chatimage.png") && [...IOUtils.files.keys()].some(k => k.includes("/avatars/")),
  );
  ok("avatar path in the cache", /\/avatars\/[0-9a-f]+\.png$/.test(u1), u1);
  ok(
    "svg/unknown type refused",
    await avatarURL("uavatar:test:svg", async () => ({ bytes: new Uint8Array(1), type: "image/svg+xml" })).then(
      () => false,
      () => true,
    ),
  );
}

// 32. catch-up per tick: only changed rooms; every room once a minute
{
  const calls = [];
  const saved = acc._api.ocs;
  acc._api.ocs = async (m, p, o = {}) => {
    if (p.endsWith("/room")) {
      return {
        status: 200,
        data: o.query?.modifiedSince ? [ROOMS.Fn4nT3aM] : Object.values(ROOMS),
        headers: new Map([["X-Nextcloud-Talk-Modified-Before", "1"]]),
      };
    }
    if (p.includes("/chat/") && o.query?.lookIntoFuture === 1) {
      calls.push(p.split("/chat/")[1]);
    }
    return saved.call(acc._api, m, p, o);
  };
  acc._lastSweep = Date.now();
  acc._modifiedSince = "1";
  acc._lastFull = Date.now();
  acc._scheduleTick = () => {};
  await acc._tick();
  ok(
    "tick: one changed room, one catch-up request",
    calls.length === 1 && calls[0] === "Fn4nT3aM",
    JSON.stringify(calls),
  );
  calls.length = 0;
  acc._lastSweep = Date.now() - 61000;
  await acc._tick();
  ok(
    "tick after a minute: every open room",
    calls.length === acc._convs.size || calls.length === new Set([...acc._convs.values()].map(c => c._token)).size,
    `${calls.length}`,
  );
  acc._api.ocs = saved;
}

// 32b. the partners' status in the room list: at most every 30 s; an answer without it keeps the last status
{
  const withStatus = [];
  const saved = acc._api.ocs;
  const dm = { ...Object.values(ROOMS).find(r => r.type === 1) };
  ["status", "statusIcon", "statusMessage", "statusClearAt"].forEach(f => delete dm[f]); // as without includeStatus
  acc._api.ocs = async (m, p, o = {}) => {
    if (p.endsWith("/room")) {
      withStatus.push(!!o.query?.includeStatus);
      const room = o.query?.includeStatus ? { ...dm, status: "dnd", statusMessage: "Focus time" } : { ...dm };
      return { status: 200, data: [room], headers: new Map([["X-Nextcloud-Talk-Modified-Before", "1"]]) };
    }
    return saved.call(acc._api, m, p, o);
  };
  acc._modifiedSince = "1";
  acc._lastFull = Date.now();
  acc._lastSweep = Date.now();
  acc._lastStatus = 0;
  acc._scheduleTick = () => {};
  await acc._tick();
  await acc._tick();
  const kept = acc._rooms.get(dm.token);
  acc._lastStatus = Date.now() - 31000;
  await acc._tick();
  ok("room list: the status at most every 30 s", withStatus.join() === "true,false,true", withStatus.join());
  ok(
    "room list without status: the partner keeps the status",
    kept.status === "dnd" && kept.statusMessage === "Focus time",
    JSON.stringify([kept.status, kept.statusMessage]),
  );
  acc._api.ocs = saved;
}

// A small DOM for the input box tests: text nodes and elements, as markdownOf reads them.
const T = text => ({ nodeType: 3, nodeValue: text });
const E = (tag, attrs = {}, ...kids) => ({
  nodeType: 1,
  localName: tag,
  childNodes: kids.map(k => (typeof k === "string" ? T(k) : k)),
  getAttribute: name => attrs[name] ?? null,
});
const domOf = n => (typeof n === "string" ? T(n) : E(n.tag, n.attrs, ...n.children.map(domOf)));
const boxOf = (md, labels = []) => E("div", {}, ...parseMarkdown(md, labels).map(domOf));
/** The tags and links of a tree of parseMarkdown. */
const tagsOf = (trees, out = []) => {
  for (const n of trees) {
    if (typeof n !== "string") {
      out.push(n.attrs.href ? `${n.tag}:${n.attrs.href}` : n.tag);
      tagsOf(n.children, out);
    }
  }
  return out;
};

// 33. the input box: Markdown in the box and back, shortcuts
{
  const key = (k, mods = {}) => shortcutOf({ key: k, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
  ok("shortcut: Ctrl+B", key("b", { ctrlKey: true }) === "Ctrl+B");
  ok("shortcut: Ctrl+Shift+X", key("X", { ctrlKey: true, shiftKey: true }) === "Ctrl+Shift+X");
  ok("shortcut: no Ctrl, no shortcut", key("b") === "" && key("b", { shiftKey: true }) === "");
  ok("shortcut: AltGr is not Ctrl", key("b", { ctrlKey: true, altKey: true }) === "");
  ok("shortcut: Ctrl and a non-letter", key("Enter", { ctrlKey: true }) === "");
  const same = [
    "plain text",
    "**bold**, *italic*, ~~strike~~ and `code`",
    "***both***",
    "one\ntwo\n\nfour",
    "> a quote\n> **two** lines\nafter it",
    "- one\n- two",
    "1. one\n2. two",
    "3. starts at three",
    "```\nconst a = 1;\n  indented\n```",
    "```python\nprint(1)\n```",
    "a [link](https://example.com/a?b=1) here",
    "Hi @Alex Example, look",
    "2*3*4 and snake_case_name",
  ];
  for (const md of same) {
    const back = markdownOf(boxOf(md, ["Alex Example"]));
    ok(`box keeps: ${md.split("\n")[0]}`, back === md, JSON.stringify(back));
  }
  ok("underscore italic", markdownOf(boxOf("an _idea_")) === "an *idea*");
  ok("a mention is one unit", tagsOf(parseMarkdown("Hi @Alex Example", ["Alex Example"])).includes("span"));
  ok("@Name of nobody picked: text", !tagsOf(parseMarkdown("Hi @Alex Example", [])).includes("span"));
  ok("empty text: no lines", markdownOf(boxOf("")) === "");
  // What Gecko's editor makes of your typing
  const md = (...kids) => markdownOf(E("div", {}, ...kids));
  ok("<br> is a line break", md("a", E("br"), "b") === "a\nb");
  ok("the last <br> keeps the line open: no line", md("a", E("br")) === "a" && md(E("br")) === "");
  ok("<br><br>: an empty line", md("a", E("br"), E("br"), "b") === "a\n\nb");
  ok("lines as <div>", md(E("div", {}, "a"), E("div", {}, E("br")), E("div", {}, "b")) === "a\n\nb");
  ok("text then a <div>", md("a", E("div", {}, "b")) === "a\nb");
  ok("no-break spaces are spaces", md("a\u00a0\u00a0b\u200b") === "a  b");
  ok("spaces stay outside of the signs", md(E("b", {}, "bold "), "text") === "**bold** text");
  ok("bold next to bold: one part", md(E("b", {}, "a"), E("strong", {}, "b")) === "**ab**");
  ok("strong, em, del", md(E("strong", {}, "a"), " ", E("em", {}, "b"), " ", E("del", {}, "c")) === "**a** *b* ~~c~~");
  ok("bold over a line break", md(E("b", {}, "a", E("br"), "b")) === "**a**\n**b**");
  ok(
    "a mention unit",
    md("Hi ", E("span", { "data-mention": "Alex Example" }, "@Alex Example"), "!") === "Hi @Alex Example!",
  );
  ok(
    "a mention with changed text: the text",
    md(E("span", { "data-mention": "Alex Example" }, "@Alex Ex")) === "@Alex Ex",
  );
  ok(
    "a link that is its address",
    md(E("a", { href: "https://x.example" }, "https://x.example")) === "https://x.example",
  );
  ok("a javascript: link is only text", md(E("a", { href: "javascript:alert(1)" }, "click")) === "click");
  ok("a picture is its alt text", md(E("img", { alt: "🙂", src: "x" })) === "🙂");
  ok("code with a backtick", md(E("code", {}, "a`b")) === "``a`b``");
  ok("a code block keeps its lines", md(E("pre", {}, "a", E("br"), "  b")) === "```\na\n  b\n```");
  ok("a code block with a language", md(E("pre", { "data-lang": "js" }, "x")) === "```js\nx\n```");
  ok(
    "the language of a pasted code block",
    md(E("pre", {}, E("code", { class: "hljs language-rust" }, "x"))) === "```rust\nx\n```",
  );
  ok("a bad language goes", md(E("pre", { "data-lang": "a b`" }, "x")) === "```\nx\n```");
  ok("```bad language: no language", !parseMarkdown("```a<b\nx\n```")[0].attrs["data-lang"]);
  ok(
    "a nested list",
    md(E("ul", {}, E("li", {}, "a", E("ul", {}, E("li", {}, "b"))), E("li", {}, "c"))) === "- a\n  - b\n- c",
    JSON.stringify(md(E("ul", {}, E("li", {}, "a", E("ul", {}, E("li", {}, "b"))), E("li", {}, "c")))),
  );
  ok("a quote with an empty line", md(E("blockquote", {}, E("div", {}, "a"), E("div", {}, E("br")))) === "> a\n>");
  ok("a heading of a paste", md(E("h2", {}, "Title"), E("p", {}, "text")) === "## Title\ntext");
  ok("HTML source line breaks between blocks", md(E("p", {}, "a"), "\n  ", E("p", {}, "b")) === "a\nb");
  ok("no text of scripts and styles", md(E("style", {}, "p{}"), "a", E("script", {}, "x()")) === "a");
  ok("spaces at the end of a line go", md("a ", E("br"), "b") === "a\nb");
  ok("table cells and unknown tags: their text", md(E("table", {}, E("tr", {}, E("td", {}, "x")))) === "x");
  ok("trailing spaces and lines go", md("a ", E("br"), E("br"), E("br")) === "a");
  // Hostile text: the box makes only its own elements, links only to http(s)
  const bad = tagsOf(parseMarkdown("<img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](https://ok.example)"));
  ok(
    "hostile Markdown: only an https link",
    JSON.stringify(bad) === '["div","a:https://ok.example"]',
    JSON.stringify(bad),
  );
}

// 33a. Markdown that you type: the box formats it at once
{
  const at = (before, format, text) => {
    const m = inlineShortcut(before);
    ok(
      `typed: ${before}`,
      format ? m?.format === format && m.text === text && before.slice(m.start).includes(text) : m === null,
      JSON.stringify(m),
    );
  };
  at("say **hi**", "b", "hi");
  at("say *hi*", "i", "hi");
  at("say _hi_", "i", "hi");
  at("say ***hi***", "bi", "hi");
  at("say ~~hi~~", "s", "hi");
  at("run `a*b*`", "code", "a*b*");
  at("**two words**", "b", "two words");
  at("**hi*"); // the bold is not complete
  at("***hi**");
  at("** hi**");
  at("2 * 3 *");
  at("a*b*");
  at("snake_case_");
  at("``");
  at("```");
  at("plain text");
  ok("typed: the start of the signs", inlineShortcut("say **hi**").start === 4);
  ok("typed: - is a list", blockShortcut("- ") === "ul" && blockShortcut("*\u00a0") === "ul");
  ok("typed: 1. is a numbered list", blockShortcut("1. ") === "ol");
  ok("typed: > is a quote", blockShortcut("> ") === "quote");
  ok("typed: text and - is no list", blockShortcut("a - ") === null && blockShortcut("-") === null);
  ok("typed: ``` opens a code block", fenceOf("```") === "" && fenceOf("```python") === "python");
  ok("typed: ``` with text is no code block", fenceOf("```a b") === null && fenceOf("a ```") === null);
}

// 34. every one-to-one chat listed; old ones load their history only when opened
{
  const a4 = new TalkAccount({}, {});
  const old = {
    token: "OldDm9xY",
    type: 1,
    name: "erin",
    displayName: "Erin",
    lastMessage: { id: 70 },
    lastActivity: Date.now() / 1000 - 200 * 86400,
    unreadMessages: 0,
  };
  Object.assign(a4, {
    _myId: "me",
    _stopped: false,
    _features: new Set(),
    _opts: { historyCount: 5, activeDays: 30, sendMode: "note-to-self" },
    _state: { lastSeen: { OldDm9xY: 70 } },
  });
  a4._saveState = () => {};
  const chats = [];
  a4._api = {
    ocs: async (m, p, o = {}) => {
      if (p.endsWith("/room")) {
        return { status: 200, data: [old], headers: new Map() };
      }
      if (p.includes("/chat/")) {
        chats.push(p.split("/chat/")[1]);
        return { status: 200, data: [msg(70, "hi erin")], headers: new Map() };
      }
      return api.ocs(m, p, o);
    },
  };
  await a4._refreshRooms(true);
  const dm = a4._convs.get("OldDm9xY");
  ok("old one-to-one chat listed", !!dm && dm._lazy === true);
  ok("no history request at start", chats.length === 0, JSON.stringify(chats));
  ok("catch-up skips it", (await a4._catchUpAll({ all: true })) === 0 && chats.length === 0);
  a4._setActive = () => {};
  a4._onSelected(dm);
  await settle();
  ok(
    "history loads when opened",
    chats.length === 1 && dm._lazy === false && dm._historyShown > 0 && dm.log.some(e => e.text?.includes("hi erin")),
    `${chats.length}`,
  );
  const a5 = new TalkAccount({}, {});
  Object.assign(a5, {
    _myId: "me",
    _stopped: false,
    _features: new Set(),
    _opts: { historyCount: 5, activeDays: 30, allDirect: false },
    _state: { lastSeen: { OldDm9xY: 70 } },
  });
  a5._saveState = () => {};
  a5._api = a4._api;
  await a5._refreshRooms(true);
  ok("option off: old chat not listed", !a5._convs.has("OldDm9xY"));
}

// 35. a reply sent in a thread shows in the thread at once (Talk's real answer: isThread, threadId, parent)
{
  acc._stopped = false;
  const room = ROOMS.Nt8sELf2;
  const th = acc._convs.get("Nt8sELf2/975") || acc._openConv(room, 975, "T");
  const start = { ...msg(975, "start", { isThread: true, threadId: 975, threadTitle: "T", threadReplies: 1 }) };
  postReply = () => ({
    status: 201,
    data: msg(995, "my thread answer", {
      actorId: "me",
      isThread: true,
      threadId: 975,
      threadTitle: "T",
      threadReplies: 2,
      parent: start,
    }),
    headers: new Map(),
  });
  await acc._send(th, "my thread answer");
  ok(
    "thread reply shown in the thread",
    th.log.some(e => e.text?.includes("my thread answer")),
    JSON.stringify(th.log.slice(-2).map(e => e.text?.slice(0, 60))),
  );
}

// 36. Direct messages: the last activity first; a newer message moves the chat up
{
  const fake = (token, name, t) =>
    ui({ _token: token, _account: acc, _room: { token, type: 1, displayName: name, lastActivity: t } });
  const now = 2e9;
  const anna = fake("DmAnna001", "Anna", now - 100);
  const zoe = fake("DmZoe0001", "Zoe", now - 10);
  const sorted = () =>
    [anna, zoe]
      .sort((x, y) => compareKeys(sortKey(x), sortKey(y)))
      .map(u => u.target._room.displayName)
      .join(",");
  ok("direct messages: last activity first", sorted() === "Zoe,Anna", sorted());
  let queued = 0;
  const origQ = acc._queueResort;
  acc._queueResort = () => queued++;
  acc._noteActivity("DmAnna001", now);
  ok("a new message moves the chat up", sorted() === "Anna,Zoe" && queued === 1, `${sorted()} ${queued}`);
  acc._noteActivity("DmAnna001", now - 50);
  ok("an older message does not move it", queued === 1);
  acc._queueResort = origQ;
}

// 37. Nextcloud user status: clear times, requests, heartbeat, Do not disturb
{
  const now = new Date(2026, 11, 16, 10, 30, 0); // Wednesday, local time
  const sec = d => Math.floor(d.getTime() / 1000);
  ok("clearAt: period", clearAtFor({ type: "period", time: 3600 }, now) === sec(now) + 3600);
  ok(
    "clearAt: end of day",
    clearAtFor({ type: "end-of", time: "day" }, now) === sec(new Date(2026, 11, 16, 23, 59, 59)),
  );
  ok(
    "clearAt: end of week (Sunday)",
    clearAtFor({ type: "end-of", time: "week" }, now) === sec(new Date(2026, 11, 20, 23, 59, 59)),
  );
  ok("clearAt: none", clearAtFor(null, now) === null);
  ok(
    "clearAt labels",
    clearAtLabel({ type: "period", time: 3600 }) === "1 hour" &&
      clearAtLabel({ type: "period", time: 1800 }) === "30 minutes" &&
      clearAtLabel({ type: "end-of", time: "day" }) === "Today",
  );
  ok(
    "one emoji only",
    oneEmoji("📅") === "📅" &&
      oneEmoji("") === "" &&
      oneEmoji("ab") === null &&
      oneEmoji("📅📅") === null &&
      oneEmoji("👩‍💻") === "👩‍💻",
  );

  const sa = new TalkAccount({}, {});
  const calls = [];
  let own = { status: "online", statusIsUserDefined: false, icon: null, message: null, messageId: null, clearAt: null };
  Object.assign(sa, {
    _myId: "me",
    _stopped: false,
    _features: new Set(),
    _opts: {},
    _state: { lastSeen: {} },
    _userStatusCaps: { enabled: true, restore: true, supports_busy: true },
  });
  sa._api = {
    ocs: async (m, p, o = {}) => {
      calls.push([m, p.replace("/ocs/v2.php/apps/user_status/api/v1", ""), o.body ? JSON.stringify(o.body) : ""]);
      if (p.endsWith("/predefined_statuses")) {
        return {
          status: 200,
          data: [
            { id: "meeting", icon: "📅", message: "In a meeting", clearAt: { type: "period", time: 3600 } },
            { id: "call", icon: "💬", message: "In a call", clearAt: null, visible: false },
          ],
          headers: new Map(),
        };
      }
      if (p.endsWith("/statuses/_me")) {
        return { status: 200, data: { status: "online", icon: null, message: null }, headers: new Map() };
      }
      if (m === "PUT" && p.endsWith("/status")) {
        own = { ...own, status: o.body.statusType, statusIsUserDefined: true };
      }
      if (m === "PUT" && p.endsWith("/heartbeat")) {
        return {
          status: 200,
          data: { ...own, status: own.statusIsUserDefined ? own.status : o.body.status },
          headers: new Map(),
        };
      }
      return { status: 200, data: own, headers: new Map() };
    },
  };
  await sa._fetchPredefined();
  ok("predefined: only visible ones", sa._predefined.length === 1 && sa._predefined[0].id === "meeting");
  await sa._setStatusType("dnd");
  ok(
    "set status: PUT status, then read it",
    calls.some(c => c[0] === "PUT" && c[1] === "/user_status/status" && c[2] === '{"statusType":"dnd"}') &&
      sa._ownStatus.status === "dnd",
  );
  let refused = false;
  try {
    await sa._setStatusType("offline-forever");
  } catch (e) {
    refused = e.kind === "client";
  }
  ok("unknown status refused without a request", refused && !calls.some(c => c[2].includes("offline-forever")));
  calls.length = 0;
  await sa._setPredefinedMessage("meeting");
  const pre = calls.find(c => c[1] === "/user_status/message/predefined");
  ok(
    "predefined message with its clear time",
    pre && JSON.parse(pre[2]).messageId === "meeting" && JSON.parse(pre[2]).clearAt > Date.now() / 1000,
  );
  calls.length = 0;
  let long = false;
  try {
    await sa._setCustomMessage("🌴", "x".repeat(81));
  } catch (e) {
    long = /too long/.test(e.message);
  }
  ok("custom message: 80 characters at most", long && calls.length === 0);
  await sa._setCustomMessage("🌴", "  Off to the beach  ", "none");
  const cu = calls.find(c => c[1] === "/user_status/message/custom");
  ok(
    "custom message sent trimmed, no clear time",
    cu &&
      JSON.parse(cu[2]).message === "Off to the beach" &&
      JSON.parse(cu[2]).statusIcon === "🌴" &&
      JSON.parse(cu[2]).clearAt === null,
    cu?.[2],
  );
  calls.length = 0;
  await sa._setCustomMessage("", "", "none");
  ok(
    "empty custom message clears",
    calls.some(c => c[0] === "DELETE" && c[1] === "/user_status/message"),
  );

  // heartbeat: online when active, away when idle; nothing with the option off
  own = { status: "online", statusIsUserDefined: false };
  calls.length = 0;
  const idleSvc = {
    idleTime: 0,
    obs: null,
    addIdleObserver(o) {
      this.obs = o;
    },
    removeIdleObserver() {
      this.obs = null;
    },
  };
  sa._startPresence(idleSvc);
  await settle();
  ok(
    "heartbeat at start: online",
    calls.some(c => c[1] === "/heartbeat" && c[2] === '{"status":"online"}'),
  );
  idleSvc.obs.observe(null, "idle");
  await settle();
  ok(
    "heartbeat when idle: away",
    calls.some(c => c[1] === "/heartbeat" && c[2] === '{"status":"away"}'),
  );
  sa._stopPresence();
  ok("idle observer removed", idleSvc.obs === null);
  calls.length = 0;
  sa._opts.reportPresence = false;
  sa._startPresence(idleSvc);
  await settle();
  ok("no heartbeat with the option off", !calls.some(c => c[1] === "/heartbeat") && idleSvc.obs === null);

  // automatic status (calendar): Back to … from Nextcloud's saved status
  own = { status: "busy", statusIsUserDefined: true, icon: "📅", message: "In a meeting", messageId: "meeting" };
  await sa._fetchOwnStatus();
  ok("automatic status: saved status read", sa._ownStatus.backup?.status === "online");
  calls.length = 0;
  await sa._revertStatus();
  ok(
    "back to the saved status: revert request",
    calls.some(c => c[0] === "DELETE" && c[1] === "/user_status/revert/meeting"),
  );

  // Do not disturb: no Thunderbird pop-up for Talk; other accounts unchanged
  sa._ownStatus = { status: "dnd" };
  const talkMsg = { conversation: { _account: sa } };
  ok("dnd: Talk message muted", mutedMessage(talkMsg) === true);
  sa._ownStatus = { status: "online" };
  ok("online: Talk message notifies", mutedMessage(talkMsg) === false);
  ok(
    "other protocol: notifies",
    mutedMessage({ conversation: { account: { protocol: { id: "prpl-irc" } } } }) === false,
  );

  const t = statusText({ status: "busy", icon: "📅", message: "In a meeting", clearAt: null });
  ok(
    "status text: message first, status in the tooltip",
    t.label === "📅 In a meeting" && t.title.startsWith("Busy · 📅 In a meeting"),
    JSON.stringify(t),
  );
  ok("status text without message: status name", statusText({ status: "dnd" }).label === "Do not disturb");
}

// 38. release: a new account can send everywhere; safe mode stays available
{
  const { TalkProtocol } = await import("./talkProtocol.js");
  const opts = TalkProtocol.prototype.options;
  ok(
    "sending: default all conversations, safe mode still offered",
    opts.sendMode.default === "all" && "note-to-self" in opts.sendMode.listValues,
  );
}

// 39. New Chat Account wizard: a Server field before Username. With a default server (build setting) it shows the
// server, greyed out. Without one the user types it, and "Next" waits for a valid server. No "Advanced" page.
{
  const { hookAccountWizard } = await import("./talkUiJoin.js");
  const { TalkProtocol } = await import("./talkProtocol.js");
  ok("source build: no default server", TalkProtocol.prototype.options.server.default === "");
  ok("source build: no library folder", TalkProtocol.prototype.options.gifFolder.default === "");
  const wizard = defaultServer => {
    const page = id => ({
      id,
      next: id === "accountpassword" ? "accountadvanced" : "",
      on: {},
      addEventListener(t, f) {
        (this.on[t] ||= []).push(f);
      },
    });
    const grid = {
      children: [],
      prepend(...n) {
        this.children.unshift(...n);
      },
    };
    const el = () => ({
      attrs: {},
      classList: { add() {} },
      setAttribute(k, v) {
        this.attrs[k] = v;
      },
      addEventListener(t, f) {
        this.oninput = f;
      },
      focus() {},
    });
    const pages = {
      accountusername: page("accountusername"),
      accountpassword: page("accountpassword"),
      accountsummary: page("accountsummary"),
      userNameBox: grid,
      summaryRows: {},
    };
    const wiz = { canAdvance: false };
    const rows = [];
    const option = { name: "server", getString: () => defaultServer };
    const aw = {
      proto: { id: "prpl-nctalk", getOptions: () => [option] },
      nameOk: true,
      checkUsername() {
        wiz.canAdvance = this.nameOk;
      },
      createSummaryRow: (l, v) => rows.push([l, v]),
      prefs: [],
    };
    const doc = {
      getElementById: id => pages[id] || grid.children.find(c => c.id === id) || null,
      createXULElement: el,
      createElementNS: el,
      querySelector: () => wiz,
    };
    const win = { setTimeout: f => f(), document: doc, accountWizard: aw };
    hookAccountWizard(win);
    const show = id => pages[id].on.pageshow.forEach(f => f());
    const field = () => doc.getElementById("nctalk-server");
    const type = v => {
      field().value = v;
      field().oninput();
    };
    return { pages, rows, aw, wiz, show, field, type };
  };

  const set = wizard("https://cloud.example.com");
  set.show("accountusername");
  ok(
    "default server: shown, greyed out, Next on",
    set.field()?.value === "https://cloud.example.com" && set.field().disabled && set.wiz.canAdvance,
  );
  set.show("accountpassword");
  ok("no Advanced page: password goes to summary", set.pages.accountpassword.next === "accountsummary");
  set.show("accountsummary");
  ok(
    "default server: the summary names it, no pref saved",
    set.rows[0]?.[1] === "https://cloud.example.com" && !set.aw.prefs.length,
    JSON.stringify(set.rows),
  );

  const none = wizard("");
  none.show("accountusername");
  ok(
    "no default: empty, editable, Next off",
    none.field()?.value === "" && !none.field().disabled && !none.wiz.canAdvance,
  );
  none.type("http://cloud.example.org");
  ok("no default: http refused", !none.wiz.canAdvance);
  none.type("cloud.example.org");
  ok("no default: a valid server turns Next on", none.wiz.canAdvance);
  none.aw.nameOk = false;
  none.type("cloud.example.org");
  ok("no default: Next also needs the username", !none.wiz.canAdvance);
  none.show("accountusername");
  ok("the field is made one time and keeps its value", none.field().value === "cloud.example.org");
  none.show("accountsummary");
  ok(
    "no default: the typed server is saved with the account",
    none.rows[0]?.[1] === "https://cloud.example.org" &&
      none.aw.prefs.length === 1 &&
      none.aw.prefs[0].value === "https://cloud.example.org",
    JSON.stringify(none.aw.prefs),
  );

  set.aw.proto = { id: "prpl-irc", getOptions: () => [] };
  set.show("accountpassword");
  ok("other protocols keep Advanced", set.pages.accountpassword.next === "accountadvanced");
}

// 40. your message shows at once with a tick; the server's copy replaces it; failure keeps it, marked
{
  const { tickState } = await import("./talkUiMessages.js");
  const note = C("Nt8sELf2");
  acc._opts.sendMode = "note-to-self";
  let release;
  const gate = new Promise(r => (release = r));
  let sentBody = null;
  postReply = async (path, body) => {
    sentBody = body;
    await gate;
    return {
      status: 201,
      data: msg(901, body.message, { actorId: "me", referenceId: body.referenceId, threadId: 901 }),
      headers: new Map(),
    };
  };
  note.log.length = 0;
  const sending = acc._send(note, "On my way", false);
  await settle();
  const pend = note.log.find(e => e.op === "new" && String(e.props.remoteId).startsWith("p"));
  ok(
    "shown before the server answers, outgoing, not logged",
    pend &&
      pend.props.outgoing &&
      pend.props.noLog &&
      pend.text.includes("On my way") &&
      !note.log.some(e => e.props?.remoteId === "901"),
  );
  ok("tick: sending", pend && tickState(note, pend.props.remoteId) === "sending");
  ok("local id is the referenceId sent", pend && sentBody && pend.props.remoteId === "p" + sentBody.referenceId);
  release();
  await sending;
  await settle();
  const rmAt = note.log.findIndex(e => e.op === "rm" && e.rid === pend.props.remoteId);
  const realAt = note.log.findIndex(e => e.op === "new" && e.props.remoteId === "901");
  ok(
    "server copy replaces the local one",
    rmAt >= 0 && realAt >= 0 && note._pending.size === 0,
    JSON.stringify(note.log.map(e => e.op + ":" + (e.rid || e.props?.remoteId))),
  );
  ok("tick: sent", tickState(note, "901") === "sent");
  note._applyRoom({ ...note._room, lastCommonReadMessage: 901 });
  ok("tick: read by everyone", tickState(note, "901") === "read");
  ok("no tick on other people's messages", tickState(note, "20") === null);

  // the long poll brings the copy first: the local one goes at once, nothing doubled
  note.log.length = 0;
  let release2;
  const gate2 = new Promise(r => (release2 = r));
  postReply = async (path, body) => {
    sentBody = body;
    await gate2;
    return {
      status: 201,
      data: msg(902, body.message, { actorId: "me", referenceId: body.referenceId, threadId: 902 }),
      headers: new Map(),
    };
  };
  const s2 = acc._send(note, "Second", false);
  await settle();
  note._handleMessage(msg(902, "Second", { actorId: "me", referenceId: sentBody.referenceId, threadId: 902 }));
  ok("copy from the poll removes the local one", note._pending.size === 0 && note.log.some(e => e.op === "rm"));
  release2();
  await s2;
  await settle();
  ok("not shown twice", note.log.filter(e => e.op === "new" && e.props.remoteId === "902").length === 1);

  // failure: the local message stays, marked, with the retry line
  note.log.length = 0;
  postReply = async () => {
    throw new TalkError("network", 0, "offline");
  };
  await acc._send(note, "Lost", false);
  await settle();
  const lost = note.log.find(e => e.op === "new" && String(e.props.remoteId).startsWith("p"));
  ok(
    "failed: kept and marked, retry line written",
    lost && tickState(note, lost.props.remoteId) === "failed" && note.log.some(e => e.props?._retry),
  );
  postReply = null;
}

// 41. pictures: preview first (big screenshots), GIFs as files, fallback both ways
{
  const { AvatarMethods } = await import("./talkAvatars.js");
  const calls = [];
  const mk = (failPreview, failDav) => ({
    _myId: "me",
    _server: "https://cloud.example",
    _api: {
      fetchFile: async (path, o = {}) => {
        const kind = path === "/index.php/core/preview" ? "preview" : "dav";
        calls.push(kind + (o.query ? ":" + o.query.x : ""));
        if ((kind === "preview" && failPreview) || (kind === "dav" && failDav)) {
          throw new TalkError("client", 404, "HTTP 404");
        }
        return { bytes: new Uint8Array([1]), type: "image/png" };
      },
    },
  });
  const load = async (acc, file) => {
    calls.length = 0;
    try {
      await AvatarMethods._imageFor.call(acc, file);
    } catch (e) {
      /* mediaURL needs IOUtils: only the order counts here */
    }
    return calls.slice();
  };
  const png = { id: "1", etag: "a", path: "Talk/Screenshot.png", mimetype: "image/png", size: 9e6 };
  ok("screenshot: preview first, 600 px", (await load(mk(false, false), { ...png, etag: "b1" }))[0] === "preview:600");
  ok(
    "no preview: the file itself",
    JSON.stringify(await load(mk(true, false), { ...png, etag: "b2", size: 2e6 })) === '["preview:600","dav"]',
  );
  ok(
    "GIF: the file first (animation)",
    (await load(mk(false, false), { ...png, etag: "b3", size: 2e5, mimetype: "image/gif" }))[0] === "dav",
  );
  ok(
    "big file without preview: not downloaded",
    JSON.stringify(await load(mk(true, false), { ...png, etag: "b5", size: 9e6 })) === '["preview:600"]',
  );
  ok(
    "big GIF: preview only",
    JSON.stringify(await load(mk(false, false), { ...png, etag: "b6", size: 9e6, mimetype: "image/gif" })) ===
      '["preview:600"]',
  );
  ok(
    "GIF not in your files: preview",
    JSON.stringify(await load(mk(false, true), { ...png, etag: "b4", size: 2e5, mimetype: "image/gif" })) ===
      '["dav","preview:600"]',
  );
}

// 42. group chats: one unread bubble with all unread messages, as in one-to-one chats
{
  const { groupUnread } = await import("./talkUiList.js");
  const attrs = new Map();
  const talk = C("aB3dEf7H");
  const item = {
    conv: { isChat: true, account: { protocol: { id: "prpl-nctalk" } }, target: talk },
    getAttribute: k => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
  };
  attrs.set("unreadCount", "(5)");
  attrs.set("unreadTargetedCount", "1");
  groupUnread(item);
  ok("group: bubble shows all 6, no (n)", attrs.get("unreadTargetedCount") === "6" && attrs.get("unreadCount") === "0");
  attrs.set("unreadCount", "0");
  attrs.set("unreadTargetedCount", "0");
  groupUnread(item);
  ok("group read: no bubble", attrs.get("unreadTargetedCount") === "0");
  attrs.set("unreadCount", "(3)");
  attrs.set("unreadTargetedCount", "0");
  groupUnread({ ...item, conv: { ...item.conv, account: { protocol: { id: "prpl-irc" } } } });
  ok("other protocols unchanged", attrs.get("unreadCount") === "(3)");
}

// 43. "recent" sort: by the time of the last message, not Talk's lastActivity (calls change it)
{
  const sa = new TalkAccount({}, {});
  sa._convs = new Map();
  const call = { lastActivity: 2000, lastMessage: { id: 5, timestamp: 1000 } }; // a call after the last message
  const chat = { lastActivity: 1500, lastMessage: { id: 9, timestamp: 1500 } };
  ok("last message time, not lastActivity", sa._activityOf("a", call) === 1000 && sa._activityOf("b", chat) === 1500);
  ok("no last message: lastActivity", sa._activityOf("c", { lastActivity: 700, lastMessage: [] }) === 700);
  sa._lastActivity = new Map([["a", 1800]]);
  ok("a newer message seen since counts", sa._activityOf("a", call) === 1800);

  // The room list gives a call as the last message (a system message): it does not count.
  const ended = { lastActivity: 3000, lastMessage: { id: 12, timestamp: 3000, systemMessage: "call_ended" } };
  ok("call only, nothing else known: the call time", sa._activityOf("d", ended) === 3000);
  sa._convs.set("d", { _room: ended });
  sa._state = { lastSeen: {} };
  sa._saveState = () => {};
  let queued = 0;
  sa._queueResort = () => queued++;
  sa._noteActivity("d", 1200); // the history brings the last real message, older than the call
  ok("call: the last real message counts, the room moves", sa._activityOf("d", ended) === 1200 && queued === 1);
  ok("the time is saved for the next start", sa._state.msgTime.d === 1200);
  sa._lastActivity = new Map();
  ok("next start: the saved time, before any history", sa._activityOf("d", ended) === 1200);
  sa._noteActivity("d", 1100);
  ok("an older message does not move it", queued === 1);
}

// 44. Background requests share 3 connections; a request for the open chat does not wait behind them
{
  const api = new TalkApi("https://cloud.example.org", "me", "pw");
  const release = [];
  let running = 0,
    most = 0;
  globalThis.fetch = () =>
    new Promise(r => {
      running++;
      most = Math.max(most, running);
      release.push(() => {
        running--;
        r({ status: 200, ok: true, headers: new Map(), json: async () => ({ ocs: { data: [] } }) });
      });
    });
  const bg = Array.from({ length: 5 }, () =>
    api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room", { background: true }),
  );
  await Promise.resolve();
  const fg = api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v1/chat/Abcd1234");
  await new Promise(r => setTimeout(r, 0));
  ok(
    "background: at most 3 at a time, the open chat goes at once",
    running === 4 && api.open === 4,
    `${running} ${api.open}`,
  );
  while (release.length) {
    release.shift()();
    await new Promise(r => setTimeout(r, 0));
  }
  await Promise.all([...bg, fg]);
  ok("background: all done, never more than 3 + 1", most === 4 && api.open === 0, `${most} ${api.open}`);
  globalThis.fetch = emojiFetch;
}

// 45. organisation settings: a build value wins over the stored value; Account Settings shows it greyed out
{
  const { settingValue, isLocked } = await import("./talkConfig.js");
  const { lockOrgFields } = await import("./talkSettingsUi.js");
  const org = { server: "https://cloud.example.com", gifFolder: "", emojiFolder: "Team/Emoji" };
  ok(
    "org value wins over the stored value",
    settingValue("server", "https://other.example", org) === "https://cloud.example.com",
  );
  ok("no org value: the stored value", settingValue("gifFolder", "Mine/GIFs", org) === "Mine/GIFs");
  ok("locked only with a value", isLocked("server", org) && !isLocked("gifFolder", org));
  acc._opts.server = "https://cloud.example";
  ok("source build: the account uses its own setting", acc._setting("server") === "https://cloud.example");
  const fields = {};
  for (const n of ["server", "gifFolder", "emojiFolder"]) {
    fields[`server.${n}`] = { value: "typed", disabled: false, title: "" };
  }
  lockOrgFields({ getElementById: id => fields[id] || null }, org);
  ok(
    "Account Settings: org fields greyed out with the org value, others editable",
    fields["server.server"].disabled &&
      fields["server.server"].value === "https://cloud.example.com" &&
      fields["server.emojiFolder"].disabled &&
      !fields["server.gifFolder"].disabled &&
      fields["server.gifFolder"].value === "typed",
  );
}

// 46. custom emoji: names, list, add (never overwrites), delete only your own, WebDAV limited to the folder
{
  const ce = await import("./talkCustomEmoji.js");
  const short = new Map([["smile", "😄"]]);
  ok(
    "emoji name: rules",
    ce.emojiNameProblem("Party!", short, new Map()) !== "" && ce.emojiNameProblem("a", short) !== "",
  );
  ok("emoji name: standard shortcode refused", ce.emojiNameProblem("smile", short).includes("standard"));
  ok(
    "emoji name: existing refused",
    ce.emojiNameProblem("parrot", short, new Map([["parrot", {}]])).includes("exists"),
  );
  ok("emoji name: good", ce.emojiNameProblem("party_parrot", short, new Map()) === "");
  const xml =
    '<d:multistatus xmlns:d="DAV:">' +
    "<d:response><d:href>/remote.php/dav/files/me/Team/Emoji/</d:href></d:response>" +
    "<d:response><d:href>/remote.php/dav/files/me/Team/Emoji/parrot.gif</d:href><d:propstat><d:prop><d:getetag>&quot;e1&quot;</d:getetag></d:prop></d:propstat></d:response>" +
    "<d:response><d:href>/remote.php/dav/files/me/Team/Emoji/parrot.json</d:href></d:response>" +
    "<d:response><d:href>/remote.php/dav/files/me/Team/Emoji/Read%20me.txt</d:href></d:response>" +
    "<d:response><d:href>/remote.php/dav/files/me/Team/Emoji/blob.png</d:href></d:response>" +
    "</d:multistatus>";
  const list = ce.parseEmojiList(xml);
  ok(
    "emoji list: images only, sorted, etag",
    [...list.keys()].join() === "blob,parrot" && list.get("parrot").etag === "e1",
  );
  const parts = ce.splitCustomEmoji("hi :parrot: and :unknown: :blob:", list);
  ok(
    "emoji text: known names split out, unknown stay text",
    JSON.stringify(parts) === '[{"text":"hi "},{"emoji":"parrot"},{"text":" and :unknown: "},{"emoji":"blob"}]',
    JSON.stringify(parts),
  );

  const calls = [];
  const files = { "/remote.php/dav/files/me/Team/Emoji/blob.json": JSON.stringify({ addedBy: "bob" }) };
  const realApi = acc._api;
  acc._api = {
    async emojiDav(method, path, root, opts = {}) {
      calls.push(`${method} ${path.slice(root.length) || "/"}`);
      if (method === "PROPFIND") {
        return { status: 207, text: xml };
      }
      if (method === "PUT") {
        if (files[path] || /\/(parrot|blob)\./.test(path)) {
          return { status: 412, text: "" };
        }
        files[path] = new TextDecoder().decode(opts.body);
        return { status: 201, text: "" };
      }
      return { status: 204, text: "" };
    },
    async fetchFile(path) {
      if (!(path in files)) {
        throw new TalkError("client", 404, "HTTP 404");
      }
      return { bytes: new TextEncoder().encode(files[path]), type: "application/json" };
    },
  };
  acc._shortcodes = short;
  acc._opts.emojiFolder = "";
  ok(
    "no emoji folder: no list and no request",
    !acc.hasCustomEmoji() && (await acc.customEmoji()).size === 0 && !calls.length,
  );
  acc._opts.emojiFolder = "/Team/Emoji/";
  globalThis.customEmojiTestOn = false;
  ok("custom emoji coming soon (preference off): none, even with a folder", !acc.hasCustomEmoji());
  globalThis.customEmojiTestOn = true;
  ok("emoji folder set", acc.hasCustomEmoji() && (await acc.customEmoji(true)).size === 2);
  calls.length = 0;
  await acc.addCustomEmoji("dance", "png", new Uint8Array([1, 2, 3]));
  ok("add: record first, then the image", calls.slice(1, 3).join() === "PUT /dance.json,PUT /dance.png", calls.join());
  ok("add: the record names you", JSON.parse(files["/remote.php/dav/files/me/Team/Emoji/dance.json"]).addedBy === "me");
  let refused = "";
  try {
    await acc.addCustomEmoji("parrot", "gif", new Uint8Array([1]));
  } catch (e) {
    refused = e.message;
  }
  ok("add: an existing name is refused", refused.includes("exists"), refused);
  try {
    await acc.addCustomEmoji("big", "png", new Uint8Array(300 * 1024));
    refused = "";
  } catch (e) {
    refused = e.message;
  }
  ok("add: over 256 KB refused", refused.includes("256"), refused);
  ok("delete: only your own", (await acc.isMyCustomEmoji("dance")) && !(await acc.isMyCustomEmoji("blob")));
  let notMine = false;
  try {
    await acc.deleteCustomEmoji("blob");
  } catch (e) {
    notMine = true;
  }
  ok("delete: another person's emoji refused", notMine);

  // A missing folder is remembered (2 minutes): no PROPFIND for each message or each open of the picker.
  acc._opts.emojiFolder = "/Team/Missing/";
  const missingApi = {
    finds: 0,
    async emojiDav() {
      this.finds++;
      return { status: 404, text: "" };
    },
  };
  acc._api = missingApi;
  const tries = [];
  for (let i = 0; i < 3; i++) {
    tries.push(
      await acc.customEmoji().then(
        () => "list",
        e => e.status,
      ),
    );
  }
  ok(
    "missing emoji folder: one request, then remembered",
    missingApi.finds === 1 && tries.join() === "404,404,404" && acc.customEmojiMissing(),
    `${missingApi.finds} ${tries.join()}`,
  );
  acc._opts.emojiFolder = "/Team/Emoji/";
  acc._emojiList = null;
  acc._api = realApi;

  const api3 = new TalkApi("https://cloud.example", "me", "pw");
  const root = "/remote.php/dav/files/me/Team/Emoji";
  const refusedDav = async (method, path, r = root) => {
    try {
      await api3.emojiDav(method, path, r);
      return false;
    } catch (e) {
      return e.message.startsWith("Refused");
    }
  };
  ok(
    "emoji WebDAV: only the folder list, and files directly in it",
    (await refusedDav("PROPFIND", `${root}/sub`)) &&
      (await refusedDav("PUT", `${root}/sub/x.png`)) &&
      (await refusedDav("PUT", `${root}/x.exe`)) &&
      (await refusedDav("DELETE", `${root}/../Documents/a.png`)) &&
      (await refusedDav("MKCOL", `${root}/new`)) &&
      (await refusedDav("PROPFIND", "/remote.php/dav/files/me", "/remote.php/dav/files/me")),
  );
}

// 47. stickers from Google: nothing loads before consent; the list comes from inside the add-on
{
  const st = await import("./talkStickers.js");
  const realServices = globalThis.Services;
  const prefs = {};
  globalThis.Services = {
    prefs: {
      getBoolPref: (k, d) => (k in prefs ? prefs[k] : d),
      setBoolPref: (k, v) => (prefs[k] = v),
      getStringPref: (k, d) => (k in prefs ? prefs[k] : d),
    },
  };
  const notoFile = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]),
    "noto-stickers.json",
  ]);
  const fetched = [];
  globalThis.fetch = async url => {
    fetched.push(String(url));
    if (String(url) === "resource://nctalk/data/noto-stickers.json") {
      const text = new TextDecoder().decode(GLib.file_get_contents(notoFile)[1]);
      return { json: async () => JSON.parse(text) };
    }
    throw new Error("network");
  };
  const list = await st.notoStickers();
  ok("stickers: list from the add-on", list.length > 800 && list[0].emoji === "😀" && fetched.length === 1);
  ok("stickers: off by default", !st.googleStickersOn());
  let blocked = false;
  try {
    await st.notoStickerURL("1f600");
  } catch (e) {
    blocked = /off/.test(e.message);
  }
  ok("stickers: no request to Google before consent", blocked && fetched.length === 1, fetched.join());
  globalThis.Services = realServices;
  globalThis.fetch = emojiFetch;
}

// 48. GIF search: server first, then GIPHY (own key); only the server's proxy or GIPHY media hosts
{
  const g = await import("./talkGifs.js");
  ok(
    "GIF source: server, then GIPHY with a key, else none",
    g.pickGifSource(true, "k") === "server" &&
      g.pickGifSource(false, "k") === "giphy" &&
      g.pickGifSource(false, "") === "",
  );
  const proxy = "/index.php/apps/integration_giphy/private/gif/direct/abc123/media1/200w.gif/cid1/rid1/g";
  const server = g.serverGifs(
    {
      isPaginated: true,
      cursor: 24,
      entries: [
        { title: "Cat", thumbnailUrl: `https://cloud.example${proxy}` },
        { title: "Elsewhere", thumbnailUrl: `https://evil.example${proxy}` },
        { title: "Other path", thumbnailUrl: "https://cloud.example/index.php/apps/files/x.gif" },
      ],
    },
    "https://cloud.example",
  );
  ok(
    "server GIFs: only the server's own proxy",
    server.items.length === 1 &&
      server.items[0].id === "abc123" &&
      server.items[0].path === proxy &&
      server.next === 24,
    JSON.stringify(server),
  );
  const publicPath = "/index.php/apps/integration_giphy/gif/direct/tr1/media2/200w.gif/cid1/rid1/g";
  const trending = g.serverGifs(
    { cursor: 10, entries: [{ title: "Popular", thumbnailUrl: `https://cloud.example${publicPath}` }] },
    "https://cloud.example",
    true,
  );
  ok(
    "server trending GIFs: the public proxy link becomes the private one (with the login)",
    trending.items.length === 1 &&
      trending.items[0].path ===
        "/index.php/apps/integration_giphy/private/gif/direct/tr1/media2/200w.gif/cid1/rid1/g" &&
      trending.next === 10,
    JSON.stringify(trending),
  );
  const raw = g.serverTrending(
    [
      {
        id: "abc123",
        title: "Wave",
        images: { fixed_width: { url: "https://media3.giphy.com/media/abc123/200w.gif?cid=c1&rid=200w.gif&ct=g" } },
      },
      { id: "bad", title: "Elsewhere", images: { fixed_width: { url: "https://tracker.example/media/x/200w.gif" } } },
    ],
    "https://cloud.example",
    24,
  );
  ok(
    "server trending GIFs, older answer (GIPHY objects): the server's private proxy only",
    raw.items.length === 1 &&
      raw.items[0].path ===
        "/index.php/apps/integration_giphy/private/gif/direct/abc123/media3/200w.gif/c1/200w.gif/g" &&
      raw.next === 26,
    JSON.stringify(raw),
  );
  const giphy = g.giphyGifs(
    {
      pagination: { total_count: 50 },
      data: [
        { id: "g1", title: "Dog", images: { fixed_width: { url: "https://media2.giphy.com/media/g1/200w.gif" } } },
        { id: "g2", title: "Bad", images: { fixed_width: { url: "https://tracker.example/g2.gif" } } },
      ],
    },
    0,
  );
  ok("GIPHY GIFs: only GIPHY media hosts", giphy.items.length === 1 && giphy.items[0].id === "g1" && giphy.next === 1);

  const realServices = globalThis.Services;
  globalThis.Services = { prefs: { getBoolPref: (k, d) => d, getStringPref: (k, d) => d } };
  const fetched = [];
  globalThis.fetch = async url => {
    fetched.push(String(url));
    throw new Error("network");
  };
  acc._opts.giphyKey = "k";
  let refused = false;
  try {
    await acc.searchGifs("giphy", "cat");
  } catch (e) {
    refused = /not enabled/.test(e.message);
  }
  ok("GIPHY: no request before consent", refused && !fetched.length);
  globalThis.Services = realServices;
  globalThis.fetch = emojiFetch;
}

// 49. stickers and GIFs go out from your private attachment folder (one upload, then a share)
{
  const realApi = acc._api;
  const calls = [];
  acc._api = {
    async dav(method, path) {
      calls.push(`${method} ${path}`);
      if (method === "PROPFIND") {
        return {
          status: 207,
          text: "<d:multistatus><d:response><d:propstat><d:prop><oc:share-types/><oc:permissions>RGDNVCK</oc:permissions><nc:mount-type></nc:mount-type></d:prop></d:propstat></d:response></d:multistatus>",
        };
      }
      return { status: method === "PUT" && path.endsWith("noto-1f600.webp") ? 412 : 201, text: "" };
    },
    async ocs(method, path, opts) {
      calls.push(`${method} ${path} ${opts?.body?.path || ""}`);
      return { status: 200, data: {} };
    },
  };
  acc._opts.sendMode = "all";
  acc._opts.attachmentFolder = "Chat attachments";
  const note = C("Nt8sELf2");
  // In the input card: the upload starts at once (prepare), Send only shares the file.
  const prepared = acc._prepareOwnImage({
    sub: "Stickers",
    name: "noto-1f600.webp",
    load: async () => ({ bytes: new Uint8Array([1]), type: "image/webp" }),
  });
  const ready = await prepared;
  const uploadCalls = calls.length;
  ok(
    "sticker: the folder levels are checked, then one upload (exists: 412 is fine), no share yet",
    ready.path === "/Chat attachments/Stickers/noto-1f600.webp" &&
      calls.filter(c => c.startsWith("PROPFIND")).length === 3 &&
      calls.filter(c => c.startsWith("PUT")).length === 1 &&
      !calls.some(c => c.includes("/shares")),
    calls.join(" | "),
  );
  const sent = await acc._sendFiles(note, [{ name: "noto-1f600.webp", ready: () => prepared }], "hi");
  ok(
    "sticker: Send only shares it from the private folder",
    sent &&
      calls.slice(uploadCalls).join(" | ") ===
        "POST /ocs/v2.php/apps/files_sharing/api/v1/shares /Chat attachments/Stickers/noto-1f600.webp",
    calls.slice(uploadCalls).join(" | "),
  );
  ok(
    "the sent picture is shown from the local copy (same path and size), else downloaded",
    acc._localImage({ path: "Chat attachments/Stickers/noto-1f600.webp", size: 1 })?.type === "image/webp" &&
      acc._localImage({ path: "Chat attachments/Stickers/noto-1f600.webp", size: 2 }) === null,
  );
  let badNames = 0;
  for (const bad of [
    { sub: "../x", name: "a.gif" },
    { sub: "GIFs", name: "../../a.gif" },
  ]) {
    await acc._prepareOwnImage({ ...bad, load: async () => ({}) }).catch(() => badNames++);
  }
  ok("invalid image names refused", badNames === 2);
  acc._opts.sendMode = "note-to-self";
  acc._api = realApi;
}

// 50. mentions: the @word at the cursor, Talk's mention form for the people you picked
{
  ok("mention: @ at the start", JSON.stringify(mentionAt("@al", 3)) === '{"start":0,"query":"al"}');
  ok("mention: @ after a space", mentionAt("hi @Bo", 6)?.query === "Bo" && mentionAt("hi @Bo", 6)?.start === 3);
  ok("mention: no @ inside a word (an e-mail address)", mentionAt("mail me@x", 9) === null);
  ok("mention: a space ends it", mentionAt("@al and", 7) === null);
  ok("mention: only @", mentionAt("hi @", 4)?.query === "");
  const alex = { label: "Alex Example", mentionId: "alex" };
  ok('mention text: @Name -> @"id"', mentionText("Hi @Alex Example, look", [alex]) === 'Hi @"alex", look');
  ok("mention text: at the start and twice", mentionText("@Alex Example @Alex Example", [alex]) === '@"alex" @"alex"');
  ok("mention text: not inside a longer name", mentionText("@Alex Examples", [alex]) === "@Alex Examples");
  ok("mention text: not without a space before", mentionText("x@Alex Example", [alex]) === "x@Alex Example");
  ok(
    "mention text: longer name first",
    mentionText("@Anna Maria and @Anna", [
      { label: "Anna", mentionId: "anna" },
      { label: "Anna Maria", mentionId: "am" },
    ]) === '@"am" and @"anna"',
  );
  ok(
    "mention text: everyone -> @all",
    mentionText("@Project Team hi", [{ label: "Project Team", mentionId: "all" }]) === "@all hi",
  );
  ok("mention text: a quote in the id is refused", mentionText("@X", [{ label: "X", mentionId: 'a"b' }]) === "@X");
  ok(
    "mention text: name with regex signs",
    mentionText("@a.b (c)", [{ label: "a.b (c)", mentionId: "ab" }]) === '@"ab"',
  );
  ok(
    "mention item: mentionId of the server",
    mentionItem({ id: "x", label: "X", source: "users", mentionId: "x" }).mentionId === "x",
  );
  ok(
    "mention item: older server, guest",
    mentionItem({ id: "abc", label: "G", source: "guests" }).mentionId === "guest/abc",
  );
  ok(
    "mention item: older server, guest id with prefix",
    mentionItem({ id: "guest/abc", source: "guests" }).mentionId === "guest/abc",
  );
  ok("mention item: older server, group", mentionItem({ id: "staff", source: "groups" }).mentionId === "group/staff");
  ok(
    "mention item: older server, everyone",
    mentionItem({ id: "tok", label: "Room", source: "calls" }).mentionId === "all",
  );
  ok("mention item: no id", mentionItem({ label: "x" }) === null);
  const everyone = { source: "calls", label: "Project Team", id: "all" };
  const al = { source: "users", label: "Alex", id: "alex" };
  ok("mention order: @al lists Alex before everyone", everyoneLast([everyone, al], "al")[0] === al);
  ok("mention order: @proj keeps everyone first", everyoneLast([everyone, al], "proj")[0] === everyone);
  ok("mention order: only @ keeps everyone first", everyoneLast([everyone, al], "")[0] === everyone);
}

// 51. paste: a name for a pasted picture; an uploaded picture shows without a download
{
  const at = new Date(2026, 11, 16, 9, 5, 7);
  ok("pasted name: png", pastedName("image/png", at) === "Pasted image 2026-12-16 09.05.07.png");
  ok("pasted name: jpeg", pastedName("image/jpeg", at).endsWith(".jpg"));
  const a = Object.create(TalkAccount.prototype);
  let read = 0;
  a._uploadUnique = async (root, file) => {
    await file.read();
    return "Shot.png";
  };
  const bytes = new Uint8Array([1, 2, 3]);
  const r = await a._uploadFile(
    { root: "/r", folder: "Talk" },
    { name: "Shot.png", read: async () => (read++, bytes) },
  );
  ok("upload: path", r.path === "/Talk/Shot.png" && read === 1);
  ok("upload: picture kept for the chat", a._localImage({ path: "Talk/Shot.png", size: 3 })?.type === "image/png");
  a._uploadUnique = async () => "notes.txt";
  await a._uploadFile({ root: "/r", folder: "Talk" }, { name: "notes.txt", read: async () => bytes });
  ok("upload: other files not kept", !a._localImage({ path: "Talk/notes.txt", size: 3 }));
  const fl = [{ name: "notes.txt" }, { name: "my pic.png" }];
  ok("paste: path of a copied file", onlyPathsOf("/home/me/notes.txt", fl));
  ok("paste: URIs of copied files", onlyPathsOf("file:///home/me/notes.txt\r\nfile:///home/me/my%20pic.png\n", fl));
  ok("paste: Windows path", onlyPathsOf("C:\\Users\\me\\notes.txt", fl));
  ok("paste: other text stays text", !onlyPathsOf("Total: 12 notes.txt", fl));
  ok("paste: path of another file stays text", !onlyPathsOf("/home/me/other.txt", fl));
  // A fake clipboard: which paste goes into the card as a picture, and which stays text
  const pasteInto = data => {
    const added = [];
    const view = {
      _conv: { account: { protocol: { id: "prpl-nctalk" } }, target: { _token: "t1" } },
      _nctalkCard: { addFiles: f => (added.push(...f), true) },
    };
    const clipboardData = { files: [{ name: "image.png", type: "image/png" }], getData: t => data[t] || "" };
    const event = {
      clipboardData,
      taken: false,
      preventDefault() {
        this.taken = true;
      },
    };
    pasteFiles(view, event);
    return event.taken && added.length === 1;
  };
  ok("paste: picture alone", pasteInto({}));
  ok("paste: picture from a browser (its address)", pasteInto({ "text/plain": "https://example.org/a/cat.png" }));
  ok("paste: picture from an image viewer (its path)", pasteInto({ "text/plain": "/home/me/Pictures/cat.png\n" }));
  ok(
    "paste: picture with an <img> tag",
    pasteInto({ "text/plain": '<meta charset="utf-8"><img src="https://x.org/c.png">' }),
  );
  ok("paste: picture with a data address", pasteInto({ "text/plain": "data:image/png;base64,AAAA" }));
  ok("paste: text from an office program stays text", !pasteInto({ "text/plain": "Total\t12\nNet\t10" }));
  ok("paste: text with an address stays text", !pasteInto({ "text/plain": "see https://example.org" }));
}

// 52. push (notify_push): only to the account's server; which conversations a push names; a check now
{
  const caps = url => ({ notify_push: { endpoints: { websocket: url } } });
  const srv = "https://cloud.example.org/";
  ok(
    "push: wss on the server's host",
    pushEndpoint(caps("wss://cloud.example.org/push/ws"), srv) === "wss://cloud.example.org/push/ws",
  );
  ok("push: no plain ws (the app password)", pushEndpoint(caps("ws://cloud.example.org/push/ws"), srv) === null);
  ok("push: no other host", pushEndpoint(caps("wss://evil.example.net/push/ws"), srv) === null);
  ok("push: no user in the URL", pushEndpoint(caps("wss://x@cloud.example.org/push/ws"), srv) === null);
  ok("push: none on the server", pushEndpoint({}, srv) === null && pushEndpoint(null, srv) === null);
  const list = [
    { notification_id: 7, app: "spreed", object_type: "chat", object_id: "abcd1234" },
    { notification_id: 8, app: "spreed", object_type: "chat", object_id: "efgh5678/91" },
    { notification_id: 9, app: "files", object_type: "file", object_id: "123456" },
    { notification_id: 5, app: "spreed", object_type: "chat", object_id: "oldroom1" },
    { notification_id: 10, app: "spreed", object_type: "room", object_id: "bad token!" },
  ];
  ok("push: Talk conversations of new notifications", [...newTalkTokens(list, 6)].join() === "abcd1234,efgh5678");
  ok("push: nothing new", newTalkTokens(list, 10).size === 0 && newTalkTokens(null, 0).size === 0);

  const a = Object.create(TalkAccount.prototype);
  let ticks = 0;
  let release;
  a._api = {};
  a._tick = function () {
    ticks++;
    this._ticking = true;
    return new Promise(r => (release = r)).then(() => (this._ticking = false));
  };
  a._tickNow(["abcd1234"]);
  a._tickNow(["efgh5678"], { all: true });
  ok("tick now: one at a time, the second waits", ticks === 1 && a._tickAgain === true);
  ok("tick now: tokens kept for the check", [...a._pushTokens].join() === "abcd1234,efgh5678" && a._pushAll);
  release();
  a._stopped = true;
  a._tickNow(["x1234567"]);
  ok("tick now: not after the account stopped", ticks === 1);
}

// 53. hostile chat content (tests/hostile.json): only the renderer's own markup, no script, no hidden direction
{
  const file = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]),
    "hostile.json",
  ]);
  const hostile = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(file)[1]));
  const TAGS = new Set(["b", "i", "a", "del", "code", "pre", "br", "span"]);
  // Every tag: an allowed name; attributes only href="http(s)://..." (a) or class="q" (span).
  const problems = html => {
    const out = [];
    for (const [, close, name, attrs] of html.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*)>/g)) {
      if (!TAGS.has(name.toLowerCase())) {
        out.push(`tag <${name}>`);
      }
      const rest = close
        ? attrs.trim()
        : attrs.replace(/^\s*href="https?:\/\/[^"<>\s]*"/, "").replace(/^\s*class="q"/, "");
      if (rest.trim()) {
        out.push(`attributes ${rest.trim().slice(0, 40)}`);
      }
    }
    if (/[‪-‮⁦-⁩]/.test(html)) {
      out.push("direction control");
    }
    return out;
  };
  for (const m of hostile.messages) {
    const text = m.repeat ? m.repeat.repeat(m.times) : m.text;
    const html = renderText(text, m.params || [], true);
    const bad = problems(html);
    ok(`hostile message: ${m.name}`, !bad.length, bad.join(", "));
    const tags = tagsOf(parseMarkdown(text)).filter(t => !/^(div|br|b|i|s|code|pre|blockquote|ul|ol|li)$/.test(t));
    ok(
      `hostile input box: ${m.name}`,
      tags.every(t => /^a:https?:\/\//.test(t)),
      tags.join(", "),
    );
  }
  const line = reactionsLine(Object.fromEntries(hostile.reactions.map(e => [e, 2])), [hostile.reactions[0]]);
  ok("hostile reactions line", !problems(line).length, problems(line).join(", "));
  ok(
    "hostile reaction pills: data only (drawn as text)",
    pillParts({ [hostile.reactions[0]]: 1 }, [])[0].emoji === hostile.reactions[0],
  );
}

// 54. network errors in a tick: the account stays connected and tries again; it disconnects only after 3 minutes
{
  const a = Object.create(TalkAccount.prototype);
  let error = null;
  const scheduled = [];
  const failed = [];
  Object.assign(a, {
    _api: {},
    _stopped: false,
    _failingSince: 0,
    _failures: 0,
    _lastSweep: Date.now(),
    _maybeFetchOwnStatus() {},
    async _refreshRooms() {
      if (error) {
        throw error;
      }
    },
    async _catchUpAll() {
      return 0;
    },
    _scheduleTick(startedAt, ms) {
      scheduled.push(ms);
    },
    _fail(e) {
      failed.push(e);
    },
    _opts: {},
    WARN() {},
  });
  error = new TalkError("network", 502, "Server busy or unavailable (HTTP 502)");
  for (let i = 0; i < 4; i++) {
    await a._tick();
  }
  ok("tick network error: no disconnect", failed.length === 0);
  ok(
    "tick network error: tries again after 10, 30, 60, 60 s",
    scheduled.join() === "10000,30000,60000,60000",
    scheduled.join(),
  );
  ok("tick network error: next tick checks every open conversation", a._lastSweep === 0);
  error = null;
  scheduled.length = 0;
  await a._tick();
  ok(
    "tick after network errors: normal interval again",
    scheduled.length === 1 && scheduled[0] === undefined && a._failures === 0 && a._failingSince === 0,
  );
  error = new TalkError("network", 0, "Network error: timeout");
  scheduled.length = 0;
  await a._tick();
  ok("tick network error after a recovery: first wait again", scheduled.join() === "10000", scheduled.join());
  a._failingSince = Date.now() - 3 * 60 * 1000;
  await a._tick();
  ok("tick network errors for 3 minutes: disconnect", failed.length === 1 && failed[0] === error);

  failed.length = 0;
  a._failingSince = 0;
  a._failures = 0;
  error = new TalkError("auth", 401, "Login failed.");
  await a._tick();
  ok("tick login error: disconnect at once", failed.length === 1);
  failed.length = 0;
  error = new Error("bug");
  await a._tick();
  ok("tick other error: disconnect at once", failed.length === 1 && a._failures === 0);
  failed.length = 0;
  scheduled.length = 0;
  error = new TalkError("client", 404, "HTTP 404");
  await a._tick();
  ok("tick client error: no disconnect, normal interval", failed.length === 0 && scheduled.join() === "");
}

// 55. edit your own message: when "Edit message" shows, the text in the input box, the save, Talk's refusal
{
  const now = Math.floor(Date.now() / 1000);
  const own = (id, text, extra = {}) =>
    msg(id, text, { actorId: "me", actorDisplayName: "Me", timestamp: now - 120, ...extra });
  const mention = { "mention-user1": { type: "user", id: "bob", name: "Bob" } };
  const dm = C("DmCa7r0L");
  const note = C("Nt8sELf2");
  const features = acc._features;
  acc._features = new Set(["edit-messages"]);
  dm._handleMessage(own(1001, "plain, 2 minutes old"));
  dm._handleMessage(own(1002, "hi {mention-user1}", { messageParameters: mention }));
  dm._handleMessage(own(1003, "line one\nline two"));
  dm._handleMessage(own(1004, "25 hours old", { timestamp: now - 25 * 3600 }));
  dm._handleMessage(own(1005, "{file}", { messageParameters: { file: { type: "file", id: "9", name: "a.pdf" } } }));
  dm._handleMessage(own(1009, "see this", { messageParameters: { file: { type: "file", id: "9", name: "a.pdf" } } }));
  dm._handleMessage(msg(1006, "from Bob", { timestamp: now - 60 }));
  note._handleMessage(own(1007, "an old note", { timestamp: now - 30 * 24 * 3600 }));
  const canEdit = (c, id) => c._actionsFor({ _talkId: id }).some(a => a.kind === "edit");
  ok("edit: own message, 2 minutes old", canEdit(dm, 1001));
  ok("edit: own message with a mention", canEdit(dm, 1002));
  ok("edit: own message with a line break", canEdit(dm, 1003));
  ok("edit: not after 24 hours", !canEdit(dm, 1004));
  ok("edit: not a file without text", !canEdit(dm, 1005));
  ok("edit: the caption of a file", canEdit(dm, 1009));
  ok("edit: not a message of another person", !canEdit(dm, 1006));
  ok("edit: old note to self only with Talk's feature", !canEdit(note, 1007));
  acc._features.add("edit-messages-note-to-self");
  ok("edit: note to self, any age", canEdit(note, 1007));
  acc._features = new Set();
  ok("edit: not without Talk's feature", !canEdit(dm, 1001));
  acc._features = new Set(["edit-messages"]);

  ok(
    "edit draft: a mention is @Name in the box",
    JSON.stringify(editDraft("hi {mention-user1}", mention)) ===
      JSON.stringify({ text: "hi @Bob", mentions: [{ label: "Bob", mentionId: "bob" }] }),
  );
  const others = editDraft("{mention-call1} {mention-group1} {mention-guest1} {mention-team1}", {
    "mention-call1": { type: "call", id: "tok", name: "Team" },
    "mention-group1": { type: "user-group", id: "devs", name: "Developers" },
    "mention-guest1": { type: "guest", id: "guest/abc", name: "Visitor" },
    "mention-team1": { type: "circle", id: "c1", name: "Circle" },
  });
  ok(
    "edit draft: everyone, a group, a guest, a team",
    others?.mentions.map(m => m.mentionId).join() === "all,group/devs,guest/abc,team/c1",
    JSON.stringify(others),
  );
  const twoBobs = { ...mention, "mention-user2": { type: "user", id: "bob2", name: "Bob" } };
  ok("edit draft: two people with one name: no edit", editDraft("{mention-user1} {mention-user2}", twoBobs) === null);
  ok("edit draft: braces of the text stay", editDraft("a {b} c", {})?.text === "a {b} c");
  ok(
    "edit draft: a poll: no edit",
    editDraft("{object}", { object: { type: "talk-poll", id: "1", name: "Q" } }) === null,
  );
  const fed = { "mention-federated-user1": { type: "user", id: "ann", name: "Ann", server: "other.example" } };
  ok(
    "edit draft: a federated user",
    editDraft("{mention-federated-user1}", fed)?.mentions[0].mentionId === "federated_user/ann@other.example",
  );

  acc._opts.sendMode = "note-to-self";
  note._handleMessage(own(1008, "hi {mention-user1}", { messageParameters: mention }));
  ok("edit start: the text with @Name", note._startEdit(1008) && note._editing.text === "hi @Bob");
  posts.length = 0;
  const saved = await acc._editMessage(note, 1008, "hi @Bob, see you\ntomorrow", note._editing.mentions);
  ok(
    "edit save: Talk's mention form and the line break",
    saved && posts[0]?.method === "PUT" && posts[0].body.message === 'hi @"bob", see you\ntomorrow',
    JSON.stringify(posts[0]),
  );
  posts.length = 0;
  ok(
    "edit save: no change, no request",
    (await acc._editMessage(note, 1008, "hi @Bob", note._editing.mentions)) && !posts.length,
  );
  postReply = () => {
    const e = new TalkError("client", 400, "HTTP 400");
    e.data = { error: "age" };
    throw e;
  };
  ok("edit refused: kept open", (await acc._editMessage(note, 1008, "new text")) === false);
  ok("edit refused: Talk's reason", /24 hours/.test(note.log.at(-1)?.text || ""), note.log.at(-1)?.text);
  postReply = null;
  note._endEdit();
  ok("edit end", note._editing === null);
  ok("edit refusal: not your message", /only your own/.test(editRefusal({ status: 403 })));
  ok("edit refusal: other reasons", editRefusal({ status: 400, message: "HTTP 400 x" }) === "HTTP 400 x");
  acc._features = features;
}

// 30. hover bar aim, who reacted, the chat card (talkUiMessages, talkFormat, talkUiTooltip)
{
  const { headsFor } = await import("./talkUiMessages.js");
  const bar = { left: 100, right: 200, top: 0, bottom: 30 };
  ok("aim: up and right, toward the bar", headsFor({ x: 60, y: 90 }, { x: 70, y: 80 }, bar));
  ok("aim: straight down, away from the bar", !headsFor({ x: 150, y: 60 }, { x: 150, y: 70 }, bar));
  ok("aim: to the left, past the bar", !headsFor({ x: 90, y: 60 }, { x: 80, y: 60 }, bar));
  ok("aim: no movement", !headsFor({ x: 150, y: 60 }, { x: 150, y: 60 }, bar));
  ok("aim: on the bar", headsFor({ x: 140, y: 20 }, { x: 150, y: 20 }, bar));

  const actors = [
    { actorType: "users", actorId: "alex", actorDisplayName: "Alex Example" },
    { actorType: "users", actorId: "Me", actorDisplayName: "Test User" },
    { actorType: "guests", actorId: "g1", actorDisplayName: "" },
    { actorType: "users", actorId: "bo", actorDisplayName: "Bo\u202eSample" },
  ];
  const r = reactorNames(actors, "me");
  ok(
    "reactors: you first, then the others",
    r.people.map(p => p.name).join("|") === "You|Alex Example|g1|BoSample" && r.more === 0,
    JSON.stringify(r),
  );
  const many = Array.from({ length: 15 }, (_, i) => ({
    actorType: "users",
    actorId: `u${i}`,
    actorDisplayName: `P${i}`,
  }));
  const m = reactorNames(many, "me", 12);
  ok("reactors: at most 12 and the rest as a number", m.people.length === 12 && m.more === 3);
  ok("reactors: no list", reactorNames(null, "me").people.length === 0);

  const now = new Date(2026, 11, 18, 13, 35).getTime();
  const at = (d, h, mi) => new Date(2026, 11, d, h, mi).getTime() / 1000;
  ok("when: today is the time only", !/[A-Za-z]{3}/.test(whenLabel(at(18, 9, 5), now).replace(/AM|PM/i, "")));
  ok("when: yesterday", whenLabel(at(17, 9, 5), now).startsWith("Yesterday "));
  const direct = cardFor(
    {
      type: 1,
      status: "away",
      statusIcon: "🌴",
      statusMessage: "On vacation",
      statusClearAt: at(20, 0, 0),
      lastMessage: {
        actorType: "users",
        actorId: "me",
        message: "see you {mention-user1}",
        messageParameters: { "mention-user1": { name: "Bo" } },
        timestamp: at(18, 13, 2),
      },
      unreadMessages: 2,
      unreadMention: true,
    },
    { myId: "me", now },
  );
  ok(
    "card: direct chat status with its end",
    direct.status === "away" && direct.message.startsWith("Away · 🌴 On vacation · until "),
    direct.message,
  );
  const rows = Object.fromEntries(direct.rows);
  ok("card: your last message", /^You: see you Bo · /.test(rows["Last message"] || ""), rows["Last message"]);
  ok("card: unread with a mention", rows.Unread === "2 · mentioned", rows.Unread);
  ok("card: no account row with one account", !("Account" in rows));
  ok("card: offline without status", cardFor({ type: 1 }, { now }).status === "offline");
  const group = cardFor(
    { type: 2, description: "", hasCall: true, displayName: "Team" },
    {
      myId: "me",
      now,
      account: "work",
      event: { start: at(18, 14, 0), summary: "Weekly" },
      partList: [
        { actorType: "users", actorId: "me", displayName: "Test User", status: "online", inCall: 7 },
        { actorType: "users", actorId: "alex", displayName: "Alex", status: "online", inCall: 3 },
        { actorType: "users", actorId: "bo", displayName: "Bo", status: "away", inCall: 1 },
        { actorType: "users", actorId: "chris", displayName: "Chris", status: "offline", inCall: 0 },
      ],
    },
  );
  const g = Object.fromEntries(group.rows);
  ok("card: group without a description", group.status === "chat" && group.message === "Group chat", group.message);
  ok("card: members and online", g.Members === "4 · 2 online", g.Members);
  ok("card: running call with names", g.Call === "Running · You, Alex and 1 more", g.Call);
  ok("card: next meeting", /^Weekly · Today · .* in 25 min$/.test(g["Next meeting"] || ""), g["Next meeting"]);
  ok("card: account row with two accounts", g.Account === "work");
  const thread = cardFor({ type: 2, displayName: "Team", unreadMessages: 4 }, { thread: "Topic", now });
  ok("card: thread", thread.message === "Thread in Team" && thread.rows.length === 0, JSON.stringify(thread));
}

print(fails ? `${fails} FAILED` : "all passed");
