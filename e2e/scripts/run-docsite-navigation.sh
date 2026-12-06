#!/bin/bash
# Focused docsite-navigation E2E runner.
# This lane verifies the built Starlight artifact without starting the full
# backend/frontend stack, but it still prepares Playwright browsers and enforces
# the same non-zero/non-skipped expectations as the broader E2E runners.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"

ensure_playwright_browsers() {
  if [ "${UGOITE_SKIP_PLAYWRIGHT_DEPS:-}" = "1" ]; then
    echo "Skipping Playwright browser install because UGOITE_SKIP_PLAYWRIGHT_DEPS=1"
    return
  fi
  echo "Installing Playwright browsers..."
  (cd "$ROOT_DIR/e2e" && deno task install:browsers)
}

ensure_playwright_browsers

export PLAYWRIGHT_CI_REPORTER="${PLAYWRIGHT_CI_REPORTER:-junit}"
export PLAYWRIGHT_JUNIT_OUTPUT_FILE="${PLAYWRIGHT_JUNIT_OUTPUT_FILE:-test-results/docsite-navigation-junit.xml}"
if [[ -n "${UGOITE_MITASE_EVIDENCE_DIR:-}" ]]; then
  if [[ -z "${UGOITE_MITASE_EVIDENCE_LANE:-}" || ! "${UGOITE_MITASE_EVIDENCE_LANE}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    echo "UGOITE_MITASE_EVIDENCE_LANE must name the current CI lane" >&2
    exit 2
  fi
  export PLAYWRIGHT_JSON_OUTPUT_FILE="$UGOITE_MITASE_EVIDENCE_DIR/$UGOITE_MITASE_EVIDENCE_LANE/playwright-docsite-navigation.json"
fi

cd "$ROOT_DIR/e2e"
mkdir -p "$(dirname "$PLAYWRIGHT_JUNIT_OUTPUT_FILE")"
rm -f "$PLAYWRIGHT_JUNIT_OUTPUT_FILE"
if [[ -n "${PLAYWRIGHT_JSON_OUTPUT_FILE:-}" ]]; then
  mkdir -p "$(dirname "$PLAYWRIGHT_JSON_OUTPUT_FILE")"
  rm -f "$PLAYWRIGHT_JSON_OUTPUT_FILE" "$PLAYWRIGHT_JSON_OUTPUT_FILE.exit-code"
fi

cmd=(deno task docsite:navigation:raw --)
if [ -n "${E2E_TEST_TIMEOUT_MS:-}" ]; then
  cmd+=(--timeout "$E2E_TEST_TIMEOUT_MS")
fi
runner_status=0
if "${cmd[@]}"; then
  runner_status=0
else
  runner_status=$?
fi
if [[ -n "${PLAYWRIGHT_JSON_OUTPUT_FILE:-}" ]]; then
  printf '%s\n' "$runner_status" >"$PLAYWRIGHT_JSON_OUTPUT_FILE.exit-code"
fi
if [[ "$runner_status" -ne 0 ]]; then
  exit "$runner_status"
fi

deno eval '
  const report = Deno.env.get("PLAYWRIGHT_JUNIT_OUTPUT_FILE");
  if (!report) throw new Error("PLAYWRIGHT_JUNIT_OUTPUT_FILE is required");
  const xml = await Deno.readTextFile(report);
  const suites = [...xml.matchAll(/<testsuite\b[^>]*>/g)].map((match) => match[0]);
  const attr = (text, name) => Number(text.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? 0);
  const tests = suites.reduce((sum, suite) => sum + attr(suite, "tests"), 0);
  const skipped = suites.reduce((sum, suite) => sum + attr(suite, "skipped"), 0);
  if (tests === 0) throw new Error("docsite navigation e2e: zero executed tests");
  if (skipped > 0) throw new Error(`docsite navigation e2e: skipped=${skipped} is not allowed`);
  console.log(`docsite navigation e2e OK: tests=${tests}, skipped=${skipped}`);
'
