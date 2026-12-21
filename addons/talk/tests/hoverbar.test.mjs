// The hover bar of a message: when it stays while the mouse moves to it, and its quick reactions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, office } from "./lib/office.mjs";
import { headsFor } from "../app/hoverbar.mjs";

test("the hover bar stays while the mouse moves toward it", () => {
  const bar = { left: 100, right: 200, top: 0, bottom: 30 };
  assert.ok(headsFor({ x: 60, y: 90 }, { x: 70, y: 80 }, bar), "up and right, toward the bar");
  assert.ok(!headsFor({ x: 150, y: 60 }, { x: 150, y: 70 }, bar), "straight down, away from the bar");
  assert.ok(!headsFor({ x: 90, y: 60 }, { x: 80, y: 60 }, bar), "to the left, past the bar");
  assert.ok(!headsFor({ x: 150, y: 60 }, { x: 150, y: 60 }, bar), "no movement");
  assert.ok(headsFor({ x: 140, y: 20 }, { x: 150, y: 20 }, bar), "on the bar");
});

test("the quick reactions come from the setting; each action has a kind", async () => {
  const { open } = await office({ options: { quickReactions: "🎉  👀" } });
  const conv = await open(CAROL);
  const actions = conv.actionsFor(conv.entry("40"));
  assert.ok(actions.every(a => typeof a.kind === "string"));
  assert.deepEqual(
    actions.filter(a => a.kind === "react").map(a => a.label),
    ["React 🎉", "React 👀"],
  );
  assert.ok(actions.some(a => a.kind === "copy"));
});
