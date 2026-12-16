#!/bin/sh
# Run the logic tests outside Thunderbird with gjs (SpiderMonkey). Thunderbird APIs are stubbed.
# Usage: tests/run.sh
set -e
HERE=$(cd "$(dirname "$0")/.." && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
cp "$HERE/tests/stubs.js" "$HERE/tests/routing-test.js" "$HERE/tests/features-test.js" "$W/"
cp "$HERE/modules/talkFormat.sys.mjs" "$W/talkFormat.js"
for f in talkApi talkAccount talkFiles talkAvatars talkStatus talkProtocol talkUi talkUiCommon talkUiList talkUiPicker talkUiMessages talkUiComposer talkUiJoin talkUiStatus talkConfig talkSettingsUi talkCustomEmoji talkStickers talkGifs talkUiCustomEmoji talkUiPickerEmoji talkUiEmojiList talkMentions talkUiMention talkUiDrop talkPush talkUiPickerMedia talkEmoji talkMedia talkDiag; do
  sed -E 's#from "resource:[^"]*"#from "./stubs.js"#; s#from "\./(talk[A-Za-z]+)\.sys\.mjs"#from "./\1.js"#' \
    "$HERE/modules/$f.sys.mjs" > "$W/$f.js"
done
printf 'import { selfTest } from "./talkFormat.js";\nconst r = selfTest();\nprint("format self-test:", r.passed, "passed,", r.failed.length, "failed");\nif (r.failed.length) print(JSON.stringify(r.failed));\n' > "$W/format-test.js"
# data/emoji.json is a build output (not in git). Make it here, so that the tests do not need a build first.
python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import build; build.build_emoji()' "$HERE"
cp "$HERE/data/emoji.json" "$W/emoji.json"
cp "$HERE/data/noto-stickers.json" "$W/noto-stickers.json"
cp "$HERE/tests/hostile.json" "$W/hostile.json"
gjs -m "$W/format-test.js"
gjs -m "$W/routing-test.js"
gjs -m "$W/features-test.js"
# Static checks (missing imports, ownerGlobal) are ESLint rules: see eslint.config.mjs.
