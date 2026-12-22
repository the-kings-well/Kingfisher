"""The input card of the Talk page: the formatted input box, the Markdown that you type, the format
row and its shortcuts, the @ list, reply, edit and delete, paste and drop, files, and the text of each conversation.
The tests run after test_basics.py, which sets up the account."""

import re

import pytest
from common import (
    BACKSPACE,
    CTRL,
    DOWN,
    END,
    ENTER,
    ESCAPE,
    PAGE_UP,
    SHIFT,
    STILL,
    UP,
    VIEW,
    open_chat,
)
from lab import poll
from space import APP

GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"

# Page script part: the input box, your messages as Talk has them, the chips, and a paste.
BOX = """
const box = $('#input');
const text = () => box.textContent.replace(/\\u200b/g, "").replace(/\\u00a0/g, " ");
const mineRaw = (token, word) => app.session.conversation(token).entries
  .filter(e => e.kind === "msg" && e.own && e.id && e.raw.includes(word)).map(e => ({ id: e.id, raw: e.raw }));
const chips = () => [...$('#chips').children].map(x => x.querySelector("img") ? "img:" + x.title
  : x.querySelector(".nctalk-chip-name").textContent);
// Gecko gives a script-made paste event no clipboard data: the test puts its DataTransfer on the event.
const paste = dt => {
  const e = new w.ClipboardEvent("paste", { bubbles: true, cancelable: true });
  w.Object.defineProperty(e, "clipboardData", { value: dt });
  return box.dispatchEvent(e);
};
// Select the characters from..to of the text of the box.
const selectText = (from, to) => {
  const walk = w.document.createTreeWalker(box, 4);
  const range = w.document.createRange();
  let at = 0;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const end = at + n.length;
    if (from >= at && from <= end) range.setStart(n, from - at);
    if (to >= at && to <= end) { range.setEnd(n, to - at); break; }
    at = end;
  }
  const sel = w.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
};
const on = () => [...w.document.querySelectorAll("#format .nctalk-fmt[selected]")].map(b => b.classList[1]);
"""


@pytest.fixture(autouse=True, scope="module")
def talk_page(tb):
    """The Talk page is open."""
    tb.open_space()


def clear(tb):
    """Select all in the input box and delete it."""
    tb.press("a", (CTRL,))
    tb.press(BACKSPACE)
    assert tb.wait(APP, BOX + "return text() === '';")


def open_card(tb, token, empty=True):
    """Open the conversation and wait for the focus in its input box. empty: empty the box."""
    open_chat(tb, token)
    assert tb.wait(APP, "return w.document.activeElement.id === 'input';")
    if empty:
        clear(tb)


def typed(tb, keys, tail=None):
    """Type `keys` and wait until the text of the box ends with `tail` (the keys reach the page after the call)."""
    tb.type(keys)
    tail = keys if tail is None else tail
    assert tb.wait(APP, BOX + "return text().endsWith(args[0]);", tail), tail


def sent(tb, token, word):
    """Your newest message in the conversation with `word`, as Talk has it: {id, raw}."""
    return tb.wait(APP, BOX + "return mineRaw(args[0], args[1]).at(-1);", token, word)


def show_format_row(tb):
    if tb.page(APP, "return $('#format').hidden;"):
        tb.click(APP, "#formatButton")
    assert tb.wait(APP, "return !$('#format').hidden;")


