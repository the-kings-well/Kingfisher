/*
 * Your Nextcloud user status: read it, change it, and the heartbeat (online / away) that tells Nextcloud you are
 * active, as the Nextcloud web page and the Talk apps do. Methods of TalkAccount (talkAccount.sys.mjs), mixed in
 * with Object.assign. The status bar at the top of the Chat tab is talkUiStatus.sys.mjs.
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
import { TalkError } from "./talkApi.sys.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const US = "/ocs/v2.php/apps/user_status/api/v1";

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

/** Exactly one emoji (Nextcloud refuses anything else), or "" for none. */
export function oneEmoji(s) {
  const t = String(s || "").trim();
  if (!t) {
    return "";
  }
  const seg = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(t)];
  return seg.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t) ? t : null;
}

export const StatusMethods = {
  /** Nextcloud's user_status app is on (capability). Without it, nothing of the status is active. */
  _statusOn() {
    return !!this._userStatusCaps?.enabled;
  },

  _presenceOn() {
    return this._statusOn() && this.getBool("reportPresence") !== false;
  },

  async _statusRequest(method, path, body) {
    const res = await this._api.ocs(method, US + path, { body, signal: this._abort?.signal });
    return res;
  },

  /** A request error that must not stop the account: the status is extra, the chat goes on. */
  _statusWarn(what, e) {
    if (e?.name === "AbortError" || this._stopped) {
      return;
    }
    this.WARN(`user status (${what}): ${e instanceof TalkError ? `${e.kind} ${e.status || ""}` : e?.message || e}`);
  },

  /** Keep the status from the server and tell the windows when it changed. */
  _applyOwnStatus(data) {
    const next = {
      status: data?.status || "offline",
      userDefined: !!data?.statusIsUserDefined,
      icon: data?.icon || "",
      message: data?.message || "",
      messageId: data?.messageId || "",
      clearAt: data?.clearAt || null,
      backup: this._ownStatus?.messageId === (data?.messageId || "") ? this._ownStatus?.backup || null : null,
    };
    const changed = JSON.stringify(next) !== JSON.stringify(this._ownStatus || null);
    if (next.messageId !== (this._ownStatus?.messageId || "")) {
      this._backupChecked = null; // a new message: Nextcloud can have saved a status (the same id as one you chose)
    }
    this._ownStatus = next;
    if (changed) {
      this._notifyOwnStatus();
    }
    return changed;
  },

  _notifyOwnStatus() {
    try {
      Services.obs.notifyObservers(null, OWN_STATUS_TOPIC, this.imAccount?.id || "");
    } catch (e) {
      console.error("nctalk: status notification", e);
    }
  },

  /** Your status from the server. With a status that Nextcloud set by itself, also the saved one (Back to …). */
  async _fetchOwnStatus() {
    if (!this._statusOn() || this._stopped || !this._api) {
      return;
    }
    this._statusAt = Date.now();
    let data;
    try {
      data = (await this._statusRequest("GET", "/user_status")).data;
    } catch (e) {
      if (e instanceof TalkError && e.status === 404) {
        data = { status: "offline" }; // no status yet
      } else {
        this._statusWarn("get", e);
        return;
      }
    }
    this._applyOwnStatus(data);
    const st = this._ownStatus;
    if (
      this._userStatusCaps?.restore &&
      AUTOMATIC.has(st.messageId) &&
      this._backupChecked !== st.messageId &&
      this._myId
    ) {
      this._backupChecked = st.messageId; // once per automatic status, not every minute
      try {
        const b = (await this._statusRequest("GET", `/statuses/_${encodeURIComponent(this._myId)}`)).data;
        st.backup = b ? { status: b.status || "online", icon: b.icon || "", message: b.message || "" } : null;
        this._notifyOwnStatus();
      } catch (e) {
        if (!(e instanceof TalkError && e.status === 404)) {
          this._statusWarn("backup", e);
        }
      }
    }
  },

  /** The predefined messages of the server (In a meeting, Commuting, …). Only the visible ones. */
  async _fetchPredefined() {
    if (!this._statusOn() || this._stopped || !this._api) {
      return;
    }
    try {
      const list = (await this._api.ocs("GET", US + "/predefined_statuses", { signal: this._abort?.signal })).data;
      this._predefined = (Array.isArray(list) ? list : [])
        .filter(p => p && typeof p.id === "string" && p.visible !== false)
        .map(p => ({ id: p.id, icon: p.icon || "", message: p.message || p.id, clearAt: p.clearAt || null }));
      this._notifyOwnStatus();
    } catch (e) {
      this._statusWarn("predefined", e);
    }
  },

  /** A status type: online, away, busy (if the server has it), dnd or invisible. */
  async _setStatusType(type) {
    if (!STATUS_TYPES.includes(type) || (type === "busy" && !this._userStatusCaps?.supports_busy)) {
      throw new TalkError("client", 0, "Refused: unknown status.");
    }
    await this._statusRequest("PUT", "/user_status/status", { statusType: type });
    await this._fetchOwnStatus();
  },

  async _setPredefinedMessage(id) {
    const p = (this._predefined || []).find(x => x.id === id);
    if (!p) {
      throw new TalkError("client", 0, "Refused: unknown status message.");
    }
    await this._statusRequest("PUT", "/user_status/message/predefined", {
      messageId: id,
      clearAt: clearAtFor(p.clearAt),
    });
    await this._fetchOwnStatus();
  },

  /** A message of your own: one emoji (or none), at most 80 characters, cleared after `clearAfter` (CLEAR_AFTER). */
  async _setCustomMessage(icon, text, clearAfter = "none") {
    const message = String(text || "").trim();
    if ([...message].length > MESSAGE_MAX) {
      throw new TalkError("client", 0, `The message is too long (${MESSAGE_MAX} characters at most).`);
    }
    const emoji = oneEmoji(icon);
    if (emoji === null) {
      throw new TalkError("client", 0, "Use one emoji as the icon.");
    }
    if (!message && !emoji) {
      return this._clearMessage();
    }
    const spec = CLEAR_AFTER.find(([k]) => k === clearAfter)?.[2] || null;
    await this._statusRequest("PUT", "/user_status/message/custom", {
      statusIcon: emoji || null,
      message,
      clearAt: clearAtFor(spec),
    });
    return this._fetchOwnStatus();
  },

  async _clearMessage() {
    await this._statusRequest("DELETE", "/user_status/message");
    await this._fetchOwnStatus();
  },

  /** Back to the status from before the call, meeting or out-of-office (Nextcloud's saved status). */
  async _revertStatus() {
    const id = this._ownStatus?.messageId;
    if (!id || !this._ownStatus?.backup) {
      return;
    }
    await this._statusRequest("DELETE", `/user_status/revert/${encodeURIComponent(id)}`);
    this._ownStatus.backup = null;
    await this._fetchOwnStatus();
  },

  // --- heartbeat: online while Thunderbird is open, away when the computer is idle ---

  _startPresence(idleService = null) {
    this._stopPresence();
    if (!this._presenceOn()) {
      return;
    }
    try {
      const idle = idleService || Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService);
      // Thunderbird's own "idle" time (Settings > Chat), in seconds.
      let secs = 300;
      try {
        secs = Math.max(60, Number(Services.prefs.getIntPref("messenger.status.timeBeforeIdle", 300)) || 300);
      } catch (e) {
        // default
      }
      this._idleObserver = {
        observe: (subject, topic) => {
          const idleNow = topic === "idle";
          if (idleNow !== this._idle) {
            this._idle = idleNow;
            this._heartbeat();
          }
        },
      };
      idle.addIdleObserver(this._idleObserver, secs);
      this._idleService = idle;
      this._idleSecs = secs;
      this._idle = Number(idle.idleTime) >= secs * 1000;
    } catch (e) {
      console.error("nctalk: idle service", e);
      this._idle = false;
    }
    this._heartbeat();
  },

  _stopPresence() {
    clearTimeout(this._hbTimer);
    this._hbTimer = null;
    if (this._idleObserver && this._idleService) {
      try {
        this._idleService.removeIdleObserver(this._idleObserver, this._idleSecs);
      } catch (e) {
        // already removed
      }
    }
    this._idleObserver = null;
    this._idleService = null;
  },

  async _heartbeat() {
    clearTimeout(this._hbTimer);
    this._hbTimer = null;
    if (this._stopped || !this._api || !this._presenceOn()) {
      return;
    }
    this._hbTimer = setTimeout(() => this._heartbeat(), HEARTBEAT_MS);
    try {
      const res = await this._statusRequest("PUT", "/heartbeat", { status: this._idle ? "away" : "online" });
      if (res.status === 200 && res.data) {
        this._applyOwnStatus(res.data);
      }
    } catch (e) {
      this._statusWarn("heartbeat", e);
    }
  },

  /** From the tick: your status at most every minute (changes on other devices, calendar, calls). */
  _maybeFetchOwnStatus() {
    if (this._statusOn() && Date.now() - (this._statusAt || 0) >= STATUS_POLL_MS) {
      this._fetchOwnStatus();
    }
  },

  /** Do not disturb in Nextcloud: Thunderbird shows no pop-up and plays no sound for this account. */
  _muted() {
    return this._ownStatus?.status === "dnd";
  },
};
