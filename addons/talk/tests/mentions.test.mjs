// Mentions: the @word at the cursor, Talk's mention form for the people you picked, and the text of an edit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { editDraft, everyoneLast, mentionAt, mentionItem, mentionText } from "../core/talkMentions.mjs";
import { TEAM, office } from "./lib/office.mjs";
import { ocs } from "./lib/talk.mjs";

test("the @word at the cursor", () => {
  assert.deepEqual(mentionAt("@al", 3), { start: 0, query: "al" });
  assert.deepEqual(mentionAt("hi @Bo", 6), { start: 3, query: "Bo" });
  assert.equal(mentionAt("mail me@x", 9), null, "no @ inside a word (an e-mail address)");
  assert.equal(mentionAt("@al and", 7), null, "a space ends it");
  assert.equal(mentionAt("hi @", 4)?.query, "", "only @");
});

test("Talk's mention form for the people you picked", () => {
  const alex = { label: "Alex Example", mentionId: "alex" };
  assert.equal(mentionText("Hi @Alex Example, look", [alex]), 'Hi @"alex", look');
  assert.equal(mentionText("@Alex Example @Alex Example", [alex]), '@"alex" @"alex"', "at the start and twice");
  assert.equal(mentionText("@Alex Examples", [alex]), "@Alex Examples", "not inside a longer name");
  assert.equal(mentionText("x@Alex Example", [alex]), "x@Alex Example", "not without a space before");
  const annas = [
    { label: "Anna", mentionId: "anna" },
    { label: "Anna Maria", mentionId: "am" },
  ];
  assert.equal(mentionText("@Anna Maria and @Anna", annas), '@"am" and @"anna"', "the longer name first");
  assert.equal(mentionText("@Project Team hi", [{ label: "Project Team", mentionId: "all" }]), "@all hi", "everyone");
  assert.equal(mentionText("@X", [{ label: "X", mentionId: 'a"b' }]), "@X", "a quote in the id is refused");
  assert.equal(mentionText("@a.b (c)", [{ label: "a.b (c)", mentionId: "ab" }]), '@"ab"', "regex signs in a name");
});

test("a mention item of the server, also of an older server", () => {
  assert.equal(mentionItem({ id: "x", label: "X", source: "users", mentionId: "x" }).mentionId, "x");
  assert.equal(mentionItem({ id: "abc", label: "G", source: "guests" }).mentionId, "guest/abc");
  assert.equal(mentionItem({ id: "guest/abc", source: "guests" }).mentionId, "guest/abc");
  assert.equal(mentionItem({ id: "staff", source: "groups" }).mentionId, "group/staff");
  assert.equal(mentionItem({ id: "tok", label: "Room", source: "calls" }).mentionId, "all");
  assert.equal(mentionItem({ label: "x" }), null, "no id");
});

test("the @ list: people before everyone, unless the text names everyone", () => {
  const everyone = { source: "calls", label: "Project Team", id: "all" };
  const al = { source: "users", label: "Alex", id: "alex" };
  assert.equal(everyoneLast([everyone, al], "al")[0], al);
  assert.equal(everyoneLast([everyone, al], "proj")[0], everyone);
  assert.equal(everyoneLast([everyone, al], "")[0], everyone);
});

test("the text of an edit: @Name for each mention; no edit where a name is not clear", () => {
  const mention = { "mention-user1": { type: "user", id: "bob", name: "Bob" } };
  assert.deepEqual(editDraft("hi {mention-user1}", mention), {
    text: "hi @Bob",
    mentions: [{ label: "Bob", mentionId: "bob" }],
  });
  const others = editDraft("{mention-call1} {mention-group1} {mention-guest1} {mention-team1}", {
    "mention-call1": { type: "call", id: "tok", name: "Team" },
    "mention-group1": { type: "user-group", id: "devs", name: "Developers" },
    "mention-guest1": { type: "guest", id: "guest/abc", name: "Visitor" },
    "mention-team1": { type: "circle", id: "c1", name: "Circle" },
  });
  assert.deepEqual(
    others?.mentions.map(m => m.mentionId),
    ["all", "group/devs", "guest/abc", "team/c1"],
  );
  const twoBobs = { ...mention, "mention-user2": { type: "user", id: "bob2", name: "Bob" } };
  assert.equal(editDraft("{mention-user1} {mention-user2}", twoBobs), null, "two people with one name");
  assert.equal(editDraft("a {b} c", {})?.text, "a {b} c", "braces of the text stay");
  assert.equal(editDraft("{object}", { object: { type: "talk-poll", id: "1", name: "Q" } }), null, "a poll");
  const fed = { "mention-federated-user1": { type: "user", id: "ann", name: "Ann", server: "other.example" } };
  assert.equal(editDraft("{mention-federated-user1}", fed)?.mentions[0].mentionId, "federated_user/ann@other.example");
});

test("the @ list of a conversation: Talk's list without yourself, in a thread for the thread; none on a refusal", async () => {
  const { acc, talk } = await office({
    users: [
      { id: "me", label: "Me Myself" },
      { id: "dave", label: "Dave Doe" },
    ],
  });
  const found = await acc.mentions.suggest({ token: TEAM, threadId: 7 }, "d");
  assert.deepEqual(
    found.map(x => x.mentionId),
    ["dave"],
  );
  const asked = talk.got("/mentions").at(-1);
  assert.equal(asked.query.threadId, "7");
  talk.route("GET", /\/mentions$/, () => ocs(403));
  assert.deepEqual(await acc.mentions.suggest({ token: TEAM, threadId: 0 }, "d"), []);
});
