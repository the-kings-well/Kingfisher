// Your Nextcloud user status: clear times, the status requests, the heartbeat, the automatic status of the
// calendar, and Do not disturb.
import { test } from "node:test";
import assert from "node:assert/strict";
import { office } from "./lib/office.mjs";
import { settle } from "./lib/clock.mjs";
import { idle } from "./lib/globals.mjs";
import { clearAtFor, clearAtLabel, oneEmoji, statusText } from "../core/talkStatus.mjs";
import { mutedMessage } from "../modules/talkUiStatus.sys.mjs";

const US = "/ocs/v2.php/apps/user_status/api/v1";
const withStatus = options => office({ userStatus: true, options });
const requests = (talk, from = 0) =>
  talk.requests.slice(from).map(r => `${r.method} ${r.path.replace(US, "")} ${r.body ? JSON.stringify(r.body) : ""}`);

test("clear times and their labels", () => {
  const now = new Date(2026, 11, 16, 10, 30, 0); // a Wednesday, local time
  const sec = d => Math.floor(d.getTime() / 1000);
  assert.equal(clearAtFor({ type: "period", time: 3600 }, now), sec(now) + 3600);
  assert.equal(clearAtFor({ type: "end-of", time: "day" }, now), sec(new Date(2026, 11, 16, 23, 59, 59)));
  assert.equal(clearAtFor({ type: "end-of", time: "week" }, now), sec(new Date(2026, 11, 20, 23, 59, 59)), "Sunday");
  assert.equal(clearAtFor(null, now), null);
  assert.equal(clearAtLabel({ type: "period", time: 3600 }), "1 hour");
  assert.equal(clearAtLabel({ type: "period", time: 1800 }), "30 minutes");
  assert.equal(clearAtLabel({ type: "end-of", time: "day" }), "Today");
});

test("a status icon is one emoji", () => {
  assert.equal(oneEmoji("📅"), "📅");
  assert.equal(oneEmoji(""), "");
  assert.equal(oneEmoji("ab"), null);
  assert.equal(oneEmoji("📅📅"), null);
  assert.equal(oneEmoji("👩‍💻"), "👩‍💻");
});

test("the status menu: the visible predefined messages, a new status, the messages", async () => {
  const { acc, talk } = await withStatus();
  assert.deepEqual(
    acc.userStatus.predefined.map(p => p.id),
    ["meeting"],
    "only the visible ones",
  );
  let from = talk.requests.length;
  await acc.userStatus.setType("dnd");
  assert.ok(requests(talk, from).includes('PUT /user_status/status {"statusType":"dnd"}'));
  assert.equal(acc.userStatus.own.status, "dnd", "then read");
  from = talk.requests.length;
  await assert.rejects(acc.userStatus.setType("offline-forever"), e => e.kind === "client");
  await assert.rejects(acc.userStatus.setCustomMessage("🌴", "x".repeat(81)), /too long/, "80 characters at most");
  assert.equal(talk.requests.length, from, "refused without a request");
  await acc.userStatus.setPredefinedMessage("meeting");
  const pre = talk.sent("/message/predefined")[0]?.body;
  assert.equal(pre.messageId, "meeting");
  assert.ok(pre.clearAt > Date.now() / 1000, "with its clear time");
  await acc.userStatus.setCustomMessage("🌴", "  Off to the beach  ", "none");
  assert.deepEqual(talk.sent("/message/custom")[0]?.body, {
    statusIcon: "🌴",
    message: "Off to the beach",
    clearAt: null,
  });
  await acc.userStatus.setCustomMessage("", "", "none");
  assert.ok(
    talk.sent("/user_status/message").some(r => r.method === "DELETE"),
    "an empty message clears it",
  );
});

test("the heartbeat: online at start, away when the computer is idle, nothing with the option off", async () => {
  const { acc, talk } = await withStatus();
  const beats = () => talk.sent("/heartbeat").map(r => r.body.status);
  assert.deepEqual(beats(), ["online"]);
  idle.set(true);
  await settle();
  assert.deepEqual(beats(), ["online", "away"]);
  acc.disconnect();
  assert.equal(idle.observers.size, 0, "the idle observer goes");
  const off = await withStatus({ reportPresence: false });
  assert.equal(off.talk.sent("/heartbeat").length, 0);
  assert.equal(idle.observers.size, 0);
});

test("an automatic status of the calendar: Back to the saved status", async () => {
  const { acc, talk } = await withStatus();
  Object.assign(talk.status, { status: "busy", statusIsUserDefined: true, icon: "📅", message: "In a meeting" });
  talk.status.messageId = "meeting";
  await acc.userStatus.refresh();
  assert.equal(acc.userStatus.own.backup?.status, "online", "the saved status");
  await acc.userStatus.revert();
  assert.ok(talk.sent("/user_status/revert/meeting").some(r => r.method === "DELETE"));
});

test("Do not disturb: no Thunderbird pop-up for Talk, other accounts unchanged", async () => {
  const { acc, talk } = await withStatus();
  const message = { conversation: { talkAccount: acc } };
  assert.equal(mutedMessage(message), false, "online");
  talk.status.status = "dnd";
  await acc.userStatus.refresh();
  assert.equal(mutedMessage(message), true, "dnd");
  assert.equal(mutedMessage({ conversation: { account: { protocol: { id: "prpl-irc" } } } }), false);
});

test("the status text: the message first, the status in the tooltip", () => {
  const t = statusText({ status: "busy", icon: "📅", message: "In a meeting", clearAt: null });
  assert.equal(t.label, "📅 In a meeting");
  assert.ok(t.title.startsWith("Busy · 📅 In a meeting"), t.title);
  assert.equal(statusText({ status: "dnd" }).label, "Do not disturb");
});
