#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -lt 2 ]]; then
  echo "usage: run-vitest-with-evidence.sh frontend|docsite <command> [args...]" >&2
  exit 2
fi

scope="$1"
shift
case "$scope" in
  frontend) report_name="vitest-frontend.json" ;;
  docsite) report_name="vitest-docsite.json" ;;
  *)
    echo "unsupported Vitest scope: $scope" >&2
    exit 2
    ;;
esac

if [[ -z "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
  exec "$@"
fi
if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
  exit 2
fi

mkdir -p "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE"
evidence_dir="$(cd "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE" && pwd -P)"
report_path="$evidence_dir/$report_name"
rm -f "$report_path" "$report_path.exit-code"

runner_status=0
if "$@"; then
  runner_status=0
else
  runner_status=$?
fi
printf '%s\n' "$runner_status" >"$report_path.exit-code"
exit "$runner_status"