def test_mention_a_person_with_the_at_list(tb):
    """@ and the start of a name show the people of the conversation. Enter picks one and does not send. The message
    goes out with Talk's mention. Escape closes the list and keeps the conversation open."""
    open_card(tb, "GroupTeam1")
    names = "const n = [...w.document.querySelectorAll('#mentionList .nctalk-mention-name')].map(x => x.textContent);"
    tb.type("@")
    everyone = tb.wait(APP, names + "return !$('#mentionList').hidden && n.length > 3 && n;")
    assert everyone and everyone[0] == "Project Team" and "Alex Example" in everyone, everyone
    tb.press(BACKSPACE)
    typed(tb, "Hi @al")
    # "@al": Alex first; everyone ("all" starts with "al", as in Talk) after the people
    matched = tb.wait(APP, names + "return n[0] === 'Alex Example' && n;")
    assert matched == ["Alex Example", "Project Team"], matched
    tb.press(ENTER)
    picked = tb.page(
        APP,
        BOX + "return { text: text(), open: !$('#mentionList').hidden, unit: box.querySelector('[data-mention]')"
        "?.textContent, editable: box.querySelector('[data-mention]')?.getAttribute('contenteditable') };",
    )
    assert picked["text"].startswith("Hi @Alex Example") and not picked["open"], picked
    assert picked["unit"] == "@Alex Example" and picked["editable"] == "false", picked
    assert not [r for r in tb.session.requests() if r["m"] == "POST" and "/chat/GroupTeam1" in r["p"]], "not sent"
    typed(tb, "please look")
    tb.click(APP, "#send")
    assert tb.session.wait_request(lambda r: r["m"] == "POST" and r["p"].endswith("/chat/GroupTeam1"))
    mention = tb.session.server("/_test/mentions")[-1]
    assert mention["message"] == "Hi {mention-user1} please look", mention
    assert mention["params"]["mention-user1"]["id"] == "alex", mention
    tb.type("@")
    assert tb.wait(APP, "return !$('#mentionList').hidden;")
    tb.press(ESCAPE)
    closed = tb.wait(APP, "return $('#mentionList').hidden && { chat: w.document.body.dataset.chat };")
    assert closed == {"chat": "GroupTeam1"}, "Escape closes the list, not the conversation"
    clear(tb)


def test_format_shortcuts(tb):
    """Ctrl+B and Ctrl+Shift+X format the selection; Talk gets the Markdown signs."""
    open_card(tb, "NoteSelf01")
    typed(tb, "one two")
    tb.page(APP, BOX + "selectText(4, 7);")
    tb.press("b", (CTRL,))
    tb.page(APP, BOX + "selectText(0, 3);")
    tb.press("x", (CTRL, SHIFT))
    shown = tb.page(
        APP, BOX + "return [box.querySelector('b')?.textContent, box.querySelector('s, strike')?.textContent];"
    )
    assert shown == ["two", "one"], shown
    tb.press(END)
    tb.press(ENTER)
    assert sent(tb, "NoteSelf01", "two")["raw"] == "~~one~~ **two**"


def test_format_row_lists_and_code_and_the_edit_shows_them_again(tb):
    """The input box shows the formatting without Markdown signs; Talk gets Markdown. Edit shows the format again."""
    open_card(tb, "NoteSelf01")
    show_format_row(tb)
    titles = tb.page(APP, "return [...w.document.querySelectorAll('#format .nctalk-fmt')].map(b => b.title);")
    assert titles[:3] == ["Bold (Ctrl+B)", "Italic (Ctrl+I)", "Strikethrough (Ctrl+Shift+X)"], titles
    typed(tb, "Agenda ")
    tb.press("b", (CTRL,))
    typed(tb, "today")
    tb.press("b", (CTRL,))
    tb.press(ENTER, (SHIFT,))
    tb.click(APP, "#format .nctalk-fmt.ul")
    typed(tb, "first" + ENTER + "second" + ENTER + ENTER + "call ", "call ")  # an empty item ends the list
    tb.click(APP, "#format .nctalk-fmt.code")
    typed(tb, "run()")
    shown = tb.page(APP, BOX + "return { html: box.innerHTML, text: text() };")
    assert "<b" in shown["html"] and "<li>" in shown["html"] and "<code" in shown["html"], shown
    assert not re.search(r"[*`]", shown["text"]), "the box shows no Markdown signs"
    tb.press(ENTER)
    msg = sent(tb, "NoteSelf01", "Agenda")
    assert msg["raw"] == "Agenda **today**\n- first\n- second\ncall `run()`", msg
    assert tb.page(APP, BOX + "return box.hasAttribute('empty') && text() === '';"), "the box is empty after Send"
    items = tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Edit message", frame="#view")
    labels = [i["label"] for i in items]
    assert labels[8:] == ["Reply", "Edit message", "Delete message…", "Copy text"], items
    edit = tb.wait(
        APP,
        BOX + "return box.querySelector('b') && { bold: box.querySelector('b').textContent, items: "
        "box.querySelectorAll('li').length, code: box.querySelector('code')?.textContent, text: text() };",
    )
    assert edit["bold"] == "today" and edit["items"] == 2 and edit["code"] == "run()", edit
    assert not re.search(r"[*`]", edit["text"]), edit
    tb.type(" now" + ENTER)
    edits = poll(lambda: tb.session.server("/_test/edits"), 10)
    assert edits and edits[-1]["message"] == "Agenda **today**\n- first\n- second\ncall `run()` now", edits


