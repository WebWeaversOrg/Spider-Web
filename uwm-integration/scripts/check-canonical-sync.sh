#!/usr/bin/env bash
# check-canonical-sync.sh
# Flags drift between lambda/<fn>/index.* (what gets deployed) and
# src/functions/<fn>/index.* (canonical source). The repo carries both
# because src/ holds the wider canonical tree while lambda/ is the
# deploy-ready subset. They're expected to match for shared functions.
#
# Exit 0 when all intersecting functions are in sync. Exit 1 on drift.
# Does not auto-sync — flag only. Pick a direction per incident.

set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LAMBDA_DIR="$ROOT/lambda"
SRC_DIR="$ROOT/src/functions"

if [ ! -d "$LAMBDA_DIR" ] || [ ! -d "$SRC_DIR" ]; then
  echo "check-canonical-sync: missing $LAMBDA_DIR or $SRC_DIR" >&2
  exit 2
fi

drift=0
checked=0
for fn_path in "$LAMBDA_DIR"/*/; do
  fn="$(basename "$fn_path")"
  src_path="$SRC_DIR/$fn"
  [ -d "$src_path" ] || continue
  for entry in index.js index.mjs; do
    l="$fn_path$entry"
    s="$src_path/$entry"
    [ -f "$l" ] && [ -f "$s" ] || continue
    checked=$((checked + 1))
    if ! diff -q "$l" "$s" >/dev/null; then
      drift=$((drift + 1))
      echo "DRIFT: $fn/$entry"
      diff -u "$s" "$l" | head -30 | sed 's/^/  /'
      echo
    fi
  done
done

echo "---"
echo "checked: $checked file(s), drift: $drift"
[ "$drift" -eq 0 ]
