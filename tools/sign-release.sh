#!/bin/sh
# Sign the XPI of a draft release with the OpenPGP key of the developer. Run it on your computer, never in CI.
#
# Usage: tools/sign-release.sh <addon> <version> <xpi>    <xpi>: the file from the draft release on GitHub
#
# It builds the XPI again from the signed tag, in the container. It signs the file only when both are the same, byte for
# byte. The signature <xpi>.asc is next to the file. Add it to the draft, then publish the release.
#
# Environment: GITHUB_REPOSITORY (owner/repo). Default: from the remote "origin". It is a part of the update URL.
set -eu
[ $# -eq 3 ] || { sed -n '2,10s/^# \{0,1\}//p' "$0" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
addon=$1 version=$2 xpi=$3
tag="$addon-v$version"
name="kingfisher-$addon-$version.xpi"
[ "$(basename "$xpi")" = "$name" ] || { echo "the file must have the name $name" >&2; exit 1; }
[ -f "$ROOT/KEYS.asc" ] || { echo "KEYS.asc is missing: export your public key into it" >&2; exit 1; }
: "${GITHUB_REPOSITORY:=$(git -C "$ROOT" remote get-url origin | sed -E 's#^.*[:/]([^/]+/[^/]+)$#\1#; s#\.git$##')}"

git -C "$ROOT" verify-tag "$tag"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/src" "$tmp/gpg"
chmod 700 "$tmp/gpg"
git -C "$ROOT" archive "$tag" | tar -x -C "$tmp/src"
prepare="addons/$addon/tools/prepare.sh"
"$tmp/src/tools/dev.sh" run sh -c "[ ! -x $prepare ] || $prepare"
"$tmp/src/tools/dev.sh" run env GITHUB_REPOSITORY="$GITHUB_REPOSITORY" python3 -I tools/release.py build "$addon" "$version"

if ! cmp "$tmp/src/addons/$addon/dist/$name" "$xpi"; then
  echo "NOT SIGNED: the file is not the build of $tag" >&2
  exit 1
fi

key=$(git -C "$ROOT" config user.signingkey)
gpg --local-user "$key" --armor --output "$xpi.asc" --detach-sign "$xpi"
# As a user checks it: only with the public key of the repository.
gpg --homedir "$tmp/gpg" --quiet --import "$ROOT/KEYS.asc"
gpg --homedir "$tmp/gpg" --verify "$xpi.asc" "$xpi" || { rm -f "$xpi.asc"; echo "KEYS.asc has another key" >&2; exit 1; }
echo "Signed: $xpi.asc. Add it to the draft of $tag, then publish the release."
