// The Talk client (talkApi): only https to the configured server, only allowed paths and WebDAV requests, no
// redirects, no cookies, size limits, and the connections for background requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SERVER, fakeTalk } from "./lib/talk.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { TalkApi, davPath, isUserAvatarPath, normalizeServer, readAtMost, userAvatarPath } from "../core/talkApi.mjs";

const refusedAll = async (calls, talk) => {
  const before = talk.requests.length;
  let refused = 0;
  for (const call of calls) {
    await call().catch(() => refused++);
  }
  return { refused, requests: talk.requests.length - before };
};

test("the server address: https only, no login part, no query, the path kept", () => {
  assert.equal(normalizeServer("http://cloud.example"), "");
  assert.equal(normalizeServer("cloud.example"), "https://cloud.example");
  assert.equal(normalizeServer("https://cloud.example@evil.example"), "");
  assert.equal(normalizeServer("https://cloud.example/?x=1"), "");
  assert.equal(normalizeServer("https://example.org/nextcloud/"), "https://example.org/nextcloud");
  assert.throws(() => new TalkApi("http://x", "u", "p"), "no client for a plain http server");
});

test("OCS requests: bad paths are refused before any request; no redirects, no cookies", async () => {
  const talk = fakeTalk();
  const api = new TalkApi(SERVER, "u", "p");
  await api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room");
  const bad = ["//evil.example/ocs/x", "/ocs/../../x", "/ocs/x?y=1", "/other", "@evil.example/ocs/x"];
  const r = await refusedAll(
    bad.map(p => () => api.ocs("GET", p)),
    talk,
  );
  assert.deepEqual(r, { refused: bad.length, requests: 0 });
  assert.ok(
    talk.requests.every(x => !x.host),
    "only the server",
  );
  assert.ok(talk.requests.every(x => x.redirect === "error" && x.credentials === "omit"));
});

test("downloads: only your files, previews, avatars and the GIF proxy of your server, with a size limit", async () => {
  const talk = fakeTalk();
  talk.files.set("/remote.php/dav/files/me/Talk/GIFs/stickers/noto/1f600.gif", {
    bytes: new Uint8Array([1, 2, 3]),
    type: "image/gif",
  });
  const api = new TalkApi(SERVER, "u", "p");
  const got = await api.fetchFile(davPath("me", "Talk/GIFs/stickers/noto/1f600.gif"));
  assert.equal(got.type, "image/gif");
  const [first] = talk.requests;
  assert.equal(first.path, "/remote.php/dav/files/me/Talk/GIFs/stickers/noto/1f600.gif");
  assert.ok(first.redirect === "error" && first.credentials === "omit" && first.headers.Authorization);
  await api.fetchFile("/index.php/core/preview", { query: { fileId: 42, x: 480 } });
  assert.deepEqual(talk.requests[1].query, { fileId: "42", x: "480" }, "a preview by file id");
  await api.fetchFile("/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/avatar");
  assert.equal(talk.requests.length, 3, "a room avatar");
  const bad = [
    "/ocs/v2.php/x",
    "//evil.example/remote.php/dav/files/me/a",
    "/remote.php/dav/files/me/../../x",
    "/remote.php/dav/files/me/%2e%2e/x",
    "/remote.php/dav/files/me/a?x=1",
    "/remote.php/dav/files/me/a#x",
    "/remote.php/dav/files\\me",
    "https://evil.example/remote.php/dav/files/me/a",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7k/../../x/avatar",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm-7k/avatar",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/avatar/dark/x",
    "/ocs/v2.php/apps/spreed/api/v1/room/Rm7kQ2xZ/participants",
  ];
  const r = await refusedAll(
    bad.map(p => () => api.fetchFile(p)),
    talk,
  );
  assert.deepEqual(r, { refused: bad.length, requests: 0 });
  await assert.rejects(api.fetchFile(davPath("me", "Talk/GIFs/stickers/noto/1f600.gif"), { maxBytes: 2 }), /too large/);
});

test("a body without a length stops at the limit: the rest is not downloaded", async () => {
  let pulled = 0;
  const endless = () =>
    new ReadableStream({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1000));
      },
    });
  assert.equal(await readAtMost(new Response(endless()), 5000), null);
  assert.ok(pulled < 10, `${pulled} chunks`);
  assert.equal(await readAtMost(new Response("x", { headers: { "Content-Length": "9999" } }), 5000), null);
  assert.deepEqual(await readAtMost(new Response(new Uint8Array([1, 2, 3])), 3), new Uint8Array([1, 2, 3]));
  assert.equal((await readAtMost(new Response(null), 3)).length, 0);
});

test("file paths: no .. and no empty path; each part encoded", () => {
  for (const bad of ["../x.gif", "a/../../b", "", "./"]) {
    assert.throws(() => davPath("me", bad), bad);
  }
  assert.equal(davPath("me x", "Talk/GIFs/a b#.gif"), "/remote.php/dav/files/me%20x/Talk/GIFs/a%20b%23.gif");
});

test("user avatar paths: plain ids only", () => {
  assert.equal(userAvatarPath("anna.b@x"), "/index.php/avatar/anna.b%40x/64");
  assert.ok(isUserAvatarPath(userAvatarPath("anna.b@x")));
  for (const bad of [
    "/index.php/avatar/..%2F..%2Fx/64",
    "/index.php/avatar/a/b/64",
    "/index.php/avatar/%2e%2e/64",
    "/index.php/avatar/a/128",
  ]) {
    assert.ok(!isUserAvatarPath(bad), bad);
  }
});

