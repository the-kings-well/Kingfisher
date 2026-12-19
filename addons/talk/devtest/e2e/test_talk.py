"""Regression tests in a real (headless) Thunderbird against the fake Talk server. They run in file order and share
one Thunderbird; each test uses its own conversations."""

import hashlib
import json
import os
import re
import time
import zipfile

from conftest import ADDON_ID, RUN, SERVER

LIST = """
const L = ChromeUtils.importESModule("resource://nctalk/modules/talkUiList.sys.mjs");
const rows = () => [...doc.getElementById("conversationsGroup").contacts].map(e => e.conv)
  .map(u => ({ u, k: L.sortKey(u) })).filter(x => !x.k.thread);
const tokensOf = rank => rows().filter(x => x.k.rank === rank && x.k.pin).map(x => x.u.target.token);
"""


def test_connect_and_sections(tb):
    r = tb.js("""
const heads = [...doc.getElementById("conversationsGroup").contacts].map(e => e.getAttribute("nctalk-section")).filter(Boolean);
resolve({ connected: acc.connected, heads });""")
    assert r["connected"]
    assert any("Direct messages" in h for h in r["heads"]), r["heads"]
    assert any("Groups" in h for h in r["heads"]), r["heads"]


def test_first_open_shows_history_in_talk_style_at_the_bottom(tb):
    r = tb.js("""
const v = await openChat("GroupFin02");
const b = v.convBrowser;
const d = b.contentDocument, s = d.scrollingElement;
await poll(() => [...d.images].every(i => i.complete)); // pictures load and must not move the view
await framesOf(d.defaultView);
resolve({ bubbles: d.querySelectorAll(".bubble").length, theme: b._theme?.name,
  atBottom: s.scrollTop + s.clientHeight >= s.scrollHeight - 8 });""")
    assert r["bubbles"] >= 50, r
    assert r["theme"] == "nctalkstyle", r
    assert r["atBottom"], r


def test_picture_opens_in_the_chat_window(tb):
    r = tb.js("""
const v = await select(conv("GroupFin02"));
const d = v.convBrowser.contentDocument, w = v.convBrowser.contentWindow;
const img = [...d.querySelectorAll("img.nctalk-media")].pop();
img.click();
const box = await poll(() => d.getElementById("nctalk-viewer"), 3000);
const buttons = box ? [...box.querySelectorAll("button")].map(b => b.textContent) : [];
w.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
await poll(() => !d.getElementById("nctalk-viewer"), 2000);
resolve({ opened: !!box, buttons, closed: !d.getElementById("nctalk-viewer") });""")
    assert r["opened"] and "Open in Nextcloud" in r["buttons"], r
    assert r["closed"], r
    big = tb.wait_request(lambda x: x["p"] == "/index.php/core/preview" and x["q"].get("x") == "2048")
    assert big, "the viewer asks for the large preview"


def test_mention_a_person_with_the_at_list(tb):
    r = tb.js("""
const c = conv("GroupTeam1");
const v = await openChat(c);
const input = v.inputBox;
const box = v._nctalkCard.box;
const list = v.querySelector(".nctalk-mention-list");
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const type = (text, more = false) => {
  if (!more) input.value = "";
  input.focus();
  tip.commitCompositionWith(text);
};
const key = k => box.dispatchEvent(new win.KeyboardEvent("keypress", { key: k, bubbles: true, cancelable: true }));
const names = () => [...list.querySelectorAll(".nctalk-mention-name")].map(n => n.textContent);
const shown = async (ok = n => n.length) => {
  for (let i = 0; i < 40; i++) {
    await sleep(50);
    if (!list.hidden && ok(names())) break;
  }
  return names();
};
type("@");
const all = await shown(n => n.length > 3);
type("Hi @al");
const right = names(); // at once (before the server answers): no older suggestion stays
const matched = await shown(n => n[0] === "Alex Example");
const sentBefore = c.pending.size;
key("Enter"); // picks: does not send
const afterPick = { value: input.value, open: !list.hidden, sending: c.pending.size !== sentBefore,
  unit: box.querySelector("[data-mention]")?.textContent };
type("please look", true);
[...v.querySelectorAll(".nctalk-tool.send")].find(b => b.checkVisibility()).click();
const d = v.convBrowser.contentDocument;
let bubble = "";
for (let i = 0; i < 40 && !bubble.includes("please look"); i++) {
  await sleep(100);
  bubble = [...d.querySelectorAll(".bubble .text")].pop()?.innerHTML || "";
}
type("@");
await shown();
box.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
resolve({ all, right, names: matched, afterPick, bubble, closed: list.hidden });""")
    assert r["all"][0] == "Project Team" and "Alex Example" in r["all"], r
    # "@al": Alex first; everyone ("all" starts with "al", as in Talk) after the people
    assert r["names"] == ["Alex Example", "Project Team"] and r["right"][0] == "Alex Example", r
    assert r["afterPick"] == {"value": "Hi @Alex Example", "open": False, "sending": False, "unit": "@Alex Example"}, r
    assert "<b>@Alex Example</b>" in r["bubble"], r
    assert r["closed"], "Escape closes the list"
    sent = tb.server("/_test/mentions")[-1]
    assert sent["message"] == "Hi {mention-user1} please look", sent
    assert sent["params"]["mention-user1"]["id"] == "alex", sent


def test_paste_a_picture_and_drop_a_file_into_the_card(tb):
    """A pasted picture and a dropped file become chips; Send uploads and shares them."""
    start = len(tb.requests())
    r = tb.js(f"""
const c = conv("GroupBet04");
const v = await openChat(c);
const input = v.inputBox;
const card = v._nctalkCard;
const bytes = Uint8Array.from(atob("{GIF_B64}"), ch => ch.charCodeAt(0));
const chips = () => [...card.chips.children].map(x => x.querySelector("img") ? "img:" + x.title : x.textContent);
// Paste. Gecko gives a script-made paste event no clipboard: the test hands the add-on's paste handler one.
const {{ pasteFiles }} = ChromeUtils.importESModule("resource://nctalk/modules/talkUiDrop.sys.mjs");
const paste = dt => {{
  const e = {{ clipboardData: dt, taken: false, preventDefault() {{ this.taken = true; }} }};
  pasteFiles(v, e);
  return e.taken;
}};
let dt = new win.DataTransfer();
dt.items.add(new win.File([bytes], "image.gif", {{ type: "image/gif" }}));
input.focus();
const pasteTaken = paste(dt);
await poll(() => chips().some(x => x.startsWith("img:")), 3000);
const pasted = chips();
// Text in the clipboard: a normal paste of the text
dt = new win.DataTransfer();
dt.setData("text/plain", "words");
dt.items.add(new win.File([bytes], "image.gif", {{ type: "image/gif" }}));
const textTaken = paste(dt);
// Drop on the messages
const d = v.convBrowser.contentDocument;
dt = new win.DataTransfer();
dt.items.add(new win.File(["some notes"], "notes.txt", {{ type: "text/plain" }}));
const over = new win.DragEvent("dragover", {{ dataTransfer: dt, bubbles: true, cancelable: true }});
d.body.dispatchEvent(over);
const marked = v.hasAttribute("nctalk-drop");
d.body.dispatchEvent(new win.DragEvent("drop", {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
const dropped = chips();
input.value = "see these";
[...v.querySelectorAll(".nctalk-tool.send")].find(b => b.checkVisibility()).click();
await poll(() => !chips().length, 6000); // files: the card keeps them until they are sent
let img = null;
for (let i = 0; i < 60 && !img; i++) {{
  await sleep(200);
  img = [...d.querySelectorAll("img")].find(x => /Pasted/.test(x.closest("[data-remote-id]")?.textContent || "") || (x.getAttribute("src") || "").includes("nctalkmedia"));
}}
resolve({{ pasted, pasteTaken, textTaken, marked,
  unmarked: !v.hasAttribute("nctalk-drop"), dropped, left: chips().length, shown: !!img }});""")
    assert r["pasted"] and r["pasted"][0].startswith("img:Pasted image ") and r["pasted"][0].endswith(".gif"), r
    assert r["pasteTaken"] and not r["textTaken"], "a picture is taken from the clipboard; text goes in as text"
    assert r["marked"] and r["unmarked"], r
    assert len(r["dropped"]) == 2 and "notes.txt" in r["dropped"][1], r
    assert r["left"] == 0, "the card is empty once they are sent"
    log = tb.requests()[start:]
    puts = [x["p"] for x in log if x["m"] == "PUT"]
    assert any("Pasted%20image" in p or "Pasted image" in p for p in puts) and any("notes.txt" in p for p in puts), puts
    assert len([x for x in log if x["m"] == "POST" and x["p"].endswith("/shares")]) == 2, "both shared"
    assert r["shown"], "the pasted picture shows in the chat"


def test_a_received_pdf_shows_alone_and_with_a_caption(tb):
    """A file that is not a picture shows as a link to the file, with and without a caption."""

    def pdf(fid, name):
        link = f"{SERVER}/index.php/f/{fid}"
        return {"type": "file", "id": fid, "name": name, "path": "Talk/" + name, "link": link,
                "mimetype": "application/pdf", "size": 48000, "preview-available": "yes"}  # fmt: skip

    for text, fid, name in [("{file}", "41001", "Report alone.pdf"), ("Here is the report", "41002", "Report.pdf")]:
        params = {"file": pdf(fid, name)}
        tb.server(
            "/_test/say_raw", {"token": "GroupZed05", "actor": "alex", "message": text, "messageParameters": params}
        )
    r = tb.js("""
const v = await select(conv("GroupZed05"));
const d = v.convBrowser.contentDocument;
const link = fid => d.querySelector(`a[href$="/index.php/f/${fid}"]`);
await poll(() => link("41001") && link("41002"), 10000);
const shown = fid => ({ name: link(fid)?.textContent, message: link(fid)?.closest("[data-remote-id]")?.textContent || "" });
resolve({ alone: shown("41001"), caption: shown("41002") });""")
    assert r["alone"]["name"] == "Report alone.pdf", r
    assert r["caption"]["name"] == "Report.pdf" and "Here is the report" in r["caption"]["message"], r


EDIT = """
let [token, text, change] = args;
const c = token === "DM" ? convs().find(x => x.room?.type === 1 && x.room?.name === "alex") : conv(token);
const v = await openChat(c);
const input = v.inputBox;
const banner = () => v.querySelector(".nctalk-reply-banner:not([hidden])")?.textContent || "";
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const key = k => {
  const e = new win.KeyboardEvent("", { key: k, code: k, keyCode: { Enter: 13, Escape: 27 }[k] });
  tip.keydown(e);
  tip.keyup(e);
};
v.sendMsg(text);
let id = 0;
for (let i = 0; i < 50 && !id; i++) {
  await sleep(100);
  id = [...c.cache.entries()].reverse().find(([k, e]) => e.props._own && e.raw.includes(text.split(" ")[0]))?.[0] || 0;
}
const edit = () => c.actionsFor({ _talkId: id }).find(a => a.kind === "edit");
input.focus();
input.value = "half-typed draft";
// Escape cancels: the draft comes back
edit().run();
await poll(() => banner());
const shown = { value: input.value, banner: banner() };
key("Escape");
await poll(() => !banner());
const cancelled = { value: input.value, banner: banner() };
// Enter saves
edit().run();
await poll(() => banner());
input.value = input.value + change;
key("Enter");
const d = v.convBrowser.contentDocument;
const bubble = () => d.querySelector(`[data-remote-id="${id}"]`)?.textContent || "";
await poll(() => bubble().includes("(edited)"), 6000);
resolve({ id, shown, cancelled, saved: { value: input.value, banner: banner(), bubble: bubble() } });"""


