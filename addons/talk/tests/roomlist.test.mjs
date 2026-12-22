// The conversation list of the Talk page: which rooms it shows, the sections, the sort orders, your own order,
// the collapsed sections and the drag rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomList, dropBefore, dropKind, sectionLabel } from "../core/talkRoomList.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { FIN, lastText, office } from "./lib/office.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

function memoryStore(state = {}) {
  const store = { saved: state, load: () => store.saved, save: s => (store.saved = s) };
  return store;
}

const rooms = () => [
  room("DmZoe0001", 1, "Zoe", { lastActivity: now() - 50 }),
  room("DmAnna001", 1, "Anna", { lastActivity: now() - 10 }),
  room("N0teS3lf", 6, "Note to self", { lastActivity: now() - 5000 }),
  room("Gr0upBeta", 2, "Beta"),
  room("Gr0upAlph", 2, "Alpha", { isFavorite: true }),
];
const activity = r => r.lastActivity;
const names = sections => sections.map(s => [s.rank, s.rooms.map(r => r.displayName)]);

test("sections: favourites, direct messages (the note to self first, then the newest), groups by name", () => {
  const list = new RoomList(memoryStore());
  assert.deepEqual(names(list.sections(rooms(), activity)), [
    [0, ["Alpha"]],
    [1, ["Note to self", "Anna", "Zoe"]],
    [2, ["Beta"]],
  ]);
});

test("sort by name, and the custom order: it starts with the order that you see, a drag then moves one room", () => {
  const store = memoryStore();
  const list = new RoomList(store);
  list.setSortMode(1, "name", []);
  assert.deepEqual(names(list.sections(rooms(), activity))[1][1], ["Note to self", "Anna", "Zoe"]);
  list.setSortMode(1, "custom", ["N0teS3lf", "DmAnna001", "DmZoe0001"]);
  list.move("DmZoe0001", 1, "N0teS3lf", ["N0teS3lf", "DmAnna001", "DmZoe0001"]);
  assert.deepEqual(names(list.sections(rooms(), activity))[1][1], ["Zoe", "Note to self", "Anna"]);
  const again = new RoomList(store);
  assert.deepEqual(names(again.sections(rooms(), activity))[1][1], ["Zoe", "Note to self", "Anna"], "saved");
  const newRoom = room("DmNew0001", 1, "Newcomer", { lastActivity: now() });
  assert.equal(again.sections([...rooms(), newRoom], activity)[1].rooms[0].displayName, "Newcomer", "new: on top");
});

test("a collapsed section keeps its header with the number of rooms with unread messages", () => {
  const list = new RoomList(memoryStore());
  list.toggle(2);
  const all = rooms();
  all[3].unreadMessages = 4;
  const groups = list.sections(all, activity)[2];
  assert.equal(groups.collapsed, true);
  assert.equal(sectionLabel(groups), "▸ Groups · 1 unread");
  list.toggle(2);
  assert.equal(sectionLabel(list.sections(all, activity)[2]), "▾ Groups");
});

test("drag rules: a move in the section, into favourites, out of favourites only into the room's own section", () => {
  const group = { type: 2 };
  assert.equal(dropKind(2, 2, group, false), "move");
  assert.equal(dropKind(2, 0, group, true), "add");
  assert.equal(dropKind(2, 0, group, false), "", "the server cannot change favourites");
  assert.equal(dropKind(0, 2, group, true), "remove");
  assert.equal(dropKind(0, 1, group, true), "", "a group never goes to Direct messages");
  assert.equal(dropBefore(["a", "b", "c"], "b", false, "c"), "b");
  assert.equal(dropBefore(["a", "b", "c"], "b", true, "a"), "c");
  assert.equal(dropBefore(["a", "b", "c"], "c", true, "a"), null, "after the last: at the end");
});

test("the list shows one-to-one rooms, the note to self and active rooms; a favourite moves at once", async () => {
  clock.reset();
  const old = now() - 90 * DAY;
  const talk = fakeTalk({
    rooms: [
      room("DmOld0001", 1, "Old friend", { lastActivity: old }),
      room("Gr0upOld1", 2, "Old group", { lastActivity: old }),
      room("Gr0upNew1", 2, "New group", { lastMessage: message(5, "hi") }),
      room("Ch4ng3L0g", 4, "Talk updates"),
    ],
  });
  const { session } = newSession();
  session.connect();
  await settle(20);
  assert.deepEqual(
    session
      .listRooms()
      .map(r => r.displayName)
      .sort(),
    ["New group", "Old friend"],
  );
  assert.equal(talk.got("/participants").length, 0, "no participants before the list shows the row");
  session.loadPeople("Gr0upNew1");
  session.loadPeople("Gr0upNew1");
  await settle(5);
  assert.equal(session.titleOf(session.rooms.get("Gr0upNew1")), "New group · 2 people", "from its participants");
  assert.equal(talk.got("/participants").length, 1, "one time");
  await session.setFavorite("Gr0upNew1", true);
  assert.equal(session.rooms.get("Gr0upNew1").isFavorite, true);
  assert.equal(talk.sent("/favorite").length, 1);
});

test("favourites: no request without a change; a refusal moves the room back and tells why", async () => {
  const { session, talk, open } = await office();
  const fin = await open(FIN);
  await session.setFavorite(FIN, true);
  assert.equal(await session.setFavorite(FIN, true), false, "no change");
  assert.equal(talk.sent("/favorite").length, 1);
  talk.route("DELETE", `/ocs/v2.php/apps/spreed/api/v4/room/${FIN}/favorite`, () => ocs(404));
  assert.equal(await session.setFavorite(FIN, false), false);
  assert.ok(session.rooms.get(FIN).isFavorite, "refused: still a favourite");
  assert.match(lastText(fin), /Not removed from favourites/);
  const other = await office({ features: [] });
  assert.equal(await other.session.setFavorite(FIN, true), false, "not without the server feature");
  assert.equal(other.talk.sent("/favorite").length, 0);
});

test("reset forgets the order and the sections; the widths stay", () => {
  const store = memoryStore({
    collapsed: [2],
    order: { 2: ["DmZoe0001"] },
    sort: { 2: "custom" },
    width: 300,
    paneWidth: 200,
  });
  new RoomList(store).reset();
  assert.deepEqual(store.saved, { collapsed: [], sort: {}, order: {}, width: 300, paneWidth: 200 });
});

test("a broken saved state gives the default sort", () => {
  for (const bad of [null, [1, 2], "text", { sort: "x", order: 7 }]) {
    const list = new RoomList({ load: () => bad, save() {} });
    assert.equal(list.sortModeOf(1), "recent");
    assert.equal(list.sortModeOf(2), "name");
  }
});
