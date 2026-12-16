#!/usr/bin/env python3
"""gifkit: builds the "My GIFs" library for Kingfisher Talk.

The library is a folder in your Nextcloud files. gifkit writes it in the local sync folder (--library).
The Nextcloud desktop client uploads it. gifkit never handles a password and never talks to the Nextcloud server.

Layout:
  <library>/index.json         all items: id, kind (sticker|gif), file, title, tags, emoji, source, license, attribution
  <library>/ATTRIBUTION.md     credits for every item that needs them (CC BY)
  <library>/stickers/noto/     Google Noto Emoji Animation (CC BY 4.0)
  <library>/gifs/              own GIFs (gifkit add)

Commands:
  import-noto [--size 128] [--fps 12] [--jobs 8]   animated emoji as stickers
  add FILE --title T --tags a,b [--kind gif|sticker] [--source S --license L --attribution A]
  remove ID
  check                                           sizes, missing files, duplicates, tags, licences

Only freely licensed or own material goes in: no GIFs from GIF sites (copyright).
"""

import argparse
import concurrent.futures as cf
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.expanduser("~/.cache/nctalk-gifkit")
NOTO_API = "https://googlefonts.github.io/noto-emoji-animation/data/api.json"
NOTO_GIF = "https://fonts.gstatic.com/s/e/notoemoji/latest/{cp}/512.gif"
NOTO_SOURCE = "Google Noto Emoji Animation (https://googlefonts.github.io/noto-emoji-animation/)"
NOTO_LICENSE = "CC BY 4.0"
NOTO_ATTRIBUTION = (
    "Noto Emoji Animation by Google, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/)"
)
MAX_BYTES = 2 * 1024 * 1024
UA = "nctalk-gifkit/1.0"


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# --- index ---------------------------------------------------------------------------------------


def load_index(lib):
    p = os.path.join(lib, "index.json")
    if not os.path.exists(p):
        return {"version": 1, "items": []}
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def save_index(lib, index):
    index["updated"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    index["items"].sort(key=lambda i: (i["kind"], i["id"]))
    fd, tmp = tempfile.mkstemp(dir=lib, prefix=".index-", suffix=".json")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=1)
    os.replace(tmp, os.path.join(lib, "index.json"))  # atomic: the sync client never sees half a file
    write_attribution(lib, index)


