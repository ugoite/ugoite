from __future__ import annotations

import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch

from tools import mitase_capture_cargo_test as cargo_capture
from tools import mitase_runner_execution as execution


class RunnerExecutionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        (self.root / "frontend").mkdir()
        (self.root / "e2e").mkdir()
        (self.root / "tools").mkdir()
        (self.root / "frontend" / "spec.test.ts").write_text("test source\n", encoding="utf-8")
        (self.root / "e2e" / "spec.test.ts").write_text("test source\n", encoding="utf-8")
        (self.root / "tools" / "sample_test.ts").write_text("Deno.test('sample', () => {});\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_vitest_uses_native_leaf_suite_path_and_location(self) -> None:
        report = {
            "testResults": [
                {
                    "name": str(self.root / "frontend" / "spec.test.ts"),
                    "assertionResults": [
                        {
                            "ancestorTitles": ["", "outer", "inner"],
                            "title": "keeps the result",
                            "status": "passed",
                            "duration": 13.4,
                            "location": {"line": 9, "column": 2},
                            "failureMessages": ["private failure detail"],
                        },
                        {
                            "ancestorTitles": ["outer"],
                            "title": "is skipped",
                            "status": "pending",
                            "duration": None,
                        },
                    ],
                }
            ]
        }

        run = execution.vitest_run(
            self.root,
            report,
            scope="frontend/vitest.config.ts",
            lane="web",
            exit_code=0,
        )

        self.assertEqual(run["provider"], "vitest")
        self.assertEqual(run["tests"][0]["path"], "frontend/spec.test.ts")
        self.assertEqual(run["tests"][0]["name"], "outer > inner > keeps the result")
        self.assertEqual(run["tests"][0]["suite"], [])
        self.assertEqual(run["tests"][0]["location"], {"start_line": 9, "end_line": 9})
        self.assertEqual(run["tests"][0]["duration_ms"], 13)
        self.assertEqual(run["tests"][1]["status"], "skipped")
        self.assertEqual(run["tests"][1]["attempts"], 0)
        self.assertNotIn("private failure detail", json.dumps(run))

    def test_playwright_preserves_suite_and_marks_success_after_retry_flaky(self) -> None:
        report = {
            "suites": [
                {
                    "title": "File suite",
                    "line": 0,
                    "specs": [],
                    "suites": [
                        {
                            "title": "Nested suite",
                            "line": 4,
                            "specs": [
                                {
                                    "file": "file:/" + str(self.root / "e2e" / "spec.test.ts").lstrip("/"),
                                    "title": "handles retry",
                                    "line": 11,
                                    "tests": [
                                        {
                                            "projectName": "",
                                            "expectedStatus": "passed",
                                            "results": [
                                                {"status": "failed", "duration": 12, "error": {"message": "secret"}},
                                                {"status": "passed", "duration": 25},
                                            ],
                                        }
                                    ],
                                }
                            ],
                            "suites": [],
                        }
                    ],
                }
            ]
        }

        run = execution.playwright_run(self.root, report, lane="browser", exit_code=0)

        self.assertEqual(run["tests"][0]["path"], "e2e/spec.test.ts")
        self.assertEqual(run["tests"][0]["suite"], ["Nested suite"])
        self.assertEqual(run["tests"][0]["status"], "flaky")
        self.assertEqual(run["tests"][0]["attempts"], 2)
        self.assertEqual(run["tests"][0]["duration_ms"], 37)
        self.assertNotIn("secret", json.dumps(run))

    def test_nextest_drops_junit_output_and_marks_retry_status(self) -> None:
        report_path = self.root / "nextest.xml"
        report_path.write_text(
            """<?xml version="1.0"?>
            <testsuites name="nextest-run">
              <testsuite name="ugoite-core::ugoite_core">
                <testcase classname="ugoite-core::ugoite_core" name="composition::passes" time="0.015">
                  <system-out>secret output</system-out>
                </testcase>
                <testcase classname="ugoite-core::ugoite_core" name="composition::flaky" time="0.030">
                  <flakyFailure time="0.010">secret failure</flakyFailure>
                </testcase>
              </testsuite>
            </testsuites>""",
            encoding="utf-8",
        )

        run = execution.nextest_run(report_path, lane="rust-test", exit_code=0)

        self.assertEqual(run["tests"][0]["harness"], "ugoite-core::ugoite_core")
        self.assertIsNone(run["tests"][0]["path"])
        self.assertIsNone(run["tests"][0]["location"])
        self.assertEqual(run["tests"][1]["status"], "flaky")
        self.assertEqual(run["tests"][1]["attempts"], 2)
        self.assertEqual(run["tests"][1]["duration_ms"], 30)
        self.assertNotIn("secret", json.dumps(run))

    def test_nextest_rejects_duplicate_case_identity_within_harness(self) -> None:
        report_path = self.root / "duplicate.xml"
        report_path.write_text(
            """<testsuites><testsuite name="pkg::target">
              <testcase classname="pkg::target" name="same" />
              <testcase classname="pkg::target" name="same" />
            </testsuite></testsuites>""",
            encoding="utf-8",
        )
        with self.assertRaisesRegex(execution.ExecutionError, "duplicate testcase"):
            execution.nextest_run(report_path, lane="rust-test", exit_code=0)

    def test_nextest_ignored_case_is_a_skip_without_an_attempt(self) -> None:
        testcase = ET.fromstring('<testcase name="ignored"><skipped /></testcase>')
        self.assertEqual(execution.nextest_status(testcase), "skipped")
        self.assertEqual(execution.nextest_attempts(testcase), 0)

    def test_missing_native_duration_stays_null(self) -> None:
        self.assertIsNone(execution.normalized_duration(None))

    def test_playwright_without_results_does_not_invent_duration(self) -> None:
        report = {
            "suites": [
                {
                    "title": "file",
                    "file": str(self.root / "e2e" / "spec.test.ts"),
                    "line": 0,
                    "specs": [
                        {
                            "file": str(self.root / "e2e" / "spec.test.ts"),
                            "title": "not started",
                            "line": 1,
                            "tests": [{"projectName": "", "results": []}],
                        }
                    ],
                    "suites": [],
                }
            ]
        }
        run = execution.playwright_run(self.root, report, lane="browser", exit_code=1)
        self.assertEqual(run["tests"][0]["status"], "not_run")
        self.assertIsNone(run["tests"][0]["duration_ms"])

    def test_playwright_native_skip_without_attempts_remains_skipped(self) -> None:
        report = {
            "suites": [
                {
                    "title": "file",
                    "file": str(self.root / "e2e" / "spec.test.ts"),
                    "line": 0,
                    "specs": [
                        {
                            "file": str(self.root / "e2e" / "spec.test.ts"),
                            "title": "ignored test",
                            "line": 1,
                            "tests": [{"projectName": "", "status": "skipped", "results": []}],
                        }
                    ],
                    "suites": [],
                }
            ]
        }
        run = execution.playwright_run(self.root, report, lane="browser", exit_code=0)
        self.assertEqual(run["tests"][0]["status"], "skipped")
        self.assertEqual(run["tests"][0]["attempts"], 0)

    def test_libtest_requires_complete_reconciled_summary_and_joins_exact_static_identity(self) -> None:
        report_path = self.root / "libtest.txt"
        report_path.write_text(
            """running 2 tests
test s3_contract::publishes_data ... ok
test s3_contract::removes_orphaned_data ... ignored, requires configured storage
test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.02s
""",
            encoding="utf-8",
        )
        harness = "crates/ugoite-storage/Cargo.toml::s3_contract"
        run = execution.libtest_run(
            report_path,
            lane="s3-storage",
            harness=harness,
            exit_code=0,
        )
        static = [
            {
                "path": "crates/ugoite-storage/tests/s3_contract.rs",
                "harness": harness,
                "name": "publishes_data",
                "start_line": 20,
                "end_line": 25,
                "applicability": "active",
                "identity": "native-1",
            },
            {
                "path": "crates/ugoite-storage/tests/s3_contract.rs",
                "harness": harness,
                "name": "removes_orphaned_data",
                "start_line": 30,
                "end_line": 35,
                "applicability": "inactive",
                "identity": "native-2",
            },
        ]
        execution.join_rust_identity(self.root, run, static)
        self.assertEqual(run["tests"][0]["path"], static[0]["path"])
        self.assertEqual(run["tests"][0]["location"], {"start_line": 20, "end_line": 25})
        self.assertEqual(run["tests"][1]["status"], "skipped")
        self.assertEqual(run["tests"][1]["attempts"], 0)
        self.assertIsNone(run["tests"][0]["duration_ms"])

    def test_libtest_fails_closed_when_case_count_is_incomplete(self) -> None:
        report_path = self.root / "incomplete-libtest.txt"
        report_path.write_text(
            """test s3_contract::one ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
""",
            encoding="utf-8",
        )
        with self.assertRaisesRegex(execution.ExecutionError, "do not reconcile"):
            execution.libtest_run(
                report_path,
                lane="s3-storage",
                harness="crates/ugoite-storage/Cargo.toml::s3_contract",
                exit_code=0,
            )

    def test_libtest_capture_derives_report_qualifier_from_exact_cargo_argv(self) -> None:
        package, target = cargo_capture.cargo_test_identity(
            ["cargo", "test", "-p", "ugoite-storage", "--test", "s3_contract", "--locked"]
        )
        self.assertEqual((package, target), ("ugoite-storage", "s3_contract"))
        with self.assertRaisesRegex(ValueError, "exactly one"):
            cargo_capture.cargo_test_identity(
                [
                    "cargo",
                    "test",
                    "-p",
                    "ugoite-storage",
                    "--test",
                    "s3_contract",
                    "--test",
                    "other",
                ]
            )
        self.assertEqual(
            execution.report_kind(Path("rust-libtest-ugoite-storage~s3_contract.txt")),
            ("rust-libtest", "ugoite-storage::s3_contract"),
        )

    def test_rust_identity_join_rejects_duplicate_native_candidates(self) -> None:
        run = {
            "tests": [
                {
                    "path": None,
                    "name": "mod::test_one",
                    "harness": "crates/ugoite-storage/Cargo.toml::s3_contract",
                }
            ]
        }
        candidate = {
            "path": "crates/ugoite-storage/tests/s3_contract.rs",
            "harness": run["tests"][0]["harness"],
            "name": "test_one",
            "start_line": 1,
            "end_line": 1,
            "identity": "same",
        }
        with self.assertRaisesRegex(execution.ExecutionError, "resolves to 2"):
            execution.join_rust_identity(
                self.root,
                run,
                [candidate, dict(candidate, start_line=2, identity="other")],
            )

    def test_nextest_package_target_harness_joins_to_official_manifest_target(self) -> None:
        manifest = self.root / "crates" / "ugoite-storage" / "Cargo.toml"
        manifest.parent.mkdir(parents=True)
        manifest.write_text('[package]\nname = "ugoite-storage"\n', encoding="utf-8")
        report_path = self.root / "nextest-package-target.xml"
        report_path.write_text(
            """<testsuites><testsuite name="ugoite-storage::s3_contract">
              <testcase classname="ugoite-storage::s3_contract" name="s3_contract::publishes_data" time="0.01" />
            </testsuite></testsuites>""",
            encoding="utf-8",
        )
        run = execution.nextest_run(report_path, lane="rust-test", exit_code=0)
        static = [
            {
                "path": "crates/ugoite-storage/tests/s3_contract.rs",
                "harness": "crates/ugoite-storage/Cargo.toml::s3_contract",
                "name": "publishes_data",
                "start_line": 4,
                "end_line": 4,
                "applicability": "active",
                "identity": "native-s3",
            }
        ]
        metadata = {
            "packages": [
                {"name": "ugoite-storage", "manifest_path": str(manifest)}
            ]
        }
        with patch.object(execution.native_inventory, "cargo_metadata", return_value=metadata):
            execution.join_rust_identity(self.root, run, static)
        self.assertEqual(run["tests"][0]["harness"], static[0]["harness"])
        self.assertEqual(run["tests"][0]["name"], static[0]["name"])
        self.assertEqual(run["tests"][0]["path"], static[0]["path"])

    def test_checker_rows_become_exact_per_task_observations(self) -> None:
        path = self.root / "checkers.jsonl"
        path.write_text(
            "\n".join(
                [
                    json.dumps({"task": "check:repo", "status": "passed", "exit_code": 0, "duration": 321}),
                    json.dumps({"task": "test:docsite", "status": "failed", "exit_code": 1, "duration": 654}),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        runs = execution.checker_runs(path, lane="web")
        self.assertEqual([run["exit_code"] for run in runs], [0, 1])
        self.assertEqual([run["tests"][0]["name"] for run in runs], ["check:repo", "test:docsite"])
        self.assertEqual([run["tests"][0]["status"] for run in runs], ["passed", "failed"])
        self.assertEqual([run["tests"][0]["duration_ms"] for run in runs], [321, 654])

    def test_deno_common_envelope_is_validated_and_sanitized(self) -> None:
        path = self.root / "deno-execution.json"
        path.write_text(
            json.dumps(
                {
                    "schema": "mitase/test-execution/v1",
                    "revision": "a" * 40,
                    "run_id": "21988410001",
                    "run_attempt": 2,
                    "profile": "default",
                    "runs": [
                        {
                            "provider": "deno",
                            "scope": "deno.json",
                            "project": None,
                            "lane": "native-inventory",
                            "exit_code": 0,
                            "tests": [
                                {
                                    "path": "tools/sample_test.ts",
                                    "name": "sample",
                                    "suite": [],
                                    "project": None,
                                    "harness": None,
                                    "location": {"start_line": 1, "end_line": 1},
                                    "status": "passed",
                                    "attempts": 1,
                                    "duration_ms": 12,
                                    "output": "private output",
                                }
                            ],
                            "command": "deno test -A",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        runs = execution.deno_runs(
            path,
            root=self.root,
            lane="native-inventory",
            revision="a" * 40,
            run_id="21988410001",
            run_attempt=2,
            profile="default",
        )
        self.assertEqual(runs[0]["tests"][0]["name"], "sample")
        self.assertNotIn("command", runs[0])
        self.assertNotIn("output", json.dumps(runs))

    def test_lane_scan_requires_exit_code_and_emits_recognized_report(self) -> None:
        lane_dir = self.root / "evidence" / "web"
        lane_dir.mkdir(parents=True)
        report_path = lane_dir / "vitest-frontend.json"
        report_path.write_text(
            json.dumps(
                {
                    "testResults": [
                        {
                            "name": str(self.root / "frontend" / "spec.test.ts"),
                            "assertionResults": [
                                {
                                    "ancestorTitles": [],
                                    "title": "renders",
                                    "status": "passed",
                                    "duration": 1,
                                }
                            ],
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        report_path.with_name(report_path.name + ".exit-code").write_text("0\n", encoding="ascii")

        runs = execution.collect_runs(
            self.root,
            self.root / "evidence",
            revision="a" * 40,
            run_id="21988410001",
            run_attempt=1,
            profile="default",
        )

        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["lane"], "web")
        self.assertEqual(runs[0]["exit_code"], 0)
        self.assertEqual(runs[0]["tests"][0]["name"], "renders")

    def test_doctest_run_records_actual_exit_without_inventing_cases(self) -> None:
        lane_dir = self.root / "evidence" / "rust-test"
        lane_dir.mkdir(parents=True)
        (lane_dir / "cargo-doctest.exit-code").write_text("1\n", encoding="ascii")

        runs = execution.collect_runs(
            self.root,
            self.root / "evidence",
            revision="a" * 40,
            run_id="21988410001",
            run_attempt=1,
            profile="default",
        )

        self.assertEqual(runs[0]["provider"], "rust")
        self.assertEqual(runs[0]["scope"], "workspace-doctest")
        self.assertEqual(runs[0]["exit_code"], 1)
        self.assertEqual(runs[0]["tests"], [])

    def test_invalid_junit_is_rejected_without_copying_parse_context(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", suffix=".xml", encoding="utf-8") as handle:
            handle.write("<testsuites><system-out>not closed")
            handle.flush()
            with self.assertRaises(execution.ExecutionError):
                execution.nextest_run(Path(handle.name), lane="rust-test", exit_code=1)

    def test_execution_envelope_preserves_revision_run_profile_and_lane_provenance(self) -> None:
        run = {
            "provider": "rust",
            "scope": "Cargo.toml",
            "project": None,
            "lane": "rust-test",
            "exit_code": 0,
            "tests": [],
        }
        document = execution.execution_document(
            revision="a" * 40,
            run_id="21988410001",
            run_attempt=2,
            profile="default",
            runs=[run],
        )
        self.assertEqual(document["schema"], "mitase/test-execution/v1")
        self.assertEqual(document["revision"], "a" * 40)
        self.assertEqual(document["run_id"], "21988410001")
        self.assertEqual(document["run_attempt"], 2)
        self.assertEqual(document["profile"], "default")
        self.assertEqual(document["runs"][0]["lane"], "rust-test")


if __name__ == "__main__":
    unittest.main()
