"""The messages of the Talk page: pictures and the picture viewer, quotes, reactions, the hover bar,
the card of the people who reacted, More reactions, custom emoji, threads, and the picker of the input card (emoji,
GIFs, stickers). The tests run after test_basics.py, which sets up the account."""

import time

import pytest
from common import ENTER, ESCAPE, STILL, VIEW, open_chat, push
from conftest import SERVER
from space import APP

GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
# The requests of the add-on to GIPHY and Google go to the fake server.
FAKE_HOSTS = """
const bg = await w.browser.runtime.getBackgroundPage();
const real = bg.fetch.bind(bg);
const hosts = [
  [/^https:\\/\\/api\\.giphy\\.com\\//, "giphy/"],
  [/^https:\\/\\/media\\d\\.giphy\\.com\\//, "giphy-media/"],
  [/^https:\\/\\/fonts\\.gstatic\\.com\\/s\\/e\\/notoemoji\\/latest\\//, "noto/"],
];
bg.fetch = (url, init) => {
  const [host, folder] = hosts.find(([re]) => re.test(url)) || [];
  return real(host ? String(url).replace(host, `${args[0]}/_test/${folder}`) : url, init);
};
"""

# Page script part: the view, the Talk id of a bubble, synthetic mouse events in the view.
# It waits until the messages are still: a scroll hides the bar.
HOVER = (
    VIEW
    + STILL
    + """
const dwin = d.defaultView;
const idOf = b => Number(b.dataset.remoteId || b.closest(".msg")?.dataset.remoteId);
const bubbleWith = text => [...d.querySelectorAll("#Chat .bubble")].find(b => b.querySelector(".text")?.textContent.trim() === text);
const over = (el, x, y) => el.dispatchEvent(new dwin.MouseEvent("mouseover", { bubbles: true, clientX: x, clientY: y }));
const bar = () => d.getElementById("nctalk-hoverbar");
"""
)
# Page script part: the picker panel, and the wait for a picture of a sent file in the view.
PICK = (
    VIEW
    + """
const panel = $("#nctalk-emoji-panel");
const waitFile = async name => {
  let alts = [];
  for (let i = 0; i < 60; i++) {
    alts = [...d.querySelectorAll("img.nctalk-media")].map(i => i.alt);
    if (alts.includes(name)) return name;
    await sleep(200);
  }
  return "missing; files: " + alts.slice(-3).join(", ");
};
"""
)


@pytest.fixture(autouse=True, scope="module")
def talk_page(tb):
    """The Talk page is open. GIPHY and the stickers go to the fake server."""
    tb.open_space()
    tb.page(APP, FAKE_HOSTS, SERVER)
    tb.page(APP, "await app.settings.set({ gifsStickers: true });")


def say(tb, token, actor, text, **more):
    return tb.session.server("/_test/say", {"token": token, "actor": actor, "text": text, **more})


def wait_text(tb, text):
    """Wait until a bubble of the open conversation has the text."""
    script = VIEW + "return [...d.querySelectorAll('#Chat .bubble .text')].some(t => t.textContent.includes(args[0]));"
    assert tb.wait(APP, script, text), text


def open_picker(tb, token, button):
    """Open the conversation and the picker with its button (a real click)."""
    open_chat(tb, token)
    tb.page(
        APP,
        "if (!$('#nctalk-emoji-panel')?.hidden) w.document.body.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }));",
    )
    tb.click(APP, f"#{button}")
    assert tb.wait(APP, "return $('#nctalk-emoji-panel')?.hidden === false;")


def close_picker(tb):
    tb.press(ESCAPE)
    assert tb.wait(APP, "return $('#nctalk-emoji-panel').hidden;")


def send_card(tb):
    """Wait for the picture chip without the upload line, then Send."""
    chip = "const c = $('#chips .nctalk-chip-pic'); return !!c && !c.hasAttribute('uploading') && !c.hasAttribute('failed');"
    assert tb.wait(APP, chip)
    tb.click(APP, "#send")


# --- pictures, quotes ---


def test_a_picture_opens_in_the_viewer_and_escape_closes_only_the_viewer(tb):
    open_chat(tb, "GroupFin02")
    loaded = (
        VIEW
        + "const i = [...d.querySelectorAll('img.nctalk-media')].pop(); return !!i && i.complete && i.naturalWidth > 0;"
    )
    assert tb.wait(APP, loaded)
    tb.page(APP, VIEW + "[...d.querySelectorAll('img.nctalk-media')].pop().classList.add('e2e-last');")
    tb.click(APP, "img.e2e-last", frame="#view")
    buttons = tb.wait(
        APP,
        VIEW
        + "const v = d.getElementById('nctalk-viewer'); return v && [...v.querySelectorAll('button')].map(b => b.textContent);",
    )
    assert "Open in Nextcloud" in buttons, buttons
    tb.press(ESCAPE)
    assert tb.wait(APP, VIEW + "return !d.getElementById('nctalk-viewer');")
    assert tb.page(APP, "return w.document.body.dataset.chat;") == "GroupFin02", (
        "Escape closes the viewer, not the chat"
    )
    big = tb.session.wait_request(lambda x: x["p"] == "/index.php/core/preview" and x["q"].get("x") == "2048")
    assert big, "the viewer asks for the large preview"