def test_edit_a_message_in_the_input_box(tb):
    """Edit message: the input box shows the text (a mention as @Name, line breaks); Escape cancels, Enter saves."""
    start = len(tb.server("/_test/edits"))
    r = tb.js(EDIT, "GroupTeam1", 'Edit-me for @"alex"\nsecond line', " and more")
    assert r["shown"]["value"] == "Edit-me for @Alex Example\nsecond line", r
    assert "Edit message" in r["shown"]["banner"], r
    assert r["cancelled"] == {"value": "half-typed draft", "banner": ""}, r
    assert r["saved"]["value"] == "half-typed draft" and r["saved"]["banner"] == "", r
    assert "and more" in r["saved"]["bubble"] and "Alex Example" in r["saved"]["bubble"], r
    edits = tb.server("/_test/edits")[start:]
    assert len(edits) == 1 and edits[0]["id"] == r["id"], edits
    assert edits[0]["message"] == "Edit-me for {mention-user1}\nsecond line and more", edits
    assert edits[0]["params"]["mention-user1"]["id"] == "alex", edits
    r = tb.js(EDIT, "DM", "Edit-one-to-one", ", changed")
    assert r["shown"]["value"] == "Edit-one-to-one" and "changed" in r["saved"]["bubble"], r


def hover(tb, x, y):
    """Move the mouse onto (x, y) of the main window, from its corner."""
    move = [{"type": "pointerMove", "x": 5, "y": 5, "origin": "viewport"}]
    move += [{"type": "pointerMove", "x": int(x), "y": int(y), "origin": "viewport", "duration": 100}]
    pointer = {"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": move}
    tb.m.cmd("WebDriver:PerformActions", {"actions": [pointer]})
    tb.m.cmd("WebDriver:ReleaseActions")


def test_controls_show_their_title_as_a_tooltip(tb):
    """The format and tool buttons, the status button and the picker show their title when the mouse is on them."""
    centre = "const c = t => { const r = t.getBoundingClientRect(); return [t.title, r.left + r.width / 2, r.top + r.height / 2]; };"
    tooltip = """
const tip = [...doc.querySelectorAll("tooltip")].find(t => t.state === "open");
resolve(tip ? tip.querySelector(".htmlTooltip")?.textContent || tip.label : "");"""
    card = tb.js(
        centre
        + """
const v = await openChat("GroupTeam1");
if (v._nctalkCard.format.hidden) v.querySelector(".nctalk-tool.format").click();
await poll(() => !v._nctalkCard.format.hidden);
resolve([c(v._nctalkCard.format.children[0]), c(v.querySelector(".nctalk-tool.send")), c(doc.querySelector(".nctalk-status-btn"))]);"""
    )
    picker = tb.js(
        centre
        + """
const v = await select(conv("GroupTeam1"));
v.querySelector(".nctalk-tool.emoji").click();
const panel = doc.getElementById("nctalk-emoji-panel");
await poll(() => panel.state === "open", 2500);
panel.querySelector('.nctalk-mode[data-mode="emoji"]').click();
await poll(() => panel.querySelectorAll(".nctalk-emoji[title]").length >= 1000); // the full list: no more layout moves
await frames();
resolve([c(panel.querySelector(".nctalk-emoji[title]"))]);"""
    )
    shown = []
    for title, x, y in card + picker:
        hover(tb, x, y)
        shown.append((title, tb.wait(tooltip, seconds=5)))
    tb.js('doc.getElementById("nctalk-emoji-panel").hidePopup(); resolve(1);')
    hover(tb, 5, 5)  # off the messages: the next tests must not see a hover bar
    assert card[0][0] == "Bold (Ctrl+B)", card
    assert all(title and text == title for title, text in shown), shown


def test_format_shortcuts(tb):
    """Ctrl+B and Ctrl+Shift+X in the input box format the selection; the text for Talk has the Markdown signs."""
    r = tb.js("""
const v = await openChat("GroupTeam1");
const input = v.inputBox;
const box = v._nctalkCard.box;
const pick = (from, to) => {
  const text = box.querySelector("div").firstChild;
  win.getSelection().setBaseAndExtent(text, from, text, to);
};
input.focus();
input.value = "one two";
pick(4, 7);
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const K = (key, code) => new win.KeyboardEvent("", { key, code });
const press = (mods, key) => {
  for (const m of mods) tip.keydown(K(m, m + "Left"));
  tip.keydown(K(key, "Key" + key.toUpperCase()));
  tip.keyup(K(key, "Key" + key.toUpperCase()));
  for (const m of mods.reverse()) tip.keyup(K(m, m + "Left"));
};
press(["Control"], "b");
const bold = [input.value, box.querySelector("b")?.textContent];
input.value = "one two";
pick(0, 3);
press(["Control", "Shift"], "X");
const strike = [input.value, box.querySelector("s, strike")?.textContent];
input.value = "";
resolve({ bold, strike });""")
    assert r == {"bold": ["one **two**", "two"], "strike": ["~~one~~ two", "one"]}, r


COMPOSE = """
const c = conv("GroupTeam1");
const v = await openChat(c);
const input = v.inputBox;
const box = v._nctalkCard.box;
const button = cls => v._nctalkCard.format.querySelector(".nctalk-fmt." + cls);
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const K = (key, code) => new win.KeyboardEvent("", { key, code, keyCode: { Enter: 13 }[key] || 0 });
const press = (mods, key, code = key) => {
  for (const m of mods) tip.keydown(K(m, m + "Left"));
  tip.keydown(K(key, code));
  tip.keyup(K(key, code));
  for (const m of [...mods].reverse()) tip.keyup(K(m, m + "Left"));
};
const type = text => tip.commitCompositionWith(text);
const ownRaw = word => [...c.cache.entries()].reverse().find(([k, e]) => e.props._own && e.raw.includes(word));
"""


def test_format_in_the_input_box(tb):
    """The input box shows the formatting without Markdown signs; Talk gets Markdown. Edit shows it again."""
    r = tb.js(
        COMPOSE
        + """
input.value = "";
input.focus();
type("Agenda ");
press(["Control"], "b", "KeyB");
type("today");
press(["Control"], "b", "KeyB");
press(["Shift"], "Enter");
button("ul").click();
type("first");
press([], "Enter");
type("second");
press([], "Enter");
press([], "Enter"); // an empty item ends the list
type("call ");
button("code").click();
type("run()");
const shown = { html: box.innerHTML, text: box.textContent, value: input.value };
press([], "Enter"); // sends
let sent = null;
for (let i = 0; i < 50 && !sent; i++) {
  await sleep(100);
  sent = ownRaw("Agenda");
}
const afterSend = { value: input.value, empty: box.hasAttribute("empty") };
// Edit: the box shows the formatting again
c.actionsFor({ _talkId: sent[0] }).find(a => a.kind === "edit").run();
await poll(() => box.querySelector("b"));
const edit = { bold: box.querySelector("b")?.textContent, items: box.querySelectorAll("li").length,
  code: box.querySelector("code")?.textContent, text: box.textContent };
type(" now");
press([], "Enter"); // saves
const saved = () => v.convBrowser.contentDocument.querySelector(`[data-remote-id="${sent[0]}"]`)?.textContent || "";
await poll(() => saved().includes("(edited)"));
resolve({ shown, raw: sent[1].raw, afterSend, edit });"""
    )
    assert r["shown"]["value"] == "Agenda **today**\n- first\n- second\ncall `run()`", r
    assert not re.search(r"[*`]", r["shown"]["text"]), "the box shows no Markdown signs"
    assert "<b" in r["shown"]["html"] and "<li>" in r["shown"]["html"] and "<code" in r["shown"]["html"], r
    assert r["raw"] == r["shown"]["value"], "Talk gets the Markdown"
    assert r["afterSend"] == {"value": "", "empty": True}, r
    assert r["edit"]["bold"] == "today" and r["edit"]["items"] == 2 and r["edit"]["code"] == "run()", r
    assert not re.search(r"[*`]", r["edit"]["text"]), r
    edits = tb.server("/_test/edits")
    assert edits[-1]["message"] == "Agenda **today**\n- first\n- second\ncall `run()` now", edits[-1]


def test_paste_html_keeps_the_formatting(tb):
    """HTML from another program goes into the box with its formatting, without scripts and pictures."""
    r = tb.js(
        COMPOSE
        + """
input.value = "";
input.focus();
// Gecko gives a script-made paste event no clipboard: the test hands the box's paste handler one.
const { insertPasted } = ChromeUtils.importESModule("resource://nctalk/modules/talkUiRichBox.sys.mjs");
const dt = new win.DataTransfer();
dt.setData("text/html", '<p>A <b>bold</b> word <img src="https://evil.example/x.png" onerror="alert(1)"></p>'
  + '<ul><li>one</li><li>two</li></ul><script>window.nctalkPwned = 1</script>');
dt.setData("text/plain", "A bold word one two");
insertPasted(box, v, dt);
await poll(() => input.value);
const out = { value: input.value, img: !!box.querySelector("img"), script: !!box.querySelector("script"),
  pwned: !!win.nctalkPwned };
input.value = "";
resolve(out);"""
    )
    assert r["value"] == "A **bold** word\n- one\n- two", r
    assert not r["img"] and not r["script"] and not r["pwned"], r


def test_typed_markdown_becomes_the_format(tb):
    """Markdown that you type becomes its format at once; Ctrl+Z gives the signs back."""
    r = tb.js(
        COMPOSE
        + """
const keys = text => { for (const ch of text) press([], ch, ""); };
const state = () => ({ value: input.value, html: box.innerHTML, text: box.textContent.replace(/\u200b/g, "") });
const fresh = () => { input.value = ""; input.focus(); };
fresh();
keys("Say **hi** and *you*, ~~no~~ and `x` now");
const inline = { ...state(), b: box.querySelector("b")?.textContent, i: box.querySelector("i")?.textContent,
  s: box.querySelector("s")?.textContent, code: box.querySelector("code")?.textContent };
fresh();
keys("~~no~~");
press(["Control"], "z", "KeyZ");
const undo = state();
fresh();
keys("- one");
const ul = state();
fresh();
keys("1. one");
const ol = state();
fresh();
keys("> said");
const quote = state();
fresh();
keys("snake_case_name and 2 * 3 * 4");
const plain = state();
fresh();
keys("```python");
press([], "Enter");
keys("print(1)");
const code = { ...state(), lang: box.querySelector("pre")?.dataset.lang };
input.value = "";
resolve({ inline, undo, ul, ol, quote, plain, code });"""
    )
    i = r["inline"]
    assert i["value"] == "Say **hi** and *you*, ~~no~~ and `x` now", r
    assert (i["b"], i["i"], i["s"], i["code"]) == ("hi", "you", "no", "x"), r
    assert not re.search(r"[*~`]", i["text"]), "the box shows no Markdown signs"
    assert "<s>" not in r["undo"]["html"] and r["undo"]["text"] == "~~no~~", r
    assert "<ul><li>one" in r["ul"]["html"] and r["ul"]["value"] == "- one", r
    assert "<ol><li>one" in r["ol"]["html"] and r["ol"]["value"] == "1. one", r
    assert "<blockquote" in r["quote"]["html"] and r["quote"]["value"] == "> said", r
    assert r["plain"]["value"] == "snake_case_name and 2 * 3 * 4" and "<i>" not in r["plain"]["html"], r
    c = r["code"]
    assert c["lang"] == "python" and c["value"] == "```python\nprint(1)\n```", r


