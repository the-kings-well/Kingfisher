#!/bin/sh
# Start a throwaway Thunderbird with Marionette (remote control) on port 2829. It has its own profile and no link to
# your normal profile. Inside the dev container it uses TB_DIR (default: /opt/thunderbird); on the host, the
# Thunderbird Flatpak.
# Usage: devtest/tb.sh [--window]      --window: a visible window instead of headless
#        PROFILE=<dir> devtest/tb.sh   another profile (the e2e tests use their own)
HERE=$(cd "$(dirname "$0")" && pwd)
RUN="$HERE/run"
PROFILE=${PROFILE:-$RUN/profile}
MODE=--headless
[ "${1:-}" = "--window" ] && MODE=
mkdir -p "$RUN"
TB_DIR=${TB_DIR:-/opt/thunderbird}
if [ -x "$TB_DIR/thunderbird" ]; then
  MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 exec "$TB_DIR/thunderbird" ${MODE:+"$MODE"} --no-remote \
    --profile "$PROFILE" --marionette >"$RUN/tb.log" 2>&1
fi
exec flatpak run --env=MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 --filesystem="$RUN" --command=thunderbird \
  org.mozilla.thunderbird ${MODE:+"$MODE"} --no-remote --profile "$PROFILE" --marionette >"$RUN/tb.log" 2>&1
