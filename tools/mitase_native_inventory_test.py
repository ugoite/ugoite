from __future__ import annotations

import hashlib
import json
import struct
import tempfile
import unittest
from pathlib import Path

from tools import mitase_native_inventory as inventory


class NativeInventoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        (self.root / "frontend").mkdir()
        (self.root / "e2e").mkdir()
        (self.root / "frontend" / "test.ts").write_text("line 1\nline 2\n", encoding="utf-8")
        (self.root / "e2e" / "test.ts").write_text("line 1\nline 2\n", encoding="utf-8")

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_fingerprint_uses_sorted_unique_file_records_and_u64_path_lengths(self) -> None:
        records = [
            {
                "source_files": [{"path": "frontend/z.ts", "sha256": "sha256:" + "a" * 64}],
                "inputs": [{"path": "deno.lock", "sha256": "sha256:" + "b" * 64}],
            },
            {
                "source_files": [],
                "inputs": [{"path": "frontend/z.ts", "sha256": "sha256:" + "a" * 64}],
            },
        ]
        hasher = hashlib.sha256()
        for path, digest in [("deno.lock", "sha256:" + "b" * 64), ("frontend/z.ts", "sha256:" + "a" * 64)]:
            encoded = path.encode("utf-8")
            hasher.update(struct.pack(">Q", len(encoded)))
            hasher.update(encoded)
            hasher.update(digest.encode("ascii"))
        self.assertEqual(inventory.snapshot_fingerprint(records), "sha256:" + hasher.hexdigest())

    def test_fingerprint_rejects_conflicting_digests_for_a_repeated_path(self) -> None:
        collections = [
            {"source_files": [{"path": "deno.lock", "sha256": "sha256:" + "a" * 64}], "inputs": []},
            {"source_files": [], "inputs": [{"path": "deno.lock", "sha256": "sha256:" + "b" * 64}]},
        ]
        with self.assertRaisesRegex(inventory.InventoryError, "conflicting input bytes"):
            inventory.snapshot_fingerprint(collections)

    def test_collection_rejects_empty_and_duplicate_native_identity_sets(self) -> None:
        record = {
            "path": "frontend/test.ts",
            "name": "outer > keeps identity",
            "suite": [],
            "project": None,
            "harness": None,
            "location": {"start_line": 2, "end_line": 2},
            "applicability": "active",
        }
        with self.assertRaisesRegex(inventory.InventoryError, "returned no tests"):
            inventory.validate_test_records("vitest", "frontend/vitest.config.ts", [])
        with self.assertRaisesRegex(inventory.InventoryError, "duplicate exact identities"):
            inventory.validate_test_records(
                "vitest",
                "frontend/vitest.config.ts",
                [record, dict(record)],
            )

    def test_vitest_uses_native_full_title_and_validates_source_line(self) -> None:
        scope = inventory.RunnerScope("vitest", "frontend/vitest.config.ts", "frontend")
        listing = [
            {
                "file": "frontend/test.ts",
                "name": "frontend/test.ts > outer > inner > retains identity",
                "location": {"line": 2},
            }
        ]
        records = inventory.vitest_records(self.root, scope, listing)
        self.assertEqual(records[0]["name"], "outer > inner > retains identity")
        self.assertEqual(records[0]["suite"], [])
        self.assertEqual(records[0]["location"], {"start_line": 2, "end_line": 2})
        self.assertEqual(records[0]["applicability"], "active")

    def test_playwright_keeps_nested_suite_and_skips_only_native_expected_skips(self) -> None:
        scope = inventory.RunnerScope("playwright", "e2e/playwright.config.ts", "e2e")
        listing = {
            "suites": [
                {
                    "title": "File suite",
                    "line": 0,
                    "specs": [],
                    "suites": [
                        {
                            "title": "Nested suite",
                            "line": 1,
                            "specs": [
                                {
                                    "file": "file:/" + str(self.root / "e2e" / "test.ts").lstrip("/"),
                                    "title": "visible test",
                                    "line": 2,
                                    "tests": [{"expectedStatus": "passed", "projectName": ""}],
                                },
                                {
                                    "file": "file:/" + str(self.root / "e2e" / "test.ts").lstrip("/"),
                                    "title": "static skip",
                                    "line": 2,
                                    "tests": [{"expectedStatus": "skipped", "projectName": ""}],
                                },
                            ],
                            "suites": [],
                        }
                    ],
                }
            ]
        }
        records = inventory.playwright_records(self.root, scope, listing)
        self.assertEqual(records[0]["suite"], ["Nested suite"])
        self.assertEqual(records[0]["applicability"], "active")
        self.assertEqual(records[1]["applicability"], "inactive")

    def test_playwright_project_without_repo_path_fails_closed(self) -> None:
        scope = inventory.RunnerScope("playwright", "e2e/playwright.config.ts", "e2e")
        listing = {
            "suites": [
                {
                    "title": "",
                    "line": 0,
                    "specs": [
                        {
                            "file": "file:/" + str(self.root / "e2e" / "test.ts").lstrip("/"),
                            "title": "projected test",
                            "line": 1,
                            "tests": [{"expectedStatus": "passed", "projectName": "chromium"}],
                        }
                    ],
                    "suites": [],
                }
            ]
        }
        with self.assertRaisesRegex(inventory.InventoryError, "project identity"):
            inventory.playwright_records(self.root, scope, listing)


if __name__ == "__main__":
    unittest.main()
