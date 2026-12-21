"""UI parity check of the Talk add-on in the test lab (fake server only): pictures and a layout record of fixed UI
states, and a comparison of two records.

Usage: python3 -I devtest/parity.py record [--ref REF] [--space]
       python3 -I devtest/parity.py compare BASE CANDIDATE [--tolerance 24] [--max-ratio 0.0005]

record: builds the add-on of the git ref (default: HEAD; "worktree": the working tree) and writes devtest/run/parity/<commit>/: one PNG for each
state (the window with its open popups), layout.json (size, position and computed colours of the key elements, and
the areas that change by themselves, for example videos) and meta.json. --space: the Space version (2.0) in
devtest/run/parity/<commit>-space/, with the states of the parts that it has (SPACE_STATES); the key elements have
the names of the 1.x keys, so that a comparison with a 1.x record shows the changes of the layout.
compare: BASE and CANDIDATE are git refs with a record, or the names of record folders. The pixel comparison runs in a headless Thunderbird (canvas);
the result is in devtest/run/parity/<candidate>/vs-<base>/: report.json and a difference picture for each state
(red: a pixel that differs more than the tolerance). With a Space record, a pixel may also match the pixel above or
below it: the page has other sub-pixel positions than Thunderbird's own chat tab. Record both refs on the same day: the day separators in the
chat use relative names. The exit code is 1 if a state differs.
Run it in the dev container, with no other lab on ports 2829 and 8443.
"""

import argparse
import base64
import json
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "e2e"))
import lab  # noqa: E402

OUT = os.path.join(lab.RUN, "parity")
WIDTH, HEIGHT = 1280, 800
CALL_SIZE = (1100, 650)
BENCH_ROOM = "GroupBench08"

# --- The states and their key elements: they know the add-on's UI. Change only this part when the UI moves. ---

# Key elements: name -> (document, selector). "main": the main window, "conv": the open conversation (positions in
# the main window), "call" and "ring": these windows. The record holds the first match and the number of matches.
KEYS = {
    "list": ("main", "#contactlistbox"),
    "list-section": ("main", "#conversationsGroup [nctalk-section]"),
    "list-item": ("main", "#contactlistbox richlistitem:not([nctalk-section])"),
    "list-item-selected": ("main", "#contactlistbox richlistitem[selected]"),
    "status-button": ("main", ".nctalk-status-btn"),
    "empty-screen": ("main", "#noConvScreen"),
    "kingfisher-perch": ("main", "#nctalk-perch"),
    "view": ("main", "chat-conversation[nctalk-view]:not([hidden])"),
    "conversation-header": ("main", "chat-conversation[nctalk-view]:not([hidden]) .conv-top"),
    "call-bar": ("main", "chat-conversation[nctalk-view]:not([hidden]) .nctalk-call-bar"),
    "composer": ("main", "chat-conversation[nctalk-view]:not([hidden]) .conv-bottom"),
    "composer-tools": ("main", "chat-conversation[nctalk-view]:not([hidden]) .nctalk-card-tools"),
    "format-row": ("main", "chat-conversation[nctalk-view]:not([hidden]) .nctalk-format"),
    "participants-pane": ("main", "#contextPane"),
    "pane-title": ("main", "#nctalk-pane-title"),
    "participants": ("main", "#nicklist"),
    "participant": ("main", "#nicklist richlistitem"),
    "meeting-card": ("main", "#nctalk-meeting"),
    "list-splitter": ("main", "#listSplitter"),
    "pane-splitter": ("main", "#contextSplitter"),
    "emoji-panel": ("main", "#nctalk-emoji-panel"),
    "picker-tab-selected": ("main", "#nctalk-emoji-panel .nctalk-mode[selected]"),
    "status-menu": ("main", "#nctalk-status-menu"),
    "chat-card": ("main", "#imTooltip"),
    "day": ("conv", ".nctalk-day"),
    "message": ("conv", "#Chat .msg"),
    "bubble": ("conv", "#Chat .bubble"),
    "bubble-own": ("conv", "#Chat .msg.outgoing .bubble"),
    "bubble-text": ("conv", "#Chat .bubble .text"),
    "nick": ("conv", "#Chat .nick"),
    "quote": ("conv", "#Chat .bubble .ib-msg-txt > i:first-child"),
    "code": ("conv", "#Chat pre"),
    "reaction": ("conv", "#Chat .nctalk-pill"),
    "thread-title": ("conv", "#Chat .bubble .ib-msg-txt > b:first-child"),
    "tick": ("conv", "#Chat .nctalk-tick"),
    "call-grid": ("call", "#grid"),
    "call-stage": ("call", "#grid > .tile.on-stage"),
    "call-rail": ("call", "#rail"),
    "call-tile": ("call", "#rail .tile"),
    "call-controls": ("call", "#controls"),
    "ring-name": ("ring", "#ring-name"),
    "ring-text": ("ring", "#ring-text"),
}

