"""E2E test session: a fresh profile, the fake Talk server, the organisation settings as
Thunderbird policies, and a headless Thunderbird with the add-on. The tests start with the setup page, as a new user.
Nothing here talks to a real server or uses your own profile.
"""

import json
import os
import shutil
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from lab import (  # noqa: E402
    ADDON_ID,
    RUN,
    SERVER,
    WATCH_HOSTS,
    FakeServer,
    Session,
    Thunderbird,
    build,
    make_profile,
    ports_free,
    trust_certificate,
)
from space import Space, remove_policies, write_policies  # noqa: E402

E2E = os.path.join(RUN, "e2e")
PROFILE = os.path.join(E2E, "profile")
# The organisation settings of the session (policies.json).
ORG = {"server": SERVER, "emojiFolder": "Kingfisher/Emoji"}
DISPLAY_SIZE = [1280, 800]


@pytest.fixture(scope="session")
def display():
    """A virtual display: the screen that the calls share. Thunderbird itself is headless and does not show on it."""
    read, write = os.pipe()
    screen = "x".join(map(str, [*DISPLAY_SIZE, 24]))
    args = ["Xvfb", "-displayfd", str(write), "-screen", "0", screen, "-nolisten", "tcp"]
    xvfb = subprocess.Popen(args, pass_fds=[write], stderr=subprocess.DEVNULL)
    os.close(write)
    with os.fdopen(read) as f:
        os.environ["DISPLAY"] = f":{f.readline().strip()}"
    yield
    xvfb.terminate()
    xvfb.wait(timeout=10)


@pytest.fixture(scope="session")
def tb(display):
    try:
        ports_free()
    except SystemExit as e:
        pytest.exit(str(e), 2)
    shutil.rmtree(E2E, ignore_errors=True)
    xpi = build(os.path.join(E2E, "xpi"), update_url=f"{SERVER}/_test/updates/updates.json")
    # Notifications in Thunderbird's own alert window, which the tests can read and click.
    make_profile(PROFILE, xpi, {"alerts.useSystemBackend": False})
    write_policies(ORG, ADDON_ID)
    server = FakeServer(os.path.join(E2E, "mockserver.log"), ["--delay-ms", "20"])
    tbird = None

    def start():
        nonlocal tbird
        tbird = Thunderbird(PROFILE)
        tbird.m.js(WATCH_HOSTS)
        trust_certificate(tbird.m)
        return tbird.session

    def restart():
        """Quit Thunderbird and start it again with the same profile."""
        tbird.quit()
        space.attach(start())
        space.close_first_run_dialog()

    try:
        space = Space(start(), restart)
        space.close_first_run_dialog()
        yield space
    finally:
        if tbird:
            tbird.stop()
        server.stop()
        remove_policies()


@pytest.fixture(autouse=True)
def fresh_log(request):
    """Each test starts with an empty request log on the fake server."""
    if "tb" in request.fixturenames:
        session: Session = request.getfixturevalue("tb").session
        session.reset()


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    """Of each failed test, in devtest/run/e2e/: a screenshot and the requests to the fake server."""
    outcome = yield
    report = outcome.get_result()
    space = item.funcargs.get("tb") if hasattr(item, "funcargs") else None
    if report.when == "call" and report.failed and space:
        try:
            space.m.screenshot(os.path.join(E2E, item.name + ".png"))
            with open(os.path.join(E2E, item.name + ".json"), "w", encoding="utf-8") as f:
                json.dump(space.session.requests(), f, indent=1)
        except Exception:  # noqa: BLE001 - a failed report must not hide the test failure
            pass
