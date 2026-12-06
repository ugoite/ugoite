import { assertEquals, assertThrows } from "@std/assert";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { joinExecutionEvidence } from "./mitase_execution_join.ts";

const REVISION = "a".repeat(40);
const RUN_ID = "123456789";
const DENO_IDENTITY = "deno:tools/demo_test.ts::demo passes";
const CHECKER_IDENTITY = "declared:mise.toml::check::check:demo";

function nativeGraphRecord(overrides: Record<string, unknown> = {}) {
  return {
    identity: DENO_IDENTITY,
    native_test: {
      provider: "deno",
      name: "demo passes",
      suite: [],
      project: "tools/deno.json",
      harness: null,
    },
    applicability: "active",
    status: "owned",
    sources: [{
      path: "tools/demo_test.ts",
      span: { line_start: 4, line_end: 4 },
    }],
    proofs: ["REQ-DEMO"],
    ...overrides,
  };
}

function proof(identity: string) {
  return {
    proof: "PROOF-DEMO",
    boundary: { kind: "criterion", criterion: "CRIT-DEMO" },
    owners: [{ proof: "PROOF-DEMO", identity, targets: [] }],
  };
}

function baseGraph(
  options: {
    includeChecker?: boolean;
    graphStatus?: string;
    profileCompleteness?: string;
  } = {},
) {
  const owners = [proof(DENO_IDENTITY)];
  if (options.includeChecker) owners.push(proof(CHECKER_IDENTITY));
  return {
    schema_version: "mitase/cli/v2",
    operation: "report graph",
    status: options.graphStatus ?? "complete",
    data: {
      contract_version: "mitase/graph-report/v2",
      snapshot_id: REVISION,
      active_profile: "default",
      profiles: [{
        profile: "default",
        inventory: {
          completeness: options.profileCompleteness ?? "complete",
          scopes: [{
            provider: "deno",
            scope: "deno.json",
            root: "tools",
            status: "complete",
          }],
        },
        proofs: {
          obligations: [{
            source: "requirements.yaml",
            assessment: { criterion: "CRIT-DEMO", proofs: owners },
          }],
          native_tests: [nativeGraphRecord()],
        },
      }],
    },
    diagnostics: [],
  };
}

function baseInventory(
  options: {
    incomplete?: boolean;
    includeChecker?: boolean;
    profile?: string;
  } = {},
) {
  return {
    schema: "mitase/test-inventory/v2",
    snapshots: [{
      revision: REVISION,
      profile: options.profile ?? "default",
      fingerprint: `sha256:${"b".repeat(64)}`,
      collections: [{
        provider: "deno",
        scope: "deno.json",
        root: "tools",
        selection: "full",
        completeness: options.incomplete ? "partial" : "complete",
        tests: [],
      }],
      checkers: options.includeChecker
        ? [{
          provider: "mise",
          provider_version: "2026.12.6",
          inputs: [],
          checkers: [{
            manifest: "mise.toml",
            name: "check:demo",
            applicability: "active",
          }],
        }]
        : [],
    }],
  };
}

function basePlan(candidateLanes = ["native-inventory"] as string[]) {
  return {
    schemaVersion: 1,
    event: "pull_request",
    baseSha: "c".repeat(40),
    headSha: REVISION,
    fileCount: 1,
    categories: {
      docs: false,
      frontend: false,
      rust: false,
      global: false,
      cp1Acceptance: false,
    },
    scope: "scoped",
    reason: "test fixture",
    candidateLanes,
    executionMode: "selective-pr",
    jobsSkipped: false,
    runOlderCliPreservation: false,
    runDockerRustSourceBuild: false,
  };
}

