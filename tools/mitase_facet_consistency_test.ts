import { assertEquals } from "@std/assert/equals";
import {
  buildReport,
  parseMitaseGraphReport,
  PREFLIGHT_ROWS,
} from "./capability_report.ts";

const root = new URL("../", import.meta.url).pathname;
const scriptPath = new URL("../scripts/mitase", import.meta.url).pathname;

async function command(
  name: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = await new Deno.Command(name, {
    args,
    cwd: root,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decode = new TextDecoder();
  return {
    code: output.code,
    stdout: decode.decode(output.stdout),
    stderr: decode.decode(output.stderr),
  };
}

async function mitase(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return await command("bash", [scriptPath, ...args]);
}

async function writeFixture(path: string, contents: string): Promise<void> {
  const file = `${path}`;
  const separator = file.lastIndexOf("/");
  await Deno.mkdir(file.slice(0, separator), { recursive: true });
  await Deno.writeTextFile(file, contents);
}

Deno.test("v0.3.4 graph and facet projections agree on a preflight Criterion", async () => {
  const fixtureRoot = await Deno.makeTempDir({
    prefix: "mitase-graph-report-",
  });
  try {
    await writeFixture(
      `${fixtureRoot}/mitase.yaml`,
      `schema: mitase/config/v2
workspace:
  spec_roots: [docs/mitase]
  excludes: [target/**]
inventory:
  active_profile: default
  profiles:
    - id: default
      providers: { rust: { mode: test, include_tests: true }, documentation: {}, declared: {}, shell: {} }
validation:
  preset: standard
`,
    );
    await writeFixture(
      `${fixtureRoot}/Cargo.toml`,
      `[package]
name = "mitase-graph-report-fixture"
version = "0.1.0"
edition = "2021"
`,
    );
    await writeFixture(
      `${fixtureRoot}/src/lib.rs`,
      `pub fn create_entry() -> &'static str { "entry" }
pub fn update_entry() -> &'static str { "updated" }

#[cfg(test)]
mod tests {
    #[test]
    fn journey_entry_create() {
        assert_eq!(super::create_entry(), "entry");
    }
    #[test]
    fn journey_entry_edit() {
        assert_eq!(super::update_entry(), "updated");
    }
}
`,
    );
    await writeFixture(
      `${fixtureRoot}/docs/mitase/specification.yaml`,
      `requirements:
  REQ-JOURNEY-001:
    criteria:
      entry-create:
        statement: Journey entry creation persists exactly one revision.
        implements: spec:FEAT-JOURNEY-001#target.entry-create
        verifies: src/lib.rs#test=tests%3A%3Ajourney_entry_create
      entry-edit:
        statement: Journey entry edit enforces optimistic concurrency.
        implements: spec:FEAT-JOURNEY-001#target.entry-edit
        verifies: src/lib.rs#test=tests%3A%3Ajourney_entry_edit
features:
  FEAT-JOURNEY-001:
    targets:
      entry-create: src/lib.rs#symbol=create_entry
      entry-edit: src/lib.rs#symbol=update_entry
    description: Expose the journey entry creation implementation.
    facets:
      cli-core:
      - entry-create
      - entry-edit
`,
    );
    const init = await command("git", ["init", "--quiet", fixtureRoot]);
    assertEquals(init.code, 0, init.stderr);
    const add = await command("git", ["-C", fixtureRoot, "add", "."]);
    assertEquals(add.code, 0, add.stderr);
    const commit = await command("git", [
      "-C",
      fixtureRoot,
      "-c",
      "user.name=Mitase fixture",
      "-c",
      "user.email=mitase-fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
    assertEquals(commit.code, 0, commit.stderr);

    const graphResult = await mitase(["report", "graph", fixtureRoot]);
    assertEquals(graphResult.code, 0, graphResult.stderr);
    const graph = parseMitaseGraphReport(JSON.parse(graphResult.stdout));
    assertEquals(graph.status, "complete");
    assertEquals(graph.data.contract_version, "mitase/graph-report/v2");
    assertEquals(graph.data.active_profile, "default");
    const criterionRef = "REQ-JOURNEY-001#criterion.entry-create";
    const requirement = graph.data.items.find((item) =>
      item.id === "REQ-JOURNEY-001"
    );
    const criterion = requirement?.criteria?.find((item) =>
      item.id === criterionRef
    );
    assertEquals(
      criterion?.statement,
      "Journey entry creation persists exactly one revision.",
    );
    assertEquals(
      PREFLIGHT_ROWS.find((row) => row.id === "knowledge-mutation-recovery")
        ?.requirement_criterion_refs.includes(criterionRef),
      true,
    );
    const activeProfile = graph.data.profiles.find((profile) =>
      profile.profile === graph.data.active_profile
    );
    assertEquals(graph.data.profiles.length, 1);
    assertEquals(activeProfile?.inventory?.completeness, "complete");
    assertEquals(Array.isArray(activeProfile?.inventory?.scopes), true);
    assertEquals((activeProfile?.proofs?.obligations?.length ?? 0) > 0, true);
    const obligation = activeProfile?.proofs?.obligations?.find((entry) =>
      entry.assessment?.criterion === criterionRef
    );
    assertEquals(obligation?.assessment?.proofs?.[0]?.owners?.length, 1);
    const nativeTest = activeProfile?.proofs?.native_tests?.find((entry) =>
      entry.identity ===
        obligation?.assessment?.proofs?.[0]?.owners?.[0]?.identity
    );
    assertEquals(nativeTest?.status, "owned");
    assertEquals(nativeTest?.applicability, "active");

    const capabilityReport = await buildReport(graph);
    assertEquals(capabilityReport.status, "partial");
    assertEquals(capabilityReport.graph.snapshotId, graph.data.snapshot_id);
    assertEquals(
      capabilityReport.graph.profiles.length,
      graph.data.profiles.length,
    );
    assertEquals(capabilityReport.graph.profiles[0].profile, "default");
    assertEquals(capabilityReport.graph.profiles[0].obligationCount > 0, true);
    assertEquals(capabilityReport.executionStatus, "not-run");
    const journeyEntryCreate = capabilityReport.capabilities.find((entry) =>
      entry.id === "entry-create"
    );
    assertEquals(
      journeyEntryCreate?.outcome,
      "Journey entry creation persists exactly one revision.",
    );
    assertEquals(journeyEntryCreate?.mitaseEvidenceFound.length, 1);
    assertEquals(journeyEntryCreate?.profileEvidence.length, 1);
    assertEquals(journeyEntryCreate?.profileEvidence[0].profile, "default");
    assertEquals(
      journeyEntryCreate?.mitaseEvidenceFound[0].includes("/proof.default"),
      true,
    );
    assertEquals(journeyEntryCreate?.e2eEvidenceFound, []);
    assertEquals(
      journeyEntryCreate?.e2eEvidenceMissing.some((entry) =>
        entry.includes("E2E selector")
      ),
      true,
    );

    const facetsResult = await mitase([
      "report",
      "facets",
      "FEAT-JOURNEY-001",
      fixtureRoot,
      "--format",
      "json",
    ]);
    assertEquals(facetsResult.code, 0, facetsResult.stderr);
    const facets = JSON.parse(facetsResult.stdout) as {
      schema_version: string;
      operation: string;
      status: string;
      data: {
        contract_version: string;
        criteria: Array<{
          criterion: string;
          facets: Array<{ facet: string; implementation_targets: string[] }>;
          verification: Array<{ status: string; owners: unknown[] }>;
        }>;
      };
    };
    assertEquals(facets.schema_version, "mitase/cli/v2");
    assertEquals(facets.operation, "report facets");
    assertEquals(facets.status, "complete");
    assertEquals(
      facets.data.contract_version,
      "mitase/facet-projection-report/v5",
    );
    const entryCriterion = facets.data.criteria.find((entry) =>
      entry.criterion === criterionRef
    );
    assertEquals(entryCriterion?.facets[0]?.facet, "cli-core");
    assertEquals(entryCriterion?.facets[0]?.implementation_targets.length, 1);
    assertEquals(entryCriterion?.verification[0]?.status, "declared");
    assertEquals(entryCriterion?.verification[0]?.owners.length, 1);
    const targetRef = entryCriterion?.facets[0]?.implementation_targets[0];
    const graphTarget = graph.data.items.flatMap((item) =>
      item.bindings?.flatMap((binding) => binding.targets ?? []) ?? []
    ).find((target) => target.id === targetRef);
    assertEquals(graphTarget?.path, "src/lib.rs");
    assertEquals(graphTarget?.selector?.name, "create_entry");
    assertEquals(
      activeProfile?.target_assessments?.find((entry) =>
        entry.target === targetRef
      )
        ?.status,
      "current",
    );
  } finally {
    await Deno.remove(fixtureRoot, { recursive: true });
  }
});
