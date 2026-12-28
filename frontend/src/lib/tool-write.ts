import { changeApi, type SpaceChangeInspection } from "./change-api";
import { classifyMutationOutcome } from "./mutation-outcome";
import { t } from "./i18n";
import { protocolFetch, UgoiteApiError } from "./ugoite-client/protocol";
import { callToolReadApi, type ToolRunHandle } from "./tool-api";
import type { ToolApiCall } from "./tool-runtime/bridge";
import type { Form } from "./types";

type ToolWriteOperation = "tool.entries.create" | "tool.entries.patch";

type CreateArgs = {
  form_id: string;
  form_version: number;
  tags?: string[];
  fields?: Array<{ field_id: number; value: unknown }>;
};

type PatchArgs = {
  form_id: string;
  form_version: number;
  entry_id: string;
  base_revision_id: string;
  tags?: string[] | null;
  fields?: Array<{ field_id: number; value: unknown }>;
};

export type ToolWriteChange = {
  label: string;
  beforePresent: boolean;
  before?: unknown;
  after: unknown;
};

export type ToolWriteReview = {
  operation: ToolWriteOperation;
  formName: string;
  entryId?: string;
  entryLabel?: string;
  changes: ToolWriteChange[];
};

export type ToolWriteProposal = Readonly<{
  operation: ToolWriteOperation;
  changeId: string;
  formId: string;
  formVersion: number;
  entryId?: string;
  args: Readonly<Record<string, unknown>>;
  review: ToolWriteReview;
}>;

export type ToolWriteReceipt = {
  id: string;
  revision_id: string;
  change_id: string;
};

export class ToolWriteOutcomeUnknownError extends Error {
  constructor(readonly changeId: string) {
    super("Tool write outcome is unknown");
    this.name = "ToolWriteOutcomeUnknownError";
  }
}

// Mirror the Rust domain ID contract (ugoite-domain id.rs): bare Uuids in
// any version/variant, and identifiers of 1-128 ASCII letters, digits,
// '-' or '_' (a leading '-'/'_' is valid).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRY_ID = /^[A-Za-z0-9_-]{1,128}$/;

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

