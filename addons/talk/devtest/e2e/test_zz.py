"""The end of the session: only the server was contacted, a restart, and an update of the add-on."""

import hashlib
import json
import os
import shutil
import zipfile

from common import expected_badge
from conftest import PROFILE, SERVER
from lab import ADDON_ID, RUN, contacted_hosts, poll
from space import APP, OPTIONS
from test_calls import in_call, my_window, start_call

UPDATES = os.path.join(RUN, "updates")  # the fake server serves it at /_test/updates/


def test_y_only_the_server_is_contacted(tb):
    """Privacy: in the whole session, Thunderbird with the add-on contacted only the (fake) Talk server."""
    other = {h: n for h, n in contacted_hosts(tb.m).items() if h != SERVER}
    assert other == {}, f"requests to other hosts: {other}"


def test_z_after_a_restart_the_add_on_connects_again(tb):
    """After a restart of Thunderbird: one Kingfisher button with the unread count, the connection without the
    setup page, and still no request to another host. Thunderbird opens the tabs again that were open, without the
    address toolbar."""
    tb.close_tab(OPTIONS)
    tb.restart()
    assert poll(lambda: tb.badge() == expected_badge(tb), 20), (tb.badge(), expected_badge(tb))
    assert (
        tb.chrome(
            "resolve([...doc.querySelectorAll('#spacesToolbar button')].filter(b => b.title === 'Kingfisher Talk').length);"
        )
        == 1
    )
    assert OPTIONS not in "".join(tb.tabs())
    assert tb.toolbar_shown(APP) is False  # the tab that Thunderbird opened again
    tb.open_space()
    assert tb.wait(APP, "return w.document.body.dataset.state === 'connected';")
    other = {h: n for h, n in contacted_hosts(tb.m).items() if h != SERVER}
    assert other == {}, f"requests to other hosts: {other}"


def test_z_quitting_leaves_the_call(tb):
    start_call(tb)
    assert tb.wait(my_window(tb), "return w.nctalkCallState?.()?.joined;")
    assert in_call(tb) == {"me": 7}
    tb.restart()
    assert in_call(tb) == {}


def test_zz_an_update_installs_a_newer_version(tb):
    """updates.json on the fake server offers a copy of the installed build with a higher version."""
    shutil.rmtree(UPDATES, ignore_errors=True)
    os.makedirs(UPDATES)
    newer_xpi = os.path.join(UPDATES, "newer.xpi")
    with zipfile.ZipFile(os.path.join(PROFILE, "extensions", ADDON_ID + ".xpi")) as old:
        manifest = json.loads(old.read("manifest.json"))
        major, minor, patch = manifest["version"].split(".")
        manifest["version"] = newer = f"{major}.{minor}.{int(patch) + 1}"
        with zipfile.ZipFile(newer_xpi, "w", zipfile.ZIP_DEFLATED) as new:
            for info in old.infolist():
                new.writestr(info, json.dumps(manifest) if info.filename == "manifest.json" else old.read(info))
    with open(newer_xpi, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    link = f"{SERVER}/_test/updates/newer.xpi"
    update = {"version": newer, "update_link": link, "update_hash": f"sha256:{digest}"}
    with open(os.path.join(UPDATES, "updates.json"), "w") as f:
        json.dump({"addons": {ADDON_ID: {"updates": [update]}}}, f)
    r = tb.chrome(
        """
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const addon = await AddonManager.getAddonByID(args[0]);
const install = await new Promise(done => addon.findUpdates({
  onUpdateAvailable: (a, i) => done(i), onNoUpdateAvailable: () => done(null), onUpdateFinished: () => {},
}, AddonManager.UPDATE_WHEN_USER_REQUESTED));
await install?.install();
resolve({ found: install?.version, installed: (await AddonManager.getAddonByID(args[0])).version });
""",
        ADDON_ID,
    )
    assert r == {"found": newer, "installed": newer}
    assert poll(lambda: tb.badge() == expected_badge(tb), 20), (tb.badge(), expected_badge(tb))
