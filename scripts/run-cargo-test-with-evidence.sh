#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -lt 1 ]]; then
  echo "usage: run-cargo-test-with-evidence.sh cargo test ..." >&2
  exit 2
fi

if [[ -z "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
  exec "$@"
fi
if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
  exit 2
fi

mkdir -p "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE"
evidence_dir="$(cd "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE" && pwd -P)"

deno run -A "$(dirname "$0")/../tools/mitase_capture_cargo_test.ts" \
  --evidence-dir "$evidence_dir" \
  -- "$@"
