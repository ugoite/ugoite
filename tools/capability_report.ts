#!/usr/bin/env -S deno run --allow-read --allow-run

/**
 * Cross-surface capability projection (read-only).
 *
 * JOURNEY-KNOWLEDGE-001 seed: Space -> Form -> Entry create -> Entry edit ->
 * Search -> History -> Restore.
 *
 * This tool generates a projection from existing authorities and never acts
 * as one itself:
 * - Capability inventory: the TypeScript projection generated from
 *   ugoite-api-client's Rust operation registry.
 * - Outcome semantics and current Proof ownership: the official
 *   mitase/graph-report/v2 projection.
 * - Surface usage: Frontend (*-api.ts via protocolFetch), CLI remote
 *   (http::execute with a portable operation name), CLI core (UgoiteService
 *   methods). Business meaning stays in the shared Rust boundary.
 * - Verification locators: exact E2E target paths and selectors resolved from
 *   each configured profile's Proof owners. The active profile selects the
 *   primary display; profile evidence remains separate.
 *
 * The emitted matrix is a generated projection, not an authority. Mitase
 * remains the specification validator; it does not execute Ugoite tests.
 * CI treats capability gaps as informational in 0.1.x. Incomplete graph input
 * fails closed; this report does not execute tests or claim a passing result.
 */

import { UGOITE_API_OPERATIONS } from "../frontend/src/lib/generated/operation-registry.ts";

const ROOT = new URL("../", import.meta.url);

export const JOURNEY_ID = "JOURNEY-KNOWLEDGE-001";

/** Projection states describe reachability, graph resolution, and declarations. */
export const CAPABILITY_STATES = [
  "verified",
  "evidence-gap",
  "surface-gap",
  "semantic-drift",
  "unresolved",
  "intentionally-not-required",
] as const;

export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export interface JourneyCapability {
  id: string;
  checkpoint: string;
  operations: string[];
  /** Informational pointer to the normative Mitase criterion, not a copy. */
  requirement: string;
}

export interface CapabilityRow {
  id: string;
  checkpoint: string;
  operations: string[];
  requirement: string;
  outcome: string;
  frontend: boolean;
  cliCore: boolean;
  cliRemote: boolean;
  sharedSemantics: boolean;
  e2eEvidenceFound: string[];
  e2eEvidenceMissing: string[];
  mitaseEvidenceFound: string[];
  mitaseEvidenceMissing: string[];
  profileEvidence: ProfileCriterionEvidence[];
  state: CapabilityState;
  note: string;
}

export interface CapabilityReport {
  journey: string;
  inventorySize: number;
  status: "complete" | "partial";
  executionStatus: "not-run";
  graph: MitaseGraphMetadata;
  issues: string[];
  capabilities: CapabilityRow[];
}

export interface MitaseGraphMetadata {
  contractVersion: "mitase/graph-report/v2";
  snapshotId: string;
  status: "complete" | "partial";
  activeProfile: string;
  inventoryCompleteness: string;
  profiles: MitaseGraphProfileMetadata[];
}

export interface MitaseGraphProfileMetadata {
  profile: string;
  inventoryCompleteness: string;
  scopes: Array<{
    provider: string;
    scope: string;
    root?: string;
    status: string;
  }>;
  proofAssessmentAvailable: boolean;
  obligationCount: number;
  nativeTestCount: number;
}

interface MitaseGraphCriterion {
  id?: string;
  statement?: string;
  implementation_targets?: string[];
  verification_targets?: string[];
}

interface MitaseGraphTarget {
  id?: string;
  path?: string;
  selector?: { kind?: string; name?: string };
}

interface MitaseGraphItem {
  id?: string;
  kind?: string;
  source?: string;
  criteria?: MitaseGraphCriterion[];
  bindings?: Array<{ targets?: MitaseGraphTarget[] }>;
}

interface MitaseGraphProofRef {
  criterion?: string;
  id?: string;
}

interface MitaseGraphProofOwner {
  identity?: string;
  targets?: string[];
}

interface MitaseGraphObligation {
  assessment?: {
    criterion?: string;
    proofs?: Array<{
      proof?: MitaseGraphProofRef;
      owners?: MitaseGraphProofOwner[];
    }>;
  };
  source?: string;
}

interface MitaseGraphNativeTest {
  identity?: string;
  applicability?: string;
  status?: string;
  proofs?: MitaseGraphProofRef[];
  sources?: Array<{ path?: string }>;
}

interface MitaseGraphProfile {
  profile?: string;
  inventory?: {
    completeness?: string;
    scopes?: Array<{
      provider?: string;
      scope?: string;
      root?: string | null;
      status?: string;
    }>;
  };
  proofs?: {
    obligations?: MitaseGraphObligation[];
    native_tests?: MitaseGraphNativeTest[];
  };
  target_assessments?: Array<{
    target?: string;
    artifact?: string;
    status?: string;
  }>;
}

export interface MitaseGraphReport {
  schema_version: "mitase/cli/v2";
  operation: "report graph";
  status: "complete" | "partial";
  data: {
    active_profile: string;
    contract_version: "mitase/graph-report/v2";
    snapshot_id: string;
    items: MitaseGraphItem[];
    profiles: MitaseGraphProfile[];
  };
}

export const PREFLIGHT_SCOPE = "v0.3-preflight" as const;
export const PREFLIGHT_AVAILABILITY = [
  "existing",
  "existing-needs-surface-work",
  "not-implemented",
  "intentionally-not-required",
  "unresolved",
] as const;
export const PREFLIGHT_EVIDENCE_STATUS = [
  "declared",
  "source-located",
  "executed-and-passed",
  "missing",
  "not-run",
] as const;

export type PreflightAvailability = (typeof PREFLIGHT_AVAILABILITY)[number];
export type PreflightEvidenceStatus =
  (typeof PREFLIGHT_EVIDENCE_STATUS)[number];

export interface PreflightSurfaceObservation {
  surface: string;
  expected: "required" | "not-required";
  observed: boolean | null;
  evidence: string[];
  reason?: string;
}

export interface PreflightRowSeed {
  id: string;
  label: string;
  operations?: string[];
  host_resource?: string[];
  requirement_criterion_refs: string[];
  artifact_paths: string[];
  surface_expectations: Array<{
    surface: string;
    expected: "required" | "not-required";
    evidence_paths: string[];
    reason?: string;
  }>;
  test_selectors: Array<{ path: string; selector: string }>;
  availability: PreflightAvailability;
  reason: string;
  follow_up_issue: string | null;
}

export interface PreflightRow extends PreflightRowSeed {
  scope: typeof PREFLIGHT_SCOPE;
  implementation_targets: string[];
  proof_refs: string[];
  proof_owners: string[];
  profile_evidence: ProfileCriterionEvidence[];
  graph_unresolved: string[];
  surface_observations: PreflightSurfaceObservation[];
  evidence_status: PreflightEvidenceStatus;
  execution_status: "not-run";
}

export interface PreflightReport {
  scope: typeof PREFLIGHT_SCOPE;
  generated_projection: true;
  authority: "not-authority";
  evidence_limit: "static-evidence-not-executed-proof";
  status: "complete" | "partial";
  graph: MitaseGraphMetadata;
  issues: string[];
  inventorySize: number;
  rows: PreflightRow[];
}

export interface ProfileCriterionEvidence {
  profile: string;
  applicable: boolean;
  proof_refs: string[];
  proof_owners: string[];
  unresolved: string[];
}

/**
 * PRE-01 inventory. These references are pointers only: normative outcomes
 * remain in Mitase and implemented behavior remains in the named artifacts.
 */
