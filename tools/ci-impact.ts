export type ImpactCategories = {
  docs: boolean;
  frontend: boolean;
  rust: boolean;
  global: boolean;
  cp1Acceptance: boolean;
};

export type ImpactReport = {
  schemaVersion: 1;
  event: string;
  baseSha: string | null;
  headSha: string | null;
  fileCount: number | null;
  categories: ImpactCategories;
  scope: "all" | "scoped";
  reason: string;
  candidateLanes: string[];
  executionMode: "selective-pr" | "all-lanes";
  jobsSkipped: boolean;
  runOlderCliPreservation: boolean;
  runDockerRustSourceBuild: boolean;
};

const ALL_LANES = [
  "rust-check",
  "rust-test",
  "web",
  "artifacts",
  "docsite-nav",
  // The single cp1-acceptance plan flag gates the hosted fixtures/query/export
  // trio as a unit; every consumer additionally requires a successful
  // artifact build, so cp1-acceptance is never planned without artifacts.
  "cp1-acceptance",
] as const;

const ZERO_SHA = /^0{40}$/;
const SHA = /^[0-9a-f]{40}$/i;
const MAX_SELECTIVE_DIFF_FILES = 100;

function isCrateTestPath(path: string): boolean {
  return /^crates\/[^/]+\/tests\/.+/.test(path) ||
    /^crates\/.+_tests\.rs$/.test(path);
}

const OLDER_CLI_PRESERVATION_PATHS = [
  "Cargo.toml",
  "Cargo.lock",
  "crates/ugoite-core/",
  "crates/ugoite-domain/",
  "crates/ugoite-iceberg/",
  "crates/ugoite-storage/",
];

function affectsOlderCliPreservation(path: string): boolean {
  return OLDER_CLI_PRESERVATION_PATHS.some((sensitivePath) =>
    sensitivePath.endsWith("/")
      ? path.startsWith(sensitivePath)
      : path === sensitivePath
  );
}

function affectsDockerRustSourceBuild(path: string): boolean {
  return path === "Dockerfile" ||
    path === "rust-toolchain" || path === "rust-toolchain.toml" ||
    path === "Cargo.toml" || path === "Cargo.lock" ||
    path === ".dockerignore" ||
    /^crates\/.+\/(Cargo\.toml|build\.rs)$/.test(path) ||
    path === "vendor" || path.startsWith("vendor/");
}

export function classifyPaths(paths: string[]): ImpactCategories {
  const categories: ImpactCategories = {
    docs: false,
    frontend: false,
    rust: false,
    global: false,
    cp1Acceptance: false,
  };

  for (const path of paths) {
    if (
      path === "e2e/query-surfaces-measurement.test.ts" ||
      path === "scripts/measure-query-surfaces.sh" ||
      path === "scripts/measure-sql-export.sh" ||
      path === "crates/ugoite-core/src/entry_query.rs" ||
      path === "crates/ugoite-core/src/sql_query.rs" ||
      path === "crates/ugoite-iceberg/src/index.rs" ||
      path === "crates/ugoite-iceberg/src/service.rs" ||
      path === "crates/ugoite-cli/src/commands/sql.rs" ||
      path === "crates/ugoite-cli/tests/test_sql_stateless_cli.rs" ||
      path === "crates/ugoite-server/src/lib.rs" ||
      path === "frontend/src/lib/entry-query.ts" ||
      path === "frontend/src/lib/entry-query.test.ts" ||
      path === "frontend/src/lib/sql-api.ts" ||
      path === "frontend/src/routes/spaces/[space_id]/sql/[sql_id]/run.tsx" ||
      path ===
        "frontend/src/routes/spaces/[space_id]/sql/[sql_id]/run.test.tsx"
    ) {
      categories.cp1Acceptance = true;
    }

    if (
      path.startsWith(".github/") || path === "mise.toml" ||
      path === "mise.lock" || path === ".mise.toml" ||
      path === "deno.json" || path === "deno.lock" ||
      path === "rust-toolchain" || path === "rust-toolchain.toml" ||
      path.startsWith(".cargo/") || path === ".dockerignore" ||
      path === "Dockerfile" || path.startsWith("Dockerfile.") ||
      path.startsWith("scripts/") || path.startsWith("docs/architecture/") ||
      path.startsWith("docs/mitase/")
    ) {
      categories.global = true;
      continue;
    }

    if (path.startsWith("docs/") || path.startsWith("docsite/")) {
      categories.docs = true;
      continue;
    }

    if (path.startsWith("frontend/") || path.startsWith("shared/")) {
      categories.frontend = true;
      continue;
    }

    if (
      path.startsWith("crates/") || path === "Cargo.toml" ||
      path === "Cargo.lock"
    ) {
      categories.rust = true;
      continue;
    }

    // An unclassified path makes the lane plan conservative.
    categories.global = true;
  }

  return categories;
}

