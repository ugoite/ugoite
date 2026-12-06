import { assertRejects } from "@std/assert/rejects";
import { assertDenoExecutionSucceeded } from "./mitase_deno_execution_status.ts";

const expected = {
  revision: "a".repeat(40),
  runId: "1234",
  runAttempt: 2,
  profile: "default",
  lane: "native-inventory",
};

function report(exitCode = 0): Record<string, unknown> {
  return {
    schema: "mitase/test-execution/v1",
    revision: expected.revision,
    run_id: expected.runId,
    run_attempt: expected.runAttempt,
    profile: expected.profile,
    runs: [{
      provider: "deno",
      scope: "deno.json",
      project: null,
      lane: expected.lane,
      exit_code: exitCode,
      tests: [{
        path: "tools/example_test.ts",
        name: "works",
        suite: [],
        project: "tools/deno.json",
        harness: null,
        location: { start_line: 1, end_line: 1 },
        status: "passed",
        attempts: 1,
        duration_ms: 1,
      }],
    }],
  };
}

Deno.test("Deno execution status accepts the exact successful run", () => {
  assertDenoExecutionSucceeded(report(), expected);
});

Deno.test("Deno execution status rejects runner failures", async () => {
  await assertRejects(
    async () => assertDenoExecutionSucceeded(report(1), expected),
    Error,
    "Deno Tools test runner exited with status 1",
  );
});

Deno.test("Deno execution status rejects empty reports and failed cases", async () => {
  const empty = report();
  (empty.runs as Record<string, unknown>[])[0].tests = [];
  await assertRejects(
    async () => assertDenoExecutionSucceeded(empty, expected),
    Error,
    "contains no observed native tests",
  );

  const failedCase = report();
  const tests = (failedCase.runs as Record<string, unknown>[])[0]
    .tests as Record<string, unknown>[];
  tests[0].status = "failed";
  await assertRejects(
    async () => assertDenoExecutionSucceeded(failedCase, expected),
    Error,
    "Deno execution test 1 failed",
  );

  const skippedCase = report();
  const skippedTests = (skippedCase.runs as Record<string, unknown>[])[0]
    .tests as Record<string, unknown>[];
  skippedTests[0].status = "skipped";
  await assertRejects(
    async () => assertDenoExecutionSucceeded(skippedCase, expected),
    Error,
    "Deno execution test 1 was unexpectedly skipped",
  );
});

Deno.test("Deno execution status rejects stale provenance and wrong lane", async () => {
  const stale = report() as Record<string, unknown>;
  stale.revision = "b".repeat(40);
  await assertRejects(
    async () => assertDenoExecutionSucceeded(stale, expected),
    Error,
    "revision does not match",
  );

  const wrongLane = report();
  (wrongLane.runs as Record<string, unknown>[])[0].lane = "web";
  await assertRejects(
    async () => assertDenoExecutionSucceeded(wrongLane, expected),
    Error,
    "does not match the native Tools lane",
  );
});