const cloneJson = (value: unknown, depth = 0): unknown => {
  if (depth > 32) throw new TypeError("Tool write is too deeply nested");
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

const deepFreeze = <T>(value: T): T => {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
};

const formFieldMap = (
  form: Form,
): Map<number, { name: string; label: string }> => {
  const result = new Map<number, { name: string; label: string }>();
  for (const [name, field] of Object.entries(form.fields)) {
    if (!Number.isSafeInteger(field.id) || Number(field.id) < 100) continue;
    const id = Number(field.id);
    if (result.has(id)) throw new TypeError("Form field IDs are not unique");
    result.set(id, { name, label: field.label?.trim() || name });
  }
  return result;
};

const projectFields = (
  value: unknown,
  fields: Map<number, { name: string; label: string }>,
  current?: Map<number, unknown>,
): ToolWriteChange[] => {
  if (!Array.isArray(value) || value.length > 256) {
    throw new TypeError("Tool write fields are invalid");
  }
  const seen = new Set<number>();
  return value.map((raw) => {
    const item = record(raw, "Tool field");
    exactKeys(item, ["field_id", "value"], ["field_id", "value"], "Tool field");
    if (
      !Number.isSafeInteger(item.field_id) || Number(item.field_id) < 100 ||
      seen.has(Number(item.field_id))
    ) throw new TypeError("Tool field ID is invalid");
    const field = fields.get(Number(item.field_id));
    if (!field) throw new TypeError("Tool field is not in the selected Form");
    seen.add(Number(item.field_id));
    const beforePresent = current?.has(Number(item.field_id)) ?? false;
    return {
      label: field.label,
      beforePresent,
      ...(beforePresent
        ? { before: cloneJson(current?.get(Number(item.field_id))) }
        : {}),
      after: cloneJson(item.value),
    };
  });
};

const projectTags = (
  tags: unknown,
  current: string[] | undefined,
  label: string,
): ToolWriteChange | undefined => {
  if (tags === undefined || tags === null) return undefined;
  if (
    !Array.isArray(tags) || tags.length > 256 ||
    tags.some((tag) => typeof tag !== "string" || tag.length > 256)
  ) throw new TypeError("Tool tags are invalid");
  return {
    label,
    beforePresent: current !== undefined,
    ...(current === undefined ? {} : { before: cloneJson(current) }),
    after: cloneJson(tags),
  };
};

const entryLabel = (
  form: Form,
  values: Map<number, unknown>,
): string | undefined => {
  for (const [name, field] of Object.entries(form.fields)) {
    if (!Number.isSafeInteger(field.id) || !values.has(Number(field.id))) {
      continue;
    }
    const value = values.get(Number(field.id));
    if (
      value === null || value === undefined ||
      (typeof value === "string" && value.trim() === "")
    ) continue;
    const rendered = typeof value === "string"
      ? value
      : JSON.stringify(value) ?? "";
    const label = field.label?.trim() || name;
    return `${label}: ${rendered.slice(0, 120)}`;
  }
  return undefined;
};

const readForm = async (run: ToolRunHandle, formId: string): Promise<Form> => {
  const value = await callToolReadApi(run, {
    operation: "tool.forms.get",
    arguments: { form_id: formId },
  });
  if (
    !isRecord(value) || value.id !== formId || typeof value.name !== "string"
  ) {
    throw new TypeError("Tool Form response is invalid");
  }
  return value as unknown as Form;
};

const validateFields = (
  value: unknown,
): Array<{ field_id: number; value: unknown }> => {
  if (!Array.isArray(value) || value.length > 256) {
    throw new TypeError("Tool write fields are invalid");
  }
  const seen = new Set<number>();
  return value.map((raw) => {
    const item = record(raw, "Tool field");
    exactKeys(item, ["field_id", "value"], ["field_id", "value"], "Tool field");
    if (
      !Number.isSafeInteger(item.field_id) || Number(item.field_id) < 100 ||
      seen.has(Number(item.field_id))
    ) throw new TypeError("Tool field ID is invalid");
    seen.add(Number(item.field_id));
    return { field_id: Number(item.field_id), value: cloneJson(item.value) };
  });
};

const validateTags = (
  value: unknown,
  allowNull: boolean,
): string[] | null => {
  if (allowNull && value === null) return null;
  if (
    !Array.isArray(value) || value.length > 256 ||
    value.some((tag) => typeof tag !== "string" || tag.length > 256)
  ) throw new TypeError("Tool tags are invalid");
  return [...value];
};

const readArgs = (
  call: ToolApiCall,
): { operation: ToolWriteOperation; args: CreateArgs | PatchArgs } => {
  const args = record(call.arguments, "Tool write request");
  if (call.operation === "tool.entries.create") {
    exactKeys(args, ["form_id", "form_version", "tags", "fields"], [
      "form_id",
      "form_version",
    ], "Tool create request");
    if (
      typeof args.form_id !== "string" || !UUID.test(args.form_id) ||
      !Number.isSafeInteger(args.form_version) || Number(args.form_version) < 1
    ) throw new TypeError("Tool create coordinates are invalid");
    return {
      operation: call.operation,
      args: {
        form_id: args.form_id.toLowerCase(),
        form_version: Number(args.form_version),
        ...(args.tags === undefined
          ? {}
          : { tags: validateTags(args.tags, false) as string[] }),
        ...(args.fields === undefined
          ? {}
          : { fields: validateFields(args.fields) }),
      },
    };
  }

  if (call.operation !== "tool.entries.patch") {
    throw new TypeError("Unsupported Tool write operation");
  }

  exactKeys(
    args,
    [
      "form_id",
      "form_version",
      "entry_id",
      "base_revision_id",
      "tags",
      "fields",
    ],
    ["form_id", "form_version", "entry_id", "base_revision_id"],
    "Tool update request",
  );
  if (
    typeof args.form_id !== "string" || !UUID.test(args.form_id) ||
    !Number.isSafeInteger(args.form_version) || Number(args.form_version) < 1 ||
    typeof args.entry_id !== "string" || !ENTRY_ID.test(args.entry_id) ||
    typeof args.base_revision_id !== "string" ||
    !UUID.test(args.base_revision_id)
  ) throw new TypeError("Tool update coordinates are invalid");
  return {
    operation: call.operation,
    args: {
      form_id: args.form_id.toLowerCase(),
      form_version: Number(args.form_version),
      entry_id: args.entry_id,
      base_revision_id: args.base_revision_id.toLowerCase(),
      ...(args.tags === undefined
        ? {}
        : { tags: validateTags(args.tags, true) }),
      ...(args.fields === undefined
        ? {}
        : { fields: validateFields(args.fields) }),
    },
  };
};

/** Freeze and resolve one untrusted write proposal before opening host review. */
export async function prepareToolWriteProposal(
  run: ToolRunHandle,
  call: ToolApiCall,
): Promise<ToolWriteProposal> {
  const { operation, args } = readArgs(call);
  const form = await readForm(run, args.form_id);
  if (form.version !== args.form_version) {
    throw new Error("Tool Form changed; prepare the write again");
  }
  const fields = formFieldMap(form);
  let current: Map<number, unknown> | undefined;
  let currentTags: string[] | undefined;
  let entryId: string | undefined;
  let currentEntryLabel: string | undefined;
  if (operation === "tool.entries.patch") {
    const patch = args as PatchArgs;
    const entry = await callToolReadApi(run, {
      operation: "tool.entries.get",
      arguments: { form_id: patch.form_id, entry_id: patch.entry_id },
    });
    if (
      !isRecord(entry) || entry.id !== patch.entry_id ||
      entry.form_id !== patch.form_id ||
      entry.revision_id !== patch.base_revision_id || !isRecord(entry.fields) ||
      !isRecord(entry.form_definition) ||
      entry.form_definition.id !== patch.form_id
    ) throw new Error("Tool Entry changed; prepare the update again");
    const historicalFields = formFieldMap(
      entry.form_definition as unknown as Form,
    );
    current = new Map();
    for (const [fieldId, field] of historicalFields) {
      if (Object.hasOwn(entry.fields, field.name)) {
        current.set(fieldId, cloneJson(entry.fields[field.name]));
      }
    }
    currentEntryLabel = entryLabel(form, current);
    currentTags = Array.isArray(entry.tags)
      ? entry.tags.filter((tag): tag is string => typeof tag === "string")
      : [];
    entryId = patch.entry_id;
  }
  const changes = projectFields(
    args.fields ?? [],
    fields,
    current,
  );
  const tagChange = projectTags(args.tags, currentTags, t("tool.write.tags"));
  if (tagChange) changes.push(tagChange);
  const proposal = {
    operation,
    changeId: globalThis.crypto.randomUUID(),
    formId: args.form_id,
    formVersion: args.form_version,
    ...(entryId ? { entryId } : {}),
    args: deepFreeze(cloneJson(args) as Readonly<Record<string, unknown>>),
    review: deepFreeze({
      operation,
      formName: form.name,
      ...(entryId ? { entryId } : {}),
      ...(currentEntryLabel ? { entryLabel: currentEntryLabel } : {}),
      changes,
    }),
  } satisfies ToolWriteProposal;
  return deepFreeze(proposal);
}

const receipt = (
  value: unknown,
  proposal: ToolWriteProposal,
): ToolWriteReceipt => {
  const row = record(value, "Tool write receipt");
  if (
    typeof row.id !== "string" || !ENTRY_ID.test(row.id) ||
    typeof row.revision_id !== "string" || !UUID.test(row.revision_id) ||
    row.change_id !== proposal.changeId ||
    (proposal.entryId !== undefined && row.id !== proposal.entryId)
  ) throw new TypeError("Tool write receipt is invalid");
  return {
    id: row.id,
    revision_id: row.revision_id,
    change_id: proposal.changeId,
  };
};

const receiptFromInspection = (
  proposal: ToolWriteProposal,
  inspection: SpaceChangeInspection,
): ToolWriteReceipt | null => {
  if (
    inspection.change_id !== proposal.changeId || inspection.next_cursor ||
    inspection.target_visibility !== "complete"
  ) {
    return null;
  }
  const targets = inspection.targets.filter((target) =>
    target.form_id === proposal.formId &&
    target.operation === "upsert" &&
    (proposal.entryId === undefined || target.entry_id === proposal.entryId) &&
    (proposal.operation === "tool.entries.create"
      ? target.before_revision_id === null
      : target.before_revision_id === proposal.args.base_revision_id) &&
    UUID.test(target.after_revision_id)
  );
  if (targets.length !== 1 || inspection.targets.length !== 1) return null;
  return {
    id: targets[0].entry_id,
    revision_id: targets[0].after_revision_id,
    change_id: proposal.changeId,
  };
};

/** Reconcile an ambiguous result without ever re-sending its mutation. */
export async function inspectToolWriteOutcome(
  run: ToolRunHandle,
  proposal: ToolWriteProposal,
): Promise<ToolWriteReceipt | null> {
  try {
    const inspection = await changeApi.inspect(
      run.spaceId,
      proposal.changeId,
      { limit: 10 },
    );
    return receiptFromInspection(proposal, inspection);
  } catch {
    return null;
  }
}

/** Dispatches only an already reviewed, frozen proposal. */
export async function commitToolWrite(
  run: ToolRunHandle,
  proposal: ToolWriteProposal,
): Promise<ToolWriteReceipt> {
  const body = {
    ...proposal.args,
    capability: run.capability,
    change_id: proposal.changeId,
  };
  try {
    const result = await protocolFetch<unknown>(
      proposal.operation,
      { space_id: run.spaceId },
      body,
    );
    try {
      return receipt(result, proposal);
    } catch {
      const reconciled = await inspectToolWriteOutcome(run, proposal);
      if (reconciled) return reconciled;
      throw new ToolWriteOutcomeUnknownError(proposal.changeId);
    }
  } catch (error) {
    if (error instanceof ToolWriteOutcomeUnknownError) throw error;
    if (error instanceof UgoiteApiError) {
      const outcome = classifyMutationOutcome(error);
      if (outcome === "rejected") throw error;
    }
    const reconciled = await inspectToolWriteOutcome(run, proposal);
    if (reconciled) return reconciled;
    throw new ToolWriteOutcomeUnknownError(proposal.changeId);
  }
}
