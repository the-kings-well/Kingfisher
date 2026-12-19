// The conversation list: sections, the sort modes, the custom order by drag, favourites, and the unread bubble.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FAKE_NOTE, FIN, NOTE, TEAM, office } from "./lib/office.mjs";
import { conversation, newAccount, written } from "./lib/account.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";
import { dialogs, focused } from "./lib/globals.mjs";
import {
  SECTIONS,
  compareKeys,
  groupUnread,
  moveConversation,
  roomKey,
  setSortMode,
  sortKey,
  sortModeOf,
} from "../modules/talkUiList.sys.mjs";
import { pillParts } from "../modules/talkUi.sys.mjs";
import { dropBefore, dropKind } from "../modules/talkUiDrag.sys.mjs";

const ordered = convs => convs.slice().sort((a, b) => compareKeys(sortKey(null, a), sortKey(null, b)));

test("sections: favourites, direct messages with the note first, groups with a thread under its room", async () => {
  const { acc, conv } = await office({
    feed: { [FIN]: [message(10, "start", { isThread: true, threadId: 10, threadTitle: "Old thread" })] },
  });
  await acc.openThread(conv(FIN), 10, "Old thread");
  const thread = conv(`${FIN}/10`);
  const names = ordered([conv(NOTE), conv(FIN), thread, conv(FAKE_NOTE), conv(CAROL)]).map(
    c => SECTIONS[sortKey(null, c).rank] + ":" + (c.threadId ? "thread" : c.title.split(" · ")[0]),
  );
  assert.deepEqual(names, [
    "★ Favourites:Notiz an mich",
    "Direct messages:Notiz an mich",
    "Direct messages:Carol",
    "Groups:Finance",
    "Groups:thread",
  ]);
  assert.equal(sortKey({ account: { protocol: { id: "prpl-irc" } }, title: "x" }).rank, 3, "other accounts last");
});

test("custom order by drag: a new room at the top, a thread under its room, Favourites keep their own", () => {
  const times = { GrpAaaa1: 300, GrpBbbb2: 200, GrpCccc3: 100, GrpNew04: 400 };
  const account = { imAccount: { id: "account9" }, activityOf: t => times[t] || 0 };
  const fake = (token, name, extra = {}) => ({
    talkAccount: account,
    token,
    room: { type: 2, displayName: name, ...extra },
    threadId: 0,
  });
  const [alpha, beta, gamma] = [fake("GrpAaaa1", "Alpha"), fake("GrpBbbb2", "Beta"), fake("GrpCccc3", "Gamma")];
  const names = list => ordered(list).map(c => c.room.displayName + (c.threadId ? "/thread" : ""));
  const groups = [beta, gamma, alpha];
  assert.deepEqual(names(groups), ["Alpha", "Beta", "Gamma"], "by name before a drag");
  assert.equal(roomKey(alpha), "account9/GrpAaaa1", "the key has the account");
  moveConversation(roomKey(gamma), 2, roomKey(alpha), [alpha, beta, gamma].map(roomKey));
  assert.equal(sortModeOf(2), "custom", "a drag sets the section to custom");
  assert.deepEqual(names(groups), ["Gamma", "Alpha", "Beta"], "the dragged room in its new place");
  const delta = fake("GrpNew04", "Delta");
  const thread = { ...fake("GrpAaaa1", "Alpha"), threadId: 7, threadTitle: "Topic" };
  assert.deepEqual(names([alpha, beta, gamma, delta, thread]), ["Delta", "Gamma", "Alpha", "Alpha/thread", "Beta"]);
  setSortMode(2, "recent");
  assert.deepEqual(names(groups), ["Alpha", "Beta", "Gamma"], "recent ignores the custom order");
  setSortMode(2, "custom");
  assert.deepEqual(names(groups), ["Gamma", "Alpha", "Beta"], "and it comes back unchanged");
  moveConversation(roomKey(beta), 0, null, []);
  assert.equal(sortKey(null, beta).custom, 0, "a room moved to Favourites leaves its old place");
  beta.room.isFavorite = true;
  assert.equal(sortModeOf(0), "custom");
  assert.equal(sortKey(null, beta).custom, 1, "and has its place in Favourites");
  setSortMode(0, "name");
  setSortMode(2, "name");
});

