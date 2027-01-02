import {
  changeApi,
  entryApi as defaultEntryApi,
  formApi as defaultFormApi,
  sqlApi as defaultSqlApi,
} from "~/lib/ugoite-client";
import {
  invokeWork,
  lintSql,
  protocolFetchResponse,
  UgoiteApiError,
  type WorkProtocolAction,
} from "~/lib/ugoite-client/protocol";
import { RevisionConflictError } from "~/lib/ugoite-client";
import type { EntryPageRequest } from "~/lib/entry-query";
import type {
  EntryCreatePayload,
  EntryUpdatePayload,
  Form,
  FormCreatePayload,
  SqlQueryCountRequest,
  SqlQueryPlanRequest,
  SqlQueryRequest,
} from "~/lib/types";
import projection from "~/lib/generated/work-projection.json";
import type {
  PiAiModelHost,
  WorkModelProfile,
  WorkModelToolDef,
} from "./model-host";
import {
  checkToolReport,
  createBrowserToolRunner,
  type ToolPackageDraft,
  type ToolRunner,
} from "./tool-verify";
import type {
  ConfirmedChangeRef,
  DialogueMode,
  ModelSettings,
  WorkAnswerValue,
  WorkEffect,
  WorkEffectOut,
  WorkEvent,
  WorkInput,
  WorkModelCall,
  WorkOutcome,
  WorkOutcomeSource,
  WorkPermit,
  WorkQuestion,
  WorkSnapshot,
  WorkState,
  WorkStepResult,
} from "./types";

/**
 * Browser Work host: drives the sans-IO engine (via WASM `invokeWork`)
 * by executing its effects with pi-ai model turns and Space API
 * dispatch, persisting a credential-free snapshot after every step.
 *
 * The engine is the only authority on run state; this host executes
 * effects serially, feeds results back, and never reports a change as
 * confirmed without a committed/reconciled engine step. Tool-package
 * publish operations are rejected explicitly (bounded reason): the
 * browser host does not yet drive prepare/upload/finalize from a Work
 * effect — see the CLI follow-up tracked in issue #5596's series.
 */

export type WorkStepper = (
  action: WorkProtocolAction,
  value?: unknown,
) => Promise<unknown>;

export type WorkDispatchResult =
  | { kind: "read"; value: unknown }
  | {
    kind: "committed";
    targetId: string;
    revisionId?: string;
    resource: string;
  }
  | { kind: "rejected"; reason: string }
  | { kind: "unconfirmed" };

export type WorkAttemptStatus =
  | "running"
  | "verifying"
  | "confirmed"
  | "saved"
  | "failed"
  | "unconfirmed";

export type WorkAttemptSummary = {
  operation: string;
  correlationId: string;
  status: WorkAttemptStatus;
  resultCount?: number;
  summary?: string;
};

export type WorkHostSnapshot = {
  runId?: string;
  phase: "idle" | "running" | "waiting" | "finished";
  question: WorkQuestion | null;
  outcome?: WorkOutcome;
  attempts: WorkAttemptSummary[];
  error?: string;
  questionChanged?: boolean;
};

export type WorkHostLike = {
  subscribe(listener: (snapshot: WorkHostSnapshot) => void): () => void;
  getSnapshot(): WorkHostSnapshot;
  start(input: {
    prompt: string;
    mode: DialogueMode;
    permit: WorkPermit;
  }): Promise<WorkOutcome>;
  answer(
    response: import("./types").QuestionResponse,
  ): Promise<WorkOutcome | undefined>;
  stop(): Promise<WorkOutcome | undefined>;
  resume(runId: string): Promise<WorkOutcome>;
  dispose(): void;
};

export interface WorkSnapshotStore {
  save(snapshot: WorkSnapshot): Promise<void>;
  load(spaceId: string, runId: string): Promise<WorkSnapshot | undefined>;
}

export class MemoryWorkSnapshotStore implements WorkSnapshotStore {
  private readonly snapshots = new Map<string, WorkSnapshot>();

  save(snapshot: WorkSnapshot): Promise<void> {
    this.snapshots.set(
      `${snapshot.spaceId}\n${snapshot.runId}`,
      structuredClone(snapshot),
    );
    return Promise.resolve();
  }

  load(spaceId: string, runId: string): Promise<WorkSnapshot | undefined> {
    const found = this.snapshots.get(`${spaceId}\n${runId}`);
    return Promise.resolve(found ? structuredClone(found) : undefined);
  }
}

const WORK_DB_NAME = "ugoite-work";
const WORK_DB_STORE = "snapshots";

/**
 * Minimal IndexedDB snapshot store (database `ugoite-work`, records
 * keyed by `spaceId:runId`; snapshots contain no credentials). Falls
 * back to memory when IndexedDB is unavailable (tests, SSR).
 */
export class IndexedDbWorkSnapshotStore implements WorkSnapshotStore {
  private dbPromise: Promise<IDBDatabase> | undefined;

