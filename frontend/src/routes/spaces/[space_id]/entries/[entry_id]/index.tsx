import { useNavigate, useParams } from "@solidjs/router";
import { Show } from "solid-js";
import { EntryDetailPane } from "~/components/EntryDetailPane";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { t } from "~/lib/i18n";
import { createResource } from "~/lib/recoverable-resource";
import { formApi } from "~/lib/ugoite-client";
import { spaceFormsPath } from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "forms" });

export default function SpaceEntryDetailRoute() {
  const navigate = useNavigate();
  const params = useParams<{ space_id: string; entry_id: string }>();
  const spaceId = () => params.space_id || "";
  // SolidJS router already decodes URL parameters
  const entryId = () => params.entry_id ?? "";
  const [metadata, { refetch: refetchForms }] = createResource(
    () => spaceId() || null,
    async (id) => {
      if (!id) return [];
      const forms = await formApi.list(id);
      // Match the other Form-backed routes: the filesystem catalog initializes
      // lazily, so load its types in sequence before mounting the Entry pane.
      await formApi.listTypes(id);
      return forms;
    },
  );
  const forms = () => metadata.error ? [] : metadata() ?? [];

  return (
    <>
      <div class="mx-auto max-w-6xl">
        <Show
          when={!metadata.loading && !metadata.error}
          fallback={
            <div class="ui-entry-page" aria-busy="true">
              <Show
                when={metadata.error}
                fallback={
                  <div class="ui-card text-center">
                    <LocalBusyIndicator label={t("entryDetail.loading")} />
                  </div>
                }
              >
                <div class="ui-card text-center space-y-3">
                  <p class="ui-alert ui-alert-error">
                    {t("formsPage.failedLoad")}
                  </p>
                  <button
                    type="button"
                    class="ui-button ui-button-secondary"
                    onClick={() => void refetchForms()}
                  >
                    {t("formsPage.retry")}
                  </button>
                </div>
              </Show>
            </div>
          }
        >
          <EntryDetailPane
            spaceId={spaceId}
            entryId={entryId}
            forms={forms}
            onDeleted={() => {
              navigate(spaceFormsPath(spaceId()), { replace: true });
            }}
          />
        </Show>
      </div>
    </>
  );
}
