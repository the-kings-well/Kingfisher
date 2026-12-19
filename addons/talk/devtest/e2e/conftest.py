"""E2E test session: a fresh profile, the fake Talk server and a headless Thunderbird with the add-on.

The installed build has an update URL on the fake server, for the auto-update test. Nothing here talks to a real
server or uses your own profile.
"""

import os
import shutil
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from lab import ADDON, ADDON_ID, RUN, SERVER, FakeServer, Thunderbird, build, connect, make_profile, ports_free  # noqa: E402,F401

E2E = os.path.join(RUN, "e2e")
PROFILE = os.path.join(E2E, "profile")
UPDATE_URL = SERVER + "/_test/updates/updates.json"


# Privacy: every host that Thunderbird contacts in the session (test_zz_only_the_server_is_contacted). Installed
# before the account exists, so the first requests count too. The observer is found again by its marker.
WATCH_HOSTS = """
const watch = {
  marker: "nctalk-e2e-hosts",
  hosts: {},
  observe(subject) {
    try {
      const uri = subject.QueryInterface(Ci.nsIChannel).URI;
      const key = uri.scheme + "://" + uri.hostPort;
      this.hosts[key] = (this.hosts[key] || 0) + 1;
    } catch (e) {}
  },
};
watch.wrappedJSObject = watch;
Services.obs.addObserver(watch, "http-on-modify-request");
resolve(true);
"""


@pytest.fixture(scope="session")
def tb():
    """The add-on as the e2e profile installs it: the current code, with the fake server as the default server and
    as the update server (the auto-update test)."""
    try:
        ports_free()
    except SystemExit as e:
        pytest.exit(str(e), 2)
    shutil.rmtree(E2E, ignore_errors=True)
    shutil.rmtree(os.path.join(RUN, "updates"), ignore_errors=True)  # no update from an earlier run
    os.makedirs(os.path.join(RUN, "updates"))
    xpi = build(os.path.join(E2E, "xpi"), update_url=UPDATE_URL)
    make_profile(PROFILE, xpi)
    server = FakeServer(os.path.join(E2E, "mockserver.log"), ["--delay-ms", "20"])
    tbird = None
    try:
        tbird = Thunderbird(PROFILE)
        tbird.m.js(WATCH_HOSTS)
        connect(tbird.session)
        yield tbird.session
    finally:
        if tbird:
            tbird.stop()
        server.stop()


@pytest.fixture(autouse=True)
def fresh_log(request):
    """Each test starts with an empty request log on the fake server (tb.all_requests() has the whole session)."""
    if "tb" in request.fixturenames:
        request.getfixturevalue("tb").reset()


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    """A screenshot of each failed test, in devtest/run/e2e/ (CI keeps the folder)."""
    outcome = yield
    report = outcome.get_result()
    session = item.funcargs.get("tb") if hasattr(item, "funcargs") else None
    if report.when == "call" and report.failed and session:
        try:
            session.m.screenshot(os.path.join(E2E, item.name + ".png"))
        except Exception:  # noqa: BLE001 - a failed screenshot must not hide the test failure
            pass
