"""The Talk page: the conversation list (sections, sort, favourites, drag, collapse) and
the conversation (history, send, ticks, start mark, the Kingfisher on the empty screen), "New conversation" and the
sound of a new message. The tests run after test_basics.py, which sets up the account."""

import json
import os
import time

from common import DOWN, ENTER, ESCAPE, VIEW, open_chat, push
from space import APP, OPTIONS

HOSTILE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests")
CHAT = "/ocs/v2.php/apps/spreed/api/v1/chat/"

# Page script part: the tokens of a list section as the list shows them.
LIST = 'const tokensOf = rank => [...w.document.querySelectorAll(`#list .item[data-rank="${rank}"]`)].map(r => r.dataset.token);\n'
# A drag from one row to another with drag events. Returns {allowed, line}: the drop was accepted, the drop line.
DRAG = """
const rowOf = t => $(`#list .item[data-token="${t}"]`);
async function drag(from, to, where) {
  const dt = new w.DataTransfer();
  const fire = (el, type, y) => {
    const r = el.getBoundingClientRect();
    const e = new w.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20,
      clientY: y ?? r.top + r.height / 2 });
    el.dispatchEvent(e);
    return e;
  };
  const src = rowOf(from), dst = rowOf(to);
  fire(src, "dragstart");
  const r = dst.getBoundingClientRect();
  const y = where === "after" ? r.bottom - 3 : r.top + 3;
  const over = fire(dst, "dragover", y);
  const out = { allowed: over.defaultPrevented, line: dst.dataset.drop || "" };
  if (out.allowed) fire(dst, "drop", y);
  fire(src, "dragend");
  await sleep(100);
  return out;
}
"""
# The texts of the message bubbles that contain args[0], and the states of their ticks.
MINE = (
    VIEW
    + """
const mine = [...d.querySelectorAll("#Chat .bubble")].filter(b => b.querySelector(".text").textContent.includes(args[0]));
return mine.map(b => ({ text: b.querySelector(".text").textContent, tick: b.querySelector(".nctalk-tick")?.dataset.state || "",
  head: !b.classList.contains("next"), block: [...d.querySelectorAll("#Chat > .msg")].indexOf(b.closest(".msg")) }));
"""
)


def sort(tb, rank, title):
    """Sets the sort order of a section with the menu of its header. Returns the items of the menu."""
    return tb.context_menu(APP, f'.section-head[data-rank="{rank}"] > .label', title)


def tokens(tb, rank):
    return tb.page(APP, LIST + "return tokensOf(args[0]);", rank)


def favorite_requests(tb, token):
    return [r["m"] for r in tb.session.requests() if r["p"].endswith(f"/room/{token}/favorite")]


def test_a_click_opens_the_chat_at_the_bottom_with_the_focus_in_the_input(tb):
    """The list has the sections ★ Favourites, Direct messages and Groups. A click on a row opens its history at the
    bottom and puts the focus into the input box."""
    tb.open_space()
    heads = tb.page(APP, "return [...w.document.querySelectorAll('.section-head > .label')].map(l => l.textContent);")
    assert heads == ["▾ ★ Favourites", "▾ Direct messages", "▾ Groups"], heads
    open_chat(tb, "GroupFin02")
    r = tb.wait(
        APP,
        VIEW
        + """
await sleep(300); // the pictures of the history are loaded
const s = d.scrollingElement;
return { bottom: s.scrollHeight - s.scrollTop - s.clientHeight < 10, focus: w.document.activeElement.id,
  selected: $('#list .item.selected')?.dataset.token, messages: d.querySelectorAll('#Chat [data-remote-id]').length };
""",
    )
    assert r["bottom"] and r["focus"] == "input" and r["selected"] == "GroupFin02", r
    assert r["messages"] >= 100, r