def test_typed_markdown_becomes_the_format(tb):
    """Markdown that you type becomes its format at once; Ctrl+Z gives the signs back."""
    open_card(tb, "NoteSelf01")
    state = BOX + "return { html: box.innerHTML, text: text(), lang: box.querySelector('pre')?.dataset.lang || '' };"

    def fresh(keys, tail):
        clear(tb)
        typed(tb, keys, tail)
        return tb.page(APP, state)

    inline = fresh("Say **hi** and *you*, ~~no~~ and `x` now", "x now")
    tags = tb.page(APP, BOX + "return ['b', 'i', 's', 'code'].map(t => box.querySelector(t)?.textContent);")
    assert tags == ["hi", "you", "no", "x"], (tags, inline)
    assert not re.search(r"[*~`]", inline["text"]), "the box shows no Markdown signs"
    tb.press(ENTER)
    assert sent(tb, "NoteSelf01", "Say ")["raw"] == "Say **hi** and *you*, ~~no~~ and `x` now"
    fresh("~~no~~", "no")
    tb.press("z", (CTRL,))
    undo = tb.wait(APP, state.replace("return {", "if (text() !== '~~no~~') return null; return {"))
    assert undo and "<s>" not in undo["html"], undo
    assert "<ul><li>one" in fresh("- one", "one")["html"]
    assert "<ol><li>one" in fresh("1. one", "one")["html"]
    assert "<blockquote" in fresh("> said", "said")["html"]
    plain = fresh("snake_case_name and 2 * 3 * 4", "4")
    assert "<i>" not in plain["html"] and plain["text"] == "snake_case_name and 2 * 3 * 4", plain
    assert fresh("```python" + ENTER + "print(1)", "print(1)")["lang"] == "python"
    tb.press(ENTER)
    tb.press(ENTER)  # the empty last line ends the code block
    tb.press(ENTER)
    assert sent(tb, "NoteSelf01", "print(1)")["raw"] == "```python\nprint(1)\n```"


def test_a_custom_emoji_shows_as_its_image_in_the_input_box(tb):
    """A custom emoji that you type, pick or edit shows as its image, but not in code. Ctrl+Z gives the text back.
    A large image loads as a preview of the server."""
    open_card(tb, "NoteSelf01")
    images = "const imgs = [...box.querySelectorAll('img')].filter(i => i.naturalWidth > 0).map(i => i.alt);"
    tb.page(
        APP,
        "await app.settings.set({ customEmoji: true });"
        "return !!(await poll(() => app.session.emoji.now().has('e2eLarge'), 5000));",
    )
    try:
        typed(tb, "Look :e2eLarge", ":e2eLarge")
        tb.type(":")
        assert tb.wait(APP, BOX + images + "return imgs.length === 1 && !text().includes(':');"), "typed"
        previews = [
            r for r in tb.session.requests() if r["p"] == "/index.php/core/preview" and r["q"].get("x") == "128"
        ]
        assert previews and not [r for r in tb.session.requests() if r["p"].endswith("e2eLarge.png")], previews
        tb.press("z", (CTRL,))
        assert tb.wait(APP, BOX + "return !box.querySelector('img') && text() === 'Look :e2eLarge:';"), "undo"

        clear(tb)
        typed(tb, "Look `:e2eLarge:` ", ":e2eLarge: ")
        assert not tb.page(APP, BOX + "return !!box.querySelector('img');"), "no image in code"
        tb.click(APP, "#emojiButton")
        cell = '#nctalk-emoji-panel .nctalk-custom[title=":e2eLarge:"]'
        assert tb.wait(APP, "return !!$('#nctalk-emoji-panel .nctalk-emoji-tab[data-cat=\"custom\"]');")
        tb.click(APP, '#nctalk-emoji-panel .nctalk-emoji-tab[data-cat="custom"]')
        assert tb.wait(APP, f"return $('{cell}')?.querySelector('img').naturalWidth > 0;"), "the picker"
        tb.click(APP, cell)
        assert tb.wait(APP, BOX + images + "return imgs.length === 1;"), "picked"
        typed(tb, " party")
        tb.press(ENTER)
        msg = sent(tb, "NoteSelf01", "party")
        assert msg["raw"] == "Look `:e2eLarge:` :e2eLarge: party", msg
        body = tb.page(
            APP,
            "const r = await app.session.client.api.ocs('GET', '/ocs/v2.php/apps/spreed/api/v1/chat/NoteSelf01',"
            " { query: { lookIntoFuture: 0, limit: 5 } }); return r.data.find(m => m.id === args[0])?.message;",
            msg["id"],
        )
        image = r"!\[:e2eLarge:\]\(https://127\.0\.0\.1:8443/index\.php/core/preview\?fileId=\d+&x=64&y=64&a=1\)"
        assert re.fullmatch(rf"Look `:e2eLarge:` {image} party", body), body

        tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Edit message", frame="#view")
        assert tb.wait(APP, BOX + images + "return imgs.length === 1 && text().endsWith('party');"), "edit"
        tb.press(ESCAPE)
        tb.page(APP, BOX + "const dt = new w.DataTransfer(); dt.setData('text/plain', 'a :e2eLarge: b'); paste(dt);")
        assert tb.wait(APP, BOX + images + "return imgs.length === 1 && text() === 'a  b';"), "paste"
        clear(tb)
    finally:
        tb.page(APP, "await app.settings.set({ customEmoji: false });")