def test_a_reply_shows_its_quote_with_the_quote_look(tb):
    first = say(tb, "GroupZed05", "dana", "Is the room free on Monday?")["ocs"]["data"]["id"]
    say(tb, "GroupZed05", "eli", "Yes, it is free.", replyTo=first)
    open_chat(tb, "GroupZed05")
    r = tb.wait(
        APP,
        VIEW
        + """
const bubble = [...d.querySelectorAll(".bubble")].find(b => b.textContent.includes("Yes, it is free."));
const quote = bubble?.querySelector(".nctalk-quote");
const style = el => el && d.defaultView.getComputedStyle(el);
return quote && { text: quote.textContent, border: style(quote).borderInlineStartStyle,
  breakHidden: style(quote.nextElementSibling)?.display === "none" };""",
    )
    assert r == {"text": "↳ Dana Mock: Is the room free on Monday?", "border": "solid", "breakHidden": True}, r


# --- reactions and the hover bar ---


def test_the_menu_reacts_and_the_next_messages_stay(tb):
    say(tb, "GroupTeam1", "bo", "First of two from Bo")
    say(tb, "GroupTeam1", "bo", "Second of two from Bo")
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "Second of two from Bo")
    texts = VIEW + "return [...d.querySelectorAll('#Chat .bubble .text')].slice(-3).map(t => t.textContent.trim());"
    before = tb.page(APP, texts)
    head = tb.page(APP, VIEW + "return [...d.querySelectorAll('#Chat .msg[data-remote-id]')].pop().dataset.remoteId;")
    items = tb.context_menu(APP, f'.msg[data-remote-id="{head}"] .text', "React 👍", frame="#view")
    labels = [i["label"] for i in items]
    assert labels[:8] == ["React 👍", "React ❤️", "React 😂", "React 😮", "React 😢", "React 🎉", "React 👀", "React ✅"]
    assert labels[8:] == ["Reply", "Copy text"], labels
    pill = VIEW + "return d.querySelector(`[data-remote-id='${args[0]}'] .nctalk-pill[mine]`)?.textContent;"
    assert tb.wait(APP, pill, head) == "👍"
    assert tb.page(APP, texts) == before
    post = tb.session.wait_request(lambda x: x["m"] == "POST" and x["p"].endswith(f"/reaction/GroupTeam1/{head}"))
    assert post, "the reaction went out"
    items = tb.context_menu(APP, f'.msg[data-remote-id="{head}"] .text', frame="#view")
    assert items[0]["label"] == "Remove my 👍", items


def test_hover_bar_stays_on_a_small_message_between_two_others(tb):
    for text in ("Upper message from Bo", "ok", "Lower message from Bo"):
        say(tb, "GroupTeam1", "bo", text)
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "Lower message from Bo")
    r = tb.page(
        APP,
        HOVER
        + """
const bubbles = [...d.querySelectorAll(".bubble")];
const i = bubbles.findIndex(b => b.querySelector(".text")?.textContent.trim() === "ok");
const [upper, small, lower] = [bubbles[i - 1], bubbles[i], bubbles[i + 1]];
// Synthetic mouse events with a position: the bar reads the direction of the mouse from them.
const at = (el, type, x, y) => el.dispatchEvent(new dwin.MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
const path = (el, from, to, steps) => {
  for (let k = 0; k <= steps; k++) {
    at(el, "mousemove", from.x + ((to.x - from.x) * k) / steps, from.y + ((to.y - from.y) * k) / steps);
  }
};
const mid = el => { const r = el.getBoundingClientRect(); return { x: r.left + 10, y: r.top + r.height / 2 }; };
const b = bar();
const p0 = mid(small);
at(small.querySelector(".text"), "mouseover", p0.x, p0.y);
await sleep(50);
const shown = !b.hidden;
const overlap = b.getBoundingClientRect().bottom - small.getBoundingClientRect().top;
const top0 = b.style.top;
// On the way up to the bar the mouse touches the message above, then reaches the bar.
const br = b.getBoundingClientRect();
const goal = { x: br.left + br.width / 2, y: br.top + br.height / 2 };
const half = { x: (p0.x + goal.x) / 2, y: (p0.y + goal.y) / 2 };
path(small, p0, half, 10);
at(upper.querySelector(".text"), "mouseover", half.x, half.y);
await sleep(40);
at(b.querySelector(".nctalk-hb"), "mouseover", goal.x, goal.y);
await sleep(300);
const top1 = b.style.top;
const stayed = !b.hidden && top1 === top0;
// Resting on the message above moves the bar there.
at(upper.querySelector(".text"), "mouseover", half.x, half.y);
await sleep(300);
const moved = b.style.top !== top1;
// A fast move down, away from the bar: the bar is on the lower message at once, with no fade.
const u = mid(upper);
const l = mid(lower);
path(upper, u, l, 10);
at(lower.querySelector(".text"), "mouseover", l.x, l.y);
const atOnce = !b.hidden && b.style.top !== top1 && b.hasAttribute("instant");
const opacity = Number(dwin.getComputedStyle(b).opacity);
d.documentElement.dispatchEvent(new dwin.MouseEvent("mouseleave"));
return { shown, overlap, stayed, moved, atOnce, opacity };""",
    )
    assert r["shown"], r
    assert r["overlap"] > 0, "the bar overlaps the top of its message: no gap to cross"
    assert r["stayed"], "the bar stays when the mouse crosses the message above on its way"
    assert r["moved"], "the bar moves when the mouse rests on another message"
    assert r["atOnce"], "a move away from the bar switches the bar at once"
    assert r["opacity"] == 1, "a switch to another message does not fade in again"


