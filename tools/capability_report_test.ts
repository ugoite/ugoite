import { assertEquals } from "@std/assert/equals";
import {
  buildPreflightReport,
  buildReport,
  CAPABILITY_STATES,
  classify,
  JOURNEY_CAPABILITIES,
  JOURNEY_ID,
  type MitaseGraphReport,
  parseMitaseGraphReport,
  PREFLIGHT_EVIDENCE_STATUS,
  PREFLIGHT_ROWS,
  PREFLIGHT_SCOPE,
  renderMarkdown,
  renderPreflightMarkdown,
  SERVICE_METHOD_OPERATIONS,
  validatePreflightSeedShape,
} from "./capability_report.ts";

const JOURNEY_E2E_NAMES: Record<string, string> = {
  "space-establish":
    "JOURNEY-KNOWLEDGE-001: Space create is durable and reopenable",
  "form-establish":
    "JOURNEY-KNOWLEDGE-001: Form establish carries equivalent schema semantics",
  "entry-create":
    "JOURNEY-KNOWLEDGE-001: Entry create appends exactly one revision",
  "entry-edit":
    "JOURNEY-KNOWLEDGE-001: Entry edit enforces optimistic concurrency",
  "search-keyword":
    "JOURNEY-KNOWLEDGE-001: Search finds the updated durable entry",
  "entry-history":
    "JOURNEY-KNOWLEDGE-001: History stays append-only across create and edit",
  "entry-restore":
    "JOURNEY-KNOWLEDGE-001: Restore appends a new revision without shortening history",
};

function criterionRefs(): string[] {
  return [
    ...new Set([
      ...JOURNEY_CAPABILITIES.map((capability) =>
        `REQ-JOURNEY-001#criterion.${capability.id}`
      ),
      ...JOURNEY_CAPABILITIES.map((capability) => capability.requirement),
      ...PREFLIGHT_ROWS.flatMap((row) => row.requirement_criterion_refs),
    ]),
  ].sort();
}

