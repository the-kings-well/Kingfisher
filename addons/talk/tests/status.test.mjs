// Your Nextcloud user status: clear times, the status requests, the heartbeat, the automatic status of the
// calendar, and Do not disturb.
import { test } from "node:test";
import assert from "node:assert/strict";
import { office } from "./lib/office.mjs";
import { settle } from "./lib/clock.mjs";
import { clearAtFor, clearAtLabel, oneEmoji, statusText } from "../core/talkStatus.mjs";
import { Alerts } from "../background/alerts.mjs";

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
  const { session, talk } = await withStatus();
  assert.deepEqual(
    session.userStatus.predefined.map(p => p.id),
    ["meeting"],
    "only the visible ones",
  );
  let from = talk.requests.length;
  await session.userStatus.setType("dnd");
  assert.ok(requests(talk, from).includes('PUT /user_status/status {"statusType":"dnd"}'));
  assert.equal(session.userStatus.own.status, "dnd", "then read");
  from = talk.requests.length;
  await assert.rejects(session.userStatus.setType("offline-forever"), e => e.kind === "client");
  await assert.rejects(session.userStatus.setCustomMessage("🌴", "x".repeat(81)), /too long/, "80 characters at most");
  assert.equal(talk.requests.length, from, "refused without a request");
  await session.userStatus.setPredefinedMessage("meeting");
  const pre = talk.sent("/message/predefined")[0]?.body;
  assert.equal(pre.messageId, "meeting");
  assert.ok(pre.clearAt > Date.now() / 1000, "with its clear time");
  await session.userStatus.setCustomMessage("🌴", "  Off to the beach  ", "none");
  assert.deepEqual(talk.sent("/message/custom")[0]?.body, {
    statusIcon: "🌴",
    message: "Off to the beach",
    clearAt: null,
  });
  await session.userStatus.setCustomMessage("", "", "none");
  assert.ok(
    talk.sent("/user_status/message").some(r => r.method === "DELETE"),
    "an empty message clears it",
  );
});

test("the heartbeat: online at start, away when the computer is idle, nothing with the option off", async () => {
  const { session, talk, platform } = await withStatus();
  const beats = () => talk.sent("/heartbeat").map(r => r.body.status);
  assert.deepEqual(beats(), ["online"]);
  platform.setIdle(true);
  await settle();
  assert.deepEqual(beats(), ["online", "away"]);
  session.disconnect();
  assert.equal(platform.idleWatchers.size, 0, "the watcher of the idle state goes");
  const off = await withStatus({ reportPresence: false });
  assert.equal(off.talk.sent("/heartbeat").length, 0);
  assert.equal(off.platform.idleWatchers.size, 0);
});

test("the setting of the online status applies at once, on and off", async () => {
  const { session, talk, platform, values } = await withStatus({ reportPresence: false });
  values.reportPresence = true;
  await session.settingsChanged(["reportPresence"]);
  await settle();
  assert.deepEqual(
    talk.sent("/heartbeat").map(r => r.body.status),
    ["online"],
  );
  values.reportPresence = false;
  await session.settingsChanged(["reportPresence"]);
  assert.equal(platform.idleWatchers.size, 0);
});

test("an automatic status of the calendar: Back to the saved status", async () => {
  const { session, talk } = await withStatus();
  Object.assign(talk.status, { status: "busy", statusIsUserDefined: true, icon: "📅", message: "In a meeting" });
  talk.status.messageId = "meeting";
  await session.userStatus.refresh();
  assert.equal(session.userStatus.own.backup?.status, "online", "the saved status");
  await session.userStatus.revert();
  assert.ok(talk.sent("/user_status/revert/meeting").some(r => r.method === "DELETE"));
});

test("Do not disturb: no notification and no sound", async () => {
  const { session, talk } = await withStatus();
  const shown = [];
  let sounds = 0;
  const alerts = new Alerts({
    browser: { notifications: { create: async id => shown.push(id) }, extension: { getViews: () => [] } },
    settings: { get: () => true },
    session,
    chime: { play: () => sounds++ },
  });
  const alert = { token: "abcd1234", title: "Bob", text: "hi", more: 0 };
  await alerts.show(alert);
  assert.deepEqual([shown.length, sounds], [1, 1], "online");
  talk.status.status = "dnd";
  await session.userStatus.refresh();
  await alerts.show(alert);
  assert.deepEqual([shown.length, sounds], [1, 1], "Do not disturb");
});

test("the status text: the message first, the status in the tooltip", () => {
  const t = statusText({ status: "busy", icon: "📅", message: "In a meeting", clearAt: null });
  assert.equal(t.label, "📅 In a meeting");
  assert.ok(t.title.startsWith("Busy · 📅 In a meeting"), t.title);
  assert.equal(statusText({ status: "dnd" }).label, "Do not disturb");
});

test("the status text: the time when the message clears, with the weekday when it is another day", () => {
  const now = new Date();
  const label = days =>
    statusText({
      status: "busy",
      message: "Lunch",
      clearAt: new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12, 5).getTime() / 1000,
    }).label;
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12),
  );
  assert.match(label(0), /^Lunch · until 12:05/);
  assert.ok(label(1).startsWith("Lunch · until ") && label(1).includes(weekday), label(1));
  assert.match(label(1), /12:05/);
});