test("drop rules: move in a section, add to and remove from Favourites, never across direct and groups", () => {
  assert.equal(dropKind(2, 2, { type: 2 }, false), "move");
  assert.equal(dropKind(2, 0, { type: 2 }, true), "add");
  assert.equal(dropKind(0, 2, { type: 2 }, true), "remove");
  assert.equal(dropKind(0, 1, { type: 2 }, true), "", "a group into Direct messages");
  assert.equal(dropKind(1, 2, { type: 1 }, true), "", "a direct chat into Groups");
  assert.equal(dropKind(2, 0, { type: 2 }, false), "", "no favourites on the server");
  const o = ["a", "b", "c"];
  assert.equal(dropBefore(o, "b", false, "a"), "b", "upper half: before the item");
  assert.equal(dropBefore(o, "b", true, "a"), "c", "lower half: before the next item");
  assert.equal(dropBefore(o, "c", true, "a"), null, "lower half of the last item: at the end");
  assert.equal(dropBefore(o, "b", false, "b"), "c", "just before itself: no move");
});

test("favourites on the server: the list moves at once; a refusal moves it back and tells why", async () => {
  const { acc, talk, conv } = await office();
  const fin = conv(FIN);
  assert.equal(await acc.setFavorite(FIN, true), true);
  assert.equal(talk.sent(`/room/${FIN}/favorite`)[0]?.method, "POST");
  assert.equal(sortKey(null, fin).rank, 0, "in Favourites");
  const count = talk.sent("/favorite").length;
  assert.equal(await acc.setFavorite(FIN, true), false, "no change");
  assert.equal(talk.sent("/favorite").length, count, "no change: no request");
  talk.route("DELETE", `/ocs/v2.php/apps/spreed/api/v4/room/${FIN}/favorite`, () => ocs(404));
  assert.equal(await acc.setFavorite(FIN, false), false, "refused by the server");
  assert.equal(sortKey(null, fin).rank, 0, "refused: still a favourite");
  assert.match(fin.log.at(-1).text, /Not removed from favourites/);
  const other = await office({ features: [] });
  assert.equal(await other.acc.setFavorite(FIN, true), false, "not without the server feature");
  assert.equal(other.talk.sent("/favorite").length, 0);
});

test("a person without a chat as a favourite: the chat is made and listed; never in test mode", async () => {
  const safe = await office({ options: { sendMode: "note-to-self" } });
  assert.equal(await safe.acc.favoritePerson("dave", "Dave Doe", true), false);
  assert.ok(dialogs.list.some(d => d.kind === "alert" && d.body.startsWith("Not added")));
  assert.equal(safe.talk.sent().length, 0, "no room made");
  const { acc, talk, conv } = await office();
  assert.equal(await acc.favoritePerson("dave", "Dave Doe", false), false, "remove: no room made");
  assert.equal(await acc.favoritePerson("dave", "Dave Doe", true), true);
  assert.deepEqual(
    talk.sent().map(r => `${r.method} ${r.path.replace(/.*\/api\/v4/, "")}`),
    ["POST /room", "POST /room/Dmdave00/favorite"],
  );
  assert.equal(sortKey(null, conv("Dmdave00")).rank, 0, "in Favourites");
  assert.deepEqual(focused, [], "listed, not opened");
});

test("Direct messages: the newest message first; a late older message does not move a chat down", async () => {
  const now = Math.floor(Date.now() / 1000);
  const dm = (token, name, t) =>
    room(token, 1, name, { name: name.toLowerCase(), lastActivity: t, lastMessage: message(1, "x", { timestamp: t }) });
  const { talk, conv } = await office({
    rooms: [dm("DmAnna001", "Anna", now - 100), dm("DmZoe0001", "Zoe", now - 10)],
    feed: {},
  });
  const names = () => ordered([conv("DmAnna001"), conv("DmZoe0001")]).map(c => c.title);
  assert.deepEqual(names(), ["Zoe", "Anna"]);
  talk.say("DmAnna001", "new", { timestamp: now });
  await clock.advance(10100); // the tick, then the list update 50 ms later
  assert.deepEqual(names(), ["Anna", "Zoe"], "a new message moves the chat up");
  assert.ok(
    conv("DmAnna001").notes.some(n => n.topic === "update-conv-title"),
    "the list is told",
  );
  // The catch-up brings an older message (the room list keeps the newest one).
  talk.feed.DmAnna001.push(message(talk.nextId++, "late", { timestamp: now - 20 }));
  await clock.advance(70000);
  assert.ok(written(conv("DmAnna001")).some(e => e.text === "late"));
  assert.deepEqual(names(), ["Anna", "Zoe"], "an older message does not move it");
});

