/*
 * Your Nextcloud user status: read it, change it, and the heartbeat (online / away) that tells Nextcloud you are
 * active, as the Nextcloud web page and the Talk apps do. StatusService: one for each connection of an account
 * (TalkSession.userStatus). Also the texts of the status button and the status menu of the Talk page (app/status.mjs).
 *
 * Nextcloud user_status API (server apps/user_status):
 * - GET  user_status                 your status {status, statusIsUserDefined, message, messageId, icon, clearAt}
 * - PUT  user_status/status          {statusType}: online | away | busy | dnd | invisible
 * - PUT  user_status/message/predefined {messageId, clearAt}
 * - PUT  user_status/message/custom  {statusIcon (one emoji), message (at most 80 characters), clearAt}
 * - DELETE user_status/message
 * - DELETE user_status/revert/{messageId}  back to the status from before a call, meeting or out-of-office
 * - GET  statuses/_{userId}          that saved status (404 if there is none)
 * - GET  predefined_statuses         [{id, icon, message, clearAt: {type: period | end-of, time}}]
 * - PUT  heartbeat                   {status: online | away}. Never changes a status that you set.
 */
import { TalkError } from "./talkApi.mjs";

export const OWN_STATUS_TOPIC = "nctalk-own-status"; // subject: null, data: the imAccount id

/** The statuses that you can choose, in Nextcloud's order. Busy needs the capability supports_busy. */
export const STATUS_TYPES = ["online", "away", "busy", "dnd", "invisible"];

export const STATUS_LABELS = {
  online: "Online",
  away: "Away",
  busy: "Busy",
  dnd: "Do not disturb",
  invisible: "Invisible",
  offline: "Offline",
};

/** The statuses in the status menu, with a coloured symbol (Nextcloud's colours). */
export const STATUS_MENU = {
  online: ["🟢", "Online"],
  away: ["🟡", "Away"],
  busy: ["🔴", "Busy"],
  dnd: ["⛔", "Do not disturb (mute notifications)"],
  invisible: ["⚪", "Invisible (appear offline)"],
};

/** Emoji for a custom message, for a quick choice. Any other emoji can be typed into the field. */
export const QUICK_EMOJI = ["📅", "🚌", "⏳", "🏡", "🤒", "🌴", "🍽️", "☕", "🎧", "✈️", "🤝", "💬"];

export const MESSAGE_MAX = 80; // Nextcloud's limit for a custom message

/** "Clear after" choices of a custom message, as Nextcloud's clearAt specification. */
export const CLEAR_AFTER = [
  ["none", "Don't clear", null],
  ["30m", "30 minutes", { type: "period", time: 1800 }],
  ["1h", "1 hour", { type: "period", time: 3600 }],
  ["4h", "4 hours", { type: "period", time: 14400 }],
  ["day", "Today", { type: "end-of", time: "day" }],
  ["week", "This week", { type: "end-of", time: "week" }],
];

/** Message ids that Nextcloud sets by itself (Talk call, calendar, out of office): a saved status can exist. */
const AUTOMATIC = new Set(["call", "meeting", "busy-tentative", "availability", "out-of-office"]);

const STATUS_POLL_MS = 60 * 1000; // your status, changed on another device or by the calendar
const HEARTBEAT_MS = 5 * 60 * 1000; // the server drops an automatic status after 15 minutes without one

/**
 * The Unix time (s) for Nextcloud's {type, time}, or null (never). "end-of" uses local time: the end of today, or
 * of this week (Monday to Sunday), as the Nextcloud web page does.
 */
export function clearAtFor(spec, now = new Date()) {
  if (!spec) {
    return null;
  }
  if (spec.type === "period") {
    const s = Number(spec.time);
    return s > 0 ? Math.floor(now.getTime() / 1000) + s : null;
  }
  if (spec.type === "end-of") {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1); // the next midnight
    if (spec.time === "week") {
      const monday0 = (now.getDay() + 6) % 7; // Monday 0 … Sunday 6
      next.setDate(next.getDate() + (6 - monday0));
    }
    return Math.floor(next.getTime() / 1000) - 1;
  }
  return null;
}

/** "1 hour", "Today": when a predefined message clears, for the menu. */
export function clearAtLabel(spec) {
  if (!spec) {
    return "";
  }
  if (spec.type === "end-of") {
    return spec.time === "week" ? "This week" : "Today";
  }
  const s = Number(spec.time) || 0;
  if (s >= 3600 && s % 3600 === 0) {
    return s === 3600 ? "1 hour" : `${s / 3600} hours`;
  }
  return `${Math.round(s / 60)} minutes`;
}

/** "Busy · 📅 In a meeting": the tooltip of a status dot. */
export function presenceTitle(presence, icon, message) {
  const msg = [icon, message].filter(Boolean).join(" ");
  return [STATUS_LABELS[presence] || presence, msg].filter(Boolean).join(" · ");
}