# Areas that change by themselves (left out of the pixel comparison): document, selector.
MASKS = [
    ("main", "#nctalk-meeting .nctalk-meeting-when"),  # "in 25 min"
    ("call", "video"),  # the fake camera is animated
    ("call", "#status"),  # the call time
    ("ring", "video"),
]

# The popups of the main window, painted into the picture at their place (-moz-element): Marionette's screenshot has
# no popups.
POPUPS = ["nctalk-emoji-panel", "nctalk-status-menu", "imTooltip"]

VIEW_READY = """
async function ready(token) {
  const view = await select(conv(token));
  const b = view.convBrowser;
  for (let i = 0; i < 200 && (b._messageDisplayPending || b.getPendingMessagesCount()); i++) await sleep(50);
  await b.contentDocument.fonts.ready;
  for (const img of b.contentDocument.images) if (!img.complete) await new Promise(r => { img.onload = img.onerror = r; });
  b.contentDocument.scrollingElement.scrollTop = 1e9;
  await sleep(600);
  await frames();
  return view;
}
const closePopups = () => { for (const id of POPUPS) { const p = doc.getElementById(id); if (p?.state === "open") p.hidePopup(); } };
"""

PICKER = """
const [mode] = args;
const view = await ready(BENCH);
closePopups();
view.querySelector('.nctalk-tool.emoji').click();
const panel = doc.getElementById("nctalk-emoji-panel");
for (let i = 0; i < 100 && panel.state !== "open"; i++) await sleep(20);
[...panel.querySelectorAll(".nctalk-mode")].find(b => b.textContent === mode).click();
await sleep(1500);
await doc.fonts.ready;
for (const img of panel.querySelectorAll("img")) if (!img.complete) await new Promise(r => { img.onload = img.onerror = r; });
await frames();
resolve(true);
"""

# name -> (window, setup script). The scripts run in this order; each starts from the state that the last one left.
STATES = [
    (
        "empty",
        "main",
        """
closePopups();
const list = doc.getElementById("contactlistbox");
await select(conv(BENCH));
const input = doc.querySelector("chat-conversation[nctalk-view]:not([hidden])").inputBox;
input.focus();
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const esc = new win.KeyboardEvent("", { key: "Escape", code: "Escape", keyCode: 27 });
tip.keydown(esc); tip.keyup(esc);
for (let i = 0; i < 50 && doc.getElementById("noConvScreen").hidden; i++) await sleep(50);
list.scrollTop = 0;
const bird = doc.querySelector("#nctalk-perch .nctalk-perch-bird");
for (let i = 0; i < 50 && bird && !bird.complete; i++) await sleep(50);
await sleep(300);
resolve(!doc.getElementById("noConvScreen").hidden);
""",
    ),
    (
        "list",
        "main",
        """
const list = doc.getElementById("contactlistbox");
list.scrollTop = 1e9;
await sleep(300);
resolve(true);
""",
    ),
    (
        "chat",
        "main",
        """
closePopups();
await ready(BENCH);
resolve(true);
""",
    ),
    (
        "composer",
        "main",
        """
const view = await ready(BENCH);
const input = view.inputBox;
input.focus();
input.value = "A draft with the format row";
input.dispatchEvent(new win.Event("input", { bubbles: true }));
const fmt = view.querySelector(".nctalk-tool.format");
if (!fmt.hasAttribute("selected")) fmt.click();
await sleep(400);
resolve(!view.querySelector(".nctalk-format").hidden);
""",
    ),
    ("picker-all", "main", PICKER),
    ("picker-emoji", "main", PICKER),
    ("picker-gifs", "main", PICKER),
    ("picker-stickers", "main", PICKER),
    (
        "status-menu",
        "main",
        """
closePopups();
const view = await ready(BENCH);
const input = view.inputBox;
const fmt = view.querySelector(".nctalk-tool.format");
if (fmt.hasAttribute("selected")) fmt.click();
input.value = "";
input.dispatchEvent(new win.Event("input", { bubbles: true }));
doc.querySelector(".nctalk-status-btn").click();
const menu = doc.getElementById("nctalk-status-menu");
for (let i = 0; i < 100 && menu.state !== "open"; i++) await sleep(20);
await sleep(300);
resolve(menu.state === "open");
""",
    ),
    (
        "chat-card",
        "main",
        """
closePopups();
await ready(BENCH);
const c = conv("GroupTeam1");
const tip = doc.getElementById("imTooltip");
const item = doc.getElementById("conversationsGroup").contactsById[ui(c).id];
item.scrollIntoView({ block: "center" });
const shown = new Promise(res => tip.addEventListener("popupshown", res, { once: true }));
const ev = new win.MouseEvent("mousemove", { bubbles: true });
item.dispatchEvent(ev);
tip.openPopup(item, "after_start", 0, 0, false, false, ev);
await Promise.race([shown, sleep(3000)]);
await sleep(500);
resolve(tip.state === "open");
""",
    ),
    (
        "participants",
        "main",
        """
closePopups();
doc.getElementById("contactlistbox").scrollTop = 0;
// The meeting of this state is new: no cached events (before step 4: acc._events).
if (acc.events) {
  const { EventService } = ChromeUtils.importESModule("resource://nctalk/core/talkEvents.mjs");
  acc.events = new EventService({ client: acc._client, signal: new AbortController().signal, live: () => true, log: acc.log });
} else acc._events?.clear();
await select(conv("GroupTeam1")); // the card loads when the conversation is selected
const view = await ready(BENCH);
const card = doc.getElementById("nctalk-meeting");
for (let i = 0; i < 100 && (!card || card.hidden); i++) await sleep(50);
await sleep(300);
resolve(!!card && !doc.getElementById("nctalk-meeting").hidden);
""",
    ),
]

