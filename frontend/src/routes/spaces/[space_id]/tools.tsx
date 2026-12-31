import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { CreateFormDialog } from "~/components/create-dialogs";
import { IconButton } from "~/components/IconButton";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { ResultPagination } from "~/components/ResultPagination";
import { RowList, RowListItem, RowListLink } from "~/components/RowList";
import { ToolDraftPickerDialog } from "~/components/ToolDraftPickerDialog";
import { ToolDialog } from "~/components/ToolDialog";
import type { ToolPackageRuntimeInput } from "~/components/ToolDialog";
import { UiIcon } from "~/components/UiIcon";
import { FormTargetSelect } from "~/components/FormTargetSelect";
import {
  createEntryQueryController,
  type EntryQuery,
  type EntryQueryResult,
  previewProjection,
} from "~/lib/entry-query";
import { formatDateTimeLabel } from "~/lib/date-format";
import { t } from "~/lib/i18n";
import { createResource as createRecoverableResource } from "~/lib/recoverable-resource";
import { entryApi, formApi, spaceApi } from "~/lib/ugoite-client";
import {
  spaceDashboardPath,
  spaceEntriesPath,
  spaceEntryPath,
  spaceFormsPath,
} from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";
import {
  discardToolDraftTransfer,
  peekToolDraftTransfer,
  stageToolDraftTransfer,
  type ToolDraftTransfer,
} from "~/lib/tool-draft-transfer";
import {
  toolPackageField,
  type ToolPackageReference,
  toolPackageReference,
} from "~/lib/tool-package";
import type {
  EntryRevisionContent,
  Form,
  FormCreatePayload,
} from "~/lib/types";

export const route = spaceRoute({ navigation: "tools" });

type ToolForm = Form & { id: string };
type OpenTool = {
  entryId: string;
  revisionId: string;
  formName: string;
  reference: ToolPackageReference;
};

type ToolListHistoryState = {
  spaceId: string;
  formId: string;
  text: string;
  cursorStack: (string | undefined)[];
  scrollY: number;
  focusEntryId: string;
};

const readToolListHistoryState = (): ToolListHistoryState | undefined => {
  if (typeof window === "undefined") return undefined;
  const historyState = window.history.state;
  if (!historyState || typeof historyState !== "object") return undefined;
  const state = (historyState as Record<string, unknown>).ugoiteToolsList;
  if (!state || typeof state !== "object") return undefined;
  const value = state as Record<string, unknown>;
  const cursors = value.cursorStack;
  if (
    typeof value.spaceId !== "string" || typeof value.formId !== "string" ||
    typeof value.text !== "string" || !Array.isArray(cursors) ||
    cursors.length === 0 || cursors.length > 200 ||
    cursors[0] !== undefined ||
    !cursors.slice(1).every((cursor) =>
      typeof cursor === "string" && cursor.length > 0
    ) || typeof value.scrollY !== "number" || !Number.isFinite(value.scrollY) ||
    value.scrollY < 0 || typeof value.focusEntryId !== "string"
  ) return undefined;
  return {
    spaceId: value.spaceId,
    formId: value.formId,
    text: value.text,
    cursorStack: cursors as (string | undefined)[],
    scrollY: value.scrollY,
    focusEntryId: value.focusEntryId,
  };
};

const searchParam = (value: string | string[] | undefined): string =>
  typeof value === "string" ? value.trim() : "";

const isToolForm = (form: Form): form is ToolForm => {
  if (!form.id) return false;
  const packageField = toolPackageField(form);
  return !!packageField && packageField[1].type === "string" &&
    packageField[1].required === true;
};