function untilText(clearAt) {
  if (!clearAt) {
    return "";
  }
  const d = new Date(clearAt * 1000);
  const today = new Date().toDateString() === d.toDateString();
  const fmt = new Intl.DateTimeFormat(
    undefined,
    today ? { timeStyle: "short" } : { weekday: "short", timeStyle: "short" },
  );
  return `until ${fmt.format(d)}`;
}

/** The text of the status button: the message (with its emoji), else the status name. st: StatusService.own. */
export function statusText(st) {
  if (!st) {
    return { label: "…", title: "" };
  }
  const name = STATUS_LABELS[st.status] || st.status;
  const msg = [st.icon, st.message].filter(Boolean).join(" ");
  const until = untilText(st.clearAt);
  return {
    label: msg ? `${msg}${until ? ` · ${until}` : ""}` : name,
    title: [name, msg, until].filter(Boolean).join(" · "),
  };
}

/** "Back to: 🏡 Working remotely": the status from before a call, meeting or out-of-office. */
export function backupText(backup) {
  return [backup.icon, backup.message].filter(Boolean).join(" ") || STATUS_LABELS[backup.status] || backup.status;
}

/** Exactly one emoji (Nextcloud refuses anything else), or "" for none. */
export function oneEmoji(s) {
  const t = String(s || "").trim();
  if (!t) {
    return "";
  }
  const seg = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(t)];
  return seg.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t) ? t : null;
}

export class StatusService {
  #client;
  #signal;
  #caps;
  #myId;
  #accountId;
  #platform;
  #presence;
  #log;
  #own = null;
  #predefined = null;
  #backupChecked = null;
  #statusAt = 0;
  #heartbeatTimer = null;
  #idleWatch = null;
  #idle = false;
  #stopped = false;

  /**
   * caps: the capability user_status (null: the app is off). accountId: the data of OWN_STATUS_TOPIC.
   * platform: {setTimeout, clearTimeout, notify, watchIdle}. presence(): the account option "report presence".
   * log: the Logger of the account (core/talkLog.mjs).
   */
  constructor({ client, signal, caps, myId, accountId, platform, presence, log }) {
    this.#client = client;
    this.#signal = signal;
    this.#caps = caps?.enabled ? caps : null;
    this.#myId = myId;
    this.#accountId = accountId;
    this.#platform = platform;
    this.#presence = presence;
    this.#log = log;
  }

  /** Nextcloud's user_status app is on (capability). Without it, nothing of the status is active. */
  get on() {
    return !!this.#caps;
  }

  get supportsBusy() {
    return !!this.#caps?.supports_busy;
  }

  /** Your status: {status, userDefined, icon, message, messageId, clearAt, backup}, or null (not loaded yet). */
  get own() {
    return this.#own;
  }

  /** The visible predefined messages of the server [{id, icon, message, clearAt}], or null (not loaded yet). */
  get predefined() {
    return this.#predefined;
  }

  /** Do not disturb in Nextcloud: Thunderbird shows no pop-up and plays no sound for this account. */
  get muted() {
    return this.#own?.status === "dnd";
  }

  /** At the start of the connection: the predefined messages, your status and the heartbeat. */
  start() {
    this.loadPredefined();
    this.refresh();
    this.#startPresence();
  }

  stop() {
    this.#stopped = true;
    this.#stopPresence();
  }

  /** From the tick: your status at most every minute (changes on other devices, calendar, calls). */
  tick() {
    if (this.on && Date.now() - this.#statusAt >= STATUS_POLL_MS) {
      this.refresh();
    }
  }

  get #opts() {
    return { signal: this.#signal };
  }

