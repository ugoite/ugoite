import { assertEquals } from "@std/assert/equals";
import { assertRejects } from "@std/assert/rejects";
import { assertThrows } from "@std/assert/throws";
import {
  assertDenoTestRunIsCollectible,
  assertDenoWorkspaceRevision,
  collectDenoToolsInventory,
  denoToolsTestPattern,
  listDenoToolsTestModules,
  parseDenoNativeEvidence,
  resolveDenoExecutionLane,
  snapshotFingerprint,
} from "./mitase_deno_inventory.ts";

const modules = ["tools/sample_test.ts"];

async function runGit(root: string, args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    args,
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${
        new TextDecoder().decode(result.stderr)
      }`,
    );
  }
  return new TextDecoder().decode(result.stdout).trim();
}

async function commitFixture(root: string): Promise<string> {
  await runGit(root, ["init", "--quiet"]);
  await runGit(root, ["add", "--all"]);
  await runGit(root, [
    "-c",
    "user.name=Mitase fixture",
    "-c",
    "user.email=mitase-fixture@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "Create Deno inventory fixture",
  ]);
  return await runGit(root, ["rev-parse", "HEAD"]);
}

Deno.test("Deno Tools collection follows the canonical Mise test selection", async () => {
  const workspace = await Deno.makeTempDir({
    prefix: "ugoite-deno-selection-test-",
  });
  try {
    await Deno.mkdir(`${workspace}/tools`);
    const mise = `deno = "2.9.8"
[tasks."test:tools"]
run = "deno test -A tools/*_test.ts"
`;
    await Deno.writeTextFile(`${workspace}/mise.toml`, mise);
    await Deno.writeTextFile(
      `${workspace}/tools/selected_test.ts`,
      'Deno.test("selected", () => {});\n',
    );
    await Deno.writeTextFile(
      `${workspace}/tools/not_selected.ts`,
      'Deno.test("not selected", () => {});\n',
    );
    await Deno.mkdir(`${workspace}/tools/nested`);
    await Deno.writeTextFile(
      `${workspace}/tools/nested/nested_test.ts`,
      'Deno.test("nested", () => {});\n',
    );

    assertEquals(denoToolsTestPattern(mise), "tools/*_test.ts");
    assertEquals(await listDenoToolsTestModules(workspace), [
      "tools/selected_test.ts",
    ]);
    await assertRejects(
      async () =>
        denoToolsTestPattern(
          mise.replace("tools/*_test.ts", "tools/selected_test.ts"),
        ),
      Error,
      "direct files under tools/",
    );
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
});

Deno.test("Deno inventory requires the exact clean Git revision", async () => {
  const workspace = await Deno.makeTempDir({
    prefix: "ugoite-deno-revision-test-",
  });
  try {
    await Deno.writeTextFile(`${workspace}/tracked.txt`, "committed\n");
    const revision = await commitFixture(workspace);
    await assertDenoWorkspaceRevision(workspace, revision);
    await assertRejects(
      () => assertDenoWorkspaceRevision(workspace, "a".repeat(40)),
      Error,
      "does not match the checked-out revision",
    );
    await Deno.writeTextFile(`${workspace}/tracked.txt`, "dirty\n");
    await assertRejects(
      () => assertDenoWorkspaceRevision(workspace, revision),
      Error,
      "requires a clean checkout",
    );
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
});

const tap = `TAP version 14
# ./tools/sample_test.ts
# Subtest: parent
    ok 1 - nested work
    1..1
ok 1 - parent
ok 2 - ignored by condition # SKIP
not ok 3 - dynamic broken
  ---
  error: expected a value
  ...
1..3
`;

const junit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="deno test" tests="4" failures="1" errors="0" time="0.005">
  <testsuite name="./tools/sample_test.ts" tests="4" disabled="1" errors="0" failures="1">
    <testcase name="parent" classname="./tools/sample_test.ts" time="0.001" line="1" col="6" />
    <testcase name="ignored by condition" classname="./tools/sample_test.ts" time="0.000" line="2" col="6"><skipped /></testcase>
    <testcase name="dynamic broken" classname="./tools/sample_test.ts" time="0.000" line="3" col="6"><failure message="expected &lt;value&gt;">body omitted</failure></testcase>
    <testcase name="parent &gt; nested work" classname="./tools/sample_test.ts" time="0.000" line="4" col="11" />
  </testsuite>
</testsuites>
`;

Deno.test("Deno inventory joins TAP steps and JUnit locations from one run", () => {
  const result = parseDenoNativeEvidence({
    expectedModules: modules,
    tap,
    junit,
  });
  assertEquals(result.completeness, "partial");
  assertEquals(result.tests, [
    {
      path: "tools/sample_test.ts",
      name: "dynamic broken",
      suite: [],
      project: "tools/deno.json",
      harness: null,
      location: { start_line: 3, end_line: 3 },
      status: "failed",
      attempts: 1,
      duration_ms: 0,
    },
    {
      path: "tools/sample_test.ts",
      name: "ignored by condition",
      suite: [],
      project: "tools/deno.json",
      harness: null,
      location: { start_line: 2, end_line: 2 },
      status: "skipped",
      attempts: 1,
      duration_ms: 0,
    },
    {
      path: "tools/sample_test.ts",
      name: "parent",
      suite: [],
      project: "tools/deno.json",
      harness: null,
      location: { start_line: 1, end_line: 1 },
      status: "passed",
      attempts: 1,
      duration_ms: 1,
    },
    {
      path: "tools/sample_test.ts",
      name: "nested work",
      suite: ["parent"],
      project: "tools/deno.json",
      harness: null,
      location: { start_line: 4, end_line: 4 },
      status: "passed",
      attempts: 1,
      duration_ms: 0,
    },
  ]);
});

Deno.test("Deno inventory rejects a selected or incomplete module set", () => {
  assertThrows(
    () =>
      parseDenoNativeEvidence({
        expectedModules: [...modules, "tools/omitted_test.ts"],
        tap,
        junit,
      }),
    Error,
    "do not cover",
  );
});

Deno.test("Deno inventory rejects TAP and JUnit identity or outcome drift", () => {
  assertThrows(
    () =>
      parseDenoNativeEvidence({
        expectedModules: modules,
        tap: tap.replace("dynamic broken", "different native name"),
        junit,
      }),
    Error,
    "different native tests",
  );
  assertThrows(
    () =>
      parseDenoNativeEvidence({
        expectedModules: modules,
        tap: tap.replace("not ok 3 - dynamic broken", "ok 3 - dynamic broken"),
        junit,
      }),
    Error,
    "statuses differ",
  );
});

Deno.test("Deno inventory rejects unsupported TAP shape and count drift", () => {
  assertThrows(
    () =>
      parseDenoNativeEvidence({
        expectedModules: modules,
        tap: tap.replace("TAP version 14", "TAP version 13"),
        junit,
      }),
    Error,
    "unsupported or missing",
  );
  assertThrows(
    () =>
      parseDenoNativeEvidence({
        expectedModules: modules,
        tap: tap.replace("1..3", "1..2"),
        junit,
      }),
    Error,
    "global plan",
  );
});

Deno.test("Deno inventory uses the Mitase path-length fingerprint encoding", async () => {
  assertEquals(
    await snapshotFingerprint([{
      path: "tools/a_test.ts",
      sha256: `sha256:${"1".repeat(64)}`,
    }]),
    "sha256:2e0244626fed617c6aecf042ef0f7d7790a7df805fd35ee3b277cb11dd73d431",
  );
});

Deno.test("Deno execution lane defaults locally and validates identifiers", () => {
  assertEquals(resolveDenoExecutionLane(), "web");
  assertEquals(
    resolveDenoExecutionLane("native-inventory"),
    "native-inventory",
  );
  assertThrows(
    () => resolveDenoExecutionLane("../native-inventory"),
    Error,
    "lane identifier",
  );
});

Deno.test("Deno execution evidence rejects repeats, retries, and focus", () => {
  assertDenoTestRunIsCollectible(
    'Deno.test(`dynamic ${"name"}`, () => {});\n' +
      'Deno.test({ name: "no retry", fn: () => {}, retry: 0, repeats: 0 });',
  );
  assertThrows(
    () =>
      assertDenoTestRunIsCollectible(
        'Deno.test({ name: "retry", fn: () => {}, retry: 1 });',
      ),
    Error,
    "overrides are unsupported",
  );
  assertThrows(
    () => assertDenoTestRunIsCollectible("Deno.test(options);"),
    Error,
    "dynamic and unverified",
  );
  assertThrows(
    () =>
      assertDenoTestRunIsCollectible('Deno.test.only("focused", () => {});'),
    Error,
    "full native inventory unavailable",
  );
  assertThrows(
    () =>
      assertDenoTestRunIsCollectible(
        'Deno.test["only"]("focused", () => {});',
      ),
    Error,
    "full native inventory unavailable",
  );
});

Deno.test("Deno collection emits v2 inventory and one-run execution evidence", async () => {
  const workspace = await Deno.makeTempDir({
    prefix: "ugoite-deno-collection-test-",
  });
  try {
    await Deno.mkdir(`${workspace}/tools`);
    await Deno.writeTextFile(
      `${workspace}/mise.toml`,
      'deno = "2.9.8"\n[tasks."test:tools"]\nrun = "deno test -A tools/*_test.ts"\n',
    );
    await Deno.writeTextFile(`${workspace}/deno.json`, "{}\n");
    await Deno.writeTextFile(
      `${workspace}/deno.lock`,
      '{"version":"5","specifiers":{},"jsr":{},"npm":{}}\n',
    );
    await Deno.writeTextFile(`${workspace}/tools/deno.json`, "{}\n");
    await Deno.writeTextFile(
      `${workspace}/tools/smoke_test.ts`,
      'Deno.test("collector fixture", () => {});\n',
    );
    const revision = await commitFixture(workspace);

    const result = await collectDenoToolsInventory({
      workspaceRoot: workspace,
      revision,
      profile: "test-profile",
      lane: "native-inventory",
    });
    assertEquals(result.inventory.schema, "mitase/test-inventory/v2");
    assertEquals(result.inventory.snapshots.length, 1);
    const snapshot = result.inventory.snapshots[0];
    assertEquals(snapshot.revision, revision);
    assertEquals(snapshot.profile, "test-profile");
    assertEquals(snapshot.collections[0].completeness, "complete");
    assertEquals(
      snapshot.collections[0].inputs.some((file) =>
        file.path === "tools/deno.json" &&
        /^sha256:[a-f0-9]{64}$/.test(file.sha256)
      ),
      true,
    );
    assertEquals(snapshot.collections[0].tests, [{
      path: "tools/smoke_test.ts",
      name: "collector fixture",
      suite: [],
      project: "tools/deno.json",
      harness: null,
      location: { start_line: 1, end_line: 1 },
      applicability: "active",
    }]);
    assertEquals(result.execution.schema, "mitase/test-execution/v1");
    assertEquals(result.execution.runs[0].lane, "native-inventory");
    assertEquals(result.execution.runs[0].exit_code, 0);
    assertEquals(
      result.execution.runs[0].tests[0].project,
      "tools/deno.json",
    );
    assertEquals(result.execution.runs[0].tests[0].status, "passed");
    assertEquals(result.execution.runs[0].tests[0].attempts, 1);
  } finally {
    await Deno.remove(workspace, { recursive: true });
  }
});
