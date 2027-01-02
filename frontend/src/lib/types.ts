/**
 * Type definitions for the Ugoite API
 * Based on docs/architecture/data-model/overview.md and docs/architecture/api/rest.md
 */

/** Space metadata */
export interface SpaceStorage {
  type?: string;
  root?: string;
  uri?: string;
  endpoint?: string;
  [key: string]: unknown;
}

export interface StorageConnectionConfig {
  uri: string;
  endpoint?: string;
  [key: string]: unknown;
}

export interface SpaceStorageConfig extends SpaceStorage {
  uri?: string;
  endpoint?: string;
  [key: string]: unknown;
}

/** Space metadata */
export interface Space {
  /** Immutable UUIDv7 used for remote operations and route addressing. */
  space_uid: string;
  /** Durable Space compatibility identity; independent from Product version. */
  space_version?: string;
  slug?: string;
  name: string;
  created_at: string;
  storage?: SpaceStorage;
  storage_config?: SpaceStorageConfig;
  settings?: Record<string, unknown>;
}

/** Space patch payload */
export interface SpacePatchPayload {
  slug?: string;
  name?: string;
  storage_config?: StorageConnectionConfig;
  settings?: Record<string, unknown>;
}

/** Saved model connection profile (metadata only; never carries an API key). */
export interface WorkProfile {
  id: string;
  provider: string;
  base_url: string;
  model_id: string;
  effort?: string | null;
  max_output_tokens?: number | null;
  generation: number;
}

export interface UserPreferences {
  selected_space_id: string | null;
  locale: "en" | "ja" | null;
  work_enabled: boolean | null;
  work_profile: WorkProfile | null;
}

export type UserPreferencesPatchPayload = Partial<UserPreferences>;

export type AuditOutcome = "success" | "deny" | "error";

export type AuditFilters = {
  action: string;
  actorId: string;
  outcome: AuditOutcome | "";
};

export type AuditListQuery = {
  offset: number;
  limit: number;
  action?: string;
  actorId?: string;
  outcome?: AuditOutcome;
};

export interface NodeAuditEvent {
  event_id: string;
  timestamp: string;
  node_id: string;
  subject_account_id: string | null;
  actor_account_id: string | null;
  credential_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  outcome: string;
  request_id: string | null;
  safe_metadata: Record<string, unknown>;
}

export interface SpaceAuditEvent {
  event_id: string;
  timestamp: string;
  space_id: string;
  action: string;
  subject_principal_id: string;
  actor_principal_id: string | null;
  credential_id: string | null;
  outcome: string;
  target_type: string | null;
  target_id: string | null;
  request_method: string | null;
  request_path: string | null;
  request_id: string | null;
  metadata: Record<string, unknown>;
  prev_hash: string;
  event_hash: string;
}

export interface SpaceAuditPage {
  items: SpaceAuditEvent[];
  total: number;
  offset: number;
  limit: number;
}

/** Test connection payload */
export interface TestConnectionPayload {
  storage_config: StorageConnectionConfig;
}

export interface SpaceMember {
  principal: {
    principal_id: string;
    kind: "human" | "agent";
    display_name: string;
    state: "invited" | "active" | "suspended" | "revoked";
    created_at: string;
  };
  role: "owner" | "editor" | "viewer";
  actions: SpaceAction[];
  is_current: boolean;
  created_at: string;
}

export type SpaceAction = "read" | "create" | "update" | "delete" | "share";

export interface SpaceMemberInvitePayload {
  label: string;
  role: "owner" | "editor" | "viewer";
}

export interface SpaceMemberInviteResponse {
  invitation_id: string;
  expires_at: string;
  invitation_url: string;
}

export interface SpaceMemberRoleUpdatePayload {
  role: "owner" | "editor" | "viewer";
}

export interface AgentPrincipal {
  agent_id: string;
  display_name: string;
  description: string;
  sponsor_principal_id: string;
  owner_principal_ids: string[];
  mode: "autonomous" | "delegated" | "both";
  status: "active" | "suspended" | "revoked";
  created_at: string;
  expires_at: string;
  last_used_at?: string;
}

export interface AgentCreatePayload {
  display_name: string;
  description: string;
  mode: "autonomous" | "delegated" | "both";
  public_key_jwk: Record<string, unknown>;
  granted_actions: Array<"read" | "create" | "update">;
  expires_at: string;
}

