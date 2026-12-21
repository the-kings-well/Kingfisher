"""E2E test session: a fresh profile, the fake Talk server, the organisation settings as
Thunderbird policies, and a headless Thunderbird with the add-on. The tests start with the setup page, as a new user.
Nothing here talks to a real server or uses your own profile.
"""

import os
import shutil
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


@pytest.fixture(scope="session")
def tb():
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
    """A screenshot of each failed test, in devtest/run/e2e/."""
    outcome = yield
    report = outcome.get_result()
    space = item.funcargs.get("tb") if hasattr(item, "funcargs") else None
    if report.when == "call" and report.failed and space:
        try:
            space.m.screenshot(os.path.join(E2E, item.name + ".png"))
        except Exception:  # noqa: BLE001 - a failed screenshot must not hide the test failure
            pass