def test_hover_bar_icons_are_outline_icons_and_it_fades_in_from_rest(tb):
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "Lower message from Bo")
    r = tb.page(
        APP,
        HOVER
        + """
await sleep(500); // the bar fades in only from rest
const bubbles = [...d.querySelectorAll(".bubble")];
const i = bubbles.findIndex(b => b.querySelector(".text")?.textContent.trim() === "ok");
const [upper, small, lower] = [bubbles[i - 1], bubbles[i], bubbles[i + 1]];
const b = bar();
const opacity = () => Number(dwin.getComputedStyle(b).opacity);
const moveOn = async targets => {
  for (let k = 0; k < 8; k++) {
    over(targets[k % targets.length]);
    await sleep(50);
  }
};
over(small.querySelector(".text"));
const startOpacity = opacity();
const topOnSmall = b.style.top;
await poll(() => opacity() === 1, 1000);
const endOpacity = opacity();
const icons = [...b.querySelectorAll(".nctalk-hb:not(.emoji)")].map(x => ({
  title: x.title, svg: !!x.querySelector(":scope > svg"), text: x.textContent.trim() }));
const quick = [...b.querySelectorAll(".nctalk-hb.emoji")].map(x => x.title);
await moveOn([d.body, d.documentElement]);
const hiddenOffMessages = b.hidden;
over(small.querySelector(".text"));
await sleep(50);
await moveOn([upper.querySelector(".text"), lower.querySelector(".text")]);
const leftSmall = b.hidden || b.style.top !== topOnSmall;
d.documentElement.dispatchEvent(new dwin.MouseEvent("mouseleave"));
return { startOpacity, endOpacity, hiddenOffMessages, leftSmall, icons, quick };""",
    )
    assert [x["title"] for x in r["icons"]] == ["More reactions", "Reply", "More options"], r
    assert all(x["svg"] and not x["text"] for x in r["icons"]), r
    assert r["quick"] == ["React 👍", "React ❤️", "React 😂", "React 😮"], r
    assert r["startOpacity"] < 1, "the bar fades in"
    assert r["endOpacity"] == 1, r
    assert r["hiddenOffMessages"], "the bar hides when the mouse leaves the message, also while the mouse moves"
    assert r["leftSmall"], "the bar does not stay on a message when the mouse moves on over other messages"


def test_hover_bar_reply_and_more_options(tb):
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "Lower message from Bo")
    r = tb.page(
        APP,
        HOVER
        + """
const b = bubbleWith("Lower message from Bo");
over(b.querySelector(".text"));
await poll(() => !bar().hidden, 1000);
bar().querySelector(".reply").click();
const reply = await poll(() => !$("#replyBanner").hidden && $("#replyBanner").textContent, 2000);
app.session.conversation("GroupTeam1").clearReply();
over(b.querySelector(".text"));
await poll(() => !bar().hidden, 1000);
bar().querySelector(".more").click();
const pop = await poll(() => d.getElementById("nctalk-popover"), 1000);
return { reply, items: [...pop.querySelectorAll(".nctalk-pop-item")].map(x => x.textContent) };""",
    )
    assert "Replying to Bo" in r["reply"], r
    assert r["items"] == ["Copy text"], r
    tb.press(ESCAPE)  # the focus is in the input box of the page
    closed = VIEW + "return !d.getElementById('nctalk-popover') && w.document.body.dataset.chat;"
    assert tb.wait(APP, closed) == "GroupTeam1", "Escape closes the popover, not the chat"
    tb.page(APP, VIEW + "d.documentElement.dispatchEvent(new d.defaultView.MouseEvent('mouseleave'));")


def test_reaction_pill_shows_who_reacted(tb):
    msg = tb.session.server(
        "/_test/say_raw", {"token": "GroupBet04", "actor": "bo", "message": "Slow and steady", "reactions": ["🐢"]}
    )
    mid = msg["ocs"]["data"]["id"]
    open_chat(tb, "GroupBet04")
    wait_text(tb, "Slow and steady")
    card = (
        HOVER
        + """
const pillOf = () => [...d.querySelectorAll(`[data-remote-id="${args[0]}"] .nctalk-pill`)].find(p => p.textContent.includes("🐢"));
const card = () => d.getElementById("nctalk-reactors");
const names = () => [...(card()?.querySelectorAll(".nctalk-reactor > span:last-child") || [])].map(x => x.textContent);
let target = null;
await poll(() => {
  if (pillOf() !== target) {
    target = pillOf(); // a new pill when the message shows again
    target && over(target);
  }
  return card()?.hidden === false && names().length === args[1];
}, 3000);
const out = { hidden: card()?.hidden, names: names(), title: pillOf()?.getAttribute("title"),
  label: pillOf()?.getAttribute("aria-label") };
over(d.body);
return out;"""
    )
    first = tb.page(APP, card, mid, 1)
    assert first["hidden"] is False and first["names"] == ["Alex Example"], first
    tb.click(APP, f'[data-remote-id="{mid}"] .nctalk-pill', frame="#view")
    mine = VIEW + "return !!d.querySelector(`[data-remote-id='${args[0]}'] .nctalk-pill[mine]`);"
    assert tb.wait(APP, mine, mid), "a click on a pill reacts"
    second = tb.page(APP, card, mid, 2)
    assert second["names"][:1] == ["You"] and "Alex Example" in second["names"], second
    assert second["title"] is None and "Click to remove yours" in (second["label"] or ""), second
    gets = [x for x in tb.session.requests() if x["m"] == "GET" and "/reaction/" in x["p"]]
    assert len(gets) == 1, "the second card uses the names from the answer to your reaction"


