#!/usr/bin/env python3
"""Release an add-on on GitHub Releases. Thunderbird updates the add-on from there by itself.

  release.py build ADDON VERSION          check the version; make ADDON with the update URL
  release.py notes ADDON TAG              release notes: the Conventional Commit subjects since the last tag of ADDON
  release.py updates ADDON VERSION FILE   add the new XPI to the update feed FILE (updates.json; made if missing)

Environment: GITHUB_REPOSITORY (owner/repo, set by GitHub Actions).

Each add-on has a release "<addon>-updates" that holds only updates.json, the add-on's update feed. The XPI of each
version is in the release "<addon>-v<version>". Thunderbird can read them only when the repo is public.
"""

import hashlib
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def repo():
    value = os.environ.get("GITHUB_REPOSITORY", "")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", value):
        sys.exit("GITHUB_REPOSITORY (owner/repo) is not set")
    return value


def addon_dir(addon):
    path = os.path.join(ROOT, "addons", addon)
    if not re.fullmatch(r"[a-z0-9-]+", addon) or not os.path.isdir(path):
        sys.exit(f"no add-on {addon!r}")
    return path


def manifest(addon):
    with open(os.path.join(addon_dir(addon), "manifest.json"), encoding="utf-8") as f:
        return json.load(f)


def xpi_name(addon, version):
    return f"kingfisher-{addon}-{version}.xpi"


def download_url(tag, name):
    return f"https://github.com/{repo()}/releases/download/{tag}/{name}"


def feed_url(addon):
    """The update URL in the manifest: updates.json in the release <addon>-updates."""
    return download_url(f"{addon}-updates", "updates.json")


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def build(addon, version):
    have = manifest(addon)["version"]
    if have != version:
        sys.exit(f"tag version {version} is not the manifest version {have}")
    subprocess.run(["make", "-C", ROOT, addon, f"{addon.upper()}_UPDATE_URL={feed_url(addon)}"], check=True)
    xpi = os.path.join(addon_dir(addon), "dist", xpi_name(addon, version))
    print(f"{xpi} sha256:{sha256(xpi)}")


def notes(addon, tag):
    """Commit subjects since the previous tag of this add-on, grouped as features and fixes."""
    previous = subprocess.run(
        ["git", "describe", "--tags", "--abbrev=0", "--match", f"{addon}-v*", f"{tag}^"],
        capture_output=True,
        text=True,
        check=False,
    ).stdout.strip()
    span = f"{previous}..{tag}" if previous else tag
    subjects = subprocess.run(
        ["git", "log", "--format=%s", span, "--", f"addons/{addon}"], capture_output=True, text=True, check=True
    ).stdout.splitlines()
    groups = {"feat": "Features", "fix": "Fixes", "perf": "Performance"}
    lines = []
    for kind, title in groups.items():
        items = [re.sub(r"^\w+(\([^)]*\))?!?: ", "", s) for s in subjects if re.match(rf"^{kind}(\(|!|:)", s)]
        if items:
            lines += [f"## {title}", ""] + [f"- {i}" for i in items] + [""]
    print("\n".join(lines) or "Maintenance release.")


def add_version(feed, addon_id, version, link, digest):
    """The update feed with this version added (or replaced). Thunderbird takes the newest compatible version."""
    entries = feed.setdefault("addons", {}).setdefault(addon_id, {}).setdefault("updates", [])
    entries[:] = [e for e in entries if e.get("version") != version]
    entries.append({"version": version, "update_link": link, "update_hash": f"sha256:{digest}"})
    entries.sort(key=lambda e: [int(x) for x in e["version"].split(".")])
    return feed


def updates(addon, version, file):
    addon_id = manifest(addon)["browser_specific_settings"]["gecko"]["id"]
    name = xpi_name(addon, version)
    xpi = os.path.join(addon_dir(addon), "dist", name)
    feed = {}
    if os.path.exists(file):
        with open(file, encoding="utf-8") as f:
            feed = json.load(f)
    feed = add_version(feed, addon_id, version, download_url(f"{addon}-v{version}", name), sha256(xpi))
    with open(file, "w", encoding="utf-8") as f:
        json.dump(feed, f, indent=2)
    print(f"{file}: {len(feed['addons'][addon_id]['updates'])} versions")


def main():
    commands = {"build": build, "notes": notes, "updates": updates}
    if len(sys.argv) < 4 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](*sys.argv[2:])


if __name__ == "__main__":
    main()
