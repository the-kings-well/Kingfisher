// The next meeting of a room (talkEvents, talkUiMeeting) and the chat card of the list (talkUiTooltip).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EVENTS_TTL, nextEvent } from "../core/talkEvents.mjs";
import { TEAM, office } from "./lib/office.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { ocs } from "./lib/talk.mjs";
import { meetingWhen } from "../modules/talkUiMeeting.sys.mjs";
import { cardFor, whenLabel } from "../modules/talkUiTooltip.sys.mjs";

const SERVER = "https://cloud.example";
const NOW = new Date(2026, 11, 18, 13, 35).getTime();
const at = (d, h, m) => new Date(2026, 11, d, h, m).getTime() / 1000;

test("the next meeting of a room: one request in the TTL; a server without the endpoint gets no more", async () => {
  const { acc, talk } = await office();
  talk.events.push({
    start: Date.now() / 1000 + 3600,
    summary: "Weekly",
    location: `https://cloud.example/call/${TEAM}`,
  });
  const asked = () => talk.got("/events/upcoming").length;
  let changes = 0;
  assert.equal(acc.events.cached(TEAM), undefined, "not loaded yet");
  acc.events.refresh(TEAM, () => changes++);
  acc.events.refresh(TEAM, () => changes++);
  await settle();
  assert.equal(acc.events.cached(TEAM)?.summary, "Weekly");
  assert.equal(changes, 1);
  acc.events.refresh(TEAM);
  assert.equal(asked(), 1, "in the TTL: from the cache");
  await clock.advance(EVENTS_TTL);
  talk.route("GET", "/ocs/v2.php/apps/dav/api/v1/events/upcoming", () => ocs(404));
  acc.events.refresh(TEAM);
  await settle();
  assert.equal(asked(), 2);
  await clock.advance(EVENTS_TTL);
  acc.events.refresh(TEAM);
  await settle();
  assert.equal(asked(), 2, "no endpoint: no more requests");
  assert.equal(acc.events.cached(TEAM)?.summary, "Weekly", "the last answer stays");
});

test("the next meeting: the first event of this room, a calendar link only on your server", () => {
  const events = [
    {
      start: 2000,
      summary: "Later",
      location: "https://cloud.example/call/abcd1234",
      calendarAppUrl: "https://cloud.example/apps/calendar/edit/x",
    },
    { start: 1000, summary: "Other room", location: "https://cloud.example/call/abcd12345" },
    {
      start: 1500,
      summary: " Planning ",
      location: "Room: https://cloud.example/index.php/call/abcd1234, 2nd floor",
      calendarAppUrl: "https://evil.example/apps/calendar/edit/y",
    },
    { start: "soon", summary: "No time", location: "https://cloud.example/call/abcd1234" },
    { start: 900, summary: "Mallory \u202egnp.exe", location: "https://cloud.example/call/other999" },
  ];
  const next = nextEvent(events, "abcd1234", SERVER);
  assert.equal(next?.start, 1500);
  assert.equal(next.summary, "Planning");
  assert.equal(next.link, "", "no calendar link to another host");
  assert.equal(nextEvent([events[0]], "abcd1234", SERVER)?.link, "https://cloud.example/apps/calendar/edit/x");
  assert.equal(nextEvent([events[1]], "abcd1234", SERVER), null, "a longer token is another room");
  assert.equal(nextEvent(null, "abcd1234", SERVER), null);
  assert.equal(nextEvent(events, "../x", SERVER), null);
});

test("the time of a meeting: today, tomorrow, a later day, started", () => {
  const soon = meetingWhen(at(18, 14, 0), NOW);
  assert.ok(!soon.now && soon.text.startsWith("Today · ") && soon.text.endsWith(" · in 25 min"), soon.text);
  const tomorrow = meetingWhen(at(19, 9, 30), NOW).text;
  assert.ok(tomorrow.startsWith("Tomorrow · ") && !tomorrow.includes(" in "), tomorrow);
  const later = meetingWhen(at(22, 10, 0), NOW).text;
  assert.ok(!later.startsWith("Today") && !later.startsWith("Tomorrow"), later);
  const started = meetingWhen(NOW / 1000 - 5 * 60, NOW);
  assert.ok(started.now);
  assert.equal(started.text, "Now · started 5 min ago");
  assert.equal(meetingWhen(NOW / 1000, NOW).text, "Now · started just now");
});

test("the chat card of a direct chat: the status with its end, your last message, unread with a mention", () => {
  assert.ok(!/[A-Za-z]{3}/.test(whenLabel(at(18, 9, 5), NOW).replace(/AM|PM/i, "")), "today: the time only");
  assert.ok(whenLabel(at(17, 9, 5), NOW).startsWith("Yesterday "));
  const direct = cardFor(
    {
      type: 1,
      status: "away",
      statusIcon: "🌴",
      statusMessage: "On vacation",
      statusClearAt: at(20, 0, 0),
      lastMessage: {
        actorType: "users",
        actorId: "me",
        message: "see you {mention-user1}",
        messageParameters: { "mention-user1": { name: "Bo" } },
        timestamp: at(18, 13, 2),
      },
      unreadMessages: 2,
      unreadMention: true,
    },
    { myId: "me", now: NOW },
  );
  assert.equal(direct.status, "away");
  assert.ok(direct.message.startsWith("Away · 🌴 On vacation · until "), direct.message);
  const rows = Object.fromEntries(direct.rows);
  assert.match(rows["Last message"] || "", /^You: see you Bo · /);
  assert.equal(rows.Unread, "2 · mentioned");
  assert.ok(!("Account" in rows), "no account row with one account");
  assert.equal(cardFor({ type: 1 }, { now: NOW }).status, "offline", "no status: offline");
});

test("the chat card of a group: members, the running call, the next meeting; of a thread", () => {
  const group = cardFor(
    { type: 2, description: "", hasCall: true, displayName: "Team" },
    {
      myId: "me",
      now: NOW,
      account: "work",
      event: { start: at(18, 14, 0), summary: "Weekly" },
      partList: [
        { actorType: "users", actorId: "me", displayName: "Test User", status: "online", inCall: 7 },
        { actorType: "users", actorId: "alex", displayName: "Alex", status: "online", inCall: 3 },
        { actorType: "users", actorId: "bo", displayName: "Bo", status: "away", inCall: 1 },
        { actorType: "users", actorId: "chris", displayName: "Chris", status: "offline", inCall: 0 },
      ],
    },
  );
  const g = Object.fromEntries(group.rows);
  assert.equal(group.status, "chat");
  assert.equal(group.message, "Group chat", "no description");
  assert.equal(g.Members, "4 · 2 online");
  assert.equal(g.Call, "Running · You, Alex and 1 more");
  assert.match(g["Next meeting"] || "", /^Weekly · Today · .* in 25 min$/);
  assert.equal(g.Account, "work", "an account row with two accounts");
  const thread = cardFor({ type: 2, displayName: "Team", unreadMessages: 4 }, { thread: "Topic", now: NOW });
  assert.equal(thread.message, "Thread in Team");
  assert.equal(thread.rows.length, 0);
});
