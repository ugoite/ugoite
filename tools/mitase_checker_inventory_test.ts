import { assertEquals } from "@std/assert";
import { dirname } from "node:path";
import { collectMiseCheckerInventory } from "./mitase_checker_inventory.ts";

const fixture = new URL(
  "./fixtures/mitase-checker-inventory/",
  import.meta.url,
).pathname;

Deno.test("Mise checker inventory binds direct registrations to AST symbols", async () => {
  const result = await collectMiseCheckerInventory(fixture, {
    providerVersion: "mise 2025.11.3 fixture",
  });
  const collection = result.collection;
  assertEquals(collection.provider, "mise");
  assertEquals(collection.provider_version, "mise 2025.11.3 fixture");
  assertEquals(
    collection.checkers.map((checker) => checker.name),
    ["check:command", "check:direct", "check:wrapped", "check:wrapped-fail"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.entrypoint.selector.name),
    ["verifyCheck", "main", "verifyCheck", "failCheck"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.applicability),
    ["active", "active", "active", "active"],
  );
  assertEquals(
    collection.checkers.map((checker) => checker.location),
    [
      { start_line: 6, end_line: 7 },
      { start_line: 3, end_line: 4 },
      { start_line: 9, end_line: 10 },
      { start_line: 12, end_line: 13 },
    ],
  );
  assertEquals(
    collection.inputs.map((input) => input.path),
    [
      "mise.toml",
      "tools/check.ts",
      "tools/commands.ts",
      "tools/mitase_checker_run.ts",
    ],
  );
  assertEquals(result.entrypoint_spans.map((entry) => entry.span.path), [
    "tools/commands.ts",
    "tools/check.ts",
    "tools/commands.ts",
    "tools/commands.ts",
  ]);
  assertEquals(
    result.entrypoint_spans.map(({ span }) => [
      span.start_line,
      span.end_line,
    ]),
    [[15, 19], [1, 3], [15, 19], [21, 23]],
  );
  assertEquals(
    result.orchestration.map(({ name, reason }) => [name, reason]),
    [
      ["check:composed", "composed-task"],
      ["check:source-wrapper", "source-task-wrapper"],
      ["check:wrapper", "task-wrapper"],
    ],
  );
  assertEquals(
    result.omissions.map(({ name, reason }) => [name, reason]),
    [
      ["check:bad-wrapper", "unresolved-entrypoint"],
      ["check:conditional", "conditional-task"],
      ["check:native", "unsupported-launcher"],
    ],
  );
});

Deno.test("checker execution wrapper runs once and emits sanitized evidence", async () => {
  const evidenceFile = await Deno.makeTempFile({
    prefix: "mitase-checker-evidence-",
    suffix: ".jsonl",
  });
  try {
    const currentPath = Deno.env.get("PATH") ?? "";
    const denoDirectory = dirname(Deno.execPath());
    const runnerPath =
      new URL("./mitase_checker_run.ts", import.meta.url).pathname;
    const runFixtureTask = (task: string, command: string) =>
      new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          runnerPath,
          task,
          "--",
          "deno",
          "run",
          "-A",
          "tools/commands.ts",
          command,
        ],
        cwd: fixture,
        env: {
          ...Deno.env.toObject(),
          PATH: `${denoDirectory}:${currentPath}`,
          MITASE_CHECKER_EVIDENCE_FILE: evidenceFile,
        },
        stdout: "piped" as const,
        stderr: "piped" as const,
      }).output();
    const command = await runFixtureTask("check:wrapped", "verify");
    if (!command.success) {
      throw new Error(new TextDecoder().decode(command.stderr));
    }
    const stdout = new TextDecoder().decode(command.stdout);
    if (!stdout.includes("MITASE-CHECKER-EVIDENCE ")) {
      throw new Error(
        "checker wrapper did not emit its success evidence marker",
      );
    }
    const rows = (await Deno.readTextFile(evidenceFile)).trim().split("\n").map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    assertEquals(rows.length, 1);
    const record = rows[0];
    assertEquals(
      Object.keys(record).sort(),
      ["duration", "exit_code", "status", "task"],
    );
    assertEquals(record.task, "check:wrapped");
    assertEquals(record.status, "passed");
    assertEquals(record.exit_code, 0);
    if (typeof record.duration !== "number" || record.duration < 0) {
      throw new Error(
        "checker evidence duration must be a non-negative millisecond value",
      );
    }

    const failed = await runFixtureTask("check:wrapped-fail", "fail");
    assertEquals(failed.success, false);
    assertEquals(failed.code, 1);
    const allRows = (await Deno.readTextFile(evidenceFile)).trim().split("\n")
      .map(
        (line) => JSON.parse(line) as Record<string, unknown>,
      );
    assertEquals(allRows.length, 2);
    assertEquals(allRows[1].task, "check:wrapped-fail");
    assertEquals(allRows[1].status, "failed");
    assertEquals(allRows[1].exit_code, 1);
  } finally {
    await Deno.remove(evidenceFile);
  }
});
