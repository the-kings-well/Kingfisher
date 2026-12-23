"""The pictures for the install page (website/): a fake server with the data of a small office, and one PNG for each view.

Usage: python3 -I devtest/demo.py [--ref REF]

The add-on comes from the git ref, or from the working tree (default). The pictures go to devtest/run/demo/. All
names are invented. Run it in the dev container, with no other lab on ports 2829 and 8443.
"""

import argparse
import base64
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "e2e"))
import lab  # noqa: E402
from space import APP, OPTIONS, Space  # noqa: E402

OUT = os.path.join(lab.RUN, "demo")
WIDTH, HEIGHT = 1280, 800
TEAM = "GroupTeam1"

PEOPLE = {
    "me": "Robin Keller",
    "alex": "Alex Morgan",
    "bo": "Bo Lindqvist",
    "chris": "Chris Okafor",
    "dana": "Dana Novak",
    "eli": "Eli Tanaka",
    "fay": "Fay Moreau",
}
COLOURS = {
    "me": "#0b7285",
    "alex": "#c2255c",
    "bo": "#5f3dc4",
    "chris": "#e8590c",
    "dana": "#2b8a3e",
    "eli": "#1864ab",
    "fay": "#a61e4d",
    TEAM: "#0ca678",
    "GroupFin02": "#7048e8",
    "GroupWeb03": "#1c7ed6",
    "GroupSum04": "#f08c00",
}
STATUS = {
    "me": ("online", None, None),
    "alex": ("online", "🏡", "Working from home"),
    "bo": ("busy", "📅", "In a meeting"),
    "chris": ("away", "🚌", "Commuting"),
    "dana": ("online", None, None),
    "eli": ("offline", None, None),
    "fay": ("dnd", "🎧", "Focus time"),
}


def avatar(key, name):
    """A profile picture as Nextcloud makes it: the initials on a colour (SVG)."""
    initials = "".join(word[0] for word in name.split()[:2]).upper()
    return (
        f"<svg xmlns='http://www.w3.org/2000/svg' width='128' height='128'><rect width='128' height='128' "
        f"fill='{COLOURS.get(key, '#495057')}'/><text x='64' y='82' font-family='sans-serif' font-size='52' "
        f"fill='#fff' text-anchor='middle'>{initials}</text></svg>"
    ).encode()


def fill(state, now):
    """The rooms and messages of the office. state: a State of mockserver.py without rooms."""
    for uid, (status, icon, message) in STATUS.items():
        state.ustatus[uid] = {
            "status": status,
            "icon": icon,
            "message": message,
            "messageId": None,
            "clearAt": None,
            "userDefined": True,
        }

    def chat(token, lines, end):
        """lines: (actor, text, options of State.post). The last one is `end` minutes ago, with 3 minutes between."""
        made = []
        for i, (actor, text, *options) in enumerate(lines):
            options = options[0] if options else {}
            reply = {"reply_to": made[options["reply"]]["id"]} if "reply" in options else {}
            thread = {"thread_id": made[options["thread"]]["id"]} if "thread" in options else {}
            title = {"thread_title": options["title"]} if "title" in options else {}
            ts = now - (end + 3 * (len(lines) - 1 - i)) * 60
            m = state.post(token, actor, text, ts=ts, **reply, **thread, **title)
            if "react" in options:
                state.reactions[(token, m["id"])] = options["react"]
            made.append(m)

    state.add_room("NoteSelf01", 6, "me", "Note to self")
    state.add_room(TEAM, 2, "team", "Website relaunch", members=["alex", "bo", "chris", "dana"], fav=True)
    state.add_room("GroupFin02", 2, "finance", "Finance", members=["dana", "eli"])
    state.add_room("GroupWeb03", 2, "support", "Customer support", members=["alex", "eli", "fay"])
    state.add_room("GroupSum04", 2, "summer", "Summer party", members=["alex", "bo", "chris", "dana", "eli", "fay"])
    for uid in ("alex", "bo", "chris", "dana", "eli", "fay"):
        state.add_room(f"Dm{uid.capitalize()}x", 1, uid, PEOPLE[uid], status=STATUS[uid][0])
    chat("NoteSelf01", [("me", "Book the train to Leipzig")], 2000)
    chat("GroupFin02", [("dana", "The invoices for November are complete."), ("me", "Thank you, Dana!")], 300)
    chat("GroupWeb03", [("fay", "The new help page answers most of the questions.")], 95)
    chat("GroupSum04", [("chris", "I can bring the grill."), ("eli", "And I bring the music 🎶")], 1500)
    chat("DmAlexx", [("me", "Do you have five minutes later?"), ("alex", "Sure, after lunch.")], 40)
    chat("DmBox", [("bo", "The sketches are in the project folder.")], 180)
    chat("DmChrisx", [("chris", "My train is late, please start without me.")], 25)
    chat("DmDanax", [("dana", "Have a good weekend!"), ("me", "You too!")], 4000)
    chat("DmElix", [("eli", "The contract is signed.")], 5600)
    chat("DmFayx", [("me", "Welcome to the team, Fay!"), ("fay", "Thanks! Happy to be here 😊")], 7000)
    chat(
        TEAM,
        [
            ("alex", "Good morning! The new start page is on the test server.", {"react": {"🎉": ["bo", "me"]}}),
            ("bo", "Looks great. The **menu** is much clearer now."),
            ("dana", "Texts for the product pages", {"title": "Product texts"}),
            ("chris", "The first three are ready to read.", {"thread": 2}),
            ("me", "I will read them today.", {"thread": 2}),
            ("chris", "Before we go live, we need:\n\n1. the final pictures\n2. a check of all links\n3. a backup"),
            ("me", "I can check the links.", {"reply": 5, "react": {"👍": ["chris", "alex"]}}),
            ("bo", "To start the check:\n```\nnpm run check-links\n```"),
            ("dana", "Can we go live on Thursday?"),
            ("me", "Yes, if the pictures are ready by Wednesday.", {"reply": 8}),
            ("alex", "They will be! 📷", {"react": {"❤️": ["dana", "me"], "🚀": ["bo"]}}),
        ],
        6,
    )
    for room in state.rooms.values():
        messages = state.msgs[room["token"]]
        room.update(unreadMessages=0, lastReadMessage=messages[-1]["id"])
    state.rooms["DmChrisx"].update(unreadMessages=1, lastReadMessage=0)
    state.rooms["GroupWeb03"].update(unreadMessages=1, lastReadMessage=0)