def test_format_buttons_show_the_format_at_the_cursor(tb):
    """A format button is selected while its format is on at the cursor, also before you type."""
    r = tb.js(
        COMPOSE
        + """
const keys = text => { for (const ch of text) press([], ch, ""); };
const on = () => [...v._nctalkCard.format.querySelectorAll(".nctalk-fmt[selected]")].map(b => b.classList[1]);
input.value = "";
input.focus();
keys("plain ");
const plain = on();
button("bold").click();
const armed = on(); // no text yet
keys("bold");
const typing = on();
press(["Control"], "b", "KeyB");
keys(" after");
const after = on();
win.getSelection().collapse(box.querySelector("b").firstChild, 2);
await poll(() => on().length, 1000);
const back = on();
input.value = "- item `x`";
win.getSelection().collapse(box.querySelector("code").firstChild, 1);
await poll(() => on().length > 1, 1000);
const inCode = on();
const pressed = button("code").getAttribute("aria-pressed");
input.value = "";
resolve({ plain, armed, typing, after, back, inCode, pressed });"""
    )
    assert r["plain"] == [] and r["armed"] == ["bold"] and r["typing"] == ["bold"], r
    assert r["after"] == [] and r["back"] == ["bold"], r
    assert r["inCode"] == ["code", "ul"] and r["pressed"] == "true", r


def test_arrow_keys_keep_the_focus_in_the_input_box(tb):
    """The arrow keys move the cursor in the input box; the focus stays in the box (not the spaces toolbar)."""
    r = tb.js(
        COMPOSE
        + """
const at = () => {
  const s = win.getSelection();
  return [win.document.activeElement === box, s.focusNode?.nodeValue ?? s.focusNode?.nodeName, s.focusOffset];
};
input.value = "```\\nabc\\n{{{\\n\\n}}\\n```\\nlast";
input.focus();
const pre = box.querySelector("pre");
win.getSelection().collapse(pre.firstChild, pre.firstChild.nodeValue.indexOf("{{{") + 1);
const out = {};
for (const k of ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "PageUp", "PageDown"]) {
  press([], k, k);
  out[k] = at();
}
win.getSelection().collapse(box.lastChild.firstChild, 2);
press(["Shift"], "ArrowLeft", "ArrowLeft");
out.shift = [win.document.activeElement === box, win.getSelection().toString()];
input.value = "first";
win.getSelection().collapse(box.firstChild.firstChild, 2);
press([], "ArrowUp", "ArrowUp");
out.firstLine = at();
input.value = "";
resolve(out);"""
    )
    assert all(v[0] for v in r.values()), r
    assert r["ArrowUp"][2] == 1 and r["ArrowUp"][1].startswith("abc"), r
    assert r["ArrowRight"][2] == 2, r
    assert r["ArrowDown"][2] == r["ArrowUp"][1].index("{{{") + 2, r
    assert r["ArrowLeft"][2] == r["ArrowDown"][2] - 1, r
    assert r["shift"] == [True, "a"], r
    assert r["firstLine"] == [True, "first", 0], "Up on the first line: to the start of the line"


def test_push_brings_a_reaction_in_another_chat_at_once(tb):
    """notify_push: a reaction in a chat that is not long-polled shows at once, without a poll tick."""
    r = tb.js("""
const c = conv("GroupBet04");
const v = await openChat(c);
const d = v.convBrowser.contentDocument;
const id = Number([...d.querySelectorAll("[data-remote-id]")].map(b => b.dataset.remoteId).filter(x => /^\\d+$/.test(x)).pop());
await openChat("GroupTeam1");
await poll(() => !acc.sync.ticking);
acc.sync.postpone(); // no poll tick: only the push can bring it
const has = () => [...d.querySelectorAll(`[data-remote-id="${id}"] .nctalk-pill`)].some(p => p.textContent.includes("🦉"));
const t0 = Date.now();
await fetch("https://127.0.0.1:8443/_test/react", { method: "POST", body: JSON.stringify({ token: "GroupBet04", id, actor: "alex", emoji: "🦉" }) });
let ms = -1;
for (let i = 0; i < 300; i++) {
  await sleep(10);
  if (has()) { ms = Date.now() - t0; break; }
}
acc.sync.schedule();
// Reading keeps the long poll: activity in the view renews it
const team = [...win.document.querySelectorAll("chat-conversation")].find(x => x.checkVisibility());
acc._activeAt = Date.now() - 11 * 60 * 1000;
team.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true }));
resolve({ ms, push: acc.push?.socketState, active: acc._activeConv?.token, renewed: Date.now() - acc._activeAt < 5000 });""")
    assert r["push"] == 1, r
    assert 0 <= r["ms"] < 3000, r
    assert r["active"] == "GroupTeam1" and r["renewed"], r


HOSTILE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests")


def test_hostile_chat_content_shows_as_text_and_runs_nothing(tb):
    """tests/hostile.json: script, event handlers, bad links, HTML in names and reactions, direction overrides.
    Its own room: the long payload makes a room slow to show, other tests must not wait for it."""
    with open(os.path.join(HOSTILE, "hostile.json"), encoding="utf-8") as f:
        hostile = json.load(f)
    names = hostile["names"]
    for i, m in enumerate(hostile["messages"]):
        text = m["repeat"] * m["times"] if "repeat" in m else m["text"]
        tb.server(
            "/_test/say_raw",
            {
                "token": "GroupCal07",
                "actor": f"mallory{i % len(names)}",
                "displayName": names[i % len(names)],
                "message": text,
                "messageParameters": m.get("params") or [],
                "reactions": hostile["reactions"] if i == 0 else [],
            },
        )
    tb.server("/_test/say_raw", {"token": "GroupCal07", "actor": "alex", "message": "END-OF-HOSTILE"})
    r = tb.js("""
const c = conv("GroupCal07");
const v = await select(c);
const d = v.convBrowser.contentDocument;
await poll(() => d.body.textContent.includes("END-OF-HOSTILE"), 10000);
await settled(v);
await framesOf(d.defaultView);
const page = d.defaultView.wrappedJSObject || d.defaultView;
const msgs = [...d.querySelectorAll("[data-remote-id]")];
const handlers = [];
for (const el of [...d.querySelectorAll("*"), ...win.document.querySelectorAll("#conversationsGroup *")]) {
  for (const a of el.attributes) {
    if (/^on/i.test(a.name)) handlers.push(el.localName + " " + a.name);
  }
}
const badLinks = [...d.querySelectorAll("a[href]")].map(a => a.getAttribute("href")).filter(h => !/^(https?:|#)/i.test(h));
const text = d.body.textContent;
const list = win.document.getElementById("conversationsGroup")?.textContent || "";
resolve({
  done: text.includes("END-OF-HOSTILE"),
  pwned: page.nctalkPwned || win.nctalkPwned || null,
  handlers: handlers.slice(0, 5),
  badLinks,
  injected: d.querySelectorAll('img[src="x"], svg, [data-remote-id] script').length,
  // The message bodies (" hi" follows the payload there; names and pills show the same strings as text too)
  literal: text.includes("<script>window.nctalkPwned=1</script> hi") && text.includes('<img src=x onerror="window.nctalkPwned=1"> hi'),
  bidi: /[\u202a-\u202e\u2066-\u2069]/.test(text + list),
  messages: msgs.length,
});""")
    assert r["done"], r
    assert r["pwned"] is None, r
    assert r["handlers"] == [] and r["badLinks"] == [] and r["injected"] == 0, r
    assert r["literal"], "the payloads show as text"
    assert not r["bidi"], "no direction override in messages, names or the chat list"


def test_new_message_shows_while_the_window_is_busy(tb):
    """Thunderbird shows messages only in idle time. A busy window (mail sync, indexing) must not hold them back:
    before the fix they waited until the window was idle again (or you left the chat and came back)."""
    tb.open_chat("GroupBet04")
    # The main thread busy 45 of every 50 ms, for 8 s at most (it stops itself).
    tb.js("""
const stopAt = Date.now() + 8000;
const t = win.setInterval(() => {
  if (Date.now() > stopAt) return win.clearInterval(t);
  const s = ChromeUtils.now();
  while (ChromeUtils.now() - s < 45);
}, 50);
win._e2eBusy = t;
resolve(0);""")
    try:
        t0 = time.time()
        tb.say("GroupBet04", "dana", "Shown while the window is busy")
        shown = tb.wait_bubble("GroupBet04", "while the window is busy", seconds=12)
        elapsed = time.time() - t0
    finally:
        tb.js("win.clearInterval(win._e2eBusy); resolve(0);")
    assert shown and elapsed < 3, f"shown={shown} after {elapsed:.1f} s"


def test_recent_sort_moves_a_group_with_a_new_message_to_the_top(tb):
    groups = tb.js(LIST + """L.setSortMode(2, "recent"); await frames(); resolve(tokensOf(2));""")
    assert len(groups) >= 3, groups
    bottom = groups[-1]
    tb.say(bottom, "dana", "A new message for the sort test")
    tb.server("/_test/push", {"token": bottom})  # the room list now, not at the next tick
    assert tb.wait(LIST + "resolve(tokensOf(2)[0] === args[0]);", bottom), tb.js(LIST + "resolve(tokensOf(2));")


def test_recent_sort_moves_a_direct_message_to_the_top(tb):
    dms = tb.js(LIST + "resolve(tokensOf(1));")
    bottom = dms[-1]
    partner = tb.js("resolve(conv(args[0]).room.name);", bottom)
    tb.say(bottom, partner, "A new direct message for the sort test")
    tb.server("/_test/push", {"token": bottom})  # the room list now, not at the next tick
    assert tb.wait(LIST + "resolve(tokensOf(1)[0] === args[0]);", bottom)


def test_send_shows_the_message_at_once_with_ticks(tb):
    r = tb.js("""
const c = conv("GroupAlp03");
const v = await select(c);
const d = v.convBrowser.contentDocument;
const states = new Set();
const seen = () => d.querySelectorAll(".nctalk-tick").forEach(t => states.add(t.dataset.state));
const mo = new v.convBrowser.contentWindow.MutationObserver(seen);
mo.observe(d.body, { subtree: true, childList: true, attributes: true });
c.sendMsg("E2E send test (fake server)");
await poll(() => states.has("sent") || states.has("read"), 5000);
mo.disconnect();
const last = [...d.querySelectorAll(".bubble .text")].pop()?.textContent || "";
resolve({ states: [...states], last });""")
    assert "sending" in r["states"], r
    assert "sent" in r["states"] or "read" in r["states"], r
    assert "E2E send test" in r["last"], r


def test_a_reply_shows_its_quote_with_the_quote_look(tb):
    first = tb.say("GroupZed05", "dana", "Is the room free on Monday?")["ocs"]["data"]["id"]
    tb.server("/_test/say", {"token": "GroupZed05", "actor": "eli", "text": "Yes, it is free.", "replyTo": first})
    r = tb.wait("""
const d = (await select(conv("GroupZed05"))).convBrowser.contentDocument;
const bubble = [...d.querySelectorAll(".bubble")].find(b => b.textContent.includes("Yes, it is free."));
const quote = bubble?.querySelector(".nctalk-quote");
const style = el => el && d.defaultView.getComputedStyle(el);
resolve(quote && { text: quote.textContent, border: style(quote).borderInlineStartStyle,
  breakHidden: style(quote.nextElementSibling)?.display === "none" });""")
    assert r == {"text": "↳ Dana Mock: Is the room free on Monday?", "border": "solid", "breakHidden": True}, r


