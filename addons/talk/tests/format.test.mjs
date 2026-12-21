// The text helpers (talkFormat), the names of the people who reacted, and hostile chat content (tests/hostile.json):
// only the tags of the message tree, no script, no hidden direction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  cleanRoomName,
  expandShortcodes,
  isLong,
  looksSecret,
  matchKey,
  mentionsMe,
  reactorNames,
  replySnippet,
} from "../core/talkFormat.mjs";
import { messageTree } from "../core/talkMessageTree.mjs";
import { parseMarkdown } from "../core/talkRichText.mjs";
import { pillParts } from "../app/decorate.mjs";
import { tagsOf } from "./lib/dom.mjs";

const TAGS = new Set(["b", "i", "u", "del", "code", "pre", "tag", "br", "a"]);
const hostile = JSON.parse(readFileSync(new URL("./hostile.json", import.meta.url)));

test("who reacted: you first, then the others, at most 12 and the rest as a number", () => {
  const actors = [
    { actorType: "users", actorId: "alex", actorDisplayName: "Alex Example" },
    { actorType: "users", actorId: "Me", actorDisplayName: "Test User" },
    { actorType: "guests", actorId: "g1", actorDisplayName: "" },
    { actorType: "users", actorId: "bo", actorDisplayName: "Bo\u202eSample" },
  ];
  const r = reactorNames(actors, "me");
  assert.deepEqual(
    r.people.map(p => p.name),
    ["You", "Alex Example", "g1", "BoSample"],
  );
  assert.equal(r.more, 0);
  const many = Array.from({ length: 15 }, (_, i) => ({
    actorType: "users",
    actorId: `u${i}`,
    actorDisplayName: `P${i}`,
  }));
  const m = reactorNames(many, "me", 12);
  assert.equal(m.people.length, 12);
  assert.equal(m.more, 3);
  assert.equal(reactorNames(null, "me").people.length, 0);
});

/** Every tag of a message tree: an allowed one, links only http(s) and mailto, no hidden direction. */
function problems(tree, out = []) {
  for (const n of tree) {
    if (n.t === "text") {
      if (/[\u202a-\u202e\u2066-\u2069]/.test(n.v)) {
        out.push("direction control");
      }
      continue;
    }
    if (!TAGS.has(n.t) || (n.t === "a") !== "href" in n || (n.t === "a" && !/^(https?:\/\/|mailto:)/.test(n.href))) {
      out.push(`${n.t} ${n.href || ""}`);
    }
    problems(n.c || [], out);
  }
  return out;
}

for (const m of hostile.messages) {
  test(`hostile message: ${m.name}`, () => {
    const text = m.repeat ? m.repeat.repeat(m.times) : m.text;
    const start = performance.now();
    const tree = messageTree(text, m.params || [], true);
    assert.ok(performance.now() - start < 500, "a long message does not stop the page");
    assert.deepEqual(problems(tree), [], "the message");
    const tags = tagsOf(parseMarkdown(text)).filter(t => !/^(div|br|b|i|s|code|pre|blockquote|ul|ol|li)$/.test(t));
    assert.ok(
      tags.every(t => /^a:https?:\/\//.test(t)),
      `the input box: ${tags.join(", ")}`,
    );
  });
}

test("a hostile reaction is data only, drawn as text", () => {
  assert.equal(pillParts({ [hostile.reactions[0]]: 1 }, [])[0].emoji, hostile.reactions[0]);
});

test("a name cannot hide its direction or imitate the note to self", () => {
  assert.equal(cleanRoomName("📝 Notiz an mich"), "Notiz an mich");
  assert.equal(cleanRoomName("Team \u202egnp.exe"), "Team gnp.exe");
});

test("shortcodes become emoji, never inside code; other words with colons stay", () => {
  const map = new Map([
    ["tada", "🎉"],
    ["+1", "👍"],
  ]);
  assert.equal(expandShortcodes("done :tada: :+1: :nope:", map), "done 🎉 👍 :nope:");
  assert.equal(expandShortcodes("`:tada:` ```\n:tada:\n``` :tada:", map), "`:tada:` ```\n:tada:\n``` 🎉");
  assert.equal(expandShortcodes("at 12:30:45", map), "at 12:30:45");
});

test("the send checks: secrets, long texts and the text of another message", () => {
  assert.ok(looksSecret("password: hunter2"));
  assert.ok(looksSecret("-----BEGIN OPENSSH PRIVATE KEY-----"));
  assert.ok(looksSecret("abc 0123456789abcdef0123456789abcdef"));
  assert.ok(!looksSecret("see https://h/x/0123456789abcdef0123456789abcdef0"), "an id in a link");
  assert.ok(!looksSecret("lunch at 12?"));
  assert.ok(isLong("1\n2\n3\n4\n5\n6") && !isLong("hello"));
  assert.equal(matchKey("  The **Plan**\n is   ready for review "), "the plan is ready for review");
  assert.equal(matchKey("ok thanks"), "", "too short");
});

test("a mention of you: your id in any case, or everyone", () => {
  assert.ok(mentionsMe({ a: { type: "user", id: "Me" } }, "me"));
  assert.ok(mentionsMe({ a: { type: "call", id: "tok" } }, "me"));
  assert.ok(!mentionsMe({ a: { type: "user", id: "x" } }, "me"));
});

test("a reply shows the start of the message as plain text", () => {
  const parent = { message: "hello {u}  world", messageParameters: { u: { name: "Ann" } } };
  assert.equal(replySnippet(parent), "hello Ann world");
  assert.equal(replySnippet({ message: "x".repeat(80) }).length, 60);
});

test("reaction pills: no count for 1, your own marked, no zero counts", () => {
  const parts = pillParts({ "👍": 1, "🎉": 3, x: 0 }, ["🎉"]);
  assert.equal(parts.find(p => p.emoji === "👍").count, "");
  assert.equal(parts.find(p => p.emoji === "🎉").count, "3");
  assert.ok(parts.find(p => p.emoji === "🎉").mine);
  assert.equal(parts.length, 2);
});
