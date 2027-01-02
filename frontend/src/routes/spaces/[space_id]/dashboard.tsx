import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { type WorkInitialTarget, WorkPanel } from "~/components/work/WorkPanel";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { CreateFormDialog } from "~/components/create-dialogs";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { useSpaceShellContext } from "~/components/space-shell-context";
import { UiIcon } from "~/components/UiIcon";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t, type TranslationKey } from "~/lib/i18n";
import { createResource } from "~/lib/recoverable-resource";
import { filterCreatableEntryForms } from "~/lib/metadata-forms";
import { spaceUid } from "~/lib/space-list";
import { entryApi, formApi } from "~/lib/ugoite-client";
import type { EntryQueryResult } from "~/lib/entry-query";
import type { FormCreatePayload } from "~/lib/types";
import {
  spaceEntriesPath,
  spaceEntryPath,
  spaceSettingsPath,
  spaceToolsPath,
} from "~/lib/space-path";
import {
  loadWorkConnection,
  workConnectionApiKey,
  workConnectionLease,
  workConnectionProfile,
  workConnectionState,
} from "~/lib/work/connection-store";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "home" });

const browserWalkthroughUrl = getDocsiteHref(
  "/docs/get-started/quickstart",
  "docs/get-started/quickstart.mdx",
);