test("recent sort: the time of the last real message; a call does not move a room", async () => {
  clock.reset();
  setSortMode(2, "recent");
  const base = Math.floor(Date.now() / 1000) - 5000;
  const call = message(5, "call", { timestamp: base + 1000 });
  const talk = fakeTalk({
    rooms: [
      room("GrpCall01", 2, "Call after the message", { lastActivity: base + 2000, lastMessage: call }),
      room("DmNone001", 1, "No message", { name: "nobody", lastActivity: base + 700 }),
      room("GrpEnd001", 2, "Ended call", {
        lastActivity: base + 3000,
        lastMessage: message(12, "", { systemMessage: "call_ended", messageType: "system", timestamp: base + 3000 }),
      }),
    ],
    feed: {
      GrpCall01: [call],
      GrpEnd001: [
        message(11, "real", { timestamp: base + 1200 }),
        message(12, "", { systemMessage: "call_ended", messageType: "system", timestamp: base + 3000 }),
      ],
    },
  });
  let seenAtStart = 0;
  const acc = newAccount();
  acc.connect();
  await settle(100);
  const recent = token => sortKey(null, conversation(acc, token)).recent;
  assert.equal(recent("GrpCall01"), base + 1000, "the last message, not lastActivity");
  assert.equal(recent("DmNone001"), base + 700, "no last message: lastActivity");
  assert.equal(recent("GrpEnd001"), base + 1200, "a call: the last real message of the history");
  talk.say("GrpCall01", "newer", { timestamp: base + 1800 });
  await clock.advance(10000);
  assert.equal(recent("GrpCall01"), base + 1800, "a newer message counts");
  talk.say("GrpEnd001", "older", { timestamp: base + 1100 });
  await clock.advance(10000);
  assert.equal(recent("GrpEnd001"), base + 1200, "an older message does not move it");
  const saved = JSON.parse(acc.prefs.getStringPref("nctalkState")).msgTime;
  assert.equal(saved.GrpEnd001, base + 1200, "the time is saved for the next start");
  acc.disconnect();
  clock.reset();
  talk.route("GET", /\/chat\/GrpEnd001$/, () => {
    seenAtStart ||= sortKey(null, conversation(next, "GrpEnd001")).recent;
  });
  const next = newAccount({ state: { lastSeen: {}, msgTime: saved } });
  next.connect();
  await settle(100);
  assert.equal(seenAtStart, base + 1200, "the next start: the saved time before any history");
  setSortMode(2, "name");
});

test("a group shows one unread bubble with all unread messages", async () => {
  const { conv } = await office();
  const attrs = new Map();
  const item = {
    conv: { isChat: true, account: { protocol: { id: "prpl-nctalk" } }, target: conv(TEAM) },
    getAttribute: k => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
  };
  attrs.set("unreadCount", "(5)");
  attrs.set("unreadTargetedCount", "1");
  groupUnread(item);
  assert.equal(attrs.get("unreadTargetedCount"), "6", "the bubble shows all 6");
  assert.equal(attrs.get("unreadCount"), "0", "no (n)");
  attrs.set("unreadCount", "0");
  attrs.set("unreadTargetedCount", "0");
  groupUnread(item);
  assert.equal(attrs.get("unreadTargetedCount"), "0", "read: no bubble");
  attrs.set("unreadCount", "(3)");
  groupUnread({ ...item, conv: { ...item.conv, account: { protocol: { id: "prpl-irc" } } } });
  assert.equal(attrs.get("unreadCount"), "(3)", "other protocols unchanged");
});

test("reaction pills: no count for 1, your own marked, no zero counts", () => {
  const parts = pillParts({ "👍": 1, "🎉": 3, x: 0 }, ["🎉"]);
  assert.equal(parts.find(p => p.emoji === "👍").count, "");
  assert.equal(parts.find(p => p.emoji === "🎉").count, "3");
  assert.ok(parts.find(p => p.emoji === "🎉").mine);
  assert.equal(parts.length, 2);
});

test("a broken sort setting gives the default sort", async () => {
  for (const bad of ["null", "[1, 2]", "not json"]) {
    Services.prefs.setStringPref("extensions.nctalk.sectionSort", bad);
    const fresh = await import(`../modules/talkUiList.sys.mjs?bad=${encodeURIComponent(bad)}`);
    assert.equal(fresh.sortModeOf(1), "recent", bad);
    assert.equal(fresh.sortModeOf(2), "name", bad);
  }
  Services.prefs.clearUserPref("extensions.nctalk.sectionSort");
});
