#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -eq 0 ]]; then
  echo "usage: run-nextest-with-evidence.sh cargo nextest run ..." >&2
  exit 2
fi

if [[ -z "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
  exec "$@"
fi
if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
  echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
  exit 2
fi

report_name="${UGOITE_MITASE_NEXTTEST_REPORT_NAME:-nextest.xml}"
if [[ ! "$report_name" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\.xml$ ]]; then
  echo "UGOITE_MITASE_NEXTTEST_REPORT_NAME must be a simple XML filename" >&2
  exit 2
fi

mkdir -p "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE"
evidence_dir="$(cd "$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE" && pwd -P)"
report_path="$evidence_dir/$report_name"
rm -f "$report_path" "$report_path.exit-code"

temporary_dir="$(mktemp -d "${TMPDIR:-/tmp}/ugoite-nextest-evidence.XXXXXX")"
trap 'rm -rf "$temporary_dir"' EXIT
config_path="$temporary_dir/nextest.toml"
python3 - "$config_path" "$report_path" <<'PY'
import json
import sys

config_path, report_path = sys.argv[1:]
with open(config_path, "w", encoding="utf-8") as config:
    config.write("[profile.default.junit]\n")
    config.write("path = " + json.dumps(report_path) + "\n")
    config.write("store-success-output = false\n")
    config.write("store-failure-output = false\n")
    config.write('report-skipped = "ignored"\n')
PY

runner_status=0
if "$@" --tool-config-file "ugoite-mitase:$config_path"; then
  runner_status=0
else
  runner_status=$?
fi
printf '%s\n' "$runner_status" >"$report_path.exit-code"
exit "$runner_status"
