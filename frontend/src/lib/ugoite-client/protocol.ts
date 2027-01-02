import initializeWasm from "../generated/ugoite_wasm.wasm?init";
import { apiFetch, type ApiFetchOptions } from "../api";
import type { AssetReference } from "../types";
import {
  exactIntegerSourceValue,
  parseJsonWithNumberSources,
  rawIntegerToken,
} from "../exact-integer";
import {
  classifyMutationOutcome,
  MUTATION_ERROR_CODES,
  type MutationOutcome,
} from "../mutation-outcome";

import type { UgoiteApiOperation } from "../generated/operation-registry";

export {
  UGOITE_API_OPERATIONS,
  type UgoiteApiOperation,
} from "../generated/operation-registry";

type ProtocolHeader = {
  name: string;
  value: string;
};

type PreparedRequest = {
  operation: UgoiteApiOperation;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  headers: ProtocolHeader[];
  body?: string;
  body_kind: "none" | "json" | "multipart";
};

type ProtocolErrorPayload<TCode extends string = string> = {
  kind: string;
  message: string;
  code?: TCode;
  contract_version?: number;
  operation?: string;
  status?: number;
  detail?: unknown;
  payload?: unknown;
};

type ProtocolEnvelope<T, TCode extends string = string> =
  | { ok: true; value: T }
  | { ok: false; error: ProtocolErrorPayload<TCode> };

type UgoiteWasmExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  ugoite_protocol_version(): number;
  ugoite_alloc(length: number): number;
  ugoite_dealloc(pointer: number, length: number): void;
  ugoite_protocol_invoke(pointer: number, length: number): number;
  ugoite_protocol_result_pointer(): number;
  ugoite_protocol_result_length(): number;
  ugoite_protocol_clear_result(): void;
};

export const UGOITE_WASM_PROTOCOL_VERSION = 1;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
let exportsPromise: Promise<UgoiteWasmExports> | undefined;
let loadedExports: UgoiteWasmExports | undefined;

const loadExports = async (): Promise<UgoiteWasmExports> => {
  exportsPromise ??= initializeWasm().then((instance) => {
    const exports = instance.exports as UgoiteWasmExports;
    const protocolVersion = exports.ugoite_protocol_version();
    if (protocolVersion !== UGOITE_WASM_PROTOCOL_VERSION) {
      throw new Error(
        `Unsupported Ugoite WASM protocol version: ${protocolVersion}`,
      );
    }
    loadedExports = exports;
    return exports;
  });
  return await exportsPromise;
};

type ProtocolCommand = Record<string, unknown>;