def test_more_reactions_is_the_emoji_list_of_the_picker(tb):
    say(tb, "GroupTeam1", "bo", "React to this one")
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "React to this one")
    r = tb.page(
        APP,
        HOVER
        + """
const b = bubbleWith("React to this one");
const id = idOf(b);
app.session.conversation("GroupTeam1").message(id).reactionsSelf = ["😂"];
over(b.querySelector(".text"));
await poll(() => !bar().hidden, 1000);
bar().querySelector(".more-reactions").click();
const pop = await poll(() => d.getElementById("nctalk-popover"), 1000);
const grid = pop.querySelector(".nctalk-pop-grid");
await poll(() => grid.querySelectorAll(".nctalk-emoji").length >= 1500, 5000);
const sections = grid.querySelectorAll(".nctalk-emoji-section").length;
const emoji = grid.querySelectorAll(".nctalk-emoji").length;
const marked = [...new Set([...grid.querySelectorAll(".nctalk-emoji[mine]")].map(e => e.dataset.emoji))];
pop.querySelector('.nctalk-emoji-tab[data-cat="6"]').click();
await poll(() => pop.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat === "6", 1000);
const sel = pop.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat;
const at = Math.abs(grid.scrollTop - grid.querySelector('.nctalk-emoji-section[data-cat="6"]').offsetTop) <= 1;
grid.querySelector('.nctalk-emoji-section[data-cat="6"] .nctalk-emoji').classList.add("e2e-pick");
return { sections, emoji, marked, sel, at, id };""",
    )
    assert r["sections"] >= 9 and r["emoji"] > 1500, "all emoji in one list"
    assert r["marked"] == ["😂"], r
    assert r["sel"] == "6" and r["at"], r
    tb.click(APP, ".e2e-pick", frame="#view")
    assert tb.wait(APP, VIEW + "return !d.getElementById('nctalk-popover');"), "a click reacts and closes the popover"
    sent = tb.session.wait_request(
        lambda x: "/reaction/" in x["p"] and x["p"].endswith(f"/{r['id']}") and x["m"] == "POST"
    )
    assert sent, "the reaction went out"


def test_emoji_font_files_load_in_idle_time(tb):
    open_chat(tb, "GroupTeam1")
    fonts = """
const state = doc => { const f = [...doc.fonts].filter(x => x.family.includes("Talk Emoji"));
  return { faces: f.length, notLoaded: f.filter(x => x.status !== "loaded").map(x => x.status) }; };
const out = { page: state(w.document), view: state($("#view").contentDocument) };
return out.page.notLoaded.length + out.view.notLoaded.length === 0 ? out : JSON.stringify(out);"""
    r = tb.wait(APP, fonts, seconds=30)
    assert isinstance(r, dict) and r["page"]["faces"] > 100 and r["view"]["faces"] > 100, r


def test_push_brings_a_reaction_in_another_chat_at_once(tb):
    open_chat(tb, "GroupBet04")
    mid = tb.page(
        APP,
        VIEW
        + "return [...d.querySelectorAll('#Chat [data-remote-id]')].map(b => b.dataset.remoteId).filter(x => /^\\d+$/.test(x)).pop();",
    )
    open_chat(tb, "GroupTeam1")
    tb.session.server("/_test/react", {"token": "GroupBet04", "id": int(mid), "actor": "bo", "emoji": "🦉"})
    open_chat(tb, "GroupBet04")
    owl = (
        VIEW
        + "return [...d.querySelectorAll(`[data-remote-id='${args[0]}'] .nctalk-pill`)].some(p => p.textContent.includes('🦉'));"
    )
    assert tb.wait(APP, owl, mid, seconds=10)


# --- custom emoji ---


def test_gifs_stickers_and_custom_emoji_are_off_by_default(tb):
    """Off: the picker has only the standard emoji, and nothing goes to the emoji folder. On: it applies at once."""
    before = len([x for x in tb.session.requests() if "/Emoji" in x["p"]])
    tb.page(APP, "await app.settings.set({ gifsStickers: false });")
    look = """
const p = $("#nctalk-emoji-panel");
return p.querySelector(".nctalk-emoji-tab") && { modes: !p.querySelector(".nctalk-modes").hidden,
  gif: !$("#gifButton").hidden, sticker: !$("#stickerButton").hidden,
  custom: !!p.querySelector('.nctalk-emoji-tab[data-cat="custom"]') };"""
    try:
        open_picker(tb, "GroupBet04", "emojiButton")
        r = tb.wait(APP, look)
        close_picker(tb)
        assert r == {"modes": False, "gif": False, "sticker": False, "custom": False}, r
        assert len([x for x in tb.session.requests() if "/Emoji" in x["p"]]) == before, "no request to the emoji folder"
    finally:
        tb.page(APP, "await app.settings.set({ gifsStickers: true });")
    assert tb.page(APP, "return !$('#gifButton').hidden && !$('#stickerButton').hidden;")