# --- end of the states ---

# The Space version: key elements of the Talk page ("page") and of its message view ("view"), with the names of the
# 1.x keys. The areas of the window that differ by design: the tab of the page and the Kingfisher button.
SPACE_KEYS = {
    "list": ("page", "#list"),
    "list-section": ("page", ".section-head > .label"),
    "list-item": ("page", ".item:not([hidden])"),
    "list-item-selected": ("page", ".item.selected"),
    "empty-screen": ("page", "#noConvScreen"),
    "kingfisher-perch": ("page", "#perch"),
    "view": ("page", "#chat"),
    "call-bar": ("page", ".nctalk-call-bar"),
    "composer": ("page", "#composer > .card-box"),
    "composer-tools": ("page", "#composer > .nctalk-card-tools"),
    "format-row": ("page", "#composer > .nctalk-format"),
    "list-splitter": ("page", "#listSplitter"),
    "emoji-panel": ("page", "#nctalk-emoji-panel"),
    "picker-tab-selected": ("page", "#nctalk-emoji-panel .nctalk-mode[selected]"),
    "status-button": ("page", "#status"),
    "status-menu": ("page", "#statusMenu"),
    "chat-card": ("page", "#chatCard"),
    "participants-pane": ("page", "#pane"),
    "pane-title": ("page", "#paneTitle"),
    "participants": ("page", "#participants"),
    "participant": ("page", "#participants .participant"),
    "meeting-card": ("page", "#meeting"),
    "pane-splitter": ("page", "#paneSplitter"),
    "day": ("view", ".nctalk-day"),
    "message": ("view", "#Chat .msg"),
    "bubble": ("view", "#Chat .bubble"),
    "bubble-own": ("view", "#Chat .msg.outgoing .bubble"),
    "bubble-text": ("view", "#Chat .bubble .text"),
    "nick": ("view", "#Chat .nick"),
    "quote": ("view", "#Chat .bubble .ib-msg-txt > i:first-child"),
    "code": ("view", "#Chat pre"),
    "reaction": ("view", "#Chat .nctalk-pill"),
    "thread-title": ("view", "#Chat .bubble .ib-msg-txt > b:first-child"),
    "tick": ("view", "#Chat .nctalk-tick"),
}
SPACE_MASKS = [("main", "#tabmail-tabs .tabmail-tab[selected]"), ("main", "#spacesToolbar button.has-badge")]
# Areas of the Talk page that change by themselves, as MASKS.
SPACE_PAGE_MASKS = ["#meeting .meeting-when"]

# Runs in the Talk page (space.Space.page). args: the keys. Positions are in the page; record() adds the place of
# the page in the window.
SPACE_LAYOUT = """
const [keys] = args;
const frame = $("#view");
const docs = { page: w.document, view: frame.contentDocument };
const off = { page: [0, 0], view: [frame.getBoundingClientRect().left, frame.getBoundingClientRect().top] };
const round = x => Math.round(x * 10) / 10;
const layout = {};
for (const [name, [where, sel]] of Object.entries(keys)) {
  const d = docs[where];
  const all = [...d.querySelectorAll(sel)].filter(el => el.getBoundingClientRect().width > 0);
  if (!all.length || (where === "view" && frame.closest("[hidden]"))) continue;
  const el = all[0], cs = el.ownerDocument.defaultView.getComputedStyle(el), r = el.getBoundingClientRect();
  layout[name] = { count: all.length, x: round(r.left + off[where][0]), y: round(r.top + off[where][1]),
    w: round(r.width), h: round(r.height), color: cs.color, background: cs.backgroundColor,
    font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily.split(",")[0]}`, border: cs.borderTopColor,
    radius: cs.borderTopLeftRadius };
}
return layout;
"""

# The boxes of the elements of the Talk page that match the selectors (args[0]), in the page.
SPACE_PAGE_BOXES = """
return args[0].flatMap(sel => [...w.document.querySelectorAll(sel)].map(el => {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}));
"""