# The views: name -> page script that shows it. args: the token of the team.
OPEN_TEAM = """
$(`.item[data-token="${args[0]}"]`).click();
await poll(() => w.document.body.dataset.chat === args[0]);
await poll(() => !$('#meeting').hidden, 10000);
const view = $('#view').contentDocument;
await poll(() => view.querySelectorAll('#Chat .msg').length > 5);
await sleep(1500);
view.scrollingElement.scrollTop = 1e9;
"""
VIEWS = {
    "1-chat": OPEN_TEAM,
    "2-emoji": """
$('#emojiButton').click();
(await poll(() => $('#nctalk-emoji-panel .nctalk-mode[data-mode="emoji"]'))).click();
(await poll(() => $('#nctalk-emoji-panel .nctalk-emoji-tab[data-cat="0"]'))).click();
await sleep(1500);
""",
    "3-start": """
$('#emojiButton').click();
w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
$('#input').focus();
await sleep(500);
""",
}


def save(name, picture):
    with open(os.path.join(OUT, name + ".png"), "wb") as f:
        f.write(base64.b64decode(picture["png"]))
    print(name, picture["size"], flush=True)


def main():
    from parity import CAPTURE, POPUP

    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--ref", default=lab.WORKTREE, help="the git ref of the add-on (default: the working tree)")
    ref = ap.parse_args().ref
    lab.ports_free()
    shutil.rmtree(OUT, ignore_errors=True)
    xpi = lab.build(os.path.join(OUT, "work", "xpi"), ref=ref)
    profile = os.path.join(OUT, "work", "profile")
    lab.make_profile(profile, xpi)
    server = lab.FakeServer(os.path.join(OUT, "work", "mockserver.log"), ["--demo", "--delay-ms", "10"])
    tb = None
    try:
        tb = lab.Thunderbird(profile)
        lab.trust_certificate(tb.m)
        sp = Space(tb.session)
        sp.close_first_run_dialog()
        sp.wait_page(OPTIONS)
        if not sp.setup_account("me", "test-password-not-real", lab.SERVER):
            raise RuntimeError("the test account did not connect")
        sp.close_tab(OPTIONS)
        sp.chrome(f"win.resizeTo({WIDTH}, {HEIGHT}); await sleep(800); resolve(true);")
        start = int(time.time()) + 25 * 60
        event = {"start": start, "summary": "Weekly check-in", "location": f"{lab.SERVER}/call/{TEAM}"}
        sp.session.server("/_test/events", [event])
        sp.open_space()
        time.sleep(2)
        for name, script in VIEWS.items():
            sp.page(APP, script + "\nreturn true;", TEAM, timeout=60000)
            save(name, sp.chrome(CAPTURE))
        sp.session.server("/_test/ring", {"token": "DmAlexx", "actor": "alex"})
        lab.poll(lambda: sp.popups("/call/ring.html"), 15)
        time.sleep(1.5)
        save("4-incoming-call", sp.chrome(POPUP, "/call/ring.html"))
    finally:
        if tb:
            tb.stop()
        server.stop()
    shutil.rmtree(os.path.join(OUT, "work"), ignore_errors=True)


if __name__ == "__main__":
    main()