def test_custom_emoji_in_a_message_and_as_a_reaction(tb):
    """The setting applies at once: the image shows in messages that are on screen, and the text comes back when it is
    off. A reaction from More reactions goes to the server as one emoji, and shows as the image."""
    open_chat(tb, "GroupBet04")
    r = tb.page(
        APP,
        HOVER
        + """
const s = app.session;
await app.settings.set({ customEmoji: true });
const bytes = Uint8Array.from(atob(args[0]), ch => ch.charCodeAt(0));
const list = await s.emoji.add("e2e_party", "gif", bytes);
const c = s.conversation("GroupBet04");
await c.send("Party :e2e_party: time", { confirm: async () => true });
let img = null, id = "";
const last = () => [...d.querySelectorAll("#Chat [data-remote-id]")].pop();
await poll(() => {
  id = last()?.dataset.remoteId || "";
  img = last()?.querySelector("img.nctalk-custom-emoji");
  return img?.getAttribute("src") && /^\\d+$/.test(id);
}, 12000);
const alt = img?.alt, src = img?.getAttribute("src") || "";
const mine = await s.emoji.isMine("e2e_party");
over(last().querySelector(".text"));
await poll(() => !bar().hidden, 1000);
bar().querySelector(".more-reactions").click();
await poll(() => d.querySelectorAll(".nctalk-pop-grid .nctalk-emoji").length > 1000, 5000);
const custom = await poll(() => d.querySelector('.nctalk-pop-grid .nctalk-custom[title=":e2e_party:"]'), 3000);
custom?.click();
const pill = await poll(() => last()?.querySelector(".nctalk-pill img.nctalk-custom-emoji"), 5000);
const error = [...d.querySelectorAll("#Chat .status")].some(x => x.textContent.includes("Reaction failed"));
await app.settings.set({ customEmoji: false });
const text = await poll(() => !d.querySelector("img.nctalk-custom-emoji") && last()?.textContent.includes(":e2e_party:"), 3000);
await app.settings.set({ customEmoji: true });
const again = await poll(() => last()?.querySelector("img.nctalk-custom-emoji"), 3000);
await app.settings.set({ customEmoji: false });
return { listed: list.has("e2e_party"), alt, src, mine, pill: !!pill, error, text: !!text, again: !!again };""",
        GIF_B64,
    )
    assert r["listed"] and r["mine"], r
    assert r["alt"] == ":e2e_party:" and r["src"].startswith("blob:"), r
    assert r["pill"] and not r["error"], r
    assert [x for x in tb.session.requests() if x["m"] == "POST" and "/reaction/" in x["p"]], "it went to the server"
    assert r["text"] and r["again"], "the messages on screen follow the setting"


# --- threads ---


def test_open_thread_shows_the_thread_under_its_room(tb):
    open_chat(tb, "GroupTeam1")
    start = tb.wait(
        APP,
        VIEW
        + "const b = [...d.querySelectorAll('#Chat .bubble')].find(b => b.textContent.includes('Thread start: budget planning')); return b && (b.dataset.remoteId || b.closest('.msg').dataset.remoteId);",
    )
    assert start
    items = tb.context_menu(APP, f'[data-remote-id="{start}"] .text', "Open thread", frame="#view")
    assert "Open thread" in [i["label"] for i in items], items
    key = f"GroupTeam1/{start}"
    assert tb.wait(APP, "return w.document.body.dataset.chat === args[0];", key)
    wait_text(tb, "Thread reply")
    row = tb.page(
        APP,
        """
const row = $(`#list .item.thread[data-key="${args[0]}"]`);
const rows = [...w.document.querySelectorAll("#list .item")];
return row && { name: row.querySelector(".name").textContent, avatar: row.querySelector(".nctalk-avatar").textContent,
  selected: row.classList.contains("selected"), after: rows[rows.indexOf(row) - 1]?.dataset.key,
  draggable: row.getAttribute("draggable") };""",
        key,
    )
    assert row == {"name": "Budget", "avatar": "🧵", "selected": True, "after": "GroupTeam1", "draggable": None}, row
    tb.type("In the thread" + ENTER)
    sent = (
        VIEW
        + "return [...d.querySelectorAll('#Chat .bubble')].some(b => b.textContent.includes('In the thread') && b.querySelector('.nctalk-tick[data-state=sent], .nctalk-tick[data-state=read]'));"
    )
    assert tb.wait(APP, sent)
    open_chat(tb, "GroupTeam1")
    assert tb.page(APP, "return !!$(`#list .item.thread[data-key='${args[0]}']`);", key), "the thread row stays"
    main = VIEW + "return [...d.querySelectorAll('#Chat .bubble')].some(b => b.textContent.includes('In the thread'));"
    assert tb.page(APP, main) is False, "the reply went into the thread"


def test_a_new_reply_in_an_open_room_opens_its_thread_with_an_unread_count(tb):
    start = say(tb, "GroupAlp03", "bo", "Lunch plans for Friday", threadTitle="Lunch")["ocs"]["data"]["id"]
    open_chat(tb, "GroupAlp03")
    wait_text(tb, "Lunch plans for Friday")
    say(tb, "GroupAlp03", "chris", "Pizza for me", threadId=start)
    push(tb, "GroupAlp03")
    key = f"GroupAlp03/{start}"
    count = "const r = $(`#list .item.thread[data-key='${args[0]}']`); return r?.classList.contains('unread') && r.querySelector('.unread-count')?.textContent;"
    assert tb.wait(APP, count, key) == "1"
    tb.click(APP, f'#list .item.thread[data-key="{key}"]')
    assert tb.wait(APP, "return w.document.body.dataset.chat === args[0];", key)
    wait_text(tb, "Pizza for me")
    assert tb.wait(APP, "return !$(`#list .item.thread[data-key='${args[0]}']`).classList.contains('unread');", key)


