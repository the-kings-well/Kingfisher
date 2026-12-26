#!/bin/sh
# Sign the XPI of a release with the release key. Runs in CI (.github/workflows/release.yml).
#
# Usage: RELEASE_SIGNING_KEY=<private OpenPGP key, ASCII> tools/sign-release.sh <xpi>
#
# It makes <xpi>.asc and checks it as a user does: only with the public key of the repository (KEYS.asc). The key is
# only in a temporary folder.
set -eu
if [ $# -ne 1 ] || [ ! -f "$1" ]; then
  sed -n '2,7s/^# \{0,1\}//p' "$0" >&2
  exit 2
fi
[ -n "${RELEASE_SIGNING_KEY:-}" ] || { echo "RELEASE_SIGNING_KEY is not set (docs/release.md, Release key)" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
xpi=$1

tmp=$(mktemp -d)
trap 'gpgconf --homedir "$tmp/sign" --kill all; rm -rf "$tmp"' EXIT
mkdir -m 700 "$tmp/sign" "$tmp/check"

printf '%s\n' "$RELEASE_SIGNING_KEY" | gpg --homedir "$tmp/sign" --batch --quiet --import
gpg --homedir "$tmp/sign" --batch --armor --output "$xpi.asc" --detach-sign "$xpi"

gpg --homedir "$tmp/check" --batch --quiet --import "$ROOT/KEYS.asc"
if ! gpg --homedir "$tmp/check" --batch --verify "$xpi.asc" "$xpi"; then
  rm -f "$xpi.asc"
  echo "The release key does not fit KEYS.asc" >&2
  exit 1
fi