test("WebDAV for attachments: PUT never overwrites; other methods, paths and the Talk folder are refused", async () => {
  const talk = fakeTalk();
  const api = new TalkApi(SERVER, "u", "p");
  const root = "/remote.php/dav/files/me/Chat%20attachments";
  await api.dav("PUT", `${root}/a.txt`, root, { body: new Uint8Array([1]) });
  const [put] = talk.requests;
  assert.equal(put.method, "PUT");
  assert.equal(put.path, `${root}/a.txt`);
  assert.equal(put.headers["If-None-Match"], "*");
  assert.ok(put.redirect === "error" && put.credentials === "omit");
  await api.dav("PROPFIND", "/remote.php/dav/files/me", root, { body: "x" });
  assert.equal(talk.requests[1].headers.Depth, "0", "a parent folder for the privacy check");
  const tries = [
    ["DELETE", `${root}/a.txt`, root],
    ["PUT", "/remote.php/dav/files/me/Other/a.txt", root],
    ["PUT", `${root}/../Other/a.txt`, root],
    ["PUT", `${root}/%2e%2e/a.txt`, root],
    ["MKCOL", "/remote.php/dav/files/me", root],
    ["PUT", "/remote.php/dav/files/me/Talk/a.txt", "/remote.php/dav/files/me/Talk"],
    ["PUT", "/remote.php/dav/files/me/talk/x/a.txt", "/remote.php/dav/files/me/talk/x"],
    ["PROPFIND", "/remote.php/dav/files/me/Other", root],
    ["PUT", `${root}/a.txt?x=1`, root],
  ];
  const r = await refusedAll(
    tries.map(
      ([m, p, root2]) =>
        () =>
          api.dav(m, p, root2, {}),
    ),
    talk,
  );
  assert.deepEqual(r, { refused: tries.length, requests: 0 });
});

test("WebDAV for custom emoji: only the list of the folder and files directly in it", async () => {
  const talk = fakeTalk();
  const api = new TalkApi(SERVER, "me", "pw");
  const root = "/remote.php/dav/files/me/Team/Emoji";
  const tries = [
    ["PROPFIND", `${root}/sub`, root],
    ["PUT", `${root}/sub/x.png`, root],
    ["PUT", `${root}/x.exe`, root],
    ["DELETE", `${root}/../Documents/a.png`, root],
    ["MKCOL", `${root}/new`, root],
    ["PROPFIND", "/remote.php/dav/files/me", "/remote.php/dav/files/me"],
  ];
  for (const [m, p, r] of tries) {
    await assert.rejects(api.emojiDav(m, p, r), /^Error: Refused/, `${m} ${p}`);
  }
  assert.equal(talk.requests.length, 0);
});

test("background requests share 3 connections; a request for the open chat does not wait", async () => {
  const talk = fakeTalk();
  const release = [];
  talk.route("GET", /./, () => new Promise(r => release.push(r)).then(() => undefined));
  const api = new TalkApi(SERVER, "me", "pw");
  const bg = Array.from({ length: 5 }, () =>
    api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room", { background: true }),
  );
  const fg = api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v1/chat/Abcd1234");
  await settle();
  assert.equal(talk.open, 4, "3 in the background and the open chat");
  assert.equal(talk.requests.filter(r => r.path.includes("/chat/")).length, 1, "the open chat goes at once");
  while (release.length) {
    release.shift()();
    await settle();
  }
  await Promise.all([...bg, fg]);
  assert.equal(talk.peak(), 4, "never more than 3 + 1");
  assert.equal(api.open, 0);
});

test("a request without an answer ends after the time limit and gives its connection back", async () => {
  fakeTalk();
  globalThis.fetch = (url, { signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  const api = new TalkApi(SERVER, "me", "pw", { timers: clock });
  const failed = [];
  const ask = opts =>
    api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room", opts).catch(e => failed.push(e.kind || e.name));
  Array.from({ length: 3 }, () => ask({ background: true }));
  const waits = ask({ background: true });
  ask({ limit: 90000 });
  await clock.advance(60000);
  assert.deepEqual(failed, ["network", "network", "network"]);
  assert.equal(api.open, 2, "the request that waited started, the long poll goes on");
  await clock.advance(60000);
  await waits;
  assert.deepEqual([failed.length, api.open], [5, 0]);
  const ctl = new AbortController();
  const stopped = ask({ signal: ctl.signal });
  ctl.abort();
  await stopped;
  assert.equal(failed.at(-1), "AbortError", "a stop by the caller is no network error");
  assert.deepEqual(clock.pending(), []);
});

test("a background request keeps its connection until its body is there", async () => {
  fakeTalk();
  const bodies = [];
  globalThis.fetch = async () =>
    new Response(new ReadableStream({ start: c => bodies.push(c) }), { headers: { "Content-Type": "image/png" } });
  const api = new TalkApi(SERVER, "me", "pw", { timers: clock });
  const all = Array.from({ length: 4 }, () => api.fetchFile("/index.php/avatar/x/64", { background: true }));
  await settle();
  assert.equal(bodies.length, 3);
  bodies[0].enqueue(new Uint8Array(2));
  bodies[0].close();
  await settle();
  assert.equal(bodies.length, 4);
  bodies.slice(1).forEach(c => c.close());
  assert.equal((await Promise.all(all))[0].bytes.length, 2);
});