export const PREFLIGHT_ROWS: PreflightRowSeed[] = [
  {
    id: "entry-query-page-count",
    label: "EntryQuery page / count",
    operations: ["entry.query", "entry.query.count"],
    requirement_criterion_refs: [
      "REQ-SRCH-006#criterion.query-operation",
      "REQ-FE-020#criterion.entry-query-filtering",
    ],
    artifact_paths: [
      "frontend/src/lib/entry-query.ts",
      "crates/ugoite-core/src/entry_query.rs",
      "crates/ugoite-api-client/src/lib.rs",
      "crates/ugoite-cli/src/commands/entry_query.rs",
      "crates/ugoite-cli/src/http.rs",
      "crates/ugoite-server/src/lib.rs",
    ],
    surface_expectations: [
      {
        surface: "Browser",
        expected: "required",
        evidence_paths: ["frontend/src/lib/entry-query.ts"],
      },
      {
        surface: "CLI core",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/entry_query.rs",
          "crates/ugoite-core/src/entry_query.rs",
        ],
      },
      {
        surface: "CLI remote",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/entry_query.rs",
          "crates/ugoite-cli/src/http.rs",
        ],
      },
    ],
    test_selectors: [
      {
        path: "crates/ugoite-server/src/lib.rs",
        selector:
          "canonical_entry_query_returns_projected_rows_and_separate_count",
      },
    ],
    availability: "existing-needs-surface-work",
    reason:
      "Page and count are separate operations. Browser request cancellation and generation-safe retry are not established by static reachability.",
    follow_up_issue: "#3120",
  },
  {
    id: "stateless-sql-page-count",
    label: "Stateless SQL page / count",
    operations: ["sql.query", "sql.query.count"],
    requirement_criterion_refs: [
      "REQ-API-015#criterion.canonical-sql-page",
      "REQ-API-015#criterion.canonical-sql-count",
      "REQ-API-015#criterion.local-remote-parity",
      "REQ-API-016#criterion.bounded-complete-export",
      "REQ-API-016#criterion.stateless-query-only",
      "REQ-API-016#criterion.partial-output-is-failure",
      "REQ-API-016#criterion.local-remote-parity",
    ],
    artifact_paths: [
      "crates/ugoite-api-client/src/lib.rs",
      "crates/ugoite-core/src/sql_query.rs",
      "frontend/src/lib/sql-api.ts",
      "crates/ugoite-cli/src/commands/sql.rs",
      "crates/ugoite-cli/src/http.rs",
      "crates/ugoite-cli/tests/test_cli_endpoint_routing.rs",
      "crates/ugoite-cli/tests/test_sql_stateless_cli.rs",
    ],
    surface_expectations: [
      {
        surface: "Browser",
        expected: "required",
        evidence_paths: ["frontend/src/lib/sql-api.ts"],
      },
      {
        surface: "CLI core",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/sql.rs",
          "crates/ugoite-core/src/sql_query.rs",
        ],
      },
      {
        surface: "CLI remote",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/sql.rs",
          "crates/ugoite-cli/src/http.rs",
        ],
      },
    ],
    test_selectors: [
      {
        path: "crates/ugoite-cli/tests/test_cli_endpoint_routing.rs",
        selector: "test_sql_query_uses_stateless_route_and_dto",
      },
      {
        path: "crates/ugoite-cli/tests/test_cli_endpoint_routing.rs",
        selector: "test_sql_query_count_uses_separate_stateless_route",
      },
      {
        path: "crates/ugoite-cli/tests/test_cli_endpoint_routing.rs",
        selector: "test_sql_export_reuses_stateless_route_and_continuation",
      },
      {
        path: "crates/ugoite-cli/tests/test_cli_endpoint_routing.rs",
        selector:
          "test_sql_export_discards_file_after_remote_failure_without_leaking_token",
      },
      {
        path: "crates/ugoite-cli/tests/test_sql_stateless_cli.rs",
        selector: "cli_sql_export_writes_complete_ndjson_atomically",
      },
      {
        path: "crates/ugoite-cli/tests/test_sql_stateless_cli.rs",
        selector: "cli_sql_export_max_rows_does_not_publish_partial_file",
      },
    ],
    availability: "existing-needs-surface-work",
    reason:
      "Bounded multi-page CLI export now streams the canonical SQL page operation. This static projection does not establish browser cancellation or generation-safe retry, which remain separate work.",
    follow_up_issue: "#3130",
  },
  {
    id: "form-discovery-get-save",
    label: "Form discovery / get / save",
    operations: ["form.list", "form.get", "form.upsert"],
    host_resource: ["ugoite://form/{id}"],
    requirement_criterion_refs: [
      "REQ-FORM-010#criterion.list-operation",
      "REQ-FORM-010#criterion.get-operation",
      "REQ-FORM-010#criterion.upsert-operation",
      "REQ-JOURNEY-001#criterion.form-establish",
    ],
    artifact_paths: [
      "frontend/src/lib/form-api.ts",
      "crates/ugoite-cli/src/commands/form.rs",
      "crates/ugoite-core/src/lib.rs",
      "crates/ugoite-cli/src/http.rs",
      "crates/ugoite-server/src/mcp.rs",
      "e2e/forms.test.ts",
    ],
    surface_expectations: [
      {
        surface: "Browser",
        expected: "required",
        evidence_paths: ["frontend/src/lib/form-api.ts"],
      },
      {
        surface: "CLI core",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/form.rs",
          "crates/ugoite-core/src/lib.rs",
        ],
      },
      {
        surface: "CLI remote",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/form.rs",
          "crates/ugoite-cli/src/http.rs",
        ],
      },
      {
        surface: "MCP resource read",
        expected: "not-required",
        evidence_paths: ["crates/ugoite-server/src/mcp.rs"],
        reason:
          "The MCP Form resource is a read-only facade; it does not perform REST/CLI Form upsert.",
      },
    ],
    test_selectors: [
      { path: "e2e/forms.test.ts", selector: "Create and List Forms" },
    ],
    availability: "existing",
    reason:
      "MCP resource reads and portable Form mutations are distinct capabilities.",
    follow_up_issue: null,
  },
  {
    id: "knowledge-mutation-recovery",
    label: "Knowledge mutation / restore",
    operations: [
      "entry.create",
      "entry.update",
      "entry.delete",
      "entry.restore",
      "change.revert.preview",
      "run.undo",
      "run.undo.preview",
    ],
    requirement_criterion_refs: [
      "REQ-JOURNEY-001#criterion.entry-create",
      "REQ-JOURNEY-001#criterion.entry-edit",
      "REQ-JOURNEY-001#criterion.entry-restore",
      "REQ-API-002#criterion.entry-lifecycle",
    ],
    artifact_paths: [
      "crates/ugoite-core/src/lib.rs",
      "crates/ugoite-api-client/src/lib.rs",
      "crates/ugoite-cli/src/commands/entry.rs",
      "crates/ugoite-cli/src/http.rs",
      "crates/ugoite-server/src/mcp.rs",
      "frontend/src/lib/entry-api.ts",
      "e2e/knowledge-journey.test.ts",
    ],
    surface_expectations: [
      {
        surface: "Browser",
        expected: "required",
        evidence_paths: ["frontend/src/lib/entry-api.ts"],
      },
      {
        surface: "CLI core",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/entry.rs",
          "crates/ugoite-core/src/lib.rs",
        ],
      },
      {
        surface: "CLI remote",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/entry.rs",
          "crates/ugoite-cli/src/http.rs",
        ],
      },
      {
        surface: "MCP semantic facade",
        expected: "required",
        evidence_paths: ["crates/ugoite-server/src/mcp.rs"],
      },
      { surface: "Konase Host", expected: "required", evidence_paths: [] },
    ],
    test_selectors: [
      {
        path: "e2e/knowledge-journey.test.ts",
        selector:
          "JOURNEY-KNOWLEDGE-001: Entry create appends exactly one revision",
      },
      {
        path: "e2e/knowledge-journey.test.ts",
        selector:
          "JOURNEY-KNOWLEDGE-001: Restore appends a new revision without shortening history",
      },
    ],
    availability: "unresolved",
    reason:
      "Selected Context and receipt-gated Host outcomes have focused evidence; broader revoked-authorization and later-failure recovery compositions remain tracked separately. MCP save/delete are not portable REST operations.",
    follow_up_issue: "#3157",
  },
  {
    id: "konase-selected-context",
    label: "Konase explicitly selected Context",
    host_resource: ["ugoite://form/{id}", "ugoite://entry/{id}"],
    requirement_criterion_refs: [
      "REQ-API-012#criterion.selected-context-admission",
    ],
    artifact_paths: [
      "crates/ugoite-konase/src/engine.rs",
      "crates/ugoite-konase/src/context.rs",
      "crates/ugoite-konase/fixtures/selected-context.json",
      "crates/ugoite-wasm/src/lib.rs",
      "crates/ugoite-cli/src/commands/konase.rs",
      "frontend/src/lib/konase/host.ts",
      "frontend/src/components/konase/KonasePanel.tsx",
    ],
    surface_expectations: [
      {
        surface: "Portable Rust",
        expected: "required",
        evidence_paths: ["crates/ugoite-konase/src/engine.rs"],
      },
      {
        surface: "WASM",
        expected: "required",
        evidence_paths: ["crates/ugoite-wasm/src/lib.rs"],
      },
      {
        surface: "CLI Host",
        expected: "required",
        evidence_paths: ["crates/ugoite-cli/src/commands/konase.rs"],
      },
      {
        surface: "Browser Host",
        expected: "required",
        evidence_paths: [
          "frontend/src/lib/konase/host.ts",
          "frontend/src/components/konase/KonasePanel.tsx",
        ],
      },
    ],
    test_selectors: [
      {
        path: "crates/ugoite-konase/src/engine.rs",
        selector: "selected_resources_are_normalized_into_start_context_only",
      },
      {
        path: "crates/ugoite-konase/src/engine.rs",
        selector: "selected_resources_keep_first_duplicate_and_enforce_limit",
      },
      {
        path: "crates/ugoite-wasm/src/lib.rs",
        selector:
          "konase_protocol_creates_deterministic_state_and_steps_without_io",
      },
      {
        path: "crates/ugoite-cli/src/commands/konase.rs",
        selector:
          "selected_resource_is_read_before_model_and_normalized_context_is_sent",
      },
      {
        path: "frontend/src/lib/konase/host.test.ts",
        selector:
          "previews only selected portable Context and starts the model only after confirmation",
      },
      {
        path: "frontend/src/lib/konase/host.test.ts",
        selector:
          "fails closed on a denied or mismatched selected resource before model dispatch",
      },
      {
        path: "frontend/src/components/konase/KonasePanel.test.tsx",
        selector:
          "REQ-UX-LIST-001: keeps resource URIs internal and shows human-readable Context preview labels",
      },
    ],
    availability: "existing",
    reason:
      "Rust, WASM, CLI, and Browser Host tests consume the same explicit Form and Entry fixture; the projection locates claims and selectors but does not assert execution or authorization.",
    follow_up_issue: null,
  },
  {
    id: "konase-host-confirmation",
    label: "Konase Host / confirmation",
    host_resource: ["AskConfirmation", "ugoite.save", "ugoite.delete"],
    requirement_criterion_refs: [
      "REQ-API-017#criterion.request-scoped-write-approval",
      "REQ-API-017#criterion.receipt-gated-knowledge-outcome",
    ],
    artifact_paths: [
      "crates/ugoite-konase/src/lib.rs",
      "crates/ugoite-cli/src/commands/konase.rs",
      "frontend/src/lib/konase/host.ts",
      "frontend/src/components/konase/KonasePanel.tsx",
      "docs/architecture/boundaries/konase.md",
    ],
    surface_expectations: [
      {
        surface: "CLI Host",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/commands/konase.rs",
          "crates/ugoite-konase/src/lib.rs",
        ],
      },
      {
        surface: "Browser Host",
        expected: "required",
        evidence_paths: [
          "frontend/src/lib/konase/host.ts",
          "frontend/src/components/konase/KonasePanel.tsx",
        ],
      },
    ],
    test_selectors: [
      {
        path: "crates/ugoite-cli/src/commands/konase.rs",
        selector: "denied_noninteractive_write_sends_no_mcp_call",
      },
      {
        path: "crates/ugoite-cli/src/commands/konase.rs",
        selector: "mcp_write_failures_preserve_unknown_vs_invalid_receipt",
      },
      {
        path: "frontend/src/lib/konase/host.test.ts",
        selector:
          "denies a write without dispatch and consumes each approval once",
      },
      {
        path: "frontend/src/lib/konase/host.test.ts",
        selector:
          "does not report saved or undoable when a save receipt is missing",
      },
      {
        path: "frontend/src/lib/konase/host.test.ts",
        selector:
          "preserves a confirmed save and its Undo when a later write is denied",
      },
    ],
    availability: "existing",
    reason:
      "Both Hosts implement request-scoped approval and receipt-gated Knowledge outcomes; broader later-failure and authorization-revocation compositions remain tracked independently.",
    follow_up_issue: null,
  },
  {
    id: "portable-frontend-protocol",
    label: "Portable frontend protocol",
    operations: [],
    requirement_criterion_refs: [
      "REQ-API-015#criterion.local-remote-parity",
    ],
    artifact_paths: [
      "frontend/src/lib/ugoite-client/protocol.ts",
      "frontend/src/lib/generated/operation-registry.ts",
      "crates/ugoite-api-client/src/lib.rs",
      "crates/ugoite-wasm/src/lib.rs",
      "crates/ugoite-cli/src/http.rs",
      "crates/ugoite-server/src/openapi.json",
    ],
    surface_expectations: [
      {
        surface: "Browser",
        expected: "required",
        evidence_paths: ["frontend/src/lib/ugoite-client/protocol.ts"],
      },
      {
        surface: "WASM",
        expected: "required",
        evidence_paths: ["crates/ugoite-wasm/src/lib.rs"],
      },
      {
        surface: "CLI remote",
        expected: "required",
        evidence_paths: [
          "crates/ugoite-cli/src/http.rs",
          "crates/ugoite-api-client/src/lib.rs",
        ],
      },
    ],
    test_selectors: [
      {
        path: "frontend/src/lib/ugoite-client/protocol.test.ts",
        selector:
          "REQ-API-001: exposes the expected ABI version and operation manifest",
      },
    ],
    availability: "existing",
    reason:
      "Browser operation names and the WASM operation inventory derive from the Rust registry. Per-operation reachability, E2E execution, and authorization have separate evidence.",
    follow_up_issue: null,
  },
];

