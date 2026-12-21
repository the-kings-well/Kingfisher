# Third-party files

Kingfisher Talk contains these files from other projects. Each file keeps the licence of its project.

| Files                                                                                   | Source                                                                                                                               | Version                         | Licence   |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | --------- |
| `ui/icons/status-online.svg`, `ui/icons/status-away.svg`, `ui/icons/status-offline.svg` | Thunderbird, `omni.ja`: `chrome/classic/skin/classic/messenger/icons/new/status-online.svg`, `status-away.svg`, `status-offline.svg` | Thunderbird 162.0               | MPL-2.0   |
| `ui/icons/status-chat.svg`                                                              | Thunderbird, `omni.ja`: `chrome/classic/skin/classic/messenger/icons/new/compact/chat.svg`                                           | Thunderbird 162.0               | MPL-2.0   |
| `vendor/gemoji/emoji.json`, `vendor/gemoji/LICENSE`                                     | [github/gemoji](https://github.com/github/gemoji), `db/emoji.json`                                                                   | Not recorded                    | MIT       |
| `msgstyle/fonts/*.woff2`                                                                | Fluent Emoji (Microsoft), as web fonts from [tetunori/fluent-emoji-webfont](https://github.com/tetunori/fluent-emoji-webfont)        | `v0.8.5`                        | MIT       |
| `data/noto-stickers.json`                                                               | The list of the [Noto animated emoji](https://googlefonts.github.io/noto-emoji-animation/) (Google)                                  | The list on the date of the run | CC BY 4.0 |

## How to make the files again

- **Thunderbird status icons:** copy the files from `omni.ja` of Thunderbird (a zip file). Then:
  - In each file, remove `fill-opacity="context-fill-opacity"` from the `svg` element. A web page cannot use the
    context properties.
  - In `status-chat.svg`, set `fill="#6e6f9b"` on the first path, and `fill="#6e6f9b" fill-opacity="0.2"` on the
    second path.
- **gemoji:** copy `db/emoji.json` and `LICENSE` from the gemoji repository. `build.py` makes `data/emoji.json`
  from it.
- **Fluent Emoji fonts:** `tools/prepare.sh` runs `tools/fetch_fluent.py`. The script downloads the fonts, checks
  them against `tools/fluent.sha256` and keeps only the colour glyphs.
- **Noto sticker list:** `python3 -I tools/fetch_noto.py`. The animations are not in the add-on.