def test_reaction_keeps_the_next_messages(tb):
    tb.open_chat("GroupTeam1")
    tb.say("GroupTeam1", "bo", "First of two from Bo")
    tb.say("GroupTeam1", "bo", "Second of two from Bo")
    assert tb.wait_bubble("GroupTeam1", "Second of two")
    r = tb.js("""
const c = conv("GroupTeam1");
const d = (await openChat(c)).convBrowser.contentDocument; // no scroll: a scroll hides the hover bar
const texts = () => [...d.querySelectorAll(".bubble .text")].slice(-3).map(t => t.textContent.trim());
const head = [...d.querySelectorAll(".msg[data-remote-id]")].pop();
const before = texts();
await c.talkAccount.react(c, Number(head.dataset.remoteId), "👍", false);
await poll(() => d.querySelector(`[data-remote-id="${head.dataset.remoteId}"] .nctalk-pill`), 5000);
await settled(await select(c));
resolve({ before, after: texts(), pills: d.querySelectorAll(".nctalk-pill").length });""")
    assert r["after"] == r["before"], r
    assert r["pills"] >= 1, r


def test_hover_bar_stays_on_a_small_message_between_two_others(tb):
    tb.open_chat("GroupTeam1")
    for text in ("Upper message from Bo", "ok", "Lower message from Bo"):
        tb.say("GroupTeam1", "bo", text)
    assert tb.wait_bubble("GroupTeam1", "Lower message from Bo")
    r = tb.js("""
const c = conv("GroupTeam1");
const d = (await openChat(c)).convBrowser.contentDocument; // no scroll: a scroll hides the hover bar
const dwin = d.defaultView;
const bubbles = [...d.querySelectorAll(".bubble")];
const i = bubbles.findIndex(b => b.querySelector(".text")?.textContent.trim() === "ok");
const [upper, small, lower] = [bubbles[i - 1], bubbles[i], bubbles[i + 1]];
// Synthetic mouse events with a position: the bar reads the direction of the mouse from them.
const at = (el, type, x, y) => el.dispatchEvent(new dwin.MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
const path = (el, from, to, steps) => {
  for (let k = 0; k <= steps; k++) {
    const x = from.x + ((to.x - from.x) * k) / steps;
    const y = from.y + ((to.y - from.y) * k) / steps;
    at(el, "mousemove", x, y);
  }
};
const mid = el => { const r = el.getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; };
const bar = d.getElementById("nctalk-hoverbar");
const idOf = b => b.dataset.remoteId || b.closest(".msg")?.dataset.remoteId;
const p0 = mid(small);
at(small.querySelector(".text"), "mouseover", p0.x, p0.y);
await sleep(50);
const shownFor = bar.hidden ? "" : idOf(small);
const overlap = bar.getBoundingClientRect().bottom - small.getBoundingClientRect().top;
const top0 = bar.style.top;
// On the way up to the bar the mouse touches the message above, then reaches the bar.
const br = bar.getBoundingClientRect();
const goal = { x: br.left + br.width / 2, y: br.top + br.height / 2 };
const half = { x: (p0.x + goal.x) / 2, y: (p0.y + goal.y) / 2 };
path(small, p0, half, 10);
at(upper.querySelector(".text"), "mouseover", half.x, half.y);
await sleep(40);
at(bar.querySelector(".nctalk-hb"), "mouseover", goal.x, goal.y);
await sleep(300);
const top1 = bar.style.top;
const stayed = !bar.hidden && top1 === top0;
// Resting on the message above moves the bar there.
at(upper.querySelector(".text"), "mouseover", half.x, half.y);
await sleep(300);
const moved = bar.style.top !== top1;
// A fast move down, away from the bar: the bar is on the lower message at once, with no fade.
const u = mid(upper);
const l = mid(lower);
path(upper, u, l, 10);
at(lower.querySelector(".text"), "mouseover", l.x, l.y);
const atOnce = !bar.hidden && bar.style.top !== top1 && bar.hasAttribute("instant");
const opacity = Number(dwin.getComputedStyle(bar).opacity);
bar.hidden = true;
resolve({ shownFor: !!shownFor, overlap, stayed, moved, atOnce, opacity, top0, top1 });""")
    assert r["shownFor"], r
    assert r["overlap"] > 0, "the bar overlaps the top of its message: no gap to cross"
    assert r["stayed"], "the bar stays when the mouse crosses the message above on its way"
    assert r["moved"], "the bar moves when the mouse rests on another message"
    assert r["atOnce"], "a move away from the bar switches the bar at once"
    assert r["opacity"] == 1, "a switch to another message does not fade in again"


def test_hover_bar_icons_are_outline_icons(tb):
    r = tb.js("""
const c = conv("GroupTeam1");
const d = (await openChat(c)).convBrowser.contentDocument; // no scroll: a scroll hides the hover bar
const dwin = d.defaultView;
const b = [...d.querySelectorAll(".bubble")].find(x => x.querySelector(".text")?.textContent.trim() === "ok");
b.querySelector(".text").dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true }));
const bar = d.getElementById("nctalk-hoverbar");
await poll(() => !bar.hidden, 1000);
const icons = [...bar.querySelectorAll(".nctalk-hb:not(.emoji)")].map(x => ({
  title: x.title,
  svg: !!x.querySelector(":scope > svg"),
  text: x.textContent.trim(),
}));
d.documentElement.dispatchEvent(new dwin.MouseEvent("mouseleave")); // the mouse leaves the view: the bar hides
await poll(() => bar.hidden, 1000);
resolve(icons);""")
    titles = {x["title"] for x in r}
    assert {"More reactions", "Reply", "More options"} <= titles, r
    assert all(x["svg"] and not x["text"] for x in r), r


def test_reaction_pill_shows_who_reacted(tb):
    msg = tb.server(
        "/_test/say_raw", {"token": "GroupBet04", "actor": "bo", "message": "Slow and steady", "reactions": ["🐢"]}
    )
    r = tb.js(
        """
const id = args[0];
const c = conv("GroupBet04");
const v = await select(c);
const d = v.convBrowser.contentDocument;
const dwin = d.defaultView;
const pillOf = () => [...d.querySelectorAll(`[data-remote-id="${id}"] .nctalk-pill`)].find(p => p.textContent.includes("🐢"));
await poll(pillOf, 20000);
await settled(v);
const card = () => d.getElementById("nctalk-reactors");
const names = () => [...(card()?.querySelectorAll(".nctalk-reactor > span:last-child") || [])].map(x => x.textContent);
// The card shows after a short time; the names come from the server or from the cache.
const hover = async n => {
  let target = null;
  await poll(() => {
    if (pillOf() !== target) {
      target = pillOf(); // a new pill when the message shows again
      target?.dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true }));
    }
    return card()?.hidden === false && names().length === n;
  }, 3000);
  const out = { hidden: card()?.hidden, names: names() };
  d.body.dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true }));
  return out;
};
const first = await hover(1);
await acc.react(c, id, "🐢", false);
await poll(() => pillOf()?.hasAttribute("mine"), 20000);
const second = await hover(2);
resolve({ first, second, title: pillOf()?.getAttribute("title"), label: pillOf()?.getAttribute("aria-label") });""",
        msg["ocs"]["data"]["id"],
    )
    assert r["first"]["hidden"] is False and r["first"]["names"] == ["Alex Example"], r
    assert r["second"]["names"][:1] == ["You"] and "Alex Example" in r["second"]["names"], r
    assert r["title"] is None and "Click to remove yours" in (r["label"] or ""), r
    gets = [x for x in tb.requests() if x["m"] == "GET" and "/reaction/" in x["p"]]
    assert len(gets) == 1, "the second card uses the names from the answer to your reaction"


def test_chat_card_in_the_list_shows_talk_details(tb):
    r = tb.js("""
const c = conv("GroupTeam1");
await select(c);
const tip = doc.getElementById("imTooltip");
const item = doc.getElementById("conversationsGroup").contactsById[ui(c).id];
const shown = new Promise(res => tip.addEventListener("popupshown", res, { once: true }));
const ev = new win.MouseEvent("mousemove", { bubbles: true });
item.dispatchEvent(ev);
tip.openPopup(item, "after_start", 0, 0, false, false, ev);
await Promise.race([shown, sleep(3000)]);
const out = {
  state: tip.state,
  name: tip.getAttribute("displayname"),
  message: tip.querySelector(".statusMessage")?.value,
  rows: [...tip.querySelectorAll(".tooltipTable tr")].map(tr => [tr.querySelector("th").textContent, tr.querySelector("td").textContent]),
};
tip.hidePopup();
resolve(out);""")
    assert r["state"] == "open", r
    rows = dict(r["rows"])
    assert r["message"] and r["message"] != "Unknown", r
    assert "Last message" in rows, r
    assert "Account" not in rows, r


def test_hover_bar_hides_while_the_mouse_moves_away_and_fades_in(tb):
    r = tb.js("""
await sleep(500); // the bar fades in only from rest
const c = conv("GroupTeam1");
const d = (await openChat(c)).convBrowser.contentDocument; // no scroll: a scroll hides the hover bar
const dwin = d.defaultView;
const bubbles = [...d.querySelectorAll(".bubble")];
const i = bubbles.findIndex(b => b.querySelector(".text")?.textContent.trim() === "ok");
const [upper, small, lower] = [bubbles[i - 1], bubbles[i], bubbles[i + 1]];
const over = el => el.dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true }));
const bar = d.getElementById("nctalk-hoverbar");
const opacity = () => Number(dwin.getComputedStyle(bar).opacity);
// The mouse crosses other elements all the time and does not stop.
const moveOn = async targets => {
  for (let k = 0; k < 8; k++) {
    over(targets[k % targets.length]);
    await sleep(50);
  }
};
over(small.querySelector(".text"));
const startOpacity = opacity();
const topOnSmall = bar.style.top;
await poll(() => opacity() === 1, 1000);
const endOpacity = opacity();
await moveOn([d.body, d.documentElement]);
const hiddenOffMessages = bar.hidden;
over(small.querySelector(".text"));
await sleep(50);
await moveOn([upper.querySelector(".text"), lower.querySelector(".text")]);
const leftSmall = bar.hidden || bar.style.top !== topOnSmall;
bar.hidden = true;
resolve({ startOpacity, endOpacity, hiddenOffMessages, leftSmall });""")
    assert r["startOpacity"] < 1, "the bar fades in"
    assert r["endOpacity"] == 1, r
    assert r["hiddenOffMessages"], "the bar hides when the mouse leaves the message, also while the mouse moves"
    assert r["leftSmall"], "the bar does not stay on a message when the mouse moves on over other messages"


