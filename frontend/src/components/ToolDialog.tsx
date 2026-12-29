import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import { Portal } from "solid-js/web";
import { handleDialogKeyDown, useDialogFocus } from "~/components/dialog-focus";
import { UiIcon } from "~/components/UiIcon";
import { ToolWriteReview } from "~/components/ToolWriteReview";
import { t } from "~/lib/i18n";
import { formApi } from "~/lib/ugoite-client";
import {
  callToolReadApi,
  openToolRun,
  type ToolRunHandle,
} from "~/lib/tool-api";
import {
  commitToolWrite,
  inspectToolWriteOutcome,
  prepareToolWriteProposal,
  ToolWriteOutcomeUnknownError,
  type ToolWriteProposal,
  type ToolWriteReceipt,
} from "~/lib/tool-write";
import {
  buildRestrictedToolAccess,
  emptyToolFormAccessDraft,
  type ToolFormAccessDraft,
} from "~/lib/tool-scope";
import { ToolFormScopeEditor } from "~/components/ToolFormScopeEditor";
import type { Form } from "~/lib/types";
import { renderToolNodes, toolEventValues } from "~/lib/tool-renderer";
import {
  type ParsedToolDocument,
  parseToolPackageDocument,
} from "~/lib/tool-runtime/markup";
import {
  loadAuthorizedToolPackage,
  type ToolPackageReference,
} from "~/lib/tool-package";
import {
  startToolRuntime,
  type ToolRuntimeSession,
} from "~/lib/tool-runtime/bridge";

export interface ToolDialogProps {
  open: boolean;
  spaceId: string;
  entryId: string;
  revisionId: string;
  toolName?: string;
  packageReference?: ToolPackageReference;
  workPreview?: ToolPackageRuntimeInput;
  draftPreview?: boolean;
  autoStart?: boolean;
  readOnly?: boolean;
  onClose: () => void;
}

export interface ToolPackageRuntimeInput {
  entrypointPath: string;
  entrypointHtml: string;
  runtimeFiles: ReadonlyMap<string, Uint8Array>;
}

