import { resolve } from "node:path";

const executionSchema = "mitase/test-execution/v1";

type RecordValue = Record<string, unknown>;

export interface ExpectedDenoExecution {
  execution: string;
  revision: string;
  runId: string;
  runAttempt: number;
  profile: string;
  lane: string;
}

function object(value: unknown, label: string): RecordValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as RecordValue;
}

function parseArgs(args: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    const value = args[++index];
    if (!key?.startsWith("--") || !value || value.startsWith("--")) {
      throw new Error("invalid Deno execution status arguments");
    }
    if (result.has(key)) throw new Error(`${key} was provided more than once`);
    result.set(key.slice(2), value);
  }
  return result;
}

export function assertDenoExecutionSucceeded(
  raw: unknown,
  expected: Omit<ExpectedDenoExecution, "execution">,
): void {
  const report = object(raw, "Deno execution report");
  if (report.schema !== executionSchema) {
    throw new Error("Deno execution report has an unsupported schema");
  }
  const expectedFields: Record<string, unknown> = {
    revision: expected.revision,
    run_id: expected.runId,
    run_attempt: expected.runAttempt,
    profile: expected.profile,
  };
  for (const [key, expectedKey] of Object.entries(expectedFields)) {
    if (report[key] !== expectedKey) {
      throw new Error(`Deno execution report ${key} does not match this run`);
    }
  }
  if (!Array.isArray(report.runs) || report.runs.length !== 1) {
    throw new Error(
      "Deno execution report must contain exactly one native run",
    );
  }
  const run = object(report.runs[0], "Deno execution run");
  if (
    run.provider !== "deno" || run.scope !== "deno.json" ||
    run.project !== null || run.lane !== expected.lane
  ) {
    throw new Error(
      "Deno execution report does not match the native Tools lane",
    );
  }
  if (!Array.isArray(run.tests) || run.tests.length === 0) {
    throw new Error("Deno execution report contains no observed native tests");
  }
  for (const [index, rawTest] of run.tests.entries()) {
    const test = object(rawTest, `Deno execution test ${index + 1}`);
    if (!new Set(["passed", "failed", "skipped"]).has(String(test.status))) {
      throw new Error(`Deno execution test ${index + 1} has an unknown status`);
    }
    if (test.status === "failed") {
      throw new Error(`Deno execution test ${index + 1} failed`);
    }
    if (test.status === "skipped") {
      throw new Error(
        `Deno execution test ${index + 1} was unexpectedly skipped`,
      );
    }
  }
  if (typeof run.exit_code !== "number" || !Number.isInteger(run.exit_code)) {
    throw new Error("Deno execution report has no valid runner exit code");
  }
  if (run.exit_code !== 0) {
    throw new Error(
      `Deno Tools test runner exited with status ${run.exit_code}`,
    );
  }
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) {
    throw new Error(`--${name} is required`);
  }
  return value;
}

async function main(args: string[]): Promise<number> {
  try {
    const parsed = parseArgs(args);
    const allowed = new Set([
      "execution",
      "revision",
      "run-id",
      "run-attempt",
      "profile",
      "lane",
    ]);
    if ([...parsed.keys()].some((key) => !allowed.has(key))) {
      throw new Error("unknown Deno execution status option");
    }
    const execution = required(parsed, "execution");
    const runAttemptText = required(parsed, "run-attempt");
    if (!/^[1-9][0-9]*$/.test(runAttemptText)) {
      throw new Error("--run-attempt must be a positive integer");
    }
    assertDenoExecutionSucceeded(
      JSON.parse(await Deno.readTextFile(resolve(execution))),
      {
        revision: required(parsed, "revision"),
        runId: required(parsed, "run-id"),
        runAttempt: Number(runAttemptText),
        profile: required(parsed, "profile"),
        lane: required(parsed, "lane"),
      },
    );
    return 0;
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Deno execution status check failed",
    );
    return 1;
  }
}

if (import.meta.main) Deno.exit(await main(Deno.args));