function denoReport(options: {
  revision?: string;
  runId?: string;
  attempt?: number;
  lane?: string;
  status?: string;
  exitCode?: number;
  duplicate?: boolean;
} = {}) {
  const test = {
    path: "tools/demo_test.ts",
    name: "demo passes",
    suite: [],
    project: "tools/deno.json",
    harness: null,
    location: { start_line: 4, end_line: 4 },
    status: options.status ?? "passed",
    attempts: (options.status ?? "passed") === "skipped" ? 0 : 1,
    duration_ms: 1,
  };
  return {
    schema: "mitase/test-execution/v1",
    revision: options.revision ?? REVISION,
    graph_snapshot_id: REVISION,
    run_id: options.runId ?? RUN_ID,
    run_attempt: options.attempt ?? 1,
    profile: "default",
    runs: [{
      provider: "deno",
      scope: "deno.json",
      project: null,
      lane: options.lane ?? "native-inventory",
      exit_code: options.exitCode ?? ((options.status === "failed") ? 1 : 0),
      tests: options.duplicate ? [test, structuredClone(test)] : [test],
    }],
  };
}

function checkerReport() {
  return {
    schema: "mitase/test-execution/v1",
    revision: REVISION,
    graph_snapshot_id: REVISION,
    run_id: RUN_ID,
    run_attempt: 1,
    profile: "default",
    runs: [{
      provider: "mise",
      scope: "mise.toml",
      project: null,
      lane: "web",
      exit_code: 0,
      tests: [{
        path: "mise.toml",
        name: "check:demo",
        suite: [],
        project: null,
        harness: null,
        location: null,
        status: "passed",
        attempts: 1,
        duration_ms: 1,
      }],
    }],
  };
}

function config() {
  return {
    workspaceRoot: "/tmp/ugoite-execution-join-fixture",
    workflow: {
      jobs: {
        "native-inventory": {
          env: { UGOITE_MITASE_LANE: "native-inventory" },
          steps: [],
        },
        web: {
          if: "needs.impact.outputs.plan_web == 'true'",
          env: { UGOITE_MITASE_LANE: "web" },
          steps: [{ run: "mise run ci:lane:web" }],
        },
      },
    },
    mise: {
      tasks: {
        "ci:lane:web": { run: [{ task: "check:demo" }] },
        "check:demo": {
          run:
            "deno run -A tools/mitase_checker_run.ts check:demo -- deno run -A tools/demo.ts",
        },
      },
    },
    rootDeno: { tasks: {} },
    e2e: { tasks: {} },
  };
}

function input(options: {
  graph?: ReturnType<typeof baseGraph>;
  inventory?: ReturnType<typeof baseInventory>;
  plan?: ReturnType<typeof basePlan>;
  executions?: unknown[];
  expectedRunId?: string;
  expectedAttempt?: number;
} = {}) {
  return {
    graph: options.graph ?? baseGraph(),
    inventory: options.inventory ?? baseInventory(),
    plan: options.plan ?? basePlan(),
    executions: options.executions ?? [denoReport()],
    ...config(),
    expectedRunId: options.expectedRunId,
    expectedAttempt: options.expectedAttempt,
  };
}

Deno.test("joins current Deno proof owner to exact execution report", () => {
  const result = joinExecutionEvidence(input());
  assertEquals(result.status, "complete");
  assertEquals(result.graph_snapshot_id, REVISION);
  assertEquals(result.run_id, RUN_ID);
  assertEquals(result.owner_count, 1);
});

Deno.test("requires and joins every configured graph profile", () => {
  const graph = structuredClone(baseGraph());
  const secondProfile = structuredClone(graph.data.profiles[0]);
  secondProfile.profile = "secondary";
  graph.data.profiles.push(secondProfile);
  const inventory = structuredClone(baseInventory());
  const secondSnapshot = structuredClone(inventory.snapshots[0]);
  secondSnapshot.profile = "secondary";
  inventory.snapshots.push(secondSnapshot);
  const secondExecution = denoReport();
  secondExecution.profile = "secondary";
  const result = joinExecutionEvidence(input({
    graph,
    inventory,
    executions: [denoReport(), secondExecution],
  }));
  assertEquals(result.owner_count, 2);
  assertThrows(
    () =>
      joinExecutionEvidence(input({
        graph,
        inventory,
        executions: [denoReport()],
      })),
    Error,
    "no execution evidence in profile secondary",
  );
});

