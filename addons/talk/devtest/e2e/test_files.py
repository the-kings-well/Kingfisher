"""Files and pictures that you send: they show at once and the input card is free, no file name flashes before a
picture, and a picture stays when its message changes. The tests run after test_basics.py."""

import base64
import struct
import zlib

import pytest
from common import VIEW, open_chat
from lab import poll
from space import APP

ROOM = "GroupBet04"
DAV = "/remote.php/dav/files/me/Chat%20attachments"


def png(width, height, rgb):
    """A PNG picture of one colour, as base64."""

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = (b"\0" + bytes(rgb) * width) * height
    head = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
    return base64.b64encode(data).decode()


# Page script part: attach files, and a watch of the view: in each frame, does a file name show where a picture is?
FILES = (
    VIEW
    + """
const box = $("#input");
const attach = list => {
  const dt = new w.DataTransfer();
  for (const [name, b64, type] of list) {
    const bytes = b64 ? Uint8Array.from(atob(b64), c => c.charCodeAt(0)) : "x";
    dt.items.add(new w.File([bytes], name, { type }));
  }
  $("#filePicker").files = dt.files;
  $("#filePicker").dispatchEvent(new w.Event("change"));
};
const chips = () => $("#chips").children.length;
const pic = name => [...d.querySelectorAll("img.nctalk-media")].filter(i => i.alt === name).at(-1);
const drawn = i => !!i && i.complete && i.naturalWidth > 0;
const frame = () => new Promise(r => w.requestAnimationFrame(r));
const watch = name => {
  const seen = { names: [], broken: 0 };
  let on = true;
  (async () => {
    while (on) {
      const shown = d.getElementById("Chat").innerText;
      if (shown.includes(name)) seen.names.push(shown.slice(-80));
      seen.broken += [...d.querySelectorAll("img.nctalk-media")].filter(i => !i.getAttribute("src")).length;
      await frame();
    }
  })();
  return () => { on = false; return seen; };
};
"""
)


@pytest.fixture(autouse=True, scope="module")
def talk_page(tb):
    """The Talk page is open."""
    tb.open_space()


def slow(tb, method, path, ms):
    tb.session.server("/_test/slow", {"method": method, "path": path, "ms": ms})


def test_a_sent_picture_shows_at_once_and_the_card_is_free(tb):
    """The upload takes 1.5 s: the picture is in the conversation in a few frames, and a text that you type while it
    uploads stays in the box. The server's copy keeps the picture element, and the file name never shows."""
    open_chat(tb, ROOM)
    slow(tb, "PUT", DAV, 1500)
    r = tb.page(
        APP,
        FILES
        + """
const name = "Holiday.png";
attach([[name, args[0], "image/png"]]);
await poll(() => chips() === 1);
const stop = watch(name);
const c = app.session.conversation(args[1]);
const t0 = w.performance.now();
$("#send").click();
await poll(() => drawn(pic(name)), 5000);
const shownMs = w.performance.now() - t0;
const cardEmpty = !chips();
const img = pic(name);
const width = img.getBoundingClientRect().width;
const pending = c.pending.size;
box.focus();
w.document.execCommand("insertText", false, "typed meanwhile");
await poll(() => !c.pending.size && c.entries.at(-1).images?.[0]?.name === name, 8000);
await sleep(300);
const root = img.closest("[data-remote-id]");
return { shownMs, cardEmpty, pending, width, text: box.textContent.replace(/\\u200b/g, ""), same: pic(name) === img && img.isConnected,
  rid: root?.dataset.remoteId, id: String(c.entries.at(-1).id), width2: img.getBoundingClientRect().width, watch: stop() };""",
        png(560, 420, (30, 120, 200)),
        ROOM,
        timeout=30000,
    )
    assert r["shownMs"] < 200 and r["cardEmpty"] and r["pending"] == 1, r
    assert r["text"] == "typed meanwhile", "the text that you type during the upload stays"
    assert r["same"] and r["rid"] == r["id"], "the server's copy keeps the picture"
    assert r["width"] == r["width2"], "no jump"
    assert r["watch"] == {"names": [], "broken": 0}, r["watch"]
    tb.page(APP, FILES + "box.focus(); w.document.execCommand('selectAll'); w.document.execCommand('delete');")


