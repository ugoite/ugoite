#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -lt 3 || "$1" != "cargo" || "$2" != "test" ]]; then
  echo "usage: run-cargo-doctests-with-evidence.sh cargo test ... --doc" >&2
  exit 2
fi

if [[ -z "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
  exec "$@"
fi
if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
  exit 2
fi

doc_flag_count=0
for argument in "$@"; do
  if [[ "$argument" == "--doc" ]]; then
    ((doc_flag_count += 1))
  fi
done
if [[ "$doc_flag_count" -ne 1 ]]; then
  echo "Cargo doctest capture requires exactly one --doc selection" >&2
  exit 2
fi

mkdir -p "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE"
evidence_dir="$(cd "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE" && pwd -P)"
status_path="$evidence_dir/cargo-doctest.exit-code"
rm -f "$status_path"

runner_status=0
if "$@"; then
  runner_status=0
else
  runner_status=$?
fi
printf '%s\n' "$runner_status" >"$status_path"
exit "$runner_status"