Deno.test("derives current hosted lane ancestry from CI and Mise configuration", async () => {
  const root = Deno.cwd();
  const [workflowText, miseText, rootDenoText, e2eText] = await Promise.all([
    Deno.readTextFile(`${root}/.github/workflows/ci.yml`),
    Deno.readTextFile(`${root}/mise.toml`),
    Deno.readTextFile(`${root}/deno.json`),
    Deno.readTextFile(`${root}/e2e/deno.json`),
  ]);
  const result = joinExecutionEvidence({
    ...input(),
    workspaceRoot: root,
    workflow: parseYaml(workflowText),
    mise: parseToml(miseText),
    rootDeno: JSON.parse(rootDenoText),
    e2e: JSON.parse(e2eText),
  });
  assertEquals(result.status, "complete");
});

Deno.test("maps exact S3 Cargo harnesses only to the isolated S3 lane", async () => {
  const root = Deno.cwd();
  const [workflowText, miseText, rootDenoText, e2eText] = await Promise.all([
    Deno.readTextFile(`${root}/.github/workflows/ci.yml`),
    Deno.readTextFile(`${root}/mise.toml`),
    Deno.readTextFile(`${root}/deno.json`),
    Deno.readTextFile(`${root}/e2e/deno.json`),
  ]);
  const harness = "crates/ugoite-storage/Cargo.toml::s3_contract";
  const rustIdentity = "rust:storage:s3-contract";
  const graph = {
    schema_version: "mitase/cli/v2",
    operation: "report graph",
    status: "complete",
    data: {
      contract_version: "mitase/graph-report/v2",
      snapshot_id: REVISION,
      active_profile: "default",
      profiles: [{
        profile: "default",
        inventory: {
          completeness: "complete",
          scopes: [{
            provider: "rust",
            scope: "Cargo.toml",
            root: "crates",
            status: "complete",
          }],
        },
        proofs: {
          obligations: [{
            source: "requirements.yaml",
            assessment: { criterion: "CRIT-S3", proofs: [proof(rustIdentity)] },
          }],
          native_tests: [{
            identity: rustIdentity,
            native_test: {
              provider: "rust",
              name: "s3_backend_satisfies_publication_contract",
              suite: [],
              project: null,
              harness,
            },
            applicability: "active",
            status: "owned",
            sources: [{
              path: "crates/ugoite-storage/tests/s3_contract.rs",
              span: { line_start: 10, line_end: 10 },
            }],
            proofs: ["PROOF-S3"],
          }],
        },
      }],
    },
    diagnostics: [],
  };
  const inventory = {
    schema: "mitase/test-inventory/v2",
    snapshots: [{
      revision: REVISION,
      profile: "default",
      fingerprint: `sha256:${"b".repeat(64)}`,
      collections: [{
        provider: "rust",
        scope: "Cargo.toml",
        root: "crates",
        completeness: "complete",
        selection: "full",
        tests: [],
      }],
      checkers: [],
    }],
  };
  const execution = (lane: string) => ({
    schema: "mitase/test-execution/v1",
    revision: REVISION,
    graph_snapshot_id: REVISION,
    run_id: RUN_ID,
    run_attempt: 1,
    profile: "default",
    runs: [{
      provider: "rust",
      scope: harness,
      project: null,
      lane,
      exit_code: 0,
      tests: [{
        path: "crates/ugoite-storage/tests/s3_contract.rs",
        name: "s3_backend_satisfies_publication_contract",
        suite: [],
        project: null,
        harness,
        location: { start_line: 10, end_line: 10 },
        status: "passed",
        attempts: 1,
        duration_ms: 10,
      }],
    }],
  });
  const shared = {
    graph,
    inventory,
    plan: basePlan(["native-inventory", "rust-test"]),
    executions: [execution("s3-shared-authorization")],
    workspaceRoot: root,
    workflow: parseYaml(workflowText),
    mise: parseToml(miseText),
    rootDeno: JSON.parse(rootDenoText),
    e2e: JSON.parse(e2eText),
  };
  const result = joinExecutionEvidence(shared);
  assertEquals(result.owner_count, 1);
  assertThrows(
    () =>
      joinExecutionEvidence({
        ...shared,
        executions: [execution("rust-test")],
      }),
    Error,
    "outside its derived lane selection",
  );
});

