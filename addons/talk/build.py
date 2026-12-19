#!/usr/bin/env python3
"""Build the Kingfisher Talk add-on: dist/kingfisher-talk-<version>.xpi.

Usage: python3 build.py [--default-server URL] [--library-folder PATH] [--emoji-folder PATH] [--update-url URL]
                       [--out DIR]
       (or: make talk, with config.mk)
  --default-server  the server of new accounts, shown greyed out in the account wizard. Without it, users type it.
  --library-folder  the sticker and GIF library: a folder in each user's Nextcloud files (for example Talk/GIFs).
                    Without it, there are no stickers and GIFs until a user sets a folder in Account Settings.
  --emoji-folder    the custom emoji: a folder in each user's Nextcloud files that all users can write (for example
                    a Team folder). Without it, there are no custom emoji until a user sets a folder.
  A build setting is greyed out in the account settings, and the account always uses it.
  --update-url      Thunderbird checks this URL for updates (updates.json). Release builds set it
                    (tools/release.py). Local builds leave it out, so Thunderbird never replaces them.
  --out             the folder for the XPI (default: dist)

Install with the Add-ons Manager (Install Add-on From File), then restart Thunderbird fully: ES modules stay loaded
until a restart. Do not copy the XPI into <profile>/extensions by hand and do not delete addonStartup.json.lz4:
Thunderbird then rescans the profile and disables every add-on there (language packs too) as "foreign installed".
"""

import argparse
import json
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
NAME = "kingfisher-talk"
FILES = [
    "api/schema.json",
    "api/implementation.js",
    "modules/talkProtocol.sys.mjs",
    "modules/talkAccount.sys.mjs",
    "modules/talkFiles.sys.mjs",
    "modules/talkAvatars.sys.mjs",
    "modules/talkStatus.sys.mjs",
    "modules/talkEvents.sys.mjs",
    "modules/talkConfig.sys.mjs",
    "modules/talkSettingsUi.sys.mjs",
    "modules/talkUiPickerMedia.sys.mjs",
    "modules/talkUiPickerEmoji.sys.mjs",
    "modules/talkUiEmojiList.sys.mjs",
    "modules/talkMentions.sys.mjs",
    "modules/talkUiMention.sys.mjs",
    "modules/talkUiDrop.sys.mjs",
    "modules/talkRichText.sys.mjs",
    "modules/talkUiRichBox.sys.mjs",
    "modules/talkPush.sys.mjs",
    "modules/talkUiCustomEmoji.sys.mjs",
    "modules/talkGifs.sys.mjs",
    "modules/talkStickers.sys.mjs",
    "modules/talkCustomEmoji.sys.mjs",
    "modules/talkApi.sys.mjs",
    "modules/talkFormat.sys.mjs",
    "modules/talkUi.sys.mjs",
    "modules/talkUiCommon.sys.mjs",
    "modules/talkUiList.sys.mjs",
    "modules/talkUiDrag.sys.mjs",
    "modules/talkUiMeeting.sys.mjs",
    "modules/talkUiTooltip.sys.mjs",
    "modules/talkUiPicker.sys.mjs",
    "modules/talkUiMessages.sys.mjs",
    "modules/talkUiComposer.sys.mjs",
    "modules/talkUiJoin.sys.mjs",
    "modules/talkUiStatus.sys.mjs",
    "modules/talkEmoji.sys.mjs",
    "modules/talkMedia.sys.mjs",
    "modules/talkDiag.sys.mjs",
    "modules/talkCall.sys.mjs",
    "modules/talkCallSignaling.sys.mjs",
    "modules/talkCallEngine.sys.mjs",
    "modules/talkUiCall.sys.mjs",
    "modules/talkCallLayout.sys.mjs",
    "modules/talkUiKingfisher.sys.mjs",
    "call/call.html",
    "call/call.mjs",
    "call/call.css",
    "call/ring.html",
    "call/ring.mjs",
    "call/icons/mic.svg",
    "call/icons/mic-off.svg",
    "call/icons/camera.svg",
    "call/icons/camera-off.svg",
    "call/icons/hangup.svg",
    "call/icons/phone.svg",
    "call/icons/settings.svg",
    "call/icons/muted-small.svg",
    "msgstyle/main.css",
    "msgstyle/search.svg",
    "msgstyle/emoji-font.css",
    "msgstyle/kingfisher.png",
    "ui/chatlist.css",
    "ui/icons/format.svg",
    "ui/icons/emoji.svg",
    "ui/icons/gif.svg",
    "ui/icons/sticker.svg",
    "ui/icons/attach.svg",
    "ui/icons/send.svg",
    "ui/icons/call.svg",
    "ui/icons/video.svg",
    "ui/icons/fmt-bold.svg",
    "ui/icons/fmt-italic.svg",
    "ui/icons/fmt-strike.svg",
    "ui/icons/fmt-code.svg",
    "ui/icons/fmt-codeblock.svg",
    "ui/icons/fmt-quote.svg",
    "ui/icons/fmt-ul.svg",
    "ui/icons/fmt-ol.svg",
    "ui/icons/fmt-link.svg",
    "data/emoji.json",
    "data/noto-stickers.json",
    "vendor/gemoji/LICENSE",
    "icons/icon.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/kingfisher-32.png",
    "icons/kingfisher-48.png",
    "icons/kingfisher-64.png",
    "icons/kingfisher-96.png",
    "icons/kingfisher-128.png",
]

