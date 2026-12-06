#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT_FILE="${UGOITE_STARTUP_MEASURE_OUTPUT:-$ROOT_DIR/target/startup-measurement.json}"
RUNS="${UGOITE_STARTUP_MEASURE_RUNS:-3}"
STARTUP_TIMEOUT_SECONDS="${UGOITE_STARTUP_MEASURE_TIMEOUT_SECONDS:-900}"
TARGET_DIR="${UGOITE_STARTUP_MEASURE_TARGET_DIR:-${CARGO_TARGET_DIR:-target}}"
KEEP_ROOT=false
REUSE_ROOT="${UGOITE_STARTUP_MEASURE_REUSE_ROOT:-false}"
FIXTURE_MARKER_CONTENT='{"seed":{"startup-space-a":3146001,"startup-space-b":3144001},"entries":{"startup-space-a":6000,"startup-space-b":4000},"scenario":"renewable-ops","version":1}'

if [[ -n "${UGOITE_STARTUP_MEASURE_ROOT:-}" ]]; then
  MEASURE_ROOT="$UGOITE_STARTUP_MEASURE_ROOT"
  KEEP_ROOT=true
  mkdir -p "$MEASURE_ROOT"
  if [[ -n "$(find "$MEASURE_ROOT" -mindepth 1 -maxdepth 1 -print -quit)" ]]; then
    if [[ "$REUSE_ROOT" != true || ! -f "$MEASURE_ROOT/.ugoite-startup-measurement-fixture.json" ]] || \
      [[ ! -s "$MEASURE_ROOT/.ugoite-startup-measurement-fixture.json" ]]; then
      echo "Refusing to reuse an unrecognized startup measurement root: $MEASURE_ROOT" >&2
      exit 1
    fi
    echo "Reusing the previously verified startup measurement fixture." >&2
  else
    REUSE_ROOT=false
  fi
else
  MEASURE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ugoite-startup.XXXXXX")"
fi