def test_more_reactions_is_the_same_emoji_list_as_the_picker(tb):
    tb.open_chat("GroupTeam1")
    tb.say("GroupTeam1", "bo", "React to this one")
    assert tb.wait_bubble("GroupTeam1", "React to this one")
    r = tb.js("""
const c = conv("GroupTeam1");
const d = (await openChat(c)).convBrowser.contentDocument; // no scroll: a scroll hides the hover bar
const dwin = d.defaultView;
const bubble = [...d.querySelectorAll(".bubble")].find(b => b.textContent.includes("React to this one"));
const id = Number(bubble.dataset.remoteId || bubble.closest(".msg").dataset.remoteId);
c.reactionData = new Map([[String(id), { self: ["😂"] }]]);
bubble.querySelector(".text").dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true }));
await poll(() => !d.getElementById("nctalk-hoverbar").hidden, 1000);
d.querySelector("#nctalk-hoverbar .more-reactions").click();
const pop = d.getElementById("nctalk-popover");
const grid = pop.querySelector(".nctalk-pop-grid");
await poll(() => grid.querySelectorAll(".nctalk-emoji").length >= 1500, 5000);
const sections = grid.querySelectorAll(".nctalk-emoji-section").length;
const emoji = grid.querySelectorAll(".nctalk-emoji").length;
const marked = [...grid.querySelectorAll(".nctalk-emoji[mine]")].map(e => e.dataset.emoji);
pop.querySelector('.nctalk-emoji-tab[data-cat="6"]').click();
await poll(() => pop.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat === "6", 1000);
const sel = pop.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat;
const at = Math.abs(grid.scrollTop - grid.querySelector('.nctalk-emoji-section[data-cat="6"]').offsetTop) <= 1;
grid.querySelector('.nctalk-emoji-section[data-cat="6"] .nctalk-emoji').click();
await poll(() => !d.getElementById("nctalk-popover"), 3000);
resolve({ sections, emoji, marked: [...new Set(marked)], sel, at, closed: !d.getElementById("nctalk-popover"), id });""")
    assert r["sections"] >= 9 and r["emoji"] > 1500, "all emoji in one list"
    assert r["marked"] == ["😂"], r
    assert r["sel"] == "6" and r["at"], r
    assert r["closed"], "a click reacts and closes the popover"
    sent = tb.wait_request(lambda x: "/reaction/" in x["p"] and x["p"].endswith(f"/{r['id']}") and x["m"] == "POST")
    assert sent, "the reaction went out"


def test_emoji_font_files_load_in_idle_time(tb):
    r = tb.wait(
        """
const faces = [...doc.fonts].filter(f => f.family.includes("Talk Emoji"));
resolve(faces.length > 100 && faces.every(f => f.status === "loaded") ? faces.length : 0);""",
        seconds=30,
    )
    assert r, "all emoji font files of the window are loaded before you scroll the picker"


def test_moved_chat_keeps_its_view_and_draft(tb):
    token = tb.js("""
const c = convs().find(x => x.title === "Chris Demo");
const v = await openChat(c);
v._e2eProbe = true;
v.editor.value = "half-typed text";
resolve(c.token);""")
    tb.say(token, "chris", "This message moves the chat")
    tb.wait(
        """
const c = conv(args[0]);
resolve(c.talkAccount.activityOf(c.token) > 0 && [...doc.getElementById("conversationsGroup").contacts].findIndex(e => e.conv === ui(c)) <= 3);""",
        token,
    )
    r = tb.js(
        """
const c = conv(args[0]);
const item = doc.getElementById("conversationsGroup").contactsById[ui(c).id];
const v = item.convView;
resolve({ selected: item.selected, sameView: !!v?._e2eProbe, draft: v?.editor?.value, theme: v?.convBrowser?._theme?.name });""",
        token,
    )
    assert r == {"selected": True, "sameView": True, "draft": "half-typed text", "theme": "nctalkstyle"}, r


def test_status_heartbeat_and_change(tb):
    log = tb.all_requests()
    assert any(x["m"] == "PUT" and x["p"].endswith("/user_status/api/v1/heartbeat") for x in log), "heartbeat at start"
    label = tb.js("""
await acc.userStatus.setType("busy");
const btn = doc.querySelector(".nctalk-status-btn .nctalk-status-label");
await poll(() => /Busy/.test(btn?.textContent || ""), 3000);
resolve(btn?.textContent || "");""")
    assert "Busy" in label, label
    assert any(x["m"] == "PUT" and x["p"].endswith("/user_status/api/v1/user_status/status") for x in tb.requests())


def test_account_wizard_shows_the_default_server_greyed_out_and_skips_advanced(tb):
    r = tb.js("""
const before = IMServices.accounts.getAccounts().length;
const w = win.openDialog("chrome://messenger/content/chat/imAccountWizard.xhtml", "", "chrome,resizable,centerscreen");
await until(() => w.document?.readyState === "complete" && w.accountWizard && w.document.getElementById("protolist")?.itemCount);
await framesOf(w);
const d = w.document, wiz = d.querySelector("wizard");
// The next page of the wizard, once it shows.
const advance = async () => {
  const from = wiz.currentPage;
  wiz.advance();
  await poll(() => wiz.currentPage !== from, 3000);
  await framesOf(w);
};
const list = d.getElementById("protolist");
list.selectedItem = [...list.children].find(c => c.value === "prpl-nctalk");
await advance();
const field = await poll(() => d.getElementById("nctalk-server"), 2000);
const server = { value: field?.value, disabled: field?.disabled, first: d.getElementById("userNameBox").firstElementChild?.getAttribute("control") };
const name = d.getElementById("name");
name.value = "e2e-user"; name.dispatchEvent(new w.Event("input", { bubbles: true }));
await framesOf(w); await advance();
const next = wiz.currentPage.next;
d.getElementById("password").value = "not-a-password";
await advance();
const page = wiz.currentPage.pageid;
const summary = [...d.getElementById("summaryRows").querySelectorAll("*")].map(e => e.getAttribute("value") || e.textContent).join(" ");
w.close(); await poll(() => w.closed, 2000);
resolve({ server, next, page, summary, unchanged: IMServices.accounts.getAccounts().length === before });""")
    assert r["server"] == {"value": SERVER, "disabled": True, "first": "nctalk-server"}, r
    assert r["next"] == "accountsummary" and r["page"] == "accountsummary", r
    assert "Server:" in r["summary"] and SERVER in r["summary"], r
    assert r["unchanged"], r


GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

PICKER = """
const { windows } = ChromeUtils.importESModule("resource://nctalk/modules/talkUiCommon.sys.mjs");
const openPicker = async (c, mode) => {
  const v = await openChat(c);
  const btn = [...doc.querySelectorAll(".nctalk-tool")].find(b => b.title === "Stickers" && b.checkVisibility());
  windows.get(win).openPanel(btn, null, c, mode);
  const panel = doc.getElementById("nctalk-emoji-panel");
  await poll(() => panel.state === "open", 3000);
  return { v, panel, grid: panel.querySelector(".nctalk-sticker-grid, .nctalk-emoji-grid") };
};
// A picker click puts the picture into the input card (as in Teams). This sends it: the card's Send button.
const sendCard = async () => {
  let chip = null;
  for (let i = 0; i < 30 && !chip; i++) {
    await sleep(100);
    chip = [...doc.querySelectorAll(".nctalk-chip-pic")].find(x => x.checkVisibility());
  }
  [...doc.querySelectorAll(".nctalk-tool.send")].find(b => b.checkVisibility())?.click();
  return !!chip;
};
const waitFile = async (c, name) => {
  let alts = [];
  for (let i = 0; i < 60; i++) {
    const d = (await select(c)).convBrowser.contentDocument;
    alts = [...d.querySelectorAll("img.nctalk-media")].map(i => i.alt);
    if (alts.includes(name)) return name;
    await sleep(200);
  }
  return "missing; files: " + alts.slice(-3).join(", ");
};
"""


def test_custom_emoji_are_coming_soon(tb):
    """Off by default: the emoji picker says "Coming soon", and nothing goes to the emoji folder."""
    before = len([x for x in tb.requests() if "/Emoji" in x["p"]])
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "emoji");
let soon = null;
for (let i = 0; i < 30 && !soon; i++) {
  await sleep(100);
  soon = panel.querySelector('.nctalk-emoji-section[data-cat="custom"]');
}
const tab = panel.querySelector('.nctalk-emoji-tab[data-cat="custom"]')?.title || "";
const text = soon?.textContent || "";
panel.hidePopup();
resolve({ text, tab, on: acc.emoji.available() });"""
    )
    assert "Coming soon" in r["text"] and "coming soon" in r["tab"] and not r["on"], r
    assert len([x for x in tb.requests() if "/Emoji" in x["p"]]) == before, "no request to the emoji folder"


def test_custom_emoji_in_a_message_and_as_a_reaction(tb):
    # Custom emoji are "coming soon" (off for users): this test turns them on to test them.
    r = tb.js(f"""
Services.prefs.setBoolPref("extensions.nctalk.customEmoji", true);
const c = conv("GroupBet04");
const bytes = Uint8Array.from(atob("{GIF_B64}"), ch => ch.charCodeAt(0));
const list = await acc.emoji.add("e2e_party", "gif", bytes);
const v = await select(c);
c.sendMsg("Party :e2e_party: time");
const d = v.convBrowser.contentDocument;
let img = null, id = "";
for (let i = 0; i < 60 && !(img && /^\\d+$/.test(id)); i++) {{
  await sleep(200);
  const b = [...d.querySelectorAll("[data-remote-id]")].pop();
  id = b?.dataset.remoteId || "";
  img = b?.querySelector("img.nctalk-custom-emoji");
}}
await acc.react(c, Number(id), ":e2e_party:", false);
let pill = null;
for (let i = 0; i < 60 && !pill; i++) {{
  await sleep(200);
  pill = d.querySelector(`[data-remote-id="${{id}}"] .nctalk-pill img.nctalk-custom-emoji`);
}}
const mine = await acc.emoji.isMine("e2e_party");
Services.prefs.clearUserPref("extensions.nctalk.customEmoji");
resolve({{ listed: list.has("e2e_party"), alt: img?.alt, src: img?.getAttribute("src") || "", pill: !!pill, mine }});""")
    assert r["listed"] and r["mine"], r
    assert r["alt"] == ":e2e_party:" and r["src"].startswith("chrome://nctalkmedia/"), r
    assert r["pill"], r
    reactions = [x for x in tb.requests() if "/reaction/" in x["p"]]
    assert reactions, "the reaction went to the server"


def test_stickers_from_google_only_after_consent(tb):
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "stickers");
const consent = panel.querySelector(".nctalk-consent-ok");
const before = { consent: !!consent, glyphs: panel.querySelectorAll(".nctalk-glyph").length };
consent?.click();
const glyph = await poll(() => panel.querySelector(".nctalk-glyph"), 3000);
glyph?.dispatchEvent(new win.MouseEvent("mouseenter"));
await poll(() => glyph?.querySelector("img[src]"), 3000);
const animated = !!glyph?.querySelector("img[src]");
glyph?.click();
await sendCard();
const sent = await waitFile(c, "noto-1f600.webp");
Services.prefs.clearUserPref("extensions.nctalk.stickers.google");
resolve({ before, after: panel.querySelectorAll(".nctalk-glyph").length, animated, sent });"""
    )
    assert r["before"] == {"consent": True, "glyphs": 0}, r
    assert r["animated"], r
    log = tb.requests()
    sends = [(x["m"], x["p"]) for x in log if "remote.php" in x["p"] or "shares" in x["p"] or "/_test/noto" in x["p"]]
    assert r["sent"] == "noto-1f600.webp", (r, sends)
    assert any(x["m"] == "PUT" and x["p"].endswith("/Stickers/noto-1f600.webp") for x in log), "uploaded to your folder"