CATEGORIES = [
    "Smileys & Emotion",
    "People & Body",
    "Animals & Nature",
    "Food & Drink",
    "Travel & Places",
    "Activities",
    "Objects",
    "Symbols",
    "Flags",
]


def path(*parts):
    return os.path.join(HERE, *parts)


def build_emoji():
    """data/emoji.json: [[emoji, description, category index, "aliases", "tags"], ...] from github/gemoji (MIT)."""
    with open(path("vendor", "gemoji", "emoji.json"), encoding="utf-8") as f:
        src = json.load(f)
    out = [
        [
            e["emoji"],
            e.get("description", ""),
            CATEGORIES.index(e["category"]),
            " ".join(e.get("aliases", [])),
            " ".join(e.get("tags", [])),
        ]
        for e in src
        if e.get("category") in CATEGORIES
    ]
    os.makedirs(path("data"), exist_ok=True)
    with open(path("data", "emoji.json"), "w", encoding="utf-8") as f:
        json.dump({"categories": CATEGORIES, "emoji": out}, f, ensure_ascii=False, separators=(",", ":"))
    return len(out)


def emoji_fonts():
    """The Fluent emoji fonts and their licences (tools/fetch_fluent.py). All fonts must be present."""
    fonts_dir = path("msgstyle", "fonts")
    fonts = sorted(os.listdir(fonts_dir)) if os.path.isdir(fonts_dir) else []
    fonts = [f for f in fonts if f.endswith(".woff2") or f.startswith("LICENSE")]
    with open(path("tools", "fluent.sha256")) as f:
        expected = len(f.readlines())
    if len([f for f in fonts if f.endswith(".woff2")]) != expected:
        raise SystemExit("Emoji fonts missing: run python3 -I tools/fetch_fluent.py")
    return fonts_dir, fonts


def https_url(value, option):
    if value and not value.startswith("https://"):
        raise SystemExit(f"{option} must be an https URL")
    return value


def manifest(update_url):
    with open(path("manifest.json"), encoding="utf-8") as f:
        data = json.load(f)
    if update_url:
        data["browser_specific_settings"]["gecko"]["update_url"] = https_url(update_url, "--update-url")
    return data


def nextcloud_folder(value, option):
    folder = value.strip("/")
    if folder and any(part in ("", ".", "..") for part in folder.split("/")):
        raise SystemExit(f"{option} must be a plain path in the Nextcloud files, for example Talk/GIFs")
    return folder


def config_module(default_server, library, emoji):
    """modules/talkConfig.sys.mjs with the build settings (the source file has none)."""
    with open(path("modules", "talkConfig.sys.mjs"), encoding="utf-8") as f:
        source = f.read()
    values = {
        "DEFAULT_SERVER": https_url(default_server.rstrip("/"), "--default-server"),
        "LIBRARY_FOLDER": nextcloud_folder(library, "--library-folder"),
        "EMOJI_FOLDER": nextcloud_folder(emoji, "--emoji-folder"),
    }
    for name, value in values.items():
        line = f'export const {name} = "";'
        if line not in source:
            raise SystemExit(f"talkConfig.sys.mjs: {name} line not found")
        source = source.replace(line, f"export const {name} = {json.dumps(value)};")
    return source


# Reproducible builds: the same source gives the same XPI, byte for byte. Each entry has a fixed time, fixed
# permissions and a fixed compression level. The order of the entries is the order of FILES and the sorted fonts.
ZIP_TIME = (1980, 1, 1, 0, 0, 0)


def read(file):
    with open(file, "rb") as f:
        return f.read()


def add(z, name, data, compress=True):
    """One XPI entry. woff2 fonts are compressed already: compress=False."""
    info = zipfile.ZipInfo(name, date_time=ZIP_TIME)
    info.create_system = 3  # Unix
    info.external_attr = 0o644 << 16
    if compress:
        z.writestr(info, data, zipfile.ZIP_DEFLATED, 9)
    else:
        z.writestr(info, data, zipfile.ZIP_STORED)


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--default-server", default="")
    parser.add_argument("--library-folder", default="")
    parser.add_argument("--emoji-folder", default="")
    parser.add_argument("--update-url", default="")
    parser.add_argument("--out", default=path("dist"))
    args = parser.parse_args()
    config = config_module(args.default_server, args.library_folder, args.emoji_folder)
    print(f"emoji data: {build_emoji()} entries")
    data = manifest(args.update_url)
    fonts_dir, fonts = emoji_fonts()
    os.makedirs(args.out, exist_ok=True)
    xpi = os.path.join(args.out, f"{NAME}-{data['version']}.xpi")
    with zipfile.ZipFile(xpi, "w") as z:
        add(z, "manifest.json", (json.dumps(data, indent=2) + "\n").encode())
        add(z, "LICENSE", read(path("..", "..", "LICENSE")))
        for f in FILES:
            add(z, f, config.encode() if f == "modules/talkConfig.sys.mjs" else read(path(f)))
        for f in fonts:
            add(z, "msgstyle/fonts/" + f, read(os.path.join(fonts_dir, f)), compress=not f.endswith(".woff2"))
    print(f"{xpi}: version {data['version']}, {len(FILES) + 2} files, {len(fonts)} fonts")
    settings = {"server": args.default_server, "library": args.library_folder, "emoji": args.emoji_folder}
    print("  organisation settings: " + ", ".join(f"{k} {v or '-'}" for k, v in settings.items()))


if __name__ == "__main__":
    main()