function syntheticGraphReport(
  overrides: {
    status?: "complete" | "partial";
    missingCriteria?: string[];
    ownerlessCriteria?: string[];
    unitOwnerCriteria?: string[];
    dropActiveNativeTests?: boolean;
    secondaryInventoryCompleteness?: string;
    secondaryScopeStatus?: string;
  } = {},
): MitaseGraphReport {
  const missingCriteria = new Set(overrides.missingCriteria ?? []);
  const ownerlessCriteria = new Set(overrides.ownerlessCriteria ?? []);
  const unitOwnerCriteria = new Set(overrides.unitOwnerCriteria ?? []);
  const items: Array<Record<string, unknown>> = [];
  const obligations: Array<Record<string, unknown>> = [];
  const nativeTests: Array<Record<string, unknown>> = [];
  const targetAssessments: Array<Record<string, unknown>> = [];
  const decoyObligations: Array<Record<string, unknown>> = [];
  const decoyNativeTests: Array<Record<string, unknown>> = [];

  for (const criterion of criterionRefs()) {
    if (missingCriteria.has(criterion)) continue;
    const [requirementId] = criterion.split("#", 1);
    const criterionId = criterion.split("#criterion.")[1];
    const implementationTarget = `${requirementId}#target.impl-${criterionId}`;
    const proofTarget = `${requirementId}#target.proof-${criterionId}`;
    const proof = { criterion, id: "default" };
    const e2eName = JOURNEY_E2E_NAMES[criterionId];
    const proofPath = unitOwnerCriteria.has(criterion)
      ? "crates/ugoite-cli/tests/test_journey_core.rs"
      : e2eName
      ? "e2e/knowledge-journey.test.ts"
      : "crates/ugoite-cli/tests/test_journey_core.rs";
    const proofName = unitOwnerCriteria.has(criterion)
      ? `unit_owner_${criterionId}`
      : e2eName ??
        `synthetic_${requirementId.toLowerCase()}_${criterionId}`;
    const ownerIdentity = `rust:${proofPath}::test::${proofName}`;
    const owner = {
      identity: ownerIdentity,
      targets: [proofTarget],
    };
    const criterionData = {
      id: criterion,
      statement: `Synthetic outcome for ${criterion}`,
      implementation_targets: [implementationTarget],
      verification_targets: [proofTarget],
    };
    items.push({
      id: requirementId,
      kind: "requirement",
      source: "docs/mitase/requirements/synthetic.yaml",
      criteria: [criterionData],
      bindings: [
        {
          role: "implementation",
          targets: [{
            id: implementationTarget,
            path: "crates/ugoite-core/src/lib.rs",
            selector: { kind: "symbol", name: `impl_${criterionId}` },
          }],
        },
        {
          role: "verification",
          targets: [{
            id: proofTarget,
            path: proofPath,
            selector: { kind: "test", name: proofName },
          }],
        },
      ],
    });
    targetAssessments.push({
      target: implementationTarget,
      artifact: `rust:crates/ugoite-core/src/lib.rs::impl_${criterionId}`,
      status: "current",
    });
    const proofAssessment = {
      proof,
      owners: ownerlessCriteria.has(criterion) ? [] : [owner],
    };
    obligations.push({
      source: "docs/mitase/requirements/synthetic.yaml",
      assessment: {
        criterion,
        implementations: [implementationTarget],
        proofs: [proofAssessment],
      },
    });
    if (ownerlessCriteria.has(criterion)) {
      decoyObligations.push({
        source: "docs/mitase/requirements/synthetic.yaml",
        assessment: {
          criterion,
          implementations: [implementationTarget],
          proofs: [{ proof, owners: [owner] }],
        },
      });
      decoyNativeTests.push({
        identity: ownerIdentity,
        applicability: "active",
        status: "owned",
        proofs: [proof],
        sources: [{ path: proofPath }],
      });
    }
    nativeTests.push({
      identity: ownerIdentity,
      applicability: "active",
      status: "owned",
      proofs: [proof],
      sources: [{ path: proofPath }],
    });
  }

  return {
    schema_version: "mitase/cli/v2",
    operation: "report graph",
    status: overrides.status ?? "complete",
    data: {
      active_profile: "default",
      contract_version: "mitase/graph-report/v2",
      snapshot_id: "89e3b0bd6993e73c21a4b4515064d6b219044ef7",
      items: items as MitaseGraphReport["data"]["items"],
      profiles: [
        {
          profile: "secondary",
          inventory: {
            completeness: overrides.secondaryInventoryCompleteness ??
              "complete",
            scopes: [{
              provider: "playwright",
              scope: "e2e",
              root: "e2e",
              status: overrides.secondaryScopeStatus ?? "complete",
            }],
          },
          proofs: {
            obligations:
              (decoyObligations.length
                ? decoyObligations
                : obligations) as NonNullable<
                  MitaseGraphReport["data"]["profiles"][number]["proofs"]
                >["obligations"],
            native_tests:
              (decoyNativeTests.length
                ? decoyNativeTests
                : nativeTests) as NonNullable<
                  MitaseGraphReport["data"]["profiles"][number]["proofs"]
                >["native_tests"],
          },
          target_assessments:
            targetAssessments as MitaseGraphReport["data"]["profiles"][number][
              "target_assessments"
            ],
        },
        {
          profile: "default",
          inventory: {
            completeness: "complete",
            scopes: [{
              provider: "playwright",
              scope: "e2e",
              root: "e2e",
              status: "complete",
            }],
          },
          proofs: {
            obligations: obligations as NonNullable<
              MitaseGraphReport["data"]["profiles"][number]["proofs"]
            >["obligations"],
            native_tests:
              (overrides.dropActiveNativeTests
                ? []
                : nativeTests) as NonNullable<
                  MitaseGraphReport["data"]["profiles"][number]["proofs"]
                >["native_tests"],
          },
          target_assessments:
            targetAssessments as MitaseGraphReport["data"]["profiles"][number][
              "target_assessments"
            ],
        },
      ],
    },
  };
}