function allCategories(): ImpactCategories {
  return {
    docs: true,
    frontend: true,
    rust: true,
    global: true,
    cp1Acceptance: true,
  };
}

export function makeImpactReport(input: {
  event: string;
  baseSha?: string;
  headSha?: string;
  paths?: string[];
  diffError?: string;
}): ImpactReport {
  const { event, baseSha, headSha, paths, diffError } = input;
  let reason = "changes classified";
  let categories = paths ? classifyPaths(paths) : allCategories();
  const fileCount: number | null = paths?.length ?? null;
  let scope: ImpactReport["scope"] = "scoped";

  if (event === "merge_group") {
    reason = "merge-group validation always covers every lane";
    categories = allCategories();
    scope = "all";
  } else if (diffError) {
    reason = "diff unavailable; conservative all-lanes fallback";
    categories = allCategories();
    scope = "all";
  } else if (!baseSha || !headSha || !SHA.test(baseSha) || !SHA.test(headSha)) {
    reason = "base or head SHA is missing or invalid";
    categories = allCategories();
    scope = "all";
  } else if (ZERO_SHA.test(baseSha)) {
    reason = "base SHA is the all-zero sentinel";
    categories = allCategories();
    scope = "all";
  } else if (event !== "pull_request" && event !== "push") {
    reason = `unsupported event: ${event || "unknown"}`;
    categories = allCategories();
    scope = "all";
  } else if (!paths) {
    reason = "changed paths are unavailable";
    categories = allCategories();
    scope = "all";
  } else if (paths.length > MAX_SELECTIVE_DIFF_FILES) {
    reason = `diff exceeds ${MAX_SELECTIVE_DIFF_FILES} files`;
    categories = allCategories();
    scope = "all";
  } else if (categories.global) {
    reason = "global or unclassified path requires all lanes";
    scope = "all";
  } else if (!categories.docs && !categories.frontend && !categories.rust) {
    reason = "empty diff requires all lanes";
    categories = allCategories();
    scope = "all";
  }

  const candidateLanes = new Set<string>();
  if (scope !== "all" && event === "pull_request") {
    if (categories.docs) {
      candidateLanes.add("docsite-nav");
      candidateLanes.add("web");
    }
    if (categories.frontend) {
      candidateLanes.add("web");
      candidateLanes.add("artifacts");
    }
    if (categories.rust) {
      const testOnlyRust = !categories.cp1Acceptance && paths !== undefined &&
        paths.length > 0 &&
        paths.every(isCrateTestPath);
      const rustLanes = testOnlyRust
        ? ["rust-check", "rust-test"]
        : ["rust-check", "rust-test", "web", "artifacts"];
      for (const lane of rustLanes) {
        candidateLanes.add(lane);
      }
    }
    if (categories.cp1Acceptance) {
      candidateLanes.add("artifacts");
      candidateLanes.add("cp1-acceptance");
    }
  }

  // Main pushes must retain the artifact lane for the docsite Pages payload and
  // its source manifest. Other non-PR events also stay on the full gate.
  if (event !== "pull_request" || scope === "all") {
    scope = "all";
    if (event === "push") {
      reason = "main pushes retain every lane and publish verified artifacts";
    }
    for (const lane of ALL_LANES) candidateLanes.add(lane);
  }

  const plannedLanes = [...candidateLanes];
  const jobsSkipped = plannedLanes.length < ALL_LANES.length;
  const canSkipOlderCliPreservation = event === "pull_request" &&
    scope === "scoped" && paths !== undefined &&
    !paths.some(affectsOlderCliPreservation);
  const dockerDiffIsCertain =
    (event === "pull_request" || event === "merge_group" || event === "push") &&
    paths !== undefined && paths.length > 0 && !diffError &&
    Boolean(baseSha && headSha && SHA.test(baseSha) && SHA.test(headSha)) &&
    !ZERO_SHA.test(baseSha ?? "") && !ZERO_SHA.test(headSha ?? "");
  const runDockerRustSourceBuild = !dockerDiffIsCertain ||
    paths.some(affectsDockerRustSourceBuild);

  return {
    schemaVersion: 1,
    event,
    baseSha: baseSha ?? null,
    headSha: headSha ?? null,
    fileCount,
    categories,
    scope,
    reason,
    candidateLanes: plannedLanes.sort(),
    executionMode: jobsSkipped ? "selective-pr" : "all-lanes",
    jobsSkipped,
    runOlderCliPreservation: !canSkipOlderCliPreservation,
    runDockerRustSourceBuild,
  };
}

function parseArgs(args: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!key?.startsWith("--")) continue;
    const value = args[index + 1];
    if (value && !value.startsWith("--")) {
      values[key.slice(2)] = value;
      index++;
    }
  }
  return values;
}