def test_a_long_history_is_drawn_in_order_and_stays_at_the_end(tb):
    """The page draws the newest messages first and the older ones above them, in steps."""
    tb.page(APP, "await app.settings.set({ historyCount: 300 });")
    try:
        open_chat(tb, "GroupBig06")
        r = tb.wait(
            APP,
            VIEW
            + """
const s = d.scrollingElement;
const rids = [...d.querySelectorAll('#Chat [data-remote-id]')].map(e => e.dataset.remoteId);
const entries = app.session.conversation('GroupBig06').entries.map(e => e.rid);
const days = [...d.querySelectorAll('#Chat .nctalk-day')].map(e => e.textContent);
return rids.length >= 300 && rids.length === entries.length && {
  ordered: rids.join() === entries.join(), days, below: s.scrollHeight - s.scrollTop - s.clientHeight };""",
        )
    finally:
        tb.page(APP, "await app.settings.set({ historyCount: 100 });")
    assert r and r["ordered"], r
    assert r["days"] and len(set(r["days"])) == len(r["days"]), r
    assert r["below"] < 10, r


def test_load_older_messages_adds_them_above_and_the_view_stays(tb):
    """The messages in the view do not move, and the first day and block of the old part go on from the new ones."""
    open_chat(tb, "DmAlexx")
    open_chat(tb, "GroupBig06")
    r = tb.page(
        APP,
        VIEW
        + """
const s = d.scrollingElement;
const conv = app.session.conversation('GroupBig06');
const rids = () => [...d.querySelectorAll('#Chat [data-remote-id]')].map(e => e.dataset.remoteId);
const frame = () => new Promise(r => w.requestAnimationFrame(r));
while (rids().length < conv.entries.length) await frame();
const before = rids();
s.scrollTop = 0;
await frame(); await frame();
const mark = d.querySelector(`#Chat [data-remote-id="${before[12]}"]`);
const top = mark.getBoundingClientRect().top;
await conv.actionsFor(conv.entries[0]).find(a => a.kind === 'more').run();
const first = Math.abs(mark.getBoundingClientRect().top - top);
while (rids().length < conv.entries.length) await frame();
await frame();
const days = [...d.querySelectorAll('#Chat .nctalk-day')].map(e => e.textContent);
return { before: before.length, after: rids().length, ordered: rids().join() === conv.entries.map(e => e.rid).join(),
  same: d.contains(mark), first, moved: Math.abs(mark.getBoundingClientRect().top - top), days };""",
    )
    assert r["after"] > r["before"] >= 100 and r["ordered"] and r["same"], r
    assert r["first"] < 2 and r["moved"] < 2, r
    assert len(set(r["days"])) == len(r["days"]), r


def test_hostile_chat_content_shows_as_text_and_runs_nothing(tb):
    """tests/hostile.json: script, event handlers, bad links, HTML in names and reactions, direction overrides."""
    with open(os.path.join(HOSTILE, "hostile.json"), encoding="utf-8") as f:
        hostile = json.load(f)
    names = hostile["names"]
    for i, m in enumerate(hostile["messages"]):
        say = {
            "token": "GroupCal07",
            "actor": f"mallory{i % len(names)}",
            "displayName": names[i % len(names)],
            "message": m["repeat"] * m["times"] if "repeat" in m else m["text"],
            "messageParameters": m.get("params") or [],
            "reactions": hostile["reactions"] if i == 0 else [],
        }
        tb.session.server("/_test/say_raw", say)
    tb.session.server("/_test/say_raw", {"token": "GroupCal07", "actor": "alex", "message": "END-OF-HOSTILE"})
    # The page logs an error for a message that it cannot format.
    tb.page(
        APP,
        "const log = app.session.log, error = log.error.bind(log); w.logged = [];"
        " log.error = (what, e) => { w.logged.push(what + ' ' + e); error(what, e); };",
    )
    open_chat(tb, "GroupCal07")
    r = tb.wait(
        APP,
        VIEW
        + """
if (!d.body.textContent.includes("END-OF-HOSTILE")) return null;
await sleep(500);
const handlers = [];
for (const el of [...d.querySelectorAll("*"), ...w.document.querySelectorAll("#list *")]) {
  for (const a of el.attributes) if (/^on/i.test(a.name)) handlers.push(el.localName + " " + a.name);
}
const text = d.body.textContent;
return {
  logged: w.logged,
  missing: app.session.conversation("GroupCal07").entries.filter(e => !d.querySelector(`[data-remote-id="${e.rid}"]`)).length,
  pwned: d.defaultView.nctalkPwned || w.nctalkPwned || null,
  handlers: handlers.slice(0, 5),
  badLinks: [...d.querySelectorAll("a[href]")].map(a => a.getAttribute("href")).filter(h => !/^(https?:|#)/i.test(h)),
  injected: [...d.querySelectorAll('img[src="x"], svg, #Chat script')].filter(e => !e.closest("#nctalk-hoverbar")).length,
  literal: text.includes("<script>window.nctalkPwned=1</script> hi") && text.includes('<img src=x onerror="window.nctalkPwned=1"> hi'),
  bidi: /[\\u202a-\\u202e\\u2066-\\u2069]/.test(text + $('#list').textContent),
};
""",
    )
    assert r, "the hostile messages show"
    assert r["logged"] == [] and r["missing"] == 0, r
    assert r["pwned"] is None, r
    assert r["handlers"] == [] and r["badLinks"] == [] and r["injected"] == 0, r
    assert r["literal"], "the payloads show as text"
    assert not r["bidi"], "no direction override in messages, names or the list"