if [[ "$OUTPUT_FILE" != /* ]]; then
  OUTPUT_FILE="$ROOT_DIR/$OUTPUT_FILE"
fi
mkdir -p "$(dirname "$OUTPUT_FILE")"
LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/ugoite-startup-logs.XXXXXX")"
SECRET_FILE="${UGOITE_STARTUP_MEASURE_SECRET_FILE:-$MEASURE_ROOT.node-secret}"
cleanup() {
  if [[ "$KEEP_ROOT" == false ]]; then rm -rf "$MEASURE_ROOT"; fi
  if [[ "$KEEP_ROOT" == false ]]; then rm -f "$SECRET_FILE"; fi
  rm -rf "$LOG_DIR"
}
trap cleanup EXIT INT TERM

if [[ "$REUSE_ROOT" != true ]]; then
  echo "Seeding fixed 6,000 + 4,000 Entry startup fixture..." >&2
  bash "$ROOT_DIR/scripts/dev-seed.sh" \
    --root "$MEASURE_ROOT" --space-id startup-space-a \
    --owner "Startup Measurement Owner" --scenario renewable-ops \
    --entry-count 6000 --seed 3146001
  bash "$ROOT_DIR/scripts/dev-seed.sh" \
    --root "$MEASURE_ROOT" --space-id startup-space-b \
    --owner "Startup Measurement Owner" --scenario renewable-ops \
    --entry-count 4000 --seed 3144001
fi
deno run -A "$ROOT_DIR/tools/startup_measurement.ts" verify-fixture \
  --root "$MEASURE_ROOT" \
  --expected "$FIXTURE_MARKER_CONTENT" \
  --reuse "$REUSE_ROOT"

if [[ "$REUSE_ROOT" == true && ! -f "$SECRET_FILE" ]]; then
  echo "A retained Node secret file is required to reuse the startup fixture: $SECRET_FILE" >&2
  exit 1
fi
if [[ ! -f "$SECRET_FILE" ]]; then
  (umask 077; head -c 32 /dev/urandom | base64 >"$SECRET_FILE")
fi
chmod 600 "$SECRET_FILE"
NODE_SECRET_KEY="$(cat "$SECRET_FILE")"

SOURCE_COMMIT_SHA="$(git -C "$ROOT_DIR" rev-parse HEAD)"
SOURCE_STATUS="$(git -C "$ROOT_DIR" status --porcelain --untracked-files=all)"
if [[ -n "$SOURCE_STATUS" ]]; then
  if [[ "${UGOITE_STARTUP_MEASURE_ALLOW_DIRTY:-false}" != true ]] || \
    ! git -C "$ROOT_DIR" diff --quiet -- || \
    [[ -n "$(git -C "$ROOT_DIR" ls-files --others --exclude-standard)" ]]; then
    echo "Startup measurements require a clean tree. To measure a fully staged source tree, set UGOITE_STARTUP_MEASURE_ALLOW_DIRTY=true." >&2
    exit 1
  fi
  SOURCE_SHA="$(git -C "$ROOT_DIR" write-tree)"
  SOURCE_ID_KIND="git_tree"
else
  SOURCE_SHA="$SOURCE_COMMIT_SHA"
  SOURCE_ID_KIND="git_commit"
fi
SOURCE_TREE_SHA="$(git -C "$ROOT_DIR" rev-parse HEAD^{tree})"
if [[ "$SOURCE_ID_KIND" == git_tree ]]; then SOURCE_TREE_SHA="$SOURCE_SHA"; fi

echo "Building server from source..." >&2
env -u CARGO_BUILD_BUILD_DIR \
  cargo build --locked --target-dir "$TARGET_DIR" -p ugoite-server
if [[ "$TARGET_DIR" != /* ]]; then TARGET_DIR="$ROOT_DIR/$TARGET_DIR"; fi
SERVER="$TARGET_DIR/debug/ugoite-server"

for ((run = 1; run <= RUNS; run++)); do
  port=$((18400 + run))
  log_file="$LOG_DIR/run-$run.log"
  echo "Startup measurement run $run/$RUNS..." >&2
  UGOITE_ROOT="$MEASURE_ROOT" \
  UGOITE_SERVER_ADDRESS="127.0.0.1:$port" \
  UGOITE_STARTUP_METRICS=true \
  UGOITE_SOURCE_SHA="$SOURCE_SHA" \
  UGOITE_NODE_SECRET_KEY="$NODE_SECRET_KEY" \
    env -u UGOITE_NODE_CONTROL_URI -u UGOITE_STORAGE_ENDPOINT \
      "$SERVER" >"$log_file" 2>&1 &
  server_pid=$!
  ready=false
  for _ in $(seq 1 "$((STARTUP_TIMEOUT_SECONDS * 10))"); do
    if curl --silent --fail "http://127.0.0.1:$port/health" >/dev/null; then
      ready=true
      break
    fi
    if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
    sleep 0.1
  done
  if [[ "$ready" != true ]]; then
    sed -E 's/#secret=[^[:space:]]+/#secret=[REDACTED]/g' "$log_file" >&2
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
    echo "Server failed to reach /health during startup measurement" >&2
    exit 1
  fi
  kill -INT "$server_pid" 2>/dev/null || true
  wait "$server_pid" || true
done

deno run -A "$ROOT_DIR/tools/startup_measurement.ts" write-report \
  --output "$OUTPUT_FILE" \
  --source-sha "$SOURCE_SHA" \
  --runs "$RUNS" \
  --root "$MEASURE_ROOT" \
  --log-dir "$LOG_DIR" \
  --source-commit-sha "$SOURCE_COMMIT_SHA" \
  --source-tree-sha "$SOURCE_TREE_SHA" \
  --source-id-kind "$SOURCE_ID_KIND"

if [[ "$KEEP_ROOT" == true ]]; then
  echo "Seeded Space root kept at: $MEASURE_ROOT" >&2
fi
