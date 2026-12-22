"""The add-on: the setup, the Kingfisher button with the unread count, the notifications and the
options. The tests run in this order: the first ones set up the account."""

import json
import os
import re

from common import MENTION, ROOMS, expected_badge, push
from conftest import ORG, SERVER
from lab import ADDON, poll
from space import APP, OPTIONS

PASSWORD = "test-password-not-real"
FIELDS = """
return Object.fromEntries([...w.document.querySelectorAll("input, select")].map(i =>
  [i.name, { value: i.type === "checkbox" ? i.checked : i.value, locked: i.disabled }]));
"""


def state_text(tb):
    return tb.page(OPTIONS, "return $('#state').textContent;")


def test_the_setup_opens_after_the_install(tb):
    """A new install opens the setup page, without Thunderbird's address toolbar. The organisation settings
    (policies) show their values, greyed out."""
    assert tb.wait_page(OPTIONS)
    assert tb.toolbar_shown(OPTIONS) is False
    fields = tb.page(OPTIONS, FIELDS)
    assert fields["server"] == {"value": SERVER, "locked": True}
    assert fields["emojiFolder"] == {"value": ORG["emojiFolder"], "locked": True}
    assert fields["libraryFolder"] == {"value": "Talk/GIFs", "locked": False}
    assert fields["gifsStickers"] == fields["customEmoji"] == {"value": False, "locked": False}
    assert fields["user"] == {"value": "", "locked": False}
    assert fields["autoConnect"] == {"value": True, "locked": False}


def test_the_settings_page_shows_the_version_and_the_build_code(tb):
    shown = tb.wait(
        OPTIONS, "return $('#version-build').textContent && [...$('#version').children].map(x => x.textContent);"
    )
    with open(os.path.join(ADDON, "manifest.json"), encoding="utf-8") as f:
        assert shown[0] == json.load(f)["version"], shown
    assert re.fullmatch(r"[0-9a-f]{7}", shown[1]), shown


def test_connect_needs_the_login_first(tb):
    """Without a login name and an app password, Connect asks for them and sends nothing."""
    tb.click(OPTIONS, "#connect")
    assert state_text(tb) == "Enter your login name and an app password."
    assert tb.session.requests() == []


def test_connect_asks_for_the_permission_to_reach_the_server(tb):
    """Connect asks Thunderbird for the permission to reach the server. Without it, no request goes out. With it,
    the add-on connects, and the password field shows that the password is saved."""
    tb.page(OPTIONS, "$('#opt-user').value = 'me'; $('#opt-password').value = args[0];", PASSWORD)
    tb.click(OPTIONS, "#connect")
    tb.answer_permission(allow=False)
    assert tb.wait(OPTIONS, "return $('#state').dataset.state === 'problem' && $('#state').textContent;") == (
        "Thunderbird needs your permission to connect to 127.0.0.1:8443."
    )
    assert tb.session.requests() == []

    tb.click(OPTIONS, "#connect")
    tb.answer_permission(allow=True)
    assert tb.wait(OPTIONS, "return $('#state').dataset.state === 'connected' && $('#state').textContent;") == (
        "Connected as Test User."
    )
    paths = [r["p"] for r in tb.session.requests()]
    assert "/ocs/v2.php/cloud/user" in paths and ROOMS in paths, paths
    saved = tb.page(
        OPTIONS,
        "return { user: app.settings.get('user'), saved: app.settings.get('password') === args[0],"
        " field: $('#opt-password').value, placeholder: $('#opt-password').placeholder };",
        PASSWORD,
    )
    assert saved == {"user": "me", "saved": True, "field": "", "placeholder": "(saved)"}


def test_the_button_shows_the_unread_count_with_the_space_closed(tb):
    """The Kingfisher button shows Talk's unread count: the messages of one-to-one chats, and one for each group
    with a mention. The background keeps it up to date while the Talk page is closed."""
    assert APP not in "".join(tb.tabs())
    assert poll(lambda: tb.badge() == expected_badge(tb), 10), (tb.badge(), expected_badge(tb))
    start = int(tb.badge())

    tb.session.say("DmAlexx", "alex", "One more question")
    push(tb, "DmAlexx")
    assert poll(lambda: tb.badge() == str(start + 1), 10), tb.badge()

    tb.session.say("GroupFin02", "dana", "A group message without a mention")
    for actor in ["dana", "eli"]:
        say = {"token": "GroupFin02", "actor": actor, "message": "Look {mention-user1}", "messageParameters": MENTION}
        tb.session.server("/_test/say_raw", say)
    push(tb, "GroupFin02")
    assert poll(lambda: tb.badge() == str(start + 2), 10), tb.badge()
    assert tb.badge() == expected_badge(tb)