async function changedPaths(
  baseSha: string,
  headSha: string,
): Promise<string[]> {
  const output = await new Deno.Command("git", {
    args: [
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      baseSha,
      headSha,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success) {
    const stderr = new TextDecoder().decode(output.stderr).trim();
    throw new Error(stderr || `git diff exited with ${output.code}`);
  }
  return new TextDecoder().decode(output.stdout).split("\0").filter(Boolean);
}

async function resolveCommit(reference: string): Promise<string> {
  const output = await new Deno.Command("git", {
    args: [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${reference}^{commit}`,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success) {
    const stderr = new TextDecoder().decode(output.stderr).trim();
    throw new Error(stderr || `git rev-parse exited with ${output.code}`);
  }
  return new TextDecoder().decode(output.stdout).trim();
}

/** GitHub rejects step summaries over 1 MiB; stay below it with margin. */
export const MAX_STEP_SUMMARY_BYTES = 900_000;

const SUMMARY_TRUNCATION_NOTE =
  "\n\n_Summary truncated to fit GitHub's 1 MiB step-summary limit; the full report is uploaded as the `ci-impact-report` workflow artifact._\n";

export function summaryMarkdown(report: ImpactReport): string {
  const rendered = markdown(report);
  const encoder = new TextEncoder();
  // Reserve one byte for the trailing newline the caller appends.
  const usable = MAX_STEP_SUMMARY_BYTES - 1;
  if (encoder.encode(rendered).byteLength <= usable) {
    return rendered;
  }
  const budget = usable - encoder.encode(SUMMARY_TRUNCATION_NOTE).byteLength;
  let end = 0;
  let bytes = 0;
  for (const char of rendered) {
    const charBytes = encoder.encode(char).byteLength;
    if (bytes + charBytes > budget) break;
    bytes += charBytes;
    end += char.length;
  }
  return `${rendered.slice(0, end)}${SUMMARY_TRUNCATION_NOTE}`;
}

function markdown(report: ImpactReport): string {
  const categories = Object.entries(report.categories)
    .filter(([, enabled]) => enabled)
    .map(([name]) => name)
    .join(", ") || "none";
  return [
    "### CI impact report",
    "",
    `- Proposed scope: **${report.scope}** (${report.reason})`,
    `- Categories: ${categories}`,
    `- Changed files examined: ${report.fileCount ?? "unavailable"}`,
    `- Candidate lanes: ${report.candidateLanes.join(", ")}`,
    `- Execution: **${report.executionMode}**; jobs skipped: **${
      report.jobsSkipped ? "yes" : "no"
    }**`,
    `- Older-CLI Knowledge preservation: **${
      report.runOlderCliPreservation ? "run" : "skip"
    }**`,
  ].join("\n");
}

export async function runImpactCli(args = Deno.args): Promise<ImpactReport> {
  const flags = parseArgs(args);
  const event = Deno.env.get("CI_IMPACT_EVENT") ?? flags.event ?? "local";
  const baseSha = Deno.env.get("CI_IMPACT_BASE_SHA") ?? flags.base;
  const headSha = Deno.env.get("CI_IMPACT_HEAD_SHA") ?? flags.head;
  let report: ImpactReport;

  if (baseSha && headSha) {
    try {
      const resolvedBaseSha = await resolveCommit(baseSha);
      const resolvedHeadSha = await resolveCommit(headSha);
      const paths = await changedPaths(resolvedBaseSha, resolvedHeadSha);
      report = makeImpactReport({
        event,
        baseSha: resolvedBaseSha,
        headSha: resolvedHeadSha,
        paths,
      });
    } catch (error) {
      report = makeImpactReport({
        event,
        baseSha,
        headSha,
        diffError: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    report = makeImpactReport({ event, baseSha, headSha });
  }

  const json = JSON.stringify(report);
  const outputPath = Deno.env.get("GITHUB_OUTPUT");
  if (outputPath) {
    await Deno.writeTextFile(
      outputPath,
      `plan_status=ok\nplan_scope=${report.scope}\njobs_skipped=${report.jobsSkipped}\n${
        ALL_LANES.map((lane) =>
          `plan_${lane.replaceAll("-", "_")}=${
            report.candidateLanes.includes(lane)
          }`
        ).join("\n")
      }\nplan_older_cli_knowledge_preservation=${report.runOlderCliPreservation}\nplan_docker_rust_source_build=${report.runDockerRustSourceBuild}\nreport_json=${json}\n`,
      { append: true },
    );
  }
  const summaryPath = Deno.env.get("GITHUB_STEP_SUMMARY");
  if (summaryPath) {
    await Deno.writeTextFile(summaryPath, `${summaryMarkdown(report)}\n`, {
      append: true,
    });
  }
  const reportPath = Deno.env.get("CI_IMPACT_REPORT_PATH");
  if (reportPath) {
    await Deno.writeTextFile(reportPath, `${json}\n`);
  }
  console.log(json);
  return report;
}

if (import.meta.main) await runImpactCli();
