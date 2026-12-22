""" "Disconnect and delete data" in the settings: the last test, because the account is gone after it."""

import time

from space import APP, OPTIONS

LEFT = """
const { browser } = w;
const local = await browser.storage.local.get(null);
const db = await new Promise((resolve, reject) => {
  const r = w.indexedDB.open("avatars", 1);
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const count = await new Promise(resolve => {
  const r = db.transaction("avatars").objectStore("avatars").count();
  r.onsuccess = () => resolve(r.result);
});
db.close();
const { origins, permissions } = await browser.permissions.getAll();
const { user, password, giphyKey, pollSeconds } = local.settings || {};
return { login: [user, password, giphyKey], pollSeconds, keys: Object.keys(local), pictures: count, origins,
  sensitive: permissions.includes("sensitiveDataUpload"), order: local.list?.order, rooms: app.session.rooms.size };
"""


def test_disconnect_and_delete_data(tb):
    """Cancel deletes nothing. Delete removes the login, the state, the pictures and the permissions; the other
    settings stay, and no request goes out."""
    tb.open_space()
    tb.page(APP, "await app.settings.set({ pollSeconds: 7, giphyKey: 'key' });")
    if not tb.page(APP, "return app.session.connected;"):
        tb.page(APP, "app.session.connect();")
    assert tb.wait(APP, "return app.session.connected;")
    tb.page(APP, "app.openOptions();")
    assert tb.wait_page(OPTIONS)
    before = tb.page(OPTIONS, LEFT)
    assert before["login"][1:] == [before["login"][1], "key"] and before["login"][1] and before["pictures"], before
    tb.click(OPTIONS, "#delete-data")
    assert tb.wait(OPTIONS, "return $('#delete-dialog').open;")
    tb.click(OPTIONS, "#delete-dialog button[value='']")
    assert tb.wait(OPTIONS, "return !$('#delete-dialog').open;")
    assert tb.page(OPTIONS, LEFT) == before, "Cancel deletes nothing"
    tb.click(OPTIONS, "#delete-data")
    assert tb.wait(OPTIONS, "return $('#delete-dialog').open;")
    # The page loads again when everything is deleted.
    assert tb.wait_reload(OPTIONS, lambda: tb.click(OPTIONS, "#delete-ok"))
    assert tb.wait(OPTIONS, "return $('#delete-data')?.hidden && $('#state').dataset.state === 'offline';")
    left = tb.page(OPTIONS, LEFT)
    assert left["login"] == [None, None, None] and left["pollSeconds"] == 7, left
    assert "sync" not in left["keys"] and "prefs" not in left["keys"] and "recent" not in left["keys"], left
    assert left["pictures"] == 0 and left["origins"] == [] and not left["sensitive"] and left["rooms"] == 0, left
    assert tb.wait(APP, "return !$('#noConvScreen').hidden && !w.document.querySelector('#list .item');")
    # The log gets a long poll that the add-on stopped only when its time ends: "at" is the start of a request.
    deleted = time.time()
    new = tb.session.wait_request(lambda r: r["at"] > deleted and not r["p"].startswith("/_test/"), seconds=8)
    assert new is None