def test_enter_sends_the_message_at_once_with_ticks(tb):
    """Enter sends the text of the input box. The message shows at once with the "sending" tick, then "sent"."""
    open_chat(tb, "GroupAlp03")
    tb.page(
        APP,
        VIEW
        + """
d.body.dataset.ticks = "";
const seen = () => d.querySelectorAll(".nctalk-tick").forEach(t => {
  if (t.parentNode.textContent.includes(args[0]) && !d.body.dataset.ticks.includes(t.dataset.state)) d.body.dataset.ticks += t.dataset.state + " ";
});
new d.defaultView.MutationObserver(seen).observe(d.body, { subtree: true, childList: true, attributes: true });
""",
        "Sent with Enter",
    )
    tb.type("Sent with Enter" + ENTER)
    states = tb.wait(APP, VIEW + "const t = d.body.dataset.ticks; return /sent|read/.test(t) && t;").split()
    assert states[0] == "sending" and states[1] in ("sent", "read"), states
    mine = tb.page(APP, MINE, "Sent with Enter")
    assert [m["text"] for m in mine] == ["Sent with Enter"], mine
    assert tb.page(APP, "return $('#input').textContent;") == ""


def test_fast_sends_stay_in_your_block(tb):
    """Messages sent one after the other show in one block, also while the server's copies replace the local ones."""
    open_chat(tb, "NoteSelf01")
    tb.type("fast 1" + ENTER + "fast 2" + ENTER + "fast 3" + ENTER)
    sent = "return (() => {" + MINE + "})().filter(m => /sent|read/.test(m.tick)).length === 3;"
    assert tb.wait(APP, sent, "fast ")
    mine = tb.page(APP, MINE, "fast ")
    assert [m["text"] for m in mine] == ["fast 1", "fast 2", "fast 3"], mine
    assert len({m["block"] for m in mine}) == 1 and [m["head"] for m in mine][1:] == [False, False], mine


def test_a_failed_send_shows_a_line_and_retry_sends_it_once(tb):
    """A send that fails shows an error line. Its menu item "Retry sending" sends the message again, once."""
    path = CHAT + "GroupBet04"
    tb.session.server("/_test/fail", {"method": "POST", "path": path, "status": 500, "count": 1})
    open_chat(tb, "GroupBet04")
    tb.type("Sent on the second try" + ENTER)
    line = VIEW + "const l = [...d.querySelectorAll('#Chat > .status.error')].pop(); return l?.dataset.remoteId;"
    rid = tb.wait(APP, line)
    assert rid, "an error line"
    text = tb.page(APP, VIEW + "return d.querySelector(`[data-remote-id='${args[0]}'] .ib-msg-txt`).textContent;", rid)
    assert text.startswith("Not sent ("), text
    assert [m["tick"] for m in tb.page(APP, MINE, "Sent on the second try")] == ["failed"]
    items = tb.context_menu(APP, f'[data-remote-id="{rid}"]', "Retry sending", frame="#view")
    assert [i["label"] for i in items] == ["Retry sending"], items
    sent = "return (() => {" + MINE + "})().map(m => m.tick).join() .match(/^(sent|read)$/);"
    assert tb.wait(APP, sent, "Sent on the second try")
    posts = [r for r in tb.session.requests() if r["m"] == "POST" and r["p"] == path]
    assert len(posts) == 2, posts


