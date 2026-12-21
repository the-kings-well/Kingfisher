# Third-party files

Kingfisher Talk contains no third-party code. It contains these data, font and image files from other projects. Each
file keeps the licence of its project. The paths are the paths in the add-on.

## Unchanged files

vendor/gemoji/emoji.json:

- Version: 4.1.0
- URL: https://raw.githubusercontent.com/github/gemoji/v4.1.0/db/emoji.json
- Licence: MIT

vendor/gemoji/LICENSE:

- Version: 4.1.0
- URL: https://raw.githubusercontent.com/github/gemoji/v4.1.0/LICENSE

## Changed files

msgstyle/fonts/ (`FluentEmojiColor*.woff2`):

- Version: 0.8.5
- URL: https://raw.githubusercontent.com/tetunori/fluent-emoji-webfont/v0.8.5/dist/ (the same file names)
- Licence: MIT (`msgstyle/fonts/LICENSE-fluent-emoji-webfont`), glyphs: Microsoft Fluent Emoji, MIT
  (`msgstyle/fonts/LICENSE-fluentui-emoji`)
- Change: the font tables `SVG `, `CBDT` and `CBLC` are removed. The colour glyphs (`COLR`) are unchanged.
  Thunderbird draws the `SVG ` glyphs first, and they are slow.

msgstyle/emoji-font.css:

- Version: 0.8.5
- URL: https://raw.githubusercontent.com/tetunori/fluent-emoji-webfont/v0.8.5/dist/FluentEmojiColor.css
- Licence: MIT
- Change: the font family name, and local font files in place of web addresses.

app/icons/status-online.svg, app/icons/status-away.svg, app/icons/status-offline.svg, app/icons/status-chat.svg:

- Version: Thunderbird 162.0
- Source: `omni.ja` of Thunderbird, `chrome/classic/skin/classic/messenger/icons/new/`: `status-online.svg`,
  `status-away.svg`, `status-offline.svg` and `compact/chat.svg`
- Licence: MPL-2.0
- Change: `fill-opacity="context-fill-opacity"` is removed from the `svg` element, because a web page cannot use the
  context properties. `status-chat.svg` has `fill="#6e6f9b"` on the first path, and
  `fill="#6e6f9b" fill-opacity="0.2"` on the second path.

data/noto-stickers.json:

- Source: https://googlefonts.github.io/noto-emoji-animation/data/api.json (no versions)
- Licence: CC BY 4.0 (Google)
- Change: only the code points and the tags, in the order of popularity. The animations are not in the add-on.

## Make the files again

The scripts are in the source repository, in `addons/talk/`:

- **Fonts and font CSS:** `tools/prepare.sh` runs `tools/fetch_fluent.py`. The script checks the downloads against
  `tools/fluent.sha256`.
- **Noto sticker list:** `python3 -I tools/fetch_noto.py`.
