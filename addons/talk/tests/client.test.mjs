// The typed client (talkClient): a value never changes a request path, a chat read never moves the read marker,
// and each call has a Nextcloud session of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TalkClient } from "../core/talkClient.mjs";
import { SERVER, fakeTalk } from "./lib/talk.mjs";

const TOKEN = "aB3dEf7H";

function client(sessionFetch = null) {
  return new TalkClient({ server: SERVER, user: "me", password: "app-password", sessionFetch });
}

test("a bad token or message id is refused before a request", async () => {
  const talk = fakeTalk();
  const c = client();
  const refused = [
    () => c.history("../../cloud/user", { limit: 1 }),
    () => c.newMessages("ab/cd", { since: 0, limit: 1 }),
    () => c.edit(TOKEN, "1/../2", "x"),
    () => c.deleteMessage(TOKEN, 0),
    () => c.react(TOKEN, 1.5, "👍", true),
    () => c.setFavorite("x?y=1", true),
    () => c.participants(""),
    () => c.history(TOKEN, { limit: 1, before: -1 }),
    () => c.post(TOKEN, { message: "x", referenceId: "r", replyTo: "2" }),
    () => c.search("../x", {}),
    () => c.callRequests("ab cd"),
  ];
  for (const call of refused) {
    await assert.rejects(async () => call(), /Refused/, String(call));
  }
  assert.equal(talk.requests.length, 0, "nothing sent");
});

test("a chat read never moves the read marker, the notifications or the user status", async () => {
  const talk = fakeTalk();
  const c = client();
  await c.history(TOKEN, { limit: 5 });
  await c.newMessages(TOKEN, { since: 3, limit: 5 });
  assert.equal(talk.requests.length, 2);
  for (const r of talk.requests) {
    assert.equal(r.query.setReadMarker, "0");
    assert.equal(r.query.markNotificationsAsRead, "0");
    assert.equal(r.query.noStatusUpdate, "1");
  }
});

test("each call has its own session cookies; other requests send none", async () => {
  const talk = fakeTalk();
  const seen = [];
  let n = 0;
  const sessionFetch = async (url, init) => {
    seen.push({ path: new URL(url).pathname, cookie: init.headers.Cookie || "" });
    return {
      status: 200,
      ok: true,
      statusText: "OK",
      headers: { get: () => null },
      setCookies: url.includes("/participants/active") ? [`nc_session_id=s${++n}; path=/`] : [],
      text: async () => JSON.stringify({ ocs: { data: {} } }),
    };
  };
  const c = client(sessionFetch);
  const first = c.callRequests(TOKEN);
  const second = c.callRequests(TOKEN);
  await first.joinRoom();
  await second.joinRoom();
  await first.joinCall({ flags: 3 });
  await second.signalingSettings();
  await c.rooms();
  assert.deepEqual(
    seen.map(s => s.cookie),
    ["", "", "nc_session_id=s1", "nc_session_id=s2"],
  );
  assert.equal(talk.requests.length, 1, "the room list: not a session request");
  first.clear();
  await first.leaveRoom();
  assert.equal(seen.at(-1).cookie, "", "after clear(): no cookie");
});