export default function SpaceDashboardRoute() {
  const params = useParams<{ space_id: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const spaceShell = useSpaceShellContext();
  const spaceId = () => params.space_id;
  // Scoped Work entry points (entry/form/tool screens) hand their
  // target over through the query string; consume it once and clear
  // it so a refresh does not re-seed the composer.
  const workSearchParam = (name: string): string => {
    const value = searchParams[name];
    return typeof value === "string" ? value : "";
  };
  const initialWorkPrompt = workSearchParam("workPrompt");
  const initialWorkTarget = ((): WorkInitialTarget | undefined => {
    const kind = workSearchParam("workTargetKind");
    if (kind !== "entry" && kind !== "form" && kind !== "tool") {
      return undefined;
    }
    return {
      kind,
      formName: workSearchParam("workTargetForm") || undefined,
      entryId: workSearchParam("workTargetEntry") || undefined,
    };
  })();
  // A scoped request that arrives while the connection is not ready is
  // kept in session storage (never the URL) and handed to the composer
  // once the connection is ready.
  const handoffKey = `ugoite-work-handoff:${spaceId()}`;
  const readHandoff = (): {
    prompt?: string;
    target?: WorkInitialTarget;
  } => {
    try {
      const raw = sessionStorage.getItem(handoffKey);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as {
        prompt?: string;
        target?: WorkInitialTarget;
      };
      return {
        prompt: typeof parsed.prompt === "string" ? parsed.prompt : undefined,
        target: parsed.target,
      };
    } catch {
      return {};
    }
  };
  if (initialWorkPrompt || initialWorkTarget) {
    try {
      sessionStorage.setItem(
        handoffKey,
        JSON.stringify({
          prompt: initialWorkPrompt || undefined,
          target: initialWorkTarget,
        }),
      );
    } catch {
      // The URL-consumed values below still seed this mount.
    }
  }
  const storedHandoff = readHandoff();
  const effectiveWorkPrompt = initialWorkPrompt || storedHandoff.prompt || "";
  const effectiveWorkTarget = initialWorkTarget ?? storedHandoff.target;
  createEffect(() => {
    void loadWorkConnection();
  });
  createEffect(() => {
    if (workConnectionState().kind === "ready") {
      try {
        sessionStorage.removeItem(handoffKey);
      } catch {
        // Session storage is best-effort only.
      }
    }
  });
  createEffect(() => {
    if (
      searchParams.workPrompt !== undefined ||
      searchParams.workTargetKind !== undefined ||
      searchParams.workTargetForm !== undefined ||
      searchParams.workTargetEntry !== undefined
    ) {
      setSearchParams({
        workPrompt: undefined,
        workTargetKind: undefined,
        workTargetForm: undefined,
        workTargetEntry: undefined,
      }, { replace: true });
    }
  });
  const spaceName = createMemo(() => {
    const match = (spaceShell?.spaces?.() ?? []).find((space) =>
      spaceUid(space) === spaceId()
    );
    return match?.name?.trim() || t("common.space");
  });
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

  const connectionErrorKeys: Record<string, TranslationKey> = {
    authentication: "work.connection.error.authentication",
    endpoint_or_model: "work.connection.error.endpoint_or_model",
    limited: "work.connection.error.limited",
    provider: "work.connection.error.provider",
    network: "work.connection.error.network",
    incompatible: "work.connection.error.incompatible",
    settings_unavailable: "work.connection.error.settings_unavailable",
  };
  const workSettingsHref = () => spaceSettingsPath(spaceId(), "?section=work");
  const connectionFallback = () => {
    const current = workConnectionState();
    if (current.kind === "loading" || current.kind === "checking") {
      return (
        <section class="surface emptyState" aria-busy="true">
          <LocalBusyIndicator label={t("work.connection.checking")} />
        </section>
      );
    }
    if (current.kind === "off") return <></>;
    if (current.kind === "unconfigured") {
      return (
        <section class="surface emptyState" role="alert">
          <UiIcon name="warning" />
          <h2>{t("work.connection.notConfigured")}</h2>
          <A class="ui-button ui-button-primary" href={workSettingsHref()}>
            {t("work.connection.configure")}
          </A>
        </section>
      );
    }
    if (current.kind === "error") {
      return (
        <section class="surface emptyState" role="alert">
          <UiIcon name="warning" />
          <h2>{t("work.connection.checkFailed")}</h2>
          <p>
            {t(
              connectionErrorKeys[current.reason] ??
                "work.connection.error.provider",
            )}
          </p>
          <Show
            when={current.reason === "settings_unavailable"}
            fallback={
              <A class="ui-button ui-button-primary" href={workSettingsHref()}>
                {t("work.connection.review")}
              </A>
            }
          >
            <button
              class="btn"
              type="button"
              onClick={() => void loadWorkConnection()}
            >
              <UiIcon name="refresh" />
              {t("dashboard.retry")}
            </button>
          </Show>
        </section>
      );
    }
    return <></>;
  };

  return (
    <>
      <h1 class="ui-sr-only">{t("dashboard.home")}</h1>
      <div class="dashboardPage">
        <section class="dashboardHero" aria-labelledby="dashboard-space-name">
          <div class="dashboardHeroContent">
            <h2 id="dashboard-space-name" class="dashboardHeroName">
              {spaceName()}
            </h2>
            <div
              class="dashboardHeroActions"
              classList={{
                "dashboardHeroActions--first-form": formReadiness() === "empty",
              }}
            >
              <Show
                when={formReadiness() === "empty"}
                fallback={
                  <button
                    class="ui-button ui-button-primary dashboardHeroAction"
                    type="button"
                    disabled={!formsAvailable()}
                    onClick={startNewEntry}
                  >
                    <UiIcon name="plus" />
                    <span class="dashboardHeroActionLabel">
                      {t("dashboard.newEntry")}
                    </span>
                  </button>
                }
              >
                <button
                  class="ui-button ui-button-primary dashboardHeroAction"
                  type="button"
                  onClick={() => setShowFormDialog(true)}
                >
                  <UiIcon name="plus" />
                  <span class="dashboardHeroActionLabel">
                    {t("dashboard.section.createEntry.createFirstForm")}
                  </span>
                </button>
              </Show>
              <A
                class="ui-button dashboardHeroAction dashboardToolsAction"
                href={spaceToolsPath(spaceId())}
                aria-label={t("tool.list.title")}
                title={t("tool.list.title")}
              >
                <UiIcon name="tool" />
                <span class="dashboardHeroActionLabel dashboardToolsLabel">
                  {t("tool.list.title")}
                </span>
              </A>
            </div>
          </div>
          <PublicBrandArt />
        </section>

        <Show
          when={workConnectionState().kind === "ready"}
          fallback={connectionFallback()}
        >
          <WorkPanel
            spaceId={spaceId()}
            initialPrompt={effectiveWorkPrompt || undefined}
            initialTarget={effectiveWorkTarget}
            connection={{
              apiKey: () => workConnectionApiKey(),
              baseUrl: () => workConnectionProfile()?.base_url,
              modelId: () => workConnectionProfile()?.model_id,
              lease: () => workConnectionLease(),
            }}
          />
        </Show>

        <Show when={forms.error}>
          <section class="surface emptyState" role="alert">
            <p>{t("dashboard.formsLoadFailed")}</p>
            <button
              class="btn"
              type="button"
              onClick={() => void refetchForms()}
            >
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
          <section
            class="dashboardRecent"
            aria-labelledby="dashboard-recent-heading"
          >
            <h2 id="dashboard-recent-heading" class="dashboardRecentHeading">
              {t("dashboard.recent")}
            </h2>
            <ul class="dashboardRecentList">
              <For each={recentEntries()}>
                {(entry) => (
                  <li>
                    <A
                      class="dashboardRecentLink"
                      href={spaceEntryPath(spaceId(), entry.id)}
                    >
                      <span class="dashboardRecentIcon">
                        <UiIcon name="entry" />
                      </span>
                      <span class="dashboardRecentCopy">
                        <span class="dashboardRecentTitle">
                          {entryLabel(entry)}
                        </span>
                        <span class="dashboardRecentMeta">
                          {entryFormLabel(entry)}
                        </span>
                      </span>
                      <UiIcon
                        class="dashboardRecentChevron"
                        name="chevron-right"
                      />
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
        <Show when={isFreshSpace()}>
          <a
            class="dashboardWalkthrough ui-muted text-sm hover:underline"
            href={browserWalkthroughUrl}
            target="_blank"
            rel="noopener"
          >
            {t("dashboard.walkthrough")}
          </a>
        </Show>
      </div>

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
