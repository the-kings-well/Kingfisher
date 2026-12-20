"""The end of the Space session: only the server was contacted, and a restart."""

from common import expected_badge
from conftest import SERVER
from lab import contacted_hosts, poll
from space import APP, OPTIONS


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