/**
 * JOURNEY-KNOWLEDGE-001 capability seed. Operations come from the portable
 * inventory; requirement strings point at Mitase criteria owned elsewhere.
 */
export const JOURNEY_CAPABILITIES: JourneyCapability[] = [
  {
    id: "space-establish",
    checkpoint: "Space",
    operations: ["space.create", "space.list", "space.get"],
    requirement: "REQ-API-001#criterion.space-lifecycle",
  },
  {
    id: "form-establish",
    checkpoint: "Form",
    operations: ["form.upsert", "form.list", "form.get"],
    requirement: "REQ-JOURNEY-001#criterion.form-establish",
  },
  {
    id: "entry-create",
    checkpoint: "Entry create",
    operations: ["entry.create", "entry.list", "entry.get"],
    requirement: "REQ-ENTRY-001#criterion.creation",
  },
  {
    id: "entry-edit",
    checkpoint: "Entry edit",
    operations: ["entry.update"],
    requirement: "REQ-ENTRY-003#criterion.update",
  },
  {
    id: "search-keyword",
    checkpoint: "Search",
    operations: ["entry.query"],
    requirement: "REQ-SRCH-001#criterion.keyword-search",
  },
  {
    id: "entry-history",
    checkpoint: "History",
    operations: ["entry.history", "entry.revision"],
    requirement: "REQ-ENTRY-005#criterion.history",
  },
  {
    id: "entry-restore",
    checkpoint: "Restore",
    operations: ["entry.restore"],
    requirement: "REQ-ENTRY-005#criterion.history",
  },
];

