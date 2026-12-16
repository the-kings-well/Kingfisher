import "./stubs.js";
import { TalkAccount } from "./talkAccount.js";
let fails = 0;
const ok = (name, cond, extra = "") => {
  if (!cond) {
    fails++;
  }
  print((cond ? "ok   " : "FAIL ") + name + (extra ? "  " + extra : ""));
};

// --- fake server: room "r1" with 450 messages; thread 300 with replies; hidden signals
const msgs = [];
for (let id = 1; id <= 450; id++) {
  const m = {
    id,
    actorType: "users",
    actorId: id % 2 ? "me" : "bob",
    actorDisplayName: "X",
    timestamp: 1000 + id,
    message: "m" + id,
    messageParameters: [],
    systemMessage: "",
    messageType: "comment",
    reactions: {},
    threadId: id,
  };
  if (id === 400) {
    Object.assign(m, { isThread: true, threadId: 400, threadTitle: "Plan", threadReplies: 3 });
  }
  if ([410, 420, 430].includes(id)) {
    Object.assign(m, { isThread: true, threadId: 400, threadTitle: "Plan" });
  }
  if (id % 50 === 0 && id !== 400) {
    Object.assign(m, {
      systemMessage: "reaction",
      messageType: "system",
      parent: {
        id: id - 1,
        actorType: "users",
        actorId: "bob",
        message: "m" + (id - 1),
        messageParameters: [],
        reactions: { "👍": 1 },
        messageType: "comment",
        timestamp: 1,
      },
    });
  }
  msgs.push(m);
}
let calls = 0;
const PEOPLE = [
  { actorType: "users", actorId: "me", displayName: "Me", participantType: 1 },
  { actorType: "users", actorId: "bob", displayName: "Bob", participantType: 3 },
  { actorType: "guests", actorId: "abc", displayName: "Visitor", participantType: 4 },
  { actorType: "groups", actorId: "staff", displayName: "Staff", participantType: 3 },
];
const api = {
  async ocs(method, path, { query = {} } = {}) {
    calls++;
    if (path.endsWith("/participants")) {
      return { status: 200, data: PEOPLE, headers: new Map() };
    }
    let list = msgs.slice();
    if (query.threadId) {
      list = list.filter(m => m.isThread && m.threadId === query.threadId);
    }
    if (query.lookIntoFuture === 1) {
      list = list.filter(m => m.id > query.lastKnownMessageId).slice(0, query.limit);
    } else {
      if (query.lastKnownMessageId) {
        list = list.filter(m => m.id < query.lastKnownMessageId);
      }
      list = list.slice(-query.limit).reverse();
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
  _features: new Set(["edit-messages"]),
  _opts: { historyCount: 100, activeDays: 30, showChangelog: false },
  _state: { lastSeen: {} },
});
acc._saveState = () => {};
acc.prefs = { setStringPref() {} };
const room = {
  token: "Rm7kQ2xZ",
  type: 2,
  displayName: "Team",
  lastMessage: { id: 450 },
  lastActivity: Date.now() / 1000,
  unreadMessages: 0,
};

// 1. first connect: 100 visible main messages, thread replies excluded, logged
await acc._processRoom(room, true);
const main = acc._convs.get("Rm7kQ2xZ");
const shown = main.log.filter(e => e.op === "new");
ok("first load shows 100 visible", shown.length === 100, `got ${shown.length}`);
ok(
  "first load logged (noLog false)",
  shown.every(e => !e.props.noLog),
);
ok("no thread reply in main", !shown.some(e => [410, 420, 430].includes(e.props._talkId)));
ok("no hidden signal shown", !shown.some(e => e.props._talkId % 50 === 0 && e.props._talkId !== 400));
ok("thread root label", (shown.find(e => e.props._talkId === 400)?.text || "").includes("🧵 <b>Plan</b> · 3 replies"));
ok("lastSeen = 450", acc._state.lastSeen["Rm7kQ2xZ"] === 450);
ok("no thread conv opened by history", !acc._convs.has("Rm7kQ2xZ/400"));

// 2. live: new thread reply 451 and main message 452, hidden reaction 453 on 449
msgs.push({
  id: 451,
  actorType: "users",
  actorId: "bob",
  actorDisplayName: "B",
  timestamp: 2000,
  message: "reply",
  messageParameters: [],
  systemMessage: "",
  messageType: "comment",
  reactions: {},
  isThread: true,
  threadId: 400,
  threadTitle: "Plan",
});
msgs.push({
  id: 452,
  actorType: "users",
  actorId: "bob",
  actorDisplayName: "B",
  timestamp: 2001,
  message: "hello",
  messageParameters: [],
  systemMessage: "",
  messageType: "comment",
  reactions: {},
  threadId: 452,
});
msgs.push({
  id: 453,
  actorType: "users",
  actorId: "bob",
  systemMessage: "reaction",
  messageType: "system",
  message: "{reaction}",
  messageParameters: [],
  timestamp: 2002,
  parent: {
    id: 449,
    actorType: "users",
    actorId: "me",
    message: "m449",
    messageParameters: [],
    reactions: { "🎉": 2 },
    reactionsSelf: ["🎉"],
    messageType: "comment",
    timestamp: 1449,
  },
});
main.log = [];
await acc._fetchNew(room);
const tc = acc._convs.get("Rm7kQ2xZ/400");
ok("thread conv opened on live reply", !!tc);
ok("thread title shows audience", tc?.title === "Team › 🧵 Plan · 3 people · guests", tc?.title);
const tShown = (tc?.log || []).filter(e => e.op === "new").map(e => e.props._talkId);
ok("thread conv has root + 4 replies", JSON.stringify(tShown) === "[400,410,420,430,451]", JSON.stringify(tShown));
ok(
  "main got 452",
  main.log.some(e => e.op === "new" && e.props._talkId === 452),
);
ok("main did not get 451", !main.log.some(e => e.op === "new" && e.props._talkId === 451));
ok(
  "reply count bumped to 4",
  main.log.some(e => e.op === "upd" && e.props._talkId === 400 && e.text.includes("4 replies")),
);
ok(
  "reaction updated 449 in main",
  main.log.some(e => e.op === "upd" && e.props._talkId === 449 && e.text.includes("<b>🎉 2</b>")),
);
ok("lastSeen = 453", acc._state.lastSeen["Rm7kQ2xZ"] === 453);

// 3. duplicate delivery (long poll + catch-up overlap) changes nothing
const before = main.log.length + tc.log.length;
acc._state.lastSeen["Rm7kQ2xZ"] = 450;
await acc._fetchNew(room);
ok("re-delivery is a no-op", main.log.length + tc.log.length === before);

// 4. load more: rewrite with 200 visible, no logging
main.log = [];
await acc._loadMore(main);
const rm = main.log.filter(e => e.op === "rm").length;
const re = main.log.filter(e => e.op === "new");
ok("load more removed old lines", rm >= 100, `removed ${rm}`);
ok("load more shows 200", re.length === 200, `got ${re.length}`);
ok(
  "load more not logged",
  re.every(e => e.props.noLog),
);
ok(
  "load more in order",
  re.every((e, i) => i === 0 || e.props._talkId > re[i - 1].props._talkId),
);
// load until start
for (let i = 0; i < 5; i++) {
  await acc._loadMore(main);
}
const last = main.log.slice(main.log.findLastIndex(e => e.op === "rm") + 1).filter(e => e.op === "new");
ok(
  "start of conversation reached",
  last.some(e => e.text.includes("Start of the conversation")),
);
ok("no more 'load older' after start", main._historyShown === 1000);

// 5. thread conv: sending adds threadId
let posted;
acc._api = {
  ocs: async (m, p, o) => {
    if (m === "POST") {
      posted = o.body;
      return {
        status: 201,
        data: {
          id: 460,
          actorType: "users",
          actorId: "me",
          actorDisplayName: "Me",
          timestamp: 3000,
          message: "t",
          messageParameters: [],
          systemMessage: "",
          messageType: "comment",
          reactions: {},
          isThread: true,
          threadId: 400,
          threadTitle: "Plan",
        },
        headers: new Map(),
      };
    }
    return api.ocs(m, p, o);
  },
};
acc._rooms.set("Rm7kQ2xZ", room);
acc._opts.sendMode = "all";
await acc._post(tc, "t", "ref");
ok("thread send carries threadId", posted?.threadId === 400);
ok(
  "own thread reply shown in thread conv",
  tc.log.some(e => e.op === "new" && e.props._talkId === 460 && e.props.outgoing),
);

print(fails ? `${fails} FAILED` : "all passed", `(api calls: ${calls})`);
