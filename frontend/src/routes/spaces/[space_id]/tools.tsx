import { A, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { IconButton } from "~/components/IconButton";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { ResultPagination } from "~/components/ResultPagination";
import { RowList, RowListItem, RowListLink } from "~/components/RowList";
import { ToolDialog } from "~/components/ToolDialog";
import { UiIcon } from "~/components/UiIcon";
import {
  createEntryQueryController,
  type EntryQueryResult,
  previewProjection,
} from "~/lib/entry-query";
import { formatDateTimeLabel } from "~/lib/date-format";
import { t } from "~/lib/i18n";
import { createResource as createRecoverableResource } from "~/lib/recoverable-resource";
import { entryApi, formApi } from "~/lib/ugoite-client";
import {
  spaceEntriesPath,
  spaceEntryPath,
  spaceFormsPath,
} from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";
import {
  toolPackageField,
  type ToolPackageReference,
  toolPackageReference,
} from "~/lib/tool-package";
import type { EntryRevisionContent, Form } from "~/lib/types";

export const route = spaceRoute({ navigation: "tools" });

type ToolForm = Form & { id: string };
type OpenTool = {
  entryId: string;
  revisionId: string;
  formName: string;
  reference: ToolPackageReference;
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
  const [searchParams, setSearchParams] = useSearchParams();
  const spaceId = () => params.space_id || "";
  const [formResource, { refetch: refetchForms }] = createRecoverableResource(
    spaceId,
    async (requestedSpaceId) => ({
      spaceId: requestedSpaceId,
      forms: await formApi.list(requestedSpaceId),
    }),
  );
  const toolForms = createMemo<ToolForm[]>(() => {
    const current = formResource();
    if (!current || current.spaceId !== spaceId()) return [];
    return current.forms.filter(isToolForm)
      .sort((left, right) => left.name.localeCompare(right.name));
  });
  const [selectedFormId, setSelectedFormId] = createSignal("");
  const [draftText, setDraftText] = createSignal(searchParam(searchParams.q));
  const [openTool, setOpenTool] = createSignal<OpenTool>();
  const [openingEntryId, setOpeningEntryId] = createSignal<string>();
  const [openError, setOpenError] = createSignal<string>();
  const selectedForm = createMemo(() =>
    toolForms().find((form) => form.id === selectedFormId())
  );
  const formLoading = createMemo(() =>
    formResource.loading ||
    (formResource() !== undefined && formResource()!.spaceId !== spaceId())
  );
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
  let configuredFormId = "";
  createEffect(() => {
    const currentSpaceId = spaceId();
    if (currentSpaceId === previousSpaceId) return;
    previousSpaceId = currentSpaceId;
    configuredFormId = "";
    controller.cancel();
    setSelectedFormId("");
    setDraftText("");
    setOpenTool(undefined);
    setOpenError(undefined);
    setOpeningEntryId(undefined);
  });

  createEffect(() => {
    if (formLoading() || formResource.error) return;
    const forms = toolForms();
    if (forms.some((form) => form.id === selectedFormId())) return;
    const requestedForm = searchParam(searchParams.form);
    const requested = forms.find((form) =>
      form.name === requestedForm || form.id === requestedForm
    );
    setSelectedFormId((requested ?? forms[0])?.id ?? "");
  });

  createEffect(() => {
    const form = selectedForm();
    if (!form || form.id === configuredFormId) return;
    configuredFormId = form.id;
    const initialText = searchParam(searchParams.q);
    setDraftText(initialText);
    void controller.configure({
      scope: { kind: "form", form_id: form.id },
      ...(initialText ? { text: initialText } : {}),
      filters: [],
      sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
    }, previewProjection());
  });

  const selectForm = (form: ToolForm) => {
    if (form.id === selectedFormId()) return;
    setSelectedFormId(form.id);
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
    controller.setText(text);
  };
  const open = async (entry: EntryQueryResult) => {
    const form = selectedForm();
    if (!form || openingEntryId()) return;
    const requestedSpaceId = spaceId();
    setOpeningEntryId(entry.id);
    setOpenError(undefined);
    try {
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
      setOpeningEntryId(undefined);
    }
  };
  const retryEntries = () => void controller.retry();

  return (
    <div class="mx-auto max-w-6xl toolsPage">
      <h1 class="ui-sr-only">{t("tool.list.title")}</h1>
      <Show when={formLoading() || toolForms().length > 0}>
        <div class="toolsToolbar">
          <Show
            when={toolForms().length > 1}
            fallback={
              <span class="toolsFormName">{selectedForm()?.name ?? ""}</span>
            }
          >
            <label class="toolsFormSelect">
              <span class="ui-sr-only">{t("tool.list.form")}</span>
              <select
                class="ui-input"
                aria-label={t("tool.list.form")}
                value={selectedFormId()}
                onChange={(event) => {
                  const form = toolForms().find((item) =>
                    item.id === event.currentTarget.value
                  );
                  if (form) selectForm(form);
                }}
              >
                <For each={toolForms()}>
                  {(form) => <option value={form.id}>{form.name}</option>}
                </For>
              </select>
            </label>
          </Show>
          <form class="toolsSearch" role="search" onSubmit={submitSearch}>
            <label class="ui-sr-only" for="tool-search">
              {t("tool.list.search")}
            </label>
            <div class="searchBox">
              <UiIcon name="search" />
              <input
                id="tool-search"
                type="search"
                value={draftText()}
                onInput={(event) => setDraftText(event.currentTarget.value)}
              />
            </div>
            <IconButton
              icon="search"
              label={t("tool.list.search")}
              type="submit"
            />
          </form>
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
        <div class="emptyState">
          <UiIcon name="tool" />
          <h2>{t("tool.list.noForms")}</h2>
          <A
            class="ui-button ui-button-primary"
            href={spaceFormsPath(spaceId())}
          >
            <UiIcon name="forms" />
            {t("tool.list.openForms")}
          </A>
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
                  : "tool.list.noTools",
              )}
            </h2>
            <A
              class="ui-button ui-button-primary"
              href={spaceEntriesPath(
                spaceId(),
                `/new?form=${encodeURIComponent(selectedForm()?.name ?? "")}`,
              )}
            >
              <UiIcon name="plus" />
              {t("tool.list.create")}
            </A>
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
                      href={spaceEntryPath(spaceId(), entry.id)}
                      primary={label()}
                      secondary={formatDateTimeLabel(
                        entry.updated_at_micros / 1000,
                      )}
                      chevron
                      title={label()}
                    />
                  }
                  actions={
                    <IconButton
                      icon="play"
                      label={t("tool.list.openNamed", { name: label() })}
                      disabled={!!openingEntryId()}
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
    </div>
  );
}
