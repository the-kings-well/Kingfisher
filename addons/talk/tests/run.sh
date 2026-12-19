#!/bin/sh
# The unit tests: node --test, outside Thunderbird. tests/lib/register.mjs gives fakes for Thunderbird's modules,
# and tests/lib/talk.mjs is the fake Talk server.
# Usage: tests/run.sh [test files]      (default: all tests/*.test.mjs)
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
cd "$HERE"
# data/emoji.json is a build output (not in git). Make it here, so that the tests do not need a build first.
python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import build; build.build_emoji()' "$HERE" > /dev/null
if [ "$#" -eq 0 ]; then
  set -- tests/*.test.mjs
fi
exec node --import ./tests/lib/register.mjs --test --test-reporter=dot "$@"
