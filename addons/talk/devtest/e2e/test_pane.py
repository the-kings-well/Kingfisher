"""The Talk page: the participants pane with the meeting card, your Nextcloud status in
the toolbar (the status menu, the custom message, "Do not disturb") and the chat card of the list. The tests run
after test_basics.py, which sets up the account."""

import json
import os
import time

from common import DOWN, ESCAPE, open_chat, push
from lab import SERVER, poll
from space import APP, OPTIONS

HOSTILE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "tests")
STATUS = "/ocs/v2.php/apps/user_status/api/v1"

# Page script part: the people of the pane.
PANE = """
const rows = () => [...w.document.querySelectorAll("#participants .participant")];
const people = () => rows().map(r => [r.querySelector(".name").textContent, r.querySelector(".nctalk-presence")?.dataset.status || ""]);
"""
# Page script part: the meeting card of a conversation, after a click on its row. null: no card.
MEETING = """
async function meetingOf(token) {
  $(`#list .item[data-token="${token}"]`).click();
  await poll(() => w.document.body.dataset.chat === token);
  await poll(() => app.session.events.cached(token) !== undefined, 5000);
  await sleep(100);
  const card = $("#meeting");
  return card.hidden ? null : { title: card.querySelector(".meeting-title").textContent,
    when: card.querySelector(".meeting-when").textContent, now: card.classList.contains("now"),
    elements: card.querySelectorAll("*").length };
}
"""


def status_requests(tb, method, path):
    return [r for r in tb.session.requests() if r["m"] == method and r["p"] == STATUS + path]


def status_label(tb):
    return tb.page(APP, "return $('#status .label').textContent;")


def set_status(tb, item):
    """Choose an item of the status menu with real clicks."""
    tb.click(APP, "#status")
    assert tb.wait(APP, "return !!$('#statusMenu');")
    tb.click(APP, f'#statusMenu [data-item="{item}"]')
    assert tb.wait(APP, "return !$('#statusMenu');")


def reset_status(tb):
    tb.page(APP, "const s = app.session.userStatus; await s.clearMessage(); await s.setType('online');")


def test_the_pane_shows_the_group_name_and_its_people(tb):
    """A group shows its name, the number of people and each person with the status dot, by name as in the Chat
    tab. A person has no highlight under the mouse or after a click."""
    tb.open_space()
    open_chat(tb, "GroupFin02")
    r = tb.wait(
        APP,
        PANE
        + """
if (rows().length < 3) return null;
return { shown: !$("#pane").hidden && !$("#paneSplitter").hidden, title: $("#paneTitle").textContent,
  count: $("#participantCount").textContent, people: people(), meeting: !$("#meeting").hidden };
""",
    )
    assert r["shown"] and r["title"] == "Finance" and r["count"] == "3", r
    assert r["people"] == [["Dana Mock", "online"], ["Eli Fake", "offline"], ["Test User", "online"]], r
    assert not r["meeting"], "no meeting in the calendar"
    tb.hover(APP, "#participants .participant:nth-child(2)")
    tb.click(APP, "#participants .participant:nth-child(2)")
    look = tb.page(
        APP,
        PANE
        + "return rows().map(r => w.getComputedStyle(r).backgroundColor + ' ' + w.getComputedStyle(r).outlineStyle);",
    )
    assert set(look) == {"rgba(0, 0, 0, 0) none"}, look
    assert tb.page(APP, "return w.document.body.dataset.chat;") == "GroupFin02", "a click on a person does nothing"


def test_a_new_group_name_shows_in_the_pane(tb):
    open_chat(tb, "GroupFin02")
    try:
        tb.session.server("/_test/rename", {"token": "GroupFin02", "name": "Finance Team"})
        push(tb, "GroupFin02")
        assert tb.wait(APP, "return $('#paneTitle').textContent === 'Finance Team';")
    finally:
        tb.session.server("/_test/rename", {"token": "GroupFin02", "name": "Finance"})
        push(tb, "GroupFin02")
        assert tb.wait(APP, "return $('#paneTitle').textContent === 'Finance';")


def test_one_to_one_and_note_to_self_have_no_pane(tb):
    for token in ("DmDanax", "NoteSelf01"):
        open_chat(tb, token)
        assert tb.page(APP, "return $('#pane').hidden && $('#paneSplitter').hidden;"), token
    open_chat(tb, "GroupTeam1")
    assert tb.wait(APP, "return !$('#pane').hidden && $('#paneTitle').textContent === 'Project Team';")