Deno.test("graph parser requires the official CLI and graph-report contracts", () => {
  const fixture = syntheticGraphReport();
  assertEquals(
    parseMitaseGraphReport(fixture).data.contract_version,
    "mitase/graph-report/v2",
  );
  for (
    const invalid of [
      { ...fixture, schema_version: "mitase/cli/v1" },
      { ...fixture, operation: "report facets" },
      {
        ...fixture,
        data: { ...fixture.data, contract_version: "mitase/graph-report/v1" },
      },
      { ...fixture, data: { ...fixture.data, snapshot_id: "" } },
    ]
  ) {
    let rejected = false;
    try {
      parseMitaseGraphReport(invalid);
    } catch {
      rejected = true;
    }
    assertEquals(rejected, true);
  }
});

Deno.test("v0.3 preflight preserves separate configured profile evidence", async () => {
  const report = await buildPreflightReport(syntheticGraphReport());
  assertEquals(report.scope, PREFLIGHT_SCOPE);
  assertEquals(report.generated_projection, true);
  assertEquals(report.authority, "not-authority");
  assertEquals(report.evidence_limit, "static-evidence-not-executed-proof");
  assertEquals(report.status, "complete", JSON.stringify(report.issues));
  assertEquals(report.graph.activeProfile, "default");
  assertEquals(report.graph.inventoryCompleteness, "complete");
  assertEquals(report.graph.profiles.map((profile) => profile.profile), [
    "secondary",
    "default",
  ]);
  assertEquals(report.graph.profiles[0].scopes[0].status, "complete");
  assertEquals(report.graph.profiles[0].obligationCount > 0, true);
  assertEquals(report.graph.snapshotId.length > 0, true);
  assertEquals(report.inventorySize > 0, true);
  assertEquals(
    report.rows.map((row) => row.id),
    PREFLIGHT_ROWS.map((row) => row.id),
  );
  for (const row of report.rows) {
    assertEquals(row.requirement_criterion_refs.length > 0, true, row.id);
    assertEquals(row.graph_unresolved, [], row.id);
    assertEquals(row.implementation_targets.length > 0, true, row.id);
    assertEquals(row.proof_refs.length > 0, true, row.id);
    assertEquals(row.proof_owners.length > 0, true, row.id);
    assertEquals(row.profile_evidence.length, 2, row.id);
    assertEquals(row.profile_evidence[0].applicable, true, row.id);
    assertEquals(row.execution_status, "not-run");
    assertEquals(row.evidence_status === "executed-and-passed", false);
    assertEquals(
      (PREFLIGHT_EVIDENCE_STATUS as readonly string[]).includes(
        row.evidence_status,
      ),
      true,
      `${row.id} has an unknown evidence status`,
    );
    assertEquals(
      new Set(row.operations ?? []).size,
      (row.operations ?? []).length,
      `${row.id} has duplicate operations`,
    );
    assertEquals(
      row.surface_observations.some((item) =>
        item.expected === "not-required" && !item.reason?.trim()
      ),
      false,
      `${row.id} has an unsupported not-required surface`,
    );
    for (const observation of row.surface_observations) {
      if (observation.observed) {
        assertEquals(observation.evidence.length > 0, true, row.id);
        assertEquals(
          observation.evidence.every((path) =>
            row.artifact_paths.includes(path)
          ),
          true,
          `${row.id} has an unregistered surface evidence path`,
        );
      }
    }
    const cliCore = row.surface_observations.find((item) =>
      item.surface === "CLI core"
    );
    const cliRemote = row.surface_observations.find((item) =>
      item.surface === "CLI remote"
    );
    if (cliCore && cliRemote) {
      assertEquals(
        cliCore.evidence.join(";") === cliRemote.evidence.join(";"),
        false,
        `${row.id} reuses identical core and remote evidence`,
      );
    }
  }
  const markdown = renderPreflightMarkdown(report);
  assertEquals(markdown.includes("static evidence, not executed proof"), true);
  assertEquals(markdown.includes("Execution result: not-run"), true);
  assertEquals(markdown.includes("Resolved implementation targets"), true);
  assertEquals(markdown.includes("Declared Proofs"), true);
  assertEquals(markdown.includes("Configured profile assessments"), true);
  assertEquals(markdown.includes("secondary: inventory complete"), true);
  assertEquals(markdown.includes("playwright:e2e=complete"), true);
  for (const row of report.rows) {
    assertEquals(markdown.includes(`| ${row.id} |`), true);
    assertEquals(markdown.includes(row.availability), true, row.id);
    assertEquals(markdown.includes(row.evidence_status), true);
    assertEquals(markdown.includes(row.reason), true, row.id);
  }
});