  private open(): Promise<IDBDatabase> {
    this.dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(WORK_DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(WORK_DB_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this.dbPromise;
  }

  async save(snapshot: WorkSnapshot): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(WORK_DB_STORE, "readwrite");
      tx.objectStore(WORK_DB_STORE).put(
        snapshot,
        `${snapshot.spaceId}:${snapshot.runId}`,
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async load(
    spaceId: string,
    runId: string,
  ): Promise<WorkSnapshot | undefined> {
    const db = await this.open();
    return await new Promise<WorkSnapshot | undefined>((resolve, reject) => {
      const request = db.transaction(WORK_DB_STORE, "readonly")
        .objectStore(WORK_DB_STORE)
        .get(`${spaceId}:${runId}`);
      request.onsuccess = () =>
        resolve(request.result as WorkSnapshot | undefined);
      request.onerror = () => reject(request.error);
    });
  }
}

export const createWorkSnapshotStore = (): WorkSnapshotStore =>
  typeof indexedDB === "undefined"
    ? new MemoryWorkSnapshotStore()
    : new IndexedDbWorkSnapshotStore();

/** Read operation names exposed by the generated Work projection. */
export const WORK_READ_OPERATIONS: readonly string[] = Object.keys(projection);

export const AUTHOR_ENTRY = "author_entry";
export const AUTHOR_FORM = "author_form";
export const AUTHOR_TOOL = "author_tool";

/**
 * Default permit for a scoped target. Read operations come from the
 * generated projection; authoring pseudo-tools ride along as reads
 * when the matching write operation is permitted.
 */
export const buildWorkPermit = (input: {
  targetKind?: "entry" | "form" | "tool";
  formName?: string;
  forms?: readonly string[];
  entryId?: string;
  entryVersion?: number;
}): WorkPermit => {
  const operations = input.targetKind === "form"
    ? ["form.upsert"]
    : input.targetKind === "tool"
    ? ["tool.packages.publish.prepare", "tool.packages.publish.finalize"]
    : input.entryId
    ? ["entry.update"]
    : input.targetKind === "entry"
    ? ["entry.create"]
    : ["entry.create", "entry.update"];
  const readOperations = [...WORK_READ_OPERATIONS];
  if (operations.includes("entry.create")) readOperations.push(AUTHOR_ENTRY);
  if (operations.includes("form.upsert")) readOperations.push(AUTHOR_FORM);
  if (operations.some((op) => op.startsWith("tool.packages.publish"))) {
    readOperations.push(AUTHOR_TOOL);
  }
  return {
    operations,
    forms: input.formName ? [input.formName] : [...(input.forms ?? [])],
    readOperations,
    ...(input.entryId ? { targetEntryId: input.entryId } : {}),
    ...(input.entryId && input.entryVersion !== undefined
      ? { targetEntryVersion: input.entryVersion }
      : {}),
  };
};

type FormFieldSummary = Array<[name: string, type: string]>;

type HostSettings = ModelSettings & {
  providerOptions?: Record<string, unknown>;
};

export type WorkHostOptions = {
  spaceId: string;
  modelHost: PiAiModelHost;
  profile: WorkModelProfile;
  settings: {
    effort?: string;
    maxOutputTokens?: number;
    providerOptions?: Record<string, unknown>;
  };
  apiKey: string | (() => string);
  fetch?: typeof fetch;
  store?: WorkSnapshotStore;
  stepper?: WorkStepper;
  entryApi?: typeof defaultEntryApi;
  formApi?: typeof defaultFormApi;
  sqlApi?: typeof defaultSqlApi;
  changeQuery?: (
    spaceId: string,
    runId: string,
  ) => Promise<
    Array<{ changeId: string; entryId?: string; revisionId?: string }>
  >;
  toolRunner?: ToolRunner;
  readDispatch?: (effect: WorkEffect) => Promise<unknown>;
  writeDispatch?: (
    changeId: string,
    effect: WorkEffect,
  ) => Promise<WorkDispatchResult>;
};

const MAX_READ_TEXT_CHARS = 2000;
const MAX_REASON_CHARS = 500;

const boundText = (value: string, max = MAX_REASON_CHARS): string =>
  value.length > max ? `${value.slice(0, max)}…` : value;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (
  fields: Record<string, unknown>,
  ...names: string[]
): string | undefined => {
  for (const name of names) {
    const value = fields[name];
    if (typeof value === "string" && value) return value;
  }
  return undefined;
};

const truncateReadValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    const chars = [...value];
    return chars.length > MAX_READ_TEXT_CHARS
      ? `${chars.slice(0, MAX_READ_TEXT_CHARS).join("")}...[truncated]`
      : value;
  }
  if (Array.isArray(value)) return value.map(truncateReadValue);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map((
        [key, entry],
      ) => [key, truncateReadValue(entry)]),
    );
  }
  return value;
};

const summarizeRead = (value: unknown): number | undefined => {
  if (Array.isArray(value)) return value.length;
  if (isRecord(value) && Array.isArray(value.rows)) return value.rows.length;
  return undefined;
};

// ---------------------------------------------------------------------------
// Tool schemas (ported from the CLI host catalog builders)
// ---------------------------------------------------------------------------

const JSON_TYPE_BY_FIELD: Record<string, string> = {
  integer: "integer",
  long: "integer",
  number: "number",
  float: "number",
  double: "number",
  decimal: "number",
  boolean: "boolean",
  bool: "boolean",
};

const valuesSchema = (fields: FormFieldSummary | undefined) => ({
  type: "object",
  properties: Object.fromEntries(
    (fields ?? []).map(([name, type]) => [
      name,
      { type: JSON_TYPE_BY_FIELD[type] ?? "string" },
    ]),
  ),
  additionalProperties: true,
});

const entryCreateSchema = (
  forms: string[],
  formFields: Map<string, FormFieldSummary>,
) => {
  if (forms.length === 1 && formFields.has(forms[0])) {
    return {
      type: "object",
      properties: {
        form_ref: { type: "string", enum: [forms[0]] },
        form_version: { type: "integer" },
        values: valuesSchema(formFields.get(forms[0])),
      },
      required: ["form_ref", "form_version", "values"],
      additionalProperties: false,
    };
  }
  return {
    type: "object",
    properties: {
      form: { type: "string" },
      form_ref: { type: "string" },
      form_version: { type: "integer" },
      values: valuesSchema(undefined),
    },
    required: ["form", "form_ref", "form_version", "values"],
    additionalProperties: false,
  };
};

const entryUpdateSchema = (formFields: Map<string, FormFieldSummary>) => ({
  type: "object",
  properties: {
    entry_id: { type: "string" },
    revision: { type: "integer" },
    form_version: { type: "integer" },
    values: valuesSchema(
      formFields.size === 1 ? [...formFields.values()][0] : undefined,
    ),
  },
  required: ["entry_id", "revision", "form_version", "values"],
  additionalProperties: false,
});

const formUpsertSchema = () => ({
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    columns: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          type: { type: "string" },
          required: { type: "boolean" },
        },
        required: ["name", "type", "required"],
        additionalProperties: true,
      },
    },
  },
  required: ["name", "description", "columns"],
  additionalProperties: true,
});

const askQuestionSchema = () => {
  const string = { type: "string" };
  const properties: Record<string, unknown> = {
    question_id: string,
    target_id: string,
    reason: { type: "string", enum: ["intent", "required", "design"] },
    kind: { type: "string", enum: ["text", "one", "many"] },
    title: string,
    context: string,
    affected: { type: "array", items: string },
    label: string,
    placeholder: string,
    max_length: { type: "integer" },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: { id: string, label: string, detail: string },
        required: ["id", "label"],
        additionalProperties: false,
      },
    },
    actions: {
      type: "array",
      items: { type: "string", enum: ["answer", "later", "skip"] },
    },
  };
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
};

const authorEntrySchema = () => ({
  type: "object",
  properties: {
    form: { type: "string" },
    form_ref: { type: "string" },
    values: { type: "object", additionalProperties: true },
  },
  required: ["values"],
  additionalProperties: true,
});

const authorFormSchema = () => formUpsertSchema();

