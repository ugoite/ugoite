#!/usr/bin/env bash

validate_junit_report() {
  local report="$1"
  PLAYWRIGHT_JUNIT_OUTPUT_FILE="$report" deno eval '
    const report = Deno.env.get("PLAYWRIGHT_JUNIT_OUTPUT_FILE");
    if (!report) throw new Error("PLAYWRIGHT_JUNIT_OUTPUT_FILE is required");
    const xml = await Deno.readTextFile(report);
    const suites = [...xml.matchAll(/<testsuite\b[^>]*>/g)].map((match) => match[0]);
    const attr = (text, name) => Number(text.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? 0);
    const tests = suites.reduce((sum, suite) => sum + attr(suite, "tests"), 0);
    const skipped = suites.reduce((sum, suite) => sum + attr(suite, "skipped"), 0);
    if (tests === 0) throw new Error("e2e tests: zero executed tests");
    if (skipped > 0) throw new Error(`e2e tests: skipped=${skipped} is not allowed`);
    console.log(`e2e tests OK: tests=${tests}, skipped=${skipped}`);
  '
}

run_e2e_task() {
  local task="$1"
  local report="$2"
  local enforce_ci_gates="${3:-false}"
  local json_report="${PLAYWRIGHT_JSON_OUTPUT_FILE:-}"
  local -a cmd=(deno task "$task")

  if [[ -n "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
    if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
      echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
      return 2
    fi
    json_report="$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE/playwright-${task}.json"
    export PLAYWRIGHT_JSON_OUTPUT_FILE="$json_report"
  fi
  if [[ -n "$json_report" ]]; then
    mkdir -p "$(dirname "$json_report")"
    rm -f "$json_report" "$json_report.exit-code"
  fi

  if [[ "$enforce_ci_gates" == "true" ]]; then
    export PLAYWRIGHT_JUNIT_OUTPUT_FILE="$report"
    mkdir -p "$(dirname "$report")"
    rm -f "$report"
  fi

  if [[ -n "${E2E_TEST_TIMEOUT_MS:-}" ]]; then
    cmd+=(-- --timeout "$E2E_TEST_TIMEOUT_MS")
  fi
  local runner_status=0
  if "${cmd[@]}"; then
    runner_status=0
  else
    runner_status=$?
  fi
  if [[ -n "$json_report" ]]; then
    printf '%s\n' "$runner_status" >"$json_report.exit-code"
  fi
  if [[ "$runner_status" -ne 0 ]]; then
    return "$runner_status"
  fi

  if [[ "$enforce_ci_gates" == "true" ]]; then
    validate_junit_report "$report"
  fi
}