def test_hover_bar_opens_a_thread(tb):
    open_chat(tb, "GroupTeam1")
    wait_text(tb, "Thread start: budget planning")
    r = tb.page(
        APP,
        HOVER
        + """
const b = [...d.querySelectorAll(".bubble")].find(x => x.textContent.includes("Thread start: budget planning"));
over(b.querySelector(".text"));
await poll(() => !bar().hidden, 1000);
const button = bar().querySelector(".thread");
button?.click();
return { title: button?.title, id: idOf(b) };""",
    )
    assert r["title"] == "Open thread", r
    assert tb.wait(APP, "return w.document.body.dataset.chat === args[0];", f"GroupTeam1/{r['id']}")


# --- the picker ---


def test_picker_all_tab_rows_and_see_all(tb):
    def calls(kind):
        return [x for x in tb.session.requests() if x["p"].endswith(kind)]

    before = len(calls("/giphy-search-gifs/search"))
    open_picker(tb, "GroupBet04", "emojiButton")
    r = tb.wait(
        APP,
        """
const p = $("#nctalk-emoji-panel");
const gifs = p.querySelectorAll(".nctalk-all-gifs img.nctalk-sticker[src]").length;
return gifs >= 3 && { gifs, heads: [...p.querySelectorAll(".nctalk-all-head > span")].map(s => s.textContent),
  emoji: p.querySelectorAll(".nctalk-all-emoji .nctalk-emoji").length,
  modes: [...p.querySelectorAll(".nctalk-mode")].map(m => m.textContent),
  placeholder: p.querySelector(".nctalk-emoji-search").placeholder, target: p.querySelector(".nctalk-target").textContent,
  focus: w.document.activeElement.classList.contains("nctalk-emoji-search") };""",
    )
    assert r["modes"] == ["All", "Emoji", "GIFs", "Stickers"], r
    assert r["heads"] == ["Emoji", "GIFs", "Stickers"] and r["emoji"] == 8 and r["gifs"] == 3, r
    assert r["placeholder"] == "Find something fun" and r["target"] == "To: Beta Room · 3 people" and r["focus"], r
    tb.page(APP, "$('#nctalk-emoji-panel').querySelectorAll('.nctalk-see-all')[1].classList.add('e2e-see');")
    tb.click(APP, ".e2e-see")
    mode = "const p = $('#nctalk-emoji-panel'); return p.querySelector('.nctalk-mode[selected]')?.dataset.mode === 'gifs' && p.querySelector('.nctalk-emoji-search').placeholder;"
    assert tb.wait(APP, mode) == "Search GIFs"
    close_picker(tb)
    assert tb.page(APP, "return w.document.activeElement.id;") == "input", "the focus goes back to the input box"
    assert [x for x in tb.session.all_requests() if x["p"].endswith("/api/v1/gifs/trending")], (
        "popular GIFs: the server"
    )
    assert len(calls("/giphy-search-gifs/search")) == before, "no search before you type"
    assert not any("/_test/giphy/" in x["p"] for x in tb.session.requests()), "no direct GIPHY request"


def test_an_emoji_goes_into_the_input_box_at_the_cursor(tb):
    open_chat(tb, "GroupZed05")
    assert tb.wait(APP, "return w.document.activeElement.id === 'input';")
    tb.type("ab")
    tb.press("\ue012")  # Left: the cursor is between a and b
    open_picker(tb, "GroupZed05", "emojiButton")
    tb.type("thumbs")
    first = tb.wait(APP, "const e = $('#nctalk-emoji-panel .nctalk-all-emoji .nctalk-emoji'); return e?.dataset.emoji;")
    tb.press("\ue007")  # Enter: the first emoji
    assert tb.wait(APP, "return $('#nctalk-emoji-panel').hidden && $('#input').textContent;") == f"a{first}b"
    assert tb.page(APP, "return w.document.activeElement.id;") == "input"
    tb.press("a", ("\ue009",))
    tb.press("\ue003")


def test_emoji_tab_one_list_and_the_category_bar_follows(tb):
    open_picker(tb, "GroupBet04", "emojiButton")
    tb.click(APP, '#nctalk-emoji-panel .nctalk-mode[data-mode="emoji"]')
    r = tb.page(
        APP,
        """
const p = $("#nctalk-emoji-panel");
const grid = p.querySelector(".nctalk-emoji-grid");
await poll(() => grid.querySelectorAll(".nctalk-emoji").length >= 1000, 5000);
const count = grid.querySelectorAll(".nctalk-emoji").length;
const selected = () => p.querySelector(".nctalk-emoji-tab[selected]")?.dataset.cat;
const food = grid.querySelector('.nctalk-emoji-section[data-cat="3"]');
grid.scrollTop = food.offsetTop + 40;
grid.dispatchEvent(new w.Event("scroll"));
await poll(() => selected() === "3", 1000);
const scrolled = selected();
p.querySelector('.nctalk-emoji-tab[data-cat="6"]').click();
await poll(() => selected() === "6", 1000);
return { count, scrolled, selected: selected(), top: grid.scrollTop,
  label: grid.querySelector('.nctalk-emoji-section[data-cat="6"]').offsetTop };""",
    )
    close_picker(tb)
    assert r["count"] > 1500, "all emoji in one list"
    assert r["scrolled"] == "3", r
    assert r["selected"] == "6" and abs(r["top"] - r["label"]) <= 1, r


