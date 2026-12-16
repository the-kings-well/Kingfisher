/*
 * Build settings. build.py writes the values of the build configuration (config.mk) into this file in the XPI.
 * In the source the values are empty. An empty value is a normal account setting that each user can set.
 * A value is an organisation setting: the account always uses it, and the settings show it greyed out.
 *   DEFAULT_SERVER  the Nextcloud server
 *   LIBRARY_FOLDER  the sticker and GIF library, a folder in each user's Nextcloud files
 *   EMOJI_FOLDER    the custom emoji, a folder in each user's Nextcloud files (for example a Team folder)
 */
export const DEFAULT_SERVER = "";
export const LIBRARY_FOLDER = "";
export const EMOJI_FOLDER = "";

/** Account option name -> build value. */
export const ORG_SETTINGS = Object.freeze({
  server: DEFAULT_SERVER,
  gifFolder: LIBRARY_FOLDER,
  emojiFolder: EMOJI_FOLDER,
});

/** The value an account uses: the organisation value when the build has one, else the user's value. */
export function settingValue(name, stored, org = ORG_SETTINGS) {
  return org[name] || stored || "";
}

/** True when the build sets this option: the settings show it greyed out. */
export function isLocked(name, org = ORG_SETTINGS) {
  return Boolean(org[name]);
}
