import { describe, expect, it, vi } from "vitest";

// The host's engine/API seams are injected below; stub the transport
// modules so the suite never needs the built WASM artifact.
vi.mock("~/lib/ugoite-client/protocol", () => ({
  invokeWork: vi.fn(async () => {
    throw new Error("invokeWork is injected in host tests");
  }),
  protocolFetch: vi.fn(),
  protocolFetchResponse: vi.fn(),
  lintSql: vi.fn(async () => ({})),
  UgoiteApiError: class UgoiteApiError extends Error {
    kind: string;
    status?: number;
    mutationOutcome: string | null;
    constructor(payload: { message: string; kind?: string; status?: number }) {
      super(payload.message);
      this.kind = payload.kind ?? "test";
      this.status = payload.status;
      this.mutationOutcome = null;
    }
  },
}));

vi.mock("~/lib/ugoite-client", () => ({
  RevisionConflictError: class RevisionConflictError extends Error {},
  entryApi: { create: vi.fn(), get: vi.fn(), update: vi.fn(), query: vi.fn() },
  formApi: { list: vi.fn(), get: vi.fn(), create: vi.fn(), save: vi.fn() },
  sqlApi: { query: vi.fn(), count: vi.fn(), plan: vi.fn() },
  changeApi: { query: vi.fn(), inspect: vi.fn() },
}));
import { MemoryWorkSnapshotStore, WorkHost } from "./host";
import type { PiAiModelHost, WorkModelTurnResult } from "./model-host";
import type {
  QuestionResponse,
  WorkEffect,
  WorkEffectOut,
  WorkEventKind,
  WorkInput,
  WorkOutcome,
  WorkPermit,
  WorkState,
  WorkStepResult,
} from "./types";
import type { Form } from "~/lib/types";

/**
 * A tiny scripted stand-in for the Rust engine: it implements just
 * enough of the step contract (permit dispatch, questions, frozen
 * writes, finishing) for host-loop assertions. The real engine is
 * covered by the Rust/WASM tests; the host must not depend on these
 * details beyond the wire shapes.
 */

type ScriptedTurn = {
  text?: string;
  calls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
};

class ScriptedModelHost {
  turns: ScriptedTurn[] = [];
  requests: Array<{ tools: string[]; messages: unknown[] }> = [];
  handler:
    | ((index: number, tools: string[]) => WorkModelTurnResult)
    | undefined;

  async completeTurn(
    _profile: unknown,
    _settings: unknown,
    context: { messages: unknown[]; tools?: Array<{ name: string }> },
  ): Promise<WorkModelTurnResult> {
    const tools = (context.tools ?? []).map((t) => t.name);
    this.requests.push({ tools, messages: context.messages });
    if (this.handler) return this.handler(this.requests.length - 1, tools);
    const turn = this.turns.shift();
    if (!turn) throw new Error("scripted model ran out of turns");
    return {
      state: "ready",
      text: turn.text ?? "",
      calls: (turn.calls ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        args: c.args,
      })),
    };
  }
}

const NOTE_FORM: Form = {
  name: "Note",
  version: 1,
  template: "",
  fields: { title: { type: "string", required: true } },
  allow_extra_attributes: "deny",
};

const permit = (overrides: Partial<WorkPermit> = {}): WorkPermit => ({
  operations: ["entry.create", "entry.update"],
  forms: ["Note"],
  readOperations: ["form.list", "entry.query", "author_entry"],
  ...overrides,
});