def test_gif_tab_trending_with_infinite_scroll(tb):
    open_picker(tb, "GroupBet04", "gifButton")
    r = tb.page(
        APP,
        """
const p = $("#nctalk-emoji-panel");
const tiles = () => p.querySelectorAll(".nctalk-sticker-grid .nctalk-tile-gif").length;
await poll(() => tiles() >= 24, 5000);
await sleep(500); // no scrolling: no next page (it would come in this time)
const first = tiles();
const label = p.querySelector(".nctalk-grid-label")?.textContent;
const grid = p.querySelector(".nctalk-sticker-grid");
for (let round = 0; round < 3 && tiles() < 72; round++) {
  grid.scrollTop = grid.scrollHeight;
  const had = tiles();
  await poll(() => tiles() !== had, 5000);
}
grid.scrollTop = grid.scrollHeight; // at the end: no next page (it would come in this time)
await sleep(500);
return { first, after: tiles(), label, button: p.querySelectorAll("button.nctalk-more").length };""",
    )
    close_picker(tb)
    assert r["label"] == "Trending" and r["first"] == 24, "one page until you scroll (each page is a GIPHY call)"
    assert r["after"] == 72 and r["button"] == 0, "scrolling loads the next pages, to the end (72), with no button"


def test_gif_search_through_the_nextcloud_server(tb):
    open_picker(tb, "GroupBet04", "gifButton")
    tb.type("cats")
    r = tb.wait(
        APP,
        """
const p = $("#nctalk-emoji-panel");
const imgs = [...p.querySelectorAll("img.nctalk-sticker[src]")].filter(i => i.alt.startsWith("cats"));
if (imgs.length < 4) return null;
imgs[0].closest(".nctalk-sticker-btn").classList.add("e2e-gif");
return { shown: imgs.length, footer: p.querySelector(".nctalk-picker-footer").textContent };""",
    )
    assert r["shown"] >= 4 and "via Nextcloud" in r["footer"], r
    tb.click(APP, ".e2e-gif")
    send_card(tb)
    assert tb.page(APP, PICK + "return await waitFile('giphy-gif0.gif');") == "giphy-gif0.gif"
    log = tb.session.requests()
    assert any(x["p"].endswith("/giphy-search-gifs/search") and x["q"].get("term") == "cats" for x in log)
    assert not any("/_test/giphy/" in x["p"] for x in log), "no direct GIPHY request while the server offers GIFs"


def test_gif_goes_into_the_input_card_and_out_with_send(tb):
    start = time.time()
    open_picker(tb, "GroupZed05", "gifButton")
    name = tb.wait(
        APP,
        """
const tile = $("#nctalk-emoji-panel .nctalk-tile-gif img[src]")?.closest(".nctalk-sticker-btn");
if (!tile) return null;
tile.classList.add("e2e-gif");
return `giphy-tr${tile.title.split(" ").pop()}.gif`; // "Trending 3": the GIF tr3 of the fake server""",
    )
    tb.click(APP, ".e2e-gif")
    card = tb.wait(
        APP,
        PICK
        + """
const chip = $("#chips .nctalk-chip-pic");
if (!chip || chip.hasAttribute("uploading")) return null;
return { failed: chip.hasAttribute("failed"), thumb: chip.querySelector("img").src.startsWith("blob:"), closed: panel.hidden,
  shown: [...d.querySelectorAll("img.nctalk-media")].some(i => i.alt === args[0]) };""",
        name,
    )
    assert card == {"failed": False, "thumb": True, "closed": True, "shown": False}, card
    tb.page(APP, "await sleep(500);")
    r = tb.page(
        APP,
        PICK
        + """
const c = app.session.conversation("GroupZed05");
const box = $("#input");
box.focus();
w.document.execCommand("insertText", false, "Look at this");
const at = Date.now();
$("#send").click();
await new Promise(r => w.requestAnimationFrame(r));
const cardEmpty = box.textContent === "" && !$("#chips .nctalk-chip");
const pics = () => [...d.querySelectorAll("img.nctalk-media")].filter(i => i.alt === args[0]);
let pendingAt = 0;
for (let i = 0; i < 200 && !pendingAt; i++) {
  if (pics().length && c.pending.size) pendingAt = Date.now() - at;
  else await sleep(5);
}
const sent = await waitFile(args[0]);
await poll(() => !c.pending.size, 2500);
await sleep(200);
const bubble = pics()[0]?.closest(".bubble")?.textContent || "";
return { sent, cardEmpty, pendingAt, pendingLeft: c.pending.size, pictures: pics().length,
  caption: bubble.includes("Look at this"), at };""",
        name,
    )
    assert r["sent"] == name and r["caption"], r
    assert r["cardEmpty"], "the card is empty in the next frame after Send"
    assert 0 < r["pendingAt"] < 80, "the GIF is in the chat at once (before the server answers: 80 ms in the mock)"
    assert r["pendingLeft"] == 0 and r["pictures"] == 1, "the server's copy replaces the local one: no double"
    log = [x for x in tb.session.requests() if x["at"] >= start]
    sent_at = r["at"] / 1000
    upload = [x for x in log if x["m"] == "PUT" and x["p"].endswith(f"/GIFs/{name}")]
    assert upload and all(x["at"] < sent_at for x in upload), "the upload runs before Send"
    after = [x for x in log if x["at"] >= sent_at]
    assert [x["m"] for x in after if "/files_sharing/" in x["p"]] == ["POST"], "Send only shares the file"
    assert not any(x["m"] in ("PROPFIND", "PUT") for x in after), "no folder check and no upload after Send"
    assert not any(x["p"].endswith(f"/{name}") and x["m"] == "GET" for x in after), "shown from the local copy"