def test_format_buttons_show_the_format_at_the_cursor(tb):
    """A format button is selected while its format is on at the cursor, also before you type."""
    open_card(tb, "NoteSelf01")
    show_format_row(tb)
    clear(tb)
    now = lambda: tb.page(APP, BOX + "await sleep(50); return on();")  # noqa: E731
    typed(tb, "plain ")
    assert now() == []
    tb.click(APP, "#format .nctalk-fmt.bold")
    assert now() == ["bold"], "on before you type"
    typed(tb, "bold")
    assert now() == ["bold"]
    tb.press("b", (CTRL,))
    typed(tb, " after")
    assert now() == []
    tb.page(APP, BOX + "w.getSelection().collapse(box.querySelector('b').firstChild, 2);")
    assert now() == ["bold"]
    clear(tb)
    typed(tb, "- item `x`", "item x")
    tb.page(APP, BOX + "w.getSelection().collapse(box.querySelector('code').firstChild, 1);")
    assert now() == ["code", "ul"]
    assert tb.page(APP, "return $('#format .nctalk-fmt.code').getAttribute('aria-pressed');") == "true"
    clear(tb)


def test_a_link_of_the_format_row(tb):
    """Link: the selected text links to the address that you type."""
    open_card(tb, "NoteSelf01")
    show_format_row(tb)
    clear(tb)
    typed(tb, "the docs")
    tb.page(APP, BOX + "selectText(4, 8);")
    tb.click(APP, "#format .nctalk-fmt.link")
    assert tb.wait(APP, "return $('#link').open && $('#linkInput').value;") == "https://"
    tb.type("https://example.org/docs" + ENTER)
    link = tb.wait(APP, BOX + "const a = box.querySelector('a'); return a && [a.textContent, a.getAttribute('href')];")
    assert link == ["docs", "https://example.org/docs"], link
    tb.press(END)
    tb.press(ENTER)
    assert sent(tb, "NoteSelf01", "the ")["raw"] == "the [docs](https://example.org/docs)"


def test_paste_html_keeps_the_formatting(tb):
    """HTML from another program goes into the box with its formatting, without scripts and pictures."""
    open_card(tb, "NoteSelf01")
    r = tb.page(
        APP,
        BOX
        + """
const dt = new w.DataTransfer();
dt.setData("text/html", '<p>A <b>bold</b> word <img src="https://evil.example/x.png" onerror="alert(1)"></p>'
  + '<ul><li>one</li><li>two</li></ul><script>window.nctalkPwned = 1</script>');
dt.setData("text/plain", "A bold word one two");
paste(dt);
await poll(() => box.querySelector("li"));
return { bold: box.querySelector("b")?.textContent, items: box.querySelectorAll("li").length,
  img: !!box.querySelector("img"), script: !!box.querySelector("script"), pwned: !!w.nctalkPwned };
""",
    )
    assert r == {"bold": "bold", "items": 2, "img": False, "script": False, "pwned": False}, r
    tb.press(END, (CTRL,))
    tb.press(ENTER)
    tb.press(ENTER)  # the empty item ends the list
    tb.press(ENTER)
    assert sent(tb, "NoteSelf01", "bold")["raw"] == "A **bold** word\n- one\n- two"


