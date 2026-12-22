// Push (notify_push): only to the account's server; a push checks the conversations that it names at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIN, TEAM, office } from "./lib/office.mjs";
import { clock } from "./lib/clock.mjs";
import { sockets } from "./lib/sockets.mjs";
import { message } from "./lib/talk.mjs";
import { newTalkTokens, pushEndpoint } from "../core/talkPush.mjs";

const isCatchUp = token => r =>
  r.method === "GET" && r.path.endsWith(`/chat/${token}`) && r.query.lookIntoFuture === "1";
const reaction = (id, parent) =>
  message(id, "{reaction}", {
    systemMessage: "reaction",
    messageType: "system",
    parent: { ...parent, reactions: { "👍": 1 } },
  });

test("the push websocket: only wss on the server's host, never with a login in the URL", () => {
  const caps = url => ({ notify_push: { endpoints: { websocket: url } } });
  const srv = "https://cloud.example.org/";
  assert.equal(pushEndpoint(caps("wss://cloud.example.org/push/ws"), srv), "wss://cloud.example.org/push/ws");
  assert.equal(pushEndpoint(caps("ws://cloud.example.org/push/ws"), srv), null, "no plain ws (the app password)");
  assert.equal(pushEndpoint(caps("wss://evil.example.net/push/ws"), srv), null, "no other host");
  assert.equal(pushEndpoint(caps("wss://cloud.example.org:7867/push/ws"), srv), null, "no other port");
  assert.equal(
    pushEndpoint(caps("wss://cloud.example.org:8443/push/ws"), "https://cloud.example.org:8443/nextcloud"),
    "wss://cloud.example.org:8443/push/ws",
  );
  assert.equal(pushEndpoint(caps("wss://x@cloud.example.org/push/ws"), srv), null, "no user in the URL");
  assert.equal(pushEndpoint({}, srv), null);
  assert.equal(pushEndpoint(null, srv), null);
});

test("the Talk conversations of new notifications", () => {
  const list = [
    { notification_id: 7, app: "spreed", object_type: "chat", object_id: "abcd1234" },
    { notification_id: 8, app: "spreed", object_type: "chat", object_id: "efgh5678/91" },
    { notification_id: 9, app: "files", object_type: "file", object_id: "123456" },
    { notification_id: 5, app: "spreed", object_type: "chat", object_id: "oldroom1" },
    { notification_id: 10, app: "spreed", object_type: "room", object_id: "bad token!" },
  ];
  assert.deepEqual([...newTalkTokens(list, 6)], ["abcd1234", "efgh5678"]);
  assert.equal(newTalkTokens(list, 10).size, 0);
  assert.equal(newTalkTokens(null, 0).size, 0);
});

test("a push brings a reaction at once, before the next tick", async () => {
  const { talk, open } = await office({ push: true });
  const fin = await open(FIN);
  const socket = sockets.at(-1);
  assert.ok(socket.authenticated, "the login went to the push server");
  talk.addMessage(FIN, reaction(60, talk.feed[FIN][0]));
  const from = talk.requests.length;
  talk.push(FIN);
  await clock.advance(500);
  assert.equal(talk.requests.slice(from).filter(isCatchUp(FIN)).length, 1);
  assert.deepEqual(fin.message(10).reactions, { "👍": 1 });
});

test("pushes during a tick: one more tick after it, with every pushed conversation", async () => {
  const { talk, open, session } = await office({ push: true });
  await open(FIN);
  await open(TEAM);
  session.setActive(null); // no long poll: only the push brings news
  let release = null;
  talk.route("GET", "/ocs/v2.php/apps/spreed/api/v4/room", () =>
    release ? undefined : new Promise(r => (release = r)).then(() => undefined),
  );
  await clock.advance(10000); // a tick waits for the room list
  const from = talk.requests.length;
  talk.push(FIN);
  await clock.advance(200);
  talk.push(TEAM);
  await clock.advance(200);
  assert.equal(talk.requests.slice(from).filter(r => r.path.endsWith("/v4/room")).length, 0, "one at a time");
  release();
  await clock.advance(0);
  const after = talk.requests.slice(from);
  assert.equal(after.filter(r => r.path.endsWith("/v4/room")).length, 1, "one more tick");
  assert.ok(after.some(isCatchUp(FIN)) && after.some(isCatchUp(TEAM)), "it checks both");
});

test("with push, the sweep of every open conversation comes every 5 minutes, without push every minute", async () => {
  const swept = async push => {
    const { talk, open } = await office({ push });
    await open(TEAM);
    await open(FIN); // the active one: Finance team gets no long poll
    await clock.advance(10000); // the first tick: every room
    const from = talk.requests.length;
    await clock.advance(60000);
    const minute = talk.requests.slice(from).filter(isCatchUp(TEAM)).length;
    await clock.advance(240000);
    return [minute, talk.requests.slice(from).filter(isCatchUp(TEAM)).length];
  };
  assert.deepEqual(await swept(false), [1, 5]);
  assert.deepEqual(await swept(true), [0, 1]);
});

test("a push: the chat of the room loads at the same time as the room list", async () => {
  const { talk, open, session } = await office({ push: true });
  await open(FIN);
  session.setActive(null); // no long poll: only the push brings news
  await clock.advance(10000);
  let release = null;
  talk.route("GET", "/ocs/v2.php/apps/spreed/api/v4/room", () => new Promise(r => (release = r)).then(() => undefined));
  talk.addMessage(FIN, message(61, "news"));
  const from = talk.requests.length;
  talk.push(FIN);
  await clock.advance(500);
  assert.ok(release, "the room list waits");
  assert.equal(talk.requests.slice(from).filter(isCatchUp(FIN)).length, 1, "the chat did not wait for it");
  release();
  await clock.advance(0);
  assert.equal(talk.requests.slice(from).filter(isCatchUp(FIN)).length, 1, "one check only");
});

test("no check after the session stopped", async () => {
  const { talk, session } = await office({ push: true });
  const socket = sockets.at(-1);
  session.disconnect();
  const from = talk.requests.length;
  socket.receive("notify_notification");
  await clock.advance(1000);
  assert.equal(talk.requests.length, from);
});