export function ToolDialog(props: ToolDialogProps) {
  const previewOnly = () => Boolean(props.draftPreview || props.workPreview);
  const titleId = `tool-dialog-title-${createUniqueId()}`;
  const [phase, setPhase] = createSignal<"launch" | "running" | "error">(
    "launch",
  );
  const [error, setError] = createSignal<string | null>(null);
  const [safeDocument, setSafeDocument] = createSignal<
    ParsedToolDocument | null
  >(null);
  const [busy, setBusy] = createSignal(false);
  const [scopeMode, setScopeMode] = createSignal<"caller" | "restricted">(
    "caller",
  );
  const [scopeForms, setScopeForms] = createSignal<(Form & { id: string })[]>(
    [],
  );
  const [scopeFormsLoaded, setScopeFormsLoaded] = createSignal(false);
  const [scopeFormsLoading, setScopeFormsLoading] = createSignal(false);
  const [scopeFormsError, setScopeFormsError] = createSignal(false);
  const [scopeDrafts, setScopeDrafts] = createSignal<
    Record<string, ToolFormAccessDraft>
  >({});
  const [writeReview, setWriteReview] = createSignal<ToolWriteProposal | null>(
    null,
  );
  const [writeBusy, setWriteBusy] = createSignal(false);
  const [writeOutcomeUnknown, setWriteOutcomeUnknown] = createSignal(false);
  const [writeError, setWriteError] = createSignal<string | null>(null);
  let dialogRef: HTMLDivElement | undefined;
  let launchRef: HTMLButtonElement | undefined;
  let writeCancelRef: HTMLButtonElement | undefined;
  let writeActionRef: HTMLButtonElement | undefined;
  let closeRef: HTMLButtonElement | undefined;
  let surfaceRef: HTMLDivElement | undefined;
  let runtimeFrameRef: HTMLDivElement | undefined;
  let session: ToolRuntimeSession | undefined;
  let run: ToolRunHandle | undefined;
  let disposed = false;
  let writePreparing = false;
  let pendingWrite: {
    proposal: ToolWriteProposal;
    resolve: (receipt: ToolWriteReceipt) => void;
    reject: (error: Error) => void;
  } | undefined;
  const namespace = `ugoite-tool-${createUniqueId()}`;

  const dialogTitle = () => {
    const title = t("tool.title");
    const formName = props.toolName?.trim();
    return formName &&
        formName.toLocaleLowerCase() !== title.toLocaleLowerCase()
      ? t("tool.titleForForm", { name: formName })
      : title;
  };

  const stop = () => {
    session?.stop();
    session = undefined;
    run = undefined;
  };
  const close = () => {
    if (writeBusy() || writeOutcomeUnknown()) return;
    if (writeReview()) cancelPendingWrite();
    disposed = true;
    stop();
    props.onClose();
  };

  useDialogFocus(() => props.open, {
    dialog: () => dialogRef,
    initialFocus: () =>
      writeReview()
        ? writeCancelRef
        : phase() === "running"
        ? surfaceRef
        : launchRef,
    onClose: close,
  });

  createEffect(() => {
    const review = writeReview();
    const writeInProgress = writeBusy();
    const outcomeUnknown = writeOutcomeUnknown();
    const currentPhase = phase();
    queueMicrotask(() => {
      const target = review
        ? writeInProgress
          ? closeRef
          : outcomeUnknown
          ? writeActionRef
          : writeCancelRef
        : currentPhase === "running"
        ? surfaceRef
        : launchRef;
      if (props.open && target?.isConnected) target.focus();
    });
  });

  onCleanup(() => {
    disposed = true;
    stop();
  });

  const render = (parsed: ParsedToolDocument) => {
    setSafeDocument(parsed);
  };

  const loadScopeForms = async () => {
    if (scopeFormsLoaded() || scopeFormsLoading()) return;
    setScopeFormsLoading(true);
    setScopeFormsError(false);
    try {
      const forms = await formApi.list(props.spaceId);
      if (disposed) return;
      setScopeForms(
        forms.filter((form): form is Form & { id: string } =>
          typeof form.id === "string" && form.id.length > 0
        ).sort((left, right) => left.name.localeCompare(right.name)),
      );
      setScopeFormsLoaded(true);
    } catch {
      if (!disposed) setScopeFormsError(true);
    } finally {
      setScopeFormsLoading(false);
    }
  };

  const selectScopeMode = (mode: "caller" | "restricted") => {
    setScopeMode(mode);
    if (mode === "restricted") void loadScopeForms();
  };

  const setFormIncluded = (formId: string, included: boolean) => {
    setScopeDrafts((current) => {
      const next = { ...current };
      if (included) next[formId] ??= emptyToolFormAccessDraft();
      else delete next[formId];
      return next;
    });
  };

  const setFormDraft = (formId: string, draft: ToolFormAccessDraft) =>
    setScopeDrafts((current) => ({ ...current, [formId]: draft }));

  const clearPendingWrite = () => {
    pendingWrite = undefined;
    setWriteReview(null);
    setWriteBusy(false);
    setWriteOutcomeUnknown(false);
    setWriteError(null);
  };

  const cancelPendingWrite = () => {
    const pending = pendingWrite;
    if (!pending || writeBusy()) return;
    const outcomeUnknown = writeOutcomeUnknown();
    clearPendingWrite();
    if (outcomeUnknown) setWriteOutcomeUnknown(true);
    pending.reject(new Error("Tool write was cancelled by the user"));
  };

  const finishPendingWrite = (receipt: ToolWriteReceipt) => {
    const pending = pendingWrite;
    if (!pending) return;
    clearPendingWrite();
    pending.resolve(receipt);
  };

  const failPendingWrite = (message: string) => {
    const pending = pendingWrite;
    if (!pending) return;
    clearPendingWrite();
    pending.reject(new Error(message));
    setError(message);
  };

  const onDialogKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && writeReview()) {
      event.preventDefault();
      event.stopPropagation();
      if (!writeBusy() && !writeOutcomeUnknown()) cancelPendingWrite();
      return;
    }
    handleDialogKeyDown(event, dialogRef, close);
  };

  const handleApiCall = async (
    call: Parameters<typeof callToolReadApi>[1],
  ): Promise<unknown> => {
    if (previewOnly()) {
      throw new Error("Tool preview cannot call the Knowledge API");
    }
    const currentRun = run;
    if (!currentRun) throw new Error("Tool run is closed");
    if (
      call.operation !== "tool.entries.create" &&
      call.operation !== "tool.entries.patch"
    ) return await callToolReadApi(currentRun, call);
    if (props.readOnly) throw new Error("Historical Tool runs are read-only");
    if (writePreparing || pendingWrite || writeOutcomeUnknown()) {
      throw new Error("Another Tool write needs to be resolved first");
    }
    writePreparing = true;
    try {
      const proposal = await prepareToolWriteProposal(currentRun, call);
      if (disposed || run !== currentRun) {
        throw new Error("Tool run is closed");
      }
      return await new Promise<ToolWriteReceipt>((resolve, reject) => {
        pendingWrite = { proposal, resolve, reject };
        setWriteError(null);
        setWriteOutcomeUnknown(false);
        setWriteReview(proposal);
      });
    } finally {
      writePreparing = false;
    }
  };

  const confirmWrite = async () => {
    const pending = pendingWrite;
    const currentRun = run;
    if (!pending || !currentRun || writeBusy() || writeOutcomeUnknown()) return;
    setWriteBusy(true);
    setWriteError(null);
    try {
      const receipt = await commitToolWrite(currentRun, pending.proposal);
      finishPendingWrite(receipt);
    } catch (error) {
      if (error instanceof ToolWriteOutcomeUnknownError) {
        if (disposed) {
          failPendingWrite(t("tool.write.outcomeUnknown"));
        } else {
          setWriteOutcomeUnknown(true);
          setWriteError(t("tool.write.outcomeUnknown"));
        }
      } else {
        failPendingWrite(t("tool.write.rejected"));
      }
    } finally {
      setWriteBusy(false);
    }
  };

  const checkWriteOutcome = async () => {
    const pending = pendingWrite;
    const currentRun = run;
    if (!pending || !currentRun || writeBusy()) return;
    setWriteBusy(true);
    setWriteError(null);
    try {
      const receipt = await inspectToolWriteOutcome(
        currentRun,
        pending.proposal,
      );
      if (receipt) {
        finishPendingWrite(receipt);
      } else if (disposed) {
        failPendingWrite(t("tool.write.outcomeUnknown"));
      } else {
        setWriteError(t("tool.write.outcomeUnknown"));
      }
    } finally {
      setWriteBusy(false);
    }
  };

  createEffect(() => {
    const parsed = safeDocument();
    if (parsed && surfaceRef) {
      renderToolNodes(surfaceRef, parsed.nodes, namespace);
    }
  });

  const open = async () => {
    if (busy() || phase() === "running") return;
    setBusy(true);
    setError(null);
    try {
      if (previewOnly() && !props.readOnly) {
        throw new Error("Tool Work preview must be read-only");
      }
      const packageWork = props.workPreview ??
        (props.packageReference
          ? await loadAuthorizedToolPackage(
            props.spaceId,
            props.entryId,
            props.revisionId,
            props.packageReference,
          )
          : (() => {
            throw new Error("Tool Package reference is unavailable");
          })());
      const initial = parseToolPackageDocument(
        packageWork.entrypointPath,
        packageWork.entrypointHtml,
        packageWork.runtimeFiles,
      );
      const nextRun = previewOnly() ? undefined : await openToolRun(
        props.spaceId,
        props.entryId,
        props.revisionId,
        scopeMode() === "caller"
          ? props.readOnly ? { kind: "caller_read_only" } : { kind: "caller" }
          : buildRestrictedToolAccess(scopeDrafts(), props.readOnly),
      );
      if (disposed) return;
      run = nextRun;
      setSafeDocument(initial);
      setPhase("running");
      if (!runtimeFrameRef) throw new Error("Tool runtime is unavailable");
      surfaceRef?.focus();
      session = startToolRuntime(runtimeFrameRef, initial.runtimeProgram, {
        onRender: async (next) => render(next),
        onApiCall: handleApiCall,
        onError: () => {
          if (!writeOutcomeUnknown()) cancelPendingWrite();
          setError(t("tool.runtimeError"));
          setPhase("error");
        },
      });
    } catch {
      stop();
      setError(t("tool.openError"));
      setPhase("error");
    } finally {
      setBusy(false);
    }
  };

  createEffect(() => {
    if (props.open && props.autoStart) untrack(() => void open());
  });

  const sendEvent = (
    eventType: "click" | "change" | "input" | "submit",
    event: Event,
  ) => {
    const currentSession = session;
    const target = event.target;
    if (!currentSession || !(target instanceof Element)) return;
    const control = target.closest<HTMLElement>("[data-tool-id]");
    const targetId = control?.dataset.toolId;
    if (!targetId) return;
    const form = target instanceof HTMLFormElement
      ? target
      : target.closest("form");
    const values = toolEventValues(
      form instanceof HTMLFormElement ? form : null,
    );
    const input = target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement
      ? target
      : null;
    currentSession.sendUiEvent(eventType, targetId, {
      ...(input instanceof HTMLInputElement && input.type === "checkbox"
        ? { checked: input.checked }
        : input
        ? { value: input.value }
        : {}),
      ...(Object.keys(values).length > 0 ? { values } : {}),
    });
  };

  const handleSurfaceEvent = (event: Event) => {
    if (event.type === "submit") event.preventDefault();
    sendEvent(event.type as "click" | "change" | "input" | "submit", event);
  };

  return (
    <Portal>
      <Show when={props.open}>
        <div
          class="ui-backdrop tool-dialog-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={dialogRef}
            class="ui-dialog tool-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            onKeyDown={onDialogKeyDown}
          >
            <header class="tool-dialog-header">
              <h2 id={titleId} class="ui-dialog-title">{dialogTitle()}</h2>
              <button
                ref={(element) => {
                  closeRef = element;
                }}
                type="button"
                class="ui-button ui-button-secondary tool-dialog-close"
                aria-label={t("common.close")}
                title={t("common.close")}
                aria-disabled={writeBusy() || writeOutcomeUnknown()
                  ? "true"
                  : undefined}
                onClick={close}
              >
                <UiIcon name="close" />
              </button>
            </header>
            <Show when={props.readOnly}>
              <span class="ui-pill tool-read-only">
                {t("entryRevision.readOnly")}
              </span>
            </Show>
            <Show when={phase() === "launch" || phase() === "error"}>
              <Show when={!previewOnly()}>
                <fieldset class="tool-scope-mode">
                  <legend>{t("tool.scope.access")}</legend>
                  <label class="tool-scope-radio">
                    <input
                      type="radio"
                      name={`${namespace}-access`}
                      value="caller"
                      checked={scopeMode() === "caller"}
                      onChange={() => selectScopeMode("caller")}
                    />
                    <span>{t("tool.scope.caller")}</span>
                  </label>
                  <label class="tool-scope-radio">
                    <input
                      type="radio"
                      name={`${namespace}-access`}
                      value="restricted"
                      checked={scopeMode() === "restricted"}
                      onChange={() => selectScopeMode("restricted")}
                    />
                    <span>{t("tool.scope.restricted")}</span>
                  </label>
                </fieldset>
                <Show when={scopeMode() === "restricted"}>
                  <div class="tool-scope-forms">
                    <Show when={scopeFormsLoading()}>
                      <span class="ui-muted" role="status">
                        {t("tool.scope.loading")}
                      </span>
                    </Show>
                    <Show when={scopeFormsError()}>
                      <button
                        type="button"
                        class="ui-button ui-button-secondary"
                        onClick={() => void loadScopeForms()}
                      >
                        {t("common.retry")}
                      </button>
                    </Show>
                    <Show
                      when={scopeFormsLoaded() && scopeForms().length === 0}
                    >
                      <span class="ui-muted">{t("tool.scope.noForms")}</span>
                    </Show>
                    <For each={scopeForms()}>
                      {(form) => {
                        const selected = () => !!scopeDrafts()[form.id];
                        return (
                          <section
                            class="tool-scope-form"
                            data-form-id={form.id}
                          >
                            <label class="tool-scope-form-toggle">
                              <input
                                type="checkbox"
                                checked={selected()}
                                onChange={(event) =>
                                  setFormIncluded(
                                    form.id,
                                    event.currentTarget.checked,
                                  )}
                              />
                              <span>{form.name}</span>
                            </label>
                            <Show when={selected()}>
                              <ToolFormScopeEditor
                                spaceId={props.spaceId}
                                form={form}
                                draft={scopeDrafts()[form.id] ??
                                  emptyToolFormAccessDraft()}
                                readOnly={props.readOnly}
                                onChange={(draft) =>
                                  setFormDraft(form.id, draft)}
                              />
                            </Show>
                          </section>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </Show>
              <div class="tool-launch-actions">
                <button
                  ref={launchRef}
                  type="button"
                  class="ui-button ui-button-primary"
                  disabled={busy() || scopeFormsLoading() ||
                    (scopeMode() === "restricted" && scopeFormsError())}
                  aria-busy={busy() || undefined}
                  onClick={() => void open()}
                >
                  {busy() ? t("tool.opening") : t("tool.open")}
                </button>
                <button
                  type="button"
                  class="ui-button ui-button-secondary"
                  onClick={close}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </Show>
            <Show when={error()}>
              <p class="ui-alert ui-alert-error" role="alert">{error()}</p>
            </Show>
            <ToolWriteReview
              review={writeReview()?.review ?? null}
              busy={writeBusy()}
              outcomeUnknown={writeOutcomeUnknown()}
              error={writeError()}
              cancelRef={(element) => {
                writeCancelRef = element;
              }}
              actionRef={(element) => {
                writeActionRef = element;
              }}
              onConfirm={() => void confirmWrite()}
              onCheckOutcome={() => void checkWriteOutcome()}
              onCancel={cancelPendingWrite}
            />
            <div
              ref={(element) => {
                surfaceRef = element;
              }}
              class="tool-dialog-surface"
              role="group"
              aria-label={t("tool.surface")}
              tabIndex={-1}
              hidden={phase() !== "running" || writeReview() !== null}
              onClick={handleSurfaceEvent}
              onInput={handleSurfaceEvent}
              onChange={handleSurfaceEvent}
              onSubmit={handleSurfaceEvent}
            />
            <div
              ref={(element) => {
                runtimeFrameRef = element;
              }}
              class="tool-runtime-frame"
              aria-hidden="true"
            />
          </div>
        </div>
      </Show>
    </Portal>
  );
}