def test_opening_a_chat_clears_its_unread_count(tb):
    """The row shows Talk's unread count of the conversation. Opening the conversation sets the read marker."""
    tb.session.say("DmElix", "eli", "Do you have a minute?")
    push(tb, "DmElix")
    row = "const r = $('#list .item[data-token=\"DmElix\"]'); return r.classList.contains('unread') && r.querySelector('.unread-count')?.textContent;"
    assert tb.wait(APP, row) == "1"
    open_chat(tb, "DmElix")
    assert tb.wait(APP, "return !$('#list .item[data-token=\"DmElix\"]').classList.contains('unread');")
    assert tb.session.wait_request(lambda r: r["m"] == "POST" and r["p"] == CHAT + "DmElix/read")


def test_the_kingfisher_marks_the_start_of_a_conversation(tb):
    """A history that goes back to the first message starts with the mark. A longer history has no mark."""
    mark = (
        VIEW
        + """
const marks = d.querySelectorAll('.status[data-remote-id="nctalk-start"]');
return { marks: marks.length, first: !!marks[0] && d.querySelector("#Chat .status, #Chat .msg") === marks[0],
  text: marks[0]?.querySelector(".ib-msg-txt").textContent || "",
  bird: marks[0] ? d.defaultView.getComputedStyle(marks[0], "::before").backgroundImage : "" };
"""
    )
    open_chat(tb, "DmBox")
    short = tb.page(APP, mark)
    assert short["marks"] == 1 and short["first"] and short["text"] == "Start of the conversation.", short
    assert short["bird"].endswith('/msgstyle/kingfisher.png")'), short
    open_chat(tb, "GroupFin02")
    assert tb.page(APP, mark)["marks"] == 0


def test_escape_closes_the_chat_and_the_kingfisher_perches(tb):
    """A click on a chat puts the focus into its input box. Escape there closes the chat, each time. The list then
    has the focus, and the empty screen shows the Kingfisher."""
    state = (
        "return { chat: w.document.body.dataset.chat || '', focus: w.document.activeElement.id,"
        " screen: !$('#noConvScreen').hidden, selected: $('#list .item.selected')?.dataset.token || '' };"
    )
    for _ in range(3):
        tb.click(APP, '#list .item[data-token="GroupFin02"]')
        opened = tb.wait(
            APP, state.replace("return {", "if (w.document.activeElement.id !== 'input') return null; return {")
        )
        assert opened == {"chat": "GroupFin02", "focus": "input", "screen": False, "selected": "GroupFin02"}, opened
        tb.press(ESCAPE)
        assert tb.wait(APP, state.replace("return {", "if (w.document.body.dataset.chat) return null; return {")) == {
            "chat": "",
            "focus": "list",
            "screen": True,
            "selected": "",
        }
    bird = tb.page(APP, "const b = $('#perch .perch-bird'); await poll(() => b.complete); return b.naturalWidth;")
    assert bird == 320


def test_down_opens_the_next_chat_and_keeps_the_focus_in_the_list(tb):
    """With the focus in the list, Down opens the next conversation. The focus stays in the list."""
    tb.press(DOWN)
    first = tb.page(APP, "return $('#list .item:not([hidden])').dataset.token;")
    assert tb.wait(APP, "return w.document.body.dataset.chat === args[0];", first)
    tb.press(DOWN)
    second = tb.page(APP, "return $('#list .item:not([hidden]) ~ .item:not([hidden])').dataset.token;")
    focus = "return w.document.body.dataset.chat === args[0] && w.document.activeElement.id;"
    assert tb.wait(APP, focus, second) == "list"


def test_a_click_on_a_header_collapses_its_section(tb):
    """A collapsed section shows no rows, and its header shows the unread count. A second click expands it."""
    tb.session.say("DmAlexx", "alex", "Unread while the section is collapsed")
    push(tb, "DmAlexx")
    assert tb.wait(APP, "return $('#list .item[data-token=\"DmAlexx\"]').classList.contains('unread');")
    head = '.section-head[data-rank="1"] > .label'
    tb.click(APP, head)
    r = tb.page(
        APP,
        LIST + "return { label: $(args[0]).textContent, shown: tokensOf(1).filter(t => !$(`#room-${t}`).hidden) };",
        head,
    )
    assert r["label"].startswith("▸ Direct messages · ") and r["label"].endswith(" unread"), r
    assert r["shown"] == [], r
    tb.click(APP, head)
    assert tb.page(APP, "return $(args[0]).textContent;", head) == "▾ Direct messages"


