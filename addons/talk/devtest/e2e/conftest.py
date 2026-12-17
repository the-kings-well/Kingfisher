"""E2E test session: a fresh profile, the fake Talk server and a headless Thunderbird with the add-on.

The installed build has an update URL on the fake server, for the auto-update test. Nothing here talks to a real
server or uses your own profile.
"""

import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.request

import pytest

DEVTEST = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ADDON = os.path.dirname(DEVTEST)
RUN = os.path.join(DEVTEST, "run")
E2E = os.path.join(RUN, "e2e")
PROFILE = os.path.join(E2E, "profile")
SERVER = "https://127.0.0.1:8443"
UPDATE_URL = SERVER + "/_test/updates/updates.json"
ADDON_ID = "talk@kingfisher"

sys.path.insert(0, DEVTEST)
from marionette import Marionette  # noqa: E402
from measure import PRE  # noqa: E402
from setup import prepare  # noqa: E402

_ctx = ssl.create_default_context()
_ctx.check_hostname = False
_ctx.verify_mode = ssl.CERT_NONE


def port_open(port):
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def wait_port(port, seconds):
    end = time.time() + seconds
    while not port_open(port):
        if time.time() > end:
            raise TimeoutError(f"port {port} not open after {seconds} s")
        time.sleep(0.3)


def certificate():
    if os.path.exists(os.path.join(RUN, "cert.pem")):
        return
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"]
        + ["-days", "365", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"]
        + ["-keyout", os.path.join(RUN, "key.pem"), "-out", os.path.join(RUN, "cert.pem")],
        check=True,
        capture_output=True,
    )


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


def build_xpi():
    """The add-on as the e2e profile installs it: the current code, with the fake server as the default server and
    as the update server."""
    build = [sys.executable, "-I", os.path.join(ADDON, "build.py")]
    org = ["--default-server", SERVER, "--emoji-folder", "Kingfisher/Emoji"]
    subprocess.run(build + org + ["--update-url", UPDATE_URL, "--out", E2E], check=True)
    with open(os.path.join(ADDON, "manifest.json")) as f:
        version = json.load(f)["version"]
    return os.path.join(E2E, f"kingfisher-talk-{version}.xpi")


class Session:
    """Run chrome JS in the test Thunderbird and drive the fake server."""

    def __init__(self, m):
        self.m = m

    def js(self, script, *args, timeout=60000):
        return self.m.js(PRE + script, *args, timeout=timeout)

    def server(self, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(
            SERVER + path, data=data, method="POST" if data else "GET", headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, context=_ctx) as r:
            return json.loads(r.read() or b"null")

    def say(self, token, actor, text):
        return self.server("/_test/say", {"token": token, "actor": actor, "text": text})

    def requests(self, n=3000):
        return self.server(f"/_test/log?n={n}")

    def wait(self, script, *args, seconds=20):
        """Run `script` (it resolves a value) until the value is truthy. Returns the last value."""
        end = time.time() + seconds
        while True:
            value = self.js(script, *args)
            if value or time.time() > end:
                return value
            time.sleep(0.5)


@pytest.fixture(scope="session")
def tb():
    if port_open(2829) or port_open(8443):
        pytest.exit("Port 2829 or 8443 is in use: stop the devtest Thunderbird and the fake server first.", 2)
    os.makedirs(RUN, exist_ok=True)
    shutil.rmtree(E2E, ignore_errors=True)
    os.makedirs(os.path.join(PROFILE, "extensions"))
    shutil.rmtree(os.path.join(RUN, "updates"), ignore_errors=True)  # no update from an earlier run
    os.makedirs(os.path.join(RUN, "updates"))
    certificate()
    shutil.copy(os.path.join(DEVTEST, "user.js"), PROFILE)  # no background update checks: the test asks itself
    with open(os.path.join(PROFILE, "user.js"), "a") as f:
        # Google stickers and GIPHY: the fake server (the add-on reads these prefs only when they are set)
        f.write(f'user_pref("extensions.nctalk.test.stickerBase", "{SERVER}/_test/noto");\n')
        f.write(f'user_pref("extensions.nctalk.test.giphyBase", "{SERVER}/_test/giphy");\n')
        # Calls: fake camera and microphone, WebRTC on 127.0.0.1 (no network interface needed)
        f.write('user_pref("media.navigator.streams.fake", true);\n')
        f.write('user_pref("media.peerconnection.ice.loopback", true);\n')
    shutil.copy(build_xpi(), os.path.join(PROFILE, "extensions", ADDON_ID + ".xpi"))

    log = open(os.path.join(E2E, "mockserver.log"), "w")
    mock = subprocess.Popen(
        [sys.executable, "-I", os.path.join(DEVTEST, "mockserver.py"), "--delay-ms", "20"], stdout=log, stderr=log
    )
    tbird = subprocess.Popen(["sh", os.path.join(DEVTEST, "tb.sh")], env={**os.environ, "PROFILE": PROFILE})
    try:
        wait_port(8443, 20)
        wait_port(2829, 90)
        m = Marionette()
        m.js(WATCH_HOSTS)
        result = prepare(m)
        assert result["connected"], result
        yield Session(m)
    finally:
        subprocess.run(["sh", os.path.join(DEVTEST, "stop.sh")], env={**os.environ, "PROFILE": PROFILE}, check=False)
        tbird.wait(timeout=30)
        mock.terminate()
        mock.wait(timeout=10)
        log.close()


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
