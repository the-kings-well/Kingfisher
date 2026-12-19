/*
 * Stickers from Google: the Noto animated emoji (CC BY 4.0). Off until the user enables them in the picker, because
 * Google then sees the user's IP address. The list of stickers is inside the add-on (data/noto-stickers.json),
 * so Google gets only the requests for the animations that the user looks at or sends.
 * A sent sticker is uploaded to the user's private attachment folder and shared from there: the receivers never
 * contact Google.
 */
import { fetchPublicImage, mediaBytes, mediaURL } from "./talkMedia.sys.mjs";

const CONSENT_PREF = "extensions.nctalk.stickers.google";
// Test runs only (e2e profile): the fake server instead of Google.
const BASE_PREF = "extensions.nctalk.test.stickerBase";
const BASE = "https://fonts.gstatic.com/s/e/notoemoji/latest";
const CP_RE = /^[0-9a-f]{4,6}(_[0-9a-f]{4,6})*$/;
const MAX_BYTES = 2 * 1024 * 1024;

export function googleStickersOn() {
  return Services.prefs.getBoolPref(CONSENT_PREF, false);
}

export function setGoogleStickers(on) {
  Services.prefs.setBoolPref(CONSENT_PREF, Boolean(on));
}

let listPromise = null;

/** [{cp, emoji, tags}] in order of popularity. From inside the add-on: no network. */
export function notoStickers() {
  listPromise ||= fetch("resource://nctalk/data/noto-stickers.json")
    .then(r => r.json())
    .then(d =>
      d.items
        .filter(([cp]) => CP_RE.test(cp))
        .map(([cp, tags]) => ({
          cp,
          emoji: String.fromCodePoint(...cp.split("_").map(x => parseInt(x, 16))),
          tags,
        })),
    )
    .catch(e => {
      listPromise = null;
      throw e;
    });
  return listPromise;
}

function stickerSource(cp) {
  if (!CP_RE.test(cp)) {
    throw new Error("invalid sticker");
  }
  const base = Services.prefs.getStringPref(BASE_PREF, "") || BASE;
  return `${base}/${cp}/512.webp`;
}

function loadSticker(cp) {
  if (!googleStickersOn()) {
    return Promise.reject(new Error("stickers from Google are off"));
  }
  return fetchPublicImage(stickerSource(cp), MAX_BYTES);
}

/** chrome:// URL of the animated sticker (media cache). Only after consent. */
export function notoStickerURL(cp) {
  return mediaURL(`noto:${cp}`, () => loadSticker(cp));
}

/**
 * A Noto sticker for the input card: upload to <attachment folder>/Stickers (the picker's copy when it has one).
 * files: the FileService of the account.
 */
export function prepareNotoSticker(files, sticker) {
  return files.prepareOwnImage({
    sub: "Stickers",
    name: `noto-${sticker.cp}.webp`,
    load: () => mediaBytes(`noto:${sticker.cp}`, () => loadSticker(sticker.cp)),
  });
}
