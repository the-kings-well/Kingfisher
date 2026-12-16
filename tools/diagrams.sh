#!/bin/sh
# Render the PlantUML diagrams (docs/diagrams/*.puml) to SVG next to their sources. Local PlantUML only: no web
# server. With --check: render into a temporary folder and fail when a committed SVG does not match its source.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/docs/diagrams"
if [ "${1:-}" = "--check" ]; then
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  cp "$SRC"/*.puml "$SRC"/*.iuml "$out/"
  plantuml -tsvg -nometadata -failfast2 "$out"/*.puml
  status=0
  for svg in "$out"/*.svg; do
    if ! cmp -s "$svg" "$SRC/$(basename "$svg")"; then
      echo "docs/diagrams/$(basename "$svg") does not match its source: run make diagrams" >&2
      status=1
    fi
  done
  exit $status
fi
plantuml -tsvg -nometadata -failfast2 "$SRC"/*.puml
