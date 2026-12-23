#!/bin/sh
# The title of a pull request, or the subject of a commit, is a Conventional Commit: it can become a line of the release
# notes.
# Usage: tools/check-title.sh <title>
set -eu
if ! printf '%s\n' "$1" | grep -qE '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9-]+\))?!?: .+'; then
  echo "not a Conventional Commit: $1"
  echo "Example: fix(talk): show the sender in a thread"
  exit 1
fi