const invokeProtocolWithExports = <T, TCode extends string = string>(
  exports: UgoiteWasmExports,
  command: ProtocolCommand,
): T => {
  const input = textEncoder.encode(JSON.stringify(command));
  const inputPointer = exports.ugoite_alloc(input.byteLength);

  try {
    new Uint8Array(
      exports.memory.buffer,
      inputPointer,
      input.byteLength,
    ).set(input);
    const status = exports.ugoite_protocol_invoke(
      inputPointer,
      input.byteLength,
    );
    if (status !== 0) {
      throw new Error(`Ugoite WASM protocol invocation failed: ${status}`);
    }

    const outputPointer = exports.ugoite_protocol_result_pointer();
    const outputLength = exports.ugoite_protocol_result_length();
    const output = textDecoder.decode(
      new Uint8Array(
        exports.memory.buffer,
        outputPointer,
        outputLength,
      ).slice(),
    );
    const parsed = parseJsonWithNumberSources<ProtocolEnvelope<T, TCode>>(
      output,
    );
    const envelope = parsed.value;
    if (!envelope.ok) {
      throw new UgoiteApiError<TCode>(envelope.error);
    }
    decodeTypedIntegerResponse(command, envelope.value, parsed.integerSource);
    return envelope.value;
  } finally {
    exports.ugoite_dealloc(inputPointer, input.byteLength);
    exports.ugoite_protocol_clear_result();
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const decodeTypedIntegerResponse = (
  command: ProtocolCommand,
  value: unknown,
  source: (parent: object, key: string) => string | undefined,
): void => {
  if (command.action !== "decode" || !isRecord(value)) return;
  if (
    command.operation === "entry.get" ||
    command.operation === "tool.entries.get"
  ) {
    decodeEntryFieldIntegers(value, source);
  } else if (
    command.operation === "tool.entries.query" && Array.isArray(value.rows)
  ) {
    for (const row of value.rows) {
      if (!isRecord(row)) continue;
      decodeFieldMapIntegers(row.properties, source);
    }
  }
};

/** Preserve unsafe integer tokens in entry scalar fields and scalar lists. */
const decodeEntryFieldIntegers = (
  entry: Record<string, unknown>,
  source: (parent: object, key: string) => string | undefined,
): void => {
  decodeFieldMapIntegers(entry.fields, source);
};

const decodeFieldMapIntegers = (
  fields: unknown,
  source: (parent: object, key: string) => string | undefined,
): void => {
  if (!isRecord(fields)) return;
  const decode = (parent: Record<string, unknown>, key: string): void => {
    if (typeof parent[key] !== "number") return;
    const token = source(parent, key);
    if (!token || !/^-?(?:0|[1-9]\d*)$/.test(token)) return;
    const number = parent[key] as number;
    if (Number.isSafeInteger(number)) return;
    parent[key] = exactIntegerSourceValue(parent, key, source);
  };
  // Nested values (for example ObjectList entries) stay opaque as values,
  // but unsafe integers inside them keep their exact source token as a raw
  // JSON number so an unrelated save cannot round a value nobody edited.
  const decodeNested = (parent: Record<string, unknown>, key: string): void => {
    const value = parent[key];
    if (typeof value === "number") {
      if (Number.isSafeInteger(value)) return;
      const token = source(parent, key);
      if (!token || !/^-?(?:0|[1-9]\d*)$/.test(token)) return;
      // Opaque nested values keep the exact token at any magnitude;
      // rawIntegerToken fails closed where raw JSON is unavailable
      // instead of silently changing the stored type on a later save.
      parent[key] = rawIntegerToken(token);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((_item, index) =>
        decodeNested(
          value as unknown as Record<string, unknown>,
          String(index),
        )
      );
    } else if (isRecord(value)) {
      Object.keys(value).forEach((childKey) => decodeNested(value, childKey));
    }
  };
  for (const [key, field] of Object.entries(fields)) {
    if (Array.isArray(field)) {
      field.forEach((_item, index) => {
        if (typeof _item === "number") {
          decode(field as unknown as Record<string, unknown>, String(index));
        } else {
          decodeNested(
            field as unknown as Record<string, unknown>,
            String(index),
          );
        }
      });
    } else if (isRecord(field)) {
      decodeNested(fields, key);
    } else {
      // Scalars decode here; structured values recurse above.
      decode(fields, key);
    }
  }
};

const invokeProtocol = async <T, TCode extends string = string>(
  command: ProtocolCommand,
): Promise<T> =>
  invokeProtocolWithExports<T, TCode>(await loadExports(), command);

export type KonaseProtocolAction =
  | "konase.version"
  | "konase.new"
  | "konase.step"
  | "konase.context"
  | "konase.preview_write"
  | "konase.validate_mutation_receipt"
  | "konase.resolve_effect";

const KONASE_ACTIONS: ReadonlySet<KonaseProtocolAction> = new Set([
  "konase.version",
  "konase.new",
  "konase.step",
  "konase.context",
  "konase.preview_write",
  "konase.validate_mutation_receipt",
  "konase.resolve_effect",
]);

/**
 * Invoke the portable Konase control-plane protocol in Rust/WASM.
 *
 * JavaScript callers can bypass the TypeScript union at runtime, so reject
 * unsupported actions at this boundary instead of forwarding them.
 */
export const invokeKonase = async <T = unknown>(
  action: KonaseProtocolAction,
  value?: unknown,
): Promise<T> => {
  if (!KONASE_ACTIONS.has(action)) {
    throw new TypeError(`Unsupported Konase action: ${String(action)}`);
  }
  return await invokeProtocol<T>(
    value === undefined ? { action } : { action, value },
  );
};

export type WorkProtocolAction =
  | "work.version"
  | "work.new"
  | "work.step"
  | "work.outcome";

const WORK_ACTIONS: ReadonlySet<WorkProtocolAction> = new Set([
  "work.version",
  "work.new",
  "work.step",
  "work.outcome",
]);

/**
 * Invoke the portable Work control-plane protocol in Rust/WASM
 * (sans-IO state/effects; the JS host executes effects).
 */
export const invokeWork = async <T = unknown>(
  action: WorkProtocolAction,
  value?: unknown,
): Promise<T> => {
  if (!WORK_ACTIONS.has(action)) {
    throw new TypeError(`Unsupported Work action: ${String(action)}`);
  }
  return await invokeProtocol<T>(
    value === undefined ? { action } : { action, value },
  );
};

export const getWasmSupportedOperations = async (): Promise<
  UgoiteApiOperation[]
> => await invokeProtocol<UgoiteApiOperation[]>({ action: "operations" });

/** Validate an AssetReference with the canonical Rust domain implementation. */
export const validateAssetReference = async (
  value: unknown,
): Promise<AssetReference> =>
  await invokeProtocol<AssetReference>({
    action: "domain.validate_asset_reference",
    value,
  });

export type ToolPackageDescriptor = {
  path: string;
  mediaType: string;
  digest: string;
  size: number;
};

export type BuiltToolPackageV1 = {
  rootDigest: string;
  manifestBytesBase64: string;
  configDigest: string;
  configBytesBase64: string;
  descriptors: ToolPackageDescriptor[];
};

export type InspectedToolPackageManifestV1 = {
  rootDigest: string;
  configDigest: string;
  configSize: number;
  descriptors: ToolPackageDescriptor[];
};

const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)),
    );
  }
  return btoa(binary);
};