def test_the_menu_of_a_person_adds_their_chat_to_favourites(tb):
    open_chat(tb, "GroupFin02")
    dana = '#participants .participant[data-actor-id="dana"]'
    assert tb.context_menu(APP, dana, "Add Dana Mock to favourites") == [
        {"label": "Add Dana Mock to favourites", "checked": False}
    ]
    assert tb.wait(
        APP,
        "return app.session.rooms.get('DmDanax')?.isFavorite && !!$('#list .item[data-token=\"DmDanax\"][data-rank=\"0\"]');",
    )
    assert tb.context_menu(APP, dana, "Remove Dana Mock from favourites")
    assert tb.wait(APP, "return !app.session.rooms.get('DmDanax')?.isFavorite;")
    # The list changes before the server answers.
    assert tb.session.wait_request(lambda r: r["m"] == "DELETE" and r["p"].endswith("/room/DmDanax/favorite"))
    calls = [r["m"] for r in tb.session.requests() if r["p"].endswith("/room/DmDanax/favorite")]
    assert calls == ["POST", "DELETE"], calls


def test_a_group_shows_its_next_meeting(tb):
    with open(os.path.join(HOSTILE, "hostile.json"), encoding="utf-8") as f:
        hostile = json.load(f)
    now = int(time.time())
    soon = now + 25 * 60
    # Thunderbird runs with the time zone of the tests. Between 23:35 and 00:00 the meeting starts on the next day.
    soon_day = "Today" if time.localtime(soon)[:3] == time.localtime(now)[:3] else "Tomorrow"
    link = f"{SERVER}/apps/calendar/edit/abc"
    events = [
        {"start": soon, "summary": "Sprint review", "location": f"{SERVER}/call/GroupAlp03", "calendarAppUrl": link},
        {"start": now - 300, "summary": "Daily", "location": f"{SERVER}/index.php/call/GroupBet04"},
        {"start": now + 3600, "summary": hostile["names"][1], "location": f"{SERVER}/call/GroupZed05"},
        {"start": now + 7200, "summary": hostile["names"][0], "location": f"{SERVER}/call/GroupCal07"},
    ]
    tb.session.server("/_test/events", events)
    tb.open_space()
    # Earlier tests opened these rooms: a new EventService, without their cached events.
    tb.page(
        APP,
        """
const s = app.session;
s.events = new s.events.constructor({ client: s.client, signal: new w.AbortController().signal, live: () => true, log: s.log });
""",
    )
    r = tb.page(
        APP,
        MEETING
        + """
const out = { soon: await meetingOf("GroupAlp03") };
out.started = await meetingOf("GroupBet04");
out.none = await meetingOf("GroupFin02");
out.bidi = await meetingOf("GroupZed05");
out.html = await meetingOf("GroupCal07");
out.pwned = w.nctalkPwned || null;
out.injected = w.document.querySelectorAll("#meeting img, #meeting script").length;
return out;
""",
    )
    assert r["soon"]["title"] == "Sprint review", r
    assert r["soon"]["when"].startswith(f"{soon_day} · ") and r["soon"]["when"].endswith(" min"), r
    assert not r["soon"]["now"], r
    assert r["started"]["now"] and r["started"]["when"].startswith("Now · started"), r
    assert r["none"] is None, r
    assert r["bidi"]["title"] == hostile["names"][1].replace("\u202e", ""), r
    assert r["html"]["title"] == hostile["names"][0] and r["html"]["elements"] == 4, r
    assert r["pwned"] is None and r["injected"] == 0, r

    open_chat(tb, "GroupAlp03")
    tb.page(APP, "w.openedLinks = []; w.ownOpenLink = app.openLink; app.openLink = url => w.openedLinks.push(url);")
    try:
        assert tb.context_menu(APP, "#meeting", "Open in Calendar") == [{"label": "Open in Calendar", "checked": False}]
        assert tb.wait(APP, "return w.openedLinks.length ? [...w.openedLinks] : null;") == [link]
    finally:
        tb.page(APP, "app.openLink = w.ownOpenLink;")


