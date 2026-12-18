/*
 * The next meeting of a room: a calendar event in your calendars whose location is the room link (…/call/{token}).
 * Methods of TalkAccount (talkAccount.sys.mjs), mixed in with Object.assign. The card in the participants pane is
 * talkUiMeeting.sys.mjs.
 *
 * Nextcloud DAV API (server apps/dav, Nextcloud 30 and later), the same request as Talk's web page:
 * - GET events/upcoming?location=…   {events: [{uri, recurrenceId, calendarUri, start, summary, location,
 *                                     calendarAppUrl}]}: at most 3 events, from 1 minute ago to 1 month ahead.
 *   An event that has started and has not ended is in the list. The list has no end times. The server finds the
 *   location as a part of the text, so the filter here keeps only the events of this room.
 * Summaries and locations are never logged.
 */
import { TOKEN_RE } from "./talkApi.sys.mjs";
import { stripBidi } from "./talkFormat.sys.mjs";

const UPCOMING = "/ocs/v2.php/apps/dav/api/v1/events/upcoming";
export const EVENTS_TTL = 5 * 60 * 1000; // ms between two requests for the same room

/** The event of a room in the server's answer, or null. server: the account's server, for the calendar link. */
export function nextEvent(events, token, server) {
  if (!Array.isArray(events) || !TOKEN_RE.test(String(token))) {
    return null;
  }
  const own = new RegExp(`/call/${token}(?![A-Za-z0-9])`);
  let origin = "";
  try {
    origin = new URL(server).origin;
  } catch (e) {
    // no calendar link
  }
  const list = events
    .filter(e => e && typeof e.location === "string" && own.test(e.location) && Number.isFinite(Number(e.start)))
    .map(e => ({
      start: Number(e.start),
      summary: stripBidi(e.summary).trim(), // no direction overrides, as in names
      link: calendarLink(e.calendarAppUrl, origin),
    }))
    .sort((a, b) => a.start - b.start);
  return list[0] || null;
}

/** The link to the event in Nextcloud Calendar: only https on your own server, else "". */
function calendarLink(url, origin) {
  if (typeof url !== "string" || !origin) {
    return "";
  }
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.origin === origin && !u.username && !u.password ? u.href : "";
  } catch (e) {
    return "";
  }
}

export const EventMethods = {
  /** The cached next event of a room: {start, summary, link}, null (none), or undefined (not loaded yet). */
  _cachedEvent(token) {
    return this._events?.get(token)?.event;
  },

  /**
   * Load the next event of a room, at most once in EVENTS_TTL. onChange(): called when the answer is there.
   * A server without the endpoint, or that refuses it, gets no more requests.
   */
  _refreshEvent(token, onChange) {
    if (this._eventsUnsupported || !this._api || this._stopped || !this.connected || !TOKEN_RE.test(String(token))) {
      return;
    }
    this._events ||= new Map();
    const known = this._events.get(token);
    if (known?.busy || (known && Date.now() - known.at < EVENTS_TTL)) {
      return;
    }
    const entry = { at: Date.now(), busy: true, event: known?.event };
    this._events.set(token, entry);
    this._api
      .ocs("GET", UPCOMING, { query: { location: `/call/${token}` }, signal: this._abort?.signal, background: true })
      .then(res => {
        entry.event = nextEvent(res.data?.events, token, this._server);
        onChange?.();
      })
      .catch(e => {
        if (e?.name === "AbortError") {
          return;
        }
        // No endpoint (Nextcloud before 30, no calendar), or the app password may not read calendars.
        if ([401, 403, 404, 501].includes(e?.status)) {
          this._eventsUnsupported = true;
        }
        this.WARN(`upcoming events ${token}: HTTP ${e?.status || e?.message}`);
      })
      .finally(() => {
        entry.busy = false;
      });
  },
};