Deno.test("preflight reports partial graphs and missing Criterion or Proof owners", async () => {
  const firstCriterion = PREFLIGHT_ROWS[0].requirement_criterion_refs[0];
  const report = await buildPreflightReport(syntheticGraphReport({
    status: "partial",
    missingCriteria: [firstCriterion],
  }));
  assertEquals(report.status, "partial");
  assertEquals(report.graph.status, "partial");
  const firstRow = report.rows[0];
  assertEquals(firstRow.availability, "unresolved");
  assertEquals(firstRow.execution_status, "not-run");
  assertEquals(
    firstRow.graph_unresolved.some((issue) => issue.includes(firstCriterion)),
    true,
  );
  assertEquals(report.issues.length > 0, true);

  const ownerMissing = await buildReport(syntheticGraphReport({
    ownerlessCriteria: [
      `REQ-JOURNEY-001#criterion.${JOURNEY_CAPABILITIES[1].id}`,
    ],
  }));
  const row = ownerMissing.capabilities[1];
  assertEquals(row.state, "evidence-gap");
  assertEquals(row.mitaseEvidenceFound.length, 0);
  assertEquals(
    row.mitaseEvidenceMissing.some((issue) =>
      issue.includes("no graph Proof owner")
    ),
    true,
  );
  assertEquals(ownerMissing.status, "partial");
});

// The seed covers the whole Golden journey and only journey checkpoints.
Deno.test("capability seed covers JOURNEY-KNOWLEDGE-001 checkpoints", () => {
  assertEquals(JOURNEY_ID, "JOURNEY-KNOWLEDGE-001");
  assertEquals(
    JOURNEY_CAPABILITIES.map((capability) => capability.checkpoint),
    [
      "Space",
      "Form",
      "Entry create",
      "Entry edit",
      "Search",
      "History",
      "Restore",
    ],
  );
  for (const capability of JOURNEY_CAPABILITIES) {
    assertEquals(capability.operations.length > 0, true);
    assertEquals(capability.requirement.includes("#criterion."), true);
  }
  assertEquals([...CAPABILITY_STATES], [
    "verified",
    "evidence-gap",
    "surface-gap",
    "semantic-drift",
    "unresolved",
    "intentionally-not-required",
  ]);
});