/** Stable logical asset metadata stored in an AssetReference Form value. */
export interface AssetReference {
  asset_id: string;
  name: string;
  media_type: string;
  size_bytes: number;
  sha256: string;
}

/** Entry record (from index) */
export interface EntryRecord {
  id: string;
  form?: string;
  created_at?: string;
  updated_at: string;
  properties: Record<string, unknown>;
  tags: string[];
  canvas_position?: CanvasPosition;
  checksum?: string;
  author?: string;
  updated_by?: string;
  deleted_by?: string | null;
}

/** Canvas position for spatial view */
export interface CanvasPosition {
  x: number;
  y: number;
}

/** Full entry content */
export interface Entry {
  id: string;
  form?: string;
  tags?: string[];
  canvas_position?: CanvasPosition;
  fields?: Record<string, unknown>;
  extra_attributes?: Record<string, unknown>;
  revision_id: string;
  entry_version?: number;
  created_at: string;
  updated_at: string;
  author?: string;
  updated_by?: string;
  deleted_by?: string | null;
}

/** Rendered content captured for an entry revision. */
export interface EntryRevisionContent {
  revision_id: string;
  parent_revision_id?: string | null;
  timestamp?: string | number;
  form?: string;
  form_id?: string;
  form_version?: number;
  form_definition?: Form;
  tags?: string[];
  operation?: string;
  restored_from?: string | null;
  author?: string;
  updated_by?: string;
  deleted_by?: string | null;
  markdown: string;
  fields?: Record<string, unknown>;
  extra_attributes?: Record<string, unknown>;
}

/** Entry history entry */
export interface EntryRevision {
  revision_id: string;
  change_id?: string;
  timestamp: string | number;
  checksum: string;
  form?: string;
  actor?: string;
  operation?: string;
  entry_version?: number;
  restored_from?: string | null;
  author?: string;
  updated_by?: string;
  deleted_by?: string | null;
}

/** Structured entry fields keyed by field name (typed JSON values). */
export type StructuredEntryFields = Record<string, unknown>;

/** Structured Entry create payload. */
export interface EntryCreatePayload {
  id?: string;
  form?: string;
  tags?: string[];
  fields?: StructuredEntryFields;
  extra_attributes?: StructuredEntryFields;
}

/** Structured Entry update payload. */
export interface EntryUpdatePayload {
  parent_revision_id: string;
  canvas_position?: CanvasPosition;
  form?: string;
  tags?: string[];
  fields?: StructuredEntryFields;
  extra_attributes?: StructuredEntryFields;
}

export interface FormField {
  id?: number;
  type: string;
  required: boolean;
  /** Human label; the backend falls back to the field name when omitted. */
  label?: string;
  /** Semantic role for host-owned Form behavior, when declared. */
  semantic_role?: string;
  /** Deprecated fields remain readable but are not required for new entries. */
  deprecated?: boolean;
  target_form?: string;
  items?: {
    type: string;
    target_form?: string;
  };
  /** Backend-owned stable SQL column; never derive this from the field label. */
  sql_column?: string;
  /** Rust-derived canonical EntryQuery capability metadata. */
  query_capability?: {
    field: { kind: "property"; field_id: number };
    name: string;
    field_type: string;
    filterable: boolean;
    sortable: boolean;
    projectable: boolean;
    supported_operators: Array<
      "equals" | "contains" | "lt" | "lte" | "gt" | "gte"
    >;
  };
}

/** Durable Form policy for values outside the declared fields. */
export type FormExtraAttributesPolicy =
  | "deny"
  | "allow_json"
  | "allow_columns";

export interface Form {
  id?: string;
  name: string;
  /** Backend-owned DataFusion relation; never derive this from the Form name. */
  sql_relation?: string;
  version: number;
  template: string;
  fields: Record<string, FormField>;
  /** Explicit activation for the versioned Tool Package Form contract. */
  tool_package_profile?: number;
  defaults?: Record<string, unknown>;
  /** Transport-preserved server policy. */
  allow_extra_attributes: FormExtraAttributesPolicy;
}

export interface FormCreatePayload {
  name: string;
  version?: number;
  template: string;
  fields: Record<string, FormField>;
  tool_package_profile?: number;
  defaults?: Record<string, unknown>;
  allow_extra_attributes?: FormExtraAttributesPolicy;
}

