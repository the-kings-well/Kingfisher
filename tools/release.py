#!/usr/bin/env python3
"""Release an add-on on GitHub Releases. Thunderbird updates the add-on from there by itself.

  release.py build ADDON VERSION   check the version; make ADDON with the update URL
  release.py notes ADDON TAG       release notes: the Conventional Commit subjects since the last tag of ADDON
  release.py site SITE             the website: the install page (website/) and the update feeds of all add-ons,
                                   SITE/<addon>/updates.json. Reads the releases from stdin, one JSON object per line
                                   (gh api --paginate repos/OWNER/REPO/releases --jq '.[]')

Environment: GITHUB_REPOSITORY (owner/repo, set by GitHub Actions).

The XPI of each version is in the release "<addon>-v<version>". The update feeds are on GitHub Pages. Each run makes
them again from all releases. A feed contains only immutable releases: their files cannot change after they are
published. Each release must have the signature of the developer (<xpi>.asc, tools/sign-release.sh). Thunderbird
can read the feeds and the XPI files only when the repo is public.
"""

import hashlib
import html
import json
import os
import re
import shutil
import string
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEBSITE = os.path.join(ROOT, "website")
# The add-on of the install page, and the OpenPGP key that signs its releases (KEYS.asc).
PAGE_ADDON = "talk"
FINGERPRINT = "D4B4 272B C5D5 4B4F EA57  1B5F CC64 2647 EFE6 FC93"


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


def site_url():
    """The GitHub Pages site of the repo."""
    owner, name = repo().split("/")
    return f"https://{owner.lower()}.github.io/{name}/"


def feed_url(addon):
    """The update URL in the manifest: the feed of the add-on on the website."""
    return f"{site_url()}{addon}/updates.json"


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
    subjects = []
    if previous:
        subjects = subprocess.run(
            ["git", "log", "--format=%s", f"{previous}..{tag}", "--", f"addons/{addon}"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()
    groups = {"feat": "Features", "fix": "Fixes", "perf": "Performance"}
    xpi = xpi_name(addon, tag.removeprefix(f"{addon}-v"))
    lines = [
        f"**[How to install]({site_url()})**: download `{xpi}` below. If you have the add-on, Thunderbird updates it.",
        "",
        f"To check the file, use `{xpi}.asc` and the key in [KEYS.asc](https://github.com/{repo()}/blob/{tag}/KEYS.asc).",
        "",
    ]
    intro = len(lines)
    for kind, title in groups.items():
        items = [re.sub(r"^\w+(\([^)]*\))?!?: ", "", s) for s in subjects if re.match(rf"^{kind}(\(|!|:)", s)]
        if items:
            lines += [f"## {title}", ""] + [f"- {i}" for i in items] + [""]
    if len(lines) == intro:
        lines.append("Maintenance release." if previous else "The first release.")
    print("\n".join(lines))


def numbers(version):
    return [int(x) for x in version.split(".")]


def add_version(feed, addon_id, version, link, digest):
    """The update feed with this version added (or replaced). Thunderbird takes the newest compatible version."""
    entries = feed.setdefault("addons", {}).setdefault(addon_id, {}).setdefault("updates", [])
    entries[:] = [e for e in entries if e.get("version") != version]
    entries.append({"version": version, "update_link": link, "update_hash": f"sha256:{digest}"})
    entries.sort(key=lambda e: numbers(e["version"]))
    return feed


def all_addons():
    root = os.path.join(ROOT, "addons")
    return sorted(a for a in os.listdir(root) if os.path.isfile(os.path.join(root, a, "manifest.json")))


def feed_for(addon, addon_id, releases):
    """The update feed of one add-on: each published, immutable release <addon>-v<version> with its signed XPI."""
    tag_re = re.compile(rf"{re.escape(addon)}-v(\d+(?:\.\d+)*)")
    feed = {"addons": {addon_id: {"updates": []}}}
    for rel in releases:
        tag = rel.get("tag_name", "")
        match = tag_re.fullmatch(tag)
        if not match or rel.get("draft") or rel.get("prerelease"):
            continue
        if not rel.get("immutable"):
            # Its files can change after the release: Thunderbird must never install them.
            print(f"{tag}: not immutable, not in the feed", file=sys.stderr)
            continue
        version = match.group(1)
        name = xpi_name(addon, version)
        digest = next((a.get("digest") or "" for a in rel.get("assets", []) if a.get("name") == name), "")
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            sys.exit(f"{tag}: no {name} with a SHA-256 digest")
        if not any(a.get("name") == f"{name}.asc" for a in rel["assets"]):
            sys.exit(f"{tag}: no signature {name}.asc (tools/sign-release.sh)")
        feed = add_version(feed, addon_id, version, download_url(tag, name), digest.removeprefix("sha256:"))
    return feed


def part(page, name, keep):
    """The page with the parts between <!-- name --> and <!-- /name -->, or without them."""
    return re.sub(rf"[ ]*<!-- {name} -->\n(.*?)[ ]*<!-- /{name} -->\n", r"\1" if keep else "", page, flags=re.S)


def install_page(updates):
    """The install page for the newest version of the update feed."""
    with open(os.path.join(WEBSITE, "index.html"), encoding="utf-8") as f:
        page = f.read()
    page = part(part(page, "release", bool(updates)), "no release", not updates)
    values = {"repository": f"https://github.com/{repo()}"}
    if updates:
        new = updates[-1]
        values |= {
            "version": new["version"],
            "download": new["update_link"],
            "signature": new["update_link"] + ".asc",
            "file": xpi_name(PAGE_ADDON, new["version"]),
            "sha256": new["update_hash"].removeprefix("sha256:"),
            "fingerprint": FINGERPRINT,
            "thunderbird": manifest(PAGE_ADDON)["browser_specific_settings"]["gecko"]["strict_min_version"].split(".")[
                0
            ],
        }
    return string.Template(page).substitute({k: html.escape(v) for k, v in values.items()})


def site(site):
    releases = [json.loads(line) for line in sys.stdin if line.strip()]
    os.makedirs(site, exist_ok=True)
    for name in ("style.css", "chat.png", "incoming-call.png"):
        shutil.copy(os.path.join(WEBSITE, name), site)
    shutil.copy(os.path.join(ROOT, "media", "logo", "kingfisher-logo.svg"), os.path.join(site, "logo.svg"))
    for addon in all_addons():
        addon_id = manifest(addon)["browser_specific_settings"]["gecko"]["id"]
        feed = feed_for(addon, addon_id, releases)
        os.makedirs(os.path.join(site, addon), exist_ok=True)
        with open(os.path.join(site, addon, "updates.json"), "w", encoding="utf-8") as f:
            json.dump(feed, f, indent=2)
        print(f"{addon}: {len(feed['addons'][addon_id]['updates'])} versions")
        if addon == PAGE_ADDON:
            with open(os.path.join(site, "index.html"), "w", encoding="utf-8") as f:
                f.write(install_page(feed["addons"][addon_id]["updates"]))


def main():
    commands = {"build": (build, 2), "notes": (notes, 2), "site": (site, 1)}
    command, count = commands.get(sys.argv[1] if len(sys.argv) > 1 else "", (None, 0))
    if not command or len(sys.argv) != count + 2:
        sys.exit(__doc__)
    command(*sys.argv[2:])


if __name__ == "__main__":
    main()
