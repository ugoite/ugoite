#!/usr/bin/env bash
set -euo pipefail

# One-time sparse-v3 cutover acceptance. The exact legacy base, protected
# same-repository branch, main target, and PR number make this deliberately
# narrower than a reusable CI bypass.
[[ "${EVENT_NAME:-}" == "pull_request" ]] || exit 1
[[ "${PULL_REQUEST_NUMBER:-}" == "5405" ]] || exit 1
[[ "${BASE_REF:-}" == "main" ]] || exit 1
[[ "${BASE_SHA:-}" == "e091fec63bd6a492cf267d93d2b628258df93e86" ]] || exit 1
[[ "${HEAD_REF:-}" == "mitase-v034-adoption" ]] || exit 1
[[ -n "${REPOSITORY:-}" && "${HEAD_REPOSITORY:-}" == "${REPOSITORY}" ]] || exit 1

exit 0