def test_gif_search_through_the_nextcloud_server(tb):
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "gifs");
const search = panel.querySelector(".nctalk-emoji-search");
search.value = "cats";
search.dispatchEvent(new win.Event("input"));
let imgs = [];
for (let i = 0; i < 50 && imgs.length < 4; i++) {
  await sleep(100);
  imgs = [...panel.querySelectorAll("img.nctalk-sticker[src]")].filter(i => i.alt.startsWith("cats"));
}
const footer = panel.querySelector(".nctalk-picker-footer")?.textContent || "";
imgs[0]?.closest(".nctalk-sticker-btn").click();
await sendCard();
resolve({ shown: imgs.length, footer, sent: await waitFile(c, "giphy-gif0.gif") });"""
    )
    assert r["shown"] >= 4, r
    assert "via Nextcloud" in r["footer"], r
    assert r["sent"] == "giphy-gif0.gif", r
    log = tb.requests()
    assert any(x["p"].endswith("/giphy-search-gifs/search") and x["q"].get("term") == "cats" for x in log)
    assert not any("/_test/giphy/" in x["p"] for x in log), "no direct GIPHY request while the server offers GIFs"


def test_picker_all_tab_rows_and_see_all(tb):
    gif_calls = lambda kind: [x for x in tb.requests() if x["p"].endswith(kind)]  # noqa: E731
    before = len(gif_calls("/giphy-search-gifs/search"))
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "all");
let gifs = [];
for (let i = 0; i < 50 && gifs.length < 3; i++) {
  await sleep(100);
  gifs = [...panel.querySelectorAll(".nctalk-all-gifs img.nctalk-sticker[src]")];
}
const heads = [...panel.querySelectorAll(".nctalk-all-head > span")].map(s => s.textContent);
const emoji = panel.querySelectorAll(".nctalk-all-emoji .nctalk-emoji").length;
panel.querySelectorAll(".nctalk-see-all")[1].click();
await poll(() => panel.querySelector(".nctalk-mode[selected]")?.dataset.mode === "gifs", 2000);
const mode = panel.querySelector(".nctalk-mode[selected]")?.dataset.mode;
const placeholder = panel.querySelector(".nctalk-emoji-search").placeholder;
panel.hidePopup();
resolve({ heads, emoji, gifs: gifs.length, mode, placeholder });"""
    )
    assert r["heads"] == ["Emoji", "GIFs", "Stickers"], r
    assert r["emoji"] == 8, r
    assert r["gifs"] == 3, "the popular GIFs, without a search"
    assert r["mode"] == "gifs" and r["placeholder"] == "Search GIFs", r
    trending = [x for x in tb.all_requests() if x["p"].endswith("/api/v1/gifs/trending")]
    assert trending, "popular GIFs come from the server's GIPHY app"
    assert len(gif_calls("/giphy-search-gifs/search")) == before, "no search before you type"
    log = tb.requests()
    assert not any("/_test/giphy/" in x["p"] for x in log), "no direct GIPHY request while the server offers GIFs"


def test_gif_tab_trending_with_infinite_scroll(tb):
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "gifs");
const tiles = () => panel.querySelectorAll(".nctalk-sticker-grid .nctalk-tile-gif").length;
await poll(() => tiles() >= 24, 5000);
await sleep(500); // no scrolling: no next page (it would come in this time)
const first = tiles();
const label = panel.querySelector(".nctalk-grid-label")?.textContent;
const grid = panel.querySelector(".nctalk-sticker-grid");
for (let round = 0; round < 3 && tiles() < 72; round++) {
  grid.scrollTop = grid.scrollHeight;
  const had = tiles();
  await poll(() => tiles() !== had, 5000);
}
grid.scrollTop = grid.scrollHeight; // at the end: no next page (it would come in this time)
await sleep(500);
const after = tiles();
const button = panel.querySelectorAll("button.nctalk-more").length;
panel.hidePopup();
resolve({ first, after, label, button });"""
    )
    assert r["label"] == "Trending" and r["first"] == 24, "one page until you scroll (each page is a GIPHY call)"
    assert r["after"] == 72 and r["button"] == 0, "scrolling loads the next pages, to the end (72), with no button"


def test_emoji_tab_one_list_and_the_category_bar_follows(tb):
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
const { panel } = await openPicker(c, "emoji");
const grid = panel.querySelector(".nctalk-emoji-grid");
await poll(() => grid.querySelectorAll(".nctalk-emoji").length >= 1000, 5000);
const count = grid.querySelectorAll(".nctalk-emoji").length;
const selected = () => panel.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat;
const atTop = selected();
const food = grid.querySelector('.nctalk-emoji-section[data-cat="3"]');
grid.scrollTop = food.offsetTop + 40;
grid.dispatchEvent(new win.Event("scroll"));
await poll(() => selected() === "3", 1000);
const scrolled = selected();
panel.querySelector('.nctalk-emoji-tab[data-cat="6"]').click();
await poll(() => selected() === "6", 1000);
const clicked = { selected: selected(), top: grid.scrollTop, label: grid.querySelector('.nctalk-emoji-section[data-cat="6"]').offsetTop };
panel.hidePopup();
resolve({ count, atTop, scrolled, clicked });"""
    )
    assert r["count"] > 1500, "all emoji in one list"
    assert r["scrolled"] == "3", r
    assert r["clicked"]["selected"] == "6" and abs(r["clicked"]["top"] - r["clicked"]["label"]) <= 1, r


def test_gif_goes_into_the_input_card_and_out_with_send(tb):
    start = time.time()
    r = tb.js(
        PICKER
        + """
const c = conv("GroupZed05");
const { v, panel } = await openPicker(c, "gifs");
let tile = null;
for (let i = 0; i < 50 && !tile; i++) {
  await sleep(100);
  tile = panel.querySelector(".nctalk-tile-gif img[src]")?.closest(".nctalk-sticker-btn");
}
const name = `giphy-tr${tile.title.split(" ").pop()}.gif`; // "Trending 3": the mock's GIF tr3
tile.click();
let chip = null;
for (let i = 0; i < 50 && !chip?.matches(":not([uploading])"); i++) {
  await sleep(100);
  chip = v.querySelector(".nctalk-chip-pic");
}
const card = { chip: !!chip, uploaded: !!chip && !chip.hasAttribute("uploading"), failed: !!chip?.hasAttribute("failed"),
  thumb: chip?.querySelector("img")?.src.startsWith("chrome://nctalkmedia/") };
const shownBefore = [...(await select(c)).convBrowser.contentDocument.querySelectorAll("img.nctalk-media")]
  .some(i => i.alt === name);
await sleep(500);
const at = Date.now();
v.inputBox.value = "Look at this";
[...v.querySelectorAll(".nctalk-tool.send")].find(b => b.checkVisibility()).click();
const cardEmpty = v.inputBox.value === "" && !v.querySelector(".nctalk-chip");
const d = (await select(c)).convBrowser.contentDocument;
const pics = () => [...d.querySelectorAll("img.nctalk-media")].filter(i => i.alt === name);
let pendingAt = 0;
for (let i = 0; i < 200 && !pendingAt; i++) {
  if (pics().length && c.pending.size) pendingAt = Date.now() - at;
  else await sleep(5);
}
const sent = await waitFile(c, name);
await poll(() => !c.pending.size, 2500);
await sleep(200);
const img = pics()[0];
const bubble = img?.closest(".bubble")?.textContent || "";
resolve({ name, card, shownBefore, sent, ms: Date.now() - at, caption: bubble.includes("Look at this"), cardEmpty,
  pendingAt, pendingLeft: c.pending.size, pictures: pics().length,
  input: v.inputBox.value, chips: v.querySelectorAll(".nctalk-chip").length, at });"""
    )
    assert r["card"] == {"chip": True, "uploaded": True, "failed": False, "thumb": True}, r
    assert not r["shownBefore"], "a click on a GIF sends nothing: it goes into the input card"
    name, tr = r["name"], r["name"][6:-4]
    assert r["sent"] == name and r["caption"], r
    assert r["input"] == "" and r["chips"] == 0 and r["cardEmpty"], "the card is empty at once after Send"
    assert 0 < r["pendingAt"] < 80, "the GIF is in the chat at once (before the server answers: 80 ms in the mock)"
    assert r["pendingLeft"] == 0 and r["pictures"] == 1, "the server's copy replaces the local one: no double"
    log = [x for x in tb.requests() if x["at"] >= start]
    sent_at = r["at"] / 1000
    upload = [x for x in log if x["m"] == "PUT" and x["p"].endswith(f"/GIFs/{name}")]
    assert upload and all(x["at"] < sent_at for x in upload), "the upload runs before Send"
    after = [x for x in log if x["at"] >= sent_at]
    assert [x["m"] for x in after if "/files_sharing/" in x["p"]] == ["POST"], "Send only shares the file"
    assert not any(x["m"] in ("PROPFIND", "PUT") for x in after), "no folder check and no upload after Send"
    proxy = [x for x in log if "/integration_giphy/" in x["p"] and f"/{tr}/" in x["p"]]
    # At most one download: the picker's (none when an earlier test put it into the cache). None for the upload.
    assert len(proxy) <= 1, proxy
    assert not any(x["p"].endswith(f"/{name}") and x["m"] == "GET" for x in after), "shown from the local copy"


def test_direct_giphy_only_after_consent(tb):
    r = tb.js(
        PICKER
        + """
const c = conv("GroupBet04");
// A server without the GIPHY app: a GifService whose client finds no GIPHY search provider.
const { GifService } = ChromeUtils.importESModule("resource://nctalk/core/talkGifs.mjs");
const { platform } = ChromeUtils.importESModule("resource://nctalk/modules/platformChrome.sys.mjs");
const serverGifs = acc.gifs;
acc.gifs = new GifService({
  client: Object.create(acc._client, { searchProviders: { value: async () => [] } }),
  prefs: platform.prefs,
  settings: { giphyKey: () => acc.getString("giphyKey"), giphyRating: () => "g" },
  files: acc.files,
  media: platform.media,
  live: () => true,
});
acc.imAccount.setString("giphyKey", "e2e-key-not-real");
const { panel } = await openPicker(c, "gifs");
const consent = panel.querySelector(".nctalk-consent-ok");
const text = panel.querySelector(".nctalk-consent")?.textContent || "";
consent?.click();
await poll(() => !panel.querySelector(".nctalk-consent-ok"), 2000);
const search = panel.querySelector(".nctalk-emoji-search");
search.value = "dogs";
search.dispatchEvent(new win.Event("input"));
let imgs = [];
for (let i = 0; i < 50 && imgs.length < 3; i++) {
  await sleep(100);
  imgs = [...panel.querySelectorAll("img.nctalk-sticker[src]")].filter(i => i.alt.startsWith("dogs"));
}
const footer = panel.querySelector(".nctalk-picker-footer")?.textContent || "";
panel.hidePopup();
acc.imAccount.setString("giphyKey", "");
Services.prefs.clearUserPref("extensions.nctalk.giphy.consent");
acc.gifs = serverGifs;
resolve({ consent: !!consent, text, shown: imgs.length, footer });"""
    )
    assert r["consent"] and "IP address" in r["text"], r
    assert r["shown"] == 3 and "GIFs by GIPHY" in r["footer"], r
    calls = [x for x in tb.requests() if x["p"] == "/_test/giphy/v1/gifs/search"]
    assert calls and all(x["q"].get("q") == "dogs" and x["q"].get("rating") == "g" for x in calls), calls


