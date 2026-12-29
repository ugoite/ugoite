import { A, useNavigate, useParams } from "@solidjs/router";
import { createMemo, createSignal, For, Show } from "solid-js";
import { CreateFormDialog } from "~/components/create-dialogs";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { RowList, RowListItem, RowListLink } from "~/components/RowList";
import { UiIcon } from "~/components/UiIcon";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";
import { createResource } from "~/lib/recoverable-resource";
import { filterCreatableEntryForms } from "~/lib/metadata-forms";
import { entryApi, formApi, spaceApi } from "~/lib/ugoite-client";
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
  const [space] = createResource(spaceId, async (requestedSpaceId) => ({
    spaceId: requestedSpaceId,
    value: await spaceApi.get(requestedSpaceId),
  }));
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
  const currentSpace = createMemo(() => {
    const loaded = space();
    return loaded?.spaceId === spaceId() ? loaded.value : undefined;
  });
  const spaceBusy = createMemo(() =>
    space.loading || (!space.error && currentSpace() === undefined)
  );
  const spaceName = createMemo(() => {
    const currentName = currentSpace()?.name;
    return currentName?.trim() ? currentName : undefined;
  });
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
      <section class="dashboardHero" aria-busy={spaceBusy()}>
        <div class="dashboardHeroContent">
          <h2
            class="dashboardSpaceName"
            aria-hidden={spaceName() ? undefined : "true"}
          >
            {spaceName() ?? ""}
          </h2>
          <div class="dashboardHeroActions">
            <Show
              when={formReadiness() === "empty"}
              fallback={
                <button
                  class="btn primary dashboardPrimaryAction"
                  type="button"
                  disabled={!formsAvailable()}
                  onClick={startNewEntry}
                >
                  <UiIcon name="plus" /> {t("dashboard.newEntry")}
                </button>
              }
            >
              <button
                class="btn primary dashboardPrimaryAction"
                type="button"
                onClick={() => setShowFormDialog(true)}
              >
                <UiIcon name="plus" />
                {t("dashboard.section.createEntry.createFirstForm")}
              </button>
            </Show>
            <A
              class="btn dashboardToolAction"
              href={spaceToolsPath(spaceId())}
            >
              <UiIcon name="tool" />
              {t("tool.list.title")}
            </A>
          </div>
        </div>
        <div class="dashboardHeroArt" aria-hidden="true">
          <PublicBrandArt />
        </div>
      </section>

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
        <section class="section dashboardRecent">
          <div class="sectionHead">
            <h2 id="dashboard-recent-heading">{t("dashboard.recent")}</h2>
          </div>
          <RowList
            class="dashboardRecentRows"
            label={t("dashboard.recent")}
            labelledBy="dashboard-recent-heading"
          >
            <For each={recentEntries()}>
              {(entry) => (
                <RowListItem
                  main={
                    <RowListLink
                      href={spaceEntryPath(spaceId(), entry.id)}
                      primary={
                        <>
                          <span class="glyph" aria-hidden="true">
                            <UiIcon name="entry" />
                          </span>
                          <span class="dashboardRecentEntryLabel">
                            {entryLabel(entry)}
                          </span>
                        </>
                      }
                      secondary={entryFormLabel(entry)}
                      chevron
                    />
                  }
                />
              )}
            </For>
          </RowList>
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