export default function SpaceToolsRoute() {
  const params = useParams<{ space_id: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const spaceId = () => params.space_id || "";
  const [draftPickerOpen, setDraftPickerOpen] = createSignal(false);
  const [draftPickerRestore, setDraftPickerRestore] = createSignal<
    ToolDraftTransfer | undefined
  >();
  const [draftPreview, setDraftPreview] = createSignal<
    ToolPackageRuntimeInput
  >();
  const [draftPreviewOpen, setDraftPreviewOpen] = createSignal(false);
  const [showToolFormDialog, setShowToolFormDialog] = createSignal(false);
  const [columnTypes, setColumnTypes] = createSignal<string[]>([]);
  const [formTypesLoading, setFormTypesLoading] = createSignal(false);
  const [formTypesError, setFormTypesError] = createSignal(false);
  let currentFormTypesSpaceId = spaceId();
  let formTypesRequestGeneration = 0;
  createEffect(() => {
    const currentSpaceId = spaceId();
    if (currentSpaceId === currentFormTypesSpaceId) return;
    currentFormTypesSpaceId = currentSpaceId;
    formTypesRequestGeneration += 1;
    setColumnTypes([]);
    setFormTypesLoading(false);
    setFormTypesError(false);
    setShowToolFormDialog(false);
  });
  const [formResource, {
    refetch: refetchForms,
    mutate: updateFormResource,
  }] = createRecoverableResource(
    spaceId,
    async (requestedSpaceId) => ({
      spaceId: requestedSpaceId,
      forms: await formApi.list(requestedSpaceId),
    }),
  );
  const allForms = createMemo(() => {
    const current = formResource();
    if (!current || current.spaceId !== spaceId()) return [];
    return current.forms;
  });
  const toolForms = createMemo<ToolForm[]>(() =>
    allForms().filter(isToolForm)
      .sort((left, right) => left.name.localeCompare(right.name))
  );
  const [permissionResource] = createRecoverableResource(
    spaceId,
    async (requestedSpaceId) => {
      const members = await spaceApi.listMembers(requestedSpaceId);
      const member = members.find((candidate) =>
        candidate.is_current &&
        candidate.principal.state === "active"
      );
      return {
        spaceId: requestedSpaceId,
        canCreateEntry: member?.actions.includes("create") === true,
      };
    },
  );
  const [draftText, setDraftText] = createSignal(searchParam(searchParams.q));
  const [openTool, setOpenTool] = createSignal<OpenTool>();
  const [openingEntryId, setOpeningEntryId] = createSignal<string>();
  const [openError, setOpenError] = createSignal<string>();
  const [newerEntryId, setNewerEntryId] = createSignal<string>();
  let pendingHistoryRestore = readToolListHistoryState();
  const selectedForm = createMemo(() =>
    searchParams.form === undefined
      ? toolForms()[0]
      : toolForms().find((form) => {
        const requestedForm = searchParam(searchParams.form);
        return form.name === requestedForm || form.id === requestedForm;
      })
  );
  const formLoading = createMemo(() =>
    formResource.loading ||
    (formResource() !== undefined && formResource()!.spaceId !== spaceId())
  );
  const canCreateEntry = createMemo(() => {
    const permission = permissionResource();
    return permission?.spaceId === spaceId() && permission.canCreateEntry;
  });
  const requestToolFormCreation = async () => {
    if (formTypesLoading()) return;
    const requestedSpaceId = spaceId();
    const requestGeneration = ++formTypesRequestGeneration;
    setFormTypesLoading(true);
    setFormTypesError(false);
    try {
      const types = await formApi.listTypes(requestedSpaceId);
      if (
        requestGeneration !== formTypesRequestGeneration ||
        requestedSpaceId !== spaceId()
      ) return;
      setColumnTypes(types);
      setShowToolFormDialog(true);
    } catch {
      if (
        requestGeneration === formTypesRequestGeneration &&
        requestedSpaceId === spaceId()
      ) setFormTypesError(true);
    } finally {
      if (requestGeneration === formTypesRequestGeneration) {
        setFormTypesLoading(false);
      }
    }
  };
  const permissionPending = createMemo(() =>
    permissionResource.loading ||
    (!permissionResource.error && permissionResource()?.spaceId !== spaceId())
  );
  let restoredDraftIdentity: string | undefined;
  createEffect(() => {
    if (formLoading()) return;
    const form = selectedForm();
    if (!form) return;
    const transfer = peekToolDraftTransfer(spaceId(), form);
    if (!transfer) return;
    const identity = JSON.stringify([
      transfer.spaceId,
      transfer.form.id,
      transfer.form.name,
      transfer.form.version,
    ]);
    if (identity === restoredDraftIdentity) return;
    restoredDraftIdentity = identity;
    setDraftPickerRestore(transfer);
    setDraftPickerOpen(true);
  });
  const canContinueDraft = () =>
    !formLoading() && !permissionPending() && !!selectedForm() &&
    canCreateEntry();
  const continueDraftEditing = (work: {
    files: Map<string, Uint8Array>;
    entrypoint: string;
  }) => {
    const form = selectedForm();
    if (!form || !canContinueDraft()) throw new Error("Tool Form unavailable");
    if (!stageToolDraftTransfer(spaceId(), form, work.files, work.entrypoint)) {
      throw new Error("Tool draft transfer unavailable");
    }
    navigate(
      spaceEntriesPath(
        spaceId(),
        `/new?form=${encodeURIComponent(form.name)}`,
      ),
    );
  };
  const controller = createEntryQueryController(
    spaceId,
    {
      scope: { kind: "form", form_id: "" },
      filters: [],
      sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
    },
    previewProjection(),
    20,
  );

  let previousSpaceId = spaceId();
  let configuredRequestKey = "";
  let searchInput: HTMLInputElement | undefined;
  createEffect(() => {
    const currentSpaceId = spaceId();
    if (currentSpaceId === previousSpaceId) return;
    previousSpaceId = currentSpaceId;
    configuredRequestKey = "";
    pendingHistoryRestore = undefined;
    controller.cancel();
    setDraftText("");
    setOpenTool(undefined);
    setOpenError(undefined);
    setNewerEntryId(undefined);
    setOpeningEntryId(undefined);
  });

  createEffect(() => {
    const form = selectedForm();
    const initialText = searchParam(searchParams.q);
    const requestKey = JSON.stringify([form?.id ?? "", initialText]);
    if (requestKey === configuredRequestKey) return;
    configuredRequestKey = requestKey;
    setDraftText(initialText);
    setOpenError(undefined);
    setNewerEntryId(undefined);
    if (!form) {
      controller.cancel();
      return;
    }
    const query: EntryQuery = {
      scope: { kind: "form", form_id: form.id },
      ...(initialText ? { text: initialText } : {}),
      filters: [],
      sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
    };
    const restored = pendingHistoryRestore;
    pendingHistoryRestore = undefined;
    if (
      restored?.spaceId === spaceId() && restored.formId === form.id &&
      restored.text === initialText
    ) {
      void controller.restore(query, previewProjection(), restored.cursorStack)
        .then(() => {
          if (typeof window === "undefined") return;
          requestAnimationFrame(() => {
            window.scrollTo(0, restored.scrollY);
            const focusedRow = document.getElementById(
              `tools-entry-${restored.focusEntryId}`,
            );
            if (focusedRow instanceof HTMLElement) {
              focusedRow.focus({ preventScroll: true });
            } else {
              document.getElementById("tool-search")?.focus({
                preventScroll: true,
              });
            }
          });
        });
      return;
    }
    void controller.configure(query, previewProjection());
  });

  const selectForm = (form: ToolForm) => {
    if (form.id === selectedForm()?.id && !searchParam(searchParams.q)) return;
    setDraftText("");
    setSearchParams({ form: form.name, q: undefined });
  };
  const submitSearch = (event: SubmitEvent) => {
    event.preventDefault();
    const form = selectedForm();
    if (!form) return;
    const text = draftText().trim();
    setDraftText(text);
    setSearchParams({ form: form.name, q: text || undefined });
  };
  const clearSearch = () => {
    const form = selectedForm();
    if (!form) return;
    setDraftText("");
    setSearchParams({ form: form.name, q: undefined });
    searchInput?.focus({ preventScroll: true });
  };
  const open = async (entry: EntryQueryResult) => {
    const form = selectedForm();
    if (!form || openingEntryId()) return;
    const requestedSpaceId = spaceId();
    setOpeningEntryId(entry.id);
    setOpenError(undefined);
    setNewerEntryId(undefined);
    try {
      const currentEntry = await entryApi.get(requestedSpaceId, entry.id);
      if (requestedSpaceId !== spaceId()) return;
      if (currentEntry.revision_id !== entry.revision_id) {
        setNewerEntryId(entry.id);
        return;
      }
      const revision: EntryRevisionContent = await entryApi.getRevision(
        requestedSpaceId,
        entry.id,
        entry.revision_id,
      );
      if (requestedSpaceId !== spaceId()) return;
      const reference = toolPackageReference(revision);
      if (!reference || reference.formId !== form.id) {
        setOpenError(t("tool.list.invalid"));
        return;
      }
      setOpenTool({
        entryId: entry.id,
        revisionId: revision.revision_id,
        formName: revision.form_definition?.name ?? form.name,
        reference,
      });
    } catch {
      if (requestedSpaceId === spaceId()) {
        setOpenError(t("tool.list.openError"));
      }
    } finally {
      if (requestedSpaceId === spaceId() && openingEntryId() === entry.id) {
        setOpeningEntryId(undefined);
      }
    }
  };
  const retryEntries = () => void controller.retry();
  const refreshEntries = () => {
    setNewerEntryId(undefined);
    void controller.invalidate();
  };
  const createToolForm = async (payload: FormCreatePayload) => {
    const requestedSpaceId = spaceId();
    const currentForms = await formApi.list(requestedSpaceId);
    if (requestedSpaceId !== spaceId()) return;
    updateFormResource({ spaceId: requestedSpaceId, forms: currentForms });
    if (currentForms.some((form) => form.name === payload.name)) {
      throw new Error(t("tool.list.formNameConflict"));
    }
    const created = await formApi.create(requestedSpaceId, payload);
    if (requestedSpaceId !== spaceId()) return;
    setShowToolFormDialog(false);
    navigate(
      spaceEntriesPath(
        requestedSpaceId,
        `/new?form=${encodeURIComponent(created.name)}`,
      ),
    );
  };
  const invalidFormSelection = () =>
    searchParams.form !== undefined && !selectedForm() && !formLoading() &&
    !formResource.error && toolForms().length > 0;
  const rememberEntryNavigation = (
    event: MouseEvent,
    entryId: string,
  ) => {
    if (
      typeof window === "undefined" || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey ||
      event.altKey
    ) return;
    const form = selectedForm();
    if (!form) return;
    const currentState = window.history.state &&
        typeof window.history.state === "object" &&
        !Array.isArray(window.history.state)
      ? window.history.state as Record<string, unknown>
      : {};
    window.history.replaceState({
      ...currentState,
      ugoiteToolsList: {
        spaceId: spaceId(),
        formId: form.id,
        text: controller.query().text ?? "",
        cursorStack: controller.cursorStack(),
        scrollY: window.scrollY,
        focusEntryId: entryId,
      } satisfies ToolListHistoryState,
    }, "");
  };

  return (
    <div class="mx-auto max-w-6xl toolsPage">
      <h1 class="ui-sr-only">{t("tool.list.title")}</h1>
      <div class="toolsBrandPanel" aria-hidden="true">
        <span class="toolsBrandOrbit toolsBrandOrbitPrimary" />
        <span class="toolsBrandOrbit toolsBrandOrbitSecondary" />
        <span class="toolsBrandMark">
          <img src="/brand/ugoite-mark.svg" alt="" />
        </span>
        <span class="toolsBrandTool">
          <UiIcon name="tool" />
        </span>
      </div>
      <div class="toolDraftActionRow">
        <button
          class="ui-button ui-button-tonal"
          type="button"
          onClick={() => setDraftPickerOpen(true)}
        >
          <UiIcon name="play" />
          {t("toolDraft.tryDraft")}
        </button>
        <Show when={canCreateEntry()}>
          <A
            class="ui-button ui-button-text"
            href={`${
              spaceDashboardPath(spaceId())
            }?workTargetKind=tool&workPrompt=`}
          >
            <UiIcon name="agent" />
            {t("work.request")}
          </A>
        </Show>
      </div>
      <Show when={formLoading() || toolForms().length > 0}>
        <div class="toolsToolbar">
          <Show
            when={toolForms().length > 1 || invalidFormSelection()}
            fallback={
              <span class="toolsFormName">{selectedForm()?.name ?? ""}</span>
            }
          >
            <FormTargetSelect
              label={t("tool.list.form")}
              value={selectedForm()?.name ?? ""}
              options={toolForms().map((form) => form.name)}
              placeholder={t("tool.list.chooseForm")}
              inputClass="ui-input toolsFormSelect"
              onChange={(name) => {
                const form = toolForms().find((item) => item.name === name);
                if (form) selectForm(form);
              }}
            />
          </Show>
          <form class="toolsSearch" role="search" onSubmit={submitSearch}>
            <label class="ui-sr-only" for="tool-search">
              {t("tool.list.search")}
            </label>
            <div class="searchBox">
              <UiIcon name="search" />
              <input
                id="tool-search"
                ref={searchInput}
                type="search"
                disabled={!selectedForm()}
                value={draftText()}
                onInput={(event) => setDraftText(event.currentTarget.value)}
              />
            </div>
            <IconButton
              icon="search"
              label={t("tool.list.search")}
              disabled={!selectedForm()}
              type="submit"
            />
          </form>
        </div>
      </Show>

      <Show when={invalidFormSelection()}>
        <div class="toolsUpdateNotice" role="status">
          <UiIcon name="info" />
          <span>{t("tool.list.chooseForm")}</span>
        </div>
      </Show>

      <Show when={formLoading()}>
        <div class="section" aria-live="polite" aria-busy="true">
          <LocalBusyIndicator label={t("tool.list.loading")} />
        </div>
      </Show>
      <Show when={formResource.error}>
        <div class="emptyState" role="alert">
          <p class="ui-alert ui-alert-error">{t("tool.list.loadError")}</p>
          <button
            class="ui-button ui-button-secondary"
            type="button"
            onClick={() => void refetchForms()}
          >
            <UiIcon name="refresh" />
            {t("common.retry")}
          </button>
        </div>
      </Show>
      <Show when={!formLoading() && !formResource.error && !toolForms().length}>
        <div class="emptyState toolFirstRunState">
          <UiIcon name="tool" />
          <h2>{t("tool.list.noForms")}</h2>
          <div class="toolFirstRunActions">
            <Show when={canCreateEntry()}>
              <Show when={formTypesLoading()}>
                <span aria-live="polite" aria-busy="true">
                  <LocalBusyIndicator label={t("tool.list.formTypesLoading")} />
                </span>
              </Show>
              <Show when={formTypesError()}>
                <div class="toolFirstRunTypeError" role="alert">
                  <span>{t("tool.list.formTypesError")}</span>
                  <button
                    class="ui-button ui-button-secondary"
                    type="button"
                    onClick={() => void requestToolFormCreation()}
                  >
                    <UiIcon name="refresh" />
                    {t("common.retry")}
                  </button>
                </div>
              </Show>
              <Show when={!formTypesLoading() && !formTypesError()}>
                <button
                  class="ui-button ui-button-primary"
                  type="button"
                  onClick={() => void requestToolFormCreation()}
                >
                  <UiIcon name="plus" />
                  {t("tool.list.createForm")}
                </button>
              </Show>
            </Show>
            <A
              class="ui-button ui-button-secondary"
              href={spaceFormsPath(spaceId())}
            >
              <UiIcon name="forms" />
              {t("tool.list.openForms")}
            </A>
          </div>
        </div>
      </Show>
      <Show when={selectedForm() && !formResource.error}>
        <Show when={controller.loading() && !controller.rows().length}>
          <div class="section" aria-live="polite" aria-busy="true">
            <LocalBusyIndicator label={t("tool.list.loading")} />
          </div>
        </Show>
        <Show when={controller.error()}>
          <div class="emptyState" role="alert">
            <p class="ui-alert ui-alert-error">{t("tool.list.entriesError")}</p>
            <button
              class="ui-button ui-button-secondary"
              type="button"
              onClick={retryEntries}
            >
              <UiIcon name="refresh" />
              {t("common.retry")}
            </button>
          </div>
        </Show>
        <Show
          when={!controller.loading() && !controller.error() &&
            !controller.rows().length}
        >
          <div class="emptyState">
            <UiIcon name="tool" />
            <h2>
              {t(
                controller.query().text
                  ? "tool.list.noMatches"
                  : canCreateEntry() || permissionPending()
                  ? "tool.list.noTools"
                  : "tool.list.noAccessibleTools",
              )}
            </h2>
            <Show
              when={controller.query().text}
              fallback={
                <Show when={canCreateEntry()}>
                  <A
                    class="ui-button ui-button-primary"
                    href={spaceEntriesPath(
                      spaceId(),
                      `/new?form=${
                        encodeURIComponent(selectedForm()?.name ?? "")
                      }`,
                    )}
                  >
                    <UiIcon name="plus" />
                    {t("tool.list.create")}
                  </A>
                </Show>
              }
            >
              <button
                class="ui-button ui-button-tonal"
                type="button"
                onClick={clearSearch}
              >
                <UiIcon name="close" />
                {t("searchPage.clearSearch")}
              </button>
            </Show>
          </div>
        </Show>
        <Show when={newerEntryId()}>
          <div class="toolsUpdateNotice" role="status">
            <UiIcon name="refresh" />
            <span>{t("tool.list.newerRevision")}</span>
            <button
              class="ui-button ui-button-tonal"
              type="button"
              onClick={refreshEntries}
            >
              <UiIcon name="refresh" />
              {t("tool.list.refresh")}
            </button>
          </div>
        </Show>
        <RowList label={t("tool.list.title")}>
          <For each={controller.rows()}>
            {(entry) => {
              const label = createMemo(() =>
                entry.preview?.trim() || t("dashboard.entry")
              );
              return (
                <RowListItem
                  main={
                    <RowListLink
                      id={`tools-entry-${entry.id}`}
                      href={spaceEntryPath(spaceId(), entry.id)}
                      primary={label()}
                      secondary={formatDateTimeLabel(
                        entry.updated_at_micros / 1000,
                      )}
                      chevron
                      title={label()}
                      onClick={(event) =>
                        rememberEntryNavigation(event, entry.id)}
                    />
                  }
                  actions={
                    <IconButton
                      icon="play"
                      label={t("tool.list.openNamed", { name: label() })}
                      disabled={!!openingEntryId()}
                      busy={openingEntryId() === entry.id}
                      onClick={() => void open(entry)}
                    />
                  }
                />
              );
            }}
          </For>
        </RowList>
        <Show when={openError()}>
          <p class="ui-alert ui-alert-error" role="alert">{openError()}</p>
        </Show>
        <ResultPagination
          canPrevious={controller.canGoPrevious()}
          canNext={controller.hasMore()}
          busy={controller.loading()}
          previousLabel={t("common.previous")}
          nextLabel={t("common.next")}
          ariaLabel={t("tool.list.pagination")}
          onPrevious={() => void controller.previous()}
          onNext={() => void controller.next()}
        />
      </Show>
      <Show when={openTool()}>
        {(active) => (
          <ToolDialog
            open
            spaceId={spaceId()}
            entryId={active().entryId}
            revisionId={active().revisionId}
            toolName={active().formName}
            packageReference={active().reference}
            onClose={() => setOpenTool(undefined)}
          />
        )}
      </Show>
      <CreateFormDialog
        open={showToolFormDialog()}
        initialPreset="tool"
        columnTypes={columnTypes()}
        formNames={allForms().map((form) => form.name)}
        onClose={() => setShowToolFormDialog(false)}
        onSubmit={createToolForm}
      />
      <ToolDraftPickerDialog
        open={draftPickerOpen()}
        onClose={() => {
          const form = selectedForm();
          if (form) discardToolDraftTransfer(spaceId(), form);
          setDraftPickerRestore(undefined);
          setDraftPickerOpen(false);
        }}
        canContinueEditing={canContinueDraft()}
        onContinueEditing={continueDraftEditing}
        restoreWork={() => draftPickerRestore()}
        onPreview={(preview) => {
          setDraftPreview(preview);
          setDraftPreviewOpen(true);
        }}
      />
      <Show when={draftPreviewOpen() && draftPreview()}>
        {(preview) => (
          <ToolDialog
            open
            spaceId={spaceId()}
            entryId="tool-draft-preview"
            revisionId="tool-draft-preview"
            toolName={t("toolDraft.title")}
            workPreview={preview()}
            draftPreview
            autoStart
            readOnly
            onClose={() => setDraftPreviewOpen(false)}
          />
        )}
      </Show>
    </div>
  );
}
