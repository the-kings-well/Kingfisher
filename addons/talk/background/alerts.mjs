/*
 * The notifications of new messages for you (core/talkAlerts.mjs). As Thunderbird's chat notifications: none while the
 * main window of Thunderbird has the focus, none in "Do not disturb", and a click opens the chat. The sound: when
 * Thunderbird has no focus or the Talk page is not in front; none in "Do not disturb".
 */
import { alertContent } from "../core/talkAlerts.mjs";

const PREFIX = "chat-";
const PAGE = "/app/app.html";
const AVATAR_WAIT_MS = 300; // a picture that is not there by then: the Kingfisher
const ICON = "icons/kingfisher-96.png";

export class Alerts {
  #browser;
  #settings;
  #session;
  #openChat;
  #chime;
  #focused = false; // the main window has the focus
  #active = false; // a window of Thunderbird has the focus

  /** openChat(token): show the conversation in the Talk page. chime: background/sound.mjs. */
  constructor({ browser, settings, session, openChat, chime }) {
    this.#browser = browser;
    this.#settings = settings;
    this.#session = session;
    this.#openChat = openChat;
    this.#chime = chime;
  }

  async init() {
    const { windows, notifications } = this.#browser;
    const isMain = win => !!win?.focused && win.type === "normal";
    windows.onFocusChanged.addListener(async id => {
      this.#active = id !== windows.WINDOW_ID_NONE;
      this.#focused = this.#active && isMain(await windows.get(id).catch(() => null));
    });
    const last = await windows.getLastFocused().catch(() => null);
    this.#active = !!last?.focused;
    this.#focused = isMain(last);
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
    if (this.#session.userStatus?.muted) {
      return;
    }
    if (this.#settings.get("playSound") && !(this.#active && this.#pageInFront())) {
      try {
        this.#chime.play();
      } catch (e) {
        this.#session.log.warn("sound", e);
      }
    }
    if (!this.#settings.get("notifications") || this.#focused) {
      return;
    }
    const info = this.#settings.get("notificationInfo");
    const { title, message } = alertContent(alert, info);
    let iconUrl = ICON;
    if (info !== "none") {
      const avatar = this.#session.images?.roomAvatar(alert.token).catch(() => null);
      iconUrl = (await Promise.race([avatar, new Promise(r => setTimeout(r, AVATAR_WAIT_MS))])) || ICON;
    }
    await this.#browser.notifications.create(PREFIX + alert.token, { type: "basic", title, message, iconUrl });
  }

  /** The Talk page is the selected tab of its window. */
  #pageInFront() {
    return this.#browser.extension
      .getViews({ type: "tab" })
      .some(v => v.location.pathname === PAGE && v.document.visibilityState === "visible");
  }
}