/** Build a deterministic Package Profile v1 manifest through the Rust domain contract. */
export const buildToolPackageV1 = async (
  entrypoint: string,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<BuiltToolPackageV1> => {
  const encodedFiles = [...files].map(([path, bytes]) => ({
    path,
    content_base64: encodeBase64(bytes),
  }));
  return await invokeProtocol<BuiltToolPackageV1>({
    action: "domain.build_tool_package_v1",
    value: { entrypoint, files: encodedFiles },
  });
};

/** Strictly inspect saved OCI Manifest bytes using the Rust domain contract. */
export const inspectToolPackageManifestV1 = async (
  manifestBytes: Uint8Array,
): Promise<InspectedToolPackageManifestV1> =>
  await invokeProtocol<InspectedToolPackageManifestV1>({
    action: "domain.inspect_tool_package_manifest_v1",
    value: { manifest_bytes_base64: encodeBase64(manifestBytes) },
  });

/** Decode a bounded WASM response field into exact raw Package bytes. */
export const decodeToolPackageBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
};

/** Half-open UTF-8 byte offsets into the UTF-8 encoding of SqlDocument.source. */
export type SqlDocumentSourceRange = {
  start: number;
  end: number;
};

/** Compact tuple: original byte start/end and normalized replacement byte length. */
export type SqlTemplateReplacement = [number, number, number];

export type SqlTemplateNormalization = {
  sql: string;
  parameters: string[];
  replacements: SqlTemplateReplacement[];
  error?: {
    code: "missing_closing_braces" | "invalid_parameter_name";
    range: SqlDocumentSourceRange;
  };
};

export type SqlDocumentTokenKind =
  | "trivia"
  | "comment"
  | "word"
  | "quoted_identifier"
  | "literal"
  | "placeholder"
  | "punctuation"
  | "operator";

export type SqlDocumentToken = {
  kind: SqlDocumentTokenKind;
  range: SqlDocumentSourceRange;
};

export type SqlDocumentNodeKind =
  | "query_statement"
  | "other_statement"
  | "query"
  | "with_clause"
  | "common_table_expression"
  | "set_operation"
  | "set_operation_left"
  | "set_operation_right"
  | "select"
  | "select_list"
  | "select_item"
  | "from_clause"
  | "relation_tree"
  | "join"
  | "where_clause"
  | "group_by_clause"
  | "group_by_item"
  | "having_clause"
  | "order_by_clause"
  | "order_by_item"
  | "limit_clause"
  | "offset_clause"
  | "relation"
  | "table_factor"
  | "identifier_expression"
  | "compound_identifier_expression"
  | "literal_expression"
  | "binary_expression"
  | "unary_expression"
  | "function_expression"
  | "case_expression"
  | "cast_expression"
  | "subquery_expression"
  | "predicate_expression"
  | "nested_expression"
  | "other_expression"
  | "value";

