import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import { handleDialogKeyDown, useDialogFocus } from "~/components/dialog-focus";
import { UiIcon } from "~/components/UiIcon";
import { t } from "~/lib/i18n";
import { formApi } from "~/lib/ugoite-client";
import {
  callToolReadApi,
  openToolRun,
  type ToolAccessScope,
  type ToolRunHandle,
} from "~/lib/tool-api";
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
  parseToolDocument,
} from "~/lib/tool-runtime/markup";
import {
  startToolRuntime,
  type ToolRuntimeSession,
} from "~/lib/tool-runtime/bridge";
import type { HtmlToolSource } from "~/lib/tool-source";

export interface ToolDialogProps {
  open: boolean;
  spaceId: string;
  entryId: string;
  revisionId: string;
  source: HtmlToolSource;
  readOnly?: boolean;
  onClose: () => void;
}

export function ToolDialog(props: ToolDialogProps) {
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
  let dialogRef: HTMLDivElement | undefined;
  let launchRef: HTMLButtonElement | undefined;
  let surfaceRef: HTMLDivElement | undefined;
  let runtimeFrameRef: HTMLDivElement | undefined;
  let session: ToolRuntimeSession | undefined;
  let run: ToolRunHandle | undefined;
  let disposed = false;
  const namespace = `ugoite-tool-${createUniqueId()}`;

  const stop = () => {
    session?.stop();
    session = undefined;
    run = undefined;
  };
  const close = () => {
    disposed = true;
    stop();
    props.onClose();
  };

  useDialogFocus(() => props.open, {
    dialog: () => dialogRef,
    initialFocus: () => launchRef,
    onClose: close,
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
      const initial = parseToolDocument(props.source.source);
      const access: ToolAccessScope = scopeMode() === "caller"
        ? props.readOnly ? { kind: "caller_read_only" } : { kind: "caller" }
        : buildRestrictedToolAccess(scopeDrafts(), props.readOnly);
      const nextRun = await openToolRun(
        props.spaceId,
        props.entryId,
        props.revisionId,
        access,
      );
      if (disposed) return;
      run = nextRun;
      setSafeDocument(initial);
      setPhase("running");
      if (!runtimeFrameRef) throw new Error("Tool runtime is unavailable");
      surfaceRef?.focus();
      session = startToolRuntime(runtimeFrameRef, initial.script, {
        onRender: async (next) => render(next),
        onApiCall: (call) => {
          if (!run) throw new Error("Tool run is closed");
          return callToolReadApi(run, call);
        },
        onError: () => {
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
            onKeyDown={(event) => handleDialogKeyDown(event, dialogRef, close)}
          >
            <header class="tool-dialog-header">
              <h2 id={titleId} class="ui-dialog-title">{t("tool.title")}</h2>
              <button
                type="button"
                class="ui-button ui-button-secondary tool-dialog-close"
                aria-label={t("common.close")}
                title={t("common.close")}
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
                  <Show when={scopeFormsLoaded() && scopeForms().length === 0}>
                    <span class="ui-muted">{t("tool.scope.noForms")}</span>
                  </Show>
                  <For each={scopeForms()}>
                    {(form) => {
                      const selected = () => !!scopeDrafts()[form.id];
                      return (
                        <section class="tool-scope-form" data-form-id={form.id}>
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
            <div
              ref={(element) => {
                surfaceRef = element;
              }}
              class="tool-dialog-surface"
              role="group"
              aria-label={t("tool.surface")}
              tabIndex={-1}
              hidden={phase() !== "running"}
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
