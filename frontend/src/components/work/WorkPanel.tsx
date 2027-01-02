import { A } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { UiIcon } from "~/components/UiIcon";
import { t, type TranslationKey } from "~/lib/i18n";
import { spaceEntryPath, spaceHistoryPath } from "~/lib/space-path";
import {
  type ModelCatalogLoader,
  OPENAI_PROVIDER_ID,
  OPENAI_RESPONSES_MIN_OUTPUT_TOKENS,
} from "~/lib/work/model-catalog";
import type { ModelDescriptor } from "~/lib/work/types";
import type {
  WorkAttemptStatus,
  WorkHostLike,
  WorkHostSnapshot,
} from "~/lib/work/host";
import type {
  DialogueMode,
  QuestionResponse,
  WorkOutcomeSource,
} from "~/lib/work/types";

/**
 * Browser Work surface: composer with execution options, one-screen
 * scope confirmation, running board with an actionable question card,
 * and read-only/write results linking into Space history. The panel
 * talks to the engine only through an injected host; the production
 * host module is imported lazily on first run so the dashboard stays
 * light until work is actually requested.
 */

export type WorkInitialTarget = {
  kind: "entry" | "form" | "tool";
  formName?: string;
  entryId?: string;
};

export type WorkHostFactoryContext = {
  spaceId: string;
  apiKey: string;
  descriptor?: ModelDescriptor;
  effort?: string;
  maxOutputTokens?: number;
};

export type WorkPanelProps = {
  spaceId: string;
  initialPrompt?: string;
  initialTarget?: WorkInitialTarget;
  catalogLoader?: ModelCatalogLoader;
  hostFactory?: (context: WorkHostFactoryContext) => WorkHostLike;
};

type Phase = "compose" | "scope" | "running" | "finished";

const EFFORT_KEYS: Record<string, TranslationKey> = {
  off: "work.effort.off",
  minimal: "work.effort.minimal",
  low: "work.effort.low",
  medium: "work.effort.medium",
  high: "work.effort.high",
  xhigh: "work.effort.xhigh",
  max: "work.effort.max",
};

const effortLabel = (name: string): string => {
  const key = EFFORT_KEYS[name];
  return key ? t(key) : name;
};

const OPERATION_KEYS: Record<string, TranslationKey> = {
  "entry.create": "work.operation.entry.create",
  "entry.update": "work.operation.entry.update",
  "form.upsert": "work.operation.form.upsert",
  "form.list": "work.operation.form.list",
  "entry.query": "work.operation.entry.query",
  "sql.query": "work.operation.sql.query",
  "sql.query.count": "work.operation.sql.query.count",
  "sql.query.plan": "work.operation.sql.query.plan",
  "sql.lint": "work.operation.sql.lint",
  "tool.packages.revision.manifest":
    "work.operation.tool.packages.revision.manifest",
  "tool.packages.publish.prepare":
    "work.operation.tool.packages.publish.prepare",
  "tool.packages.publish.finalize":
    "work.operation.tool.packages.publish.finalize",
  ask_question: "work.operation.ask_question",
  model: "work.operation.model",
  author_entry: "work.operation.author_entry",
  author_form: "work.operation.author_form",
  author_tool: "work.operation.author_tool",
};

const operationLabel = (operation: string): string => {
  const key = OPERATION_KEYS[operation];
  return key ? t(key) : operation;
};

const STATUS_KEYS: Record<WorkAttemptStatus, TranslationKey> = {
  running: "work.status.running",
  verifying: "work.status.verifying",
  confirmed: "work.status.confirmed",
  saved: "work.status.saved",
  failed: "work.status.failed",
  unconfirmed: "work.status.unconfirmed",
};

const MODE_KEYS: Record<DialogueMode, TranslationKey> = {
  off: "work.mode.off",
  clarify: "work.mode.clarify",
  collaborate: "work.mode.collaborate",
};

const scopeOperationsFor = (
  target: WorkInitialTarget | undefined,
): string[] =>
  target?.kind === "form"
    ? ["form.upsert"]
    : target?.kind === "tool"
    ? ["tool.packages.publish.prepare", "tool.packages.publish.finalize"]
    : target?.entryId
    ? ["entry.update"]
    : target?.kind === "entry"
    ? ["entry.create"]
    : ["entry.create", "entry.update"];

const idleSnapshot = (): WorkHostSnapshot => ({
  phase: "idle",
  question: null,
  attempts: [],
});