/** Query request */
export interface QueryRequest {
  filter: Record<string, unknown>;
}

/** SQL variable definition */
export type SqlVariableDefault = string | number | boolean;

export interface SqlVariable {
  type: string;
  name: string;
  description: string;
  default?: SqlVariableDefault;
}

/** Saved SQL entry */
export interface SqlEntry {
  id: string;
  name: string | null;
  kind: "user-query" | "search-history";
  metadata?: SqlMetadata;
  sql: string;
  variables: SqlVariable[];
  created_at: string;
  updated_at: string;
  revision_id: string;
  author?: string;
  updated_by?: string;
  deleted_by?: string | null;
}

export interface SqlCreatePayload {
  name: string | null;
  kind: "user-query" | "search-history";
  metadata?: SqlMetadata;
  sql: string;
  variables: SqlVariable[];
}

export interface SqlUpdatePayload {
  name: string | null;
  kind: "user-query" | "search-history";
  metadata?: SqlMetadata;
  sql: string;
  variables: SqlVariable[];
  parent_revision_id: string;
}

/** Request for one bounded page of the stateless SQL read surface. */
export interface SqlQueryRequest {
  sql: string;
  parameters?: Record<string, unknown>;
  parameter_types?: Record<string, string>;
  include_exact_integer_values?: boolean;
  limit: number;
  continuation?: string;
  saved_sql?: { id: string; revision_id: string };
  binding_base?: { id: string; revision_id: string };
  form_binding_guards?: SqlFormBindingGuard[];
}

/** A page returned by the stateless SQL read surface. */
export interface SqlQueryPage {
  columns: string[];
  rows: unknown[];
  has_more: boolean;
  next?: string;
  /**
   * Server-owned portable column types in `columns` order. Absent only on
   * responses written before the extension; the Browser never infers types
   * from row values.
   */
  result_schema?: SqlResultColumn[];
  /** Exact base-10 integer strings, positionally aligned with rows/columns. */
  exact_integer_rows?: (Array<string | null>)[];
}

/** One SQL output column with its server-mapped portable logical type. */
export interface SqlResultColumn {
  name: string;
  type: SqlResultColumnType;
  /** Whether the planned output can return SQL NULL; omitted by older servers. */
  nullable?: boolean;
}

/** Portable logical type of a SQL output column (server-mapped). */
export type SqlResultColumnType =
  | "string"
  | "boolean"
  | "integer"
  | "float"
  | "date"
  | "timestamp"
  | "decimal"
  | "json";

export interface SqlQueryCountRequest {
  sql: string;
  parameters?: Record<string, unknown>;
  parameter_types?: Record<string, string>;
  saved_sql?: { id: string; revision_id: string };
  binding_base?: { id: string; revision_id: string };
  form_binding_guards?: SqlFormBindingGuard[];
}

/** Request for authorized SQL planning without reading result rows. */
export interface SqlQueryPlanRequest {
  sql: string;
  parameters: Record<string, unknown>;
  parameter_types: Record<string, string>;
  saved_sql?: { id: string; revision_id: string };
  binding_base?: { id: string; revision_id: string };
  form_binding_guards?: SqlFormBindingGuard[];
}

/** Planned, server-owned portable output schema. */
export interface SqlQueryPlan {
  result_schema: SqlResultColumn[];
}

export interface SqlMetadata {
  searchCriteria?: {
    formName: string;
    tags: string[];
    updatedFrom: string;
    updatedTo: string;
    fieldConditions: Array<{
      field: string;
      operator: "equals" | "contains" | "lt" | "lte" | "gt" | "gte";
      value: string;
    }>;
  };
  generatedName?: "untitled";
  bindingVersion?: number;
  formBindings?: SqlFormBinding[];
}

export interface SqlFormBinding {
  name: string;
  formId: string;
}

/** API wire shape guarding an authorized SQL Form binding. */
export interface SqlFormBindingGuard {
  name: string;
  form_id: string;
}

/** API error response */
export interface ApiError {
  detail: string;
}

/** Minimal keyword-search result returned by the backend Entry scan. */
export interface KeywordSearchResult {
  id: string;
  form: string;
  created_at: string | number;
  updated_at: string | number;
}
