#!/bin/sh
# Kingfisher development container (Podman, rootless). The repo is mounted at /work; you are the same user inside.
#
#   tools/dev.sh            a shell in the container
#   tools/dev.sh check      all checks that CI runs (lint, unit tests, build, e2e tests)
#   tools/dev.sh claude     the Claude CLI in the repo. Its login stays in the Podman volume "kingfisher-claude".
#   tools/dev.sh image      build the image again (after a change in container/). TARGET=ci: without Claude
#   tools/dev.sh run CMD    one command in the container (CI uses this)
#
# The host's ~/.claude, ~/.ssh and ~/.gnupg are never mounted.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=localhost/kingfisher-dev

# TARGET=ci (CI and releases): the image without the Claude CLI. Default: dev.
build_image() {
  podman build --target "${TARGET:-dev}" -t "$IMAGE" -f "$ROOT/container/Containerfile" "$ROOT"
}

run() {
  podman image exists "$IMAGE" || build_image
  tty=-i
  [ -t 0 ] && tty=-it
  # The host user is "node" (uid 1000) in the container, also when its host uid is different (CI runner: 1001).
  podman run --rm $tty --userns=keep-id:uid=1000,gid=1000 \
    -v "$ROOT:/work" -w /work \
    -v kingfisher-claude:/home/node/.claude -e CLAUDE_CONFIG_DIR=/home/node/.claude \
    "$IMAGE" "$@"
}

case "${1:-shell}" in
  shell) run bash ;;
  check) shift; run tools/check.sh "$@" ;;
  claude) shift; run claude "$@" ;;
  image) build_image ;;
  run) shift; run "$@" ;;
  *) echo "usage: tools/dev.sh [shell|check|claude|image|run CMD]" >&2; exit 2 ;;
esac
