#!/bin/sh
# Stop the throwaway Thunderbird of devtest: only the process that uses the devtest profile.
HERE=$(cd "$(dirname "$0")" && pwd)
PROFILE=${PROFILE:-$HERE/run/profile}
pkill -f "thunderbird.* --profile $PROFILE( |$)" && echo stopped || echo "not running"
