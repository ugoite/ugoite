import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  checkerRuns,
  collectRuns,
  denoRuns,
  executionDocument,
  joinRustIdentity,
  libtestRun,
  nextestRun,
  normalizedDuration,
  playwrightRun,
  reportKind,
  resolveReportPath,
  vitestRun,
} from "./mitase_runner_execution.ts";

const REVISION = "a".repeat(40);
const RUN_ID = "123456789";

async function fixtureRoot(): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "ugoite-runner-evidence-" });
  await Deno.mkdir(`${root}/frontend`, { recursive: true });
  await Deno.mkdir(`${root}/e2e`, { recursive: true });
  await Deno.mkdir(`${root}/tools`, { recursive: true });
  await Deno.writeTextFile(`${root}/frontend/spec.test.ts`, "test source\n");
  await Deno.writeTextFile(`${root}/e2e/spec.test.ts`, "test source\n");
  await Deno.writeTextFile(
    `${root}/tools/sample_test.ts`,
    "Deno.test('sample', () => {});\n",
  );
  return root;
}

Deno.test("Vitest retains native leaf suite identity and source location", async () => {
  const root = await fixtureRoot();
  try {
    const run = await vitestRun(root, {
      testResults: [{
        name: `${root}/frontend/spec.test.ts`,
        displayName: "frontend",
        assertionResults: [
          {
            ancestorTitles: ["", "outer", "inner"],
            title: "keeps the result",
            status: "passed",
            duration: 13.4,
            location: { line: 9, column: 2 },
            failureMessages: ["private failure detail"],
          },
          {
            ancestorTitles: ["outer"],
            title: "is skipped",
            status: "pending",
            duration: null,
          },
        ],
      }],
    }, { scope: "frontend/vitest.config.ts", lane: "web", exitCode: 0 });
    assertEquals(run.provider, "vitest");
    assertEquals(run.tests[0].path, "frontend/spec.test.ts");
    assertEquals(run.tests[0].name, "outer > inner > keeps the result");
    assertEquals(run.tests[0].suite, []);
    assertEquals(run.tests[0].location, { start_line: 9, end_line: 9 });
    assertEquals(run.tests[0].duration_ms, 13);
    assertEquals(run.tests[0].project, "frontend");
    assertEquals(run.tests[1].status, "skipped");
    assertEquals(run.tests[1].attempts, 0);
    assertEquals(JSON.stringify(run).includes("private failure detail"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright preserves nested suites and marks a passing retry flaky", async () => {
  const root = await fixtureRoot();
  try {
    const report = {
      suites: [{
        title: "File suite",
        line: 0,
        specs: [],
        suites: [{
          title: "Outer suite",
          line: 1,
          specs: [{
            file: `${root}/e2e/spec.test.ts`,
            title: "keeps the retry",
            line: 12,
            tests: [{
              projectName: "chromium",
              results: [{ status: "failed", duration: 4 }, {
                status: "passed",
                duration: 8,
              }],
            }],
          }],
          suites: [],
        }],
      }],
    };
    const run = await playwrightRun(root, report, {
      lane: "browser",
      exitCode: 0,
    });
    assertEquals(run.tests[0].suite, ["Outer suite"]);
    assertEquals(run.tests[0].status, "flaky");
    assertEquals(run.tests[0].attempts, 2);
    assertEquals(run.tests[0].duration_ms, 12);
    assertEquals(run.tests[0].project, "chromium");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Playwright missing attempts remain not-run without an invented duration", async () => {
  const root = await fixtureRoot();
  try {
    const run = await playwrightRun(root, {
      suites: [{
        title: "",
        line: 0,
        file: `${root}/e2e/spec.test.ts`,
        specs: [{
          path: "spec.test.ts",
          title: "not started",
          line: 3,
          tests: [{ projectName: "chromium", results: [], status: "skipped" }],
        }],
        suites: [],
      }],
    }, { lane: "browser", exitCode: 1 });
    assertEquals(run.tests[0].status, "skipped");
    assertEquals(run.tests[0].duration_ms, null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Nextest parses retry status and rejects duplicate harness identities", () => {
  const xml =
    `<testsuites><testsuite name="suite"><testcase classname="harness" name="test_one" time="0.02"><flakyFailure/></testcase><testcase classname="harness" name="test_two" time="0.01"><skipped/></testcase></testsuite></testsuites>`;
  const run = nextestRun(xml, { lane: "rust-test", exitCode: 0 });
  assertEquals(run.provider, "rust");
  assertEquals(run.tests[0].status, "flaky");
  assertEquals(run.tests[0].attempts, 2);
  assertEquals(run.tests[0].duration_ms, 20);
  assertEquals(run.tests[1].status, "skipped");
  assertEquals(run.tests[1].attempts, 0);
  assertThrows(
    () =>
      nextestRun(
        `<testsuites><testsuite name="one"><testcase classname="h" name="same" time="0"/></testsuite><testsuite name="two"><testcase classname="h" name="same" time="0"/></testsuite></testsuites>`,
        { lane: "rust-test", exitCode: 0 },
      ),
    Error,
    "duplicate testcase",
  );
  assertThrows(
    () => nextestRun("not xml", { lane: "rust-test", exitCode: 0 }),
    Error,
    "not valid XML",
  );
});

Deno.test("Cargo libtest reconciles complete target summaries and exact selections", () => {
  const harness = "crates/ugoite-storage/Cargo.toml::s3_contract";
  const full =
    `running 2 tests\ntest s3_contract::publishes_data ... ok\ntest s3_contract::removes_orphaned_data ... ignored, requires storage\ntest result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.02s\n`;
  const run = libtestRun(full, { lane: "s3-storage", harness, exitCode: 0 });
  const staticTests = [
    {
      path: "crates/ugoite-storage/tests/s3_contract.rs",
      harness,
      name: "publishes_data",
      start_line: 20,
      end_line: 25,
      applicability: "active",
    },
    {
      path: "crates/ugoite-storage/tests/s3_contract.rs",
      harness,
      name: "removes_orphaned_data",
      start_line: 30,
      end_line: 35,
      applicability: "inactive",
    },
  ];
  joinRustIdentity(run, staticTests, new Map(), undefined);
  assertEquals(run.tests[0].path, staticTests[0].path);
  assertEquals(run.tests[0].location, { start_line: 20, end_line: 25 });
  assertEquals(run.tests[1].status, "skipped");
  assertEquals(run.tests[1].attempts, 0);
  assertEquals(run.tests[0].duration_ms, null);
  assertThrows(
    () =>
      libtestRun(
        `test s3_contract::one ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n`,
        { lane: "s3-storage", harness, exitCode: 0 },
      ),
    Error,
    "do not reconcile",
  );
});

Deno.test("ignored libtest owners can be active only for a selected exact task", () => {
  const harness =
    "crates/ugoite-iceberg/Cargo.toml::test_older_cli_knowledge_preservation";
  const selected =
    "older_cli_updates_unrelated_knowledge_without_rewriting_composition";
  const output =
    `running 1 test\ntest ${selected} ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 8 filtered out; finished in 0.03s\n`;
  const run = libtestRun(output, {
    lane: "rust-test",
    harness,
    exitCode: 0,
    selectedFilter: selected,
  });
  const staticTests = [{
    path:
      "crates/ugoite-iceberg/tests/test_older_cli_knowledge_preservation.rs",
    harness,
    name: selected,
    start_line: 57,
    end_line: 57,
    applicability: "inactive",
  }];
  joinRustIdentity(run, staticTests, new Map(), selected);
  assertEquals(run.tests[0].status, "passed");
  assertThrows(
    () => libtestRun(output, { lane: "rust-test", harness, exitCode: 0 }),
    Error,
    "filtered cases",
  );
  assertThrows(
    () => joinRustIdentity(run, staticTests, new Map(), undefined),
    Error,
    "status conflicts",
  );
});

Deno.test("checker rows become exact per-task observations", () => {
  const runs = checkerRuns(
    `${
      JSON.stringify({
        task: "check:repo",
        status: "passed",
        exit_code: 0,
        duration: 321,
      })
    }\n${
      JSON.stringify({
        task: "test:docsite",
        status: "failed",
        exit_code: 1,
        duration: 654,
      })
    }\n`,
    "rust-check",
  );
  assertEquals(runs.map((run) => run.provider), ["mise", "mise"]);
  assertEquals(runs.map((run) => run.tests[0].name), [
    "check:repo",
    "test:docsite",
  ]);
  assertEquals(runs.map((run) => run.exit_code), [0, 1]);
  assertThrows(
    () => checkerRuns("not json\n", "rust-check"),
    Error,
    "not JSON",
  );
});

Deno.test("Deno common envelope is run-bound and sanitized", async () => {
  const root = await fixtureRoot();
  try {
    const document = {
      schema: "mitase/test-execution/v1",
      revision: REVISION,
      run_id: RUN_ID,
      run_attempt: 2,
      profile: "default",
      runs: [{
        provider: "deno",
        scope: "deno.json",
        project: null,
        lane: "native-inventory",
        exit_code: 1,
        tests: [{
          path: "tools/sample_test.ts",
          name: "sample",
          suite: [],
          project: "tools/deno.json",
          harness: null,
          location: { start_line: 1, end_line: 1 },
          status: "failed",
          attempts: 1,
          duration_ms: 3,
          output: "private",
        }],
      }],
    };
    const runs = await denoRuns(document, {
      root,
      lane: "native-inventory",
      revision: REVISION,
      runId: RUN_ID,
      runAttempt: 2,
      profile: "default",
    });
    assertEquals(runs[0].tests[0].status, "failed");
    assertEquals(JSON.stringify(runs).includes("private"), false);
    await assertRejects(
      () =>
        denoRuns(document, {
          root,
          lane: "native-inventory",
          revision: REVISION,
          runId: "stale",
          runAttempt: 2,
          profile: "default",
        }),
      Error,
      "run_id",
    );
    await assertRejects(
      () => resolveReportPath(root, "../escape.ts"),
      Error,
      "invalid repository-relative path",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("lane scan requires runner exit sidecars and emits recognized reports", async () => {
  const root = await fixtureRoot();
  const evidence = await Deno.makeTempDir({ prefix: "ugoite-runner-reports-" });
  try {
    await Deno.mkdir(`${evidence}/web`, { recursive: true });
    await Deno.writeTextFile(
      `${evidence}/web/vitest-frontend.json`,
      JSON.stringify({
        testResults: [{
          name: `${root}/frontend/spec.test.ts`,
          assertionResults: [{
            ancestorTitles: [],
            title: "works",
            status: "passed",
            duration: 2,
            location: { line: 1 },
          }],
        }],
      }),
    );
    await assertRejects(
      () =>
        collectRuns({
          root,
          evidenceRoot: evidence,
          revision: REVISION,
          runId: RUN_ID,
          runAttempt: 1,
          profile: "default",
        }),
      Error,
      "exit-code sidecar",
    );
    await Deno.writeTextFile(
      `${evidence}/web/vitest-frontend.json.exit-code`,
      "0\n",
    );
    const runs = await collectRuns({
      root,
      evidenceRoot: evidence,
      revision: REVISION,
      runId: RUN_ID,
      runAttempt: 1,
      profile: "default",
    });
    assertEquals(runs.length, 1);
    assertEquals(runs[0].tests[0].name, "works");
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(evidence, { recursive: true });
  }
});

Deno.test("execution report kind and envelope preserve exact run provenance", () => {
  assertEquals(reportKind("rust-libtest-ugoite-storage~s3_contract.txt"), {
    provider: "rust-libtest",
    scope: "ugoite-storage::s3_contract",
  });
  assertEquals(reportKind("nextest.xml"), {
    provider: "rust-nextest",
    scope: "workspace",
  });
  assertEquals(reportKind("cargo-doctest.exit-code"), {
    provider: "rust-doctest",
    scope: "workspace-doctest",
  });
  assertEquals(reportKind("unrecognized.json"), null);
  assertEquals(
    executionDocument({
      revision: REVISION,
      runId: RUN_ID,
      runAttempt: 3,
      profile: "default",
      runs: [],
    }),
    {
      schema: "mitase/test-execution/v1",
      revision: REVISION,
      run_id: RUN_ID,
      run_attempt: 3,
      profile: "default",
      runs: [],
    },
  );
  assertEquals(normalizedDuration("0.02", "seconds"), 20);
  assertThrows(() => normalizedDuration(-1), Error, "invalid duration");
});
