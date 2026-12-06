#!/usr/bin/env python3
"""Tee unchanged Cargo test stdout to an ephemeral libtest report."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import re


def outside_workspace(path: Path) -> Path:
    workspace = Path.cwd().resolve(strict=True)
    destination = path.resolve(strict=False)
    if destination == workspace or workspace in destination.parents:
        raise ValueError("Cargo evidence outputs must be outside the workspace")
    return destination


def cargo_test_identity(command: list[str]) -> tuple[str, str]:
    if len(command) < 3 or command[0] != "cargo" or command[1] != "test":
        raise ValueError("only a literal cargo test invocation can be captured")
    cargo_args = command[2:]
    if "--" in cargo_args:
        cargo_args = cargo_args[:cargo_args.index("--")]
    packages: list[str] = []
    targets: list[str] = []
    extra_target_selector = False
    index = 0
    while index < len(cargo_args):
        argument = cargo_args[index]
        if argument in ("-p", "--package"):
            index += 1
            if index >= len(cargo_args):
                raise ValueError("Cargo package selector omitted its value")
            packages.append(cargo_args[index])
        elif argument.startswith("--package="):
            packages.append(argument.split("=", 1)[1])
        elif argument.startswith("-p") and len(argument) > 2:
            packages.append(argument[2:])
        elif argument == "--test":
            index += 1
            if index >= len(cargo_args):
                raise ValueError("Cargo integration-test selector omitted its value")
            targets.append(cargo_args[index])
        elif argument.startswith("--test="):
            targets.append(argument.split("=", 1)[1])
        elif argument in ("--lib", "--bins", "--examples", "--tests", "--benches", "--all-targets") or argument in ("--bin", "--example", "--bench"):
            extra_target_selector = True
        index += 1
    if len(packages) != 1 or len(targets) != 1 or extra_target_selector:
        raise ValueError("capture requires exactly one package and one --test target selector")
    package, target = packages[0], targets[0]
    component = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
    if not component.fullmatch(package) or not component.fullmatch(target):
        raise ValueError("Cargo package and target names cannot be used as safe report qualifiers")
    return package, target


def atomic_write(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="ascii", dir=path.parent, delete=False
        ) as handle:
            temporary = Path(handle.name)
            handle.write(payload)
        os.replace(temporary, path)
    except OSError:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-dir", required=True, type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("a Cargo test command is required after --")
    try:
        evidence_dir = outside_workspace(args.evidence_dir)
        package, target = cargo_test_identity(command)
        report = evidence_dir / f"rust-libtest-{package}~{target}.txt"
        exit_code = Path(str(report) + ".exit-code")
        report.parent.mkdir(parents=True, exist_ok=True)
        with report.open("wb") as capture:
            try:
                process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=None)
            except OSError as error:
                raise ValueError(f"could not start Cargo test command: {error}") from error
            assert process.stdout is not None
            while chunk := process.stdout.read(8192):
                capture.write(chunk)
                capture.flush()
                sys.stdout.buffer.write(chunk)
                sys.stdout.buffer.flush()
            status = process.wait()
        if status < 0:
            status = 128 + -status
        atomic_write(exit_code, f"{status}\n")
        return status
    except (OSError, ValueError) as error:
        print(f"Cargo evidence capture failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