# The picker of the input card on a tab (MODE), as 1.x PICKER.
SPACE_PICKER = """
const panel = () => $("#nctalk-emoji-panel");
if (!panel() || panel().hidden) $("#emojiButton").click();
[...panel().querySelectorAll(".nctalk-mode")].find(b => b.textContent === "MODE").click();
await sleep(1500);
await w.document.fonts.ready;
for (const img of panel().querySelectorAll("img")) if (!img.complete) await new Promise(r => { img.onload = img.onerror = r; });
await sleep(100);
return !panel().hidden;
"""

# name -> page script, and the element that gets a real click before it (the focus of the page), or None. Each
# starts from the state that the last one left.
SPACE_STATES = [
    (
        "empty",
        """
// As in 1.x: Bench Room was open, Escape closed it.
const row = $(`.item[data-token="${args[0]}"]`);
row.scrollIntoView({ block: "nearest" });
row.click();
const view = $("#view").contentDocument;
await poll(() => view.querySelectorAll("#Chat .msg").length >= 50, 20000);
await sleep(2000); // the read marker
w.document.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await poll(() => !$("#noConvScreen").hidden);
// The avatars of the list: until no more come.
let count = -1;
for (let i = 0; i < 40; i++) {
  const now = w.document.querySelectorAll(".item .nctalk-avatar img").length;
  if (now === count) break;
  count = now;
  await sleep(500);
}
$("#list").scrollTop = 0;
const bird = $("#perch .perch-bird");
await poll(() => bird.complete);
await w.document.fonts.ready;
await sleep(300);
return !$("#noConvScreen").hidden;
""",
        None,
    ),
    (
        "list",
        """
$("#list").scrollTop = 1e9;
await sleep(300);
return true;
""",
        None,
    ),
    (
        "chat",
        """
const row = $(`.item[data-token="${args[0]}"]`);
row.scrollIntoView({ block: "nearest" });
row.click();
const view = $("#view").contentDocument;
await poll(() => view.querySelectorAll("#Chat .msg").length >= 50, 20000);
await view.fonts.ready;
for (const img of view.images) if (!img.complete) await new Promise(r => { img.onload = img.onerror = r; });
await sleep(600);
view.scrollingElement.scrollTop = 1e9;
await sleep(300);
return w.document.body.dataset.chat === args[0];
""",
        None,
    ),
    (
        "composer",
        """
w.document.execCommand("insertText", false, "A draft with the format row");
if (!$("#formatButton").hasAttribute("selected")) $("#formatButton").click();
await sleep(400);
return !$("#format").hidden && w.document.activeElement.id === "input";
""",
        "#input",
    ),
    *((f"picker-{m.lower()}", SPACE_PICKER.replace("MODE", m), None) for m in ("All", "Emoji", "GIFs", "Stickers")),
    (
        "status-menu",
        """
if (!$("#nctalk-emoji-panel")?.hidden) $("#emojiButton").click();
if ($("#formatButton").hasAttribute("selected")) $("#formatButton").click();
$("#input").textContent = "";
$("#input").dispatchEvent(new w.InputEvent("input", { bubbles: true }));
await poll(() => !$("#status").hidden);
$("#status").click();
await poll(() => $("#statusMenu"));
await sleep(300);
return !!$("#statusMenu");
""",
        None,
    ),
    (
        "chat-card",
        """
$("#list").dispatchEvent(new w.MouseEvent("mousedown", { bubbles: true })); // closes the status menu
const row = $('.item[data-token="GroupTeam1"]');
row.scrollIntoView({ block: "center" });
await sleep(100);
// The mouse rests on the row: the card comes under the pointer, at the place of the 1.x card (under the row).
const r = row.getBoundingClientRect();
row.dispatchEvent(new w.MouseEvent("mousemove", { bubbles: true, clientX: r.left, clientY: r.bottom - 20 }));
await poll(() => !$("#chatCard").hidden, 3000);
for (const img of $("#chatCard").querySelectorAll("img")) if (!img.complete) await new Promise(res => { img.onload = img.onerror = res; });
await sleep(500);
return !$("#chatCard").hidden;
""",
        None,
    ),
    (
        "participants",
        """
$("#list").dispatchEvent(new w.MouseEvent("mouseleave"));
const s = app.session;
// The meeting of this state is new: no cached events.
s.events = new s.events.constructor({ client: s.client, signal: new w.AbortController().signal, live: () => true, log: s.log });
$("#list").scrollTop = 0;
for (const token of ["GroupTeam1", args[0]]) {
  const row = $(`.item[data-token="${token}"]`);
  row.scrollIntoView({ block: "nearest" });
  row.click();
  await poll(() => w.document.body.dataset.chat === token);
}
$("#list").scrollTop = 0;
await poll(() => !$("#meeting").hidden, 10000);
const view = $("#view").contentDocument;
view.scrollingElement.scrollTop = 1e9;
await sleep(600);
return !$("#meeting").hidden;
""",
        None,
    ),
]