def test_account_settings_show_the_organisation_values_greyed_out(tb):
    r = tb.js("""
const { MailServices } = ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
const server = MailServices.accounts.accounts.map(a => a.incomingServer).find(s => s.type === "im" && s.wrappedJSObject?.imAccount?.protocol?.id === "prpl-nctalk") || MailServices.accounts.accounts.map(a => a.incomingServer).find(s => s.type === "im");
await win.MsgAccountManager("am-im.xhtml", server);
let page = null, seen = "";
for (let i = 0; i < 80 && !page; i++) {
  await sleep(150);
  const tab = doc.getElementById("tabmail").tabInfo.find(t => t.browser?.currentURI?.spec === "about:accountsettings");
  const d = tab?.browser.contentDocument.getElementById("contentFrame")?.contentDocument;
  seen = `${!!tab} ${d?.documentURI} ${d?.getElementById("server.server")?.value} ${d?.getElementById("server.server")?.disabled}`;
  if (d?.getElementById("server.server")?.disabled) page = d;
}
const f = id => page?.getElementById(id);
const out = !page ? seen : { server: f("server.server").value, serverOff: f("server.server").disabled,
  emoji: f("server.emojiFolder").value, emojiOff: f("server.emojiFolder").disabled,
  libraryOff: f("server.gifFolder").disabled };
const tabmail = doc.getElementById("tabmail");
tabmail.closeTab(tabmail.tabInfo.find(t => t.browser?.currentURI?.spec === "about:accountsettings"));
resolve(out);""")
    assert r == {
        "server": SERVER,
        "serverOff": True,
        "emoji": "Kingfisher/Emoji",
        "emojiOff": True,
        "libraryOff": False,
    }, r


DRAG = """
const group = doc.getElementById("conversationsGroup");
const itemOf = token => [...group.contacts].find(e => {
  const c = e.conv?.target;
  return c?.token === token && !c.threadId;
});
const fire = (type, el, y, dt) => {
  const ev = new win.DragEvent(type, { bubbles: true, cancelable: true, clientY: y, dataTransfer: dt });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
};
// Drag the chat fromTok to the upper ("before") or lower ("after") half of the chat toTok.
async function drag(fromTok, toTok, where) {
  const from = itemOf(fromTok), to = itemOf(toTok);
  const dt = new win.DataTransfer();
  const fr = from.getBoundingClientRect();
  fire("dragstart", from, fr.top + fr.height / 2, dt);
  const tr = to.getBoundingClientRect();
  const y = where === "after" ? tr.bottom - 2 : tr.top + 2;
  const allowed = fire("dragover", to, y, dt);
  const line = to.getAttribute("nctalk-drop");
  if (allowed) fire("drop", to, y, dt);
  fire("dragend", from, y, dt);
  await frames();
  return { allowed, line };
}
"""


def favorite_requests(tb, token):
    return [r["m"] for r in tb.requests() if r["p"].endswith(f"/room/{token}/favorite")]


def test_drag_a_group_to_a_new_place_sets_the_custom_order(tb):
    r = tb.js(
        LIST
        + DRAG
        + """
L.setSortMode(2, "name");
await frames();
const groups = tokensOf(2);
const last = groups[groups.length - 1];
const d = await drag(last, groups[0], "before");
const after = tokensOf(2);
L.resort(group);
await frames();
resolve({ d, last, after, again: tokensOf(2), mode: L.sortModeOf(2) });"""
    )
    assert r["d"]["allowed"] and r["d"]["line"] == "before", r
    assert r["after"][0] == r["last"], r
    assert r["again"] == r["after"], "the custom order stays"
    assert r["mode"] == "custom", r


def test_drag_a_group_into_favourites_and_back(tb):
    r = tb.js(
        LIST
        + DRAG
        + """
const into = await drag("GroupZed05", "GroupTeam1", "after");
await poll(() => tokensOf(0).includes("GroupZed05"), 3000);
const favs = tokensOf(0);
const refused = await drag("GroupZed05", tokensOf(1)[0], "before"); // a group into Direct messages
const out = await drag("GroupZed05", tokensOf(2)[0], "before");
await poll(() => !tokensOf(0).includes("GroupZed05"), 3000);
resolve({ into, favs, refused, out, groups: tokensOf(2), favsAfter: tokensOf(0) });"""
    )
    assert r["into"]["allowed"], r
    assert r["favs"].index("GroupZed05") == r["favs"].index("GroupTeam1") + 1, r
    assert not r["refused"]["allowed"], r
    assert r["out"]["allowed"] and r["groups"][0] == "GroupZed05", r
    assert "GroupZed05" not in r["favsAfter"], r
    assert favorite_requests(tb, "GroupZed05")[-2:] == ["POST", "DELETE"]


def test_drag_does_not_open_the_chat_and_a_click_does(tb):
    r = tb.js(
        LIST
        + DRAG
        + """
await select(conv("GroupFin02"));
const list = doc.getElementById("contactlistbox");
const selected = () => list.selectedItem?.conv?.target?.token;
const mouse = type => {
  const item = itemOf("GroupAlp03"); // a drag sorts the list again: Thunderbird then makes new items
  const rect = item.getBoundingClientRect();
  item.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0,
    clientX: rect.left + 20, clientY: rect.top + rect.height / 2 }));
};
mouse("mousedown");
const afterPress = selected();
await drag("GroupAlp03", tokensOf(2)[0], "before");
const afterDrag = selected();
mouse("mousedown");
mouse("mouseup");
mouse("click");
await poll(() => selected() === "GroupAlp03", 2000);
L.setSortMode(2, "recent");
resolve({ afterPress, afterDrag, afterClick: selected() });"""
    )
    assert r["afterPress"] == "GroupFin02", r
    assert r["afterDrag"] == "GroupFin02", r
    assert r["afterClick"] == "GroupAlp03", r


def test_right_click_adds_a_chat_and_a_participant_to_favourites(tb):
    r = tb.js(
        LIST
        + DRAG
        + """
const menu = doc.getElementById("buddyListContextMenu");
const item = itemOf("GroupBet04");
const r = item.getBoundingClientRect();
const ev = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: r.left + 20, clientY: r.top + 5 });
item.dispatchEvent(ev);
const shown = new Promise(res => menu.addEventListener("popupshown", res, { once: true }));
menu.openPopupAtScreen(r.left + 20, r.top + 5, true, ev);
await shown;
const fav = doc.getElementById("nctalk-fav-item");
const label = fav.getAttribute("label"), hidden = fav.hidden;
menu.hidePopup();
fav.doCommand();
await poll(() => tokensOf(0).includes("GroupBet04"), 3000);
const listFav = tokensOf(0).includes("GroupBet04");
await acc.setFavorite("GroupBet04", false);

await select(conv("GroupFin02"));
let person = null;
for (let i = 0; i < 50 && !person; i++) {
  person = [...doc.querySelectorAll("#nicklist richlistitem")].find(e => e.chatBuddy?.name === "dana");
  if (!person) await sleep(100);
}
const pr = person.getBoundingClientRect();
const pmenu = doc.getElementById("nctalk-participant-menu");
const pshown = new Promise(res => pmenu.addEventListener("popupshown", res, { once: true }));
person.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, screenX: 50, screenY: 50, clientX: pr.left + 10, clientY: pr.top + 5 }));
await pshown;
const plabel = pmenu.firstChild.getAttribute("label");
pmenu.hidePopup();
pmenu.firstChild.doCommand();
await poll(() => acc.rooms.get("DmDanax")?.isFavorite, 3000);
const personFav = !!acc.rooms.get("DmDanax")?.isFavorite;
await acc.setFavorite("DmDanax", false);
resolve({ label, hidden, listFav, plabel, personFav });"""
    )
    assert r["label"] == "Add to favourites" and not r["hidden"], r
    assert r["listFav"], r
    assert r["plabel"] == "Add Dana Mock to favourites", r
    assert r["personFav"], r
    assert favorite_requests(tb, "GroupBet04")[-2:] == ["POST", "DELETE"]
    assert favorite_requests(tb, "DmDanax")[-2:] == ["POST", "DELETE"]
    tb.js(LIST + 'L.setSortMode(2, "recent"); L.setSortMode(0, "name"); resolve(0);')


def test_participants_pane_shows_only_the_group_name(tb):
    r = tb.js("""
const c = conv("GroupFin02");
await select(c);
const el = doc.getElementById("nctalk-pane-title");
const first = el.textContent, visible = !el.hidden && el.getBoundingClientRect().height > 0;
const room = c.room;
c._applyRoom({ ...room, displayName: "Finance Team" });
await poll(() => el.textContent === "Finance Team", 1000);
const renamed = el.textContent;
c._applyRoom(room);
resolve({ first, visible, renamed, title: c.title });""")
    assert r["first"] == "Finance" and r["visible"], r
    assert r["renamed"] == "Finance Team", r
    assert "people" in r["title"], r


MEETING = """
const card = () => doc.getElementById("nctalk-meeting");
async function meetingOf(token) {
  await select(conv(token));
  for (let i = 0; i < 50; i++) {
    const c = card();
    if (c && !c.hidden && acc.events.cached(token) !== undefined) break;
    if (acc.events.cached(token) === null) break;
    await sleep(100);
  }
  const c = card();
  return c && !c.hidden
    ? { title: c.querySelector(".nctalk-meeting-title").textContent, when: c.querySelector(".nctalk-meeting-when").textContent,
        now: c.hasAttribute("nctalk-now"), elements: c.querySelectorAll("*").length }
    : null;
}
"""


def test_group_shows_its_next_meeting(tb):
    with open(os.path.join(HOSTILE, "hostile.json"), encoding="utf-8") as f:
        hostile = json.load(f)
    now = int(time.time())
    soon = now + 25 * 60
    # Thunderbird runs with the time zone of the tests. Between 23:35 and 00:00 the meeting starts on the next day.
    soon_day = "Today" if time.localtime(soon)[:3] == time.localtime(now)[:3] else "Tomorrow"
    tb.server(
        "/_test/events",
        [
            {
                "start": soon,
                "summary": "Sprint review",
                "location": f"{SERVER}/call/GroupAlp03",
                "calendarAppUrl": f"{SERVER}/apps/calendar/edit/abc",
            },
            {"start": now - 300, "summary": "Daily", "location": f"{SERVER}/index.php/call/GroupBet04"},
            {"start": now + 3600, "summary": hostile["names"][1], "location": f"{SERVER}/call/GroupZed05"},
            {"start": now + 7200, "summary": hostile["names"][0], "location": f"{SERVER}/call/GroupCal07"},
        ],
    )
    r = tb.js(
        MEETING
        + """
// Earlier tests opened these rooms: a new EventService, without their cached events.
const { EventService } = ChromeUtils.importESModule("resource://nctalk/core/talkEvents.mjs");
acc.events = new EventService({ client: acc._client, signal: new AbortController().signal, live: () => true, log: acc.log });
const M = ChromeUtils.importESModule("resource://nctalk/modules/talkUiMeeting.sys.mjs");
const soon = await meetingOf("GroupAlp03");
const opened = [];
const open = M.meetingLinks.open;
M.meetingLinks.open = url => opened.push(url);
const shown = new Promise(res => {
  const f = e => {
    if (e.target.id === "nctalk-meeting-menu") {
      doc.removeEventListener("popupshown", f);
      res();
    }
  };
  doc.addEventListener("popupshown", f);
});
card().dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, screenX: 40, screenY: 40 }));
await shown;
const m = doc.getElementById("nctalk-meeting-menu");
const label = m.firstChild.getAttribute("label");
m.hidePopup();
m.firstChild.doCommand();
M.meetingLinks.open = open;
const started = await meetingOf("GroupBet04");
const none = await meetingOf("GroupFin02");
const bidi = await meetingOf("GroupZed05");
const html = await meetingOf("GroupCal07");
resolve({ soon, label, opened, started, none, bidi, html, pwned: win.nctalkPwned || null,
  injected: doc.querySelectorAll("#nctalk-meeting img, #nctalk-meeting script").length });"""
    )
    assert r["soon"]["title"] == "Sprint review", r
    assert r["soon"]["when"].startswith(f"{soon_day} · ") and r["soon"]["when"].endswith(" min"), r
    assert not r["soon"]["now"], r
    assert r["label"] == "Open in Calendar" and r["opened"] == [f"{SERVER}/apps/calendar/edit/abc"], r
    assert r["started"]["now"] and r["started"]["when"].startswith("Now · started"), r
    assert r["none"] is None, r
    assert r["bidi"]["title"] == hostile["names"][1].replace("\u202e", ""), r
    assert r["html"]["title"] == hostile["names"][0] and r["html"]["elements"] == 4, r
    assert r["pwned"] is None and r["injected"] == 0, r