export type SqlDocumentIdentifier = {
  value: string;
  quote_style: string | null;
};

export type SqlDocumentOrderDirection = "asc" | "desc";
export type SqlDocumentNullsOrder = "first" | "last";

export type SqlDocumentLiteralKind =
  | "number"
  | "string"
  | "boolean"
  | "null"
  | "placeholder"
  | "other";

/** Parser-derived syntax metadata; this is not an execution or type contract. */
export type SqlDocumentNodeData =
  | { kind: "projection_alias"; alias: SqlDocumentIdentifier }
  | { kind: "select"; distinct: boolean; distinct_on: boolean }
  | {
    kind: "group_by";
    mode: SqlDocumentGroupByMode;
    groups: number[][];
    editable: boolean;
  }
  | {
    kind: "wildcard";
    qualifier: SqlDocumentIdentifier[];
    qualifier_is_expression: boolean;
    has_options: boolean;
  }
  | {
    kind: "order_by_item";
    direction: SqlDocumentOrderDirection | null;
    nulls_order: SqlDocumentNullsOrder | null;
  }
  | { kind: "query_clause_value"; value: number | null }
  | { kind: "identifier"; value: string; quote_style: string | null }
  | { kind: "compound_identifier"; parts: SqlDocumentIdentifier[] }
  | {
    kind: "literal";
    literal_kind: SqlDocumentLiteralKind;
    raw: string | null;
  }
  | { kind: "typed_literal"; data_type: string; raw: string | null }
  | { kind: "array_literal" }
  | { kind: "binary_operator"; operator: string }
  | { kind: "unary_operator"; operator: string }
  | {
    kind: "function";
    name: SqlDocumentIdentifier[];
    argument_count: number | null;
    distinct: boolean;
    has_filter: boolean;
    has_over: boolean;
    has_argument_clauses: boolean;
  }
  | {
    kind: "case";
    has_operand: boolean;
    when_count: number;
    has_else: boolean;
  }
  | { kind: "cast"; cast_kind: string; target_type: string | null }
  | { kind: "predicate"; operator: string; negated: boolean }
  | { kind: "set_operation"; operator: string; quantifier: string }
  | { kind: "with_clause"; recursive: boolean; cte_count: number }
  | {
    kind: "common_table_expression";
    name: SqlDocumentIdentifier;
    columns: SqlDocumentIdentifier[];
    materialized: boolean | null;
  }
  | { kind: "relation"; name: SqlDocumentIdentifier[] }
  | {
    kind: "array_slice";
    one_based_start: string;
    one_based_end: string;
    start_range: SqlDocumentSourceRange;
    end_range: SqlDocumentSourceRange;
  }
  | {
    kind: "table_factor";
    factor_kind: string;
    alias: SqlDocumentIdentifier | null;
    column_aliases: SqlDocumentIdentifier[];
    has_column_alias_types: boolean;
  }
  | {
    kind: "unmodeled_expression";
    node_kind: SqlDocumentNodeKind;
    reason: string;
  };

export type SqlDocumentNode = {
  id: number;
  parent: number | null;
  kind: SqlDocumentNodeKind;
  range: SqlDocumentSourceRange | null;
  semantic: SqlDocumentNodeData | null;
};

export type SqlDocumentStatus =
  | "parsed"
  | "empty"
  | "invalid_sql"
  | "multiple_statements"
  | "select_required"
  | "too_complex"
  | "too_large";

export type SqlDocumentDiagnosticCode =
  | "sql_too_large"
  | "sql_too_complex"
  | "parse_failed"
  | "empty_document"
  | "single_statement_required"
  | "select_required";

export type SqlDocumentDiagnostic = {
  code: SqlDocumentDiagnosticCode;
  message: string;
  range: SqlDocumentSourceRange | null;
};