def test_the_status_menu_changes_your_status(tb):
    """The status button shows your status. Its menu has the statuses, the predefined messages, "Set a custom
    message…" and "Clear status message"; a choice changes the status in Nextcloud."""
    assert any(r["m"] == "PUT" and r["p"] == STATUS + "/heartbeat" for r in tb.session.all_requests()), "heartbeat"
    tb.open_space()
    try:
        assert tb.wait(APP, "return !$('#status').hidden && $('#status .label').textContent === 'Online';")
        tb.click(APP, "#status")
        menu = tb.wait(
            APP,
            """
const m = $("#statusMenu");
return m && [...m.querySelectorAll(".menu-item")].map(i => [i.dataset.item, i.querySelector(".menu-label").textContent,
  i.getAttribute("aria-checked"), i.hasAttribute("aria-disabled")]);
""",
        )
        items = {i[0]: i[1:] for i in menu}
        assert items["online"] == ["🟢  Online", "true", False], menu
        assert items["dnd"][0] == "⛔  Do not disturb (mute notifications)", menu
        assert items["pre:meeting"][0] == "📅  In a meeting", menu
        assert items["custom"][0] == "✏️  Set a custom message…", menu
        assert items["clear"] == ["Clear status message", None, True], "nothing to clear"
        # The keyboard: Down selects the first item, then the next; Escape closes the menu and gives the focus back
        # to the button.
        tb.press(DOWN)
        tb.press(DOWN)
        assert tb.page(APP, "return w.document.activeElement.dataset.item;") == "away"
        tb.press(ESCAPE)
        assert tb.wait(APP, "return !$('#statusMenu') && w.document.activeElement.id === 'status';")
        assert tb.page(APP, "return w.document.body.dataset.chat || null;") is not None, "Escape kept the chat open"

        tb.click(APP, "#status")
        assert tb.wait(APP, "return !!$('#statusMenu');")
        tb.click(APP, '#statusMenu [data-item="busy"]')
        assert tb.wait(APP, "return $('#status .label').textContent === 'Busy';")
        assert status_requests(tb, "PUT", "/user_status/status")
        set_status(tb, "pre:meeting")
        assert tb.wait(APP, "return $('#status .label').textContent.startsWith('📅 In a meeting · until ');")
        set_status(tb, "clear")
        assert tb.wait(APP, "return $('#status .label').textContent === 'Busy';")
        assert status_requests(tb, "DELETE", "/user_status/message")
    finally:
        reset_status(tb)


def test_a_custom_status_message(tb):
    """The panel "Set a custom message…": an emoji, a text and when it clears. One emoji only; the panel tells why it refuses."""
    tb.open_space()
    try:
        set_status(tb, "custom")
        assert tb.wait(APP, "return w.document.activeElement?.classList.contains('sp-text');")
        tb.type("Lunch")
        tb.click(APP, '#statusPanel .sp-emoji[title="🍽️"]')
        tb.page(APP, "$('#statusPanel .sp-clear').value = '1h';")
        tb.click(APP, "#statusPanel .sp-set")
        assert tb.wait(
            APP, "return !$('#statusPanel') && $('#status .label').textContent.startsWith('🍽️ Lunch · until ');"
        )
        sent = [r for r in tb.session.requests() if r["p"] == STATUS + "/user_status/message/custom"]
        assert len(sent) == 1, sent

        set_status(tb, "custom")
        tb.page(APP, "$('#statusPanel .sp-icon').value = 'ab';")
        tb.click(APP, "#statusPanel .sp-set")
        assert tb.wait(APP, "return $('#statusPanel .sp-error').textContent;") == "Use one emoji as the icon."
        tb.press(ESCAPE)
        assert tb.wait(APP, "return !$('#statusPanel');")
    finally:
        reset_status(tb)


def test_do_not_disturb_mutes_the_notifications(tb):
    """In "Do not disturb" a direct message gives no notification; the badge still counts it."""
    tb.open_space()
    try:
        set_status(tb, "dnd")
        assert tb.wait(APP, "return $('#status .nctalk-presence').dataset.status === 'dnd';")
        tb.page(OPTIONS, "await w.browser.windows.create({ type: 'popup', url: 'about:blank' }); await sleep(500);")
        before = tb.badge()
        tb.session.say("DmChrisx", "chris", "Quiet please")
        push(tb, "DmChrisx")
        assert poll(lambda: tb.badge() != before, 10), "the badge counts the message"
        assert tb.chrome("await sleep(1000); resolve(!Services.wm.getMostRecentWindow('alert:alert'));")
    finally:
        reset_status(tb)


def test_the_chat_card_shows_talk_details(tb):
    """The mouse rests on a row: the card of the conversation. A group: its members and the last message. A
    one-to-one conversation: the status of the other person. A click hides the card."""
    tb.open_space()
    card = """
if ($("#chatCard").hidden) return null;
return { name: $("#chatCard .card-name").textContent, message: $("#chatCard .card-message").textContent,
  status: $("#chatCard .card-status").getAttribute("src"),
  rows: [...$("#chatCard").querySelectorAll("tr")].map(tr => [tr.cells[0].textContent, tr.cells[1].textContent]) };
"""
    tb.hover(APP, '#list .item[data-token="GroupTeam1"]')
    r = tb.wait(APP, card)
    rows = dict(r["rows"])
    assert r["name"].startswith("Project Team") and r["message"] == "Group chat", r
    assert r["status"].endswith("status-chat.svg"), r
    assert rows["Members"].startswith("4"), r
    assert "Last message" in rows and "Account" not in rows, r
    tb.hover(APP, '#list .item[data-token="DmAlexx"]')
    r = tb.wait(APP, "const c = (() => { " + card + " })(); return c?.name === 'Alex Example' && c;")
    assert r["message"] == "Busy · 📅 In a meeting" and r["status"].endswith("status-away.svg"), r
    tb.click(APP, '#list .item[data-token="DmAlexx"]')
    assert tb.wait(APP, "return $('#chatCard').hidden;")
