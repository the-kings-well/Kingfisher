/*
 * The Talk page in the Kingfisher Space. It shows the state of the connection and the unread count, and opens the
 * settings. A notification click selects a chat (data-chat on the body).
 */
import { backgroundApp } from "./dom.mjs";

const STATE_TEXT = {
  offline: "Not connected.",
  connecting: "Connecting…",
  connected: "Connected.",
};

const { app, track } = await backgroundApp();
const { session } = app;
const $ = id => document.getElementById(id);

function show() {
  if (!session.configured) {
    $("state").textContent = "Set up your Nextcloud account to start.";
    $("settings").textContent = "Set up";
  } else {
    $("state").textContent =
      session.state === "error" ? session.error?.message || "Not connected." : STATE_TEXT[session.state];
    $("settings").textContent = "Settings";
  }
  document.body.dataset.state = session.state;
  const unread = session.unread;
  $("unread").textContent = unread ? `${unread} unread` : "";
}

function openChat(token) {
  if (token) {
    document.body.dataset.chat = token;
  }
}

$("settings").addEventListener("click", () => app.openOptions());
track(session.on("state", show));
track(session.on("rooms", show));
track(session.on("open-chat", () => openChat(app.takeWantedChat())));
track(app.settings.onChange(show));
openChat(app.takeWantedChat());
show();
document.body.dataset.ready = "1";