def test_the_header_menu_sorts_the_section(tb):
    """The menu of a header has the sort orders, with the current one checked."""
    sort(tb, 2, "Sort by name")
    items = sort(tb, 2, None)
    assert items == [
        {"label": "Sort by recent activity", "checked": False},
        {"label": "Sort by name", "checked": True},
        {"label": "Custom order", "checked": False},
    ], items
    names = tb.page(
        APP, "return [...w.document.querySelectorAll('#list .item[data-rank=\"2\"] .name')].map(n => n.textContent);"
    )
    assert names == sorted(names, key=str.lower), names


def test_recent_sort_moves_a_group_with_a_new_message_to_the_top(tb):
    sort(tb, 2, "Sort by recent activity")
    bottom = tokens(tb, 2)[-1]
    tb.session.say(bottom, "dana", "A new message for the sort test")
    push(tb, bottom)
    assert tb.wait(APP, LIST + "return tokensOf(2)[0] === args[0];", bottom), tokens(tb, 2)


def test_recent_sort_moves_a_direct_message_to_the_top(tb):
    """The note to self stays first. A direct message with a new message comes next."""
    bottom = tokens(tb, 1)[-1]
    partner = tb.session.server("/ocs/v2.php/apps/spreed/api/v4/room")["ocs"]["data"]
    partner = next(r["name"] for r in partner if r["token"] == bottom)
    tb.session.say(bottom, partner, "A new direct message for the sort test")
    push(tb, bottom)
    assert tb.wait(APP, LIST + "return tokensOf(1)[0] === 'NoteSelf01' && tokensOf(1)[1] === args[0];", bottom), tokens(
        tb, 1
    )


def test_drag_a_group_to_a_new_place_sets_the_custom_order(tb):
    sort(tb, 2, "Sort by name")
    r = tb.page(
        APP,
        LIST
        + DRAG
        + """
const groups = tokensOf(2);
const last = groups[groups.length - 1];
const d = await drag(last, groups[0], "before");
return { d, last, after: tokensOf(2), mode: app.roomList.sortModeOf(2) };
""",
    )
    assert r["d"] == {"allowed": True, "line": "before"}, r
    assert r["after"][0] == r["last"], r
    assert r["mode"] == "custom", r
    assert sort(tb, 2, None)[2] == {"label": "Custom order", "checked": True}


def test_drag_a_group_into_favourites_and_back(tb):
    r = tb.page(
        APP,
        LIST
        + DRAG
        + """
const into = await drag("GroupZed05", "GroupTeam1", "after");
await poll(() => tokensOf(0).includes("GroupZed05"), 3000);
const favs = tokensOf(0);
const refused = await drag("GroupZed05", tokensOf(1)[0], "before"); // a group into Direct messages
const out = await drag("GroupZed05", tokensOf(2)[0], "before");
await poll(() => !tokensOf(0).includes("GroupZed05"), 3000);
return { into, favs, refused, out, groups: tokensOf(2), favsAfter: tokensOf(0) };
""",
    )
    assert r["into"]["allowed"], r
    assert r["favs"].index("GroupZed05") == r["favs"].index("GroupTeam1") + 1, r
    assert not r["refused"]["allowed"], r
    assert r["out"]["allowed"] and r["groups"][0] == "GroupZed05", r
    assert "GroupZed05" not in r["favsAfter"], r
    assert favorite_requests(tb, "GroupZed05")[-2:] == ["POST", "DELETE"]


def test_drag_does_not_open_the_chat_and_a_click_does(tb):
    open_chat(tb, "GroupFin02")
    r = tb.page(
        APP,
        LIST
        + DRAG
        + """
const d = await drag("GroupAlp03", tokensOf(2)[0], "before");
return { d, chat: w.document.body.dataset.chat, first: tokensOf(2)[0] };
""",
    )
    assert r == {"d": {"allowed": True, "line": "before"}, "chat": "GroupFin02", "first": "GroupAlp03"}, r
    open_chat(tb, "GroupAlp03")


