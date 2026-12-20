"""The test lab: a throwaway Thunderbird profile, the fake Talk server and a headless Thunderbird with the add-on.

The e2e tests, the benchmark (bench.py) and the parity check (parity.py) use it. A lab never uses your own
Thunderbird profile or a real server. The add-on comes from the working tree or from a git ref; the lab itself
(fake server, scripts) always comes from the working tree, so that two refs are measured in the same way.
"""

import glob
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

DEVTEST = os.path.dirname(os.path.abspath(__file__))
ADDON = os.path.dirname(DEVTEST)
REPO = os.path.dirname(os.path.dirname(ADDON))
RUN = os.path.join(DEVTEST, "run")
SERVER = "https://127.0.0.1:8443"
ADDON_ID = "talk@kingfisher"
MARIONETTE_PORT = 2829
SERVER_PORT = 8443
# Build files that are not in git: tools/prepare.sh fetches them (hashes in tools/fluent.sha256).
PREPARED = ["msgstyle/fonts", "msgstyle/emoji-font.css"]

sys.path.insert(0, DEVTEST)
from marionette import Marionette  # noqa: E402
from measure import PRE  # noqa: E402
from setup import prepare  # noqa: E402

_ctx = ssl.create_default_context()
_ctx.check_hostname = False
_ctx.verify_mode = ssl.CERT_NONE


def poll(fn, seconds=10, step=0.1):
    """Call fn until it gives a truthy value, for at most `seconds`. Returns the value, or the last value."""
    end = time.time() + seconds
    while True:
        value = fn()
        if value or time.time() > end:
            return value
        time.sleep(step)


def port_open(port):
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def wait_port(port, seconds):
    end = time.time() + seconds
    while not port_open(port):
        if time.time() > end:
            raise TimeoutError(f"port {port} not open after {seconds} s")
        time.sleep(0.3)


def ports_free():
    """Stop when another lab (an e2e run, the manual test Thunderbird) uses the ports."""
    if port_open(MARIONETTE_PORT) or port_open(SERVER_PORT):
        raise SystemExit("Port 2829 or 8443 is in use: stop the devtest Thunderbird and the fake server first.")


def certificate():
    if os.path.exists(os.path.join(RUN, "cert.pem")):
        return
    os.makedirs(RUN, exist_ok=True)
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


WORKTREE = "worktree"  # the name of the working tree (changes that are not committed) where a git ref is asked


def commit_of(ref):
    """The full commit id of a git ref, or WORKTREE."""
    if ref == WORKTREE:
        return WORKTREE
    out = subprocess.run(["git", "-C", REPO, "rev-parse", "--verify", ref + "^{commit}"], capture_output=True)
    if out.returncode:
        raise SystemExit(f"not a git commit: {ref}")
    return out.stdout.decode().strip()


def build(out, ref=None, update_url="", space=False):
    """Build the XPI into `out`, with the fake server as the organisation server. ref: build the add-on of this
    commit, else (also WORKTREE) the working tree. space: the Space version (its organisation settings come from
    the policies, see space.py). Returns the path of the XPI."""
    if ref == WORKTREE:
        ref = None
    src = ADDON
    tmp = None
    if ref:
        tmp = tempfile.mkdtemp(prefix="kingfisher-ref-")
        archive = os.path.join(tmp, "src.tar")
        subprocess.run(["git", "-C", REPO, "archive", "-o", archive, commit_of(ref)], check=True)
        with tarfile.open(archive) as t:
            t.extractall(tmp, filter="data")
        src = os.path.join(tmp, "addons", "talk")
        for name in PREPARED:
            here, there = os.path.join(ADDON, name), os.path.join(src, name)
            if os.path.isdir(here):
                shutil.copytree(here, there, dirs_exist_ok=True)
            elif os.path.exists(here):
                shutil.copy(here, there)
    try:
        shutil.rmtree(out, ignore_errors=True)
        args = ["--space"] if space else ["--default-server", SERVER, "--emoji-folder", "Kingfisher/Emoji"]
        args += ["--out", out]
        if update_url:
            args += ["--update-url", update_url]
        done = subprocess.run([sys.executable, "-I", os.path.join(src, "build.py"), *args], capture_output=True)
        if done.returncode:
            raise SystemExit(f"build failed ({ref or 'working tree'}):\n{done.stderr.decode()}")
    finally:
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    (xpi,) = glob.glob(os.path.join(out, "kingfisher-talk-*.xpi"))
    return xpi


def make_profile(profile, xpi, prefs=None):
    """A new profile with the add-on, the test prefs and no background traffic. prefs: more prefs {name: value}."""
    shutil.rmtree(profile, ignore_errors=True)
    os.makedirs(os.path.join(profile, "extensions"))
    shutil.copy(os.path.join(DEVTEST, "user.js"), profile)
    with open(os.path.join(profile, "user.js"), "a") as f:
        for name, value in (prefs or {}).items():
            f.write(f"user_pref({json.dumps(name)}, {json.dumps(value)});\n")
        # Google stickers and GIPHY: the fake server (the add-on reads these prefs only when they are set)
        f.write(f'user_pref("extensions.nctalk.test.stickerBase", "{SERVER}/_test/noto");\n')
        f.write(f'user_pref("extensions.nctalk.test.giphyBase", "{SERVER}/_test/giphy");\n')
    shutil.copy(xpi, os.path.join(profile, "extensions", ADDON_ID + ".xpi"))


