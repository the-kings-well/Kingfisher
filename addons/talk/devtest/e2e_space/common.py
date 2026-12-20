"""Helpers of the e2e tests of the Space version."""

ROOMS = "/ocs/v2.php/apps/spreed/api/v4/room"
MENTION = {"mention-user1": {"type": "user", "id": "me", "name": "Test User"}}


def expected_badge(tb):
    """The unread count from the room list of the fake server: one-to-one messages, and group rooms with a mention."""
    rooms = tb.session.server(ROOMS)["ocs"]["data"]
    n = sum(r["unreadMessages"] if r["type"] in (1, 5) else int(bool(r["unreadMention"])) for r in rooms)
    return str(n) if n else ""


def push(tb, token):
    """A message for "me" on the fake server, with its push: the add-on checks at once."""
    tb.session.server("/_test/push", {"token": token})
