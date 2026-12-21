/*
 * Stickers from Google: the Noto animated emoji (CC BY 4.0). Off until the user enables them in the picker, because
 * Google then sees the user's IP address. The list of stickers is inside the add-on (data/noto-stickers.json), so
 * Google gets only the requests for the animations that the user looks at or sends.
 * A sent sticker is uploaded to the user's private attachment folder and shared from there: the receivers never
 * contact Google.
 * StickerService: one for each connection of an account.
 */
const LIST_URL = new URL("../data/noto-stickers.json", import.meta.url);
/** The user accepted that Google sees the IP address. */
export const GOOGLE_STICKERS_PREF = "extensions.nctalk.stickers.google";
// Test runs only (e2e profile): the fake server instead of Google.
const BASE_PREF = "extensions.nctalk.test.stickerBase";
const BASE = "https://fonts.gstatic.com/s/e/notoemoji/latest";
const CP_RE = /^[0-9a-f]{4,6}(_[0-9a-f]{4,6})*$/;
const MAX_BYTES = 2 * 1024 * 1024;

let listPromise = null;

/** [{cp, emoji, tags}] in order of popularity. From inside the add-on: no network. */
export function notoStickers() {
  listPromise ||= fetch(LIST_URL)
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

export class StickerService {
  #prefs;
  #media;
  #files;

  /** prefs and media: of the platform. files: the FileService (the upload of a sent sticker). */
  constructor({ prefs, media, files }) {
    this.#prefs = prefs;
    this.#media = media;
    this.#files = files;
  }

  /** The user enabled the stickers from Google. */
  get on() {
    return this.#prefs.bool(GOOGLE_STICKERS_PREF, false);
  }

  set on(value) {
    this.#prefs.setBool(GOOGLE_STICKERS_PREF, value);
  }

  #base() {
    return this.#prefs.string(BASE_PREF, "") || BASE;
  }

  /** The host pattern of the stickers, for the permission of the add-on (a match pattern has no port). */
  get origin() {
    const url = new URL(this.#base());
    return `${url.protocol}//${url.hostname}/*`;
  }

  #load(cp) {
    if (!CP_RE.test(cp)) {
      return Promise.reject(new Error("invalid sticker"));
    }
    if (!this.on) {
      return Promise.reject(new Error("stickers from Google are off"));
    }
    return this.#media.fetchPublic(`${this.#base()}/${cp}/512.webp`, MAX_BYTES);
  }

  /** The URL of the animated sticker (image cache). Only after consent. */
  imageURL(cp) {
    return this.#media.url(`noto:${cp}`, () => this.#load(cp));
  }

  /** A sticker for the input card: upload to <attachment folder>/Stickers (the picker's copy when it has one). */
  prepare(sticker) {
    return this.#files.prepareOwnImage({
      sub: "Stickers",
      name: `noto-${sticker.cp}.webp`,
      load: () => this.#media.bytes(`noto:${sticker.cp}`, () => this.#load(sticker.cp)),
    });
  }
}
