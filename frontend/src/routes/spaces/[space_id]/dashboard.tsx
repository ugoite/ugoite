import { A, useNavigate, useParams } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { CreateFormDialog } from "~/components/create-dialogs";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { UiIcon } from "~/components/UiIcon";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";
import { createResource } from "~/lib/recoverable-resource";
import { filterCreatableEntryForms } from "~/lib/metadata-forms";
import { entryApi, formApi } from "~/lib/ugoite-client";
import type { EntryQueryResult } from "~/lib/entry-query";
import type { FormCreatePayload } from "~/lib/types";
import {
  spaceEntriesPath,
  spaceEntryPath,
  spaceToolsPath,
} from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "home" });

const browserWalkthroughUrl = getDocsiteHref(
  "/docs/get-started/quickstart",
  "docs/get-started/quickstart.mdx",
);

export default function SpaceDashboardRoute() {
  const params = useParams<{ space_id: string }>();
  const navigate = useNavigate();
  const spaceId = () => params.space_id;
  const [showFormDialog, setShowFormDialog] = createSignal(false);
  const [forms, { refetch: refetchForms }] = createResource(
    spaceId,
    formApi.list,
  );
  const [columnTypes] = createResource(spaceId, formApi.listTypes);
  const [entryPage, { refetch: refetchEntries }] = createResource(
    spaceId,
    async (requestedSpaceId) => ({
      spaceId: requestedSpaceId,
      page: await entryApi.query(requestedSpaceId, {
        query: {
          scope: { kind: "all" },
          filters: [],
          sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
        },
        projection: { kind: "preview" },
        limit: 5,
      }),
    }),
  );
  const entryForms = createMemo(() => filterCreatableEntryForms(forms() ?? []));
  const formReadiness = createMemo<"loading" | "failed" | "empty" | "ready">(
    () => {
      if (forms.loading) return "loading";
      if (forms.error) return "failed";
      return entryForms().length > 0 ? "ready" : "empty";
    },
  );
  const formsAvailable = () =>
    formReadiness() === "ready" ||
    formReadiness() === "empty";
  const recentState = createMemo<"loading" | "failed" | "ready">(() => {
    if (entryPage.loading) return "loading";
    if (entryPage.error) return "failed";
    return entryPage()?.spaceId === spaceId() ? "ready" : "loading";
  });
  const homeLoadingState = createMemo<"forms" | "entries" | null>(() => {
    if (formReadiness() === "loading") return "forms";
    if (recentState() === "loading") return "entries";
    return null;
  });
  const recentEntries = () => entryPage()?.page.rows ?? [];
  const entryLabel = (entry: EntryQueryResult) =>
    entry.preview?.trim() || t("dashboard.entry");
  const entryFormLabel = (entry: EntryQueryResult) =>
    forms()?.find((form) => form.id === entry.form_id)?.name ??
      t("dashboard.form");
  const isFreshSpace = createMemo(() =>
    recentState() === "ready" && recentEntries().length === 0
  );

  const createForm = async (payload: FormCreatePayload) => {
    await formApi.save(spaceId(), payload);
    setShowFormDialog(false);
    await refetchForms();
  };
  const startNewEntry = () => {
    if (!formsAvailable()) return;
    if (entryForms().length) {
      navigate(spaceEntriesPath(spaceId(), "/new"));
    } else {
      setShowFormDialog(true);
    }
  };

  return (
    <>
      <h1 class="ui-sr-only">{t("dashboard.home")}</h1>
      <div class="homehead justify-end">
        <A class="btn" href={spaceToolsPath(spaceId())}>
          <UiIcon name="tool" />
          {t("tool.list.title")}
        </A>
        <Show
          when={formReadiness() === "empty"}
          fallback={
            <button
              class="btn primary"
              type="button"
              disabled={!formsAvailable()}
              onClick={startNewEntry}
            >
              <UiIcon name="plus" /> {t("dashboard.newEntry")}
            </button>
          }
        >
          <button
            class="btn primary"
            type="button"
            onClick={() => setShowFormDialog(true)}
          >
            <UiIcon name="plus" />
            {t("dashboard.section.createEntry.createFirstForm")}
          </button>
        </Show>
      </div>

      <Show when={forms.error}>
        <section class="surface emptyState" role="alert">
          <p>{t("dashboard.formsLoadFailed")}</p>
          <button class="btn" type="button" onClick={() => void refetchForms()}>
            {t("dashboard.retry")}
          </button>
        </section>
      </Show>

      <Show when={homeLoadingState()}>
        <section
          class={formReadiness() === "loading"
            ? "surface emptyState"
            : "section"}
          aria-live="polite"
          aria-busy="true"
        >
          <LocalBusyIndicator
            label={homeLoadingState() === "forms"
              ? t("dashboard.section.createEntry.loading")
              : t("dashboard.entriesLoading")}
          />
        </section>
      </Show>
      <Show when={recentState() === "failed"}>
        <section class="surface emptyState" role="alert">
          <p>{t("dashboard.entriesLoadFailed")}</p>
          <button
            class="btn"
            type="button"
            onClick={() => void refetchEntries()}
          >
            {t("dashboard.retry")}
          </button>
        </section>
      </Show>
      <Show when={recentState() === "ready" && recentEntries().length > 0}>
        <section class="section">
          <div class="sectionHead">
            <h2>{t("dashboard.recent")}</h2>
          </div>
          <div class="rowStack">
            <For each={recentEntries()}>
              {(entry) => (
                <A
                  class="rowBtn"
                  href={spaceEntryPath(spaceId(), entry.id)}
                >
                  <span class="glyph">
                    <UiIcon name="entry" />
                  </span>
                  <span>
                    <span class="rowTitle">{entryLabel(entry)}</span>
                    <span class="rowMeta">{entryFormLabel(entry)}</span>
                  </span>
                  <span>›</span>
                </A>
              )}
            </For>
          </div>
        </section>
      </Show>
      <Show when={isFreshSpace()}>
        <a
          class="ui-muted text-sm hover:underline"
          href={browserWalkthroughUrl}
          target="_blank"
          rel="noopener"
        >
          {t("dashboard.walkthrough")}
        </a>
      </Show>

      <CreateFormDialog
        open={showFormDialog()}
        columnTypes={columnTypes() ?? []}
        formNames={(forms() ?? []).map((form) => form.name)}
        onClose={() => setShowFormDialog(false)}
        onSubmit={createForm}
      />
    </>
  );
}