CAPTURE = """
const [kind, keys, masks, popups] = args;
const winOf = k => k === "main" ? win
  : [...Services.wm.getEnumerator(null)].find(w => w.location?.href.startsWith(`chrome://nctalkcall/content/${k}.html`) && !w.name.startsWith("alex-"));
const target = winOf(kind);
const view = doc.querySelector("chat-conversation[nctalk-view]:not([hidden])");
const browser = view?.convBrowser;
function docOf(where) {
  if (where === "conv") return browser?.contentDocument;
  return winOf(where)?.document;
}
function offsetOf(where) {
  if (where !== "conv" || !browser) return [0, 0];
  const r = browser.getBoundingClientRect();
  return [r.left, r.top];
}
const round = x => Math.round(x * 10) / 10;
function box(where, el) {
  const r = el.getBoundingClientRect(), [dx, dy] = offsetOf(where);
  return { x: round(r.left + dx), y: round(r.top + dy), w: round(r.width), h: round(r.height) };
}
// The documents of this picture: the main window and its conversation, or the call or ring window.
const mine = where => (kind === "main" ? where === "main" || where === "conv" : where === kind);
const layout = {};
for (const [name, [where, sel]] of Object.entries(keys)) {
  if (!mine(where)) continue;
  const d = docOf(where);
  const shown = el => el.getBoundingClientRect().width > 0 && (!("state" in el) || el.state === "open"); // popups: open
  const all = d ? [...d.querySelectorAll(sel)].filter(shown) : [];
  if (!all.length) continue;
  const el = all[0], cs = el.ownerDocument.defaultView.getComputedStyle(el);
  layout[name] = { count: all.length, ...box(where, el), color: cs.color, background: cs.backgroundColor,
    font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily.split(",")[0]}`, border: cs.borderTopColor, radius: cs.borderTopLeftRadius };
}
const maskRects = [];
for (const [where, sel] of masks) {
  if (!mine(where)) continue;
  const d = docOf(where);
  for (const el of d ? d.querySelectorAll(sel) : []) maskRects.push(box(where, el));
}
const divs = [];
if (kind === "main") {
  for (const id of popups) {
    const p = doc.getElementById(id);
    if (p?.state !== "open") continue;
    const r = p.getBoundingClientRect();
    const d = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    d.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${Math.ceil(r.width)}px;height:${Math.ceil(r.height)}px;z-index:2147483647;pointer-events:none;background:-moz-element(#${id}) no-repeat;`;
    doc.documentElement.append(d);
    divs.push(d);
  }
}
await new Promise(r => target.requestAnimationFrame(() => target.requestAnimationFrame(r)));
const bmp = await target.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "rgb(255,255,255)");
divs.forEach(d => d.remove());
const c = doc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
c.width = bmp.width; c.height = bmp.height;
c.getContext("2d").drawImage(bmp, 0, 0);
resolve({ png: c.toDataURL("image/png").split(",")[1], layout, masks: maskRects, size: [c.width, c.height] });
"""

# The pixel comparison of two pictures, in Thunderbird. args: the two PNGs (base64), the masks, the tolerance.
DIFF = """
const [a64, b64, masks, tol, shift] = args;
const doc = Services.wm.getMostRecentWindow(null).document;
async function pixels(b64) {
  const img = new doc.defaultView.Image();
  img.src = "data:image/png;base64," + b64;
  await img.decode();
  const c = doc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext("2d");
  g.drawImage(img, 0, 0);
  return { c, g, data: g.getImageData(0, 0, c.width, c.height) };
}
const A = await pixels(a64), B = await pixels(b64);
if (A.c.width !== B.c.width || A.c.height !== B.c.height) {
  return resolve({ sizeA: [A.c.width, A.c.height], sizeB: [B.c.width, B.c.height], ratio: 1 });
}
const w = A.c.width, h = A.c.height, a = A.data.data, b = B.data.data;
const masked = new Uint8Array(w * h);
for (const m of masks) {
  for (let y = Math.max(0, Math.floor(m.y)); y < Math.min(h, Math.ceil(m.y + m.h)); y++)
    for (let x = Math.max(0, Math.floor(m.x)); x < Math.min(w, Math.ceil(m.x + m.w)); x++) masked[y * w + x] = 1;
}
const out = A.g.createImageData(w, h), o = out.data;
let diff = 0, counted = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
for (let i = 0, p = 0; p < w * h; p++, i += 4) {
  const grey = (a[i] + a[i + 1] + a[i + 2]) / 3 * 0.35 + 166;
  o[i] = o[i + 1] = o[i + 2] = grey; o[i + 3] = 255;
  if (masked[p]) { o[i + 2] = 255; continue; }
  counted++;
  const off = j => Math.max(Math.abs(a[i] - b[j]), Math.abs(a[i + 1] - b[j + 1]), Math.abs(a[i + 2] - b[j + 2]));
  let d = off(i);
  // shift: a pixel may match the pixel above or below it (a layout with other sub-pixel positions).
  for (let s = 1; s <= shift && d > tol; s++) {
    if (p >= s * w) d = Math.min(d, off(i - 4 * s * w));
    if (p + s * w < w * h) d = Math.min(d, off(i + 4 * s * w));
  }
  if (d > tol) {
    diff++;
    o[i] = 230; o[i + 1] = 0; o[i + 2] = 0;
    const x = p % w, y = (p - x) / w;
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
}
A.g.putImageData(out, 0, 0);
resolve({ pixels: counted, diff, ratio: counted ? diff / counted : 0, area: diff ? [x0, y0, x1 - x0 + 1, y1 - y0 + 1] : null,
  png: A.c.toDataURL("image/png").split(",")[1] });
"""