Deno.test("derives Playwright tag selection from the native test declaration", async () => {
  const root = Deno.cwd();
  const [workflowText, miseText, rootDenoText, e2eText] = await Promise.all([
    Deno.readTextFile(`${root}/.github/workflows/ci.yml`),
    Deno.readTextFile(`${root}/mise.toml`),
    Deno.readTextFile(`${root}/deno.json`),
    Deno.readTextFile(`${root}/e2e/deno.json`),
  ]);
  const identity =
    "playwright:e2e/smoke.test.ts::Smoke Tests::GET / returns HTML with DOCTYPE";
  const nativeRecord = {
    identity,
    native_test: {
      provider: "playwright",
      name: "GET / returns HTML with DOCTYPE",
      suite: ["Smoke Tests"],
      project: null,
      harness: null,
    },
    applicability: "active",
    status: "owned",
    sources: [{
      path: "e2e/smoke.test.ts",
      span: { line_start: 29, line_end: 29 },
    }],
    proofs: ["PROOF-SMOKE"],
  };
  const graph = {
    schema_version: "mitase/cli/v2",
    operation: "report graph",
    status: "complete",
    data: {
      contract_version: "mitase/graph-report/v2",
      snapshot_id: REVISION,
      active_profile: "default",
      profiles: [{
        profile: "default",
        inventory: {
          completeness: "complete",
          scopes: [{
            provider: "playwright",
            scope: "e2e/playwright.config.ts",
            root: "e2e",
            status: "complete",
          }],
        },
        proofs: {
          obligations: [{
            source: "requirements.yaml",
            assessment: {
              criterion: "CRIT-SMOKE",
              proofs: [{
                proof: "PROOF-SMOKE",
                boundary: { kind: "criterion", criterion: "CRIT-SMOKE" },
                owners: [{ identity, targets: [] }],
              }],
            },
          }],
          native_tests: [nativeRecord],
        },
      }],
    },
    diagnostics: [],
  };
  const inventory = {
    schema: "mitase/test-inventory/v2",
    snapshots: [{
      revision: REVISION,
      profile: "default",
      fingerprint: `sha256:${"b".repeat(64)}`,
      collections: [{
        provider: "playwright",
        scope: "e2e/playwright.config.ts",
        root: "e2e",
        completeness: "complete",
        selection: "full",
        tests: [nativeRecord],
      }],
      checkers: [],
    }],
  };
  const execution = {
    schema: "mitase/test-execution/v1",
    revision: REVISION,
    graph_snapshot_id: REVISION,
    run_id: RUN_ID,
    run_attempt: 1,
    profile: "default",
    runs: [{
      provider: "playwright",
      scope: "e2e/playwright.config.ts",
      project: null,
      lane: "smoke-mobile",
      exit_code: 0,
      tests: [{
        path: "e2e/smoke.test.ts",
        name: "GET / returns HTML with DOCTYPE",
        suite: ["Smoke Tests"],
        project: null,
        harness: null,
        location: { start_line: 29, end_line: 29 },
        status: "passed",
        attempts: 1,
        duration_ms: 1,
      }],
    }],
  };
  const result = joinExecutionEvidence({
    graph,
    inventory,
    plan: basePlan(["native-inventory", "artifacts"]),
    executions: [execution],
    workspaceRoot: root,
    workflow: parseYaml(workflowText),
    mise: parseToml(miseText),
    rootDeno: JSON.parse(rootDenoText),
    e2e: JSON.parse(e2eText),
  });
  assertEquals(result.owner_count, 1);
});