def test_the_menu_of_a_row_adds_and_removes_a_favourite(tb):
    row = '#list .item[data-token="GroupBet04"]'
    assert tb.context_menu(APP, row, "Add to favourites") == [{"label": "Add to favourites", "checked": False}]
    assert tb.wait(APP, LIST + "return tokensOf(0).includes('GroupBet04');")
    assert tb.context_menu(APP, row, "Remove from favourites") == [
        {"label": "Remove from favourites", "checked": False}
    ]
    assert tb.wait(APP, LIST + "return tokensOf(2).includes('GroupBet04');")
    assert favorite_requests(tb, "GroupBet04") == ["POST", "DELETE"]


def test_new_conversation_finds_a_conversation_and_a_person(tb):
    """ "New conversation" suggests the conversations and the people for a name. A conversation opens; a person
    without a one-to-one conversation gets one, and it opens."""
    items = "return [...w.document.querySelectorAll('#joinList .join-item')].map(i => i.textContent);"
    tb.click(APP, "#newConv")
    assert tb.wait(APP, "return $('#join').open && w.document.activeElement.id === 'joinInput';")
    tb.type("financ")
    assert tb.wait(APP, items) == ["Financegroup"]
    tb.click(APP, "#joinList .join-item")
    assert tb.wait(APP, "return !$('#join').open && w.document.body.dataset.chat;") == "GroupFin02"

    tb.click(APP, "#newConv")
    tb.type("fay")
    assert tb.wait(APP, items) == ["Fay Newcomerperson · new conversation"]
    tb.press(ENTER)
    opened = "return !$('#join').open && [w.document.body.dataset.chat, $('#list .item.selected')?.dataset.token, w.document.activeElement.id];"
    assert tb.wait(APP, opened) == ["DmFayx", "DmFayx", "input"]
    assert [r["m"] for r in tb.session.requests() if r["p"] == "/ocs/v2.php/apps/spreed/api/v4/room"].count("POST") == 1

    tb.click(APP, "#newConv")
    tb.type("fay")
    assert tb.wait(APP, items) == ["Fay Newcomerone-to-one"], "the conversation exists now"
    tb.press(ESCAPE)
    assert tb.wait(APP, "return !$('#join').open;")


def test_a_message_plays_a_sound_only_when_the_talk_page_is_not_in_front(tb):
    """As Thunderbird's chat: a message for you plays a sound when the Talk page is not the tab in front."""
    notes = """
const bg = await w.browser.runtime.getBackgroundPage();
if (!bg.e2eNotes) {
  bg.e2eNotes = { n: 0 };
  const proto = bg.AudioContext.prototype, make = proto.createOscillator;
  proto.createOscillator = function () { bg.e2eNotes.n++; return make.call(this); };
}
return bg.e2eNotes.n;
"""
    open_chat(tb, "GroupFin02")
    start = tb.page(APP, notes)
    tb.session.say("DmDanax", "dana", "A sound? Not now")
    push(tb, "DmDanax")
    assert tb.wait(APP, "return $('#list .item[data-token=\"DmDanax\"]').classList.contains('unread');")
    time.sleep(1)
    assert tb.page(APP, notes) == start, "the Talk page is in front: no sound"

    tb.chrome("tabmail.switchToTab(tabOf(args[0])); resolve(true);", OPTIONS)
    tb.session.say("DmDanax", "dana", "A sound now")
    push(tb, "DmDanax")
    two = notes.replace("return bg.e2eNotes.n;", "return bg.e2eNotes.n - args[0];")
    assert tb.wait(APP, two.replace("- args[0];", "- args[0] === 2;"), start), tb.page(APP, two, start)
    tb.chrome("tabmail.switchToTab(tabOf(args[0])); resolve(true);", APP)


def test_a_group_with_an_emoji_shows_its_icon(tb):
    icon = """
const img = $('#list .item[data-token="GroupTeam1"] .nctalk-avatar img');
if (!img?.complete || !img.naturalWidth) return null;
const c = new w.OffscreenCanvas(128, 128).getContext("2d");
c.drawImage(img, 0, 0, 128, 128);
const at = (x, y) => [...c.getImageData(x, y, 1, 1).data].slice(0, 3);
let drawn = 0; // pixels of the emoji: another colour than the background
for (let i = 24; i < 104; i += 4) drawn += at(i, i).join() !== at(2, 2).join();
return { corner: at(2, 2), emoji: drawn > 5 };
"""
    assert tb.wait(APP, icon) == {"corner": [0, 0x82, 0xC9], "emoji": True}