def test_a_reaction_keeps_the_picture(tb):
    """A reaction draws the pills only: the picture element stays."""
    open_chat(tb, ROOM)
    r = tb.page(
        APP,
        FILES
        + """
const c = app.session.conversation(args[0]);
const entry = c.entries.filter(e => e.images?.length && e.id).at(-1);
const img = pic(entry.images[0].name);
const stop = watch(entry.images[0].name);
await c.react(entry.id, "👍", false);
await poll(() => img.closest(".bubble")?.querySelector(".nctalk-pill"), 5000);
return { same: img.isConnected && pic(entry.images[0].name) === img, pills: !!img.closest(".bubble")?.querySelector(".nctalk-pill"), watch: stop() };""",
        ROOM,
    )
    assert r["same"] and r["pills"], r
    assert r["watch"] == {"names": [], "broken": 0}, r["watch"]


def test_a_received_picture_loads_without_its_name(tb):
    """The preview takes 700 ms: its place is there at its size, without the file name, and nothing jumps."""
    open_chat(tb, "DmAlexx")
    slow(tb, "GET", "/index.php/core/preview", 700)
    params = {
        "file": {
            "type": "file",
            "id": "4711",
            "name": "Slow-one.png",
            "path": "Talk/Slow-one.png",
            "link": "https://127.0.0.1:8443/index.php/f/4711",
            "mimetype": "image/png",
            "size": 5000,
            "width": 400,
            "height": 400,
        }
    }
    tb.page(APP, FILES + "w.stopWatch = watch('Slow-one.png');")
    say = {"token": "DmAlexx", "message": "{file}", "actor": "alex", "messageParameters": params}
    tb.session.server("/_test/say_raw", say)
    waiting = tb.wait(
        APP,
        FILES
        + """
const b = d.querySelector(".nctalk-media-wait");
return b && { w: b.offsetWidth, h: b.offsetHeight, label: b.getAttribute("aria-label") };""",
    )
    assert waiting == {"w": 280, "h": 280, "label": "Slow-one.png"}, waiting
    assert tb.wait(APP, FILES + "return drawn(pic('Slow-one.png')) && !d.querySelector('.nctalk-media-wait');")
    assert tb.page(APP, FILES + "return w.stopWatch();") == {"names": [], "broken": 0}


def test_files_keep_their_order_and_a_failed_one_can_be_sent_again(tb):
    open_chat(tb, ROOM)
    fail = {"method": "POST", "path": "/ocs/v2.php/apps/files_sharing/api/v1/shares", "status": 500, "count": 1}
    tb.session.server("/_test/fail", fail)
    r = tb.page(
        APP,
        FILES
        + """
const c = app.session.conversation(args[1]);
attach([["one.png", args[0], "image/png"], ["two.txt", "", "text/plain"], ["three.png", args[0], "image/png"]]);
await poll(() => chips() === 3);
$("#send").click();
await poll(() => c.entries.at(-1).retry, 8000);
const line = c.entries.at(-1);
const ticks = c.entries.filter(e => e.pending).map(e => c.tickOf(e));
const error = line.text;
c.actionsFor(line).find(a => a.kind === "retry").run();
await poll(() => !c.pending.size, 8000);
return { ticks, error };""",
        png(40, 30, (200, 60, 60)),
        ROOM,
        timeout=30000,
    )
    assert r["ticks"] == ["failed"] * 3 and "Right-click this line to retry." in r["error"], r
    log = poll(lambda: [x for x in tb.session.requests() if x["m"] in ("PUT", "POST") and "files" in x["p"]], 5)
    puts = [x["p"].rsplit("/", 1)[1] for x in log if x["m"] == "PUT"]
    assert sorted(puts) == ["one.png", "three.png", "two.txt"], "each file is uploaded once"
    names = tb.page(
        APP,
        "return app.session.conversation(args[0]).entries.filter(e => e.id).slice(-3).map(e => e.params.file.name);",
        ROOM,
    )
    assert names == ["one.png", "two.txt", "three.png"]
