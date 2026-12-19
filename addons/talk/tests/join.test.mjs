// Join Chat: a room by its name, a pick from the suggestions, or a person (a new one-to-one room).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIN, TEAM, office } from "./lib/office.mjs";
import { settle } from "./lib/clock.mjs";
import { dialogs, focused } from "./lib/globals.mjs";

const join = async (acc, text) => {
  acc.joinChat({ getValue: name => (name === "target" ? text : "") });
  await settle(50);
};

test("Join Chat: an exact room name opens the room without a question", async () => {
  const { acc } = await office();
  await join(acc, "finance");
  assert.deepEqual(focused, [FIN]);
  assert.ok(!dialogs.list.some(d => d.kind === "select"));
});

test("Join Chat: a name of more rooms asks which one", async () => {
  const { acc } = await office();
  dialogs.select = 1;
  await join(acc, "fin");
  assert.ok(dialogs.list.some(d => d.kind === "select" && d.labels.length >= 2));
  assert.deepEqual(focused, [TEAM], "the second one");
});

test("Join Chat: a person opens a new one-to-one room, never in test mode", async () => {
  const safe = await office({ options: { sendMode: "note-to-self" } });
  await join(safe.acc, "dave");
  assert.ok(dialogs.list.some(d => d.kind === "alert" && d.body.includes("Not created")));
  assert.equal(safe.talk.sent().length, 0, "no room created");
  const { acc, talk } = await office();
  await join(acc, "dave");
  assert.ok(!dialogs.list.some(d => d.kind === "confirm"), "no question");
  assert.equal(talk.sent("/v4/room")[0]?.body.invite, "dave");
  assert.deepEqual(focused, ["Dmdave00"]);
});

test("suggestions: rooms by name and people of the user search; nothing for one letter", async () => {
  const { acc, talk } = await office();
  const rooms = (await acc._suggest("fin")).map(x => x.fill);
  assert.ok(rooms.includes(`Finance <#${FIN}>`) && rooms.includes(`Finance team <#${TEAM}>`), JSON.stringify(rooms));
  const people = await acc._suggest("da");
  assert.ok(people.some(x => x.fill === "Dave Doe <@dave>" && x.detail.includes("new conversation")));
  const searches = talk.got("/autocomplete").length;
  assert.deepEqual(await acc._suggest("d"), []);
  assert.equal(talk.got("/autocomplete").length, searches, "one letter: no request");
});

test("a picked suggestion opens without a question; an unknown room is refused", async () => {
  const { acc } = await office();
  await join(acc, `Finance team <#${TEAM}>`);
  assert.deepEqual(focused, [TEAM]);
  assert.equal(dialogs.list.length, 0);
  await join(acc, "Ghost <#Zz9zZz9z>");
  assert.ok(dialogs.list.some(d => d.kind === "alert" && d.body.includes("not available")));
  const safe = await office({ options: { sendMode: "note-to-self" } });
  await join(safe.acc, "Dave Doe <@dave>");
  assert.ok(
    dialogs.list.some(d => d.body.includes("Not created")),
    "a person in test mode: refused",
  );
  assert.equal(safe.talk.sent().length, 0);
});
