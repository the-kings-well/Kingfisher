#!/usr/bin/env python3
"""Build the Kingfisher Talk add-on: dist/kingfisher-talk-<version>.xpi.

Usage: python3 build.py [--update-url URL] [--out DIR]   (or: make talk)
  --update-url  Thunderbird checks this URL for updates (updates.json). The releases on GitHub set it
                (tools/release.py). A build for addons.thunderbird.net and a local build leave it out.
  --out         the folder for the XPI (default: dist)

Organisations set the settings with Thunderbird's policies (background/settings.mjs).
"""

import argparse
import json
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
NAME = "kingfisher-talk"
# The XPI has every file in FOLDERS and the files in EXTRA, without EXCLUDE and without hidden or backup files.
FOLDERS = ["app", "background", "call", "core", "data", "experiments", "icons", "msgstyle", "options"]
EXTRA = ["VENDOR.md", "vendor/gemoji/LICENSE", "vendor/gemoji/emoji.json"]
EXCLUDE = ["msgstyle/fonts/"]  # emoji_fonts() adds the fonts
# Generated files (not in git): msgstyle/emoji-font.css from tools/fetch_fluent.py.
GENERATED = ["msgstyle/emoji-font.css"]


def path(*parts):
    return os.path.join(HERE, *parts)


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


def shipped_files():
    """The files of the XPI (see FOLDERS), sorted."""
    files = list(EXTRA)
    for folder in FOLDERS:
        for root, dirs, names in os.walk(path(folder)):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d != "__pycache__"]
            for name in names:
                rel = os.path.relpath(os.path.join(root, name), HERE).replace(os.sep, "/")
                hidden = name.startswith(".") or name.endswith("~")
                if not hidden and not any(rel.startswith(e) for e in EXCLUDE):
                    files.append(rel)
    missing = [f for f in GENERATED if f not in files]
    if missing:
        raise SystemExit(f"Files missing: {', '.join(missing)} (emoji-font.css: run python3 -I tools/fetch_fluent.py)")
    return sorted(files)


def manifest(update_url):
    with open(path("manifest.json"), encoding="utf-8") as f:
        data = json.load(f)
    if update_url:
        if not update_url.startswith("https://"):
            raise SystemExit("--update-url must be an https URL")
        data["browser_specific_settings"]["gecko"]["update_url"] = update_url
    return data


# Reproducible builds: the same source gives the same XPI, byte for byte. Each entry has a fixed time, fixed
# permissions and a fixed compression level. The entries are in sorted order, the fonts last.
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


def write_xpi(out, data, files, fonts_dir, fonts):
    """The XPI with the manifest data, the licence, the files and the fonts."""
    os.makedirs(out, exist_ok=True)
    xpi = os.path.join(out, f"{NAME}-{data['version']}.xpi")
    with zipfile.ZipFile(xpi, "w") as z:
        add(z, "manifest.json", (json.dumps(data, indent=2) + "\n").encode())
        add(z, "LICENSE", read(path("..", "..", "LICENSE")))
        for f in files:
            add(z, f, read(path(f)))
        for f in fonts:
            add(z, "msgstyle/fonts/" + f, read(os.path.join(fonts_dir, f)), compress=not f.endswith(".woff2"))
    return xpi


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--update-url", default="")
    parser.add_argument("--out", default=path("dist"))
    args = parser.parse_args()
    data = manifest(args.update_url)
    fonts_dir, fonts = emoji_fonts()
    files = shipped_files()
    xpi = write_xpi(args.out, data, files, fonts_dir, fonts)
    print(f"{xpi}: version {data['version']}, {len(files) + 2} files, {len(fonts)} fonts")


if __name__ == "__main__":
    main()
