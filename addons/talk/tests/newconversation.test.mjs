// "New conversation" of the Space version: the suggestions and the room of a pick (core/talkJoin.mjs, TalkSession).
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, settle } from "./lib/clock.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, room } from "./lib/talk.mjs";

const FIN = "Gr0upF1n";
const TEAM = "Gr0upT3m";
const CAROL = "DmCa7r0L";
const ROOM = "/v4/room";

function office() {
  clock.reset();
  return fakeTalk({
    rooms: [
      room(FIN, 2, "Finance"),
      room(TEAM, 2, "Finance team"),
      room(CAROL, 1, "Carol", { name: "carol" }),
      room("Ch4ng3L0g", 4, "Talk updates"),
    ],
    users: [
      { id: "dave", label: "Dave Doe" },
      { id: "carol", label: "Carol" },
      { id: "me", label: "Test User" },
    ],
  });
}

async function connected(options) {
  const s = newSession(options);
  s.session.connect();
  await settle(20);
  return s.session;
}

test("suggestions: rooms by name, then people; a person with a one-to-one room gives that room", async () => {
  const talk = office();
  const session = await connected();
  const fin = await session.suggest("fin");
  assert.deepEqual(
    fin.map(x => [x.label, x.detail, x.token]),
    [
      ["Finance", "group", FIN],
      ["Finance team", "group", TEAM],
    ],
  );
  const people = await session.suggest(" ca ");
  assert.deepEqual(people, [{ label: "Carol", detail: "one-to-one", token: CAROL }], "Carol once: the one-to-one room");
  assert.deepEqual(await session.suggest("dav"), [
    { label: "Dave Doe", detail: "person · new conversation", userId: "dave" },
  ]);
  assert.deepEqual(await session.suggest("upd"), [], "the hidden Talk updates conversation");
  const searches = talk.got("/autocomplete").length;
  assert.deepEqual(await session.suggest("d"), []);
  assert.equal(talk.got("/autocomplete").length, searches, "one letter: no request");
});

test("a pick: a room gives its token, a person a new one-to-one room; not in the safe mode", async () => {
  const talk = office();
  const session = await connected();
  assert.equal(await session.roomOfPick({ label: "Finance", token: FIN }), FIN);
  await assert.rejects(session.roomOfPick({ label: "Ghost", token: "Zz9zZz9z" }), /not available/);
  assert.equal(await session.roomOfPick({ label: "Carol", userId: "carol" }), CAROL, "the room that exists");
  assert.equal(talk.sent(ROOM).length, 0);

  const token = await session.roomOfPick({ label: "Dave Doe", userId: "dave" });
  assert.equal(talk.sent(ROOM)[0]?.body.invite, "dave");
  assert.ok(
    session.listRooms().some(r => r.token === token),
    "the list has the new room",
  );
  assert.ok(session.open(token), "it opens");

  const safe = office();
  const careful = await connected({ sendMode: "note-to-self" });
  await assert.rejects(careful.roomOfPick({ label: "Dave Doe", userId: "dave" }), /Note to self only/);
  assert.equal(safe.sent(ROOM).length, 0);
});
