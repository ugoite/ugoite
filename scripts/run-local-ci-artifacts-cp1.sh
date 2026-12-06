#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

SOURCE_SHA="$(git rev-parse HEAD)"
if [[ -n "${UGOITE_SOURCE_SHA:-}" && "$UGOITE_SOURCE_SHA" != "$SOURCE_SHA" ]]; then
  echo "UGOITE_SOURCE_SHA must match the checked out source ($SOURCE_SHA)" >&2
  exit 1
fi
export UGOITE_SOURCE_SHA="$SOURCE_SHA"
export UGOITE_CI_RUN_ID="${UGOITE_CI_RUN_ID:-${GITHUB_RUN_ID:-local-$SOURCE_SHA}}"
export UGOITE_CP1_RUN_ID="$UGOITE_CI_RUN_ID"

# Prepare one source- and run-bound artifact set and one CP1 fixture producer.
# The consumers below restore from those exact local outputs, as hosted CI does
# after downloading the corresponding artifacts.
mise run ci:artifacts:prepare
mise run ci:cp1:fixtures

mkdir -p target/cp1-profiling
bash scripts/measure-process-resources.sh \
  target/cp1-profiling/cp1-runtime-artifact-load.time.txt \
  env UGOITE_ARTIFACT_SELECTION=runtime mise run ci:artifacts:load
mise run ci:lane:cp1-query

bash scripts/measure-process-resources.sh \
  target/cp1-profiling/sql-export-cli-load.time.txt \
  env UGOITE_ARTIFACT_SELECTION=cli mise run ci:artifacts:load
cat >target/cp1-profiling/sql-export-cli-transfer.json <<EOF
{
  "mode": "local-same-run-reuse",
  "source_sha": "$UGOITE_SOURCE_SHA",
  "ci_run_id": "$UGOITE_CI_RUN_ID",
  "download": null
}
EOF
UGOITE_SQL_EXPORT_CLI_BINARY=target/rust/release/ugoite \
UGOITE_SQL_EXPORT_CLI_LOAD_RESOURCE=target/cp1-profiling/sql-export-cli-load.time.txt \
UGOITE_SQL_EXPORT_CLI_TRANSFER_REPORT=target/cp1-profiling/sql-export-cli-transfer.json \
  mise run ci:lane:cp1-export