def test_paste_a_picture_drop_a_file_and_attach_a_file(tb):
    """A pasted picture, a file dropped on the messages and a file of the file picker become chips. Send uploads
    them into the private folder and shares them, with the text as the caption of the first."""
    open_card(tb, "GroupBet04")
    r = tb.page(
        APP,
        VIEW
        + BOX
        + f"""
const bytes = Uint8Array.from(atob("{GIF_B64}"), ch => ch.charCodeAt(0));
let dt = new w.DataTransfer();
dt.items.add(new w.File([bytes], "image.gif", {{ type: "image/gif" }}));
paste(dt);
const pasted = chips();
// Text with a picture (a copy from an office program): the text
dt = new w.DataTransfer();
dt.setData("text/plain", "words");
dt.items.add(new w.File([bytes], "image.gif", {{ type: "image/gif" }}));
paste(dt);
const textPaste = {{ chips: chips().length, text: text() }};
// Drop on the messages
dt = new w.DataTransfer();
dt.items.add(new w.File(["some notes"], "notes.txt", {{ type: "text/plain" }}));
const dv = d.defaultView;
d.body.dispatchEvent(new dv.DragEvent("dragover", {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
const marked = $('#composer').hasAttribute("drop");
d.body.dispatchEvent(new dv.DragEvent("drop", {{ dataTransfer: dt, bubbles: true, cancelable: true }}));
// The file picker
const picker = $('#filePicker');
dt = new w.DataTransfer();
dt.items.add(new w.File(["x".repeat(3000)], "report.txt", {{ type: "text/plain" }}));
picker.files = dt.files;
picker.dispatchEvent(new w.Event("change"));
return {{ pasted, textPaste, marked, unmarked: !$('#composer').hasAttribute("drop"), all: chips() }};
""",
    )
    assert len(r["pasted"]) == 1 and re.match(r"img:Pasted image .*\.gif$", r["pasted"][0]), r
    assert r["textPaste"] == {"chips": 1, "text": "words"}, "text with a picture goes in as text"
    assert r["marked"] and r["unmarked"], r
    assert r["all"][1:] == ["📄 notes.txt", "📄 report.txt"], r
    clear(tb)
    typed(tb, "see these")
    tb.click(APP, "#send")
    assert tb.wait(APP, BOX + "return !chips().length && text() === '';", seconds=15), "the card empties"

    def shared():
        found = [x for x in tb.session.requests() if x["m"] == "POST" and x["p"].endswith("/shares")]
        return found if len(found) == 3 else None

    assert poll(shared, 15), "each file shared"
    log = tb.session.requests()
    puts = [x["p"] for x in log if x["m"] == "PUT"]
    assert any("Pasted%20image" in p for p in puts), puts
    assert any(p.endswith("/notes.txt") for p in puts) and any(p.endswith("/report.txt") for p in puts), puts
    caption = tb.wait(APP, BOX + "return mineRaw('GroupBet04', 'see these').length;")
    assert caption == 1, "the caption goes with the first file"


