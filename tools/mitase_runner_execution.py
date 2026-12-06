#!/usr/bin/env python3
"""Normalize reports from already completed native test runs.

This adapter reads lane-scoped Nextest JUnit, Cargo libtest captures, Vitest
JSON, Playwright JSON, Deno execution envelopes, and checker JSONL. It never
starts or reruns test suites. It emits only native identities, source
locations available in runner reports or the official Mitase Rust graph,
result status, attempt count, duration, and caller supplied run provenance.
Failure text, console output, attachments, commands, and environment values
are not copied.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote, urlparse

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tools import mitase_native_inventory as native_inventory


SCHEMA = "mitase/test-execution/v1"
VITEST_SCOPES = {
    "vitest-frontend.json": "frontend/vitest.config.ts",
    "vitest-docsite.json": "docsite/vitest.config.ts",
}
NEXTTEST_REPORT = "nextest.xml"
CHECKER_REPORT_NAMES = {"checkers.jsonl"}


class ExecutionError(Exception):
    """A native runner result cannot be normalized reliably."""


def safe_repo_path(value: Any) -> str:
    if not isinstance(value, str) or not value or "\\" in value:
        raise ExecutionError(f"invalid repository-relative path: {value!r}")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts or path.as_posix() != value:
        raise ExecutionError(f"invalid repository-relative path: {value!r}")
    return value


def git_revision(root: Path) -> str:
    result = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, check=False
    )
    if result.returncode != 0:
        raise ExecutionError("could not read the checked-out Git revision")
    revision = result.stdout.strip()
    if len(revision) not in (40, 64) or not re.fullmatch(r"[0-9a-f]+", revision):
        raise ExecutionError("Git did not return a full lowercase object ID")
    return revision


def ensure_clean_checkout(root: Path) -> None:
    result = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all", "--", "."],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise ExecutionError("could not verify the checkout matches its revision")
    if result.stdout.strip():
        raise ExecutionError("execution normalization requires a clean checkout")


def output_outside_checkout(root: Path, output: Path) -> Path:
    checkout = root.resolve(strict=True)
    destination = output.resolve(strict=False)
    if destination == checkout or checkout in destination.parents:
        raise ExecutionError("execution output must be outside the repository checkout")
    return destination


def resolve_report_path(root: Path, raw: Any, *, collection_root: str | None = None) -> str:
    if not isinstance(raw, str) or not raw:
        raise ExecutionError("native runner report omitted a test source path")
    if raw.startswith("file:"):
        uri = urlparse(raw)
        if uri.scheme != "file" or uri.netloc not in ("", "localhost"):
            raise ExecutionError("native runner report contains an unsupported file URI")
        candidate = Path(unquote(uri.path))
    else:
        candidate = Path(raw)
    if candidate.is_absolute():
        resolved_root = root.resolve(strict=True)
        resolved_path = candidate.resolve(strict=True)
        if not resolved_path.is_relative_to(resolved_root):
            raise ExecutionError("native runner report source escapes the workspace")
        relative = resolved_path.relative_to(resolved_root).as_posix()
    else:
        relative = safe_repo_path(raw.removeprefix("./"))
    relative = safe_repo_path(relative)
    if collection_root not in (None, ".") and not PurePosixPath(relative).is_relative_to(
        PurePosixPath(collection_root)
    ):
        relative = safe_repo_path(f"{collection_root}/{relative}")
    resolved_root = root.resolve(strict=True)
    resolved_source = (root / relative).resolve(strict=True)
    if not resolved_source.is_relative_to(resolved_root) or not resolved_source.is_file():
        raise ExecutionError(f"native runner report source is not a workspace file: {relative}")
    return resolved_source.relative_to(resolved_root).as_posix()


def integer_line(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value >= 1:
        return value
    return None


def source_location(line: int | None) -> dict[str, int] | None:
    if line is None:
        return None
    return {"start_line": line, "end_line": line}


def normalized_duration(value: Any, *, unit: str = "ms") -> int | None:
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = float(value)
        except ValueError as error:
            raise ExecutionError("native runner returned a malformed duration") from error
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
        raise ExecutionError("native runner returned an invalid duration")
    factor = 1000 if unit == "seconds" else 1
    return round(value * factor)


def vitest_status(value: Any) -> str:
    statuses = {
        "passed": "passed",
        "failed": "failed",
        "pending": "skipped",
        "todo": "skipped",
        "skipped": "skipped",
    }
    if value not in statuses:
        raise ExecutionError(f"Vitest returned unsupported assertion status {value!r}")
    return statuses[value]


def vitest_run(
    root: Path,
    report: dict[str, Any],
    *,
    scope: str,
    lane: str,
    exit_code: int,
) -> dict[str, Any]:
    test_results = report.get("testResults")
    if not isinstance(test_results, list):
        raise ExecutionError(f"Vitest report for {scope} omitted testResults")
    collection_root = PurePosixPath(scope).parent.as_posix() or "."
    tests: list[dict[str, Any]] = []
    seen: set[tuple[Any, ...]] = set()
    for file_result in test_results:
        if not isinstance(file_result, dict):
            raise ExecutionError("Vitest report contains an invalid file result")
        path = resolve_report_path(root, file_result.get("name"), collection_root=collection_root)
        project = file_result.get("displayName") or file_result.get("project")
        if project is not None and not isinstance(project, str):
            raise ExecutionError("Vitest report contains an invalid project identity")
        assertions = file_result.get("assertionResults")
        if not isinstance(assertions, list):
            raise ExecutionError("Vitest report contains an invalid assertion list")
        for assertion in assertions:
            if not isinstance(assertion, dict):
                raise ExecutionError("Vitest report contains an invalid assertion")
            title = assertion.get("title")
            ancestors = assertion.get("ancestorTitles", [])
            if not isinstance(title, str) or not title or not isinstance(ancestors, list):
                raise ExecutionError("Vitest assertion omitted its exact title or suite path")
            if not all(isinstance(part, str) for part in ancestors):
                raise ExecutionError("Vitest assertion contains an invalid suite title")
            suite = [part for part in ancestors if part]
            full_name = " > ".join([*suite, title])
            location = assertion.get("location")
            line = integer_line(location.get("line")) if isinstance(location, dict) else None
            identity_key = (path, full_name, project, line)
            if identity_key in seen:
                raise ExecutionError("Vitest report contains an ambiguous duplicate exact test identity")
            seen.add(identity_key)
            status = vitest_status(assertion.get("status"))
            tests.append(
                {
                    "path": path,
                    "name": full_name,
                    "suite": [],
                    "project": project,
                    "harness": None,
                    "location": source_location(line),
                    "status": status,
                    "attempts": 0 if status == "skipped" else 1,
                    "duration_ms": normalized_duration(assertion.get("duration")),
                }
            )
    return {
        "provider": "vitest",
        "scope": scope,
        "project": None,
        "lane": lane,
        "exit_code": exit_code,
        "tests": tests,
    }


def playwright_status(value: Any) -> str:
    statuses = {
        "passed": "passed",
        "failed": "failed",
        "skipped": "skipped",
        "timedOut": "timed_out",
        "interrupted": "interrupted",
    }
    if value not in statuses:
        raise ExecutionError(f"Playwright returned unsupported result status {value!r}")
    return statuses[value]


def playwright_run(
    root: Path,
    report: dict[str, Any],
    *,
    lane: str,
    exit_code: int,
) -> dict[str, Any]:
    raw_suites = report.get("suites")
    if not isinstance(raw_suites, list):
        raise ExecutionError("Playwright JSON report omitted its suite tree")
    tests: list[dict[str, Any]] = []
    seen: set[tuple[Any, ...]] = set()

    def walk(suites: list[Any], parents: list[str]) -> None:
        for suite_record in suites:
            if not isinstance(suite_record, dict):
                raise ExecutionError("Playwright report contains an invalid suite")
            suite_line = suite_record.get("line") or 0
            if not isinstance(suite_line, int) or isinstance(suite_line, bool):
                raise ExecutionError("Playwright report contains an invalid suite line")
            title = suite_record.get("title", "")
            if not isinstance(title, str):
                raise ExecutionError("Playwright report contains an invalid suite title")
            current = parents if suite_line == 0 else [*parents, title]
            specs = suite_record.get("specs", [])
            if not isinstance(specs, list):
                raise ExecutionError("Playwright report contains an invalid spec list")
            for spec in specs:
                if not isinstance(spec, dict):
                    raise ExecutionError("Playwright report contains an invalid spec")
                path = resolve_report_path(
                    root,
                    spec.get("path") or spec.get("file") or suite_record.get("file"),
                    collection_root="e2e",
                )
                name = spec.get("title")
                line = integer_line(spec.get("line"))
                if not isinstance(name, str) or not name:
                    raise ExecutionError("Playwright report omitted the native test title")
                if not isinstance(line, int):
                    raise ExecutionError("Playwright report omitted the native test line")
                native_tests = spec.get("tests")
                if not isinstance(native_tests, list) or not native_tests:
                    raise ExecutionError("Playwright report omitted project-specific results")
                for native in native_tests:
                    if not isinstance(native, dict):
                        raise ExecutionError("Playwright report contains an invalid project test")
                    project = native.get("projectName") or None
                    if project is not None and not isinstance(project, str):
                        raise ExecutionError("Playwright report contains an invalid project identity")
                    key = (path, tuple(current), name, project, line)
                    if key in seen:
                        raise ExecutionError("Playwright report contains an ambiguous duplicate exact test identity")
                    seen.add(key)
                    results = native.get("results", [])
                    if not isinstance(results, list):
                        raise ExecutionError("Playwright report contains an invalid attempt list")
                    statuses: list[str] = []
                    durations: list[int | None] = []
                    for result in results:
                        if not isinstance(result, dict):
                            raise ExecutionError("Playwright report contains an invalid attempt")
                        statuses.append(playwright_status(result.get("status")))
                        durations.append(normalized_duration(result.get("duration")))
                    duration = (
                        sum(item for item in durations if item is not None)
                        if durations and all(item is not None for item in durations)
                        else None
                    )
                    if not statuses:
                        unattempted = native.get("status")
                        if unattempted not in (None, "skipped"):
                            raise ExecutionError(
                                f"Playwright omitted attempts for status {unattempted!r}"
                            )
                        status = "skipped" if unattempted == "skipped" else "not_run"
                    elif statuses[-1] == "passed" and any(item != "passed" for item in statuses[:-1]):
                        status = "flaky"
                    else:
                        status = statuses[-1]
                    tests.append(
                        {
                            "path": path,
                            "name": name,
                            "suite": current,
                            "project": project,
                            "harness": None,
                            "location": source_location(line),
                            "status": status,
                            "attempts": len(statuses),
                            "duration_ms": duration,
                        }
                    )
            nested = suite_record.get("suites", [])
            if not isinstance(nested, list):
                raise ExecutionError("Playwright report contains an invalid nested suite list")
            walk(nested, current)

    walk(raw_suites, [])
    return {
        "provider": "playwright",
        "scope": "e2e/playwright.config.ts",
        "project": None,
        "lane": lane,
        "exit_code": exit_code,
        "tests": tests,
    }


def nextest_status(case: ET.Element) -> str:
    children = {child.tag.rsplit("}", 1)[-1] for child in case}
    if "skipped" in children:
        return "skipped"
    if "failure" in children or "error" in children:
        return "failed"
    retried = any(
        child.tag.rsplit("}", 1)[-1] in ("flakyFailure", "flakyError", "rerunFailure", "rerunError")
        for child in case
    )
    return "flaky" if retried else "passed"


def nextest_attempts(case: ET.Element) -> int:
    retries = sum(
        child.tag.rsplit("}", 1)[-1] in ("flakyFailure", "flakyError", "rerunFailure", "rerunError")
        for child in case
    )
    if nextest_status(case) == "skipped" and retries == 0:
        return 0
    return 1 + retries


def nextest_duration_ms(case: ET.Element) -> int | None:
    # JUnit's testcase time is the runner's reported case duration. Retry child
    # nodes show attempt evidence; summing their optional times could double count.
    return normalized_duration(case.attrib.get("time"), unit="seconds")


def nextest_run(
    report_path: Path,
    *,
    lane: str,
    exit_code: int,
) -> dict[str, Any]:
    try:
        xml_root = ET.parse(report_path).getroot()
    except (OSError, ET.ParseError) as error:
        raise ExecutionError("Nextest JUnit report is not valid XML") from error
    tests: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for suite in xml_root.iter():
        if suite.tag.rsplit("}", 1)[-1] != "testsuite":
            continue
        suite_name = suite.attrib.get("name")
        for case in suite:
            if case.tag.rsplit("}", 1)[-1] != "testcase":
                continue
            harness = case.attrib.get("classname") or suite_name
            name = case.attrib.get("name")
            if not isinstance(harness, str) or not harness or not isinstance(name, str) or not name:
                raise ExecutionError("Nextest JUnit case omitted its exact harness or test name")
            key = (harness, name)
            if key in seen:
                raise ExecutionError("Nextest JUnit has duplicate testcase names in one harness")
            seen.add(key)
            tests.append(
                {
                    "path": None,
                    "name": name,
                    "suite": [],
                    "project": None,
                    "harness": harness,
                    "location": None,
                    "status": nextest_status(case),
                    "attempts": nextest_attempts(case),
                    "duration_ms": nextest_duration_ms(case),
                }
            )
    return {
        "provider": "rust",
        "scope": "workspace",
        "project": None,
        "lane": lane,
        "exit_code": exit_code,
        "tests": tests,
    }


def libtest_run(
    report_path: Path,
    *,
    lane: str,
    harness: str,
    exit_code: int,
) -> dict[str, Any]:
    try:
        output = report_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise ExecutionError("Cargo libtest capture is not readable UTF-8") from error
    case_pattern = re.compile(r"^test (?P<name>[^\s]+) \.\.\. (?P<status>ok|FAILED|ignored)(?:,.*)?$")
    summary_pattern = re.compile(
        r"^test result: (?P<result>ok|FAILED)\. (?P<passed>[0-9]+) passed; "
        r"(?P<failed>[0-9]+) failed; (?P<ignored>[0-9]+) ignored; "
        r"(?P<measured>[0-9]+) measured; (?P<filtered>[0-9]+) filtered out; "
        r"finished in (?P<seconds>[0-9]+(?:\.[0-9]+)?)s$"
    )
    counts = {"passed": 0, "failed": 0, "ignored": 0}
    tests: list[dict[str, Any]] = []
    summaries: list[re.Match[str]] = []
    seen: set[str] = set()
    for raw_line in output.splitlines():
        line = raw_line.strip()
        match = case_pattern.fullmatch(line)
        if match:
            name = match.group("name")
            status = match.group("status")
            if name in seen:
                raise ExecutionError("Cargo libtest output contains a duplicate test identity")
            seen.add(name)
            normalized = {"ok": "passed", "FAILED": "failed", "ignored": "skipped"}[status]
            counts["ignored" if normalized == "skipped" else normalized] += 1
            tests.append(
                {
                    "path": None,
                    "name": name,
                    "suite": [],
                    "project": None,
                    "harness": harness,
                    "location": None,
                    "status": normalized,
                    "attempts": 0 if normalized == "skipped" else 1,
                    "duration_ms": None,
                }
            )
            continue
        match = summary_pattern.fullmatch(line)
        if match:
            summaries.append(match)
    if len(summaries) != 1:
        raise ExecutionError("Cargo libtest output must contain exactly one complete harness summary")
    summary = summaries[0]
    expected = {key: int(summary.group(key)) for key in counts}
    measured = int(summary.group("measured"))
    filtered = int(summary.group("filtered"))
    if measured or filtered:
        raise ExecutionError("Cargo libtest output reports measured or filtered cases")
    if counts != expected or sum(counts.values()) != len(tests):
        raise ExecutionError("Cargo libtest case lines do not reconcile with the harness summary")
    if not tests:
        raise ExecutionError("Cargo libtest output did not report any test cases")
    if (summary.group("result") == "ok") != (counts["failed"] == 0):
        raise ExecutionError("Cargo libtest result label conflicts with the case counts")
    if (exit_code == 0) != (summary.group("result") == "ok"):
        raise ExecutionError("Cargo libtest exit code conflicts with the harness summary")
    return {
        "provider": "rust",
        "scope": harness,
        "project": None,
        "lane": lane,
        "exit_code": exit_code,
        "tests": tests,
    }


def rust_static_tests(root: Path, profile_name: str) -> list[dict[str, Any]]:
    try:
        profile = native_inventory.graph_profile(root, profile_name)
        return native_inventory.static_rust_tests(profile)
    except native_inventory.InventoryError as error:
        raise ExecutionError(f"official Mitase graph Rust identities are unavailable: {error}") from error


def canonical_rust_harness(
    root: Path,
    reported_harness: str,
    static_tests: list[dict[str, Any]],
) -> str:
    direct = [test["harness"] for test in static_tests if test["harness"] == reported_harness]
    if direct:
        return reported_harness
    parts = reported_harness.split("::")
    if len(parts) != 2 or not all(parts):
        raise ExecutionError(f"Rust runner returned an unmappable harness {reported_harness!r}")
    package, target = parts
    try:
        metadata = native_inventory.cargo_metadata(root)
        manifests = native_inventory.workspace_targets(root, metadata)
    except (native_inventory.InventoryError, OSError, ValueError) as error:
        raise ExecutionError(f"cannot resolve Nextest package identity: {error}") from error
    manifest_path = manifests.get(package)
    if manifest_path is None:
        raise ExecutionError(f"Nextest package {package!r} is not one workspace package")
    relative_manifest = Path(manifest_path).resolve(strict=True).relative_to(root.resolve(strict=True)).as_posix()
    canonical = f"{relative_manifest}::{target}"
    if not any(test["harness"] == canonical for test in static_tests):
        raise ExecutionError(
            f"Nextest harness {reported_harness!r} does not resolve to official Rust target {canonical!r}"
        )
    return canonical


def join_rust_identity(
    root: Path,
    run: dict[str, Any],
    static_tests: list[dict[str, Any]],
) -> None:
    mapped: set[tuple[str, str, str, int, int]] = set()
    statuses: dict[tuple[str, str, str, int, int], str] = {}
    for test in run["tests"]:
        harness = canonical_rust_harness(root, test["harness"], static_tests)
        test["harness"] = harness
        name = test["name"]
        candidates = [
            native
            for native in static_tests
            if native["harness"] == harness
            and (name == native["name"] or name.endswith("::" + native["name"]))
        ]
        if len(candidates) != 1:
            raise ExecutionError(
                f"Rust result {harness}::{name} resolves to {len(candidates)} official native identities"
            )
        native = candidates[0]
        native_key = (
            native["path"],
            native["harness"],
            native["name"],
            native["start_line"],
            native["end_line"],
        )
        if native_key in mapped:
            raise ExecutionError("multiple Rust runner results resolve to one official native identity")
        mapped.add(native_key)
        statuses[native_key] = test["status"]
        test["name"] = native["name"]
        test["harness"] = native["harness"]
        test["path"] = native["path"]
        test["location"] = {
            "start_line": native["start_line"],
            "end_line": native["end_line"],
        }
    target_harness = run["scope"]
    expected = [
        native
        for native in static_tests
        if target_harness == "workspace" or native["harness"] == target_harness
    ]
    if not expected:
        raise ExecutionError(f"official graph contains no Rust identities for {target_harness}")
    expected_keys = {
        (
            native["path"],
            native["harness"],
            native["name"],
            native["start_line"],
            native["end_line"],
        )
        for native in expected
    }
    if mapped != expected_keys:
        raise ExecutionError(
            f"Rust runner observations cover {len(mapped)} of {len(expected_keys)} official native identities for {target_harness}"
        )
    for native in expected:
        key = (
            native["path"],
            native["harness"],
            native["name"],
            native["start_line"],
            native["end_line"],
        )
        applicability = native["applicability"]
        if applicability not in ("active", "inactive"):
            raise ExecutionError(f"official Rust identity has unknown applicability: {native['name']}")
        if (applicability == "inactive") != (statuses[key] == "skipped"):
            raise ExecutionError(
                f"Rust runner status conflicts with official applicability for {native['harness']}::{native['name']}"
            )


def libtest_harness(root: Path, package_target: str) -> str:
    parts = package_target.split("::")
    if len(parts) != 2 or not all(parts):
        raise ExecutionError("Cargo libtest report name omitted its package or target")
    package, target = parts
    try:
        metadata = native_inventory.cargo_metadata(root)
        manifests = native_inventory.workspace_targets(root, metadata)
    except (native_inventory.InventoryError, OSError, ValueError) as error:
        raise ExecutionError(f"cannot resolve Cargo libtest package identity: {error}") from error
    manifest_path = manifests.get(package)
    if manifest_path is None:
        raise ExecutionError(f"Cargo libtest package {package!r} is not one workspace package")
    relative_manifest = Path(manifest_path).resolve(strict=True).relative_to(root.resolve(strict=True)).as_posix()
    return f"{relative_manifest}::{target}"


def checker_runs(path: Path, *, lane: str) -> list[dict[str, Any]]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError) as error:
        raise ExecutionError("checker evidence is not valid UTF-8 JSONL") from error
    if not lines:
        raise ExecutionError("checker evidence JSONL is empty")
    runs: list[dict[str, Any]] = []
    for line_number, line in enumerate(lines, start=1):
        try:
            row = json.loads(line)
        except json.JSONDecodeError as error:
            raise ExecutionError(f"checker evidence line {line_number} is not JSON") from error
        if not isinstance(row, dict):
            raise ExecutionError(f"checker evidence line {line_number} must be an object")
        task = row.get("task")
        status = row.get("status")
        exit_code = row.get("exit_code")
        duration = row.get("duration")
        if not isinstance(task, str) or not task:
            raise ExecutionError(f"checker evidence line {line_number} omitted its exact task")
        if status not in ("passed", "failed"):
            raise ExecutionError(f"checker evidence line {line_number} has an invalid status")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool) or not 0 <= exit_code <= 255:
            raise ExecutionError(f"checker evidence line {line_number} has an invalid exit code")
        if (status == "passed") != (exit_code == 0):
            raise ExecutionError(f"checker evidence line {line_number} status conflicts with its exit code")
        if not isinstance(duration, int) or isinstance(duration, bool) or duration < 0:
            raise ExecutionError(f"checker evidence line {line_number} has an invalid duration")
        runs.append(
            {
                "provider": "mise",
                "scope": "mise.toml",
                "project": None,
                "lane": lane,
                "exit_code": exit_code,
                "tests": [
                    {
                        "path": "mise.toml",
                        "name": task,
                        "suite": [],
                        "project": None,
                        "harness": None,
                        "location": None,
                        "status": status,
                        "attempts": 1,
                        "duration_ms": duration,
                    }
                ],
            }
        )
    return runs


def deno_runs(
    path: Path,
    *,
    root: Path,
    lane: str,
    revision: str,
    run_id: str,
    run_attempt: int,
    profile: str,
) -> list[dict[str, Any]]:
    try:
        document = json.loads(path.read_bytes())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ExecutionError("Deno execution report is not valid JSON") from error
    if not isinstance(document, dict) or document.get("schema") != SCHEMA:
        raise ExecutionError("Deno execution report has an unsupported schema")
    expected = {
        "revision": revision,
        "run_id": run_id,
        "run_attempt": run_attempt,
        "profile": profile,
    }
    for field, value in expected.items():
        if document.get(field) != value:
            raise ExecutionError(f"Deno execution report {field} does not match the requested run")
    raw_runs = document.get("runs")
    if not isinstance(raw_runs, list) or not raw_runs:
        raise ExecutionError("Deno execution report omitted its native runner observation")
    runs: list[dict[str, Any]] = []
    for run in raw_runs:
        if not isinstance(run, dict) or run.get("provider") != "deno":
            raise ExecutionError("Deno execution report contains an invalid provider run")
        if run.get("lane") != lane:
            raise ExecutionError("Deno execution report lane does not match its evidence directory")
        scope = run.get("scope")
        exit_code = run.get("exit_code")
        tests = run.get("tests")
        project = run.get("project")
        if not isinstance(scope, str) or not scope:
            raise ExecutionError("Deno execution report omitted its exact native scope")
        if project is not None and not isinstance(project, str):
            raise ExecutionError("Deno execution report contains an invalid project identity")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool) or not 0 <= exit_code <= 255:
            raise ExecutionError("Deno execution report contains an invalid exit code")
        if not isinstance(tests, list):
            raise ExecutionError("Deno execution report contains an invalid native test list")
        seen: set[tuple[Any, ...]] = set()
        normalized_tests: list[dict[str, Any]] = []
        for test in tests:
            if not isinstance(test, dict):
                raise ExecutionError("Deno execution report contains an invalid native test")
            source = resolve_report_path(root, test.get("path"))
            name = test.get("name")
            suite = test.get("suite", [])
            status = test.get("status")
            if "attempts" not in test or "duration_ms" not in test:
                raise ExecutionError("Deno execution report omitted attempt or duration evidence")
            attempts = test.get("attempts")
            duration = test.get("duration_ms")
            location = test.get("location")
            native_project = test.get("project")
            harness = test.get("harness")
            if not isinstance(name, str) or not name or not isinstance(suite, list) or not all(
                isinstance(part, str) for part in suite
            ):
                raise ExecutionError("Deno execution report omitted its exact test identity")
            if status not in ("passed", "failed", "skipped"):
                raise ExecutionError("Deno execution report contains an invalid test status")
            if native_project is not None and not isinstance(native_project, str):
                raise ExecutionError("Deno execution report contains an invalid test project")
            if harness is not None and not isinstance(harness, str):
                raise ExecutionError("Deno execution report contains an invalid test harness")
            if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 0:
                raise ExecutionError("Deno execution report contains an invalid attempt count")
            if duration is not None and (
                not isinstance(duration, int) or isinstance(duration, bool) or duration < 0
            ):
                raise ExecutionError("Deno execution report contains an invalid duration")
            if location is not None:
                if not isinstance(location, dict):
                    raise ExecutionError("Deno execution report contains an invalid source location")
                start = integer_line(location.get("start_line"))
                end = integer_line(location.get("end_line"))
                if start is None or end is None or end < start:
                    raise ExecutionError("Deno execution report contains an invalid source span")
                location = {"start_line": start, "end_line": end}
            location_key = (
                location.get("start_line"),
                location.get("end_line"),
            ) if isinstance(location, dict) else None
            key = (source, tuple(suite), name, location_key)
            if key in seen:
                raise ExecutionError("Deno execution report contains a duplicate native identity")
            seen.add(key)
            normalized_tests.append(
                {
                    "path": source,
                    "name": name,
                    "suite": suite,
                    "project": native_project,
                    "harness": harness,
                    "location": location,
                    "status": status,
                    "attempts": attempts,
                    "duration_ms": duration,
                }
            )
        runs.append(
            {
                "provider": "deno",
                "scope": scope,
                "project": project,
                "lane": lane,
                "exit_code": exit_code,
                "tests": normalized_tests,
            }
        )
    return runs


def report_kind(path: Path) -> tuple[str, str] | None:
    if path.name == "cargo-doctest.exit-code":
        return "rust-doctest", "workspace-doctest"
    if path.name == NEXTTEST_REPORT or (path.name.startswith("nextest-") and path.suffix == ".xml"):
        return "rust-nextest", "workspace"
    libtest = re.fullmatch(r"rust-libtest-([A-Za-z0-9][A-Za-z0-9_-]*)~([A-Za-z0-9][A-Za-z0-9_-]*)\.txt", path.name)
    if libtest:
        return "rust-libtest", f"{libtest.group(1)}::{libtest.group(2)}"
    if path.name in VITEST_SCOPES:
        return "vitest", VITEST_SCOPES[path.name]
    if path.name == "deno-execution.json":
        return "deno", "deno.json"
    if path.name.startswith("playwright-") and path.suffix == ".json":
        return "playwright", "e2e/playwright.config.ts"
    if path.name in CHECKER_REPORT_NAMES or (path.name.startswith("checker-") and path.suffix == ".jsonl"):
        return "mise", "mise.toml"
    return None


def read_exit_code(path: Path) -> int:
    status_path = Path(str(path) + ".exit-code")
    try:
        value = status_path.read_text(encoding="ascii").strip()
    except OSError as error:
        raise ExecutionError(f"runner report {path.name} is missing its exit-code sidecar") from error
    if not re.fullmatch(r"0|[1-9][0-9]{0,2}", value):
        raise ExecutionError(f"runner report {path.name} has an invalid exit-code sidecar")
    exit_code = int(value)
    if exit_code > 255:
        raise ExecutionError(f"runner report {path.name} has an invalid exit code")
    return exit_code


def read_status_report(path: Path) -> int:
    try:
        value = path.read_text(encoding="ascii").strip()
    except (OSError, UnicodeDecodeError) as error:
        raise ExecutionError("runner status report is not valid ASCII") from error
    if not re.fullmatch(r"0|[1-9][0-9]{0,2}", value) or int(value) > 255:
        raise ExecutionError("runner status report contains an invalid exit code")
    return int(value)


def collect_runs(
    root: Path,
    evidence_root: Path,
    *,
    revision: str,
    run_id: str,
    run_attempt: int,
    profile: str,
) -> list[dict[str, Any]]:
    if not evidence_root.is_dir():
        raise ExecutionError("lane-scoped runner evidence directory does not exist")
    reports: list[tuple[str, Path, str, str]] = []
    for lane_dir in sorted(path for path in evidence_root.iterdir() if path.is_dir()):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", lane_dir.name):
            raise ExecutionError(f"invalid lane directory name {lane_dir.name!r}")
        for path in sorted(lane_dir.iterdir()):
            kind = report_kind(path) if path.is_file() else None
            if kind is not None:
                provider, scope = kind
                reports.append((lane_dir.name, path, provider, scope))
    if not reports:
        raise ExecutionError("no recognized native runner reports were found")

    rust_tests: list[dict[str, Any]] | None = None
    if any(provider in ("rust-nextest", "rust-libtest") for _, _, provider, _ in reports):
        rust_tests = rust_static_tests(root, profile)

    runs: list[dict[str, Any]] = []
    for lane, path, provider, scope in reports:
        if provider == "mise":
            runs.extend(checker_runs(path, lane=lane))
            continue
        if provider == "deno":
            runs.extend(
                deno_runs(
                    path,
                    root=root,
                    lane=lane,
                    revision=revision,
                    run_id=run_id,
                    run_attempt=run_attempt,
                    profile=profile,
                )
            )
            continue
        if provider == "rust-doctest":
            runs.append(
                {
                    "provider": "rust",
                    "scope": scope,
                    "project": None,
                    "lane": lane,
                    "exit_code": read_status_report(path),
                    "tests": [],
                }
            )
            continue
        exit_code = read_exit_code(path)
        if provider in ("rust-nextest", "rust-libtest"):
            if provider == "rust-nextest":
                run = nextest_run(path, lane=lane, exit_code=exit_code)
            else:
                harness = libtest_harness(root, scope)
                run = libtest_run(
                    path,
                    lane=lane,
                    harness=harness,
                    exit_code=exit_code,
                )
            if rust_tests is None:
                raise ExecutionError("Rust inventory join was not initialized")
            join_rust_identity(root, run, rust_tests)
            runs.append(run)
            continue
        try:
            report = json.loads(path.read_bytes())
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ExecutionError(f"{path.name} is not valid JSON") from error
        if not isinstance(report, dict):
            raise ExecutionError(f"{path.name} must contain a JSON object")
        if provider == "vitest":
            runs.append(
                vitest_run(root, report, scope=scope, lane=lane, exit_code=exit_code)
            )
        else:
            runs.append(playwright_run(root, report, lane=lane, exit_code=exit_code))
    return runs


def write_report(path: Path, report: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(payload)
        os.replace(temporary, path)
    except OSError as error:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise ExecutionError("could not write sanitized execution report") from error


def execution_document(
    *,
    revision: str,
    run_id: str,
    run_attempt: int,
    profile: str,
    runs: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "revision": revision,
        "run_id": run_id,
        "run_attempt": run_attempt,
        "profile": profile,
        "runs": runs,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--run-attempt", required=True, type=int)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--evidence-root", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        root = args.workspace.resolve(strict=True)
        if args.revision != git_revision(root):
            raise ExecutionError("requested revision does not match the checked-out workspace")
        if args.run_attempt < 1 or not args.run_id:
            raise ExecutionError("run ID and positive run attempt are required")
        ensure_clean_checkout(root)
        evidence_root = output_outside_checkout(root, args.evidence_root)
        output = output_outside_checkout(root, args.output)
        runs = collect_runs(
            root,
            evidence_root.resolve(strict=True),
            revision=args.revision,
            run_id=args.run_id,
            run_attempt=args.run_attempt,
            profile=args.profile,
        )
        write_report(
            output,
            execution_document(
                revision=args.revision,
                run_id=args.run_id,
                run_attempt=args.run_attempt,
                profile=args.profile,
                runs=runs,
            ),
        )
        return 0
    except (ExecutionError, OSError, ValueError, TypeError, KeyError, ET.ParseError) as error:
        print(f"runner execution normalization failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