/** Parser view only; a parsed document has not passed executor admission. */
export type SqlDocument = {
  contract_version: number;
  source: string;
  status: SqlDocumentStatus;
  diagnostics: SqlDocumentDiagnostic[];
  tokens: SqlDocumentToken[];
  nodes: SqlDocumentNode[];
};

type SqlDocumentEdit = {
  range: SqlDocumentSourceRange;
  expected_text: string;
  replacement: string;
};

/** Guarded inverse edits returned by the semantic edit protocol, not request input. */
type SqlDocumentEditTransaction = {
  expected_source: string;
  edits: SqlDocumentEdit[];
};

export type SqlDocumentGroupByMode =
  | "expressions"
  | "all"
  | "rollup"
  | "cube"
  | "grouping_sets";

export type SqlDocumentRelationFactor = {
  kind: "table";
  name: SqlDocumentIdentifier[];
  alias: SqlDocumentIdentifier | null;
};

export type SqlDocumentSemanticEdit =
  | { kind: "initialize_select"; relation: SqlDocumentIdentifier | null }
  | {
    kind: "replace_table_factor";
    node_id: number;
    expected_kind: "table_factor";
    factor: SqlDocumentRelationFactor;
  }
  | {
    kind: "add_from_relation";
    node_id: number;
    expected_kind: "select";
    factor: SqlDocumentRelationFactor;
  };

export type SqlDocumentSemanticEditTransaction = {
  contract_version: number;
  expected_source: string;
  edits: SqlDocumentSemanticEdit[];
};

export type SqlDocumentEditResult = {
  document: SqlDocument;
  undo: SqlDocumentEditTransaction;
};

export type SqlDocumentEditErrorCode =
  | "invalid_request"
  | "invalid_old_parameter_name"
  | "invalid_new_parameter_name"
  | "stale_source"
  | "source_too_large"
  | "source_too_complex"
  | "too_many_edits"
  | "document_not_parsed"
  | "contract_version_mismatch"
  | "node_not_found"
  | "node_kind_mismatch"
  | "node_range_unavailable"
  | "invalid_semantic_replacement"
  | "duplicate_node_target"
  | "invalid_range"
  | "range_out_of_bounds"
  | "not_utf8_boundary"
  | "overlapping_edits"
  | "preimage_mismatch"
  | "output_too_large";

/** Parse one bounded SQL draft through the shared Rust/WASM domain parser. */
export const parseSqlDocument = async (sql: string): Promise<SqlDocument> =>
  await invokeProtocol<SqlDocument>({
    action: "domain.parse_sql_document",
    value: { sql },
  });

export type SqlLintProfile = "standard";

export interface SqlLintDiagnostic {
  code: string;
  severity: "error";
  message: string;
  range?: SqlDocumentSourceRange;
}

export interface SqlLintResponse {
  contract_version: number;
  profile: SqlLintProfile;
  diagnostics: SqlLintDiagnostic[];
}

/** Lint SQL through Rust/WASM without Space access, planning, or execution. */
export const lintSql = async (
  sql: string,
  profile: SqlLintProfile = "standard",
): Promise<SqlLintResponse> =>
  await invokeProtocol<SqlLintResponse>({
    action: "domain.lint_sql",
    value: { sql, profile },
  });

/** Normalize SQL template markers through the Rust domain authority. */
export const normalizeSqlTemplate = async (
  sql: string,
): Promise<SqlTemplateNormalization> =>
  await invokeProtocol<SqlTemplateNormalization>({
    action: "domain.normalize_sql_template",
    value: { sql },
  });

/** Scope-aware quoted Form references from the shared Rust SQL parser. */
export const collectSqlFormNameReferences = async (
  sql: string,
): Promise<string[]> =>
  await invokeProtocol<string[]>({
    action: "domain.collect_quoted_form_name_references",
    value: { sql },
  });

/** All quoted single-part SQL table relations, including stable legacy names. */
export const collectSqlFormRelationNames = async (
  sql: string,
): Promise<string[]> =>
  await invokeProtocol<string[]>({
    action: "domain.collect_quoted_form_relation_names",
    value: { sql },
  });