  #presenceOn() {
    return this.on && this.#presence() !== false;
  }

  /** A request error that must not stop the account: the status is extra, the chat goes on. */
  #warnOf(what, e) {
    if (e?.name === "AbortError" || this.#stopped) {
      return;
    }
    this.#log.warn(`user status (${what})`, e);
  }

  /** Keep the status from the server and tell the windows when it changed. */
  #apply(data) {
    const next = {
      status: data?.status || "offline",
      userDefined: !!data?.statusIsUserDefined,
      icon: data?.icon || "",
      message: data?.message || "",
      messageId: data?.messageId || "",
      clearAt: data?.clearAt || null,
      backup: this.#own?.messageId === (data?.messageId || "") ? this.#own?.backup || null : null,
    };
    const changed = JSON.stringify(next) !== JSON.stringify(this.#own);
    if (next.messageId !== (this.#own?.messageId || "")) {
      this.#backupChecked = null; // a new message: Nextcloud can have saved a status (the same id as one you chose)
    }
    this.#own = next;
    if (changed) {
      this.#changed();
    }
    return changed;
  }

  #changed() {
    this.#platform.notify(OWN_STATUS_TOPIC, this.#accountId);
  }

  /** Your status from the server. With a status that Nextcloud set by itself, also the saved one (Back to …). */
  async refresh() {
    if (!this.on || this.#stopped) {
      return;
    }
    this.#statusAt = Date.now();
    let data;
    try {
      data = await this.#client.ownStatus(this.#opts);
    } catch (e) {
      if (e instanceof TalkError && e.status === 404) {
        data = { status: "offline" }; // no status yet
      } else {
        this.#warnOf("get", e);
        return;
      }
    }
    this.#apply(data);
    const st = this.#own;
    if (this.#caps.restore && AUTOMATIC.has(st.messageId) && this.#backupChecked !== st.messageId && this.#myId) {
      this.#backupChecked = st.messageId; // once per automatic status, not every minute
      try {
        const b = await this.#client.savedStatus(this.#myId, this.#opts);
        st.backup = b ? { status: b.status || "online", icon: b.icon || "", message: b.message || "" } : null;
        this.#changed();
      } catch (e) {
        if (!(e instanceof TalkError && e.status === 404)) {
          this.#warnOf("backup", e);
        }
      }
    }
  }

  /** The predefined messages of the server (In a meeting, Commuting, …). Only the visible ones. */
  async loadPredefined() {
    if (!this.on || this.#stopped) {
      return;
    }
    try {
      const list = await this.#client.predefinedStatuses(this.#opts);
      this.#predefined = list
        .filter(p => p && typeof p.id === "string" && p.visible !== false)
        .map(p => ({ id: p.id, icon: p.icon || "", message: p.message || p.id, clearAt: p.clearAt || null }));
      this.#changed();
    } catch (e) {
      this.#warnOf("predefined", e);
    }
  }

  /** A status type: online, away, busy (if the server has it), dnd or invisible. */
  async setType(type) {
    if (!STATUS_TYPES.includes(type) || (type === "busy" && !this.supportsBusy)) {
      throw new TalkError("client", 0, "Refused: unknown status.");
    }
    await this.#client.setStatusType(type, this.#opts);
    await this.refresh();
  }

  async setPredefinedMessage(id) {
    const p = (this.#predefined || []).find(x => x.id === id);
    if (!p) {
      throw new TalkError("client", 0, "Refused: unknown status message.");
    }
    await this.#client.setPredefinedMessage(id, clearAtFor(p.clearAt), this.#opts);
    await this.refresh();
  }

  /** A message of your own: one emoji (or none), at most 80 characters, cleared after `clearAfter` (CLEAR_AFTER). */
  async setCustomMessage(icon, text, clearAfter = "none") {
    const message = String(text || "").trim();
    if ([...message].length > MESSAGE_MAX) {
      throw new TalkError("client", 0, `The message is too long (${MESSAGE_MAX} characters at most).`);
    }
    const emoji = oneEmoji(icon);
    if (emoji === null) {
      throw new TalkError("client", 0, "Use one emoji as the icon.");
    }
    if (!message && !emoji) {
      return this.clearMessage();
    }
    const spec = CLEAR_AFTER.find(([k]) => k === clearAfter)?.[2] || null;
    await this.#client.setCustomMessage({ statusIcon: emoji || null, message, clearAt: clearAtFor(spec) }, this.#opts);
    return this.refresh();
  }

  async clearMessage() {
    await this.#client.clearMessage(this.#opts);
    await this.refresh();
  }

  /** Back to the status from before the call, meeting or out-of-office (Nextcloud's saved status). */
  async revert() {
    const id = this.#own?.messageId;
    if (!id || !this.#own?.backup) {
      return;
    }
    await this.#client.revertStatus(id, this.#opts);
    this.#own.backup = null;
    await this.refresh();
  }

  // --- heartbeat: online while Thunderbird is open, away when the computer is idle ---

  /** The setting changed: start or stop the heartbeat. Without it, the server ends the automatic status. */
  presenceChanged() {
    if (!this.#stopped) {
      this.#startPresence();
    }
  }

  #startPresence() {
    this.#stopPresence();
    if (!this.#presenceOn()) {
      return;
    }
    this.#idleWatch = this.#platform.watchIdle(idle => {
      if (idle !== this.#idle) {
        this.#idle = idle;
        this.#heartbeat();
      }
    });
    this.#idle = !!this.#idleWatch?.idle;
    this.#heartbeat();
  }

  #stopPresence() {
    this.#platform.clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    this.#idleWatch?.stop();
    this.#idleWatch = null;
  }

  async #heartbeat() {
    this.#platform.clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
    if (this.#stopped || !this.#presenceOn()) {
      return;
    }
    this.#heartbeatTimer = this.#platform.setTimeout(() => this.#heartbeat(), HEARTBEAT_MS);
    try {
      const status = await this.#client.heartbeat(this.#idle ? "away" : "online", this.#opts);
      if (status) {
        this.#apply(status);
      }
    } catch (e) {
      this.#warnOf("heartbeat", e);
    }
  }
}
