// GIFs and stickers from outside: nothing goes to GIPHY or Google before your consent; only the server's GIF proxy
// or GIPHY's media hosts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { office } from "./lib/office.mjs";
import { fakeTalk } from "./lib/talk.mjs";
import { googleStickersOn, notoStickerURL, notoStickers } from "../modules/talkStickers.sys.mjs";
import { giphyGifs, pickGifSource, serverGifs, serverTrending } from "../modules/talkGifs.sys.mjs";

const otherHosts = talk => talk.requests.filter(r => r.host);

test("stickers from Google: the list comes from the add-on; nothing loads before your consent", async () => {
  const talk = fakeTalk();
  const list = await notoStickers();
  assert.ok(list.length > 800);
  assert.equal(list[0].emoji, "😀");
  assert.ok(!googleStickersOn(), "off by default");
  await assert.rejects(notoStickerURL("1f600"), /off/);
  assert.deepEqual(otherHosts(talk), []);
});

test("the GIF source: the server, then GIPHY with your own key, else none", () => {
  assert.equal(pickGifSource(true, "k"), "server");
  assert.equal(pickGifSource(false, "k"), "giphy");
  assert.equal(pickGifSource(false, ""), "");
});

test("GIFs of the server: only the server's own proxy; trending through the private proxy", () => {
  const proxy = "/index.php/apps/integration_giphy/private/gif/direct/abc123/media1/200w.gif/cid1/rid1/g";
  const server = serverGifs(
    {
      isPaginated: true,
      cursor: 24,
      entries: [
        { title: "Cat", thumbnailUrl: `https://cloud.example${proxy}` },
        { title: "Elsewhere", thumbnailUrl: `https://evil.example${proxy}` },
        { title: "Other path", thumbnailUrl: "https://cloud.example/index.php/apps/files/x.gif" },
      ],
    },
    "https://cloud.example",
  );
  assert.deepEqual(
    server.items.map(i => [i.id, i.path]),
    [["abc123", proxy]],
  );
  assert.equal(server.next, 24);
  const publicPath = "/index.php/apps/integration_giphy/gif/direct/tr1/media2/200w.gif/cid1/rid1/g";
  const trending = serverGifs(
    { cursor: 10, entries: [{ title: "Popular", thumbnailUrl: `https://cloud.example${publicPath}` }] },
    "https://cloud.example",
    true,
  );
  assert.deepEqual(
    trending.items.map(i => i.path),
    ["/index.php/apps/integration_giphy/private/gif/direct/tr1/media2/200w.gif/cid1/rid1/g"],
    "the public link becomes the private one (with the login)",
  );
  assert.equal(trending.next, 10);
  const raw = serverTrending(
    [
      {
        id: "abc123",
        title: "Wave",
        images: { fixed_width: { url: "https://media3.giphy.com/media/abc123/200w.gif?cid=c1&rid=200w.gif&ct=g" } },
      },
      { id: "bad", title: "Elsewhere", images: { fixed_width: { url: "https://tracker.example/media/x/200w.gif" } } },
    ],
    "https://cloud.example",
    24,
  );
  assert.deepEqual(
    raw.items.map(i => i.path),
    ["/index.php/apps/integration_giphy/private/gif/direct/abc123/media3/200w.gif/c1/200w.gif/g"],
    "an older answer (GIPHY objects): the server's private proxy only",
  );
  assert.equal(raw.next, 26);
});

test("GIFs of GIPHY: only GIPHY's media hosts", () => {
  const giphy = giphyGifs(
    {
      pagination: { total_count: 50 },
      data: [
        { id: "g1", title: "Dog", images: { fixed_width: { url: "https://media2.giphy.com/media/g1/200w.gif" } } },
        { id: "g2", title: "Bad", images: { fixed_width: { url: "https://tracker.example/g2.gif" } } },
      ],
    },
    0,
  );
  assert.deepEqual(
    giphy.items.map(i => i.id),
    ["g1"],
  );
  assert.equal(giphy.next, 1);
});

test("GIPHY: no request before your consent", async () => {
  const { acc, talk } = await office({ options: { giphyKey: "k" } });
  await assert.rejects(acc.searchGifs("giphy", "cat"), /not enabled/);
  assert.deepEqual(otherHosts(talk), []);
});
