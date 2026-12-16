"""Write data/noto-stickers.json: the list of Noto animated emoji (Google, CC BY 4.0) for the stickers tab.

The list is in git, so builds need no network. Run this only to update the list:
  python3 -I tools/fetch_noto.py
The animations are not in the add-on: Thunderbird loads them from Google after the user enables stickers.
"""

import json
import os
import urllib.request

API = "https://googlefonts.github.io/noto-emoji-animation/data/api.json"
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(HERE, "data", "noto-stickers.json")


def main():
    req = urllib.request.Request(API, headers={"User-Agent": "generic-client"})
    with urllib.request.urlopen(req, timeout=60) as r:
        api = json.load(r)
    icons = sorted(api["icons"], key=lambda i: -i.get("popularity", 0))
    items = [
        [i["codepoint"], " ".join(t.strip(":").replace("-", " ").replace("_", " ") for t in i.get("tags", []))]
        for i in icons
        if all(c in "0123456789abcdef_" for c in i["codepoint"])
    ]
    data = {
        "source": "https://googlefonts.github.io/noto-emoji-animation/",
        "license": "CC BY 4.0",
        "attribution": "Noto Emoji Animation by Google, CC BY 4.0",
        "items": items,
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    print(f"{OUT}: {len(items)} stickers")


if __name__ == "__main__":
    main()
