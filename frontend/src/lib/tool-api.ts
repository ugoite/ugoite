import type {
  EntryPage,
  EntryPageRequest,
  EntryQueryResult,
} from "./entry-query";
import type { Form } from "./types";
import { protocolFetch, UgoiteApiError } from "./ugoite-client/protocol";
import type { ToolApiCall } from "./tool-runtime/bridge";

// Mirror the Rust domain ID contract (ugoite-domain id.rs): bare Uuids in
// any version/variant, and identifiers of 1-128 ASCII letters, digits,
// '-' or '_' (a leading '-'/'_' is valid).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATORS = new Set(["equals", "contains", "lt", "lte", "gt", "gte"]);
const SORT_DIRECTIONS = new Set(["asc", "desc"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`);
  return value;
};

const exactKeys = (
  value: Record<string, unknown>,
  allowed: string[],
  required: string[],
  name: string,
): void => {
  if (Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new TypeError(`${name} has unsupported fields`);
  }
  if (required.some((key) => !(key in value))) {
    throw new TypeError(`${name} is missing required fields`);
  }
};

const boundedString = (value: unknown, name: string, max = 256): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new TypeError(`${name} is invalid`);
  }
  return value;
};

const cloneJson = (value: unknown, depth = 0): unknown => {
  if (depth > 32) throw new TypeError("Tool request is too deeply nested");
  if (
    value === null || typeof value === "string" || typeof value === "boolean"
  ) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item, depth + 1));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map((
        [key, item],
      ) => [key, cloneJson(item, depth + 1)]),
    );
  }
  throw new TypeError("Tool values must be JSON data");
};

const projectForm = (value: unknown): Form => {
  const form = record(value, "Form response");
  if (
    typeof form.id !== "string" || !UUID.test(form.id) ||
    typeof form.name !== "string" || !Number.isInteger(form.version) ||
    !isRecord(form.fields)
  ) throw new TypeError("Form response is invalid");
  const fields: Form["fields"] = Object.create(null);
  for (const [name, rawField] of Object.entries(form.fields)) {
    const field = record(rawField, "Form field");
    if (typeof field.type !== "string" || typeof field.required !== "boolean") {
      throw new TypeError("Form field response is invalid");
    }
    fields[name] = {
      id: typeof field.id === "number" ? field.id : undefined,
      type: field.type,
      required: field.required,
      ...(typeof field.label === "string" ? { label: field.label } : {}),
      ...(typeof field.semantic_role === "string"
        ? { semantic_role: field.semantic_role }
        : {}),
      ...(typeof field.target_form === "string"
        ? { target_form: field.target_form }
        : {}),
      ...(isRecord(field.items) && typeof field.items.type === "string"
        ? { items: { type: field.items.type } }
        : {}),
      ...(field.deprecated === true ? { deprecated: true } : {}),
    };
  }
  return {
    id: form.id,
    name: form.name,
    version: form.version as number,
    template: typeof form.template === "string" ? form.template : "",
    fields,
    allow_extra_attributes: "deny",
  };
};

const fieldRef = (
  value: unknown,
): EntryPageRequest["query"]["filters"][number]["field"] => {
  const field = record(value, "Field reference");
  if (
    field.kind === "property" && Number.isSafeInteger(field.field_id) &&
    Number(field.field_id) > 0
  ) {
    exactKeys(
      field,
      ["kind", "field_id"],
      ["kind", "field_id"],
      "Field reference",
    );
    return { kind: "property", field_id: Number(field.field_id) };
  }
  if (["form", "created_at", "updated_at"].includes(String(field.kind))) {
    exactKeys(field, ["kind"], ["kind"], "Field reference");
    return { kind: field.kind as "form" | "created_at" | "updated_at" };
  }
  throw new TypeError("Field reference is invalid");
};

/** Rebuild a canonical EntryQuery DTO, omitting every host-owned property. */
export function validateToolEntryPageRequest(value: unknown): EntryPageRequest {
  const request = record(value, "Entry query");
  exactKeys(request, ["query", "projection", "limit", "after"], [
    "query",
    "projection",
    "limit",
  ], "Entry query");
  if (
    !Number.isInteger(request.limit) || Number(request.limit) < 1 ||
    Number(request.limit) > 100
  ) {
    throw new TypeError("Entry query limit is invalid");
  }
  const query = record(request.query, "Entry query body");
  exactKeys(query, ["scope", "text", "filters", "sort"], [
    "scope",
    "filters",
    "sort",
  ], "Entry query body");
  const scope = record(query.scope, "Entry query scope");
  let validatedScope: EntryPageRequest["query"]["scope"];
  if (scope.kind === "all") {
    exactKeys(scope, ["kind"], ["kind"], "Entry query scope");
    validatedScope = { kind: "all" };
  } else if (
    scope.kind === "form" && typeof scope.form_id === "string" &&
    UUID.test(scope.form_id)
  ) {
    exactKeys(
      scope,
      ["kind", "form_id"],
      ["kind", "form_id"],
      "Entry query scope",
    );
    validatedScope = { kind: "form", form_id: scope.form_id };
  } else {
    throw new TypeError("Entry query scope is invalid");
  }
  const filters = query.filters;
  if (!Array.isArray(filters) || filters.length > 32) {
    throw new TypeError("Entry filters are invalid");
  }
  const validatedFilters = filters.map((rawFilter) => {
    const filter = record(rawFilter, "Entry filter");
    exactKeys(filter, ["field", "operator", "value"], [
      "field",
      "operator",
      "value",
    ], "Entry filter");
    if (
      typeof filter.operator !== "string" || !OPERATORS.has(filter.operator)
    ) throw new TypeError("Entry filter operator is invalid");
    return {
      field: fieldRef(filter.field),
      operator: filter
        .operator as EntryPageRequest["query"]["filters"][number]["operator"],
      value: cloneJson(filter.value),
    };
  });
  const sort = query.sort;
  if (!Array.isArray(sort) || sort.length > 16) {
    throw new TypeError("Entry sort is invalid");
  }
  const validatedSort = sort.map((rawSort) => {
    const item = record(rawSort, "Entry sort");
    exactKeys(
      item,
      ["field", "direction"],
      ["field", "direction"],
      "Entry sort",
    );
    if (
      typeof item.direction !== "string" || !SORT_DIRECTIONS.has(item.direction)
    ) throw new TypeError("Entry sort direction is invalid");
    return {
      field: fieldRef(item.field),
      direction: item.direction as "asc" | "desc",
    };
  });
  const projection = record(request.projection, "Entry projection");
  let validatedProjection: EntryPageRequest["projection"];
  if (projection.kind === "preview") {
    exactKeys(projection, ["kind"], ["kind"], "Entry projection");
    validatedProjection = { kind: "preview" };
  } else if (
    projection.kind === "fields" && Array.isArray(projection.fields) &&
    projection.fields.length <= 64
  ) {
    exactKeys(
      projection,
      ["kind", "fields"],
      ["kind", "fields"],
      "Entry projection",
    );
    validatedProjection = {
      kind: "fields",
      fields: projection.fields.map(fieldRef),
    };
  } else {
    throw new TypeError("Entry projection is invalid");
  }
  if ("text" in query && typeof query.text !== "string") {
    throw new TypeError("Entry query text is invalid");
  }
  if (
    "after" in request &&
    (typeof request.after !== "string" || request.after.length > 4096)
  ) throw new TypeError("Entry query cursor is invalid");

  return {
    query: {
      scope: validatedScope,
      ...(typeof query.text === "string"
        ? { text: query.text.slice(0, 4096) }
        : {}),
      filters: validatedFilters,
      sort: validatedSort,
    },
    projection: validatedProjection,
    limit: Number(request.limit),
    ...(typeof request.after === "string" && request.after.length <= 4096
      ? { after: request.after }
      : {}),
  };
}

const projectEntryRow = (value: unknown): EntryQueryResult => {
  const row = record(value, "Entry row");
  if (
    typeof row.id !== "string" || typeof row.form_id !== "string" ||
    typeof row.revision_id !== "string" ||
    typeof row.created_at_micros !== "number" ||
    typeof row.updated_at_micros !== "number"
  ) throw new TypeError("Entry row response is invalid");
  return {
    id: row.id,
    form_id: row.form_id,
    revision_id: row.revision_id,
    created_at_micros: row.created_at_micros,
    updated_at_micros: row.updated_at_micros,
    ...(isRecord(row.properties)
      ? { properties: cloneJson(row.properties) as Record<string, unknown> }
      : {}),
    ...(typeof row.preview === "string" ? { preview: row.preview } : {}),
  };
};

const projectEntryPage = (value: unknown): EntryPage => {
  const page = record(value, "Entry page");
  if (!Array.isArray(page.rows) || typeof page.has_more !== "boolean") {
    throw new TypeError("Entry page response is invalid");
  }
  return {
    rows: page.rows.map(projectEntryRow),
    has_more: page.has_more,
    ...(typeof page.next === "string" ? { next: page.next } : {}),
  };
};

const projectEntry = (value: unknown) => {
  const entry = record(value, "Entry response");
  if (
    typeof entry.id !== "string" || typeof entry.revision_id !== "string" ||
    typeof entry.form_id !== "string" ||
    !Number.isInteger(entry.form_version) ||
    !isRecord(entry.fields)
  ) throw new TypeError("Entry response is invalid");
  return {
    id: entry.id,
    revision_id: entry.revision_id,
    parent_revision_id: typeof entry.parent_revision_id === "string"
      ? entry.parent_revision_id
      : null,
    form: typeof entry.form === "string" ? entry.form : "",
    form_id: entry.form_id,
    form_version: entry.form_version,
    form_definition: projectForm(entry.form_definition),
    tags: Array.isArray(entry.tags)
      ? entry.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    fields: cloneJson(entry.fields) as Record<string, unknown>,
    extra_attributes: isRecord(entry.extra_attributes)
      ? cloneJson(entry.extra_attributes)
      : {},
  };
};

export interface ToolRunHandle {
  spaceId: string;
  capability: string;
}

export type ToolEntryGrant =
  | { kind: "none" }
  | { kind: "all_current" }
  | { kind: "only"; entry_ids: string[] };

export interface ToolFormAccess {
  read: ToolEntryGrant;
  create: boolean;
  update: ToolEntryGrant;
}

export type ToolAccessScope =
  | { kind: "caller" }
  | { kind: "caller_read_only" }
  | { kind: "restricted"; forms: Record<string, ToolFormAccess> };

const translateApiError = (error: unknown): Error => {
  if (error instanceof UgoiteApiError) {
    const status = error.status;
    return new Error(
      status === 401 || status === 403 || status === 404
        ? "Tool access is no longer available"
        : status === 409
        ? "Knowledge changed; refresh the Tool and try again"
        : "Tool API request failed",
    );
  }
  return new Error("Tool API request failed");
};

export async function openToolRun(
  spaceId: string,
  entryId: string,
  revisionId: string,
  access: ToolAccessScope = { kind: "caller" },
): Promise<ToolRunHandle> {
  const validatedAccess = validateToolAccessScope(access);
  const response = await protocolFetch<{ capability: string }>(
    "tool.runs.open",
    { space_id: spaceId },
    {
      tool_entry_id: entryId,
      tool_revision_id: revisionId,
      access: validatedAccess,
    },
  );
  if (
    typeof response.capability !== "string" || response.capability.length < 32
  ) {
    throw new Error("Tool run could not be opened");
  }
  return { spaceId, capability: response.capability };
}

function validateToolGrant(value: unknown, name: string): ToolEntryGrant {
  const input = record(value, name);
  if (input.kind === "none" || input.kind === "all_current") {
    exactKeys(input, ["kind"], ["kind"], name);
    return { kind: input.kind };
  }
  if (input.kind !== "only" || !Array.isArray(input.entry_ids)) {
    throw new TypeError(`${name} is invalid`);
  }
  exactKeys(input, ["kind", "entry_ids"], ["kind", "entry_ids"], name);
  if (input.entry_ids.length > 10_000) {
    throw new TypeError(`${name} contains too many Entry IDs`);
  }
  const entryIds = input.entry_ids.map((entryId) => {
    if (typeof entryId !== "string" || !ENTRY_ID.test(entryId)) {
      throw new TypeError(`${name} contains an invalid Entry ID`);
    }
    return entryId;
  });
  return { kind: "only", entry_ids: [...new Set(entryIds)].sort() };
}

/** Validate and copy the launch ceiling before it crosses the host boundary. */
export function validateToolAccessScope(value: unknown): ToolAccessScope {
  const input = record(value, "Tool access scope");
  if (input.kind === "caller" || input.kind === "caller_read_only") {
    exactKeys(input, ["kind"], ["kind"], "Tool access scope");
    return { kind: input.kind };
  }
  if (input.kind !== "restricted" || !isRecord(input.forms)) {
    throw new TypeError("Tool access scope is invalid");
  }
  exactKeys(input, ["kind", "forms"], ["kind", "forms"], "Tool access scope");
  const formEntries = Object.entries(input.forms);
  if (formEntries.length > 1_024) {
    throw new TypeError("Tool access scope contains too many Forms");
  }
  const forms: Record<string, ToolFormAccess> = Object.create(null);
  let entryCount = 0;
  for (const [formId, rawAccess] of formEntries) {
    if (!UUID.test(formId)) throw new TypeError("Tool Form ID is invalid");
    const formAccess = record(rawAccess, "Tool Form access");
    exactKeys(
      formAccess,
      ["read", "create", "update"],
      ["read", "create", "update"],
      "Tool Form access",
    );
    if (typeof formAccess.create !== "boolean") {
      throw new TypeError("Tool create access is invalid");
    }
    const read = validateToolGrant(formAccess.read, "Tool read grant");
    const update = validateToolGrant(formAccess.update, "Tool update grant");
    if (read.kind === "only") entryCount += read.entry_ids.length;
    if (update.kind === "only") entryCount += update.entry_ids.length;
    if (entryCount > 10_000) {
      throw new TypeError("Tool access scope contains too many Entry IDs");
    }
    if (update.kind === "all_current" && read.kind !== "all_current") {
      throw new TypeError("Tool update grant exceeds its read grant");
    }
    if (
      update.kind === "only" &&
      (read.kind === "none" || (read.kind === "only" &&
        update.entry_ids.some((entryId) => !read.entry_ids.includes(entryId))))
    ) {
      throw new TypeError("Tool update grant exceeds its read grant");
    }
    forms[formId] = { read, create: formAccess.create, update };
  }
  return { kind: "restricted", forms };
}

/** Fixed host adapter. Tool input never chooses an HTTP route or authority. */
export async function callToolReadApi(
  run: ToolRunHandle,
  call: ToolApiCall,
): Promise<unknown> {
  try {
    switch (call.operation) {
      case "tool.forms.list": {
        exactKeys(call.arguments, [], [], "Form list request");
        const response = await protocolFetch<unknown>(
          "tool.forms.list",
          { space_id: run.spaceId },
          { capability: run.capability },
        );
        if (!Array.isArray(response)) {
          throw new TypeError("Form list response is invalid");
        }
        return response.map(projectForm);
      }
      case "tool.forms.get": {
        exactKeys(call.arguments, ["form_id"], ["form_id"], "Form request");
        const formId = boundedString(call.arguments.form_id, "Form ID", 64);
        if (!UUID.test(formId)) throw new TypeError("Form ID is invalid");
        const response = await protocolFetch<unknown>(
          "tool.forms.get",
          { space_id: run.spaceId },
          { capability: run.capability, form_id: formId },
        );
        return projectForm(response);
      }
      case "tool.entries.query": {
        exactKeys(
          call.arguments,
          ["request"],
          ["request"],
          "Entry query request",
        );
        const request = validateToolEntryPageRequest(call.arguments.request);
        const response = await protocolFetch<unknown>(
          "tool.entries.query",
          { space_id: run.spaceId },
          { capability: run.capability, request },
        );
        return projectEntryPage(response);
      }
      case "tool.entries.get": {
        exactKeys(call.arguments, ["form_id", "entry_id"], [
          "form_id",
          "entry_id",
        ], "Entry request");
        const formId = boundedString(call.arguments.form_id, "Form ID", 64);
        const entryId = boundedString(call.arguments.entry_id, "Entry ID", 128);
        if (!UUID.test(formId) || !ENTRY_ID.test(entryId)) {
          throw new TypeError("Entry coordinates are invalid");
        }
        const response = await protocolFetch<unknown>(
          "tool.entries.get",
          { space_id: run.spaceId },
          { capability: run.capability, form_id: formId, entry_id: entryId },
        );
        return projectEntry(response);
      }
      case "tool.entries.create":
      case "tool.entries.patch":
        throw new Error("Tool write confirmation is not available");
      default:
        throw new TypeError("Unsupported Tool operation");
    }
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw error;
    throw translateApiError(error);
  }
}