def write_attribution(lib, index):
    groups = {}
    for it in index["items"]:
        if it.get("attribution"):
            groups.setdefault((it.get("source", ""), it["attribution"]), []).append(it["title"])
    lines = ["# Attribution", "", "Items in this library that need a credit, grouped by source.", ""]
    for (source, attribution), titles in sorted(groups.items()):
        lines += [f"## {source or 'Unknown source'}", "", attribution, "", f"{len(titles)} items.", ""]
    with open(os.path.join(lib, "ATTRIBUTION.md"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


# --- conversion ----------------------------------------------------------------------------------


def to_gif(src, dst, width, fps):
    """Any GIF/video -> optimized looping GIF (palette per file, transparency kept)."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".tmp.gif"
    graph = (
        f"[0:v]fps={fps},scale={width}:-1:flags=lanczos,split[a][b];"
        "[a]palettegen=reserve_transparent=1:max_colors=128[p];"
        "[b][p]paletteuse=dither=none:alpha_threshold=128"
    )
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", src, "-filter_complex", graph, "-loop", "0", tmp],
        check=True,
    )
    os.replace(tmp, dst)
    return os.path.getsize(dst)


def download(url, dst):
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        return dst
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r, open(dst + ".part", "wb") as f:
        shutil.copyfileobj(r, f)
    os.replace(dst + ".part", dst)
    return dst


def gemoji_names():
    """emoji -> (aliases, tags) from the vendored github/gemoji data (MIT)."""
    p = os.path.join(HERE, "..", "vendor", "gemoji", "emoji.json")
    out = {}
    try:
        for e in json.load(open(p, encoding="utf-8")):
            out[e["emoji"].replace("️", "")] = (e.get("aliases", []), e.get("tags", []), e.get("description", ""))
    except OSError:
        pass
    return out


def slug(text):
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:60] or "item"


# --- commands ------------------------------------------------------------------------------------


def cmd_import_noto(args):
    lib = args.library
    os.makedirs(lib, exist_ok=True)
    api = json.load(open(download(NOTO_API, os.path.join(CACHE, "noto", "api.json")), encoding="utf-8"))
    icons = api["icons"][: args.limit] if args.limit else api["icons"]
    names = gemoji_names()
    index = load_index(lib)
    by_id = {i["id"]: i for i in index["items"]}

    def one(icon):
        cp = icon["codepoint"]
        emoji = "".join(chr(int(x, 16)) for x in cp.split("_"))
        item_id = f"noto-{cp}"
        rel = f"stickers/noto/{cp}.gif"
        dst = os.path.join(lib, rel)
        if item_id in by_id and os.path.exists(dst) and not args.force:
            return None
        src = download(NOTO_GIF.format(cp=cp), os.path.join(CACHE, "noto", f"{cp}-512.gif"))
        size = to_gif(src, dst, args.size, args.fps)
        aliases, tags, desc = names.get(emoji.replace("️", ""), ([], [], ""))
        try:
            uname = " ".join(
                unicodedata.name(c).lower() for c in emoji if unicodedata.category(c) != "Mn" and c not in "‍️"
            )
        except ValueError:
            uname = ""
        title = desc or uname or cp
        words = set(t.strip(":").replace("-", " ").replace("_", " ") for t in icon.get("tags", []))
        words |= set(a.replace("_", " ") for a in aliases) | set(tags)
        words |= set(c.lower() for c in icon.get("categories", []))
        return {
            "id": item_id,
            "kind": "sticker",
            "file": rel,
            "title": title,
            "emoji": emoji,
            "tags": sorted(w for w in words if w),
            "source": NOTO_SOURCE,
            "license": NOTO_LICENSE,
            "attribution": NOTO_ATTRIBUTION,
            "bytes": size,
        }

    done = 0
    with cf.ThreadPoolExecutor(max_workers=args.jobs) as ex:
        futures = {ex.submit(one, icon): icon["codepoint"] for icon in icons}
        for fut in cf.as_completed(futures):
            cp = futures[fut]
            try:
                item = fut.result()
            except Exception as e:  # one broken file must not stop the import
                log(f"skip {cp}: {e}")
                continue
            if item:
                by_id[item["id"]] = item
            done += 1
            if done % 50 == 0:
                log(f"{done}/{len(icons)}")
                index["items"] = list(by_id.values())
                save_index(lib, index)
    index["items"] = list(by_id.values())
    save_index(lib, index)
    total = sum(i.get("bytes", 0) for i in index["items"])
    log(f"done: {len(index['items'])} items, {total / 1e6:.1f} MB in {lib}")


def cmd_add(args):
    lib = args.library
    index = load_index(lib)
    kind = args.kind
    item_id = f"{kind}-{slug(args.title)}"
    ids = {i["id"] for i in index["items"]}
    n = 2
    base = item_id
    while item_id in ids:
        item_id = f"{base}-{n}"
        n += 1
    rel = f"{'stickers/own' if kind == 'sticker' else 'gifs'}/{item_id}.gif"
    size = to_gif(args.file, os.path.join(lib, rel), 128 if kind == "sticker" else args.width, args.fps)
    if size > MAX_BYTES:
        log(f"warning: {size / 1e6:.1f} MB is large. Try --width 240 or --fps 10.")
    index["items"].append(
        {
            "id": item_id,
            "kind": kind,
            "file": rel,
            "title": args.title,
            "tags": sorted(set(t.strip().lower() for t in args.tags.split(",") if t.strip())),
            "source": args.source,
            "license": args.license,
            "attribution": args.attribution,
            "bytes": size,
        }
    )
    save_index(lib, index)
    log(f"added {item_id} ({size / 1e3:.0f} kB)")


def cmd_remove(args):
    lib = args.library
    index = load_index(lib)
    keep = [i for i in index["items"] if i["id"] != args.id]
    if len(keep) == len(index["items"]):
        sys.exit(f"no item {args.id}")
    gone = next(i for i in index["items"] if i["id"] == args.id)
    try:
        os.remove(os.path.join(lib, gone["file"]))
    except FileNotFoundError:
        pass
    index["items"] = keep
    save_index(lib, index)
    log(f"removed {args.id}")


def cmd_check(args):
    lib = args.library
    index = load_index(lib)
    problems = 0
    hashes = {}
    total = 0
    for it in index["items"]:
        p = os.path.join(lib, it["file"])
        if not os.path.exists(p):
            log(f"missing file: {it['id']} ({it['file']})")
            problems += 1
            continue
        size = os.path.getsize(p)
        total += size
        if size > MAX_BYTES:
            log(f"too large ({size / 1e6:.1f} MB): {it['id']}")
            problems += 1
        if not it.get("tags"):
            log(f"no tags: {it['id']}")
            problems += 1
        if not it.get("license"):
            log(f"no licence: {it['id']}")
            problems += 1
        h = hashlib.sha256(open(p, "rb").read()).hexdigest()
        if h in hashes:
            log(f"duplicate: {it['id']} = {hashes[h]}")
            problems += 1
        hashes[h] = it["id"]
    kinds = {}
    for it in index["items"]:
        kinds[it["kind"]] = kinds.get(it["kind"], 0) + 1
    log(f"{len(index['items'])} items {kinds}, {total / 1e6:.1f} MB, {problems} problems")
    sys.exit(1 if problems else 0)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--library", required=True, help="the library in the local Nextcloud sync folder")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("import-noto")
    p.add_argument("--size", type=int, default=128)
    p.add_argument("--fps", type=int, default=12)
    p.add_argument("--jobs", type=int, default=8)
    p.add_argument("--force", action="store_true")
    p.add_argument("--limit", type=int, default=0, help="only the first N (for a test)")
    p.set_defaults(fn=cmd_import_noto)
    p = sub.add_parser("add")
    p.add_argument("file")
    p.add_argument("--title", required=True)
    p.add_argument("--tags", required=True, help="comma separated")
    p.add_argument("--kind", choices=["gif", "sticker"], default="gif")
    p.add_argument("--width", type=int, default=320)
    p.add_argument("--fps", type=int, default=15)
    p.add_argument("--source", default="own")
    p.add_argument("--license", default="own work")
    p.add_argument("--attribution", default="")
    p.set_defaults(fn=cmd_add)
    p = sub.add_parser("remove")
    p.add_argument("id")
    p.set_defaults(fn=cmd_remove)
    p = sub.add_parser("check")
    p.set_defaults(fn=cmd_check)
    args = ap.parse_args()
    args.library = os.path.abspath(os.path.expanduser(args.library))
    args.fn(args)


if __name__ == "__main__":
    main()
