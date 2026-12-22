// The participants pane: the order and the names of the people (talkPeople), the participants of the session, and
// a person as a favourite (TalkSession.favoritePerson).
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, settle } from "./lib/clock.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, room } from "./lib/talk.mjs";
import { paneRows } from "../core/talkPeople.mjs";

const FIN = "Gr0upF1n";
const CAROL = "DmCa7r0L";
const ROOM = "/v4/room";
const newRooms = talk => talk.sent(ROOM).filter(r => r.body?.invite);
const people = [
  { actorType: "users", actorId: "me", displayName: "Test User", status: "online" },
  {
    actorType: "users",
    actorId: "carol",
    displayName: "Carol",
    status: "dnd",
    statusIcon: "⛔",
    statusMessage: "Focus",
  },
  { actorType: "users", actorId: "Bob", displayName: "Bob \u202eevil" },
  { actorType: "guests", actorId: "abc123", displayName: "Visitor", status: "online" },
  { actorType: "federated_users", actorId: "x@other.example", displayName: "Xavier" },
];

function office() {
  clock.reset();
  return fakeTalk({
    rooms: [room(FIN, 2, "Finance"), room(CAROL, 1, "Carol", { name: "carol" })],
    users: [{ id: "dave", label: "Dave Doe" }],
    participants: { [FIN]: people },
  });
}

async function connected(options) {
  const s = newSession(options);
  s.session.connect();
  await settle(20);
  return s.session;
}

test("the people of the pane: by name as Thunderbird's list, guests and federated users marked, status of users only", () => {
  const rows = paneRows(people);
  assert.deepEqual(
    rows.map(r => r.name),
    ["Bob", "carol", "federated_users/x@other.example", "guests/abc123", "me"],
  );
  assert.deepEqual(
    rows.map(r => r.alias),
    ["Bob evil", "Carol", "Xavier (federated)", "Visitor (guest)", "Test User"],
    "no direction override in a name",
  );
  assert.deepEqual(
    rows.map(r => r.status),
    ["", "dnd", "", "", "online"],
    "a guest has no Nextcloud status",
  );
  assert.equal(rows[1].statusMessage, "Focus");
  assert.deepEqual(paneRows(undefined), []);
});

test("the session tells the page when the people of a group are loaded", async () => {
  office();
  const session = await connected();
  const seen = [];
  session.on("participants", token => seen.push(token));
  session.sync.refreshParticipants(FIN, true);
  await settle();
  assert.deepEqual(seen, [FIN]);
  assert.equal(session.participantsOf(FIN).length, people.length);
  assert.match(
    session.listRooms().find(r => r.token === FIN) ? session.titleOf(session.rooms.get(FIN)) : "",
    /5 people/,
  );
});

test("a person as a favourite: the one-to-one room, a new one for a person without, none in the safe mode", async () => {
  const talk = office();
  const session = await connected({ allDirect: false });
  const conv = session.open(FIN);
  await settle();

  assert.equal(await session.favoritePerson("carol", "Carol", true, conv), true);
  await settle();
  assert.equal(session.rooms.get(CAROL).isFavorite, true);
  assert.equal(await session.favoritePerson("carol", "Carol", false, conv), true);
  assert.equal(session.rooms.get(CAROL).isFavorite, false);
  assert.equal(newRooms(talk).length, 0, "no new room for a person with one");

  assert.equal(await session.favoritePerson("dave", "Dave Doe", true, conv), true);
  const dave = session.directRoomOf("dave");
  assert.equal(newRooms(talk)[0]?.body.invite, "dave");
  assert.equal(dave.isFavorite, true);
  assert.ok(
    session.listRooms().some(r => r.token === dave.token),
    "the list shows the new favourite, also without the option for all one-to-one rooms",
  );
  assert.equal(await session.favoritePerson("me", "Test User", true, conv), false, "not yourself");

  office();
  const careful = await connected({ sendMode: "note-to-self" });
  const fin = careful.open(FIN);
  await settle();
  assert.equal(await careful.favoritePerson("dave", "Dave Doe", true, fin), false);
  assert.match(
    fin.entries.at(-1).text,
    /^Not added to favourites: the setting "Where you can send messages" is "Only Note to self"/,
  );
});