/** Rename a SQL parameter through the shared Rust/WASM document contract.
 * Parameter names omit the $ prefix.
 */
export const renameSqlDocumentParameter = async (
  sql: string,
  oldName: string,
  newName: string,
): Promise<SqlDocument> =>
  await invokeProtocol<SqlDocument>({
    action: "domain.rename_sql_document_parameter",
    value: { sql, old_name: oldName, new_name: newName },
  });

/** Apply typed SQL syntax edits in Rust. */
export const applySqlDocumentSemanticEditTransaction = async (
  currentSource: string,
  transaction: SqlDocumentSemanticEditTransaction,
): Promise<SqlDocumentEditResult> =>
  await invokeProtocol<SqlDocumentEditResult, SqlDocumentEditErrorCode>({
    action: "domain.apply_sql_document_semantic_edit_transaction",
    value: { current_source: currentSource, transaction },
  });

/** Rust owns Form SQL construction; server planning still binds and authorizes it. */
/** Exact protocol envelope for one spreadsheet-CSV encode request. */
export const buildSpreadsheetCsvRequest = (
  rows: readonly (readonly string[])[],
): {
  action: "domain.encode_spreadsheet_csv";
  value: readonly (readonly string[])[];
} => ({
  action: "domain.encode_spreadsheet_csv",
  value: rows,
});

/** Exact byte size of one encode request on the Rust/WASM bridge. */
export const spreadsheetCsvRequestBytes = (
  rows: readonly (readonly string[])[],
): number =>
  textEncoder.encode(JSON.stringify(buildSpreadsheetCsvRequest(rows))).length;

/** Encode derived CSV output with the shared spreadsheet-safety rule. */
export const encodeSpreadsheetCsv = async (
  rows: readonly (readonly string[])[],
): Promise<string> =>
  await invokeProtocol<string>(buildSpreadsheetCsvRequest(rows));

/** Interpret a raw field value using the Core Entry coercion. */
export const coerceEntryFieldValue = (
  fieldType: string,
  itemType: string | undefined,
  value: unknown,
): Promise<unknown> =>
  invokeProtocol<unknown>({
    action: "entry.coerce_field_value",
    value: { field_type: fieldType, item_type: itemType, value },
  });

/** Validate a structured Entry draft with the shared Rust boundary (PR1/PR2). */
export const validateEntryDraft = async (
  form: unknown,
  draft: unknown,
): Promise<unknown> =>
  await invokeProtocol<unknown>({
    action: "entry.validate_draft",
    value: { form, draft },
  });

export class UgoiteApiError<TCode extends string = string> extends Error {
  readonly kind: string;
  readonly code?: TCode;
  readonly contract_version?: number;
  readonly operation?: string;
  readonly status?: number;
  readonly detail?: unknown;
  readonly payload?: unknown;
  readonly mutationOutcome: MutationOutcome | null;
  readonly mutationCode?: string;

  constructor(error: ProtocolErrorPayload<TCode>) {
    super(error.message);
    this.name = "UgoiteApiError";
    this.kind = error.kind;
    this.code = (error.code ?? readErrorCode(error.detail) ??
      readErrorCode(error.payload)) as TCode | undefined;
    this.contract_version = error.contract_version;
    this.operation = error.operation;
    this.status = error.status;
    this.detail = error.detail;
    this.payload = error.payload;
    this.mutationOutcome = classifyMutationOutcome(error);
    this.mutationCode = this.mutationOutcome &&
        this.mutationOutcome !== "confirmed"
      ? MUTATION_ERROR_CODES[this.mutationOutcome]
      : undefined;
  }
}

const readErrorCode = (value: unknown): string | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
};

export const prepareApiRequest = async (
  operation: UgoiteApiOperation,
  argumentsValue: Record<string, unknown> = {},
  body?: unknown,
): Promise<PreparedRequest> =>
  await invokeProtocol<PreparedRequest>({
    action: "prepare",
    operation,
    arguments: argumentsValue,
    body,
  });