Deno.test("graph capability report preserves journey rows and optional E2E targets", async () => {
  const report = await buildReport(syntheticGraphReport());
  assertEquals(report.journey, JOURNEY_ID);
  assertEquals(report.inventorySize > 0, true);
  assertEquals(report.status, "complete", JSON.stringify(report.issues));
  assertEquals(report.executionStatus, "not-run");
  assertEquals(report.graph.contractVersion, "mitase/graph-report/v2");
  assertEquals(report.graph.activeProfile, "default");
  assertEquals(report.graph.profiles.length, 2);
  assertEquals(
    report.capabilities.map((row) => row.id),
    JOURNEY_CAPABILITIES.map((capability) => capability.id),
  );
  for (const row of report.capabilities) {
    assertEquals(
      row.outcome,
      `Synthetic outcome for REQ-JOURNEY-001#criterion.${row.id}`,
    );
    assertEquals(
      (CAPABILITY_STATES as readonly string[]).includes(row.state),
      true,
      row.id,
    );
    assertEquals(row.mitaseEvidenceFound.length, 1, row.id);
    assertEquals(row.profileEvidence.length, 2, row.id);
    assertEquals(row.profileEvidence[0].proof_owners.length, 1, row.id);
    assertEquals(
      row.mitaseEvidenceFound[0].includes("/proof.default"),
      true,
      row.id,
    );
    assertEquals(
      row.mitaseEvidenceFound[0].includes("e2e/knowledge-journey.test.ts"),
      true,
      row.id,
    );
    assertEquals(row.e2eEvidenceTargets.length, 1, row.id);
    assertEquals(
      row.e2eEvidenceTargets[0].includes(JOURNEY_E2E_NAMES[row.id]),
      true,
      row.id,
    );
  }
  const byId = new Map(report.capabilities.map((row) => [row.id, row]));
  assertEquals(byId.get("form-establish")?.frontend, true);
  assertEquals(byId.get("form-establish")?.cliCore, true);
  assertEquals(byId.get("form-establish")?.cliRemote, true);
  assertEquals(byId.get("form-establish")?.state, "verified");
  assertEquals(byId.get("entry-restore")?.state, "verified");
  const markdown = renderMarkdown(report);
  assertEquals(markdown.includes(JOURNEY_ID), true);
  assertEquals(markdown.includes(report.graph.snapshotId), true);
  assertEquals(markdown.includes("Execution result: not-run"), true);
  assertEquals(markdown.includes("Declared Proof owners"), true);
  assertEquals(markdown.includes("Profile secondary: applicable"), true);
  assertEquals(markdown.includes("Optional E2E owner targets"), true);
});

Deno.test("secondary profile completeness and scope statuses affect the projection", async () => {
  const fixture = syntheticGraphReport({
    secondaryInventoryCompleteness: "partial",
    secondaryScopeStatus: "selected-only",
  });
  const report = await buildReport(fixture);
  assertEquals(report.status, "partial");
  assertEquals(report.graph.activeProfile, "default");
  assertEquals(report.graph.inventoryCompleteness, "complete");
  assertEquals(report.graph.profiles[0].inventoryCompleteness, "partial");
  assertEquals(report.graph.profiles[0].scopes[0].status, "selected-only");
  assertEquals(
    report.capabilities[0].profileEvidence[0].proof_refs.length > 0,
    true,
  );
  assertEquals(
    report.issues.some((issue) =>
      issue.includes(
        "configured inventory profile secondary completeness is partial",
      )
    ),
    true,
  );
  assertEquals(
    report.issues.some((issue) =>
      issue.includes("scope playwright:e2e status is selected-only")
    ),
    true,
  );
});

Deno.test("active presentation evidence is not unioned with secondary profile owners", async () => {
  const criterion = `REQ-JOURNEY-001#criterion.${JOURNEY_CAPABILITIES[1].id}`;
  const report = await buildReport(syntheticGraphReport({
    ownerlessCriteria: [criterion],
  }));
  const row = report.capabilities[1];
  assertEquals(row.state, "evidence-gap");
  assertEquals(row.mitaseEvidenceFound.length, 0);
  assertEquals(
    row.profileEvidence.find((profile) => profile.profile === "default")
      ?.proof_owners.length,
    0,
  );
  assertEquals(
    row.profileEvidence.find((profile) => profile.profile === "secondary")
      ?.proof_owners.length,
    1,
  );
});

