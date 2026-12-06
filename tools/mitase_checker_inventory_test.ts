import { assertEquals } from "@std/assert";
import { dirname } from "node:path";
import {
  buildMiseCheckerInventorySnapshot,
  collectMiseCheckerInventory,
} from "./mitase_checker_inventory.ts";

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

Deno.test("checker snapshot delegates the official fingerprint and binds one collection", async () => {
  const inventory = await collectMiseCheckerInventory(fixture, {
    providerVersion: "mise 2025.11.3 fixture",
  });
  let fingerprintInputs: Array<{ path: string; sha256: string }> | undefined;
  const snapshot = await buildMiseCheckerInventorySnapshot(
    inventory,
    "a".repeat(40),
    "default",
    (files) => {
      fingerprintInputs = files;
      return `sha256:${"a".repeat(64)}`;
    },
  );
  assertEquals(fingerprintInputs, inventory.collection.inputs);
  assertEquals(snapshot.revision, "a".repeat(40));
  assertEquals(snapshot.profile, "default");
  assertEquals(snapshot.fingerprint, `sha256:${"a".repeat(64)}`);
  assertEquals(snapshot.collections, []);
  assertEquals(snapshot.checkers, [inventory.collection]);
});

Deno.test("checker execution wrapper runs once and emits sanitized evidence", async () => {
  const evidenceFile = await Deno.makeTempFile({
    prefix: "mitase-checker-evidence-",
    suffix: ".jsonl",
  });
  const evidenceRoot = await Deno.makeTempDir({
    prefix: "mitase-checker-evidence-lanes-",
  });
  try {
    const currentPath = Deno.env.get("PATH") ?? "";
    const denoDirectory = dirname(Deno.execPath());
    const runnerPath =
      new URL("./mitase_checker_run.ts", import.meta.url).pathname;
    const runFixtureTask = (
      task: string,
      command: string,
      evidence: {
        file?: string | null;
        dir?: string;
        lane?: string;
      } = {},
    ) => {
      const env: Record<string, string> = {
        ...Deno.env.toObject(),
        PATH: `${denoDirectory}:${currentPath}`,
      };
      delete env.MITASE_CHECKER_EVIDENCE_FILE;
      if (evidence.file) env.MITASE_CHECKER_EVIDENCE_FILE = evidence.file;
      if (evidence.dir) env.UGOITE_MITASE_EVIDENCE_DIR = evidence.dir;
      if (evidence.lane) env.UGOITE_MITASE_EVIDENCE_LANE = evidence.lane;
      return new Deno.Command(Deno.execPath(), {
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
        env,
        stdout: "piped" as const,
        stderr: "piped" as const,
      }).output();
    };
    const command = await runFixtureTask("check:wrapped", "verify", {
      file: evidenceFile,
    });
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

    const failed = await runFixtureTask("check:wrapped-fail", "fail", {
      file: evidenceFile,
    });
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

    const fallback = await runFixtureTask("check:wrapped", "verify", {
      dir: evidenceRoot,
      lane: "local-ci-merge",
    });
    if (!fallback.success) {
      throw new Error(new TextDecoder().decode(fallback.stderr));
    }
    const fallbackFile = `${evidenceRoot}/local-ci-merge/checkers.jsonl`;
    const fallbackRows = (await Deno.readTextFile(fallbackFile)).trim().split(
      "\n",
    ).map((line) => JSON.parse(line) as Record<string, unknown>);
    assertEquals(fallbackRows.length, 1);
    assertEquals(fallbackRows[0].task, "check:wrapped");
    assertEquals(fallbackRows[0].status, "passed");

    const invalidLane = await runFixtureTask("check:wrapped", "verify", {
      dir: evidenceRoot,
      lane: "../escape",
    });
    assertEquals(invalidLane.success, true);
    assertEquals(
      new TextDecoder().decode(invalidLane.stderr).includes(
        "safe path segment",
      ),
      true,
    );
    assertEquals(
      await Deno.stat(`${evidenceRoot}/checkers.jsonl`).then(() => true).catch(
        () => false,
      ),
      false,
    );

    const workspacePath = await runFixtureTask("check:wrapped", "verify", {
      dir: fixture,
      lane: "local-ci-merge",
    });
    assertEquals(workspacePath.success, true);
    assertEquals(
      new TextDecoder().decode(workspacePath.stderr).includes(
        "outside the repository checkout",
      ),
      true,
    );
  } finally {
    await Deno.remove(evidenceFile);
    await Deno.remove(evidenceRoot, { recursive: true });
  }
});