const baseState = (runId: string, mode: string, p: WorkPermit): WorkState => ({
  schemaVersion: 1,
  runId,
  seq: 0,
  status: "running",
  dialogueMode: mode as WorkState["dialogueMode"],
  permit: p,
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

const outcomeOf = (state: WorkState): WorkOutcome => {
  const pending = state.pendingQuestion
    ? [{
      questionId: state.pendingQuestion.questionId,
      revision: state.pendingQuestion.revision,
      targetId: state.pendingQuestion.targetId,
    }]
    : [];
  if (state.terminalStatus) {
    return {
      schemaVersion: 1,
      runId: state.runId,
      status: state.terminalStatus,
      answerText: state.terminalText,
      confirmed: state.confirmed,
      pending,
      skipped: state.skipped,
      unconfirmed: state.terminalStatus === "unconfirmed" && state.pendingWrite
        ? [state.pendingWrite.changeId]
        : [],
      sources: [],
    };
  }
  if (state.pendingWrite) {
    return {
      schemaVersion: 1,
      runId: state.runId,
      status: "unconfirmed",
      confirmed: state.confirmed,
      pending,
      skipped: state.skipped,
      unconfirmed: [state.pendingWrite.changeId],
      sources: [],
    };
  }
  if (state.stopped) {
    return {
      schemaVersion: 1,
      runId: state.runId,
      status: "stopped",
      confirmed: state.confirmed,
      pending,
      skipped: state.skipped,
      unconfirmed: [],
      sources: [],
    };
  }
  if (state.pendingQuestion) {
    return {
      schemaVersion: 1,
      runId: state.runId,
      status: "waiting",
      confirmed: state.confirmed,
      pending,
      skipped: state.skipped,
      unconfirmed: [],
      sources: [],
    };
  }
  return {
    schemaVersion: 1,
    runId: state.runId,
    status: "failed",
    answerText: "no pending effect",
    confirmed: state.confirmed,
    pending: [],
    skipped: state.skipped,
    unconfirmed: [],
    sources: [],
  };
};

const finishEffects = (
  state: WorkState,
  status: WorkOutcome["status"],
  answerText?: string,
): WorkEffectOut[] => {
  state.status = "finished";
  state.terminalStatus = status;
  state.terminalText = answerText;
  return [{ kind: "finish", outcome: outcomeOf(state) }];
};

const callModelEffect = (state: WorkState): WorkEffectOut[] => {
  state.modelRequestCount += 1;
  const requestId = `${state.runId}:model:${state.modelRequestCount}`;
  state.lastRequestId = requestId;
  return [{
    kind: "callModel",
    requestId,
    messages: state.messages,
    tools: [
      ...new Set([
        ...state.permit.operations,
        ...state.permit.readOperations,
        "ask_question",
      ]),
    ],
  }];
};

const convertArgs = (
  args: Record<string, unknown>,
): {
  form?: string;
  target?: string;
  expectedRevision?: number;
  fields: Record<string, unknown>;
} => {
  const form = (args.form_ref ?? args.formRef ?? args.form) as
    | string
    | undefined;
  const target = (args.entry_id ?? args.entryId ?? args.target_id ?? args.id) as
    | string
    | undefined;
  const expectedRevision = args.revision as number | undefined;
  const rawValues = args.values ?? args.fields;
  const fields = rawValues && typeof rawValues === "object" &&
      !Array.isArray(rawValues)
    ? { ...(rawValues as Record<string, unknown>) }
    : Object.fromEntries(
      Object.entries(args).filter(([k]) =>
        ![
          "form",
          "form_ref",
          "formRef",
          "form_id",
          "formId",
          "entry_id",
          "entryId",
          "target_id",
          "targetId",
          "id",
          "revision",
          "expected_revision",
        ].includes(k)
      ),
    );
  return { form, target, expectedRevision, fields };
};

class FakeStepper {
  lastReadResult: unknown;
  clearedRevisionErrors = 0;

  async step(
    value: { state?: WorkState; input?: WorkInput },
  ): Promise<unknown> {
    const state = value.state!;
    const input = value.input!;
    const events: Array<{ seq: number; runId: string; kind: WorkEventKind }> =
      [];
    const push = (kind: WorkEventKind) => {
      state.seq += 1;
      events.push({ seq: state.seq, runId: state.runId, kind });
    };
    const done = (
      effects: WorkEffectOut[],
      error?: string,
    ): WorkStepResult => ({
      state,
      effects,
      events,
      error,
    });

    switch (input.kind) {
      case "start": {
        const fresh = baseState(
          input.data.runId,
          input.data.mode,
          input.data.permit,
        );
        fresh.messages = [
          { role: "system", content: "sys" },
          { role: "user", content: input.data.prompt },
        ];
        push2(fresh, events, {
          kind: "attemptStarted",
          operation: "model",
          correlationId: `${fresh.runId}:model:1`,
        });
        fresh.modelRequestCount = 1;
        fresh.lastRequestId = `${fresh.runId}:model:1`;
        return {
          state: fresh,
          effects: callModelEffectFrom(fresh),
          events,
        } as WorkStepResult;
      }
      case "stopRequested": {
        state.stopped = true;
        if (!state.pendingWrite) {
          return done(finishEffects(state, "stopped"));
        }
        return done([]);
      }
      case "hostFailed": {
        return done(finishEffects(
          state,
          state.pendingWrite ? "unconfirmed" : "failed",
          `${input.data.kind}: ${input.data.message}`,
        ));
      }
      case "questionResponse": {
        const response = input.data;
        const question = state.pendingQuestion;
        if (!question) return done([], "no question is pending");
        if (response.revision !== question.revision) {
          this.clearedRevisionErrors += 1;
          return done([], "question has changed; refresh before answering");
        }
        if (response.action === "later") {
          question.revision += 1;
          state.status = "waitingForQuestion";
          return done(finishEffects(state, "waiting"));
        }
        if (response.action === "skip") {
          state.skipped.push({
            questionId: question.questionId,
            revision: question.revision,
            targetId: question.targetId,
          });
        }
        state.pendingQuestion = null;
        state.status = "running";
        return done(callModelEffect(state));
      }
      case "modelTurn": {
        push({
          kind: "attemptFinished",
          operation: "model",
          correlationId: input.data.requestId,
          status: "completed",
        });
        if (state.stopped) {
          return done(
            finishEffects(state, "stopped", input.data.text || undefined),
          );
        }
        const calls = input.data.calls;
        if (calls.length === 0) {
          const status = state.skipped.length ? "partial" : "succeeded";
          return done(
            finishEffects(state, status, input.data.text || undefined),
          );
        }
        const call = calls[0];
        state.messages.push({
          role: "assistant",
          content: input.data.text,
          toolCallId: call.id,
        });
        if (call.name === "ask_question") {
          const args = call.arguments;
          const existing =
            state.pendingQuestion?.questionId === args.question_id
              ? state.pendingQuestion.revision + 1
              : 1;
          const question = {
            runId: state.runId,
            questionId: String(args.question_id ?? "q1"),
            revision: existing,
            targetId: String(args.target_id ?? ""),
            reason: (args.reason as "intent") ?? "intent",
            kind: (args.kind as "text") ?? "text",
            title: String(args.title ?? "Question?"),
            context: String(args.context ?? ""),
            affected: [],
            options: (args.options as []) ?? [],
            actions: (args.actions as ["answer"]) ?? ["answer"],
          };
          state.pendingQuestion = question;
          state.status = "waitingForQuestion";
          push({ kind: "questionOpened", question });
          return done([{ kind: "askQuestion", question }]);
        }
        const isRead = state.permit.readOperations.includes(call.name);
        const converted = convertArgs(call.arguments);
        const effect: WorkEffect = {
          operation: call.name,
          form: converted.form,
          target: converted.target,
          expectedRevision: converted.expectedRevision,
          fields: converted.fields,
        };
        state.operationCount += 1;
        state.attemptCount += 1;
        const changeId = `${state.runId}-op-${state.operationCount}`;
        push({
          kind: "attemptStarted",
          operation: call.name,
          correlationId: changeId,
        });
        if (isRead) {
          state.lastReadRequestId = changeId;
          state.lastReadCallId = call.id;
        } else {
          state.pendingWrite = { changeId, effect };
        }
        return done([{
          kind: "dispatch",
          changeId,
          effect,
          isRead,
        }]);
      }
      case "readResult": {
        this.lastReadResult = input.data.result;
        state.lastReadRequestId = null;
        state.messages.push({
          role: "tool",
          content: JSON.stringify(input.data.result),
          toolCallId: state.lastReadCallId ?? undefined,
        });
        state.lastReadCallId = null;
        if (state.stopped) return done(finishEffects(state, "stopped"));
        return done(callModelEffect(state));
      }
      case "writeCommitted":
      case "writeReconciled": {
        const pending = state.pendingWrite;
        if (!pending) return done([], "no write is pending");
        state.pendingWrite = null;
        state.writeUnconfirmed = false;
        state.confirmed.push({
          changeId: input.data.changeId,
          resource: input.data.resource,
          id: input.data.targetId,
          revisionId: input.data.revisionId,
          operation: pending.effect.operation,
          actorKind: "",
          actorId: "",
        });
        push({
          kind: "attemptFinished",
          operation: pending.effect.operation,
          correlationId: input.data.changeId,
          status: "committed",
        });
        push({
          kind: "changeConfirmed",
          changeId: input.data.changeId,
          resource: input.data.resource,
          id: input.data.targetId,
        });
        if (state.stopped) return done(finishEffects(state, "stopped"));
        return done(callModelEffect(state));
      }
      case "writeRejected": {
        const pending = state.pendingWrite;
        if (!pending) return done([], "no write is pending");
        state.pendingWrite = null;
        push({
          kind: "attemptFinished",
          operation: pending.effect.operation,
          correlationId: input.data.changeId,
          status: "rejected",
        });
        if (state.stopped) return done(finishEffects(state, "stopped"));
        return done(callModelEffect(state));
      }
      case "writeUnconfirmed": {
        state.writeUnconfirmed = true;
        push({
          kind: "attemptFinished",
          operation: state.pendingWrite?.effect.operation ?? "entry.create",
          correlationId: input.data.changeId,
          status: "unconfirmed",
        });
        if (state.stopped) {
          return done(finishEffects(state, "unconfirmed"));
        }
        return done([]);
      }
    }
  }

  stepper() {
    return async (action: string, value?: unknown) => {
      if (action === "work.new") return undefined;
      if (action === "work.outcome") {
        const state = structuredClone(
          (value as { state: WorkState }).state,
        );
        return structuredClone(outcomeOf(state));
      }
      if (action === "work.step") {
        // Fresh objects at the boundary, like the real WASM protocol:
        // neither side aliases the other's state, so a host that fails
        // to sync from the returned state cannot hide behind shared
        // mutation (the old fake mutated the question object in place
        // and masked the later→paused sync bug).
        const cloned = structuredClone(value) as {
          state: WorkState;
          input: WorkInput;
        };
        return structuredClone(await this.step(cloned));
      }
      throw new Error(`unknown action ${action}`);
    };
  }
}

// The fake `start` path builds a fresh state; helpers shared there.
const push2 = (
  state: WorkState,
  events: Array<{ seq: number; runId: string; kind: WorkEventKind }>,
  kind: WorkEventKind,
) => {
  state.seq += 1;
  events.push({ seq: state.seq, runId: state.runId, kind });
};

const callModelEffectFrom = (state: WorkState): WorkEffectOut[] => {
  const requestId = state.lastRequestId!;
  return [{
    kind: "callModel",
    requestId,
    messages: state.messages,
    tools: [
      ...new Set([
        ...state.permit.operations,
        ...state.permit.readOperations,
        "ask_question",
      ]),
    ],
  }];
};

const makeHost = (overrides: {
  model: ScriptedModelHost;
  stepper: FakeStepper;
  store?: MemoryWorkSnapshotStore;
  entryCreate?: () => Promise<{ id: string; revision_id: string }>;
  onEntryCreate?: () => void;
  changeQuery?: WorkHost["resume"] extends never ? never
    : (
      spaceId: string,
      runId: string,
    ) => Promise<
      Array<{ changeId: string; entryId?: string; revisionId?: string }>
    >;
  toolRunner?: ConstructorParameters<typeof WorkHost>[0]["toolRunner"];
}) => {
  const entryApi = {
    create: vi.fn(async (_spaceId: string, _payload: unknown) => {
      overrides.onEntryCreate?.();
      if (overrides.entryCreate) return await overrides.entryCreate();
      return { id: "entry-1", revision_id: "rev-1" };
    }),
    get: vi.fn(async () => ({
      id: "entry-1",
      form: "Note",
      fields: { title: "old" },
      revision_id: "rev-0",
      entry_version: 3,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    })),
    update: vi.fn(async () => ({ id: "entry-1", revision_id: "rev-2" })),
    query: vi.fn(async () => ({ rows: [], has_more: false })),
  };
  const formApi = {
    list: vi.fn(async () => [NOTE_FORM]),
    get: vi.fn(async () => NOTE_FORM),
    create: vi.fn(async (payload: { name: string }) => ({
      name: payload.name,
      version: 1,
    })),
    save: vi.fn(async (payload: { name: string }) => ({
      name: payload.name,
      version: 2,
    })),
    saveWithReceipt: vi.fn(async (payload: { name: string }) => ({
      form: { name: payload.name, version: 2 },
      receipt: {
        formId: "form-1",
        formVersion: 2,
        applied: true,
        changeId: "change-form-1",
      },
    })),
    createWithReceipt: vi.fn(async (payload: { name: string }) => ({
      form: { name: payload.name, version: 1 },
      receipt: {
        formId: "form-1",
        formVersion: 1,
        applied: true,
        changeId: "change-form-1",
      },
    })),
    listTypes: vi.fn(async () => []),
  };
  const sqlApi = {
    query: vi.fn(async () => ({ columns: [], rows: [], has_more: false })),
    count: vi.fn(async () => 0),
    plan: vi.fn(async () => ({ result_schema: [] })),
  };
  const host = new WorkHost({
    spaceId: "space-1",
    modelHost: overrides.model as unknown as PiAiModelHost,
    profile: { modelId: "gpt-5.4-mini", supportsVerbosity: true },
    settings: {},
    apiKey: "sk-test",
    store: overrides.store ?? new MemoryWorkSnapshotStore(),
    stepper: overrides.stepper.stepper() as never,
    entryApi: entryApi as never,
    formApi: formApi as never,
    sqlApi: sqlApi as never,
    changeQuery: overrides.changeQuery,
    toolRunner: overrides.toolRunner,
  });
  return { host, entryApi, formApi, sqlApi };
};

const scriptedWrites = (model: ScriptedModelHost, total: number) => {
  model.handler = (index) => {
    if (index < total) {
      const n = index;
      return {
        state: "ready",
        text: "",
        calls: [{
          id: `call-write-${n}`,
          name: "entry.create",
          args: { form_ref: "Note", values: { title: `t${n}` } },
        }],
      };
    }
    return { state: "ready", text: "all done", calls: [] };
  };
};

describe("WorkHost loop", () => {
  it("completes 24 sequential writes without a cap", async () => {
    const model = new ScriptedModelHost();
    scriptedWrites(model, 24);
    const stepper = new FakeStepper();
    const { host, entryApi } = makeHost({ model, stepper });

    const outcome = await host.start({
      prompt: "make 24 notes",
      mode: "off",
      permit: permit(),
    });

    expect(outcome.status).toBe("succeeded");
    expect(outcome.confirmed).toHaveLength(24);
    expect(entryApi.create).toHaveBeenCalledTimes(24);
    const createdTitles = entryApi.create.mock.calls.map(
      (c) => (c[1] as { fields: { title: string } }).fields.title,
    );
    expect(createdTitles[0]).toBe("t0");
    expect(createdTitles[23]).toBe("t23");
    const firstPayload = entryApi.create.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(firstPayload.run_id).toBe(outcome.runId);
    expect(typeof firstPayload.change_id).toBe("string");
  });

  const formUpsertTurns = (model: ScriptedModelHost) => {
    model.turns = [
      {
        calls: [{
          id: "c1",
          name: "form.upsert",
          args: {
            name: "Note",
            description: "notes",
            columns: [{ name: "title", type: "string", required: true }],
          },
        }],
      },
      { text: "done" },
    ];
  };

  it("confirms a Form write only from an applied receipt and sends run_id", async () => {
    const model = new ScriptedModelHost();
    formUpsertTurns(model);
    const stepper = new FakeStepper();
    const { host, formApi } = makeHost({ model, stepper });

    const outcome = await host.start({
      prompt: "upsert the form",
      mode: "off",
      permit: permit({ operations: ["form.upsert"] }),
    });

    expect(outcome.status).toBe("succeeded");
    expect(outcome.confirmed).toHaveLength(1);
    expect(outcome.confirmed[0].resource).toBe("form");
    expect(outcome.confirmed[0].revisionId).toBe("change-form-1");
    const payload = formApi.saveWithReceipt.mock.calls[0][1] as Record<
      string,
      unknown
    >;
    expect(payload.run_id).toBe(outcome.runId);
  });

  it("does not confirm a no-op Form save", async () => {
    const model = new ScriptedModelHost();
    formUpsertTurns(model);
    const stepper = new FakeStepper();
    const { host, formApi } = makeHost({ model, stepper });
    formApi.saveWithReceipt.mockImplementation(async (
      payload: { name: string },
    ) => ({
      form: { name: payload.name, version: 2 },
      receipt: { formId: "form-1", formVersion: 2, applied: false },
    }));

    const outcome = await host.start({
      prompt: "upsert the form",
      mode: "off",
      permit: permit({ operations: ["form.upsert"] }),
    });

    expect(outcome.confirmed).toHaveLength(0);
  });

  it("leaves a Form save without receipt headers unconfirmed", async () => {
    const model = new ScriptedModelHost();
    formUpsertTurns(model);
    const stepper = new FakeStepper();
    const { host, formApi } = makeHost({ model, stepper });
    formApi.saveWithReceipt.mockImplementation(async (
      payload: { name: string },
    ) => ({
      form: { name: payload.name, version: 2 },
      receipt: undefined,
    }));

    const outcome = await host.start({
      prompt: "upsert the form",
      mode: "off",
      permit: permit({ operations: ["form.upsert"] }),
    });

    expect(outcome.status).toBe("unconfirmed");
    expect(outcome.confirmed).toHaveLength(0);
  });

  it("rejects an update to a different entry than the permit bound", async () => {
    const model = new ScriptedModelHost();
    model.turns = [
      {
        calls: [{
          id: "c1",
          name: "entry.update",
          args: {
            entry_id: "entry-2",
            revision: 3,
            values: { title: "x" },
          },
        }],
      },
      { text: "done" },
    ];
    const stepper = new FakeStepper();
    const { host, entryApi } = makeHost({ model, stepper });

    const outcome = await host.start({
      prompt: "update entry-1",
      mode: "off",
      permit: permit({
        operations: ["entry.update"],
        targetEntryId: "entry-1",
        targetEntryVersion: 3,
      }),
    });

    expect(outcome.confirmed).toHaveLength(0);
    expect(entryApi.update).not.toHaveBeenCalled();
  });

  it("stops cleanly when stopped while a write is pending", async () => {
    const model = new ScriptedModelHost();
    model.turns = [
      {
        calls: [{
          id: "c1",
          name: "entry.create",
          args: { form_ref: "Note", values: { title: "x" } },
        }],
      },
      { text: "should not happen" },
    ];
    const stepper = new FakeStepper();
    const hostRef: { host?: WorkHost } = {};
    const { host } = makeHost({
      model,
      stepper,
      onEntryCreate: () => {
        void hostRef.host?.stop();
      },
    });
    hostRef.host = host;

    const outcome = await host.start({
      prompt: "make a note then stop",
      mode: "off",
      permit: permit(),
    });

    expect(outcome.status).toBe("stopped");
    expect(outcome.confirmed).toHaveLength(1);
  });

  it("leaves a transport-lost write unconfirmed and reconciles the same change id on resume", async () => {
    const model = new ScriptedModelHost();
    model.turns = [{
      calls: [{
        id: "c1",
        name: "entry.create",
        args: { form_ref: "Note", values: { title: "x" } },
      }],
    }];
    const stepper = new FakeStepper();
    const store = new MemoryWorkSnapshotStore();
    const { host, entryApi } = makeHost({
      model,
      stepper,
      store,
      entryCreate: async () => {
        throw new Error("network lost");
      },
    });

    const first = await host.start({
      prompt: "make a note",
      mode: "off",
      permit: permit(),
    });
    expect(first.status).toBe("unconfirmed");
    expect(first.unconfirmed).toHaveLength(1);
    const changeId = first.unconfirmed[0];

    const resumeModel = new ScriptedModelHost();
    resumeModel.turns = [{ text: "reconciled" }];
    const { host: resumed } = makeHost({
      model: resumeModel,
      stepper,
      store,
      changeQuery: async (_spaceId, runId) => {
        expect(runId).toBe(first.runId);
        return [{ changeId, entryId: "entry-9", revisionId: "rev-9" }];
      },
    });
    const second = await resumed.resume(first.runId);
    expect(second.status).toBe("succeeded");
    expect(second.confirmed).toHaveLength(1);
    expect(second.confirmed[0].changeId).toBe(changeId);
    expect(second.confirmed[0].id).toBe("entry-9");
    // The write was not dispatched a second time.
    expect(entryApi.create).toHaveBeenCalledTimes(1);
  });

  it("defers on later, then resumes the same question at the next revision", async () => {
    const model = new ScriptedModelHost();
    model.turns = [
      {
        calls: [{
          id: "qc1",
          name: "ask_question",
          args: {
            question_id: "q1",
            target_id: "entry-1",
            reason: "intent",
            kind: "text",
            title: "Which title?",
            context: "ctx",
            actions: ["answer", "later", "skip"],
          },
        }],
      },
      { text: "finished" },
    ];
    const stepper = new FakeStepper();
    const { host } = makeHost({ model, stepper });

    const waiting = await host.start({
      prompt: "make a note",
      mode: "collaborate",
      permit: permit(),
    });
    expect(waiting.status).toBe("waiting");
    const question = host.getSnapshot().question;
    expect(question?.revision).toBe(1);

    const base: Omit<QuestionResponse, "responseId" | "revision"> = {
      runId: waiting.runId,
      questionId: "q1",
      action: "later",
    };
    const questionBeforeLater = host.getSnapshot().question;
    const laterOutcome = await host.answer({
      ...base,
      revision: 1,
      responseId: "r-later",
    });
    expect(laterOutcome?.status).toBe("waiting");
    // The host must sync the bumped revision from the returned engine
    // state (fresh object, never the aliased pre-later question).
    expect(host.getSnapshot().question?.revision).toBe(2);
    expect(host.getSnapshot().question).not.toBe(questionBeforeLater);

    // Stale revision is rejected and flagged for the panel refresh.
    const stale = await host.answer({
      runId: waiting.runId,
      questionId: "q1",
      revision: 1,
      responseId: "r-stale",
      action: "answer",
      value: "Old",
    });
    expect(stale).toBeUndefined();
    expect(host.getSnapshot().questionChanged).toBe(true);

    const done = await host.answer({
      runId: waiting.runId,
      questionId: "q1",
      revision: 2,
      responseId: "r-answer",
      action: "answer",
      value: "Chosen",
    });
    expect(done?.status).toBe("succeeded");
    expect(done?.answerText).toBe("finished");
    // Answered questions leave the host snapshot immediately.
    expect(host.getSnapshot().question).toBeNull();
  });

  it("runs an author_entry child draft and publishes exactly once from the parent", async () => {
    const model = new ScriptedModelHost();
    model.handler = (_index, tools) => {
      if (!tools.includes("entry.create")) {
        // Child turn: read-only tools, must return a JSON draft.
        return {
          state: "ready",
          text: JSON.stringify({ form: "Note", fields: { title: "Drafted" } }),
          calls: [],
        };
      }
      const parentTurns =
        model.requests.filter((r) => r.tools.includes("entry.create")).length;
      if (parentTurns === 1) {
        return {
          state: "ready",
          text: "",
          calls: [{
            id: "author-1",
            name: "author_entry",
            args: { form_ref: "Note", values: { title: "Drafted" } },
          }],
        };
      }
      if (parentTurns === 2) {
        return {
          state: "ready",
          text: "",
          calls: [{
            id: "pub-1",
            name: "entry.create",
            args: { form_ref: "Note", values: { title: "Drafted" } },
          }],
        };
      }
      return { state: "ready", text: "published", calls: [] };
    };
    const stepper = new FakeStepper();
    const { host, entryApi } = makeHost({ model, stepper });

    const outcome = await host.start({
      prompt: "draft then publish a note",
      mode: "off",
      permit: permit(),
    });

    expect(outcome.status).toBe("succeeded");
    expect(entryApi.create).toHaveBeenCalledTimes(1);
    const payload = entryApi.create.mock.calls[0][1] as {
      fields: { title: string };
    };
    expect(payload.fields.title).toBe("Drafted");
    // The child only saw read tools.
    const childRequest = model.requests.find((r) =>
      !r.tools.includes("entry.create")
    );
    expect(childRequest).toBeDefined();
    expect(childRequest!.tools).toContain("form.list");
    expect(stepper.lastReadResult).toMatchObject({
      status: "draft",
      kind: "entry",
    });
  });

  it("does not publish a tool whose report fails package binding", async () => {
    const model = new ScriptedModelHost();
    model.handler = (_index, tools) => {
      if (!tools.includes("entry.create")) {
        return {
          state: "ready",
          text: JSON.stringify({
            package_id: "pkg-expected",
            files: { "index.html": "<p>hi</p>" },
          }),
          calls: [],
        };
      }
      const parentTurns =
        model.requests.filter((r) => r.tools.includes("entry.create")).length;
      if (parentTurns === 1) {
        return {
          state: "ready",
          text: "",
          calls: [{
            id: "author-tool-1",
            name: "author_tool",
            args: { files: { "index.html": "<p>hi</p>" } },
          }],
        };
      }
      const readResult = stepper.lastReadResult as
        | { publishable?: boolean }
        | undefined;
      if (readResult && readResult.publishable === false) {
        return { state: "ready", text: "not publishing", calls: [] };
      }
      return {
        state: "ready",
        text: "",
        calls: [{
          id: "pub-tool",
          name: "tool.packages.publish.prepare",
          args: { files: {} },
        }],
      };
    };
    const stepper = new FakeStepper();
    const { host, entryApi } = makeHost({
      model,
      stepper,
      toolRunner: {
        run: async (_draft, packageId) => ({
          // Deliberately mismatched package id.
          packageId: "pkg-other",
          checks: [
            { check: "package", passed: true, detail: "ok" },
            { check: "render", passed: true, detail: "ok" },
            { check: "interaction", passed: true, detail: "ok" },
          ],
        }),
      },
    });

    const outcome = await host.start({
      prompt: "build a tool",
      mode: "off",
      permit: permit({
        operations: ["entry.create", "tool.packages.publish.prepare"],
        readOperations: ["form.list", "author_tool"],
      }),
    });

    expect(outcome.status).toBe("succeeded");
    expect(outcome.confirmed).toHaveLength(0);
    expect(entryApi.create).not.toHaveBeenCalled();
    expect(stepper.lastReadResult).toMatchObject({
      status: "draft",
      kind: "tool",
      publishable: false,
    });
  });
});