def test_edit_a_message_in_the_input_box(tb):
    """Edit message: the input box shows the text (a mention as @Name, line breaks). Escape cancels and the draft
    comes back; Enter saves."""
    open_card(tb, "GroupTeam1")
    typed(tb, 'Edit-me for @"alex"')
    tb.press(ENTER, (SHIFT,))
    tb.type("second line" + ENTER)
    msg = sent(tb, "GroupTeam1", "Edit-me")
    typed(tb, "half-typed draft")
    banner = "return !$('#replyBanner').hidden && $('#replyBanner').textContent;"
    tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Edit message", frame="#view")
    assert "Edit message" in tb.wait(APP, banner)
    shown = tb.page(
        APP,
        BOX
        + "return { lines: [...box.children].map(l => l.textContent), unit: !!box.querySelector('[data-mention]') };",
    )
    assert shown == {"lines": ["Edit-me for @Alex Example", "second line"], "unit": True}, shown
    tb.press(ESCAPE)
    cancelled = tb.wait(
        APP, BOX + "return $('#replyBanner').hidden && { text: text(), chat: w.document.body.dataset.chat };"
    )
    assert cancelled == {"text": "half-typed draft", "chat": "GroupTeam1"}, cancelled
    tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Edit message", frame="#view")
    assert tb.wait(APP, banner)
    tb.type(" and more" + ENTER)
    saved = tb.wait(APP, BOX + "return $('#replyBanner').hidden && text();")
    assert saved == "half-typed draft", saved
    edited = (
        VIEW
        + "const t = d.querySelector(`[data-remote-id='${args[0]}']`)?.textContent || ''; return t.includes('(edited)') && t;"
    )
    bubble = tb.wait(APP, edited, msg["id"])
    assert "and more" in bubble and "Alex Example" in bubble, bubble
    edits = tb.session.server("/_test/edits")
    assert len(edits) == 1 and edits[0]["id"] == msg["id"], edits
    assert edits[0]["message"] == "Edit-me for {mention-user1}\nsecond line and more", edits
    assert edits[0]["params"]["mention-user1"]["id"] == "alex", edits
    clear(tb)


def test_reply_shows_a_banner_and_goes_with_the_message(tb):
    """Reply: the banner names the person; Escape in the empty box cancels it. The message goes out as a reply."""
    open_card(tb, "GroupFin02")
    theirs = "return app.session.conversation('GroupFin02').entries.filter(e => e.kind === 'msg' && !e.own && e.id).at(-1).id;"
    rid = tb.page(APP, theirs)
    banner = "return !$('#replyBanner').hidden && $('#replyBanner').textContent;"
    tb.context_menu(APP, f'[data-remote-id="{rid}"]', "Reply", frame="#view")
    assert "Replying to " in tb.wait(APP, banner)
    assert tb.page(APP, "return w.document.activeElement.id;") == "input"
    tb.press(ESCAPE)
    assert tb.wait(APP, "return $('#replyBanner').hidden && w.document.body.dataset.chat;") == "GroupFin02"
    tb.context_menu(APP, f'[data-remote-id="{rid}"]', "Reply", frame="#view")
    assert tb.wait(APP, banner)
    tb.type("Agreed" + ENTER)
    post = tb.session.wait_request(lambda r: r["m"] == "POST" and r["p"].endswith("/chat/GroupFin02"))
    assert post
    quote = tb.wait(
        APP,
        "const e = app.session.conversation('GroupFin02').entries.filter(e => e.own && e.id && e.raw === 'Agreed').at(-1);"
        " return e && { quote: !!e.quote, banner: $('#replyBanner').hidden };",
    )
    assert quote == {"quote": True, "banner": True}, quote


def test_delete_asks_first(tb):
    """Delete message…: the question with Delete and Cancel. Cancel keeps the message; Delete deletes it."""
    open_card(tb, "NoteSelf01")
    tb.type("Delete me soon" + ENTER)
    msg = sent(tb, "NoteSelf01", "Delete me soon")
    tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Delete message…", frame="#view")
    asked = tb.wait(APP, "return $('#confirm').open && [$('#confirmTitle').textContent, $('#confirmOk').textContent];")
    assert asked == ["Delete this message for everyone?", "Delete"], asked
    tb.click(APP, "#confirm button[value=cancel]")
    assert tb.wait(APP, "return !$('#confirm').open;")
    assert tb.session.server("/_test/deletes") == []
    tb.context_menu(APP, f'[data-remote-id="{msg["id"]}"]', "Delete message…", frame="#view")
    assert tb.wait(APP, "return $('#confirm').open;")
    tb.click(APP, "#confirmOk")
    gone = (
        VIEW
        + "return !(d.querySelector(`[data-remote-id='${args[0]}']`)?.textContent || '').includes('Delete me soon');"
    )
    assert tb.wait(APP, gone, msg["id"])
    assert [x["id"] for x in tb.session.server("/_test/deletes")] == [msg["id"]]