def folder_of(ref):
    """The record folder of a git ref, or a folder in devtest/run/parity/ by its name (a kept copy of a record)."""
    if os.path.isfile(os.path.join(OUT, ref, "layout.json")):
        return os.path.join(OUT, ref)
    commit = lab.commit_of(ref)
    return os.path.join(OUT, commit if commit == lab.WORKTREE else commit[:7])


def save_png(path, b64):
    with open(path, "wb") as f:
        f.write(base64.b64decode(b64))


def capture(s, kind):
    return s.js(CAPTURE, kind, KEYS, MASKS, POPUPS)


# The call helpers of the e2e tests use the names of the current add-on. For an add-on before step 4 (no
# acc.calls), these names point to the old members, and ALEX_BEFORE_4 makes alex's call.
OLD_NAMES = """
if (!acc.calls) {
  acc.rooms = acc._rooms;
  acc.calls = { start: (t, o) => acc.startCall(t, o), isRinging: t => acc.isRinging(t) };
  resolve(true);
} else resolve(false);
"""

ALEX_BEFORE_4 = """
const [token, video] = args;
const { TalkApi } = ChromeUtils.importESModule("resource://nctalk/modules/talkApi.sys.mjs");
const fake = {
  _api: new TalkApi(acc._server, "alex", "test-password-not-real"),
  _server: acc._server,
  _rooms: new Map([[token, acc._rooms.get(token)]]),
  _callConfig: {},
  _myName: "Alex Example",
  _myId: "alex",
  LOG() {},
  _stopRing() {},
  _userAvatar: () => Promise.reject(new Error("no avatar in this test")),
  callAbilityFor: () => ({ start: true, join: true, audio: true, video: true, reason: "" }),
};
const s = new C.CallSession(fake, token, { video });
s.window = Services.ww.openWindow(null, "chrome://nctalkcall/content/call.html?session=" + s.id, "alex-" + s.id,
  "chrome,dialog=no,width=640,height=400", null);
resolve(s.id);
"""