Deno.test("joins checker owners through direct CI lane task ancestry", () => {
  const result = joinExecutionEvidence(input({
    graph: baseGraph({ includeChecker: true }),
    inventory: baseInventory({ includeChecker: true }),
    plan: basePlan(["native-inventory", "web"]),
    executions: [denoReport(), checkerReport()],
  }));
  assertEquals(result.owner_count, 2);
});

Deno.test("binds every execution report to current SHA and run provenance", () => {
  assertThrows(
    () => joinExecutionEvidence(input({ plan: basePlan(["web"]) })),
    Error,
    "omitted the always-running native-inventory lane",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ revision: "d".repeat(40) })] }),
      ),
    Error,
    "revision",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({
          executions: [denoReport({ runId: "stale-run" })],
          expectedRunId: RUN_ID,
        }),
      ),
    Error,
    "run_id",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ attempt: 3 })], expectedAttempt: 2 }),
      ),
    Error,
    "run_attempt",
  );
});

Deno.test("rejects incomplete graph and inventory profiles", () => {
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ graph: baseGraph({ graphStatus: "partial" }) }),
      ),
    Error,
    "not complete",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ graph: baseGraph({ profileCompleteness: "partial" }) }),
      ),
    Error,
    "incomplete inventory",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ inventory: baseInventory({ incomplete: true }) }),
      ),
    Error,
    "incomplete collection",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ inventory: baseInventory({ profile: "other" }) }),
      ),
    Error,
    "exactly cover",
  );
});

Deno.test("rejects missing, duplicate, unknown, skipped, and failed owner events", () => {
  assertThrows(
    () => joinExecutionEvidence(input({ executions: [] })),
    Error,
    "execution evidence",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ duplicate: true })] }),
      ),
    Error,
    "duplicate same-attempt",
  );
  const unknown = denoReport();
  unknown.runs[0].tests[0].name = "unknown title";
  assertThrows(
    () => joinExecutionEvidence(input({ executions: [unknown] })),
    Error,
    "resolves to 0",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ status: "skipped" })] }),
      ),
    Error,
    "status skipped",
  );
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ status: "failed", exitCode: 1 })] }),
      ),
    Error,
    "exited 1",
  );
});

Deno.test("rejects unplanned lanes and accepts a later passing rerun as flaky history", () => {
  assertThrows(
    () =>
      joinExecutionEvidence(
        input({ executions: [denoReport({ lane: "web" })] }),
      ),
    Error,
    "unplanned CI lane",
  );
  const result = joinExecutionEvidence(input({
    executions: [
      denoReport({ attempt: 1, status: "failed", exitCode: 1 }),
      denoReport({ attempt: 2, status: "passed", exitCode: 0 }),
    ],
    expectedRunId: RUN_ID,
    expectedAttempt: 2,
  }));
  const profile = (result.profiles as Array<Record<string, unknown>>)[0];
  const owner = (profile.owners as Array<Record<string, unknown>>)[0];
  assertEquals(owner.flaky_history, true);
});

Deno.test("rejects duplicate same-attempt and stale graph snapshot evidence", () => {
  const second = denoReport();
  assertThrows(
    () => joinExecutionEvidence(input({ executions: [denoReport(), second] })),
    Error,
    "duplicate same-attempt runner report",
  );
  const staleGraphExecution = denoReport();
  staleGraphExecution.graph_snapshot_id = "e".repeat(40);
  assertThrows(
    () => joinExecutionEvidence(input({ executions: [staleGraphExecution] })),
    Error,
    "different graph snapshot",
  );
});
