// The message format (talkFormat): its own checks, the names of the people who reacted, and hostile chat content
// (tests/hostile.json): only the renderer's own markup, no script, no hidden direction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reactionsLine, reactorNames, renderText, selfTest } from "../modules/talkFormat.sys.mjs";
import { parseMarkdown } from "../modules/talkRichText.sys.mjs";
import { pillParts } from "../modules/talkUi.sys.mjs";
import { tagsOf } from "./lib/dom.mjs";

const hostile = JSON.parse(readFileSync(new URL("./hostile.json", import.meta.url)));

test("the format rules of talkFormat", () => {
  const r = selfTest();
  assert.ok(r.passed > 0);
  assert.deepEqual(r.failed, []);
});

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

const TAGS = new Set(["b", "i", "a", "del", "code", "pre", "br", "span"]);
/** Every tag: an allowed name; attributes only href="http(s)://..." (a) or class="q" (span). */
function problems(html) {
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
  if (/[\u202a-\u202e\u2066-\u2069]/.test(html)) {
    out.push("direction control");
  }
  return out;
}

for (const m of hostile.messages) {
  test(`hostile message: ${m.name}`, () => {
    const text = m.repeat ? m.repeat.repeat(m.times) : m.text;
    assert.deepEqual(problems(renderText(text, m.params || [], true)), [], "the message");
    const tags = tagsOf(parseMarkdown(text)).filter(t => !/^(div|br|b|i|s|code|pre|blockquote|ul|ol|li)$/.test(t));
    assert.ok(
      tags.every(t => /^a:https?:\/\//.test(t)),
      `the input box: ${tags.join(", ")}`,
    );
  });
}

test("hostile reactions: the line and the pills", () => {
  const line = reactionsLine(Object.fromEntries(hostile.reactions.map(e => [e, 2])), [hostile.reactions[0]]);
  assert.deepEqual(problems(line), []);
  assert.equal(pillParts({ [hostile.reactions[0]]: 1 }, [])[0].emoji, hostile.reactions[0], "data only, drawn as text");
});
