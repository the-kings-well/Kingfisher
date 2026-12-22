/*
 * The Talk page in the Kingfisher Space: the conversation list with the chat card, the open conversation with the
 * call bar and the participants pane, the empty screen with the Kingfisher when no conversation is open, your status in the toolbar,
 * and the "New conversation" dialog (app/join.mjs). Escape closes the conversation. A notification click opens its
 * conversation (data-chat on the body: the open conversation).
 */
import { CallBar } from "./callBar.mjs";
import { ChatCard } from "./chatCard.mjs";
import { Composer } from "./composer.mjs";
import { ConversationView } from "./conversation.mjs";
import { backgroundApp } from "./dom.mjs";
import { JoinDialog } from "./join.mjs";
import { ConversationList } from "./list.mjs";
import { PageMenu } from "./menu.mjs";
import { ParticipantsPane } from "./pane.mjs";
import { setupRecent } from "./recent.mjs";
import { StatusButton } from "./status.mjs";

const LIST_MIN = 125;
const LIST_MAX_PART = 0.6; // of the page width

const { app, track } = await backgroundApp();
const { session } = app;
const $ = id => document.getElementById(id);
await setupRecent(browser.storage);

const menu = new PageMenu(browser.menus, app.menuIds, session.log, track);
const list = new ConversationList({
  el: $("list"),
  session,
  roomList: app.roomList,
  menu,
  onOpen: (key, click) => openChat(key, { focus: click }),
});
const composer = new Composer({
  root: $("composer"),
  els: {
    banner: $("replyBanner"),
    format: $("format"),
    input: $("input"),
    chips: $("chips"),
    formatButton: $("formatButton"),
    emojiButton: $("emojiButton"),
    gifButton: $("gifButton"),
    stickerButton: $("stickerButton"),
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
  show: conv => openChat(conv.key, { focus: true }),
  openLink: url => app.openLink(url),
});
await view.ready();
const pane = new ParticipantsPane({
  els: {
    pane: $("pane"),
    splitter: $("paneSplitter"),
    title: $("paneTitle"),
    meeting: $("meeting"),
    count: $("participantCount"),
    list: $("participants"),
  },
  session,
  roomList: app.roomList,
  menu,
  openLink: url => app.openLink(url),
  track,
});
const callBar = new CallBar({ el: $("callBar"), session, confirm, track });
new ChatCard({ list: $("list"), session });
new StatusButton({ button: $("status"), session, track });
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

let open = null; // the open conversation
let pending = null; // the conversation of a notification click that the list does not have yet

/**
 * Open a conversation (key: a room token, or "token/threadId" of a thread). focus: the input box gets the focus (a
 * click in the list).
 */
function openChat(key, { focus = false } = {}) {
  if (!key) {
    return false;
  }
  if (key === open?.key) {
    list.select(key);
    if (focus) {
      view.focusInput();
    }
    return true;
  }
  const conv = session.open(key);
  if (!conv) {
    return false;
  }
  if (open && open.token !== conv.token) {
    session.unwatch(open.key); // a thread and its room have one watch
  }
  open = conv;
  if (conv.threadId) {
    list.update(); // a new thread has its row at once
  }
  list.select(key);
  view.show(conv);
  pane.show(conv);
  callBar.show(conv);
  $("noConvScreen").hidden = true;
  $("chat").hidden = false;
  document.body.dataset.chat = key;
  if (focus) {
    view.focusInput();
  }
  return true;
}

function closeChat() {
  if (!open) {
    return;
  }
  session.unwatch(open.key);
  open = null;
  view.hide();
  pane.hide();
  callBar.show(null);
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
  if (open && !session.rooms.has(open.token)) {
    closeChat();
  }
  callBar.update();
  $("gifButton").hidden = $("stickerButton").hidden = !session.setting("gifsStickers");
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
track(session.on("calls", () => list.update()));
track(session.on("open-chat", () => wantChat(app.takeWantedChat())));
track(session.on("emoji", () => view.refresh()));
track(session.on("forget", () => composer.forget()));
track(app.settings.onChange(update));
window.addEventListener("pagehide", () => {
  if (open) {
    session.unwatch(open.key);
  }
  view.hide();
});
update();
wantChat(app.takeWantedChat());
document.body.dataset.ready = "1";