const authorToolSchema = () => ({
  type: "object",
  properties: {
    package_id: { type: "string" },
    files: { type: "object", additionalProperties: { type: "string" } },
    expectations: {
      type: "object",
      properties: {
        entrypoint: { type: "string" },
        interaction_marker: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  required: ["files"],
  additionalProperties: true,
});

const formFieldSummaries = (form: Form): FormFieldSummary =>
  Object.entries(form.fields ?? {}).map((
    [name, def],
  ) => [name, def.type ?? "string"]);

const readProjectionSchema = (operation: string): Record<string, unknown> => {
  const entry =
    (projection as Record<string, { argumentSchema?: unknown }>)[operation];
  return isRecord(entry?.argumentSchema)
    ? entry.argumentSchema
    : { type: "object", properties: {}, additionalProperties: true };
};

// ---------------------------------------------------------------------------
// Host
// ---------------------------------------------------------------------------

export class WorkHost implements WorkHostLike {
  private readonly deps: WorkHostOptions;
  private readonly listeners = new Set<(snapshot: WorkHostSnapshot) => void>();
  private readonly store: WorkSnapshotStore;
  private catalog = new Map<string, WorkModelToolDef>();
  private state: WorkState | undefined;
  private attempts: WorkAttemptSummary[] = [];
  private sources: WorkOutcomeSource[] = [];
  private outcome: WorkOutcome | undefined;
  private question: WorkQuestion | null = null;
  private error: string | undefined;
  private questionChanged = false;
  private controller: AbortController | undefined;
  private drivePromise: Promise<WorkOutcome> | undefined;
  private stopRequested = false;
  private pausedAtQuestion = false;
  private readonly callNames = new Map<string, string>();

  constructor(deps: WorkHostOptions) {
    this.deps = deps;
    this.store = deps.store ?? createWorkSnapshotStore();
  }

  subscribe(listener: (snapshot: WorkHostSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): WorkHostSnapshot {
    return {
      runId: this.state?.runId || undefined,
      phase: this.phase(),
      question: this.question,
      outcome: this.outcome,
      attempts: [...this.attempts],
      error: this.error,
      questionChanged: this.questionChanged || undefined,
    };
  }

  dispose(): void {
    this.listeners.clear();
  }

  private phase(): WorkHostSnapshot["phase"] {
    if (!this.state) return "idle";
    if (this.outcome && this.outcome.status !== "waiting") return "finished";
    if (this.question) return "waiting";
    if (this.outcome) return "finished";
    return "running";
  }

  private emit(): void {
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private stepper(): WorkStepper {
    return this.deps.stepper ??
      ((action, value) => invokeWork(action, value));
  }

  private apiKey(): string {
    return typeof this.deps.apiKey === "function"
      ? this.deps.apiKey()
      : this.deps.apiKey;
  }

  private settings(): HostSettings {
    return {
      endpointId: this.deps.profile.providerId ?? "openai",
      modelId: this.deps.profile.modelId,
      ...(this.deps.settings.effort !== undefined
        ? { effort: this.deps.settings.effort }
        : {}),
      ...(this.deps.settings.maxOutputTokens !== undefined
        ? { maxOutputTokens: this.deps.settings.maxOutputTokens }
        : {}),
      ...(this.deps.settings.providerOptions !== undefined
        ? { providerOptions: this.deps.settings.providerOptions }
        : {}),
    };
  }

  private async save(pendingEffects: WorkEffectOut[]): Promise<void> {
    if (!this.state?.runId) return;
    await this.store.save({
      schemaVersion: 1,
      runId: this.state.runId,
      spaceId: this.deps.spaceId,
      engineState: this.state,
      pendingEffects,
      settings: this.settings(),
      ...(this.outcome ? { lastOutcome: this.outcome } : {}),
      savedAt: Date.now(),
    }).catch(() => undefined);
  }

  private async step(input: WorkInput): Promise<WorkStepResult> {
    const result = await this.stepper()("work.step", {
      state: this.state,
      input,
    }) as WorkStepResult;
    return result;
  }

  private async outcomeOf(state: WorkState): Promise<WorkOutcome> {
    try {
      return await this.stepper()(
        "work.outcome",
        { state },
      ) as WorkOutcome;
    } catch {
      return syntheticOutcome(state);
    }
  }

  private enrich(outcome: WorkOutcome): WorkOutcome {
    if (this.sources.length === 0) return outcome;
    const known = new Set(outcome.sources.map((s) => s.entryId));
    return {
      ...outcome,
      sources: [
        ...outcome.sources,
        ...this.sources.filter((s) => !known.has(s.entryId)),
      ],
    };
  }

  private applyEvents(events: WorkEvent[]): void {
    for (const event of events) {
      const kind = event.kind;
      if (kind.kind === "attemptStarted") {
        this.attempts.push({
          operation: kind.operation,
          correlationId: kind.correlationId,
          status: "running",
        });
      } else if (kind.kind === "attemptFinished") {
        const attempt = [...this.attempts]
          .reverse()
          .find((a) => a.correlationId === kind.correlationId);
        if (attempt) {
          attempt.status = attemptStatusFor(kind.status);
        }
      } else if (kind.kind === "questionOpened") {
        this.question = kind.question;
        this.pausedAtQuestion = true;
      } else if (kind.kind === "questionRecorded") {
        this.questionChanged = false;
      }
    }
  }

  private async applyStep(
    result: WorkStepResult,
    pendingEffects: WorkEffectOut[],
  ): Promise<void> {
    this.state = result.state;
    this.applyEvents(result.events);
    // The engine state is the authority for the pending question:
    // `later` only bumps its revision there (no questionOpened event),
    // and answered/skipped questions disappear from it. Sync from
    // state after every step (fresh clone — WASM results never alias
    // host-held objects), so subscribers always see the latest.
    const pending = result.state.pendingQuestion;
    this.question = pending ? structuredClone(pending) : null;
    this.pausedAtQuestion = pending != null;
    if (result.error) {
      this.error = result.error;
    }
    await this.save(pendingEffects);
    this.emit();
  }

  // -- lifecycle -----------------------------------------------------------

  async start(input: {
    prompt: string;
    mode: DialogueMode;
    permit: WorkPermit;
  }): Promise<WorkOutcome> {
    this.controller = new AbortController();
    this.stopRequested = false;
    this.pausedAtQuestion = false;
    this.attempts = [];
    this.sources = [];
    this.outcome = undefined;
    this.question = null;
    this.error = undefined;
    this.questionChanged = false;

    const { permit, catalog } = await this.buildCatalog(input.permit);
    this.catalog = catalog;

    const runId = crypto.randomUUID();
    const empty = await this.stepper()("work.new", undefined).catch(() =>
      undefined
    );
    this.state = (empty as WorkState | undefined) ??
      emptyState(runId, input.mode, permit);
    const result = await this.step({
      kind: "start",
      data: { runId, prompt: input.prompt, mode: input.mode, permit },
    });
    await this.applyStep(result, result.effects);
    if (result.error) {
      this.outcome = this.enrich(await this.outcomeOf(this.state));
      this.emit();
      return this.outcome;
    }
    return await this.drive(result.effects);
  }

  async answer(
    response: import("./types").QuestionResponse,
  ): Promise<WorkOutcome | undefined> {
    if (!this.state) return undefined;
    this.error = undefined;
    this.questionChanged = false;
    const result = await this.step({
      kind: "questionResponse",
      data: response,
    });
    if (result.error) {
      this.questionChanged = true;
      await this.applyStep(result, []);
      // The engine state carries the latest question revision; the
      // panel re-renders from it and shows the refresh alert.
      this.pausedAtQuestion = Boolean(this.state.pendingQuestion);
      this.emit();
      return undefined;
    }
    this.pausedAtQuestion = false;
    const finish = result.effects.find((e) => e.kind === "finish");
    await this.applyStep(result, result.effects);
    if (finish && finish.kind === "finish") {
      // Covers the `later` decision (Waiting finish) and any terminal.
      this.outcome = this.enrich(finish.outcome);
      this.pausedAtQuestion = Boolean(this.state.pendingQuestion);
      await this.save([]);
      this.emit();
      return this.outcome;
    }
    return await this.drive(result.effects);
  }

  async stop(): Promise<WorkOutcome | undefined> {
    if (!this.state || this.stopRequested) return this.drivePromise;
    this.stopRequested = true;
    this.controller?.abort();
    if (this.pausedAtQuestion && !this.drivePromise) {
      const result = await this.step({ kind: "stopRequested" });
      await this.applyStep(result, result.effects);
      const finish = result.effects.find((e) => e.kind === "finish");
      if (finish?.kind === "finish") {
        this.outcome = this.enrich(finish.outcome);
        this.pausedAtQuestion = false;
        await this.save([]);
        this.emit();
        return this.outcome;
      }
      if (result.effects.length) return await this.drive(result.effects);
      this.outcome = this.enrich(await this.outcomeOf(this.state));
      this.emit();
      return this.outcome;
    }
    return this.drivePromise;
  }

  async resume(runId: string): Promise<WorkOutcome> {
    const snapshot = await this.store.load(this.deps.spaceId, runId);
    if (!snapshot) {
      throw new Error(`no persisted Work run ${runId}`);
    }
    this.controller = new AbortController();
    this.state = snapshot.engineState;
    this.outcome = snapshot.lastOutcome;
    this.question = snapshot.engineState.pendingQuestion
      ? structuredClone(snapshot.engineState.pendingQuestion)
      : null;
    this.pausedAtQuestion = this.question !== null;
    this.attempts = [];
    this.sources = [];
    this.error = undefined;
    this.questionChanged = false;
    this.stopRequested = false;
    const { catalog } = await this.buildCatalog(snapshot.engineState.permit);
    this.catalog = catalog;
    this.emit();

    // Reconcile a frozen pending write before dispatching anything else.
    const pendingWrite = snapshot.engineState.pendingWrite;
    if (pendingWrite) {
      const reconciled = await this.reconcile(
        pendingWrite.effect,
        pendingWrite.changeId,
      );
      if (reconciled) {
        const result = await this.step({
          kind: "writeReconciled",
          data: {
            changeId: pendingWrite.changeId,
            targetId: reconciled.targetId,
            revisionId: reconciled.revisionId,
            resource: reconciled.resource,
          },
        });
        await this.applyStep(result, result.effects);
        if (!result.error) {
          return await this.drive(result.effects);
        }
      }
      this.outcome = this.enrich(await this.outcomeOf(this.state));
      await this.save([]);
      this.emit();
      return this.outcome;
    }

    if (snapshot.pendingEffects.length > 0) {
      return await this.drive(snapshot.pendingEffects);
    }
    if (this.state.pendingQuestion) {
      this.outcome = this.enrich(await this.outcomeOf(this.state));
      await this.save([]);
      this.emit();
      return this.outcome;
    }
    this.outcome = this.enrich(await this.outcomeOf(this.state));
    this.emit();
    return this.outcome;
  }

  private async reconcile(
    effect: WorkEffect,
    changeId: string,
  ): Promise<
    { targetId: string; revisionId?: string; resource: string } | undefined
  > {
    const runId = this.state?.runId ?? "";
    const resource = effect.operation === "form.upsert" ? "form" : "entry";
    try {
      const queryFn = this.deps.changeQuery ?? defaultChangeQuery;
      const changes = await queryFn(this.deps.spaceId, runId);
      const match = changes.find((change) => change.changeId === changeId);
      if (!match) return undefined;
      const targetId = match.entryId ?? effect.target;
      if (!targetId) return undefined;
      return { targetId, revisionId: match.revisionId, resource };
    } catch {
      return undefined;
    }
  }

  // -- catalog -------------------------------------------------------------

  private async buildCatalog(permit: WorkPermit): Promise<{
    permit: WorkPermit;
    catalog: Map<string, WorkModelToolDef>;
  }> {
    const formApi = this.deps.formApi ?? defaultFormApi;
    let forms: Form[] = [];
    try {
      forms = await formApi.list(this.deps.spaceId);
    } catch {
      forms = [];
    }
    const discovered = forms.map((form) => form.name).filter(Boolean);
    const widenedPermit: WorkPermit = permit.forms.length > 0
      ? permit
      : { ...permit, forms: discovered };
    const formFields = new Map<string, FormFieldSummary>();
    for (const name of widenedPermit.forms) {
      const listed = forms.find((form) => form.name === name);
      if (listed) formFields.set(name, formFieldSummaries(listed));
    }
    for (const name of widenedPermit.forms) {
      if (formFields.has(name)) continue;
      try {
        const definition = await formApi.get(this.deps.spaceId, name);
        formFields.set(name, formFieldSummaries(definition));
      } catch {
        // Generic schema remains available for this form.
      }
    }

    const catalog = new Map<string, WorkModelToolDef>();
    for (const operation of WORK_READ_OPERATIONS) {
      catalog.set(operation, {
        name: operation,
        description: `Read operation ${operation}`,
        parameters: readProjectionSchema(operation),
      });
    }
    catalog.set("entry.create", {
      name: "entry.create",
      description: "Create an entry in a permitted form",
      parameters: entryCreateSchema(widenedPermit.forms, formFields) as Record<
        string,
        unknown
      >,
    });
    catalog.set("entry.update", {
      name: "entry.update",
      description:
        "Update fields of an existing entry (patch semantics; host merges)",
      parameters: entryUpdateSchema(formFields),
    });
    catalog.set("form.upsert", {
      name: "form.upsert",
      description: "Create or evolve a form definition",
      parameters: formUpsertSchema(),
    });
    catalog.set(AUTHOR_ENTRY, {
      name: AUTHOR_ENTRY,
      description:
        "Draft entry fields with read tools only; the parent publishes",
      parameters: authorEntrySchema(),
    });
    catalog.set(AUTHOR_FORM, {
      name: AUTHOR_FORM,
      description:
        "Draft a form definition with read tools only; the parent publishes",
      parameters: authorFormSchema(),
    });
    catalog.set(AUTHOR_TOOL, {
      name: AUTHOR_TOOL,
      description:
        "Draft a tool package and run its checks; publishing stays with the parent",
      parameters: authorToolSchema(),
    });
    catalog.set("ask_question", {
      name: "ask_question",
      description: "Ask the user one question",
      parameters: askQuestionSchema(),
    });
    return { permit: widenedPermit, catalog };
  }

  private toolsFor(names: string[]): WorkModelToolDef[] {
    return names.map((name) =>
      this.catalog.get(name) ?? {
        name,
        description: `Operation ${name}`,
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: true,
        },
      }
    );
  }

  // -- drive loop ------------------------------------------------------------

  private drive(effects: WorkEffectOut[]): Promise<WorkOutcome> {
    if (this.drivePromise) return this.drivePromise;
    const queue = [...effects];
    this.drivePromise = (async () => {
      try {
        return await this.driveQueue(queue);
      } finally {
        this.drivePromise = undefined;
      }
    })();
    return this.drivePromise;
  }

  private async driveQueue(queue: WorkEffectOut[]): Promise<WorkOutcome> {
    while (queue.length > 0) {
      const effect = queue.shift()!;
      if (effect.kind === "finish") {
        this.outcome = this.enrich(effect.outcome);
        this.pausedAtQuestion = false;
        await this.save([]);
        this.emit();
        return this.outcome;
      }
      if (effect.kind === "askQuestion") {
        this.question = effect.question;
        this.pausedAtQuestion = true;
        this.outcome = this.enrich(await this.outcomeOf(this.state!));
        await this.save([]);
        this.emit();
        return this.outcome;
      }
      if (effect.kind === "callModel") {
        const input = await this.modelInput(effect);
        const result = await this.step(input);
        queue.length = 0;
        queue.push(...result.effects);
        const finish = result.effects.find((e) => e.kind === "finish");
        await this.applyStep(result, result.effects);
        if (result.error) return await this.finishFromState();
        if (finish) continue; // handled at loop top
        continue;
      }
      if (effect.kind === "dispatch") {
        const { input, unconfirmed } = await this.dispatchEffect(effect);
        const result = await this.step(input);
        queue.length = 0;
        queue.push(...result.effects);
        await this.applyStep(result, result.effects);
        if (result.error) return await this.finishFromState();
        if (unconfirmed) return await this.finishFromState();
        continue;
      }
    }
    return await this.finishFromState();
  }

  private async finishFromState(): Promise<WorkOutcome> {
    this.outcome = this.enrich(await this.outcomeOf(this.state!));
    if (this.state?.pendingQuestion) {
      this.question = structuredClone(this.state.pendingQuestion);
      this.pausedAtQuestion = true;
    }
    await this.save([]);
    this.emit();
    return this.outcome;
  }

  private async modelInput(
    effect: Extract<WorkEffectOut, { kind: "callModel" }>,
  ): Promise<WorkInput> {
    if (this.stopRequested) return { kind: "stopRequested" };
    const messages = effect.messages.map((message) =>
      message.role === "tool" && !message.toolName && message.toolCallId
        ? { ...message, toolName: this.callNames.get(message.toolCallId) }
        : message
    );
    const turn = await this.deps.modelHost.completeTurn(
      this.deps.profile,
      this.deps.settings,
      { messages, tools: this.toolsFor(effect.tools) },
      {
        apiKey: this.apiKey(),
        signal: this.controller?.signal,
        fetch: this.deps.fetch,
        keepContinuation: () => {},
      },
    );
    switch (turn.state) {
      case "ready":
        for (const call of turn.calls) this.callNames.set(call.id, call.name);
        return {
          kind: "modelTurn",
          data: {
            requestId: effect.requestId,
            text: turn.text,
            calls: turn.calls.map((call) => ({
              id: call.id,
              name: call.name,
              arguments: call.args,
            })) as WorkModelCall[],
          },
        };
      case "stopped":
        return { kind: "stopRequested" };
      case "incomplete":
        return {
          kind: "hostFailed",
          data: {
            kind: "output_limit",
            message: turn.message ?? "output limit",
          },
        };
      case "invalid_tool_calls":
        return {
          kind: "hostFailed",
          data: {
            kind: "invalid_tool_calls",
            message: turn.message ?? "invalid tool calls",
          },
        };
      case "provider_error":
        return {
          kind: "hostFailed",
          data: {
            kind: "provider_error",
            message: turn.message ?? "provider error",
          },
        };
    }
  }

  private async dispatchEffect(
    effect: Extract<WorkEffectOut, { kind: "dispatch" }>,
  ): Promise<{ input: WorkInput; unconfirmed: boolean }> {
    if (effect.isRead) {
      const value = this.deps.readDispatch
        ? await this.deps.readDispatch(effect.effect)
        : await this.dispatchRead(effect.effect, effect.changeId);
      const count = summarizeRead(value);
      if (count !== undefined) {
        const attempt = [...this.attempts]
          .reverse()
          .find((a) => a.correlationId === effect.changeId);
        if (attempt) attempt.resultCount = count;
      }
      const summary = isRecord(value) && typeof value.summary === "string"
        ? value.summary
        : undefined;
      if (summary) {
        const attempt = [...this.attempts]
          .reverse()
          .find((a) => a.correlationId === effect.changeId);
        if (attempt) attempt.summary = summary;
      }
      return {
        input: {
          kind: "readResult",
          data: { requestId: effect.changeId, result: value },
        },
        unconfirmed: false,
      };
    }

    const attempt = [...this.attempts]
      .reverse()
      .find((a) => a.correlationId === effect.changeId);
    if (attempt) attempt.status = "verifying";
    const outcome = this.deps.writeDispatch
      ? await this.deps.writeDispatch(effect.changeId, effect.effect)
      : await this.dispatchWrite(effect.changeId, effect.effect);
    switch (outcome.kind) {
      case "committed":
        return {
          input: {
            kind: "writeCommitted",
            data: {
              changeId: effect.changeId,
              targetId: outcome.targetId,
              revisionId: outcome.revisionId,
              resource: outcome.resource,
            },
          },
          unconfirmed: false,
        };
      case "rejected":
        return {
          input: {
            kind: "writeRejected",
            data: { changeId: effect.changeId, reason: outcome.reason },
          },
          unconfirmed: false,
        };
      case "unconfirmed":
        return {
          input: {
            kind: "writeUnconfirmed",
            data: { changeId: effect.changeId },
          },
          unconfirmed: true,
        };
      case "read":
        return {
          input: {
            kind: "readResult",
            data: { requestId: effect.changeId, result: outcome.value },
          },
          unconfirmed: false,
        };
    }
  }

  // -- dispatch: reads -------------------------------------------------------

  private async dispatchRead(
    effect: WorkEffect,
    _changeId: string,
  ): Promise<unknown> {
    if (
      effect.operation === AUTHOR_ENTRY ||
      effect.operation === AUTHOR_FORM ||
      effect.operation === AUTHOR_TOOL
    ) {
      return await this.runChildDraft(effect);
    }
    try {
      const value = await this.executeRead(effect);
      return truncateReadValue(value);
    } catch (error) {
      return {
        status: "rejected",
        error: boundText(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }

  private async executeRead(effect: WorkEffect): Promise<unknown> {
    const spaceId = this.deps.spaceId;
    const entryApi = this.deps.entryApi ?? defaultEntryApi;
    const formApi = this.deps.formApi ?? defaultFormApi;
    const sqlApi = this.deps.sqlApi ?? defaultSqlApi;
    switch (effect.operation) {
      case "form.list":
        return await formApi.list(spaceId);
      case "entry.query": {
        const query =
          (effect.fields.query ?? effect.fields) as EntryPageRequest;
        const page = await entryApi.query(
          spaceId,
          query,
          this.controller?.signal,
        );
        this.collectSources(page);
        return page;
      }
      case "sql.lint": {
        const sql = stringField(effect.fields, "sql");
        if (!sql) throw new Error("sql.lint requires `sql`");
        return await lintSql(sql);
      }
      case "sql.query": {
        const body = { limit: 50, ...effect.fields } as SqlQueryRequest;
        return await sqlApi.query(spaceId, body, this.controller?.signal);
      }
      case "sql.query.count": {
        const body = effect.fields as unknown as SqlQueryCountRequest;
        return {
          count: await sqlApi.count(spaceId, body, this.controller?.signal),
        };
      }
      case "sql.query.plan": {
        const body = {
          parameters: {},
          ...effect.fields,
        } as SqlQueryPlanRequest;
        return await sqlApi.plan(spaceId, body, this.controller?.signal);
      }
      case "tool.packages.revision.manifest": {
        const response = await protocolFetchResponse(
          "tool.packages.revision.manifest",
          { space_id: spaceId },
          { jsonBody: effect.fields, signal: this.controller?.signal },
        );
        const text = await response.text();
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      }
      default:
        throw new Error(`unsupported read operation ${effect.operation}`);
    }
  }

  private collectSources(page: unknown): void {
    if (!isRecord(page) || !Array.isArray(page.rows)) return;
    for (const row of page.rows) {
      if (this.sources.length >= 20) return;
      if (!isRecord(row) || typeof row.id !== "string") continue;
      if (this.sources.some((s) => s.entryId === row.id)) continue;
      const label = typeof row.preview === "string" && row.preview.trim() &&
          row.preview !== row.id
        ? row.preview
        : undefined;
      this.sources.push({
        entryId: row.id,
        ...(typeof row.revision_id === "string"
          ? { revisionId: row.revision_id }
          : {}),
        ...(label ? { label } : {}),
      });
    }
  }

  // -- dispatch: writes ------------------------------------------------------

  private async dispatchWrite(
    changeId: string,
    effect: WorkEffect,
  ): Promise<WorkDispatchResult> {
    switch (effect.operation) {
      case "entry.create":
        return await this.writeEntryCreate(changeId, effect);
      case "entry.update":
        return await this.writeEntryUpdate(changeId, effect);
      case "form.upsert":
        return await this.writeFormUpsert(changeId, effect);
      default:
        if (effect.operation.startsWith("tool.packages.publish")) {
          return {
            kind: "rejected",
            reason: boundText(
              "tool package publish is not supported by the browser Work host yet",
            ),
          };
        }
        return {
          kind: "rejected",
          reason: boundText(
            `operation ${effect.operation} is not supported by the browser Work host yet`,
          ),
        };
    }
  }

  private cleanFields(effect: WorkEffect): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(effect.fields).filter(([key]) =>
        key !== "form_version" && key !== "form_ref" && key !== "form"
      ),
    );
  }

  private classifyWriteError(error: unknown): WorkDispatchResult {
    const message = boundText(
      error instanceof Error ? error.message : String(error),
    );
    if (error instanceof RevisionConflictError) {
      return { kind: "rejected", reason: message };
    }
    if (error instanceof UgoiteApiError) {
      if (error.mutationOutcome === "rejected") {
        return { kind: "rejected", reason: message };
      }
      if (
        error.status !== undefined && error.status >= 400 && error.status < 500
      ) {
        return { kind: "rejected", reason: message };
      }
      if (error.kind.includes("invalid")) {
        return { kind: "rejected", reason: message };
      }
      return { kind: "unconfirmed" };
    }
    return { kind: "unconfirmed" };
  }

  private async writeEntryCreate(
    changeId: string,
    effect: WorkEffect,
  ): Promise<WorkDispatchResult> {
    if (this.state?.permit.targetEntryId) {
      return {
        kind: "rejected",
        reason: "entry.create is not permitted for a targeted entry run",
      };
    }
    const form = effect.form ??
      stringField(effect.fields, "form", "form_ref", "formRef");
    if (!form) {
      return { kind: "rejected", reason: "entry.create requires a form" };
    }
    const entryApi = this.deps.entryApi ?? defaultEntryApi;
    const payload = {
      form,
      fields: this.cleanFields(effect),
      ...(effect.target ? { id: effect.target } : {}),
      run_id: this.state?.runId ?? "",
      change_id: changeId,
    } as EntryCreatePayload & { run_id: string; change_id: string };
    try {
      const created = await entryApi.create(this.deps.spaceId, payload);
      if (!created.id) return { kind: "unconfirmed" };
      return {
        kind: "committed",
        targetId: created.id,
        revisionId: created.revision_id,
        resource: "entry",
      };
    } catch (error) {
      return this.classifyWriteError(error);
    }
  }

  private async writeEntryUpdate(
    changeId: string,
    effect: WorkEffect,
  ): Promise<WorkDispatchResult> {
    const entryId = effect.target;
    if (!entryId) {
      return {
        kind: "rejected",
        reason: "entry.update requires a target entry",
      };
    }
    const boundEntryId = this.state?.permit.targetEntryId;
    if (boundEntryId && boundEntryId !== entryId) {
      return {
        kind: "rejected",
        reason: "entry.update target is not the permitted entry",
      };
    }
    const boundVersion = this.state?.permit.targetEntryVersion;
    if (
      boundEntryId && boundVersion !== undefined &&
      effect.expectedRevision !== boundVersion
    ) {
      return {
        kind: "rejected",
        reason: "entry.update revision does not match the permitted revision",
      };
    }
    const entryApi = this.deps.entryApi ?? defaultEntryApi;
    let current;
    try {
      current = await entryApi.get(this.deps.spaceId, entryId);
    } catch (error) {
      return {
        kind: "rejected",
        reason: boundText(
          `cannot read current entry: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      };
    }
    if (
      effect.expectedRevision !== undefined &&
      current.entry_version !== undefined &&
      current.entry_version !== effect.expectedRevision
    ) {
      return {
        kind: "rejected",
        reason:
          `revision conflict: expected entry_version ${effect.expectedRevision}, current ${current.entry_version}`,
      };
    }
    const fields: Record<string, unknown> = { ...(current.fields ?? {}) };
    const extraAttributes: Record<string, unknown> = {
      ...(current.extra_attributes ?? {}),
    };
    for (const [key, value] of Object.entries(this.cleanFields(effect))) {
      delete extraAttributes[key];
      fields[key] = value;
    }
    const payload = {
      fields,
      extra_attributes: extraAttributes,
      form: effect.form ?? current.form,
      parent_revision_id: current.revision_id,
      run_id: this.state?.runId ?? "",
      change_id: changeId,
    } as EntryUpdatePayload & { run_id: string; change_id: string };
    try {
      const updated = await entryApi.update(
        this.deps.spaceId,
        entryId,
        payload,
      );
      return {
        kind: "committed",
        targetId: entryId,
        revisionId: updated.revision_id,
        resource: "entry",
      };
    } catch (error) {
      return this.classifyWriteError(error);
    }
  }

  private async writeFormUpsert(
    _changeId: string,
    effect: WorkEffect,
  ): Promise<WorkDispatchResult> {
    const mapped = mapFormUpsert(effect.fields);
    if (!mapped) {
      return { kind: "rejected", reason: "form.upsert requires a form name" };
    }
    const formApi = this.deps.formApi ?? defaultFormApi;
    const payload = {
      ...mapped.payload,
      ...(this.state?.runId ? { run_id: this.state.runId } : {}),
    };
    try {
      const existing = await formApi.list(this.deps.spaceId)
        .then((forms) => forms.some((form) => form.name === mapped.name))
        .catch(() => false);
      // Confirmation comes from the server receipt (applied flag + real
      // Change ID), never from the save response alone. A test double or
      // older client without receipt support cannot confirm either.
      const withReceipt = existing
        ? formApi.saveWithReceipt?.bind(formApi)
        : formApi.createWithReceipt?.bind(formApi);
      if (!withReceipt) {
        if (existing) {
          await formApi.save(this.deps.spaceId, payload);
        } else {
          await formApi.create(this.deps.spaceId, payload);
        }
        return { kind: "unconfirmed" };
      }
      const { form: saved, receipt } = await withReceipt(
        this.deps.spaceId,
        payload,
      );
      if (!receipt) return { kind: "unconfirmed" };
      if (!receipt.applied) {
        return {
          kind: "rejected",
          reason: "form.upsert no-op: form unchanged",
        };
      }
      return {
        kind: "committed",
        targetId: saved.name || mapped.name,
        revisionId: receipt.changeId ?? String(receipt.formVersion),
        resource: "form",
      };
    } catch (error) {
      return this.classifyWriteError(error);
    }
  }

  // -- author_* child drafts ---------------------------------------------------

  private async runChildDraft(effect: WorkEffect): Promise<unknown> {
    const kind = effect.operation === AUTHOR_ENTRY
      ? "entry"
      : effect.operation === AUTHOR_FORM
      ? "form"
      : "tool";
    const permit = this.state?.permit;
    const allowedReads = WORK_READ_OPERATIONS.filter((op) =>
      permit?.readOperations.includes(op)
    );
    const childToolNames = kind === "tool"
      ? allowedReads
      : allowedReads.filter((op) => op !== "tool.packages.revision.manifest");
    const base: import("./types").WorkMessage[] = [
      {
        role: "system",
        content:
          "You draft structured content using read tools only. Return only the requested JSON draft as your final message.",
      },
      {
        role: "user",
        content: JSON.stringify({
          kind,
          request: effect.fields,
          ...(effect.form ? { form: effect.form } : {}),
          ...(effect.target ? { target: effect.target } : {}),
        }),
      },
    ];
    const messages = [...base];
    const maxRounds = 50;
    for (let round = 0; round < maxRounds; round++) {
      if (this.stopRequested || this.controller?.signal.aborted) {
        return { status: "rejected", reason: "authoring stopped" };
      }
      const turn = await this.deps.modelHost.completeTurn(
        this.deps.profile,
        this.deps.settings,
        { messages, tools: this.toolsFor(childToolNames) },
        {
          apiKey: this.apiKey(),
          signal: this.controller?.signal,
          fetch: this.deps.fetch,
          keepContinuation: () => {},
        },
      );
      if (turn.state === "stopped") {
        return { status: "rejected", reason: "authoring stopped" };
      }
      if (turn.state !== "ready") {
        return {
          status: "rejected",
          reason: boundText(turn.message ?? `authoring ${turn.state}`),
        };
      }
      if (turn.calls.length === 0) {
        return await this.finishChildDraft(kind, turn.text);
      }
      messages.push({
        role: "assistant",
        content: turn.text,
        toolCallId: turn.calls[0].id,
      });
      for (const call of turn.calls) this.callNames.set(call.id, call.name);
      for (const call of turn.calls) {
        const readEffect: WorkEffect = {
          operation: call.name,
          fields: call.args,
        };
        let value: unknown;
        try {
          value = truncateReadValue(await this.executeRead(readEffect));
        } catch (error) {
          value = {
            status: "rejected",
            error: boundText(
              error instanceof Error ? error.message : String(error),
            ),
          };
        }
        messages.push({
          role: "tool",
          content: JSON.stringify(value),
          toolCallId: call.id,
          toolName: call.name,
        });
      }
    }
    return {
      status: "rejected",
      reason: "authoring exceeded the child round bound",
    };
  }

  private async finishChildDraft(
    kind: "entry" | "form" | "tool",
    text: string,
  ): Promise<unknown> {
    const parsed = parseChildDraft(text);
    if (parsed === undefined) {
      return { status: "rejected", reason: "child returned an invalid draft" };
    }
    if (kind === "entry") {
      const draft = validateEntryDraft(parsed);
      return draft
        ? { status: "draft", kind, draft }
        : { status: "rejected", reason: "child entry draft is invalid" };
    }
    if (kind === "form") {
      const draft = validateFormDraft(parsed);
      return draft
        ? { status: "draft", kind, draft }
        : { status: "rejected", reason: "child form draft is invalid" };
    }
    const draft = validateToolDraft(parsed);
    if (!draft) {
      return { status: "rejected", reason: "child tool draft is invalid" };
    }
    const runner = this.deps.toolRunner ?? createBrowserToolRunner();
    const expectedId = draft.packageId ?? "";
    const report = await runner.run(draft, expectedId || "draft");
    const binding = checkToolReport(expectedId || report.packageId, report);
    return {
      status: "draft",
      kind,
      draft,
      publishable: binding.publishable,
      imageUsable: binding.imageUsable,
      report: {
        packageId: report.packageId,
        checks: report.checks,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Draft validation (strict)
// ---------------------------------------------------------------------------

const parseChildDraft = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const validateEntryDraft = (
  value: Record<string, unknown>,
): { form: string; fields: Record<string, unknown> } | undefined => {
  const form = typeof value.form === "string" && value.form.trim()
    ? value.form
    : typeof value.form_ref === "string" && value.form_ref.trim()
    ? value.form_ref
    : undefined;
  if (!form || !isRecord(value.fields)) return undefined;
  return { form, fields: value.fields };
};

const validateFormDraft = (
  value: Record<string, unknown>,
): {
  name: string;
  columns: Array<{ name: string; type: string; required: boolean }>;
} | undefined => {
  if (typeof value.name !== "string" || !value.name.trim()) return undefined;
  const columns = value.columns;
  if (!Array.isArray(columns)) return undefined;
  const validated: Array<{ name: string; type: string; required: boolean }> =
    [];
  for (const column of columns) {
    if (!isRecord(column) || typeof column.name !== "string" || !column.name) {
      return undefined;
    }
    const type = typeof column.type === "string" && column.type
      ? column.type
      : typeof column.field_type === "string"
      ? column.field_type
      : "string";
    validated.push({
      name: column.name,
      type,
      required: column.required === true,
    });
  }
  return { name: value.name, columns: validated };
};

const validateToolDraft = (
  value: Record<string, unknown>,
): ToolPackageDraft | undefined => {
  if (!isRecord(value.files)) return undefined;
  const files: Record<string, string> = {};
  for (const [path, text] of Object.entries(value.files)) {
    if (typeof text !== "string") return undefined;
    files[path] = text;
  }
  if (Object.keys(files).length === 0) return undefined;
  const expectations = isRecord(value.expectations)
    ? value.expectations
    : undefined;
  return {
    ...(typeof value.package_id === "string"
      ? { packageId: value.package_id }
      : {}),
    files,
    ...(expectations
      ? {
        expectations: {
          ...(typeof expectations.entrypoint === "string"
            ? { entrypoint: expectations.entrypoint }
            : {}),
          ...(typeof expectations.interaction_marker === "string"
            ? { interactionMarker: expectations.interaction_marker }
            : typeof expectations.interactionMarker === "string"
            ? { interactionMarker: expectations.interactionMarker }
            : {}),
        },
      }
      : {}),
  };
};

const mapFormUpsert = (
  fields: Record<string, unknown>,
): { name: string; payload: FormCreatePayload } | undefined => {
  const name = typeof fields.name === "string" && fields.name.trim()
    ? fields.name
    : undefined;
  if (!name) return undefined;
  let formFields: Record<string, FormCreatePayload["fields"][string]> = {};
  if (isRecord(fields.fields)) {
    formFields = fields.fields as typeof formFields;
  } else if (Array.isArray(fields.columns)) {
    for (const column of fields.columns) {
      if (
        !isRecord(column) || typeof column.name !== "string" || !column.name
      ) {
        continue;
      }
      const type = typeof column.type === "string" && column.type
        ? column.type
        : typeof column.field_type === "string"
        ? column.field_type
        : "string";
      formFields[column.name] = { type, required: column.required === true };
    }
  }
  return {
    name,
    payload: {
      name,
      version: typeof fields.version === "number" ? fields.version : undefined,
      template: typeof fields.template === "string" ? fields.template : "",
      fields: formFields,
      allow_extra_attributes: "deny",
    },
  };
};

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

const defaultChangeQuery = async (
  spaceId: string,
  runId: string,
): Promise<
  Array<{ changeId: string; entryId?: string; revisionId?: string }>
> => {
  const page = await changeApi.query(spaceId, { run_id: runId, limit: 100 });
  const changes: Array<
    { changeId: string; entryId?: string; revisionId?: string }
  > = [];
  for (const row of page.changes) {
    let entryId: string | undefined;
    let revisionId: string | undefined;
    try {
      const inspected = await changeApi.inspect(spaceId, row.change_id, {
        limit: 1,
      });
      entryId = inspected.targets[0]?.entry_id;
      revisionId = inspected.targets[0]?.after_revision_id;
    } catch {
      // Row identity alone still reconciles deliberately-targeted writes.
    }
    changes.push({ changeId: row.change_id, entryId, revisionId });
  }
  return changes;
};

const emptyState = (
  runId: string,
  mode: DialogueMode,
  permit: WorkPermit,
): WorkState => ({
  schemaVersion: 1,
  runId,
  seq: 0,
  status: "running",
  dialogueMode: mode,
  permit,
  stopped: false,
  messages: [],
  seenCallIds: [],
  questionSeen: [],
  confirmed: [],
  skipped: [],
  attemptCount: 0,
  modelRequestCount: 0,
  operationCount: 0,
  writeUnconfirmed: false,
});

const syntheticOutcome = (state: WorkState): WorkOutcome => {
  const common = {
    schemaVersion: 1,
    runId: state.runId,
    confirmed: state.confirmed as ConfirmedChangeRef[],
    pending: state.pendingQuestion
      ? [{
        questionId: state.pendingQuestion.questionId,
        revision: state.pendingQuestion.revision,
        targetId: state.pendingQuestion.targetId,
      }]
      : [],
    skipped: state.skipped,
    sources: [],
  };
  if (state.terminalStatus) {
    return {
      ...common,
      status: state.terminalStatus,
      answerText: state.terminalText,
      unconfirmed: state.terminalStatus === "unconfirmed" && state.pendingWrite
        ? [state.pendingWrite.changeId]
        : [],
    };
  }
  if (state.pendingWrite) {
    return {
      ...common,
      status: "unconfirmed",
      unconfirmed: [state.pendingWrite.changeId],
    };
  }
  if (state.stopped) return { ...common, status: "stopped", unconfirmed: [] };
  if (state.pendingQuestion) {
    return { ...common, status: "waiting", unconfirmed: [] };
  }
  return {
    ...common,
    status: "failed",
    answerText:
      "work is running with no pending effect; it cannot continue from this state",
    unconfirmed: [],
  };
};

const attemptStatusFor = (status: string): WorkAttemptStatus => {
  switch (status) {
    case "committed":
      return "saved";
    case "completed":
      return "confirmed";
    case "rejected":
      return "failed";
    case "unconfirmed":
      return "unconfirmed";
    default:
      return "confirmed";
  }
};

export type { WorkAnswerValue };