export function WorkPanel(props: WorkPanelProps) {
  const uid = createUniqueId();
  const id = (name: string) => `work-${name}-${uid}`;

  const [phase, setPhase] = createSignal<Phase>("compose");
  const [prompt, setPrompt] = createSignal(props.initialPrompt ?? "");
  const [snapshot, setSnapshot] = createSignal<WorkHostSnapshot>(
    idleSnapshot(),
  );
  const [optionsOpen, setOptionsOpen] = createSignal(false);
  const [models, setModels] = createSignal<ModelDescriptor[]>();
  const [modelsError, setModelsError] = createSignal<string>();
  const [modelsLoading, setModelsLoading] = createSignal(false);
  const [selectedModelId, setSelectedModelId] = createSignal<string>();
  const [modelQuery, setModelQuery] = createSignal("");
  const [sliderIndex, setSliderIndex] = createSignal(0);
  const [explicitEffort, setExplicitEffort] = createSignal(false);
  const [maxTokensText, setMaxTokensText] = createSignal("");
  const [mode, setMode] = createSignal<DialogueMode>("clarify");
  const [apiKey, setApiKey] = createSignal("");
  const [apiKeyError, setApiKeyError] = createSignal(false);
  const [spaceName, setSpaceName] = createSignal<string>();
  const [runPrompt, setRunPrompt] = createSignal("");

  const [textValue, setTextValue] = createSignal("");
  const [selectedOne, setSelectedOne] = createSignal("");
  const [selectedMany, setSelectedMany] = createSignal<string[]>([]);
  const [pausedKey, setPausedKey] = createSignal<string | null>(null);
  const [openSources, setOpenSources] = createSignal<string[]>([]);
  const [liveText, setLiveText] = createSignal("");

  let host: WorkHostLike | undefined;
  let hostKey: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let modelsLoaded = false;
  let optionsTrigger: HTMLButtonElement | undefined;
  let popoverEl: HTMLElement | undefined;
  let searchInput: HTMLInputElement | undefined;
  let questionTitleEl: HTMLHeadingElement | undefined;
  let scopeTitleEl: HTMLHeadingElement | undefined;
  let prevConfirmedCount = 0;
  let prevQuestionKey: string | undefined;

  // -- model catalog ---------------------------------------------------------

  const selectedModel = createMemo(() =>
    (models() ?? []).find((model) => model.id === selectedModelId())
  );

  const loadModels = async () => {
    if (modelsLoaded || modelsLoading()) return;
    setModelsLoading(true);
    try {
      const loader = props.catalogLoader ?? defaultCatalogLoader;
      const descriptors = await loader(OPENAI_PROVIDER_ID);
      modelsLoaded = true;
      setModels(descriptors);
      setModelsError(undefined);
      const first = descriptors[0];
      if (first && !selectedModelId()) {
        selectModel(first);
      }
    } catch (error) {
      setModelsError(
        error instanceof Error ? error.message : t("work.modelsLoadFailed"),
      );
    } finally {
      setModelsLoading(false);
    }
  };

  const middleEffortIndex = (levels: readonly string[]): number =>
    levels.length <= 1 ? 0 : Math.floor((levels.length - 1) / 2);

  // Any model change (explicit pick or catalog auto-select) positions
  // the slider at the middle step while the effort stays the provider
  // default until the user interacts. Re-selecting the same model
  // leaves the shown step untouched.
  const selectModel = (descriptor: ModelDescriptor) => {
    if (selectedModelId() === descriptor.id) return;
    setSelectedModelId(descriptor.id);
    setExplicitEffort(false);
    setSliderIndex(middleEffortIndex(descriptor.efforts));
  };

  const filteredModels = createMemo(() => {
    const all = models() ?? [];
    const query = modelQuery().trim().toLowerCase();
    return query
      ? all.filter((model) =>
        model.label.toLowerCase().includes(query) ||
        model.id.toLowerCase().includes(query)
      )
      : all;
  });

  const efforts = createMemo(() => selectedModel()?.efforts ?? []);

  const minTokens = createMemo(() =>
    selectedModel()?.api === "openai-responses"
      ? OPENAI_RESPONSES_MIN_OUTPUT_TOKENS
      : 1
  );

  const parsedMaxTokens = createMemo<number | undefined>(() => {
    const text = maxTokensText().trim();
    if (!text) return undefined;
    const value = Number(text);
    return Number.isInteger(value) ? value : undefined;
  });

  const maxTokensInvalid = createMemo(() => {
    const text = maxTokensText().trim();
    if (!text) return false;
    const descriptor = selectedModel();
    const value = Number(text);
    if (!Number.isInteger(value)) return true;
    if (value < minTokens()) return true;
    return descriptor !== undefined && value > descriptor.maxOutputTokens;
  });

  const effortName = createMemo(() => {
    const list = efforts();
    return list[sliderIndex()] ?? list[middleEffortIndex(list)];
  });

  const sliderValueText = createMemo(() =>
    explicitEffort() && effortName()
      ? effortLabel(effortName()!)
      : t("work.effortValueDefault")
  );

  const selectionSummary = createMemo(() => {
    const descriptor = selectedModel();
    if (!descriptor) return "";
    return t("work.selectionSummary", {
      model: descriptor.label,
      effort: explicitEffort() && effortName()
        ? effortLabel(effortName()!)
        : t("work.effortDefault"),
      mode: t(MODE_KEYS[mode()]),
    });
  });

  // -- popover ---------------------------------------------------------------

  const openOptions = () => {
    setOptionsOpen(true);
    void loadModels();
    queueMicrotask(() => searchInput?.focus());
  };

  const closeOptions = (returnFocus = true) => {
    setOptionsOpen(false);
    if (returnFocus) {
      queueMicrotask(() => optionsTrigger?.focus());
    }
  };

  createEffect(on(optionsOpen, (open) => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverEl?.contains(target) || optionsTrigger?.contains(target)) {
        return;
      }
      closeOptions(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    onCleanup(() => document.removeEventListener("pointerdown", onPointerDown));
  }));

  // -- space name (scope screen only) -----------------------------------------

  createEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const mod = await import("~/lib/ugoite-client");
        const spaceApi = (mod as {
          spaceApi?: { get?: (id: string) => Promise<{ name?: string }> };
        }).spaceApi;
        const space = await spaceApi?.get?.(props.spaceId);
        if (!cancelled && space?.name?.trim()) setSpaceName(space.name.trim());
      } catch {
        // Scope falls back to the localized Space label.
      }
    })();
    onCleanup(() => {
      cancelled = true;
    });
  });

  // -- host lifecycle ----------------------------------------------------------

  // The cached host is keyed by the full factory context: a follow-up
  // run after changing model/effort/tokens/key must not silently reuse
  // the first run's profile. Settings only change in compose (options
  // live there); mid-run there is nothing to recreate.
  const hostSettingsKey = (descriptor: ModelDescriptor | undefined) =>
    JSON.stringify({
      spaceId: props.spaceId,
      apiKey: apiKey(),
      modelId: descriptor?.id,
      api: descriptor?.api,
      effort: explicitEffort() ? effortName() : undefined,
      maxOutputTokens: parsedMaxTokens(),
    });

  const dropCachedHost = (): void => {
    unsubscribe?.();
    unsubscribe = undefined;
    host?.dispose();
    host = undefined;
    hostKey = undefined;
    setSnapshot(idleSnapshot());
  };

  const ensureHost = async (): Promise<WorkHostLike | undefined> => {
    if (props.hostFactory) {
      const key = hostSettingsKey(selectedModel());
      if (host && hostKey === key) return host;
      if (host && phase() !== "compose" && phase() !== "scope") return host;
      if (host) dropCachedHost();
      host = props.hostFactory({
        spaceId: props.spaceId,
        apiKey: apiKey(),
        descriptor: selectedModel(),
        effort: explicitEffort() ? effortName() : undefined,
        maxOutputTokens: parsedMaxTokens(),
      });
      hostKey = key;
      return host;
    }
    if (!apiKey().trim()) {
      setApiKeyError(true);
      return undefined;
    }
    setApiKeyError(false);
    await loadModels();
    const descriptor = selectedModel() ?? models()?.[0];
    if (!descriptor) {
      setModelsError(t("work.noModels"));
      setOptionsOpen(true);
      return undefined;
    }
    if (!selectedModel()) selectModel(descriptor);
    const key = hostSettingsKey(descriptor);
    if (host && hostKey === key) return host;
    if (host && phase() !== "compose" && phase() !== "scope") return host;
    if (host) dropCachedHost();
    const [{ WorkHost }, { PiAiModelHost }] = await Promise.all([
      import("~/lib/work/host"),
      import("~/lib/work/model-host"),
    ]);
    host = new WorkHost({
      spaceId: props.spaceId,
      modelHost: new PiAiModelHost(),
      profile: {
        providerId: OPENAI_PROVIDER_ID,
        modelId: descriptor.id,
        supportsVerbosity: descriptor.api === "openai-responses" ||
          descriptor.api === "openai-completions",
      },
      settings: {
        effort: explicitEffort() ? effortName() : undefined,
        maxOutputTokens: parsedMaxTokens(),
      },
      apiKey: () => apiKey(),
    });
    hostKey = key;
    return host;
  };

  const watchHost = (candidate: WorkHostLike) => {
    unsubscribe?.();
    unsubscribe = candidate.subscribe((next) => setSnapshot(next));
  };

  onCleanup(() => {
    // Listener disposal only: an in-flight run keeps its persisted
    // snapshot and can be resumed; navigating away never stops work.
    unsubscribe?.();
  });

  const savedScopeKey = () =>
    `ugoite-work-scope:${props.spaceId}:${
      props.initialTarget?.kind ?? "space"
    }`;

  const scopeMatchesSaved = (): boolean => {
    try {
      const raw = localStorage.getItem(savedScopeKey());
      if (!raw) return false;
      const saved = JSON.parse(raw) as {
        operations?: string[];
        forms?: string[];
      };
      const operations = scopeOperationsFor(props.initialTarget);
      const forms = props.initialTarget?.formName
        ? [props.initialTarget.formName]
        : [];
      return JSON.stringify(saved.operations) === JSON.stringify(operations) &&
        JSON.stringify(saved.forms ?? []) === JSON.stringify(forms);
    } catch {
      return false;
    }
  };

  const saveScope = () => {
    try {
      localStorage.setItem(
        savedScopeKey(),
        JSON.stringify({
          operations: scopeOperationsFor(props.initialTarget),
          forms: props.initialTarget?.formName
            ? [props.initialTarget.formName]
            : [],
        }),
      );
    } catch {
      // Scope confirmation still applies to this run.
    }
  };

  const beginRun = async () => {
    const text = prompt().trim();
    if (!text || maxTokensInvalid()) return;
    const candidate = await ensureHost();
    if (!candidate) return;
    const permit = await permitForRun();
    setRunPrompt(text);
    setPausedKey(null);
    setOpenSources([]);
    // Start before subscribing: start() resets prior-run state in its
    // synchronous prefix, so the subscribe-time snapshot can never be
    // the previous run's finished outcome (which would flip the new
    // run straight back to the finished phase).
    const started = candidate.start({
      prompt: text,
      mode: mode(),
      permit,
    });
    watchHost(candidate);
    setPhase("running");
    void started;
  };

  const permitForRun = async () => {
    const { buildWorkPermit } = await import("~/lib/work/host");
    const entryId = props.initialTarget?.entryId;
    let entryVersion: number | undefined;
    if (entryId) {
      // Bind the permit to the entry's canonical version as read now;
      // a human edit after this point surfaces as a version conflict.
      try {
        const { entryApi } = await import("~/lib/ugoite-client");
        const entry = await entryApi.get(props.spaceId, entryId);
        entryVersion = entry.entry_version;
      } catch {
        entryVersion = undefined;
      }
    }
    return buildWorkPermit({
      targetKind: props.initialTarget?.kind,
      formName: props.initialTarget?.formName,
      entryId,
      entryVersion,
    });
  };

  const submitPrompt = () => {
    if (!prompt().trim() || maxTokensInvalid()) return;
    setApiKeyError(false);
    if (!scopeMatchesSaved()) {
      setPhase("scope");
      queueMicrotask(() => scopeTitleEl?.focus());
      return;
    }
    void beginRun();
  };

  const confirmScope = () => {
    saveScope();
    void beginRun();
  };

  // -- snapshot reactions ------------------------------------------------------

  const currentQuestion = createMemo(() => snapshot().question ?? undefined);
  const questionKeyOf = (q: NonNullable<ReturnType<typeof currentQuestion>>) =>
    `${q.runId}:${q.questionId}@${q.revision}`;
  const isPaused = createMemo(() => {
    const q = currentQuestion();
    return Boolean(q && pausedKey() === questionKeyOf(q));
  });

  createEffect(on(currentQuestion, (question) => {
    const key = question ? questionKeyOf(question) : undefined;
    if (key !== prevQuestionKey) {
      setTextValue("");
      setSelectedOne("");
      setSelectedMany([]);
      if (!question) setPausedKey(null);
      prevQuestionKey = key;
    }
    if (question && pausedKey() !== key) {
      queueMicrotask(() => questionTitleEl?.focus());
    }
  }));

  createEffect(() => {
    const current = snapshot();
    const saved = current.attempts.filter((a) => a.status === "saved").length;
    if (current.phase === "waiting" && current.question) {
      const key = questionKeyOf(current.question);
      if (prevQuestionKey !== key) setLiveText(t("work.liveQuestionOpened"));
    } else if (saved !== prevConfirmedCount && saved > 0) {
      setLiveText(t("work.liveConfirmed", { count: saved }));
    }
    prevConfirmedCount = saved;
  });

  createEffect(() => {
    const current = snapshot();
    if (
      phase() === "running" && current.outcome &&
      current.outcome.status !== "waiting"
    ) {
      setPhase("finished");
    }
  });

  // -- question actions ----------------------------------------------------------

  const questionValid = createMemo(() => {
    const q = currentQuestion();
    if (!q) return false;
    switch (q.kind) {
      case "text":
        return textValue().trim().length > 0;
      case "one":
        return selectedOne().length > 0;
      case "many":
        return selectedMany().length > 0;
    }
  });

  const sendResponse = (response: Omit<QuestionResponse, "responseId">) => {
    const active = host;
    if (!active) return;
    void active.answer({
      ...response,
      responseId: crypto.randomUUID(),
    });
  };

  const answerQuestion = () => {
    const q = currentQuestion();
    if (!q || !questionValid()) return;
    setPausedKey(null);
    sendResponse({
      runId: q.runId,
      questionId: q.questionId,
      revision: q.revision,
      action: "answer",
      value: q.kind === "text"
        ? textValue().trim()
        : q.kind === "one"
        ? selectedOne()
        : [...selectedMany()],
    });
  };

  const laterQuestion = () => {
    const q = currentQuestion();
    if (!q) return;
    // The engine bumps the revision on `later`; park this question at
    // the next revision so its card swaps to the paused variant.
    setPausedKey(`${q.runId}:${q.questionId}@${q.revision + 1}`);
    sendResponse({
      runId: q.runId,
      questionId: q.questionId,
      revision: q.revision,
      action: "later",
    });
  };

  const skipQuestion = () => {
    const q = currentQuestion();
    if (!q) return;
    setPausedKey(null);
    sendResponse({
      runId: q.runId,
      questionId: q.questionId,
      revision: q.revision,
      action: "skip",
    });
  };

  const resumeQuestion = () => {
    setPausedKey(null);
    queueMicrotask(() => questionTitleEl?.focus());
  };

  // -- finished helpers ------------------------------------------------------------

  const outcome = createMemo(() => snapshot().outcome);
  const isReadOnlyResult = createMemo(() => {
    const current = outcome();
    return Boolean(
      current && current.confirmed.length === 0 &&
        (current.answerText || current.sources.length > 0),
    );
  });

  const resourceLabel = (resource: string): string =>
    resource === "entry"
      ? t("work.entry")
      : resource === "form"
      ? t("common.form")
      : resource === "tool"
      ? t("work.tool")
      : resource;

  const backToCompose = (prefill: string) => {
    setPrompt(prefill);
    setPhase("compose");
  };

  const basedOnResult = () => {
    const current = outcome();
    backToCompose(current?.answerText?.trim() ? current.answerText : "");
  };

  const requestFix = (changeId: string, targetId: string) => {
    backToCompose(`${t("work.requestFix")}: ${targetId} (${changeId})`);
  };

  const attemptMeta = (index: number): string | undefined => {
    const attempts = snapshot().attempts;
    const attempt = attempts[index];
    if (!attempt) return undefined;
    const parts: string[] = [];
    if (attempt.resultCount !== undefined) {
      const previous = [...attempts.slice(0, index)]
        .reverse()
        .find((a) =>
          a.operation === attempt.operation && a.resultCount !== undefined
        );
      parts.push(
        previous
          ? `${
            t("work.searchResultsCount", { count: previous.resultCount! })
          } → ${t("work.searchResultsCount", { count: attempt.resultCount })}`
          : t("work.searchResultsCount", { count: attempt.resultCount }),
      );
    }
    if (attempt.summary) parts.push(attempt.summary);
    return parts.length ? parts.join(" · ") : undefined;
  };

  const submitDisabled = createMemo(() =>
    prompt().trim().length === 0 || maxTokensInvalid()
  );

  return (
    <div class="workPanel">
      <div class="ui-sr-only" aria-live="polite">
        {liveText()}
      </div>

      <Show when={phase() === "compose"}>
        <form
          class="workComposer"
          onSubmit={(event) => {
            event.preventDefault();
            submitPrompt();
          }}
        >
          <label class="ui-sr-only" for={id("prompt")}>
            {t("work.promptLabel")}
          </label>
          <textarea
            id={id("prompt")}
            class="workPromptInput"
            rows={3}
            value={prompt()}
            placeholder={t("work.promptPlaceholder")}
            onInput={(event) => setPrompt(event.currentTarget.value)}
          />
          <Show when={apiKeyError()}>
            <p class="workOptionsError" role="alert">
              {t("work.apiKeyRequired")}
            </p>
          </Show>
          <div class="workComposerActions">
            <div class="workOptionsAnchor">
              <button
                ref={(el) => optionsTrigger = el}
                class="ui-button ui-button-secondary workChip"
                type="button"
                aria-haspopup="dialog"
                aria-expanded={optionsOpen()}
                aria-controls={id("options")}
                onClick={() => optionsOpen() ? closeOptions() : openOptions()}
              >
                <UiIcon name="settings" />
                {t("work.options")}
              </button>
              <Show when={optionsOpen()}>
                <div
                  ref={(el) => popoverEl = el}
                  class="workOptionsPopover"
                  role="dialog"
                  aria-label={t("work.options")}
                  id={id("options")}
                  tabIndex={-1}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      closeOptions();
                    }
                  }}
                >
                  <label>
                    <span class="ui-sr-only">{t("work.modelSearchLabel")}</span>
                    <input
                      ref={(el) => searchInput = el}
                      class="ui-input"
                      type="search"
                      value={modelQuery()}
                      placeholder={t("work.modelSearchPlaceholder")}
                      onInput={(event) =>
                        setModelQuery(event.currentTarget.value)}
                    />
                  </label>
                  <Show when={modelsError() && !models()}>
                    <p class="workOptionsError" role="alert">
                      {t("work.modelsLoadFailed")}
                    </p>
                  </Show>
                  <Show when={!modelsError() && models()?.length === 0}>
                    <p class="workOptionsError">{t("work.noModels")}</p>
                  </Show>
                  <ul class="workModelList">
                    <For each={filteredModels()}>
                      {(descriptor) => (
                        <li>
                          <button
                            class="workModelOption"
                            type="button"
                            aria-pressed={selectedModelId() === descriptor.id}
                            onClick={() => selectModel(descriptor)}
                          >
                            {descriptor.label}
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={selectedModel()}>
                    <details class="workOptionsDetails" open>
                      <summary>{t("work.reasoningAndOutput")}</summary>
                      <Show
                        when={efforts().length > 0}
                        fallback={
                          <p class="workAttemptMeta">{t("work.effortNone")}</p>
                        }
                      >
                        <Show
                          when={efforts().length === 1}
                          fallback={
                            <>
                              <div class="workEffortRow">
                                <output
                                  class="workEffortBadge"
                                  for={id("effort")}
                                >
                                  {explicitEffort() && effortName()
                                    ? effortLabel(effortName()!)
                                    : t("work.effortDefault")}
                                </output>
                                <Show when={explicitEffort()}>
                                  <button
                                    class="ui-button ui-button-text"
                                    type="button"
                                    onClick={() => setExplicitEffort(false)}
                                  >
                                    {t("work.effortReset")}
                                  </button>
                                </Show>
                              </div>
                              <input
                                id={id("effort")}
                                class="workEffortRange"
                                type="range"
                                min={0}
                                max={efforts().length - 1}
                                step={1}
                                value={sliderIndex()}
                                aria-label={t("work.reasoningAndOutput")}
                                aria-valuetext={sliderValueText()}
                                onInput={(event) => {
                                  setSliderIndex(
                                    Number(event.currentTarget.value),
                                  );
                                  setExplicitEffort(true);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    setExplicitEffort(true);
                                  } else if (event.key === " ") {
                                    // Space would otherwise scroll the page
                                    // (and native range ignores it); commit
                                    // the shown step explicitly.
                                    event.preventDefault();
                                    setExplicitEffort(true);
                                  }
                                }}
                              />
                              <div class="workEffortTicks" aria-hidden="true">
                                <For each={efforts()}>
                                  {(level) => <span>{effortLabel(level)}</span>}
                                </For>
                              </div>
                            </>
                          }
                        >
                          <button
                            class="ui-button ui-button-secondary"
                            type="button"
                            aria-pressed={explicitEffort()}
                            onClick={() => setExplicitEffort((v) => !v)}
                          >
                            {t("work.effortSpecify", {
                              name: effortLabel(efforts()[0]),
                            })}
                          </button>
                        </Show>
                      </Show>
                      <label class="ui-stack-sm">
                        <span class="ui-label">{t("work.maxTokensLabel")}</span>
                        <input
                          class="ui-input"
                          type="number"
                          inputMode="numeric"
                          min={minTokens()}
                          max={selectedModel()?.maxOutputTokens}
                          value={maxTokensText()}
                          aria-invalid={maxTokensInvalid() || undefined}
                          onInput={(event) =>
                            setMaxTokensText(event.currentTarget.value)}
                        />
                      </label>
                      <Show when={maxTokensInvalid()}>
                        <p class="workOptionsError" role="alert">
                          {t("work.maxTokensInvalid", {
                            min: minTokens(),
                            max: selectedModel()?.maxOutputTokens ?? "",
                          })}
                        </p>
                      </Show>
                    </details>
                  </Show>
                  <div
                    class="workModeChips"
                    role="group"
                    aria-label={t("work.modeLabel")}
                  >
                    <For
                      each={["off", "clarify", "collaborate"] as DialogueMode[]}
                    >
                      {(value) => (
                        <button
                          class="workModeChip"
                          type="button"
                          aria-pressed={mode() === value}
                          onClick={() => setMode(value)}
                        >
                          {t(MODE_KEYS[value])}
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={!props.hostFactory}>
                    <label class="ui-stack-sm">
                      <span class="ui-label">{t("work.apiKeyLabel")}</span>
                      <input
                        class="ui-input"
                        type="password"
                        autocomplete="off"
                        spellcheck={false}
                        value={apiKey()}
                        onInput={(event) => {
                          setApiKey(event.currentTarget.value);
                          setApiKeyError(false);
                        }}
                      />
                    </label>
                  </Show>
                </div>
              </Show>
            </div>
            <span class="workSelectionSummary">{selectionSummary()}</span>
            <button
              class="ui-button ui-button-primary workSubmitButton"
              type="submit"
              disabled={submitDisabled()}
              aria-label={t("work.request")}
            >
              <UiIcon name="arrow-up" />
              {t("work.request")}
            </button>
          </div>
        </form>
      </Show>

      <Show when={phase() === "scope"}>
        <section class="surface workScope" aria-labelledby={id("scope-title")}>
          <h2
            id={id("scope-title")}
            class="workScopeSpace"
            ref={(el) => scopeTitleEl = el}
            tabIndex={-1}
          >
            {spaceName() ?? t("common.space")}
          </h2>
          <Show when={props.initialTarget}>
            <div class="workScopeGroup">
              <h3>{t("work.targets")}</h3>
              <ul class="workScopeList">
                <Show when={props.initialTarget?.formName}>
                  <li>{props.initialTarget!.formName}</li>
                </Show>
                <Show
                  when={props.initialTarget?.kind === "entry" &&
                    !props.initialTarget?.formName}
                >
                  <li>{t("work.entry")}</li>
                </Show>
                <Show when={props.initialTarget?.kind === "tool"}>
                  <li>{t("work.tool")}</li>
                </Show>
                <Show
                  when={props.initialTarget?.kind === "form" &&
                    !props.initialTarget?.formName}
                >
                  <li>{t("common.form")}</li>
                </Show>
              </ul>
            </div>
          </Show>
          <div class="workScopeGroup">
            <h3>{t("work.operations")}</h3>
            <ul class="workScopeList">
              <For each={scopeOperationsFor(props.initialTarget)}>
                {(operation) => <li>{operationLabel(operation)}</li>}
              </For>
            </ul>
          </div>
          <div class="workScopeActions">
            <button
              class="ui-button ui-button-text"
              type="button"
              onClick={() => setPhase("compose")}
            >
              {t("work.back")}
            </button>
            <span class="workPrimarySpacer">
              <button
                class="ui-button ui-button-primary"
                type="button"
                onClick={confirmScope}
              >
                {t("work.scopeConfirm")}
              </button>
            </span>
          </div>
        </section>
      </Show>

      <Show when={phase() === "running"}>
        <div class="workRunningHeader">
          <h2 class="workRunningTitle" title={runPrompt()}>
            {runPrompt().split("\n")[0]}
          </h2>
          <button
            class="ui-button ui-button-text"
            type="button"
            onClick={() => void host?.stop()}
          >
            {t("work.stop")}
          </button>
        </div>
        <div class="workBoard">
          <section class="workAttempts" aria-label={t("work.attempts")}>
            <div class="workAttemptsHeader">
              <h3 class="workAttemptsTitle ui-sr-only">{t("work.attempts")}</h3>
              <Show
                when={snapshot().attempts.some((a) => a.status === "saved")}
              >
                <span class="workConfirmedCount">
                  {t("work.confirmedCount", {
                    count: snapshot().attempts.filter((a) =>
                      a.status === "saved"
                    ).length,
                  })}
                </span>
              </Show>
            </div>
            <ol class="workAttemptList">
              <For each={snapshot().attempts}>
                {(attempt, index) => {
                  const meta = () => attemptMeta(index());
                  return (
                    <li class="workAttemptRow">
                      <div class="workAttemptHead">
                        <span class="workAttemptTitle">
                          {operationLabel(attempt.operation)}
                        </span>
                        <span
                          class="workStatusPill"
                          data-status={attempt.status}
                        >
                          {t(STATUS_KEYS[attempt.status])}
                        </span>
                      </div>
                      <Show when={meta()}>
                        <span class="workAttemptMeta">{meta()}</span>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ol>
          </section>

          <section
            class="workQuestionPane"
            aria-label={t("work.questionNeeded")}
          >
            <Show when={currentQuestion()}>
              {(question) => (
                <Show
                  when={isPaused()}
                  fallback={
                    <div class="workQuestionCard">
                      <p class="workQuestionEyebrow">
                        {question().reason === "design"
                          ? t("work.questionDialog")
                          : t("work.questionNeeded")}
                      </p>
                      <h2
                        class="workQuestionTitle"
                        ref={(el) => questionTitleEl = el}
                        tabIndex={-1}
                      >
                        {question().title}
                      </h2>
                      <Show when={question().context}>
                        <p class="workQuestionContext">{question().context}</p>
                      </Show>
                      <Show when={question().targetId}>
                        <p class="workQuestionTarget">
                          {t("work.questionTarget")}:{" "}
                          <span>{question().targetId}</span>
                        </p>
                      </Show>
                      <Show when={snapshot().questionChanged}>
                        <p class="workQuestionAlert" role="alert">
                          {t("work.questionChanged")}
                        </p>
                      </Show>
                      <Show when={question().kind === "text"}>
                        <label class="ui-stack-sm">
                          <span class="ui-label">
                            {question().label ?? question().title}
                          </span>
                          <input
                            class="ui-input"
                            type="text"
                            value={textValue()}
                            placeholder={question().placeholder ?? ""}
                            maxLength={question().maxLength}
                            onInput={(event) =>
                              setTextValue(event.currentTarget.value)}
                          />
                        </label>
                      </Show>
                      <Show when={question().kind === "one"}>
                        <fieldset class="workChoiceList">
                          <legend class="workChoiceLegend">
                            {question().label ?? question().title}
                          </legend>
                          <For each={question().options}>
                            {(option) => (
                              <label class="workChoiceRow">
                                <input
                                  type="radio"
                                  name={id("choice")}
                                  value={option.id}
                                  checked={selectedOne() === option.id}
                                  onChange={() => setSelectedOne(option.id)}
                                />
                                <span class="workChoiceText">
                                  <strong>{option.label}</strong>
                                  <Show when={option.detail}>
                                    <small>{option.detail}</small>
                                  </Show>
                                </span>
                              </label>
                            )}
                          </For>
                        </fieldset>
                      </Show>
                      <Show when={question().kind === "many"}>
                        <fieldset class="workChoiceList">
                          <legend class="workChoiceLegend">
                            {question().label ?? question().title}
                          </legend>
                          <For each={question().options}>
                            {(option) => (
                              <label class="workChoiceRow">
                                <input
                                  type="checkbox"
                                  checked={selectedMany().includes(option.id)}
                                  onChange={(event) => {
                                    const checked = event.currentTarget.checked;
                                    setSelectedMany((current) =>
                                      checked
                                        ? [...current, option.id]
                                        : current.filter((v) => v !== option.id)
                                    );
                                  }}
                                />
                                <span class="workChoiceText">
                                  <strong>{option.label}</strong>
                                  <Show when={option.detail}>
                                    <small>{option.detail}</small>
                                  </Show>
                                </span>
                              </label>
                            )}
                          </For>
                        </fieldset>
                      </Show>
                      <div class="workAnswerActions">
                        <Show when={question().actions.includes("later")}>
                          <button
                            class="ui-button ui-button-text"
                            type="button"
                            onClick={laterQuestion}
                          >
                            {t("work.answerLater")}
                          </button>
                        </Show>
                        <span class="workPrimarySpacer">
                          <Show
                            when={question().actions.includes("answer")}
                            fallback={null}
                          >
                            <button
                              class="ui-button ui-button-primary"
                              type="button"
                              disabled={!questionValid()}
                              onClick={answerQuestion}
                            >
                              {t("work.answerContinue")}
                            </button>
                          </Show>
                        </span>
                      </div>
                      <Show when={question().actions.includes("skip")}>
                        <div class="workSkipRow">
                          <button
                            class="ui-button ui-button-text"
                            type="button"
                            onClick={skipQuestion}
                          >
                            {t("work.skip")}
                          </button>
                        </div>
                      </Show>
                    </div>
                  }
                >
                  <div class="workQuestionCard">
                    <p class="workQuestionEyebrow">
                      {t("work.status.waiting")}
                    </p>
                    <h2 class="workQuestionTitle">{t("work.pausedTitle")}</h2>
                    <p class="workQuestionContext">{question().title}</p>
                    <p class="workQuestionContext">{t("work.pausedNote")}</p>
                    <div class="workAnswerActions">
                      <span class="workPrimarySpacer">
                        <button
                          class="ui-button ui-button-primary"
                          type="button"
                          onClick={resumeQuestion}
                        >
                          {t("work.backToQuestion")}
                        </button>
                      </span>
                    </div>
                  </div>
                </Show>
              )}
            </Show>
          </section>
        </div>
      </Show>

      <Show when={phase() === "finished"}>
        <Show
          when={!isReadOnlyResult()}
          fallback={
            <>
              <h2 class="workResultHeading">{t("work.result")}</h2>
              <div class="workAnswerSurface">
                <Show when={outcome()?.answerText}>
                  <p class="workAnswerText">{outcome()!.answerText}</p>
                </Show>
                <Show when={(outcome()?.sources.length ?? 0) > 0}>
                  <h3 class="workQuestionTarget">{t("work.sources")}</h3>
                  <ul class="workSourceList">
                    <For each={outcome()!.sources}>
                      {(source) => {
                        const enriched = source as WorkOutcomeSource;
                        const label = source.label ?? t("work.entry");
                        const open = () =>
                          openSources().includes(source.entryId);
                        return (
                          <li>
                            <div class="workSourceRow">
                              <button
                                class="workSourceButton"
                                type="button"
                                aria-expanded={open()}
                                onClick={() =>
                                  setOpenSources((current) =>
                                    open()
                                      ? current.filter((v) =>
                                        v !== source.entryId
                                      )
                                      : [...current, source.entryId]
                                  )}
                              >
                                {label}
                              </button>
                              <A
                                class="workSourceLink"
                                href={spaceEntryPath(
                                  props.spaceId,
                                  source.entryId,
                                )}
                                aria-label={t("work.openEntry")}
                              >
                                <span aria-hidden="true">↗</span>
                              </A>
                            </div>
                            <Show when={open() && enriched.summary}>
                              <p class="workSourceDetail">{enriched.summary}</p>
                            </Show>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
                <div class="workResultActions">
                  <span class="workPrimarySpacer">
                    <button
                      class="ui-button ui-button-primary"
                      type="button"
                      onClick={basedOnResult}
                    >
                      {t("work.basedOnResult")}
                    </button>
                  </span>
                </div>
              </div>
            </>
          }
        >
          <h2 class="workResultHeading">
            {t("work.liveConfirmed", {
              count: outcome()?.confirmed.length ?? 0,
            })}
          </h2>
          <Show when={outcome()?.answerText}>
            <p class="workAttemptMeta">{outcome()!.answerText}</p>
          </Show>
          <ul class="workChangeList">
            <For each={outcome()?.confirmed ?? []}>
              {(change) => (
                <li class="workChangeRow">
                  <div class="workChangeHead">
                    <span class="workChangeTitle">
                      {operationLabel(change.operation)}
                    </span>
                    <A
                      class="ui-button ui-button-text"
                      href={`${spaceHistoryPath(props.spaceId)}?change=${
                        encodeURIComponent(change.changeId)
                      }`}
                    >
                      {t("work.detail")}
                    </A>
                    <button
                      class="ui-button ui-button-text"
                      type="button"
                      onClick={() => requestFix(change.changeId, change.id)}
                    >
                      {t("work.requestFix")}
                    </button>
                  </div>
                  <span class="workChangeMeta">
                    {resourceLabel(change.resource)} · {change.operation}
                  </span>
                </li>
              )}
            </For>
          </ul>

          <Show when={(outcome()?.pending.length ?? 0) > 0}>
            <h3 class="workSectionHeading">{t("work.sectionPending")}</h3>
            <ul class="workChangeList">
              <For each={outcome()!.pending}>
                {(pending) => (
                  <li class="workChangeRow">
                    <div class="workChangeHead">
                      <span class="workChangeTitle">
                        {snapshot().question?.questionId === pending.questionId
                          ? snapshot().question!.title
                          : pending.targetId}
                      </span>
                      <button
                        class="ui-button ui-button-primary"
                        type="button"
                        onClick={() => {
                          setPausedKey(null);
                          setPhase("running");
                          queueMicrotask(() => questionTitleEl?.focus());
                        }}
                      >
                        {t("work.resume")}
                      </button>
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          <Show when={(outcome()?.skipped.length ?? 0) > 0}>
            <h3 class="workSectionHeading">{t("work.sectionSkipped")}</h3>
            <ul class="workChangeList">
              <For each={outcome()!.skipped}>
                {(skipped) => (
                  <li class="workChangeRow">
                    <span class="workChangeTitle">
                      {skipped.targetId || skipped.questionId}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          <Show when={(outcome()?.unconfirmed.length ?? 0) > 0}>
            <h3 class="workSectionHeading">{t("work.sectionUnconfirmed")}</h3>
            <p class="workEmptyNote">{t("work.unconfirmedNote")}</p>
            <ul class="workChangeList">
              <For each={outcome()!.unconfirmed}>
                {(changeId) => (
                  <li class="workChangeRow">
                    <span class="workChangeTitle">{changeId}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          <Show when={(outcome()?.confirmed.length ?? 0) > 0}>
            <div class="workResultActions">
              <A
                class="ui-button ui-button-text"
                href={`${spaceHistoryPath(props.spaceId)}?change=${
                  encodeURIComponent(outcome()!.confirmed[0].changeId)
                }`}
              >
                {t("work.undoChanges")}
              </A>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

const defaultCatalogLoader: ModelCatalogLoader = async (
  providerId,
  allowedIds,
) => {
  const { defaultModelCatalogLoader } = await import(
    "~/lib/work/model-catalog"
  );
  return defaultModelCatalogLoader(providerId, allowedIds);
};
