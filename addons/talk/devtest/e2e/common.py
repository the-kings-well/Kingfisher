"""Helpers of the e2e tests."""

from space import APP

# WebDriver key values.
ENTER, ESCAPE, TAB, BACKSPACE = "\ue007", "\ue00c", "\ue004", "\ue003"
SHIFT, CTRL = "\ue008", "\ue009"
PAGE_UP, END, HOME = "\ue00e", "\ue010", "\ue011"
LEFT, UP, RIGHT, DOWN = "\ue012", "\ue013", "\ue014", "\ue015"
# Page script part: the document of the messages.
VIEW = "const d = $('#view').contentDocument;\n"
# After VIEW: wait until the messages do not scroll any more (new messages and the keys scroll them smoothly).
STILL = """
{
  const s = d.scrollingElement;
  let last = "";
  let same = 0;
  const still = await poll(() => {
    const now = `${s.scrollTop} ${s.scrollHeight}`;
    same = now === last ? same + 1 : 0;
    last = now;
    return same >= 6;
  }, 10000);
  if (!still) throw new Error("the messages still scroll");
}
"""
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


def open_chat(tb, token):
    """A click on the row of the conversation. Waits for its messages."""
    tb.click(APP, f'#list .item[data-token="{token}"]')
    shown = "return w.document.body.dataset.chat === args[0] && !!d.querySelector('#Chat .msg, #Chat .status');"
    assert tb.wait(APP, VIEW + shown, token), token
