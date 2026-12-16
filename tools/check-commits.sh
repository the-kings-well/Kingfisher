#!/bin/sh
# Commit subjects follow Conventional Commits (they become the release notes).
# Usage: tools/check-commits.sh <base>..<head>
set -eu
bad=0
for sha in $(git rev-list "$1"); do
  subject=$(git log -1 --format=%s "$sha")
  if ! printf '%s' "$subject" | grep -qE '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9-]+\))?!?: .+'; then
    echo "not a Conventional Commit: $sha $subject"
    bad=1
  fi
done
exit "$bad"
