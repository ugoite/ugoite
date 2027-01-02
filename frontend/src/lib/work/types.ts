/**
 * TypeScript mirrors of the Rust Work wire types (camelCase JSON).
 *
 * Domain types mirror `crates/ugoite-domain/src/work.rs`; engine types
 * mirror `crates/ugoite-konase/src/work_engine.rs`. Keep field names in
 * sync with the serde output — these shapes cross the WASM boundary.
 */

export type DialogueMode = "off" | "clarify" | "collaborate";

export type QuestionReason = "intent" | "required" | "design";

export type QuestionKind = "text" | "one" | "many";

export type QuestionAction = "answer" | "later" | "skip";

export type QuestionOption = {
  id: string;
  label: string;
  detail?: string;
};

export type WorkQuestion = {
  runId: string;
  questionId: string;
  revision: number;
  targetId: string;
  reason: QuestionReason;
  kind: QuestionKind;
  title: string;
  context: string;
  affected: string[];
  label?: string;
  placeholder?: string;
  maxLength?: number;
  options: QuestionOption[];
  actions: QuestionAction[];
};

/** Untagged domain value: text/one answers are strings, many is a list. */
export type WorkAnswerValue = string | string[];

export type QuestionResponse = {
  runId: string;
  questionId: string;
  revision: number;
  responseId: string;
  action: QuestionAction;
  value?: WorkAnswerValue;
};

export type QuestionStateName = "answered" | "awaiting" | "skipped";

export type QuestionDecision = {
  state: QuestionStateName;
  revision: number;
  value?: WorkAnswerValue;
};

export type WorkOutcomeStatus =
  | "succeeded"
  | "partial"
  | "waiting"
  | "stopped"
  | "unconfirmed"
  | "failed";

export type ConfirmedChangeRef = {
  changeId: string;
  resource: string;
  id: string;
  revisionId?: string;
  operation: string;
  actorKind: string;
  actorId: string;
  requestedBy?: string;
};

export type PendingQuestionRef = {
  questionId: string;
  revision: number;
  targetId: string;
};

export type WorkSourceRef = {
  entryId: string;
  revisionId?: string;
  label?: string;
};

/**
 * Outcome as produced by the engine. `sources` is always empty from the
 * engine; the browser host enriches its UI copy with source references it
 * observed in read results (see host.ts). Summary text there is host-local.
 */
export type WorkOutcome = {
  schemaVersion: number;
  runId: string;
  status: WorkOutcomeStatus;
  answerText?: string;
  confirmed: ConfirmedChangeRef[];
  pending: PendingQuestionRef[];
  skipped: PendingQuestionRef[];
  unconfirmed: string[];
  sources: WorkSourceRef[];
};

/** Host-enriched source shown by the panel (summary observed during reads). */
export type WorkOutcomeSource = WorkSourceRef & { summary?: string };

export type WorkEffect = {
  operation: string;
  form?: string;
  target?: string;
  expectedRevision?: number;
  fields: Record<string, unknown>;
};

/** Domain ModelSettings (endpoint/model/effort/token bounds). */
export type ModelSettings = {
  endpointId: string;
  modelId: string;
  effort?: string;
  maxOutputTokens?: number;
};

/**
 * Browser-side per-turn settings validated by `validateModelSettings`.
 * `effort` unset (or "default") means the provider default and must not
 * be sent. `providerOptions` carries typed provider extras (allow-listed).
 */
export type ModelSettingsInput = {
  effort?: string;
  maxOutputTokens?: number;
  providerOptions?: Record<string, unknown>;
};

/** Capability descriptor for one provider model. Never invented locally. */
export type ModelDescriptor = {
  id: string;
  label: string;
  api: string;
  efforts: string[];
  maxOutputTokens: number;
  contextWindow: number;
};

export type WorkPermit = {
  operations: string[];
  forms: string[];
  readOperations: string[];
  /** Entry verified against canonical state that this run is scoped to. */
  targetEntryId?: string;
  /** Expected entry version for the scoped update. */
  targetEntryVersion?: number;
};

