#!/bin/sh
# Prepare the build: the Fluent emoji fonts (downloaded once, hashes checked). tools/check.sh runs this first.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
[ -d "$HERE/msgstyle/fonts" ] || python3 -I "$HERE/tools/fetch_fluent.py"