def test_keys_move_the_cursor_and_scroll_the_messages_from_the_empty_box(tb):
    """Up moves the cursor to the line above, in the box. In the empty box, Page Up and End scroll the messages."""
    open_card(tb, "GroupFin02")
    typed(tb, "first line")
    tb.press(ENTER, (SHIFT,))
    typed(tb, "second")
    tb.press(UP)
    tb.type("X")
    lines = tb.wait(
        APP,
        BOX + "const l = [...box.children].map(l => l.textContent);"
        " return l[0].includes('X') && { lines: l, focus: w.document.activeElement.id };",
    )
    assert lines and lines["focus"] == "input" and lines["lines"][1] == "second", lines
    clear(tb)
    scroll = (
        VIEW
        + STILL
        + "const s = d.scrollingElement; return { top: s.scrollTop, bottom: s.scrollHeight - s.scrollTop - s.clientHeight < 10, focus: w.document.activeElement.id };"
    )
    before = tb.page(APP, scroll)
    tb.press(PAGE_UP)
    up = tb.wait(APP, scroll.replace("return {", "if (s.scrollTop >= args[0]) return null; return {"), before["top"])
    assert up and up["focus"] == "input", (before, up)
    tb.press(DOWN)
    down = scroll.replace("return {", "if (s.scrollTop <= args[0]) return null; return {")
    assert tb.wait(APP, down, up["top"]), "Down scrolls down"
    tb.press(END)
    assert tb.wait(
        APP,
        scroll.replace("return {", "if (!(s.scrollHeight - s.scrollTop - s.clientHeight < 10)) return null; return {"),
    ), "End scrolls to the newest message"


def test_each_conversation_keeps_its_text_and_files(tb):
    """The text and the files of the input card stay with their conversation."""
    open_card(tb, "GroupAlp03")
    typed(tb, "draft for alpha")
    attach = (
        BOX
        + """
const picker = $('#filePicker');
const dt = new w.DataTransfer();
dt.items.add(new w.File(["plan"], "plan.txt", { type: "text/plain" }));
picker.files = dt.files;
picker.dispatchEvent(new w.Event("change"));
return chips();"""
    )
    assert tb.page(APP, attach) == ["📄 plan.txt"]
    card = BOX + "return { text: text(), chips: chips() };"
    open_card(tb, "GroupBet04", empty=False)
    assert tb.page(APP, card) == {"text": "", "chips": []}
    open_card(tb, "GroupAlp03", empty=False)
    assert tb.page(APP, card) == {"text": "draft for alpha", "chips": ["📄 plan.txt"]}
    tb.click(APP, "#chips .nctalk-chip-x")
    clear(tb)
    assert tb.page(APP, card) == {"text": "", "chips": []}


def test_the_newest_message_stays_in_view_when_the_card_grows(tb):
    """More lines in the input box make the messages smaller: the newest message stays in view."""
    open_card(tb, "GroupFin02")
    view = VIEW + (
        "const s = d.scrollingElement, end = s.scrollHeight - s.scrollTop - s.clientHeight < 10;"
        " return { end, height: $('#view').getBoundingClientRect().height };"
    )
    end = "const v = (() => {" + view + "})(); return v.end && (!args.length || v.height < args[0] - 60) && v;"
    before = tb.wait(APP, end)
    assert before, "the chat opens at the newest message"
    for _ in range(4):
        tb.press(ENTER, (SHIFT,))
    # The view gets smaller at once; its resize event comes with the next frame.
    after = tb.wait(APP, end, before["height"])
    assert after, (before, tb.page(APP, view))
    clear(tb)


def test_the_newest_message_stays_in_view_when_the_card_grows_during_the_scroll(tb):
    """The view scrolls smoothly to the newest message. When the view gets smaller again before this scroll ends, it
    still goes to the newest message."""
    open_card(tb, "GroupFin02")
    left = tb.page(
        APP,
        VIEW
        + STILL
        + """
const s = d.scrollingElement;
const left = () => Math.round(s.scrollHeight - s.scrollTop - s.clientHeight);
const start = left();
const frame = () => new Promise(r => w.requestAnimationFrame(r));
const height = $("#view").getBoundingClientRect().height;
$("#view").style.flex = "none";
for (let k = 1; k <= 8; k++) {
  $("#view").style.height = `${height - 25 * k}px`;
  for (let i = 0; i < 4; i++) await frame();
}
await poll(() => left() < 10, 3000);
const end = left();
$("#view").style.flex = $("#view").style.height = "";
return [start, end];""",
    )
    assert left[0] < 10 and left[1] < 10, left
