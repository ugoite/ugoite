#!/usr/bin/env python3
"""Collect native Vitest and Playwright identities for Mitase.

Rust test registration is listed with nextest and matched against the Rust
identities already present in Mitase's graph. Rust records are deliberately
not copied into the external inventory; Mitase's native Rust provider remains
their canonical inventory.

The output is ephemeral `mitase/test-inventory/v2` JSON and must live outside
the repository checkout. The collector never executes test bodies.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote, urlparse


SCHEMA = "mitase/test-inventory/v2"
GRAPH_SCHEMA = "mitase/graph-report/v2"


class InventoryError(Exception):
    """A native listing cannot produce a trustworthy inventory snapshot."""


@dataclass(frozen=True)
class RunnerScope:
    provider: str
    scope: str
    root: str


def safe_repo_path(value: str) -> str:
    if not isinstance(value, str) or not value or "\\" in value:
        raise InventoryError(f"invalid repository-relative path: {value!r}")
    path = PurePosixPath(value)
    if path.is_absolute() or ".." in path.parts or path.as_posix() != value:
        raise InventoryError(f"invalid repository-relative path: {value!r}")
    return value


def path_key(value: str) -> tuple[str, ...]:
    return PurePosixPath(value).parts


def sha256(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def digest_file(root: Path, relative: str) -> dict[str, str]:
    relative = safe_repo_path(relative)
    canonical_root = root.resolve(strict=True)
    path = (root / relative).resolve(strict=True)
    if not path.is_relative_to(canonical_root):
        raise InventoryError(f"repository input escapes through a symlink: {relative}")
    if not path.is_file():
        raise InventoryError(f"repository input is not a file: {relative}")
    return {"path": relative, "sha256": sha256(path.read_bytes())}


def sorted_file_records(records: dict[str, str]) -> list[dict[str, str]]:
    return [
        {"path": path, "sha256": records[path]}
        for path in sorted(records, key=path_key)
    ]


def snapshot_fingerprint(collections: list[dict[str, Any]]) -> str:
    files: dict[str, str] = {}
    for collection in collections:
        for field in ("source_files", "inputs"):
            for record in collection[field]:
                path = record["path"]
                digest = record["sha256"]
                previous = files.setdefault(path, digest)
                if previous != digest:
                    raise InventoryError(f"conflicting input bytes for {path}")
    hasher = hashlib.sha256()
    for path in sorted(files, key=path_key):
        encoded_path = path.encode("utf-8")
        hasher.update(struct.pack(">Q", len(encoded_path)))
        hasher.update(encoded_path)
        hasher.update(files[path].encode("ascii"))
    return "sha256:" + hasher.hexdigest()


def run_json(
    label: str,
    command: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None = None,
) -> dict[str, Any] | list[Any]:
    try:
        result = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
    except OSError as error:
        raise InventoryError(f"could not start {label} native listing: {error}") from error
    if result.returncode != 0:
        raise InventoryError(
            f"{label} native listing failed with exit status {result.returncode}"
        )
    try:
        value = json.loads(result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InventoryError(f"{label} native listing did not return valid JSON") from error
    if not isinstance(value, (dict, list)):
        raise InventoryError(f"{label} native listing must be a JSON object or array")
    return value


def git_revision(root: Path) -> str:
    result = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        text=True,
    )
    if result.returncode != 0:
        raise InventoryError("could not read the checked-out Git revision")
    revision = result.stdout.strip()
    if len(revision) not in (40, 64) or not all(c in "0123456789abcdef" for c in revision):
        raise InventoryError("Git did not return a full lowercase object ID")
    return revision


def ensure_clean_checkout(root: Path) -> None:
    result = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all", "--", "."],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        text=True,
    )
    if result.returncode != 0:
        raise InventoryError("could not verify that the checkout matches its revision")
    if result.stdout.strip():
        raise InventoryError("inventory collection requires a clean checkout")


def validate_output_location(root: Path, output: Path) -> Path:
    resolved_root = root.resolve(strict=True)
    resolved_output = output.resolve(strict=False)
    if resolved_output == resolved_root or resolved_root in resolved_output.parents:
        raise InventoryError("inventory output must be outside the repository checkout")
    return resolved_output


def graph_profile(root: Path, requested_profile: str) -> dict[str, Any]:
    env = os.environ.copy()
    env.pop("MITASE_TEST_INVENTORY", None)
    graph = run_json(
        "Mitase graph",
        [str(root / "scripts" / "mitase"), "report", "graph", str(root)],
        cwd=root,
        env=env,
    )
    if not isinstance(graph, dict):
        raise InventoryError("Mitase graph report must be a JSON object")
    if graph.get("schema_version") != "mitase/cli/v2" or graph.get("operation") != "report graph":
        raise InventoryError("Mitase returned an unsupported graph contract")
    data = graph.get("data")
    if not isinstance(data, dict) or data.get("contract_version") != GRAPH_SCHEMA:
        raise InventoryError("Mitase graph omitted the v2 profile inventory contract")
    profiles = data.get("profiles")
    if not isinstance(profiles, list):
        raise InventoryError("Mitase graph omitted configured profile records")
    matching = [
        profile
        for profile in profiles
        if isinstance(profile, dict)
        and isinstance(profile.get("inventory"), dict)
        and profile["inventory"].get("profile") == requested_profile
    ]
    if len(matching) != 1:
        raise InventoryError(
            f"Mitase graph did not report exactly one configured profile {requested_profile!r}"
        )
    return matching[0]


def graph_scopes(profile: dict[str, Any]) -> list[RunnerScope]:
    inventory = profile.get("inventory")
    if not isinstance(inventory, dict) or not isinstance(inventory.get("scopes"), list):
        raise InventoryError("Mitase profile omitted its discovered runner scopes")
    scopes: dict[tuple[str, str, str], RunnerScope] = {}
    for entry in inventory["scopes"]:
        if not isinstance(entry, dict):
            raise InventoryError("Mitase graph contains an invalid runner scope")
        provider = entry.get("provider")
        if provider == "deno":
            continue
        if provider not in ("vitest", "playwright"):
            raise InventoryError(f"no native collector is implemented for provider {provider!r}")
        scope = safe_repo_path(entry.get("scope"))
        root = entry.get("root")
        if not isinstance(root, str):
            raise InventoryError(f"runner scope {scope} does not have a bounded root")
        root = safe_repo_path(root) if root not in ("", ".") else "."
        key = (provider, scope, root)
        scopes[key] = RunnerScope(provider, scope, root)
    return [scopes[key] for key in sorted(scopes, key=lambda key: (key[0], path_key(key[1]), path_key(key[2])))]


def package_manager_manifest(root: Path, scope: RunnerScope) -> str:
    if scope.root == ".":
        return "deno.json"
    return safe_repo_path(f"{scope.root}/deno.json")


def check_deno_task(root: Path, scope: RunnerScope, package: str) -> str:
    manifest_path = package_manager_manifest(root, scope)
    try:
        manifest = json.loads((root / manifest_path).read_bytes())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InventoryError(f"could not parse runner manifest {manifest_path}") from error
    task = manifest.get("tasks", {}).get("test")
    if not isinstance(task, str):
        raise InventoryError(f"runner manifest {manifest_path} has no test task")
    # These are the repository's configured collection entrypoints. A change
    # to the task shape requires an explicit collector update, so a different
    # task cannot silently be called a complete native scope.
    if task.split() != ["deno", "run", "-A", package, "run"]:
        raise InventoryError(f"runner task in {manifest_path} is not the expected {package} run task")
    import_specifier = manifest.get("imports", {}).get(package)
    if not isinstance(import_specifier, str) or not import_specifier.startswith("npm:"):
        raise InventoryError(f"runner manifest {manifest_path} does not pin {package}")
    lock = json.loads((root / "deno.lock").read_bytes())
    locked = lock.get("specifiers", {}).get(import_specifier)
    if not isinstance(locked, str) or not locked:
        raise InventoryError(f"deno.lock does not resolve {package} from {manifest_path}")
    version = locked.split("_", 1)[0]
    if not version or not version[0].isdigit():
        raise InventoryError(f"deno.lock has no exact version for {package}")
    return version


def check_playwright_task(root: Path, scope: RunnerScope) -> str:
    manifest_path = package_manager_manifest(root, scope)
    try:
        manifest = json.loads((root / manifest_path).read_bytes())
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InventoryError(f"could not parse runner manifest {manifest_path}") from error
    import_specifier = manifest.get("imports", {}).get("@playwright/test")
    if not isinstance(import_specifier, str) or not import_specifier.startswith("npm:"):
        raise InventoryError(f"runner manifest {manifest_path} does not pin @playwright/test")
    lock = json.loads((root / "deno.lock").read_bytes())
    locked = lock.get("specifiers", {}).get(import_specifier)
    if not isinstance(locked, str) or not locked:
        raise InventoryError(f"deno.lock does not resolve @playwright/test from {manifest_path}")
    version = locked.split("_", 1)[0]
    if not version or not version[0].isdigit():
        raise InventoryError("deno.lock has no exact version for @playwright/test")
    return version


def listing_for_scope(root: Path, scope: RunnerScope) -> tuple[str, str, dict[str, Any] | list[Any]]:
    scope_path = PurePosixPath(scope.scope)
    root_path = PurePosixPath(scope.root)
    if not scope_path.is_relative_to(root_path) or scope_path.parent != root_path:
        raise InventoryError(f"runner scope {scope.scope} is not directly under root {scope.root}")
    if scope.provider == "vitest":
        if scope_path.name != "vitest.config.ts":
            raise InventoryError(f"unsupported Vitest configuration scope {scope.scope}")
        manifest = package_manager_manifest(root, scope)
        package_version = check_deno_task(root, scope, "vitest")
        listing = run_json(
            f"Vitest {scope.root}",
            [
                "deno",
                "run",
                "-A",
                "vitest",
                "list",
                "--json",
                "--includeTaskLocation",
                "--no-allowOnly",
            ],
            cwd=root / scope.root,
        )
        return "vitest", package_version, listing
    if scope_path.name != "playwright.config.ts":
        raise InventoryError(f"unsupported Playwright configuration scope {scope.scope}")
    if scope.root != "e2e":
        raise InventoryError(f"Playwright listing is not configured for root {scope.root}")
    package_version = check_playwright_task(root, scope)
    listing = run_json(
        "Playwright",
        [
            "deno",
            "run",
            "--node-modules-dir=none",
            "-A",
            "@playwright/test",
            "test",
            "--config",
            scope_path.name,
            "--list",
            "--forbid-only",
            "--reporter=json",
        ],
        cwd=root / scope.root,
    )
    if not isinstance(listing, dict):
        raise InventoryError("Playwright listing must be a JSON object")
    return "playwright", package_version, listing


def test_record(
    *,
    root: Path,
    path: str,
    name: str,
    suite: list[str],
    project: str | None,
    harness: str | None,
    line: Any,
    applicability: str,
    collection_root: str,
    line_counts: dict[str, int],
) -> dict[str, Any]:
    path = test_record_path(root, path)
    if collection_root != "." and not PurePosixPath(path).is_relative_to(PurePosixPath(collection_root)):
        raise InventoryError(f"native test source {path} is outside collection root {collection_root}")
    if not isinstance(name, str) or not name.strip():
        raise InventoryError("native runner returned a test with an empty name")
    if not isinstance(line, int) or isinstance(line, bool) or line < 1:
        raise InventoryError(f"native runner returned an invalid source line for {path}")
    if applicability not in ("active", "inactive", "unknown"):
        raise InventoryError("native runner returned an invalid applicability value")
    if project not in (None, ""):
        raise InventoryError(
            "native project identity cannot be represented by the configured Mitase project path field"
        )
    source = root / path
    if path not in line_counts:
        try:
            line_counts[path] = len(source.read_text(encoding="utf-8").splitlines())
        except (OSError, UnicodeDecodeError) as error:
            raise InventoryError(f"could not validate native source location {path}") from error
    line_count = line_counts[path]
    if line > line_count:
        raise InventoryError(f"native source line exceeds {path} length")
    return {
        "path": path,
        "name": name,
        "suite": suite,
        "project": None,
        "harness": harness,
        "location": {"start_line": line, "end_line": line},
        "applicability": applicability,
    }


def test_record_path(root: Path, raw: Any) -> str:
    if not isinstance(raw, str) or not raw:
        raise InventoryError("native runner omitted its exact source file")
    if raw.startswith("file:"):
        uri = urlparse(raw)
        if uri.scheme != "file" or uri.netloc not in ("", "localhost"):
            raise InventoryError("native runner returned an unsupported source file URI")
        candidate = Path(unquote(uri.path))
    else:
        candidate = Path(raw)
    if candidate.is_absolute():
        workspace = root.resolve(strict=True)
        resolved = candidate.resolve(strict=True)
        if not resolved.is_relative_to(workspace):
            raise InventoryError("native runner source escapes the workspace")
        return safe_repo_path(resolved.relative_to(workspace).as_posix())
    return safe_repo_path(raw.removeprefix("./"))


def vitest_records(root: Path, scope: RunnerScope, listing: list[Any] | dict[str, Any]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    line_counts: dict[str, int] = {}
    native_records = listing if isinstance(listing, list) else listing.get("records")
    if not isinstance(native_records, list):
        raise InventoryError(f"Vitest {scope.root} output omitted native records")
    for native in native_records:
        if not isinstance(native, dict):
            raise InventoryError("Vitest output contains an invalid native record")
        native_path = native.get("file") or native.get("path")
        path = test_record_path(root, native_path)
        full_name = native.get("name")
        if not isinstance(full_name, str) or not full_name:
            raise InventoryError("Vitest output omitted its exact native fullName")
        prefix, separator, name = full_name.partition(" > ")
        if not separator:
            raise InventoryError("Vitest fullName does not include its source file")
        path_variants = {path, PurePosixPath(path).name}
        if PurePosixPath(path).is_relative_to(PurePosixPath(scope.root)):
            path_variants.add(PurePosixPath(path).relative_to(PurePosixPath(scope.root)).as_posix())
        normalized_prefix = prefix.replace("\\", "/")
        if not any(
            normalized_prefix == candidate or normalized_prefix.endswith("/" + candidate)
            for candidate in path_variants
        ):
            raise InventoryError("Vitest fullName does not bind to its native source file")
        if not name:
            raise InventoryError("Vitest fullName omitted the test name after its source file")
        records.append(
            test_record(
                root=root,
                path=path,
                name=name,
                suite=[],
                project=native.get("projectName") or native.get("project"),
                harness=None,
                line=(native.get("location", {}).get("line") if isinstance(native.get("location"), dict) else native.get("line")),
                applicability="active",
                collection_root=scope.root,
                line_counts=line_counts,
            )
        )
    return records


def playwright_records(root: Path, scope: RunnerScope, listing: dict[str, Any]) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    line_counts: dict[str, int] = {}

    def walk(suites: list[Any], parents: list[str]) -> None:
        for suite in suites:
            if not isinstance(suite, dict):
                raise InventoryError("Playwright output contains an invalid suite")
            suite_line = suite.get("line") or 0
            if not isinstance(suite_line, int):
                raise InventoryError("Playwright output contains an invalid suite line")
            current = parents if suite_line == 0 else [*parents, suite.get("title", "")]
            specs = suite.get("specs", [])
            if not isinstance(specs, list):
                raise InventoryError("Playwright output contains an invalid spec list")
            for spec in specs:
                if not isinstance(spec, dict):
                    raise InventoryError("Playwright output contains an invalid spec")
                native_tests = spec.get("tests")
                if not isinstance(native_tests, list) or len(native_tests) != 1:
                    raise InventoryError(
                        "Playwright project expansion cannot be represented as an exact project path"
                    )
                native = native_tests[0]
                if not isinstance(native, dict):
                    raise InventoryError("Playwright output contains an invalid project test")
                expected_status = native.get("expectedStatus")
                applicability = {
                    "passed": "active",
                    "skipped": "inactive",
                }.get(expected_status, "unknown")
                project_name = native.get("projectName") or ""
                records.append(
                    test_record(
                        root=root,
                        path=spec.get("path") or spec.get("file") or suite.get("file"),
                        name=spec.get("title"),
                        suite=current,
                        project=project_name or None,
                        harness=None,
                        line=spec.get("line"),
                        applicability=applicability,
                        collection_root=scope.root,
                        line_counts=line_counts,
                    )
                )
            nested = suite.get("suites", [])
            if not isinstance(nested, list):
                raise InventoryError("Playwright output contains an invalid nested suite list")
            walk(nested, current)

    suites = listing.get("suites")
    if not isinstance(suites, list):
        raise InventoryError("Playwright output omitted its native suite tree")
    walk(suites, [])
    return records


def collection_inputs(root: Path, scope: RunnerScope) -> list[dict[str, str]]:
    manifest = package_manager_manifest(root, scope)
    paths = ["deno.json", "mise.toml", manifest, "deno.lock", scope.scope]
    records = {path: digest_file(root, path)["sha256"] for path in paths}
    return sorted_file_records(records)


def validate_test_records(provider: str, scope: str, tests: list[dict[str, Any]]) -> None:
    if not tests:
        raise InventoryError(f"native {provider} collection for {scope} returned no tests")
    identity_keys = [
        (
            test["path"],
            test["name"],
            tuple(test["suite"]),
            test["project"],
            test["harness"],
            test["location"]["start_line"],
        )
        for test in tests
    ]
    if len(set(identity_keys)) != len(identity_keys):
        raise InventoryError(f"native {provider} collection contains duplicate exact identities")


def collection_for_scope(root: Path, scope: RunnerScope) -> dict[str, Any]:
    provider, package_version, listing = listing_for_scope(root, scope)
    if provider == "vitest":
        tests = vitest_records(root, scope, listing)
    elif provider == "playwright":
        tests = playwright_records(root, scope, listing)
    else:
        raise InventoryError(f"unsupported native provider {provider}")

    validate_test_records(provider, scope.scope, tests)

    source_paths = sorted({test["path"] for test in tests}, key=path_key)
    source_files = [digest_file(root, path) for path in source_paths]
    return {
        "provider": provider,
        "provider_version": package_version,
        "scope": scope.scope,
        "root": None if scope.root == "." else scope.root,
        "selection": "full",
        "completeness": "complete",
        "source_files": source_files,
        "inputs": collection_inputs(root, scope),
        "tests": tests,
    }


def cargo_metadata(root: Path) -> dict[str, Any]:
    result = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--locked", "--format-version", "1"],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if result.returncode != 0:
        raise InventoryError(f"Cargo metadata failed with exit status {result.returncode}")
    try:
        value = json.loads(result.stdout)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise InventoryError("Cargo metadata did not return valid JSON") from error
    if not isinstance(value, dict) or not isinstance(value.get("packages"), list):
        raise InventoryError("Cargo metadata omitted workspace package information")
    return value


def nextest_listing(root: Path) -> dict[str, Any]:
    listing = run_json(
        "Nextest",
        ["cargo", "nextest", "list", "--workspace", "--locked", "--message-format", "json"],
        cwd=root,
    )
    if not isinstance(listing, dict):
        raise InventoryError("Nextest listing must be a JSON object")
    return listing


def static_rust_tests(profile: dict[str, Any]) -> list[dict[str, Any]]:
    proofs = profile.get("proofs")
    tests = proofs.get("native_tests") if isinstance(proofs, dict) else None
    if not isinstance(tests, list):
        raise InventoryError("Mitase graph omitted native test identities")
    static: list[dict[str, Any]] = []
    for test in tests:
        if not isinstance(test, dict):
            continue
        native = test.get("native_test")
        if not isinstance(native, dict) or native.get("provider") != "rust":
            continue
        harness = native.get("harness")
        if not isinstance(harness, str) or not harness:
            raise InventoryError(
                "Mitase Rust inventory omitted the native Cargo harness required to reconcile Nextest"
            )
        sources = test.get("sources")
        if not isinstance(sources, list) or len(sources) != 1:
            raise InventoryError("Mitase Rust identity does not resolve to one exact source span")
        source = sources[0]
        span = source.get("span") if isinstance(source, dict) else None
        if not isinstance(source, dict) or not isinstance(span, dict):
            raise InventoryError("Mitase Rust identity omitted its source span")
        path = safe_repo_path(source.get("path"))
        start = span.get("line_start")
        end = span.get("line_end")
        if (
            not isinstance(start, int)
            or isinstance(start, bool)
            or not isinstance(end, int)
            or isinstance(end, bool)
            or start < 1
            or end < start
        ):
            raise InventoryError("Mitase Rust identity contains an invalid source span")
        name = native.get("name")
        applicability = test.get("applicability")
        if not isinstance(name, str) or not name:
            raise InventoryError("Mitase Rust identity omitted its native name")
        if applicability not in ("active", "inactive", "unknown"):
            raise InventoryError("Mitase Rust identity contains invalid applicability")
        static.append(
            {
                "path": path,
                "name": name,
                "harness": harness,
                "start_line": start,
                "end_line": end,
                "applicability": applicability,
                "identity": test.get("identity"),
            }
        )
    return static


def workspace_targets(root: Path, metadata: dict[str, Any]) -> dict[str, str]:
    packages: dict[str, list[dict[str, Any]]] = {}
    for package in metadata["packages"]:
        if not isinstance(package, dict):
            raise InventoryError("Cargo metadata contains an invalid package")
        name = package.get("name")
        manifest_path = package.get("manifest_path")
        if not isinstance(name, str) or not isinstance(manifest_path, str):
            raise InventoryError("Cargo metadata omitted package name or manifest path")
        manifest = Path(manifest_path).resolve(strict=True)
        if not manifest.is_relative_to(root.resolve(strict=True)):
            continue
        relative = manifest.relative_to(root.resolve(strict=True)).as_posix()
        packages.setdefault(name, []).append(package)
    return {name: values[0]["manifest_path"] for name, values in packages.items() if len(values) == 1}


def native_applicability(status: Any) -> str:
    if not isinstance(status, dict):
        return "unknown"
    if status.get("ignored") is True:
        return "inactive"
    filter_match = status.get("filter-match")
    filter_status = filter_match.get("status") if isinstance(filter_match, dict) else None
    if filter_status == "does-not-match":
        return "inactive"
    if status.get("ignored") is False and filter_status == "matches":
        return "active"
    return "unknown"


def names_match(nextest_name: str, static_name: str) -> bool:
    return nextest_name == static_name or nextest_name.endswith("::" + static_name)


def reconcile_nextest(
    root: Path,
    profile: dict[str, Any],
    listing: dict[str, Any],
    metadata: dict[str, Any],
) -> int:
    static = static_rust_tests(profile)
    if not static:
        return 0
    suites = listing.get("rust-suites")
    if not isinstance(suites, dict):
        raise InventoryError("Nextest listing omitted per-target Rust suites")
    package_manifests = workspace_targets(root, metadata)
    mapped_static: set[int] = set()
    mapped_native: set[tuple[str, str]] = set()
    native_count = 0
    for suite_id, suite in suites.items():
        if not isinstance(suite, dict):
            raise InventoryError("Nextest listing contains an invalid target suite")
        package_name = suite.get("package-name")
        binary_name = suite.get("binary-name")
        if not isinstance(package_name, str) or not isinstance(binary_name, str):
            raise InventoryError("Nextest suite omitted package or target identity")
        manifest_path = package_manifests.get(package_name)
        if manifest_path is None:
            raise InventoryError(
                f"Nextest package {package_name!r} does not resolve to one workspace manifest"
            )
        relative_manifest = Path(manifest_path).resolve(strict=True).relative_to(root.resolve(strict=True)).as_posix()
        expected_harness = f"{relative_manifest}::{binary_name}"
        testcases = suite.get("testcases")
        if not isinstance(testcases, dict):
            raise InventoryError("Nextest suite omitted its native test cases")
        for native_name, native_status in testcases.items():
            if not isinstance(native_name, str):
                raise InventoryError("Nextest native test name is invalid")
            if isinstance(native_status, dict) and native_status.get("kind") not in (None, "test"):
                raise InventoryError("Nextest listed a non-test case in the test inventory")
            candidates = [
                index
                for index, test in enumerate(static)
                if test["harness"] == expected_harness and names_match(native_name, test["name"])
            ]
            if len(candidates) != 1:
                raise InventoryError(
                    f"Nextest identity {suite_id}::{native_name} resolves to {len(candidates)} static Rust declarations"
                )
            index = candidates[0]
            if index in mapped_static:
                raise InventoryError("multiple Nextest identities resolve to one static Rust declaration")
            native_state = native_applicability(native_status)
            static_state = static[index]["applicability"]
            if native_state == "unknown":
                raise InventoryError(
                    f"Nextest did not establish applicability for {suite_id}::{native_name}"
                )
            if static_state != "unknown" and static_state != native_state:
                raise InventoryError(
                    f"Nextest and Mitase disagree on applicability for {suite_id}::{native_name}"
                )
            mapped_static.add(index)
            mapped_native.add((suite_id, native_name))
            native_count += 1

    test_count = listing.get("test-count")
    if not isinstance(test_count, int) or isinstance(test_count, bool) or test_count != native_count:
        raise InventoryError("Nextest listed count differs from its per-target test identities")

    missing_active = [
        test
        for index, test in enumerate(static)
        if index not in mapped_static and test["applicability"] == "active"
    ]
    if missing_active:
        sample = missing_active[0]
        raise InventoryError(
            "Mitase marks an active Rust test absent from the full Nextest listing: "
            f"{sample['path']}:{sample['start_line']}"
        )
    unresolved = [test for test in static if test["applicability"] == "unknown"]
    if unresolved:
        sample = unresolved[0]
        raise InventoryError(
            "Mitase Rust applicability remains unresolved after native Nextest listing: "
            f"{sample['path']}:{sample['start_line']}"
        )
    return native_count


def build_fragment(root: Path, revision: str, profile_id: str) -> dict[str, Any]:
    profile = graph_profile(root, profile_id)
    scopes = graph_scopes(profile)
    collections = [collection_for_scope(root, scope) for scope in scopes]

    if any(
        isinstance(test.get("native_test"), dict)
        and test["native_test"].get("provider") == "rust"
        for test in profile.get("proofs", {}).get("native_tests", [])
    ):
        metadata = cargo_metadata(root)
        listing = nextest_listing(root)
        reconcile_nextest(root, profile, listing, metadata)

    snapshot = {
        "revision": revision,
        "profile": profile_id,
        "fingerprint": snapshot_fingerprint(collections),
        "collections": collections,
        "checkers": [],
    }
    return {"schema": SCHEMA, "snapshots": [snapshot]}


def write_inventory(path: Path, inventory: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(inventory, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent, delete=False
        ) as handle:
            temporary = Path(handle.name)
            handle.write(encoded)
        os.replace(temporary, path)
    except OSError as error:
        raise InventoryError("could not write external inventory output") from error


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", required=True, type=Path)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--inventory-output", required=True, type=Path)
    arguments = parser.parse_args()
    try:
        root = arguments.workspace.resolve(strict=True)
        revision = git_revision(root)
        if arguments.revision != revision:
            raise InventoryError("requested revision does not match the checked-out workspace")
        ensure_clean_checkout(root)
        output = validate_output_location(root, arguments.inventory_output)
        inventory = build_fragment(root, revision, arguments.profile)
        write_inventory(output, inventory)
        return 0
    except (InventoryError, OSError, ValueError, TypeError, KeyError) as error:
        print(f"native inventory collection failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