def call_states(s):
    """A video call with "alex" in which alex shares the screen (the presenting layout), then the ring window."""
    import test_calls as calls  # the call helpers of the e2e tests (the second login "alex", the screen share)

    out = {}
    old = s.js(OLD_NAMES)
    dm = s.js(calls.CALL + "resolve(dm);")
    s.js(calls.CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    alex = s.js(calls.CALL + (ALEX_BEFORE_4 if old else calls.ALEX), dm, True)
    calls.wait_connected(s)
    s.js(calls.CALL + calls.SHARE_SCREEN, alex)
    calls.wait_for(
        s, 'resolve(callWindows().find(w => !w.name.startsWith("alex-")).document.querySelector(".tile.on-stage"));'
    )
    s.js(
        calls.CALL
        + """
const [width, height] = args;
const w = callWindows().find(x => !x.name.startsWith("alex-"));
w.resizeTo(width, height);
await sleep(1500);
resolve(true);
""",
        *CALL_SIZE,
    )
    out["call-presenting"] = capture(s, "call")
    print("call-presenting", flush=True)
    s.js(calls.CALL + calls.CLOSE_ALL)
    s.server("/_test/endcall", {"token": dm})
    s.server("/_test/push", {"raw": "notify_notification"})
    calls.wait_for(s, "resolve(!acc.rooms.get(dm).hasCall && !C.activeCall());")
    s.server("/_test/ring", {"token": dm, "actor": "alex"})
    calls.wait_for(s, calls.RINGING)
    time.sleep(1.5)
    out["ring"] = capture(s, "ring")
    print("ring", flush=True)
    s.js(calls.CALL + calls.CLOSE_ALL)
    return out


def record(ref):
    lab.ports_free()
    commit = lab.commit_of(ref)
    folder = folder_of(ref)
    work = os.path.join(OUT, "work")
    xpi = lab.build(os.path.join(work, "xpi"), ref=ref)
    profile = os.path.join(work, "profile")
    lab.make_profile(profile, xpi)
    with open(os.path.join(profile, "user.js"), "a") as f:
        f.write('user_pref("ui.caretBlinkTime", -1);\n')  # the caret is always drawn: the same pixels in each run
        f.write('user_pref("layout.testing.overlay-scrollbars.always-visible", true);\n')
    server = lab.FakeServer(os.path.join(work, "mockserver.log"), ["--bench", "--delay-ms", "20"])
    tb = None
    states = {}
    try:
        tb = lab.Thunderbird(profile)
        s = tb.session
        lab.connect(s)
        s.js(
            "const started = () => acc.sync?.started || !!acc._tickTimer;"
            " for (let i = 0; i < 1200 && !started(); i++) await sleep(100); resolve(true);",
            timeout=180000,
        )
        s.js(f"win.resizeTo({WIDTH}, {HEIGHT}); await sleep(800); resolve(true);")
        head = f"const POPUPS = {json.dumps(POPUPS)};\nconst BENCH = {json.dumps(BENCH_ROOM)};\n" + VIEW_READY
        for name, kind, script in STATES:
            if name == "participants":  # the next meeting of Bench Room
                event = {"start": int(time.time()) + 25 * 60, "summary": "Sprint review"}
                s.server("/_test/events", [{**event, "location": f"{lab.SERVER}/call/{BENCH_ROOM}"}])
            mode = {"picker-all": "All", "picker-emoji": "Emoji", "picker-gifs": "GIFs", "picker-stickers": "Stickers"}
            ok = s.js(head + script, *([mode[name]] if name in mode else []), timeout=120000)
            if not ok:
                raise RuntimeError(f"state {name}: the setup did not reach the state")
            states[name] = capture(s, kind)
            print(name, flush=True)
        states.update(call_states(s))
        version = s.m.js("resolve(Services.appinfo.version);")
    finally:
        if tb:
            tb.stop()
        server.stop()
    write_record(folder, states, {"ref": ref, "commit": commit, "thunderbird": version})


def record_space(ref):
    """The record of the Space version: the Talk page with the test account of the fake server."""
    from setup import trust_certificate
    from space import APP, OPTIONS, Space

    lab.ports_free()
    commit = lab.commit_of(ref)
    folder = folder_of(ref) + "-space"
    work = os.path.join(OUT, "work-space")
    shutil.rmtree(work, ignore_errors=True)
    xpi = lab.build(os.path.join(work, "xpi"), ref=ref, space=True)
    profile = os.path.join(work, "profile")
    lab.make_profile(profile, xpi)
    with open(os.path.join(profile, "user.js"), "a") as f:
        f.write('user_pref("ui.caretBlinkTime", -1);\n')
        f.write('user_pref("layout.testing.overlay-scrollbars.always-visible", true);\n')
    server = lab.FakeServer(os.path.join(work, "mockserver.log"), ["--bench", "--delay-ms", "20"])
    tb = None
    states = {}
    try:
        tb = lab.Thunderbird(profile)
        trust_certificate(tb.m)
        sp = Space(tb.session)
        sp.close_first_run_dialog()
        sp.wait_page(OPTIONS)
        if not sp.setup_account("me", "test-password-not-real", lab.SERVER):
            raise RuntimeError("the test account did not connect")
        sp.close_tab(OPTIONS)
        sp.chrome(f"win.resizeTo({WIDTH}, {HEIGHT}); await sleep(800); resolve(true);")
        sp.open_space()
        for name, script, click in SPACE_STATES:
            if name == "participants":  # the next meeting of Bench Room, as in record()
                event = {"start": int(time.time()) + 25 * 60, "summary": "Sprint review"}
                sp.session.server("/_test/events", [{**event, "location": f"{lab.SERVER}/call/{BENCH_ROOM}"}])
            if click:
                sp.click(APP, click)
            if not sp.page(APP, script, BENCH_ROOM, timeout=60000):
                raise RuntimeError(f"state {name}: the setup did not reach the state")
            st = sp.chrome(CAPTURE, "main", {}, SPACE_MASKS, [])
            page = sp.chrome("const r = tabOf(args[0]).browser.getBoundingClientRect(); resolve([r.left, r.top]);", APP)
            for key, box in sp.page(APP, SPACE_LAYOUT, SPACE_KEYS).items():
                box["x"], box["y"] = round(box["x"] + page[0], 1), round(box["y"] + page[1], 1)
                st["layout"][key] = box
            for box in sp.page(APP, SPACE_PAGE_BOXES, SPACE_PAGE_MASKS):
                st["masks"].append({**box, "x": box["x"] + page[0], "y": box["y"] + page[1]})
            states[name] = st
            print(name, flush=True)
        version = sp.m.js("resolve(Services.appinfo.version);")
    finally:
        if tb:
            tb.stop()
        server.stop()
    write_record(folder, states, {"ref": ref, "commit": commit, "space": True, "thunderbird": version})


def write_record(folder, states, meta):
    os.makedirs(folder, exist_ok=True)
    layout = {}
    for name, st in states.items():
        save_png(os.path.join(folder, name + ".png"), st["png"])
        layout[name] = {"size": st["size"], "masks": st["masks"], "keys": st["layout"]}
    with open(os.path.join(folder, "layout.json"), "w") as f:
        json.dump(layout, f, indent=1, ensure_ascii=False)
    meta["date"] = time.strftime("%Y-%m-%d", time.gmtime())
    with open(os.path.join(folder, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1)
    print(folder)


def layout_changes(a, b):
    """Key elements that are new, gone, moved or resized by more than 1 px, or have other colours or fonts."""
    out = {}
    for name in sorted(set(a) | set(b)):
        x, y = a.get(name), b.get(name)
        if x is None or y is None:
            out[name] = "only in base" if y is None else "only in candidate"
            continue
        moved = {k: [x[k], y[k]] for k in ("x", "y", "w", "h") if abs(x[k] - y[k]) > 1}
        style = {k: [x[k], y[k]] for k in ("color", "background", "font", "border", "radius", "count") if x[k] != y[k]}
        if moved or style:
            out[name] = {**moved, **style}
    return out


def compare(base, cand, tolerance, max_ratio):
    a_dir, b_dir = folder_of(base), folder_of(cand)
    for d, ref in ((a_dir, base), (b_dir, cand)):
        if not os.path.exists(os.path.join(d, "layout.json")):
            raise SystemExit(f"no record of {ref}: run parity.py record --ref {ref}")
    with open(os.path.join(a_dir, "layout.json")) as f:
        la = json.load(f)
    with open(os.path.join(b_dir, "layout.json")) as f:
        lb = json.load(f)
    metas = []
    for d in (a_dir, b_dir):
        with open(os.path.join(d, "meta.json")) as f:
            metas.append(json.load(f))
    if metas[0]["date"] != metas[1]["date"]:
        print(f"warning: the records are of different days ({metas[0]['date']}, {metas[1]['date']})")
    out_dir = os.path.join(b_dir, "vs-" + os.path.basename(a_dir))
    os.makedirs(out_dir, exist_ok=True)
    lab.ports_free()
    profile = os.path.join(OUT, "work", "compare-profile")
    os.makedirs(OUT, exist_ok=True)
    shutil.rmtree(profile, ignore_errors=True)
    os.makedirs(profile)
    shutil.copy(os.path.join(lab.DEVTEST, "user.js"), profile)
    tb = lab.Thunderbird(profile)
    report = {"base": metas[0], "candidate": metas[1], "tolerance": tolerance, "maxRatio": max_ratio, "states": {}}
    failed = []
    try:
        # A Space record has only the states of the parts that the Space version has.
        partial = metas[0].get("space") or metas[1].get("space")
        names = sorted(set(la) & set(lb)) if partial else sorted(set(la) | set(lb))
        for name in names:
            if name not in la or name not in lb:
                report["states"][name] = {"result": "only in " + ("candidate" if name in lb else "base")}
                failed.append(name)
                continue
            with open(os.path.join(a_dir, name + ".png"), "rb") as f:
                a64 = base64.b64encode(f.read()).decode()
            with open(os.path.join(b_dir, name + ".png"), "rb") as f:
                b64 = base64.b64encode(f.read()).decode()
            masks = la[name]["masks"] + lb[name]["masks"]
            r = tb.m.js(DIFF, a64, b64, masks, tolerance, 1 if partial else 0, timeout=120000)
            if r.get("png"):
                save_png(os.path.join(out_dir, name + ".png"), r.pop("png"))
            r["layout"] = layout_changes(la[name]["keys"], lb[name]["keys"])
            r["result"] = "same" if r["ratio"] <= max_ratio else "different"
            report["states"][name] = r
            if r["result"] != "same":
                failed.append(name)
            print(
                f"{name:16} {r['result']:9} {r['ratio'] * 100:.3f} % of the pixels, {len(r['layout'])} layout changes"
            )
    finally:
        tb.stop()
    with open(os.path.join(out_dir, "report.json"), "w") as f:
        json.dump(report, f, indent=1, ensure_ascii=False)
    print(os.path.join(out_dir, "report.json"))
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    rec = sub.add_parser("record")
    rec.add_argument("--ref", default="HEAD")
    rec.add_argument("--space", action="store_true", help="the Space version (2.0)")
    cmp_ = sub.add_parser("compare")
    cmp_.add_argument("base")
    cmp_.add_argument("candidate")
    cmp_.add_argument("--tolerance", type=int, default=24, help="the largest colour difference of a same pixel")
    cmp_.add_argument("--max-ratio", type=float, default=0.0005, help="the largest part of different pixels")
    a = ap.parse_args()
    if a.cmd == "record":
        (record_space if a.space else record)(a.ref)
        return 0
    return compare(a.base, a.candidate, a.tolerance, a.max_ratio)


if __name__ == "__main__":
    sys.exit(main())