def test_stickers_from_google_only_after_consent(tb):
    open_picker(tb, "GroupBet04", "stickerButton")
    before = tb.wait(
        APP,
        "const p = $('#nctalk-emoji-panel'); const c = p.querySelector('.nctalk-consent'); return c && { text: c.textContent, glyphs: p.querySelectorAll('.nctalk-glyph').length };",
    )
    assert "Google sees your IP address" in before["text"] and before["glyphs"] == 0, before
    assert not any("/_test/noto/" in x["p"] for x in tb.session.requests()), "nothing from Google before the consent"
    tb.click(APP, "#nctalk-emoji-panel .nctalk-consent-ok")
    assert not tb.page(APP, "return app.session.stickers.on;"), "off until the user allows it"
    tb.answer_permission()
    assert tb.page(APP, "return w.browser.permissions.contains({ permissions: ['sensitiveDataUpload'] });")
    r = tb.page(
        APP,
        """
const p = $("#nctalk-emoji-panel");
const glyph = await poll(() => p.querySelector(".nctalk-glyph"), 3000);
glyph?.dispatchEvent(new w.MouseEvent("mouseenter"));
const animated = !!(await poll(() => glyph?.querySelector("img[src]"), 3000));
const footer = p.querySelector(".nctalk-picker-footer").textContent;
glyph?.classList.add("e2e-sticker");
return { animated, footer, on: app.session.stickers.on };""",
    )
    assert r["animated"] and r["on"] and "Stickers by Google" in r["footer"], r
    tb.click(APP, ".e2e-sticker")
    send_card(tb)
    assert tb.page(APP, PICK + "return await waitFile('noto-1f600.webp');") == "noto-1f600.webp"
    log = tb.session.requests()
    assert any(x["m"] == "PUT" and x["p"].endswith("/Stickers/noto-1f600.webp") for x in log), "uploaded to your folder"
    tb.page(APP, "app.session.stickers.on = false;")


def test_direct_giphy_only_after_consent(tb):
    # A server without the GIPHY app, and your own GIPHY key.
    tb.page(
        APP,
        "const g = app.session.gifs; g.source = async () => 'giphy'; await app.settings.set({ giphyKey: 'e2e-key-not-real' });",
    )
    try:
        open_picker(tb, "GroupBet04", "gifButton")
        text = tb.wait(APP, "return $('#nctalk-emoji-panel .nctalk-consent')?.textContent;")
        assert "IP address" in text, text
        tb.click(APP, "#nctalk-emoji-panel .nctalk-consent-ok")
        tb.answer_permission()
        assert tb.wait(APP, "return !$('#nctalk-emoji-panel .nctalk-consent-ok') && app.session.gifs.consent;")
        tb.page(APP, "$('#nctalk-emoji-panel .nctalk-emoji-search').focus();")
        tb.type("dogs")
        r = tb.wait(
            APP,
            """
const p = $("#nctalk-emoji-panel");
const n = [...p.querySelectorAll("img.nctalk-sticker[src]")].filter(i => i.alt.startsWith("dogs")).length;
return n >= 3 && { shown: n, footer: p.querySelector(".nctalk-picker-footer").textContent };""",
        )
        close_picker(tb)
    finally:
        tb.page(
            APP,
            "const g = app.session.gifs; delete g.source; g.consent = false; await app.settings.set({ giphyKey: '' });",
        )
    assert r["shown"] == 3 and "GIFs by GIPHY" in r["footer"], r
    calls = [x for x in tb.session.requests() if x["p"] == "/_test/giphy/v1/gifs/search"]
    assert calls and all(x["q"].get("q") == "dogs" and x["q"].get("rating") == "g" for x in calls), calls


def test_a_received_pdf_shows_alone_and_with_a_caption(tb):
    """A file that is not a picture shows as a link to the file, with and without a caption."""
    for text, fid, name in [("{file}", "41001", "Report alone.pdf"), ("Here is the report", "41002", "Report.pdf")]:
        file = {"type": "file", "id": fid, "name": name, "path": f"Talk/{name}", "link": f"{SERVER}/index.php/f/{fid}"}
        file |= {"mimetype": "application/pdf", "size": 48000, "preview-available": "yes"}
        raw = {"token": "GroupZed05", "actor": "alex", "message": text, "messageParameters": {"file": file}}
        tb.session.server("/_test/say_raw", raw)
    open_chat(tb, "GroupZed05")
    r = tb.wait(
        APP,
        VIEW
        + """
const link = fid => d.querySelector(`a[href$="/index.php/f/${fid}"]`);
const shown = fid => ({ name: link(fid).textContent, message: link(fid).closest("[data-remote-id]").textContent });
return link("41001") && link("41002") && { alone: shown("41001"), caption: shown("41002") };""",
    )
    assert r["alone"]["name"] == "Report alone.pdf", r
    assert r["caption"]["name"] == "Report.pdf" and "Here is the report" in r["caption"]["message"], r
