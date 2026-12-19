// The message view (talkUiMessages): the menu of the hover bar, and when the hover bar stays while the mouse
// moves to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NOTE, office } from "./lib/office.mjs";
import { message } from "./lib/talk.mjs";
import { headsFor } from "../modules/talkUiMessages.sys.mjs";

test("the hover bar menu: each action has a kind; More options has Copy text and no reactions", async () => {
  const { conv } = await office({ feed: { [NOTE]: [message(970, "the message")] } });
  const actions = conv(NOTE)._actionsFor({ _talkId: 970, system: false });
  assert.ok(actions.every(a => typeof a.kind === "string"));
  const more = actions.filter(a => a.kind !== "react" && a.kind !== "reply");
  assert.ok(more.length > 0);
  assert.ok(!more.some(a => a.label.startsWith("React")));
  assert.ok(more.some(a => a.kind === "copy"));
});

test("the hover bar stays while the mouse moves toward it", () => {
  const bar = { left: 100, right: 200, top: 0, bottom: 30 };
  assert.ok(headsFor({ x: 60, y: 90 }, { x: 70, y: 80 }, bar), "up and right, toward the bar");
  assert.ok(!headsFor({ x: 150, y: 60 }, { x: 150, y: 70 }, bar), "straight down, away from the bar");
  assert.ok(!headsFor({ x: 90, y: 60 }, { x: 80, y: 60 }, bar), "to the left, past the bar");
  assert.ok(!headsFor({ x: 150, y: 60 }, { x: 150, y: 60 }, bar), "no movement");
  assert.ok(headsFor({ x: 140, y: 20 }, { x: 150, y: 20 }, bar), "on the bar");
});

test("the quick reactions of the hover bar come from the account setting", async () => {
  const { conv } = await office({ options: { quickReactions: "🎉  👀" }, feed: { [NOTE]: [message(971, "news")] } });
  const reactions = conv(NOTE)
    ._actionsFor({ _talkId: 971, system: false })
    .filter(a => a.kind === "react")
    .map(a => a.label);
  assert.deepEqual(reactions, ["React 🎉", "React 👀"]);
});
