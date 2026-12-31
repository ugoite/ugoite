import { A, useNavigate } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { CreateFormDialog, EditFormDialog } from "~/components/create-dialogs";
import { RowList, RowListButton, RowListItem } from "~/components/RowList";
import { FormRowLabel } from "~/components/SourceRowLabels";
import { UiIcon } from "~/components/UiIcon";
import { useEntriesRouteContext } from "~/lib/entries-route-context";
import { t } from "~/lib/i18n";
import { filterCreatableEntryForms } from "~/lib/metadata-forms";
import { formApi } from "~/lib/ugoite-client";
import type { Form, FormCreatePayload } from "~/lib/types";
import { spaceDashboardPath, spaceFormEntriesPath } from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "forms" });

export default function SpaceFormsIndexPane() {
  const ctx = useEntriesRouteContext();
  const navigate = useNavigate();
  const [query, setQuery] = createSignal("");
  const [showFormDialog, setShowFormDialog] = createSignal(false);
  const [editingForm, setEditingForm] = createSignal<Form | null>(null);
  const [showMetadata, setShowMetadata] = createSignal(false);
  const forms = createMemo(() =>
    showMetadata() ? ctx.forms() : filterCreatableEntryForms(ctx.forms())
  );
  const filteredForms = createMemo(() =>
    forms().filter((form) =>
      form.name.toLowerCase().includes(query().trim().toLowerCase())
    )
  );

  const createForm = async (payload: FormCreatePayload) => {
    await formApi.save(ctx.spaceId(), payload);
    setShowFormDialog(false);
    await ctx.refetchForms();
    navigate(spaceFormEntriesPath(ctx.spaceId(), payload.name));
  };
  const updateForm = async (payload: FormCreatePayload) => {
    await formApi.save(ctx.spaceId(), payload);
    setEditingForm(null);
    await ctx.refetchForms();
  };

  return (
    <>
      <Show
        when={!ctx.formsError?.()}
        fallback={
          <div class="settingsMain surface ui-stack-sm">
            <p class="ui-alert ui-alert-error">{t("formsPage.failedLoad")}</p>
            <button
              class="btn"
              type="button"
              onClick={() => ctx.refetchForms()}
            >
              {t("formsPage.retry")}
            </button>
          </div>
        }
      >
        <div class="mx-auto max-w-6xl formsPage">
          <h1 class="ui-sr-only" id="forms-page-title">
            {t("formsPage.heading")}
          </h1>
          <div class="flex flex-wrap items-center justify-end gap-3 entriesHeader">
            <button
              class="ui-button ui-button-primary text-sm"
              type="button"
              aria-label={t("formsPage.newFormAria")}
              onClick={() => setShowFormDialog(true)}
            >
              <UiIcon name="plus" />
            </button>
          </div>

          <div class="mt-6">
            <div class="entriesToolbar" role="search">
              <label class="entriesSearch">
                <span class="ui-sr-only">{t("formsPage.find")}</span>
                <span class="entriesSearchIcon" aria-hidden="true">
                  <UiIcon name="search" />
                </span>
                <input
                  type="search"
                  aria-label={t("formsPage.find")}
                  class="ui-input ui-search-input"
                  placeholder={t("formsPage.searchPlaceholder")}
                  value={query()}
                  onInput={(event) => setQuery(event.currentTarget.value)}
                />
              </label>
              <label class="formVisibilityToggle">
                <span>{t("formsPage.showMetadataShort")}</span>
                <input
                  type="checkbox"
                  aria-label={t("formsPage.showMetadata")}
                  checked={showMetadata()}
                  onChange={(event) =>
                    setShowMetadata(event.currentTarget.checked)}
                />
                <span class="formVisibilityTrack" aria-hidden="true" />
              </label>
            </div>
            <Show when={filteredForms().length === 0}>
              <p class="text-sm ui-muted">
                {forms().length === 0
                  ? t("formsPage.noForms")
                  : t("formsPage.noMatchingForms")}
              </p>
            </Show>
            <RowList
              label={t("formsPage.heading")}
              labelledBy="forms-page-title"
            >
              <For each={filteredForms()}>
                {(form) => (
                  <RowListItem
                    main={
                      <RowListButton
                        onActivate={() =>
                          navigate(
                            spaceFormEntriesPath(ctx.spaceId(), form.name),
                          )}
                        primary={<FormRowLabel name={form.name} />}
                        chevron
                      />
                    }
                    actions={
                      <>
                        <A
                          class="rowListIconButton formRowEdit"
                          href={`${
                            spaceDashboardPath(ctx.spaceId())
                          }?workTargetKind=form&workTargetForm=${
                            encodeURIComponent(form.name)
                          }&workPrompt=`}
                          aria-label={t("work.request")}
                          title={t("work.request")}
                        >
                          <UiIcon name="agent" />
                        </A>
                        <button
                          type="button"
                          class="rowListIconButton formRowEdit"
                          aria-label={t("formsPage.editFormAria", {
                            name: form.name,
                          })}
                          title={t("formsPage.editFormAria", {
                            name: form.name,
                          })}
                          onClick={() => setEditingForm(form)}
                        >
                          <UiIcon name="settings" />
                        </button>
                      </>
                    }
                  />
                )}
              </For>
            </RowList>
          </div>
        </div>
        <CreateFormDialog
          open={showFormDialog()}
          columnTypes={ctx.columnTypes()}
          formNames={ctx.forms().map((form) => form.name)}
          onClose={() => setShowFormDialog(false)}
          onSubmit={createForm}
        />
        <Show when={editingForm()}>
          {(form) => (
            <EditFormDialog
              open={true}
              entryForm={form()}
              columnTypes={ctx.columnTypes()}
              formNames={ctx.forms().map((candidate) => candidate.name)}
              onClose={() => setEditingForm(null)}
              onSubmit={updateForm}
            />
          )}
        </Show>
      </Show>
    </>
  );
}
