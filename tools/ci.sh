#!/usr/bin/env bash
# Every plugin check a push must pass, in one command: CI runs this file (.github/workflows/ci.yml), and so can you.
#
#   tools/ci.sh        # needs `orca`, node 22.6 or newer, and a global `typescript`
#
# There is no Anki here. The suite runs the worker against a fake AnkiConnect; the tests of a real one return
# early and pass, so they are named below as not covered. Any other test that skips fails the run.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
unset ANKI_REAL ANKI_SCAN   # never reach a real Anki from here

log=$(mktemp)
trap 'rm -f "$log"' EXIT

echo "== orca plugin validate"
orca plugin validate .

echo "== tsc"
orca plugin types .
tsc --version
tsc -p . --noEmit

echo "== orca plugin test"
orca plugin test . 2>&1 | tee "$log"

echo "== skipped tests"
bad=$(grep -E '# (SKIP|TODO)|skipped: ' "$log" | grep -vE 'skipped: set ANKI_(REAL|SCAN)=1' || true)
if [ -n "$bad" ]; then
  echo "FAILED: these tests must run here, not skip:" >&2
  printf '%s\n' "$bad" >&2
  exit 1
fi
echo "NOT COVERED: the tests against a real Anki (ANKI_REAL=1, ANKI_SCAN=1); run them by hand on a machine with Anki"

echo "== orca plugin check"
orca plugin check .

echo "== all checks passed"
