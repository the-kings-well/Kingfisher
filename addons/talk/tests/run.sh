#!/bin/sh
# The unit tests: node --test, outside Thunderbird. tests/lib/talk.mjs is the fake Talk server.
# Usage: tests/run.sh [test files]      (default: all tests/*.test.mjs)
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
cd "$HERE"
if [ "$#" -eq 0 ]; then
  set -- tests/*.test.mjs
fi
exec node --test --test-reporter=dot "$@"