/** CLI core service methods mapped to the portable operations they fulfil. */
export const SERVICE_METHOD_OPERATIONS: Record<string, string> = {
  create_operator_space: "space.create",
  list_space_ids: "space.list",
  get_space: "space.get",
  upsert_form: "form.upsert",
  upsert_form_result: "form.upsert",
  list_forms: "form.list",
  get_form: "form.get",
  list_entries: "entry.list",
  get_entry: "entry.get",
  create_entry: "entry.create",
  update_entry: "entry.update",
  delete_entry: "entry.delete",
  entry_history: "entry.history",
  entry_revision: "entry.revision",
  restore_entry: "entry.restore",
  query_entry_page: "entry.query",
};

const OPERATION_PATTERN = /"([a-z][a-z0-9_.]+)"/g;

function quotedOperations(block: string): string[] {
  return [...block.matchAll(OPERATION_PATTERN)].map((match) => match[1]);
}

async function* walk(dir: URL): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    // Recover a child URL from the directory URL and entry name.
    const child = new URL(entry.name, `${dir.href.replace(/\/$/, "")}/`);
    if (entry.isDirectory) {
      if (["node_modules", "target", ".output", "dist"].includes(entry.name)) {
        continue;
      }
      yield* walk(child);
      continue;
    }
    yield decodeURIComponent(child.pathname);
  }
}

async function readUnderRoot(relativePath: string): Promise<string> {
  return await Deno.readTextFile(new URL(relativePath, ROOT));
}