Deno.test("graph owner stays valid without an E2E target or reverse owner row", async () => {
  const criterion = "REQ-JOURNEY-001#criterion.form-establish";
  const report = await buildReport(syntheticGraphReport({
    unitOwnerCriteria: [criterion],
    dropActiveNativeTests: true,
  }));
  const row = report.capabilities.find((candidate) =>
    candidate.id === "form-establish"
  )!;
  assertEquals(row.state, "verified", row.note);
  assertEquals(row.e2eEvidenceTargets, []);
  assertEquals(row.mitaseEvidenceFound.length, 1);
  assertEquals(
    row.mitaseEvidenceFound[0].includes("unit_owner_form-establish"),
    true,
  );
  assertEquals(
    row.mitaseEvidenceFound[0].includes("test_journey_core.rs"),
    true,
  );
  assertEquals(row.mitaseEvidenceMissing, []);
  assertEquals(report.executionStatus, "not-run");
});

Deno.test("preflight rejects malformed seeds and records no execution", () => {
  const duplicate = {
    ...PREFLIGHT_ROWS[0],
    operations: ["entry.query", "entry.query"],
  };
  assertEquals(
    validatePreflightSeedShape(duplicate, ["entry.query"]).includes(
      "duplicate operation in row",
    ),
    true,
  );
  const unknownOperation = {
    ...PREFLIGHT_ROWS[0],
    operations: ["entry.not-real"],
  };
  assertEquals(
    validatePreflightSeedShape(unknownOperation, []).includes(
      "unknown operation: entry.not-real",
    ),
    true,
  );
  const unsupportedException = {
    ...PREFLIGHT_ROWS[2],
    surface_expectations: PREFLIGHT_ROWS[2].surface_expectations.map((item) =>
      item.expected === "not-required"
        ? { ...item, reason: "", evidence_paths: [] }
        : item
    ),
  };
  assertEquals(
    validatePreflightSeedShape(unsupportedException, []).includes(
      "not-required surface lacks evidence or a reason",
    ),
    true,
  );
  assertEquals(
    PREFLIGHT_ROWS.every((row) =>
      !Object.hasOwn(row, "feature_binding_refs") &&
      !Object.hasOwn(row, "verification_claim_refs") &&
      !Object.hasOwn(row, "test_selectors")
    ),
    true,
  );
});

Deno.test("capability states separate semantic, surface, evidence, and graph gaps", () => {
  const verified = classify(
    { frontend: true, cliCore: true, cliRemote: true },
    true,
    ["graph resolves proof.default"],
  );
  assertEquals(verified.state, "verified");
  const surfaceGap = classify(
    { frontend: false, cliCore: true, cliRemote: true },
    true,
    ["graph resolves proof.default"],
  );
  assertEquals(surfaceGap.state, "surface-gap");
  const evidenceGap = classify(
    { frontend: true, cliCore: true, cliRemote: true },
    true,
    [],
    ["proof.default has no graph Proof owner"],
  );
  assertEquals(evidenceGap.state, "evidence-gap");
  const unresolved = classify(
    { frontend: true, cliCore: true, cliRemote: true },
    true,
    [],
    [],
    ["Proof owner target unresolved"],
  );
  assertEquals(unresolved.state, "unresolved");
  const drift = classify(
    { frontend: true, cliCore: true, cliRemote: true },
    false,
    [],
    [],
  );
  assertEquals(drift.state, "semantic-drift");
});

// CLI core service methods must stay mapped to the operations they fulfil.
Deno.test("CLI core service map covers the journey mutations", () => {
  assertEquals(SERVICE_METHOD_OPERATIONS["upsert_form"], "form.upsert");
  assertEquals(SERVICE_METHOD_OPERATIONS["upsert_form_result"], "form.upsert");
  assertEquals(SERVICE_METHOD_OPERATIONS["create_entry"], "entry.create");
  assertEquals(SERVICE_METHOD_OPERATIONS["update_entry"], "entry.update");
  assertEquals(SERVICE_METHOD_OPERATIONS["entry_history"], "entry.history");
  assertEquals(SERVICE_METHOD_OPERATIONS["entry_revision"], "entry.revision");
  assertEquals(SERVICE_METHOD_OPERATIONS["restore_entry"], "entry.restore");
  assertEquals(SERVICE_METHOD_OPERATIONS["query_entry_page"], "entry.query");
});