def click(tb, x, y):
    """A left click at (x, y) of the main window."""
    acts = [{"type": "pointerMove", "x": int(x), "y": int(y), "origin": "viewport"}]
    acts += [{"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]
    pointer = {"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": acts}
    tb.m.cmd("WebDriver:PerformActions", {"actions": [pointer]})
    tb.m.cmd("WebDriver:ReleaseActions")


NICKS = """
const nicks = () => [...doc.querySelectorAll("#nicklist richlistitem[nctalk-nick]")];
const looks = () => nicks().map(e => {
  const s = win.getComputedStyle(e);
  return { selected: e.selected, bg: s.backgroundColor, outline: s.outlineStyle };
});
"""


def test_participants_show_no_highlight(tb):
    """A click on a participant or on the empty pane, the focus and the mouse never highlight a participant."""
    where = tb.js(
        NICKS
        + """
await select(conv("GroupFin02"));
await poll(() => nicks().length >= 3, 5000);
const r = nicks()[1].getBoundingClientRect(), l = doc.getElementById("nicklist").getBoundingClientRect();
resolve({ row: [r.left + r.width / 2, r.top + r.height / 2], empty: [l.left + l.width / 2, l.bottom - 10] });"""
    )
    seen = []
    for x, y in (where["row"], where["empty"]):
        hover(tb, x, y)
        click(tb, x, y)
        seen.append(tb.js(NICKS + "resolve(looks());"))
    # The list selects its first row when it gets the focus without a current row.
    seen.append(
        tb.js(
            NICKS
            + """
const list = doc.getElementById("nicklist");
list.clearSelection();
list.currentItem = null;
doc.getElementById("contactlistbox").focus();
list.focus();
await frames();
InspectorUtils.addPseudoClassLock(nicks()[2], ":hover");
InspectorUtils.addPseudoClassLock(list, ":hover");
const ls = win.getComputedStyle(list);
const frame = { appearance: ls.appearance, border: ls.borderTopColor, outline: ls.outlineStyle };
const out = looks().map(n => ({ ...n, frame }));
InspectorUtils.removePseudoClassLock(nicks()[2], ":hover");
InspectorUtils.removePseudoClassLock(list, ":hover");
resolve(out);"""
        )
    )
    hover(tb, 5, 5)
    assert all(any(n["selected"] for n in rows) for rows in seen[::2]), seen  # the test made a selection
    assert all(n["bg"] == "rgba(0, 0, 0, 0)" and n["outline"] == "none" for rows in seen for n in rows), seen
    # The native frame of the list (blue on hover and focus in KDE Breeze) is off.
    assert seen[2][0]["frame"] == {"appearance": "none", "border": "rgba(0, 0, 0, 0)", "outline": "none"}, seen[2]


def test_fast_sends_stay_in_your_block(tb):
    """The server's copy replaces the local copy of the first message of a block while the next ones still wait."""
    r = tb.js("""
const note = conv("NoteSelf01");
const view = await select(note);
const cdoc = view.convBrowser.contentDocument;
const ref = i => "f".repeat(63) + i;
note.systemLine("e2e: fast sends"); // the next message starts a new block (as after a pause)
for (const i of [1, 2, 3]) note._showPending(`fast ${i}`, ref(i));
await settled(view);
const followers = cdoc.querySelectorAll(`.msg[data-remote-id="p${ref(1)}"] .bubble.next`).length;
note.dropPending(ref(1));
note._showPending("fast 4", ref(4));
await settled(view);
const mine = [...cdoc.querySelectorAll("#Chat .bubble")].filter(b => /fast [1-4]/.test(b.textContent));
const out = {
  followers,
  texts: mine.map(b => b.querySelector(".text").textContent.trim()),
  inBlock: mine.every(b => b.closest(".msg.outgoing")),
  head: mine[0]?.closest(".msg")?.dataset.remoteId === "p" + ref(2),
};
for (const i of [2, 3, 4]) note.dropPending(ref(i));
resolve(out);""")
    assert r == {"followers": 2, "texts": ["fast 2", "fast 3", "fast 4"], "inBlock": True, "head": True}, r


def press(tb, key):
    """A key press in the main window (WebDriver key value, for example "\\ue00c" for Escape)."""
    keys = {"type": "key", "id": "kb", "actions": [{"type": "keyDown", "value": key}, {"type": "keyUp", "value": key}]}
    tb.m.cmd("WebDriver:PerformActions", {"actions": [keys]})
    tb.m.cmd("WebDriver:ReleaseActions")


def test_escape_closes_a_talk_chat_and_the_kingfisher_perches(tb):
    """A click on a chat puts the focus into its input box. Escape there closes the chat, each time."""
    where = tb.js("""
await select(conv("GroupTeam1"));
const item = doc.getElementById("conversationsGroup").contactsById[ui(conv("GroupFin02")).id];
item.scrollIntoView({ block: "center" });
await frames();
const r = item.getBoundingClientRect();
resolve([r.left + r.width / 2, r.top + r.height / 2]);""")
    state = """
const list = doc.getElementById("contactlistbox");
resolve({ open: list.selectedItem?.conv?.target?.token || "", focus: doc.activeElement?.localName,
  screen: !doc.getElementById("noConvScreen").hidden });"""
    rounds = []
    for _ in range(3):
        click(tb, *where)
        in_chat = "if (!list.selectedItem || doc.activeElement === list) return resolve(null); resolve({"
        opened = tb.wait(state.replace("resolve({", in_chat), seconds=5)
        press(tb, "\ue00c")
        rounds.append((opened, tb.js(state)))
    for opened, closed in rounds:
        assert opened and opened["open"] == "GroupFin02" and not opened["screen"], rounds
        assert closed == {"open": "", "focus": "richlistbox", "screen": True}, rounds
    r = tb.js("""
const perch = doc.getElementById("nctalk-perch");
const bird = perch?.querySelector(".nctalk-perch-bird");
await poll(() => !bird || bird.complete, 5000);
resolve({
  selected: !!doc.getElementById("contactlistbox").selectedItem,
  screen: !doc.getElementById("noConvScreen").hidden,
  parent: perch?.parentNode?.id,
  next: perch?.nextElementSibling?.id,
  height: Math.round(perch?.getBoundingClientRect().height || 0),
  loaded: bird?.naturalWidth || 0,
  icon: win.getComputedStyle(doc.getElementById("noConvBox")).backgroundImage,
});""")
    expected = {"selected": False, "screen": True, "parent": "noConvScreen", "next": "noConvBox", "height": 200}
    assert r == {**expected, "loaded": 320, "icon": "none"}, r


def test_kingfisher_marks_the_start_of_a_conversation(tb):
    """A history that goes back to the first message starts with the mark. A longer history has no mark."""
    r = tb.js("""
async function markOf(token) {
  const view = await select(conv(token));
  const cdoc = view.convBrowser.contentDocument;
  const styled = () => [...cdoc.styleSheets].some(st => st.href === "chrome://nctalkstyle/content/main.css");
  await poll(() => styled() && cdoc.querySelector("#Chat .msg"), 5000);
  const marks = cdoc.querySelectorAll('.status[data-remote-id="nctalk-start"]');
  return {
    marks: marks.length,
    first: !!marks[0] && cdoc.querySelector("#Chat .status, #Chat .msg") === marks[0],
    text: marks[0]?.innerText.trim() || "", // the time is hidden
    bird: marks[0] ? cdoc.defaultView.getComputedStyle(marks[0], "::before").backgroundImage : "",
  };
}
const bo = [...acc.rooms.values()].find(r => r.type === 1 && r.name === "bo").token;
resolve({ short: await markOf(bo), long: await markOf("GroupFin02") });""")
    short = r["short"]
    assert short["marks"] == 1 and short["first"] and short["text"] == "Start of the conversation.", r
    assert short["bird"] == 'url("chrome://nctalkstyle/content/kingfisher.png")', r
    assert r["long"]["marks"] == 0, r


def test_auto_update_finds_and_installs_a_newer_version(tb):
    # A copy of the installed build with a higher version, offered by updates.json on the fake server.
    with open(os.path.join(os.path.dirname(RUN), "..", "manifest.json")) as f:
        version = json.load(f)["version"]
    major, minor, patch = (int(x) for x in version.split("."))
    newer = f"{major}.{minor}.{patch + 1}"
    src = os.path.join(RUN, "e2e", "profile", "extensions", ADDON_ID + ".xpi")
    dst = os.path.join(RUN, "updates", f"kingfisher-talk-{newer}.xpi")
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = zin.read(info)
            if info.filename == "manifest.json":
                manifest = json.loads(data)
                manifest["version"] = newer
                data = json.dumps(manifest).encode()
            zout.writestr(info, data)
    with open(dst, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    updates = {
        "addons": {
            ADDON_ID: {
                "updates": [
                    {
                        "version": newer,
                        "update_link": f"https://127.0.0.1:8443/_test/updates/{os.path.basename(dst)}",
                        "update_hash": f"sha256:{digest}",
                    }
                ]
            }
        }
    }
    with open(os.path.join(RUN, "updates", "updates.json"), "w") as f:
        json.dump(updates, f)
    r = tb.m.js(
        """
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const [id] = args;
const addon = await AddonManager.getAddonByID(id);
const install = await new Promise(res => addon.findUpdates({
  onUpdateAvailable: (a, i) => res(i), onNoUpdateAvailable: () => res(null), onUpdateFinished: () => {},
}, AddonManager.UPDATE_WHEN_USER_REQUESTED));
if (!install) return resolve({ found: null });
const found = install.version;
await install.install();
resolve({ found, installed: (await AddonManager.getAddonByID(id)).version });""",
        ADDON_ID,
    )
    assert r["found"] == newer, r
    assert r["installed"] == newer, r


def test_zz_only_the_server_is_contacted(tb):
    """Privacy: in the whole session, Thunderbird with the add-on contacted only the (fake) Talk server. Thunderbird's
    own Mozilla services are left out. Runs last (zz)."""
    hosts = tb.js("""
const e = Services.obs.enumerateObservers("http-on-modify-request");
let found = null;
while (e.hasMoreElements()) {
  const o = e.getNext();
  if (o.wrappedJSObject?.marker === "nctalk-e2e-hosts") found = o.wrappedJSObject.hosts;
}
resolve(found);""")
    assert hosts, "the request observer was installed"
    mozilla = re.compile(r"\.(mozilla\.(org|com|net)|firefox\.com|thunderbird\.net|mozaws\.net)(:\d+)?$")
    other = {h: n for h, n in hosts.items() if h != "https://127.0.0.1:8443" and not mozilla.search(h)}
    assert other == {}, f"requests to other hosts: {other}"
