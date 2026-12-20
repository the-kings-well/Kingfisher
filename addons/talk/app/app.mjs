/*
 * The Talk page in the Kingfisher Space: the conversation list, the open conversation, the empty screen with the
 * Kingfisher when no conversation is open, and the "New conversation" dialog (app/join.mjs). Escape closes the
 * conversation. A notification click opens its conversation (data-chat on the body: the open conversation).
 */
import { Composer } from "./composer.mjs";
import { ConversationView } from "./conversation.mjs";
import { backgroundApp } from "./dom.mjs";
import { JoinDialog } from "./join.mjs";
import { ConversationList } from "./list.mjs";
import { PageMenu } from "./menu.mjs";

const LIST_MIN = 125;
const LIST_MAX_PART = 0.6; // of the page width

const { app, track } = await backgroundApp();
const { session } = app;
const $ = id => document.getElementById(id);

const menu = new PageMenu(browser.menus, app.menuIds, session.log, track);
const list = new ConversationList({
  el: $("list"),
  session,
  roomList: app.roomList,
  menu,
  onOpen: (token, click) => openChat(token, { focus: click }),
});
const composer = new Composer({
  root: $("composer"),
  els: {
    banner: $("replyBanner"),
    format: $("format"),
    input: $("input"),
    chips: $("chips"),
    formatButton: $("formatButton"),
    attachButton: $("attach"),
    sendButton: $("send"),
    picker: $("filePicker"),
    mentionList: $("mentionList"),
  },
  session,
  confirm,
  askLink,
  menu,
  onScrollKey: key => view.scrollKey(key),
});
const view = new ConversationView({
  frame: $("view"),
  session,
  menu,
  confirm,
  composer,
  onEscape: () => closeChat(),
});
await view.ready();
const join = new JoinDialog({
  dialog: $("join"),
  input: $("joinInput"),
  list: $("joinList"),
  note: $("joinNote"),
  session,
  onOpen: token => {
    list.update(); // a new one-to-one room is in the list before the next room list
    openChat(token, { focus: true });
  },
});

/** The question before a send, an edit or a delete: true for the button with the first word of the title. */
function confirm(title, body) {
  const dialog = $("confirm");
  $("confirmTitle").textContent = title;
  $("confirmBody").textContent = body;
  $("confirmOk").textContent = title.split(" ")[0];
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise(resolve =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }),
  );
}

/** The address of a link of the format row: the text of the field after OK, else "". */
function askLink(value) {
  const dialog = $("link");
  const input = $("linkInput");
  input.value = value;
  dialog.returnValue = "";
  dialog.showModal();
  input.select();
  return new Promise(resolve =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok" ? input.value : ""), { once: true }),
  );
}

// Enter in the address field: OK (the first button of the form is Cancel).
$("linkInput").addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    $("link").close("ok");
  }
});

// --- the empty screen ---

function showEmpty() {
  const button = $("noConvButton");
  let title = "Conversations will be displayed here.";
  let desc = "Use the contact list in the left panel to start a conversation.";
  button.hidden = true;
  if (!session.configured) {
    title = "You haven't set up your Nextcloud account yet.";
    desc = "Enter your Nextcloud server, your login name and an app password in the settings.";
    button.textContent = "Set up";
    button.hidden = false;
  } else if (session.state === "offline" || session.state === "error") {
    title = "Kingfisher Talk is not connected.";
    desc = session.state === "error" ? session.error?.message || "Not connected." : "You can connect in the settings.";
    button.textContent = "Settings";
    button.hidden = false;
  }
  if ($("noConvTitle").textContent !== title) {
    $("noConvTitle").textContent = title;
  }
  if ($("noConvDesc").textContent !== desc) {
    $("noConvDesc").textContent = desc;
  }
}

// --- the open conversation ---

let open = null; // the token of the open conversation
let pending = null; // the conversation of a notification click that the list does not have yet

/** Open a conversation. focus: the input box gets the focus (a click in the list, as in the Chat tab). */
function openChat(token, { focus = false } = {}) {
  if (!token) {
    return false;
  }
  if (token === open) {
    list.select(token);
    if (focus) {
      view.focusInput();
    }
    return true;
  }
  const conv = session.open(token);
  if (!conv) {
    return false;
  }
  if (open) {
    session.unwatch(open);
  }
  open = token;
  list.select(token);
  view.show(conv);
  $("noConvScreen").hidden = true;
  $("chat").hidden = false;
  document.body.dataset.chat = token;
  if (focus) {
    view.focusInput();
  }
  return true;
}

function closeChat() {
  if (!open) {
    return;
  }
  session.unwatch(open);
  open = null;
  view.hide();
  list.select(null);
  $("chat").hidden = true;
  $("noConvScreen").hidden = false;
  delete document.body.dataset.chat;
  list.focus();
}

/** A notification click: the list may not have the room yet (the page just opened). */
function wantChat(token) {
  if (token && !openChat(token)) {
    pending = token;
  }
}

function update() {
  list.update();
  if (pending && openChat(pending)) {
    pending = null;
  }
  if (open && !session.rooms.has(open)) {
    closeChat();
  }
  showEmpty();
  document.body.dataset.state = session.state;
}

// --- the splitter between the list and the conversation ---

function setListWidth(px) {
  const max = Math.max(LIST_MIN, window.innerWidth * LIST_MAX_PART);
  const width = Math.round(Math.min(Math.max(px, LIST_MIN), max));
  document.body.style.setProperty("--list-width", `${width}px`);
  return width;
}

function setupSplitter() {
  const splitter = $("listSplitter");
  if (app.roomList.width) {
    setListWidth(app.roomList.width);
  }
  splitter.addEventListener("pointerdown", e => {
    if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("dragging");
    const start = e.clientX;
    const from = $("listPane").getBoundingClientRect().width;
    let width = from;
    const move = ev => (width = setListWidth(from + ev.clientX - start));
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.classList.remove("dragging");
      if (width !== from) {
        app.roomList.width = width;
      }
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up, { once: true });
  });
}

// Escape that nothing else used closes the conversation; the focus goes to the list.
document.addEventListener("keydown", e => {
  const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
  const dialog = document.querySelector("dialog[open]");
  if (e.key === "Escape" && plain && !e.defaultPrevented && !dialog && e.target.closest?.("#panel")) {
    closeChat();
  }
});

$("newConv").addEventListener("click", () => join.open());
$("settings").addEventListener("click", () => app.openOptions());
$("noConvButton").addEventListener("click", () => app.openOptions());
$("listPane").addEventListener("contextmenu", e => {
  if (!e.target.closest("#list")) {
    menu.open(e, []);
  }
});
setupSplitter();
track(session.on("state", update));
track(session.on("rooms", update));
track(session.on("open-chat", () => wantChat(app.takeWantedChat())));
track(app.settings.onChange(update));
window.addEventListener("pagehide", () => {
  if (open) {
    session.unwatch(open);
  }
  view.hide();
});
update();
wantChat(app.takeWantedChat());
document.body.dataset.ready = "1";
