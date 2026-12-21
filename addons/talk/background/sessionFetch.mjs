/*
 * The requests of a call. Talk keeps a call in a Nextcloud session, so they need its cookies. fetch() can neither send
 * a Cookie header nor read Set-Cookie. With credentials "include", the cookies of the call would go into Thunderbird's
 * cookie store, which other parts of Thunderbird use.
 *
 * So the cookies stay in the CookieJar of the call (core/talkApi.mjs): fetch() runs without credentials and with the
 * header MARKER (a number). webRequest puts the cookies of this request in place of the marker, and takes the
 * Set-Cookie headers out of the answer. It changes only requests of this add-on that have a known marker.
 */
const MARKER = "x-kingfisher-session";
const FILTER = { urls: ["https://*/*"], types: ["xmlhttprequest"] };

/** browser: the WebExtension API. @returns sessionFetch(url, init), see TalkApi */
export function sessionTransport(browser) {
  const own = browser.runtime.getURL("");
  const waiting = new Map(); // marker -> {cookie, setCookies, sent}
  const running = new Map(); // request id -> the same record
  let next = 1;

  browser.webRequest.onBeforeSendHeaders.addListener(
    ({ requestId, originUrl, requestHeaders }) => {
      const marker = requestHeaders.find(h => h.name.toLowerCase() === MARKER)?.value;
      const record = marker && String(originUrl).startsWith(own) ? waiting.get(marker) : null;
      if (!record) {
        return {};
      }
      record.sent = true;
      running.set(requestId, record);
      const headers = requestHeaders.filter(h => ![MARKER, "cookie"].includes(h.name.toLowerCase()));
      if (record.cookie) {
        headers.push({ name: "Cookie", value: record.cookie });
      }
      return { requestHeaders: headers };
    },
    FILTER,
    ["blocking", "requestHeaders"],
  );
  browser.webRequest.onHeadersReceived.addListener(
    ({ requestId, responseHeaders }) => {
      const record = running.get(requestId);
      if (!record) {
        return {};
      }
      running.delete(requestId);
      const isCookie = h => h.name.toLowerCase() === "set-cookie";
      record.setCookies = responseHeaders.filter(isCookie).flatMap(h => String(h.value).split("\n"));
      return { responseHeaders: responseHeaders.filter(h => !isCookie(h)) };
    },
    FILTER,
    ["blocking", "responseHeaders"],
  );
  browser.webRequest.onErrorOccurred.addListener(({ requestId }) => void running.delete(requestId), FILTER);

  return async (url, { headers: { Cookie: cookie = "", ...headers }, ...init }) => {
    const marker = String(next++);
    const record = { cookie, setCookies: [], sent: false };
    waiting.set(marker, record);
    try {
      const res = await fetch(url, {
        ...init,
        headers: { ...headers, [MARKER]: marker },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      if (!record.sent) {
        throw new TypeError("the request had no session");
      }
      return {
        status: res.status,
        ok: res.ok,
        statusText: res.statusText,
        headers: res.headers,
        setCookies: record.setCookies,
        json: () => res.json(),
        text: () => res.text(),
      };
    } finally {
      waiting.delete(marker);
    }
  };
}
