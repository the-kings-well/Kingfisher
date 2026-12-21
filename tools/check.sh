#!/bin/sh
# All checks, in the dev container and in CI: lint, secret scan, security scan (tools/security.sh), then per add-on
# unit tests, build, reproducible builds and e2e tests.
# Usage: tools/check.sh [--no-e2e]
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
E2E=1
[ "${1:-}" = "--no-e2e" ] && E2E=0

step() { printf '\n== %s\n' "$*"; }

step lint
# No install scripts: eslint and prettier need none, and a script of a dependency could run anything.
[ -d node_modules ] || npm ci --no-audit --no-fund --ignore-scripts
npx eslint .
npx prettier --check .
ruff check .
ruff format --check .
git ls-files -co --exclude-standard -z '*.sh' | xargs -0 shellcheck

step secrets
# Only the files git tracks or would add: never ignored folders such as logs/ (real chat data).
SCAN=$(mktemp -d)
trap 'rm -rf "$SCAN"' EXIT
# Files deleted but not yet committed are skipped: git still lists them, and there is nothing to copy.
git ls-files -co --exclude-standard | while IFS= read -r f; do
  if [ -e "$f" ]; then
    cp --parents -t "$SCAN" "$f"
  fi
done
gitleaks dir --no-banner --redact "$SCAN"

step security
tools/security.sh

step "tools: unit tests"
pytest -q tools

for addon in addons/*/; do
  name=$(basename "$addon")
  if [ -x "$addon/tools/prepare.sh" ]; then
    step "$name: prepare"
    "$addon/tools/prepare.sh"
  fi
  step "$name: unit tests"
  sh "$addon/tests/run.sh"
  step "$name: build"
  make -C "$ROOT" "$name"
  # The Space version (manifest.space.json) is a second build of the same add-on.
  variants=default
  [ -f "$addon/manifest.space.json" ] && variants="default space"
  for variant in $variants; do
    step "$name: reproducible build ($variant)"
    # Two builds at different times must give the same XPI.
    repro="$ROOT/.cache/repro/$name-$variant"
    opt=
    [ "$variant" = space ] && opt=--space
    rm -rf "$repro"
    python3 -I "$addon/build.py" $opt --out "$repro/a" > /dev/null
    sleep 2
    python3 -I "$addon/build.py" $opt --out "$repro/b" > /dev/null
    cmp "$repro"/a/*.xpi "$repro"/b/*.xpi
    echo "same XPI: $(sha256sum "$repro"/a/*.xpi | cut -d' ' -f1)"
    if [ "$variant" = space ]; then
      step "$name: addons-linter ($variant)"
      python3 -I tools/addons_lint.py "$repro"/a/*.xpi
    fi
  done
  if [ "$E2E" = 1 ]; then
    for suite in "$addon"/devtest/e2e "$addon"/devtest/e2e_space; do
      if [ -d "$suite" ]; then
        step "$name: e2e tests ($(basename "$suite"))"
        pytest -q "$suite"
      fi
    done
  fi
done
step "all checks passed"
