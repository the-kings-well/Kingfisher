/*
 * The notifications of new messages for you (core/talkAlerts.mjs). As Thunderbird's chat notifications: none while the
 * main window of Thunderbird has the focus, none in "Do not disturb", and a click opens the chat.
 */
import { alertContent } from "../core/talkAlerts.mjs";

const PREFIX = "chat-";
const ICON = "icons/kingfisher-96.png";

export class Alerts {
  #browser;
  #settings;
  #session;
  #openChat;
  #focused = false;

  /** openChat(token): show the conversation in the Talk page. */
  constructor({ browser, settings, session, openChat }) {
    this.#browser = browser;
    this.#settings = settings;
    this.#session = session;
    this.#openChat = openChat;
  }

  async init() {
    const { windows, notifications } = this.#browser;
    const isMain = win => !!win?.focused && win.type === "normal";
    windows.onFocusChanged.addListener(async id => {
      this.#focused = id !== windows.WINDOW_ID_NONE && isMain(await windows.get(id).catch(() => null));
    });
    this.#focused = isMain(await windows.getLastFocused().catch(() => null));
    notifications.onClicked.addListener(id => {
      if (id.startsWith(PREFIX)) {
        notifications.clear(id);
        this.#openChat(id.slice(PREFIX.length));
      }
    });
    this.#session.on("alert", alert => this.show(alert));
  }

  /** One notification for each room: a new one replaces the one before. */
  async show(alert) {
    if (!this.#settings.get("notifications") || this.#session.userStatus?.muted || this.#focused) {
      return;
    }
    const info = this.#settings.get("notificationInfo");
    const { title, message } = alertContent(alert, info);
    let iconUrl = ICON;
    if (info !== "none") {
      iconUrl = (await this.#session.images?.roomAvatar(alert.token).catch(() => null)) || ICON;
    }
    await this.#browser.notifications.create(PREFIX + alert.token, { type: "basic", title, message, iconUrl });
  }
}
