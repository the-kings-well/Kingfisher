/*
 * The stickers from Google in the window: the StickerService of the core (core/talkStickers.mjs) with the chrome
 * platform. Off until the user enables them in the picker.
 */
import { StickerService, notoStickers } from "../core/talkStickers.mjs";
import { platform } from "./platformChrome.sys.mjs";

export { notoStickers };

const service = files => new StickerService({ prefs: platform.prefs, media: platform.media, files });

export function googleStickersOn() {
  return service(null).on;
}

export function setGoogleStickers(on) {
  service(null).on = on;
}

/** The URL of the animated sticker (media cache). Only after consent. */
export function notoStickerURL(cp) {
  return service(null).imageURL(cp);
}

/** A Noto sticker for the input card. files: the FileService of the account. */
export function prepareNotoSticker(files, sticker) {
  return service(files).prepare(sticker);
}
