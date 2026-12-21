#!/bin/sh
# Security checks, in the dev container (tools/check.sh, and the weekly CI job .github/workflows/security.yml).
#
# - Trivy: known vulnerabilities (CVEs) in the dev tools (package-lock.json, container/requirements.txt) and in the
#   image itself (Debian packages, Python, npm), and misconfigurations of the Containerfile.
#   Blocks HIGH and CRITICAL findings that have a fix (tools/trivy_gate.py). Exceptions: .trivyignore.yaml, each
#   with a reason and an expiry date.
# - zizmor: the GitHub workflows (template injection, unpinned actions, credentials, cache poisoning).
# - A warning only: a Thunderbird release newer than the one in the image (Trivy cannot see the tarball).
#
# The full reports (all severities) are in .cache/security/. The vulnerability database is in .cache/trivy (Trivy
# downloads it again when it is older than a day).
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
OUT=.cache/security
mkdir -p "$OUT"
export TRIVY_CACHE_DIR="$ROOT/.cache/trivy"
# scan KIND NAME ARGS...: one Trivy scan, its full JSON report in $OUT/NAME.json.
scan() {
  kind=$1
  name=$2
  shift 2
  trivy --quiet "$kind" --ignorefile .trivyignore.yaml --format json --output "$OUT/$name.json" "$@"
}

echo "Trivy: dev tool lockfiles"
scan fs npm --scanners vuln package-lock.json
scan fs pip --scanners vuln container/requirements.txt

echo "Trivy: Containerfile"
scan config containerfile container/Containerfile

echo "Trivy: the image"
# Not scanned: the repo (/work), the Claude CLI (local image only, not in CI or in an add-on), kernel files.
scan rootfs image --scanners vuln \
  --skip-dirs /work --skip-dirs /proc --skip-dirs /sys --skip-dirs /tmp --skip-dirs /home/node/.claude \
  --skip-dirs /usr/local/lib/node_modules/@anthropic-ai /

status=0
python3 -I tools/trivy_gate.py "$OUT/npm.json" "$OUT/pip.json" "$OUT/containerfile.json" "$OUT/image.json" ||
  status=1

echo "zizmor: GitHub workflows"
zizmor --offline --no-progress .github/ || status=1

# Thunderbird in the image, the release version and the ESR: a newer version has security fixes. A warning.
versions=$(curl -fsS -m 10 https://product-details.mozilla.org/1.0/thunderbird_versions.json 2>/dev/null || true)
check_thunderbird() { # ARG in the Containerfile, key in the version list
  pinned=$(sed -n "s/^ARG $1=//p" container/Containerfile)
  latest=$(printf '%s' "$versions" |
    python3 -I -c 'import json,sys; print(json.load(sys.stdin).get(sys.argv[1], ""))' "$2" 2>/dev/null || true)
  if [ -n "$latest" ] && [ "$latest" != "$pinned" ]; then
    echo "WARNING: the image has Thunderbird $pinned, the latest version is $latest (container/Containerfile $1)."
  fi
}
check_thunderbird TB_VERSION LATEST_THUNDERBIRD_VERSION
check_thunderbird ESR_VERSION THUNDERBIRD_ESR

# The base image: Dependabot may not read a file named Containerfile. A newer image under the same tag has
# security fixes: a warning, then update the digest in container/Containerfile.
from=$(sed -n 's/^FROM docker.io\/library\/\([^@]*\)@\(sha256:[0-9a-f]*\).*/\1 \2/p' container/Containerfile)
if [ -n "$from" ]; then
  image=${from% *}
  pinned=${from#* }
  repo=${image%%:*}
  tag=${image#*:}
  token=$(curl -fsS -m 10 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/$repo:pull" \
    2>/dev/null | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["token"])' 2>/dev/null || true)
  now=
  if [ -n "$token" ]; then
    now=$(curl -fsSI -m 10 -H "Authorization: Bearer $token" \
      -H "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" \
      "https://registry-1.docker.io/v2/library/$repo/manifests/$tag" 2>/dev/null |
      tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: //p' || true)
  fi
  if [ -n "$now" ] && [ "$now" != "$pinned" ]; then
    echo "WARNING: a newer base image $repo:$tag exists ($now). Update the digest in container/Containerfile."
  fi
fi

if [ "$status" = 0 ]; then
  echo "security checks passed"
fi
exit $status