const decodeApiResponse = async <T>(
  operation: UgoiteApiOperation,
  response: Response,
): Promise<T> => {
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    throw new UgoiteApiError({
      kind: "transport",
      operation,
      status: response.status,
      message: error instanceof Error ? error.message : String(error),
      detail: { cause: error instanceof Error ? error.name : "unknown" },
    });
  }
  return await invokeProtocol<T>({
    action: "decode",
    operation,
    response: {
      status: response.status,
      status_text: response.statusText,
      headers: [...response.headers.entries()].map(([name, value]) => ({
        name,
        value,
      })),
      body,
    },
  });
};

export type ProtocolFetchOptions =
  & Omit<
    ApiFetchOptions,
    "method" | "body"
  >
  & {
    body?: BodyInit | null;
    /** JSON body for an operation that returns a non-JSON response. */
    jsonBody?: unknown;
  };

const executeProtocolRequest = async (
  operation: UgoiteApiOperation,
  argumentsValue: Record<string, unknown>,
  body: unknown,
  options: ProtocolFetchOptions,
): Promise<Response> => {
  const prepared = await prepareApiRequest(operation, argumentsValue, body);
  const { jsonBody: _jsonBody, ...fetchOptions } = options;
  if (fetchOptions.signal?.aborted) {
    throw fetchOptions.signal.reason ?? new DOMException(
      "The operation was aborted",
      "AbortError",
    );
  }
  const headers = new Headers();
  for (const header of prepared.headers) {
    headers.set(header.name, header.value);
  }
  const optionHeaders = new Headers(fetchOptions.headers);
  optionHeaders.forEach((value, name) => headers.set(name, value));

  const requestBody = prepared.body_kind === "json"
    ? prepared.body
    : fetchOptions.body;
  try {
    return await apiFetch(prepared.path, {
      ...fetchOptions,
      method: prepared.method,
      headers,
      body: requestBody,
    });
  } catch (error) {
    if (
      fetchOptions.signal?.aborted &&
      classifyMutationOutcome({ operation, kind: "transport" }) === null
    ) {
      throw error;
    }
    // Once fetch has begun, a transport failure cannot establish whether the
    // server committed the write. Keep the operation attached for all shared
    // UI and machine-readable result handling.
    throw new UgoiteApiError({
      kind: "transport",
      operation,
      message: error instanceof Error ? error.message : String(error),
      detail: { cause: error instanceof Error ? error.name : "unknown" },
    });
  }
};

/**
 * Execute a named Ugoite operation.
 *
 * Rust/WASM owns HTTP method, encoded path/query, JSON serialization, and
 * response/error decoding. TypeScript owns the environment-specific fetch,
 * SSR auth forwarding, cookies, AbortSignal, and multipart objects.
 */
export const protocolFetch = async <T>(
  operation: UgoiteApiOperation,
  argumentsValue: Record<string, unknown> = {},
  body?: unknown,
  options: ProtocolFetchOptions = {},
): Promise<T> => {
  const response = await executeProtocolRequest(
    operation,
    argumentsValue,
    body,
    options,
  );
  return await decodeApiResponse<T>(operation, response);
};

/**
 * Like protocolFetch, but also returns the raw response headers. Used
 * where receipt headers (for example a committed Form Change ID) are part
 * of the operation contract and must not be discarded.
 */
export const protocolFetchWithHeaders = async <T>(
  operation: UgoiteApiOperation,
  argumentsValue: Record<string, unknown> = {},
  body?: unknown,
  options: ProtocolFetchOptions = {},
): Promise<{ value: T; headers: ProtocolHeader[] }> => {
  const response = await executeProtocolRequest(
    operation,
    argumentsValue,
    body,
    options,
  );
  const headers = [...response.headers.entries()].map(([name, value]) => ({
    name,
    value,
  }));
  const value = await decodeApiResponse<T>(operation, response);
  return { value, headers };
};

/** Execute an operation whose successful response is not JSON (for example asset bytes). */
export const protocolFetchResponse = async (
  operation: UgoiteApiOperation,
  argumentsValue: Record<string, unknown> = {},
  options: ProtocolFetchOptions = {},
): Promise<Response> => {
  const response = await executeProtocolRequest(
    operation,
    argumentsValue,
    options.jsonBody,
    options,
  );
  if (!response.ok) {
    await decodeApiResponse<never>(operation, response);
  }
  return response;
};