async function collectFiles(
  relativeDir: string,
  suffix: string,
): Promise<string[]> {
  const files: string[] = [];
  for await (const path of walk(new URL(relativeDir, ROOT))) {
    if (path.endsWith(suffix)) files.push(path);
  }
  return files.sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the stable machine contract before projecting any graph values. */
export function parseMitaseGraphReport(value: unknown): MitaseGraphReport {
  if (!isRecord(value)) throw new Error("Mitase graph report is not an object");
  if (value.schema_version !== "mitase/cli/v2") {
    throw new Error("Mitase graph report schema_version is not mitase/cli/v2");
  }
  if (value.operation !== "report graph") {
    throw new Error("Mitase graph report operation is not report graph");
  }
  if (value.status !== "complete" && value.status !== "partial") {
    throw new Error(
      `Mitase graph report has unsupported status: ${value.status}`,
    );
  }
  const data = value.data;
  if (!isRecord(data)) throw new Error("Mitase graph report data is missing");
  if (data.contract_version !== "mitase/graph-report/v2") {
    throw new Error(
      "Mitase graph report contract_version is not mitase/graph-report/v2",
    );
  }
  if (typeof data.snapshot_id !== "string" || !data.snapshot_id.trim()) {
    throw new Error("Mitase graph report snapshot_id is missing");
  }
  if (typeof data.active_profile !== "string" || !data.active_profile.trim()) {
    throw new Error("Mitase graph report active_profile is missing");
  }
  if (!Array.isArray(data.items) || !Array.isArray(data.profiles)) {
    throw new Error("Mitase graph report items or profiles are missing");
  }
  if (data.profiles.some((profile) => !isRecord(profile))) {
    throw new Error("Mitase graph report contains a malformed profile");
  }
  const profileNames = data.profiles.map((profile) => profile.profile);
  const matchingProfiles = profileNames.filter((profile) =>
    profile === data.active_profile
  );
  if (matchingProfiles.length !== 1) {
    throw new Error(
      `Mitase graph report must contain exactly one active profile ${data.active_profile}`,
    );
  }
  if (
    profileNames.some((profile) => typeof profile !== "string" || !profile) ||
    new Set(profileNames).size !== profileNames.length
  ) {
    throw new Error("Mitase graph report profiles must have unique identities");
  }
  return value as unknown as MitaseGraphReport;
}

async function readMitaseGraphReport(): Promise<MitaseGraphReport> {
  const rootPath = decodeURIComponent(new URL(ROOT).pathname);
  const result = await new Deno.Command("./scripts/mitase", {
    args: ["report", "graph", "."],
    cwd: rootPath,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = new TextDecoder().decode(result.stdout).trim();
  const stderr = new TextDecoder().decode(result.stderr).trim();
  if (result.code !== 0) {
    const detail = stdout || stderr || `exit code ${result.code}`;
    throw new Error(`Mitase report graph failed: ${detail}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Mitase report graph did not emit JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return parseMitaseGraphReport(value);
}

interface ResolvedGraph {
  profile: MitaseGraphProfile;
  profiles: MitaseGraphProfile[];
  metadata: MitaseGraphMetadata;
  issues: string[];
  criteria: Map<
    string,
    { item: MitaseGraphItem; criterion: MitaseGraphCriterion }
  >;
  targets: Map<string, MitaseGraphTarget>;
}

function resolveGraph(report: MitaseGraphReport): ResolvedGraph {
  const profile = report.data.profiles.find((candidate) =>
    candidate.profile === report.data.active_profile
  );
  if (!profile) {
    throw new Error(
      `Mitase graph report active profile ${report.data.active_profile} is missing`,
    );
  }
  const profileMetadata: MitaseGraphProfileMetadata[] = report.data.profiles
    .map(
      (candidate) => ({
        profile: candidate.profile ?? "unknown",
        inventoryCompleteness: candidate.inventory?.completeness ?? "unknown",
        scopes: (candidate.inventory?.scopes ?? []).map((scope) => ({
          provider: scope.provider ?? "unknown",
          scope: scope.scope ?? "unknown",
          ...(scope.root ? { root: scope.root } : {}),
          status: scope.status ?? "unknown",
        })),
        proofAssessmentAvailable: Boolean(candidate.proofs),
        obligationCount: candidate.proofs?.obligations?.length ?? 0,
        nativeTestCount: candidate.proofs?.native_tests?.length ?? 0,
      }),
    );
  const inventoryCompleteness = profile.inventory?.completeness ?? "unknown";
  const metadata: MitaseGraphMetadata = {
    contractVersion: report.data.contract_version,
    snapshotId: report.data.snapshot_id,
    status: report.status,
    activeProfile: report.data.active_profile,
    inventoryCompleteness,
    profiles: profileMetadata,
  };
  const issues: string[] = [];
  if (report.status !== "complete") {
    issues.push(`Mitase graph report status is ${report.status}`);
  }
  for (const candidate of profileMetadata) {
    if (candidate.inventoryCompleteness !== "complete") {
      issues.push(
        `configured inventory profile ${candidate.profile} completeness is ${candidate.inventoryCompleteness}`,
      );
    }
    if (!candidate.proofAssessmentAvailable) {
      issues.push(
        `configured profile ${candidate.profile} has no Proof assessment`,
      );
    }
    for (const scope of candidate.scopes) {
      if (scope.status !== "complete") {
        issues.push(
          `configured profile ${candidate.profile} scope ${scope.provider}:${scope.scope} status is ${scope.status}`,
        );
      }
    }
  }

  const criteria = new Map<
    string,
    { item: MitaseGraphItem; criterion: MitaseGraphCriterion }
  >();
  const targets = new Map<string, MitaseGraphTarget>();
  for (const item of report.data.items) {
    for (const criterion of item.criteria ?? []) {
      if (criterion.id) criteria.set(criterion.id, { item, criterion });
    }
    for (const binding of item.bindings ?? []) {
      for (const target of binding.targets ?? []) {
        if (target.id) targets.set(target.id, target);
      }
    }
  }
  return {
    profile,
    profiles: report.data.profiles,
    metadata,
    issues,
    criteria,
    targets,
  };
}

function proofReference(proof?: MitaseGraphProofRef): string | undefined {
  return proof?.criterion && proof.id
    ? `${proof.criterion}/proof.${proof.id}`
    : undefined;
}

function hasProof(
  proofs: MitaseGraphProofRef[] | undefined,
  expected: MitaseGraphProofRef | undefined,
): boolean {
  return Boolean(
    expected?.criterion && expected.id &&
      proofs?.some((proof) =>
        proof.criterion === expected.criterion && proof.id === expected.id
      ),
  );
}

interface ResolvedProofOwner {
  proof: string;
  identity: string;
  targets: string[];
  e2eSelectors: Array<{ file: string; name: string }>;
}

interface CriterionEvidence {
  applicable: boolean;
  proofRefs: string[];
  owners: ResolvedProofOwner[];
  unresolved: string[];
}

function criterionEvidence(
  graph: ResolvedGraph,
  profile: MitaseGraphProfile,
  criterionRef: string,
  requireObligation: boolean,
): CriterionEvidence {
  const declaredVerificationTargets = new Set(
    graph.criteria.get(criterionRef)?.criterion.verification_targets ?? [],
  );
  const obligations = (profile.proofs?.obligations ?? []).filter(
    (obligation) => obligation.assessment?.criterion === criterionRef,
  );
  const proofRefs: string[] = [];
  const owners: ResolvedProofOwner[] = [];
  const unresolved: string[] = [];
  if (!profile.proofs) {
    if (requireObligation) {
      unresolved.push(`${profile.profile} has no graph Proof assessment`);
    }
    return { applicable: false, proofRefs, owners, unresolved };
  }
  for (const obligation of obligations) {
    const proofAssessments = obligation.assessment?.proofs ?? [];
    if (proofAssessments.length === 0) {
      unresolved.push(`${criterionRef} has no graph Proof assessment`);
    }
    for (const proofAssessment of proofAssessments) {
      const proof = proofReference(proofAssessment.proof);
      if (!proof || !proofAssessment.proof) {
        unresolved.push(`${criterionRef} has a Proof with no stable identity`);
        continue;
      }
      proofRefs.push(proof);
      for (const owner of proofAssessment.owners ?? []) {
        if (!owner.identity) {
          unresolved.push(`${proof} has an owner with no native identity`);
          continue;
        }
        const nativeTest = profile.proofs?.native_tests?.find((test) =>
          test.identity === owner.identity
        );
        if (
          !nativeTest || nativeTest.status !== "owned" ||
          nativeTest.applicability !== "active" ||
          !hasProof(nativeTest.proofs, proofAssessment.proof)
        ) {
          unresolved.push(
            `${proof} owner ${owner.identity} is not active and owned`,
          );
          continue;
        }
        const targetIds = owner.targets ?? [];
        if (targetIds.length === 0) {
          unresolved.push(`${proof} owner ${owner.identity} has no target`);
          continue;
        }
        const resolvedTargets: string[] = [];
        const e2eSelectors: Array<{ file: string; name: string }> = [];
        for (const targetId of targetIds) {
          if (!declaredVerificationTargets.has(targetId)) {
            unresolved.push(
              `${proof} owner target is not listed by ${criterionRef}`,
            );
            continue;
          }
          const target = graph.targets.get(targetId);
          if (!target?.path) {
            unresolved.push(`${proof} owner target ${targetId} is unresolved`);
            continue;
          }
          const label = target.selector?.name
            ? `${target.path} :: ${target.selector.name}`
            : target.path;
          resolvedTargets.push(label);
          if (
            target.path.startsWith("e2e/") &&
            target.selector?.kind === "test" && target.selector.name
          ) {
            e2eSelectors.push({
              file: target.path,
              name: target.selector.name,
            });
          }
        }
        if (resolvedTargets.length === targetIds.length) {
          owners.push({
            proof,
            identity: owner.identity,
            targets: resolvedTargets.sort(),
            e2eSelectors,
          });
        }
      }
      if ((proofAssessment.owners ?? []).length === 0) {
        unresolved.push(`${proof} has no resolved native owner`);
      }
    }
  }
  if (obligations.length === 0 && requireObligation) {
    unresolved.push(`${criterionRef} has no graph Proof obligation`);
  }
  return {
    applicable: obligations.length > 0,
    proofRefs: [...new Set(proofRefs)].sort(),
    owners: owners.sort((left, right) =>
      left.proof.localeCompare(right.proof) ||
      left.identity.localeCompare(right.identity)
    ),
    unresolved: [...new Set(unresolved)].sort(),
  };
}

function profileCriterionEvidence(
  graph: ResolvedGraph,
  criterionRef: string,
): ProfileCriterionEvidence[] {
  return graph.profiles.map((profile) => {
    const evidence = criterionEvidence(
      graph,
      profile,
      criterionRef,
      profile.profile === graph.metadata.activeProfile,
    );
    return {
      profile: profile.profile ?? "unknown",
      applicable: evidence.applicable,
      proof_refs: evidence.proofRefs,
      proof_owners: evidence.owners.map((owner) =>
        `${owner.proof}: ${owner.targets.join(", ")}`
      ),
      unresolved: evidence.unresolved,
    };
  });
}

function implementationTargets(
  graph: ResolvedGraph,
  profile: MitaseGraphProfile,
  criterionRef: string,
): { found: string[]; unresolved: string[] } {
  const selected = graph.criteria.get(criterionRef)?.criterion;
  const found: string[] = [];
  const unresolved: string[] = [];
  for (const targetId of selected?.implementation_targets ?? []) {
    const target = graph.targets.get(targetId);
    const assessment = profile.target_assessments?.find((candidate) =>
      candidate.target === targetId
    );
    if (!target?.path || assessment?.status !== "current") {
      unresolved.push(`${criterionRef} implementation target is unresolved`);
      continue;
    }
    found.push(
      target.selector?.name
        ? `${target.path} :: ${target.selector.name}`
        : target.path,
    );
  }
  return { found: [...new Set(found)].sort(), unresolved };
}

/**
 * Classify one capability. Graph resolution is separate from source
 * reachability and declared evidence; none records a test execution result.
 */
export function classify(
  operationsPresent: {
    frontend: boolean;
    cliCore: boolean;
    cliRemote: boolean;
  },
  sharedSemantics: boolean,
  e2eMissing: string[],
  mitaseFound: string[],
  unresolved: string[] = [],
): { state: CapabilityState; note: string } {
  if (!sharedSemantics) {
    return {
      state: "semantic-drift",
      note: "At least one operation is absent from the portable registry.",
    };
  }
  if (unresolved.length > 0) {
    return {
      state: "unresolved",
      note: `Mitase graph projection unresolved: ${unresolved.join("; ")}.`,
    };
  }
  const missing = (Object.entries(operationsPresent) as Array<
    [keyof typeof operationsPresent, boolean]
  >).filter(([, present]) => !present).map(([surface]) => surface);
  if (missing.length > 0) {
    return {
      state: "surface-gap",
      note: `Missing on: ${missing.join(", ")}.`,
    };
  }
  if (e2eMissing.length > 0 || mitaseFound.length === 0) {
    const parts: string[] = [];
    if (e2eMissing.length > 0) {
      parts.push(`e2e evidence missing: ${e2eMissing.join("; ")}`);
    }
    if (mitaseFound.length === 0) {
      parts.push("resolved Mitase Proof owner missing");
    }
    return { state: "evidence-gap", note: `${parts.join(". ")}.` };
  }
  return {
    state: "verified",
    note: "All surfaces reach the outcome with exact evidence attached.",
  };
}

export async function buildReport(
  graphReport: MitaseGraphReport,
): Promise<CapabilityReport> {
  const operations = new Set<string>(UGOITE_API_OPERATIONS);
  const graph = resolveGraph(graphReport);

  // Frontend: quoted portable operations referenced under frontend/src/lib.
  const frontendOps = new Set<string>();
  for (const path of await collectFiles("frontend/src/lib/", ".ts")) {
    if (path.endsWith(".test.ts") || path.endsWith(".test.tsx")) continue;
    if (path.includes("/generated/")) continue;
    const content = await Deno.readTextFile(path);
    for (const op of quotedOperations(content)) {
      if (operations.has(op)) frontendOps.add(op);
    }
  }

  // CLI: remote via http::execute (compat path) or the target-aware
  // http::execute[_bytes|_multipart|_form_upsert][_for_target] boundary, core via UgoiteService methods.
  const cliRemoteOps = new Set<string>();
  const cliCoreOps = new Set<string>();
  for (const path of await collectFiles("crates/ugoite-cli/src/", ".rs")) {
    const content = await Deno.readTextFile(path);
    for (
      const match of content.matchAll(
        /http::execute(?:_bytes|_multipart|_form_upsert)?(?:_for_target)?\s*\(/g,
      )
    ) {
      const window = content.slice(match.index ?? 0, (match.index ?? 0) + 300);
      const operation = match[0].includes("execute_form_upsert")
        ? "form.upsert"
        : quotedOperations(window).find((candidate) => candidate.includes("."));
      if (operation && operations.has(operation)) cliRemoteOps.add(operation);
    }
    for (const match of content.matchAll(/service\s*\.\s*([a-z_]+)/g)) {
      const operation = SERVICE_METHOD_OPERATIONS[match[1]];
      if (operation) cliCoreOps.add(operation);
    }
  }

  const capabilities: CapabilityRow[] = [];
  for (const capability of JOURNEY_CAPABILITIES) {
    const sharedSemantics = capability.operations.every((op) =>
      operations.has(op)
    );
    const frontend = capability.operations.every((op) => frontendOps.has(op));
    const cliCore = capability.operations.every((op) => cliCoreOps.has(op));
    const cliRemote = capability.operations.every((op) => cliRemoteOps.has(op));

    const e2eEvidenceFound: string[] = [];
    const e2eEvidenceMissing: string[] = [];
    const journeyCriterion = `REQ-JOURNEY-001#criterion.${capability.id}`;
    const criterion = graph.criteria.get(journeyCriterion);
    const rowIssues: string[] = [];
    if (!criterion) {
      rowIssues.push(`${journeyCriterion} is missing from the graph`);
    } else if (!criterion.criterion.statement?.trim()) {
      rowIssues.push(`${journeyCriterion} has no Criterion statement`);
    }
    const evidence = criterionEvidence(
      graph,
      graph.profile,
      journeyCriterion,
      true,
    );
    const profileEvidence = profileCriterionEvidence(graph, journeyCriterion);
    for (const profile of profileEvidence) {
      if (profile.unresolved.length > 0) {
        rowIssues.push(
          ...profile.unresolved.map((issue) => `${profile.profile}: ${issue}`),
        );
      }
    }
    const selectors = [...new Map(
      evidence.owners.flatMap((owner) => owner.e2eSelectors).map((selector) => [
        `${selector.file}\0${selector.name}`,
        selector,
      ]),
    ).values()].sort((left, right) =>
      left.file.localeCompare(right.file) || left.name.localeCompare(right.name)
    );
    for (const selector of selectors) {
      let content: string;
      try {
        content = await readUnderRoot(selector.file);
      } catch {
        e2eEvidenceMissing.push(`${selector.file} is unreadable`);
        continue;
      }
      if (content.includes(`test(${JSON.stringify(selector.name)}`)) {
        e2eEvidenceFound.push(`${selector.file} :: ${selector.name}`);
      } else {
        e2eEvidenceMissing.push(`${selector.file} :: ${selector.name}`);
      }
    }
    if (selectors.length === 0) {
      e2eEvidenceMissing.push(
        `no active Proof owner resolves to an E2E selector for ${journeyCriterion}`,
      );
    }
    const source = criterion?.item.source;
    const mitaseEvidenceFound = evidence.owners.map((owner) =>
      `${source ?? "Mitase graph"} resolves ${owner.proof} to ${
        owner.targets.join(", ")
      }`
    );
    const mitaseEvidenceMissing = evidence.unresolved;

    const { state, note } = classify(
      { frontend, cliCore, cliRemote },
      sharedSemantics,
      e2eEvidenceMissing,
      mitaseEvidenceFound,
      rowIssues,
    );
    capabilities.push({
      id: capability.id,
      checkpoint: capability.checkpoint,
      operations: capability.operations,
      requirement: capability.requirement,
      outcome: criterion?.criterion.statement ??
        "Unresolved Criterion statement",
      frontend,
      cliCore,
      cliRemote,
      sharedSemantics,
      e2eEvidenceFound,
      e2eEvidenceMissing,
      mitaseEvidenceFound,
      mitaseEvidenceMissing,
      profileEvidence,
      state,
      note,
    });
  }

  const issues = [
    ...graph.issues,
    ...capabilities.flatMap((capability) =>
      capability.state === "unresolved"
        ? [
          `${capability.requirement}: ${capability.note}`,
        ]
        : []
    ),
  ];
  const status = issues.length === 0 ? "complete" : "partial";

  return {
    journey: JOURNEY_ID,
    inventorySize: UGOITE_API_OPERATIONS.length,
    status,
    executionStatus: "not-run",
    graph: graph.metadata,
    issues,
    capabilities,
  };
}

export function validatePreflightSeedShape(
  seed: PreflightRowSeed,
  knownOperations: readonly string[],
): string[] {
  const errors: string[] = [];
  const operations = seed.operations ?? [];
  if (new Set(operations).size !== operations.length) {
    errors.push("duplicate operation in row");
  }
  for (const operation of operations) {
    if (!knownOperations.includes(operation)) {
      errors.push(`unknown operation: ${operation}`);
    }
  }
  if (
    seed.surface_expectations.some((item) =>
      item.expected === "not-required" &&
      (!item.reason?.trim() || item.evidence_paths.length === 0)
    )
  ) {
    errors.push("not-required surface lacks evidence or a reason");
  }
  return errors;
}

export function selectorLocated(source: string, selector: string): boolean {
  return selector.trim().length > 0 && source.includes(selector);
}

export async function buildPreflightReport(
  graphReport: MitaseGraphReport,
): Promise<PreflightReport> {
  const graph = resolveGraph(graphReport);
  const rows: PreflightRow[] = [];
  const graphIssues: string[] = [...graph.issues];

  for (const seed of PREFLIGHT_ROWS) {
    const rowErrors: string[] = [];
    const rowGraphUnresolved: string[] = [];
    const operationNames = seed.id === "portable-frontend-protocol"
      ? [...UGOITE_API_OPERATIONS]
      : seed.operations ?? [];
    rowErrors.push(...validatePreflightSeedShape(seed, UGOITE_API_OPERATIONS));
    const graphImplementationTargets = new Set<string>();
    const evidenceByProfile = new Map<string, {
      applicable: boolean;
      proofRefs: Set<string>;
      proofOwners: Set<string>;
      unresolved: Set<string>;
    }>(graph.profiles.map((profile) => [profile.profile ?? "unknown", {
      applicable: false,
      proofRefs: new Set<string>(),
      proofOwners: new Set<string>(),
      unresolved: new Set<string>(),
    }]));
    for (const ref of seed.requirement_criterion_refs) {
      const selected = graph.criteria.get(ref);
      if (!selected) {
        rowGraphUnresolved.push(`${ref} is missing from the graph`);
        continue;
      }
      const implementation = implementationTargets(graph, graph.profile, ref);
      for (const target of implementation.found) {
        graphImplementationTargets.add(target);
      }
      rowGraphUnresolved.push(...implementation.unresolved);
      if (
        implementation.found.length === 0 &&
        !["not-implemented", "intentionally-not-required"].includes(
          seed.availability,
        )
      ) {
        rowGraphUnresolved.push(`${ref} has no resolved implementation target`);
      }
      for (const profile of graph.profiles) {
        const profileName = profile.profile ?? "unknown";
        const evidence = criterionEvidence(
          graph,
          profile,
          ref,
          profileName === graph.metadata.activeProfile,
        );
        const bucket = evidenceByProfile.get(profileName)!;
        bucket.applicable ||= evidence.applicable;
        for (const proof of evidence.proofRefs) bucket.proofRefs.add(proof);
        for (const owner of evidence.owners) {
          bucket.proofOwners.add(
            `${owner.proof}: ${owner.targets.join(", ")}`,
          );
        }
        for (const issue of evidence.unresolved) {
          bucket.unresolved.add(`${ref}: ${issue}`);
        }
      }
    }
    const profile_evidence: ProfileCriterionEvidence[] = [...evidenceByProfile]
      .map(([profile, evidence]) => ({
        profile,
        applicable: evidence.applicable,
        proof_refs: [...evidence.proofRefs].sort(),
        proof_owners: [...evidence.proofOwners].sort(),
        unresolved: [...evidence.unresolved].sort(),
      }));
    for (const profile of profile_evidence) {
      rowGraphUnresolved.push(
        ...profile.unresolved.map((issue) => `${profile.profile}: ${issue}`),
      );
    }
    const activeProfileEvidence = evidenceByProfile.get(
      graph.metadata.activeProfile,
    );
    const graphProofRefs = activeProfileEvidence?.proofRefs ??
      new Set<string>();
    const graphProofOwners = activeProfileEvidence?.proofOwners ??
      new Set<string>();
    if (rowGraphUnresolved.length > 0) {
      rowErrors.push("unresolved Mitase Criterion/Proof/target projection");
      graphIssues.push(
        `${seed.id}: ${[...new Set(rowGraphUnresolved)].join("; ")}`,
      );
    }

    const artifactFound: string[] = [];
    const artifactMissing: string[] = [];
    for (const path of seed.artifact_paths) {
      try {
        await readUnderRoot(path);
        artifactFound.push(path);
      } catch {
        artifactMissing.push(path);
      }
    }
    const selectorFound: string[] = [];
    const selectorMissing: string[] = [];
    for (const { path, selector } of seed.test_selectors) {
      try {
        const source = await readUnderRoot(path);
        (selectorLocated(source, selector) ? selectorFound : selectorMissing)
          .push(
            `${path} :: ${selector}`,
          );
      } catch {
        selectorMissing.push(`${path} :: ${selector}`);
      }
    }
    const hasDeclaredEvidence = graphProofRefs.size > 0 ||
      seed.test_selectors.length > 0;
    const hasSourceEvidence = artifactFound.length > 0 &&
      rowErrors.length === 0;
    const evidence_status: PreflightEvidenceStatus = rowErrors.length > 0 ||
        artifactMissing.length > 0 || selectorMissing.length > 0
      ? "missing"
      : !hasDeclaredEvidence
      ? "not-run"
      : hasSourceEvidence
      ? "source-located"
      : "declared";
    const surface_observations: PreflightSurfaceObservation[] = seed
      .surface_expectations.map((expectation) => {
        const evidence = expectation.evidence_paths.filter((path) =>
          artifactFound.includes(path)
        );
        return {
          surface: expectation.surface,
          expected: expectation.expected,
          observed: expectation.evidence_paths.length > 0 &&
              evidence.length === expectation.evidence_paths.length
            ? true
            : null,
          evidence,
          ...(expectation.reason ? { reason: expectation.reason } : {}),
        };
      });
    const hasMissingRequiredSurface = surface_observations.some((item) =>
      item.expected === "required" && item.observed === null
    );
    if (hasMissingRequiredSurface && seed.availability === "existing") {
      rowErrors.push("required surface source not located");
    }
    const resultAvailability = rowErrors.length > 0
      ? "unresolved"
      : seed.availability;
    rows.push({
      ...seed,
      operations: operationNames,
      scope: PREFLIGHT_SCOPE,
      implementation_targets: [...graphImplementationTargets].sort(),
      proof_refs: [...graphProofRefs].sort(),
      proof_owners: [...graphProofOwners].sort(),
      profile_evidence,
      graph_unresolved: [...new Set(rowGraphUnresolved)].sort(),
      surface_observations,
      availability: resultAvailability,
      reason: rowErrors.length > 0
        ? `${seed.reason} Projection issues: ${rowErrors.join("; ")}.`
        : seed.reason,
      evidence_status,
      execution_status: "not-run",
    });
  }

  const status = graphIssues.length === 0 ? "complete" : "partial";

  return {
    scope: PREFLIGHT_SCOPE,
    generated_projection: true,
    authority: "not-authority",
    evidence_limit: "static-evidence-not-executed-proof",
    status,
    graph: graph.metadata,
    issues: [...new Set(graphIssues)].sort(),
    inventorySize: UGOITE_API_OPERATIONS.length,
    rows,
  };
}

export function renderMarkdown(report: CapabilityReport): string {
  const lines: string[] = [
    `# Cross-surface capability projection (${report.journey})`,
    "",
    "Generated projection. Outcome semantics stay with Mitase Requirements",
    "and Criteria. The inventory comes from the Rust operation registry.",
    "Proof owners are declarations; this report does not execute tests.",
    "",
    `- Inventory: ${report.inventorySize} operations`,
    `- Projection status: ${report.status}`,
    `- Mitase graph: ${report.graph.contractVersion} / ${report.graph.snapshotId}`,
    `- Active profile: ${report.graph.activeProfile} (${report.graph.inventoryCompleteness})`,
    `- Execution result: ${report.executionStatus}`,
  ];
  lines.push("", "## Configured profile assessments", "");
  for (const profile of report.graph.profiles) {
    const scopes = profile.scopes.map((scope) =>
      `${scope.provider}:${scope.scope}=${scope.status}`
    );
    lines.push(
      `- ${profile.profile}: inventory ${profile.inventoryCompleteness}; scopes ${
        scopes.join(", ") || "none"
      }; Proof obligations ${profile.obligationCount}; native tests ${profile.nativeTestCount}`,
    );
  }
  lines.push(
    "",
    "| Capability | Frontend | CLI core | CLI remote | Shared semantics | Declared evidence | State |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const row of report.capabilities) {
    const check = (value: boolean): string => value ? "yes" : "no";
    const verification = row.e2eEvidenceFound.length > 0 ||
        row.mitaseEvidenceFound.length > 0
      ? "partial"
      : "missing";
    lines.push(
      `| ${row.id} | ${check(row.frontend)} | ${check(row.cliCore)} | ${
        check(row.cliRemote)
      } | ${check(row.sharedSemantics)} | ${verification} | ${row.state} |`,
    );
  }
  lines.push("", "## Notes", "");
  for (const row of report.capabilities) {
    lines.push(`- ${row.id} (${row.state}): ${row.note}`);
    if (row.mitaseEvidenceFound.length > 0) {
      lines.push(
        `  Declared Proof owners: ${row.mitaseEvidenceFound.join("; ")}`,
      );
    }
    if (row.mitaseEvidenceMissing.length > 0) {
      lines.push(
        `  Unresolved Proof owners: ${row.mitaseEvidenceMissing.join("; ")}`,
      );
    }
    for (const profile of row.profileEvidence) {
      if (!profile.applicable && profile.unresolved.length === 0) continue;
      lines.push(
        `  Profile ${profile.profile}: ${
          profile.applicable ? "applicable" : "not current"
        }; Proofs ${profile.proof_refs.join(", ") || "none"}; Owners ${
          profile.proof_owners.join("; ") || "none"
        }`,
      );
      if (profile.unresolved.length > 0) {
        lines.push(
          `  Profile ${profile.profile} unresolved: ${
            profile.unresolved.join("; ")
          }`,
        );
      }
    }
    if (row.e2eEvidenceFound.length > 0) {
      lines.push(`  Located E2E selectors: ${row.e2eEvidenceFound.join("; ")}`);
    }
    if (row.e2eEvidenceMissing.length > 0) {
      lines.push(
        `  Missing E2E selectors: ${row.e2eEvidenceMissing.join("; ")}`,
      );
    }
  }
  if (report.issues.length > 0) {
    lines.push("", "## Projection issues", "");
    for (const issue of report.issues) lines.push(`- ${issue}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderPreflightMarkdown(report: PreflightReport): string {
  const lines = [
    `# Capability preflight projection (${report.scope})`,
    "",
    "Generated projection — not authority; static evidence, not executed proof.",
    "Outcome semantics remain in Mitase Requirements and Criteria.",
    "",
    `- Portable operation inventory: ${report.inventorySize}`,
    `- Projection status: ${report.status}`,
    `- Mitase graph: ${report.graph.contractVersion} / ${report.graph.snapshotId}`,
    `- Active profile: ${report.graph.activeProfile} (${report.graph.inventoryCompleteness})`,
    "- Execution result: not-run",
    "",
    "| ID | Capability | Operations / resource | Availability | Evidence | Follow-up |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  const configuredProfileLines = report.graph.profiles.map((profile) => {
    const scopes = profile.scopes.map((scope) =>
      `${scope.provider}:${scope.scope}=${scope.status}`
    );
    return `- ${profile.profile}: inventory ${profile.inventoryCompleteness}; scopes ${
      scopes.join(", ") || "none"
    }; Proof obligations ${profile.obligationCount}; native tests ${profile.nativeTestCount}`;
  });
  lines.splice(
    lines.length - 2,
    0,
    "## Configured profile assessments",
    "",
    ...configuredProfileLines,
    "",
  );
  for (const row of report.rows) {
    lines.push(
      `| ${row.id} | ${row.label} | ${
        (row.operations ?? []).length === report.inventorySize
          ? `${report.inventorySize} registered operations`
          : (row.operations ?? []).join(", ") ||
            (row.host_resource ?? []).join(", ")
      } | ${row.availability} | ${row.evidence_status} | ${
        row.follow_up_issue ?? "—"
      } |`,
    );
  }
  lines.push("", "## Details", "");
  for (const row of report.rows) {
    lines.push(`### ${row.id}`, "", row.reason, "");
    lines.push(
      `- Criteria: ${row.requirement_criterion_refs.join(", ") || "missing"}`,
    );
    lines.push(
      `- Resolved implementation targets: ${
        row.implementation_targets.join(", ") || "missing"
      }`,
    );
    lines.push(`- Artifacts: ${row.artifact_paths.join(", ") || "missing"}`);
    lines.push(`- Declared Proofs: ${row.proof_refs.join(", ") || "missing"}`);
    lines.push(
      `- Resolved Proof owners: ${row.proof_owners.join("; ") || "missing"}`,
    );
    for (const profile of row.profile_evidence) {
      if (!profile.applicable && profile.unresolved.length === 0) continue;
      lines.push(
        `- Profile ${profile.profile}: ${
          profile.applicable ? "applicable" : "not current"
        }; Proofs ${profile.proof_refs.join(", ") || "none"}; Owners ${
          profile.proof_owners.join("; ") || "none"
        }`,
      );
      if (profile.unresolved.length > 0) {
        lines.push(`  Unresolved: ${profile.unresolved.join("; ")}`);
      }
    }
    lines.push(
      `- Unresolved graph references: ${
        row.graph_unresolved.join("; ") || "none"
      }`,
    );
    lines.push(`- Execution result: ${row.execution_status}`);
    lines.push(
      `- Test selectors: ${
        row.test_selectors.map((item) => `${item.path} :: ${item.selector}`)
          .join(", ") || "not wired"
      }`,
    );
    for (const observation of row.surface_observations) {
      lines.push(
        `- ${observation.surface} (${observation.expected}): ${
          observation.observed === null ? "unresolved" : "source located"
        }${observation.reason ? ` — ${observation.reason}` : ""}`,
      );
      lines.push(
        `  Static source paths: ${
          observation.evidence.join(", ") || "none located"
        }`,
      );
    }
    if (row.follow_up_issue) lines.push(`- Follow-up: ${row.follow_up_issue}`);
    lines.push("");
  }
  if (report.issues.length > 0) {
    lines.push("## Projection issues", "");
    for (const issue of report.issues) lines.push(`- ${issue}`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = new Set(Deno.args);
  try {
    const scopeIndex = Deno.args.indexOf("--scope");
    const scope = scopeIndex >= 0 ? Deno.args[scopeIndex + 1] : undefined;
    if (scope && scope !== PREFLIGHT_SCOPE) {
      throw new Error(`unknown scope: ${scope}`);
    }
    const preflight = scope === PREFLIGHT_SCOPE;
    const graph = await readMitaseGraphReport();
    const report = preflight
      ? await buildPreflightReport(graph)
      : await buildReport(graph);
    if (args.has("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        preflight
          ? renderPreflightMarkdown(report as PreflightReport)
          : renderMarkdown(report as CapabilityReport),
      );
    }
    if (report.status !== "complete") Deno.exit(1);
  } catch (error) {
    console.error(
      `capability projection failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    Deno.exit(1);
  }
}