def test_a_direct_message_shows_a_notification_that_opens_the_chat(tb):
    """While the main window has no focus, a direct message shows a notification with the sender and the text. A
    click on it opens the Talk page at the chat."""
    tb.page(OPTIONS, "await w.browser.windows.create({ type: 'popup', url: 'about:blank' }); await sleep(500);")
    tb.session.say("DmChrisx", "chris", "Are you there?")
    push(tb, "DmChrisx")
    assert tb.alert_texts() == {"title": "Chris Demo", "text": "Are you there?"}
    tb.click_alert()
    assert tb.wait_page(APP)
    assert tb.wait(APP, "return w.document.body.dataset.chat;") == "DmChrisx"
    assert tb.wait(APP, "return $('.item.selected')?.dataset.token;") == "DmChrisx"
    assert tb.toolbar_shown(APP) is False


def test_tabs_of_other_pages_keep_the_address_toolbar(tb):
    """The add-on hides the address toolbar only above its own pages."""
    tb.open_tab(SERVER + "/status.php")
    try:
        assert tb.toolbar_shown("/status.php") is True
    finally:
        tb.close_tab("/status.php")


def test_the_talk_page_shows_the_list_and_opens_the_settings(tb):
    """With no chat open, the Talk page shows the list and the Kingfisher on the empty screen. Its Settings button
    opens the settings page."""
    tb.open_space()
    tb.page(APP, "$('#list').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));")
    assert tb.wait(APP, "return w.document.body.dataset.state === 'connected' && $('#noConvTitle').textContent;") == (
        "Conversations will be displayed here."
    )
    assert tb.wait(APP, "return !$('#noConvScreen').hidden && $('#perch .perch-bird').complete;")
    tb.click(APP, "#settings")
    assert tb.chrome(
        "resolve(await poll(() => tabmail.currentTabInfo.browser?.currentURI?.spec.endsWith(args[0])));", OPTIONS
    )


def test_options_are_saved_at_each_change_and_locked_options_stay(tb):
    """An option is saved when it changes. An option that the organisation sets cannot change."""
    tb.page(
        OPTIONS,
        """
const set = (id, value) => { const i = $(id); i.type === "checkbox" ? (i.checked = value) : (i.value = value);
  i.dispatchEvent(new w.Event("change")); };
set("#opt-pollSeconds", "5");
set("#opt-showChangelog", true);
set("#opt-notificationInfo", "name");
""",
    )
    saved = tb.wait(
        OPTIONS,
        "const s = (await w.browser.storage.local.get('settings')).settings;"
        " return s.pollSeconds === 5 && [s.pollSeconds, s.showChangelog, s.notificationInfo];",
    )
    assert saved == [5, True, "name"]
    assert tb.page(OPTIONS, "return $('#opt-pollSeconds-saved').textContent;") == "Saved"
    locked = tb.page(
        OPTIONS,
        "return { changed: await app.settings.set({ server: 'https://other.example', emojiFolder: 'Other' }),"
        " server: app.settings.get('server'), emoji: app.settings.get('emojiFolder') };",
    )
    assert locked == {"changed": [], "server": SERVER, "emoji": ORG["emojiFolder"]}


def test_a_group_message_shows_a_notification_only_with_a_mention(tb):
    """A group message gives no notification. A group message that mentions you gives one (name only: the option
    of the test before)."""
    tb.page(OPTIONS, "await w.browser.windows.create({ type: 'popup', url: 'about:blank' }); await sleep(500);")
    tb.session.say("GroupTeam1", "bo", "Nothing for you")
    push(tb, "GroupTeam1")
    assert tb.session.wait_request(lambda r: r["p"] == ROOMS)
    tb.session.reset()
    assert tb.session.wait_request(lambda r: r["p"] == ROOMS)  # the next check of the room list
    assert tb.chrome("resolve(!Services.wm.getMostRecentWindow('alert:alert'));")
    say = {"token": "GroupTeam1", "actor": "bo", "message": "Ask {mention-user1}", "messageParameters": MENTION}
    tb.session.server("/_test/say_raw", say)
    push(tb, "GroupTeam1")
    assert tb.alert_texts() == {"title": "Bo Sample", "text": "New message"}
    tb.click_alert()
    assert tb.wait(APP, "return w.document.body.dataset.chat === 'GroupTeam1';")


def test_disconnect_stops_the_requests_and_connect_needs_no_new_password(tb):
    """Disconnect stops all requests. Connect again uses the saved password and the permission of the setup."""
    tb.click(OPTIONS, "#disconnect")
    assert tb.wait(OPTIONS, "return $('#state').dataset.state === 'offline';")
    tb.session.reset()
    # 5 s is the poll interval now.
    assert tb.session.wait_request(lambda r: not r["p"].startswith("/_test/"), seconds=7) is None
    tb.click(OPTIONS, "#connect")
    assert tb.wait(OPTIONS, "return $('#state').dataset.state === 'connected';")
    assert tb.chrome("resolve(!win.PopupNotifications.panel.querySelector('popupnotification'));")