export type WorkMessage = {
  role: string;
  content: string;
  toolCallId?: string;
  /**
   * Host-local annotation (never serialized to the engine): the tool name
   * for a tool-result message, recovered from the call the host fed in.
   */
  toolName?: string;
};

export type FrozenWrite = {
  changeId: string;
  effect: WorkEffect;
};

export type WorkStateStatus = "running" | "waitingForQuestion" | "finished";

export type WorkState = {
  schemaVersion: number;
  runId: string;
  seq: number;
  status: WorkStateStatus;
  dialogueMode: DialogueMode;
  permit: WorkPermit;
  stopped: boolean;
  messages: WorkMessage[];
  lastRequestId?: string | null;
  seenCallIds: string[];
  pendingWrite?: FrozenWrite | null;
  pendingQuestion?: WorkQuestion | null;
  questionSeen: Array<[QuestionResponse, QuestionDecision]>;
  questionCurrent?: QuestionDecision | null;
  confirmed: ConfirmedChangeRef[];
  skipped: PendingQuestionRef[];
  attemptCount: number;
  modelRequestCount: number;
  operationCount: number;
  lastReadRequestId?: string | null;
  lastReadCallId?: string | null;
  writeUnconfirmed: boolean;
  pendingQuestionCallId?: string | null;
  terminalStatus?: WorkOutcomeStatus;
  terminalText?: string;
};

export type WorkModelCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

/** Adjacently tagged (`kind` + `data`) engine input. */
export type WorkInput =
  | {
    kind: "start";
    data: {
      runId: string;
      prompt: string;
      mode: DialogueMode;
      permit: WorkPermit;
    };
  }
  | {
    kind: "modelTurn";
    data: { requestId: string; text: string; calls: WorkModelCall[] };
  }
  | { kind: "readResult"; data: { requestId: string; result: unknown } }
  | {
    kind: "writeCommitted";
    data: {
      changeId: string;
      targetId: string;
      revisionId?: string;
      resource: string;
    };
  }
  | { kind: "writeRejected"; data: { changeId: string; reason: string } }
  | { kind: "writeUnconfirmed"; data: { changeId: string } }
  | {
    kind: "writeReconciled";
    data: {
      changeId: string;
      targetId: string;
      revisionId?: string;
      resource: string;
    };
  }
  | { kind: "questionResponse"; data: QuestionResponse }
  | { kind: "stopRequested" }
  | { kind: "hostFailed"; data: { kind: string; message: string } };

/** Internally tagged (`kind`) engine effect output. */
export type WorkEffectOut =
  | {
    kind: "callModel";
    requestId: string;
    messages: WorkMessage[];
    tools: string[];
  }
  | { kind: "dispatch"; changeId: string; effect: WorkEffect; isRead: boolean }
  | { kind: "askQuestion"; question: WorkQuestion }
  | { kind: "finish"; outcome: WorkOutcome };

export type WorkEventKind =
  | { kind: "attemptStarted"; operation: string; correlationId: string }
  | {
    kind: "attemptFinished";
    operation: string;
    correlationId: string;
    status: string;
  }
  | { kind: "questionOpened"; question: WorkQuestion }
  | {
    kind: "questionRecorded";
    response: QuestionResponse;
    decision: QuestionDecision;
  }
  | { kind: "changeConfirmed"; changeId: string; resource: string; id: string }
  | { kind: "workFinished"; outcome: WorkOutcome };

export type WorkEvent = {
  seq: number;
  runId: string;
  kind: WorkEventKind;
};

export type WorkStepResult = {
  state: WorkState;
  effects: WorkEffectOut[];
  events: WorkEvent[];
  error?: string;
};

/** Persisted host snapshot wrapper (contains no credentials or keys). */
export type WorkSnapshot = {
  schemaVersion: 1;
  runId: string;
  spaceId: string;
  engineState: WorkState;
  pendingEffects: WorkEffectOut[];
  settings: ModelSettings & { providerOptions?: Record<string, unknown> };
  lastOutcome?: WorkOutcome;
  savedAt: number;
};