class Session:
    """Run chrome JS in the test Thunderbird and drive the fake server."""

    def __init__(self, m, pid=None):
        self.m = m
        self.pid = pid
        self.history = []  # the request logs before the resets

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
        """Run `script` (it resolves a value) in Thunderbird until the value is truthy, for at most `seconds`.
        Returns the last value."""
        loop = (
            "const check = () => new Promise(async (resolve, reject) => {\ntry {\n"
            + script
            + "\n} catch (e) { reject(e); }\n});\n"
            + f"resolve(await poll(check, {int(seconds * 1000)}, 50));"
        )
        return self.js(loop, *args, timeout=int(seconds * 1000) + 30000)

    def open_chat(self, key):
        """Select the conversation (token, or token/thread id) and wait until its messages show."""
        self.js("await openChat(args[0]); resolve(0);", key)

    def bubbles(self, key):
        """The texts of the message bubbles of the conversation."""
        return self.js("resolve(bubbleTexts(await select(args[0])));", key)

    def wait_bubble(self, key, text, seconds=20):
        """Wait until a message bubble of the conversation has `text`. Returns False at the timeout."""
        script = "resolve(bubbleTexts(await select(args[0])).some(t => t.includes(args[1])));"
        return bool(self.wait(script, key, text, seconds=seconds))

    def wait_request(self, match, seconds=10):
        """Wait until the request log has a request that `match` accepts. Returns it, or None."""
        return poll(lambda: next((x for x in self.requests() if match(x)), None), seconds)

    def all_requests(self):
        """The requests of the session: the logs before the resets and the log now."""
        return self.history + self.requests()

    def reset(self):
        """Clear the request log and the recorded mentions and edits of the fake server (history keeps the log)."""
        self.history += self.requests()
        self.server("/_test/reset", {})


class FakeServer:
    """The fake Talk server as a child process. args: options of mockserver.py."""

    def __init__(self, log_path, args=()):
        certificate()
        self.log = open(log_path, "w")
        self.proc = subprocess.Popen(
            [sys.executable, "-I", os.path.join(DEVTEST, "mockserver.py"), *args], stdout=self.log, stderr=self.log
        )
        wait_port(SERVER_PORT, 20)

    def stop(self):
        self.proc.terminate()
        self.proc.wait(timeout=10)
        self.log.close()


class Thunderbird:
    """A headless test Thunderbird on `profile`. `pid` is the main process (tb.sh replaces itself with it)."""

    def __init__(self, profile):
        self.profile = profile
        self.proc = subprocess.Popen(["sh", os.path.join(DEVTEST, "tb.sh")], env={**os.environ, "PROFILE": profile})
        self.pid = self.proc.pid
        wait_port(MARIONETTE_PORT, 90)
        self.m = Marionette()
        self.session = Session(self.m, self.pid)

    def quit(self):
        """A normal quit: Thunderbird writes the prefs and the logins of the profile."""
        try:
            self.m.cmd("Marionette:Quit", {"flags": ["eForceQuit"]})
        except (OSError, RuntimeError):
            pass
        try:
            self.proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.stop()
        while port_open(MARIONETTE_PORT):
            time.sleep(0.2)

    def stop(self):
        env = {**os.environ, "PROFILE": self.profile}
        subprocess.run(["sh", os.path.join(DEVTEST, "stop.sh")], env=env, check=False, capture_output=True)
        self.proc.wait(timeout=30)


def connect(session):
    """Trust the test certificate, make the test account and open the Chat tab. Stops if it does not connect."""
    result = prepare(session.m)
    if not result["connected"]:
        raise RuntimeError(f"the test account did not connect: {result}")
    return result


def contacted_hosts(m):
    """The hosts that Thunderbird contacted since WATCH_HOSTS: {"scheme://host:port": requests}, without Mozilla's own
    services."""
    hosts = m.js(
        """
const e = Services.obs.enumerateObservers("http-on-modify-request");
let found = null;
while (e.hasMoreElements()) {
  const o = e.getNext();
  if (o.wrappedJSObject?.marker === "nctalk-e2e-hosts") found = o.wrappedJSObject.hosts;
}
resolve(found);"""
    )
    if hosts is None:
        raise RuntimeError("the request observer (WATCH_HOSTS) is not installed")
    mozilla = re.compile(r"\.(mozilla\.(org|com|net)|firefox\.com|thunderbird\.net|mozaws\.net)(:\d+)?$")
    return {h: n for h, n in hosts.items() if not mozilla.search(h)}
