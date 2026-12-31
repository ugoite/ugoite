import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { UiIcon } from "~/components/UiIcon";
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { EntryDetailPane } from "~/components/EntryDetailPane";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { filterCreatableEntryForms } from "~/lib/metadata-forms";
import { formApi, spaceApi } from "~/lib/ugoite-client";
import { createResource } from "~/lib/recoverable-resource";
import { t } from "~/lib/i18n";
import {
  spaceDashboardPath,
  spaceEntryPath,
  spaceFormEntriesPath,
  spaceFormsPath,
} from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";
import {
  consumeToolDraftTransfer,
  type ToolDraftTransfer,
} from "~/lib/tool-draft-transfer";

export const route = spaceRoute({ navigation: "forms" });

export default function NewEntryRoute() {
  const params = useParams<{ space_id: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const spaceId = () => params.space_id;
  const [space, { refetch: refetchSpace }] = createResource(
    spaceId,
    spaceApi.get,
  );
  const [forms, { refetch: refetchForms }] = createResource(
    spaceId,
    formApi.list,
  );
  const available = createMemo(() => filterCreatableEntryForms(forms() ?? []));
  const requestedForm = () =>
    typeof searchParams.form === "string" ? searchParams.form : "";
  const hasRequestedForm = () => searchParams.form !== undefined;
  const routeSelectionKey = () =>
    JSON.stringify([spaceId(), searchParams.form]);
  // Entry creation never consults a configured Space default Form. The only
  // explicit preselection is the requested `?form=` parameter; otherwise the
  // editor offers the available Forms without a hidden preference.
  const preselectedForm = createMemo(() => {
    if (hasRequestedForm()) {
      if (!requestedForm()) return undefined;
      return available().find((form) => form.name === requestedForm())?.name;
    }
    return available()[0]?.name;
  });
  const requestedFormExists = createMemo(() =>
    typeof searchParams.form === "string" &&
    forms()?.some((form) => form.name === searchParams.form) === true
  );
  const [selection, setSelection] = createSignal<{
    routeKey: string;
    formName?: string;
  }>();
  const selectedFormName = createMemo(() => {
    const current = selection();
    return current?.routeKey === routeSelectionKey()
      ? current.formName
      : preselectedForm();
  });
  createEffect(() => {
    const routeKey = routeSelectionKey();
    const fallback = preselectedForm();
    const current = selection();
    if (current?.routeKey !== routeKey) {
      setSelection({ routeKey, formName: fallback });
      return;
    }
    if (
      current.formName &&
      !available().some((form) => form.name === current.formName)
    ) {
      setSelection({ routeKey, formName: fallback });
    }
  });
  const selectedForm = createMemo(() =>
    hasRequestedForm() && !preselectedForm()
      ? undefined
      : available().find((form) => form.name === selectedFormName()) ??
        available().find((form) => form.name === preselectedForm())
  );
  const [transferredToolWork, setTransferredToolWork] = createSignal<
    ToolDraftTransfer | undefined
  >();
  let checkedTransferIdentity: string | undefined;
  createEffect(() => {
    if (
      space.loading || forms.loading || space.error || forms.error ||
      !space() ||
      !hasRequestedForm()
    ) return;
    const form = selectedForm();
    if (!form?.id || form.name !== requestedForm()) return;
    const identity = JSON.stringify([
      spaceId(),
      form.id,
      form.name,
      form.version,
    ]);
    if (identity === checkedTransferIdentity) return;
    checkedTransferIdentity = identity;
    const transfer = consumeToolDraftTransfer(spaceId(), form);
    if (transfer) setTransferredToolWork(transfer);
  });
  const returnToForms = () => searchParams.returnTo === "forms";
  const formsHref = () => {
    const formName = selectedFormName() ?? selectedForm()?.name;
    return formName
      ? spaceFormEntriesPath(spaceId(), formName)
      : spaceFormsPath(spaceId());
  };

  return (
    <>
      <Show
        when={!space.loading && !forms.loading}
        fallback={
          <div class="surface emptyState" aria-busy="true">
            {/* Spinner only: label is sr-only for assistive technology. */}
            <LocalBusyIndicator label={t("entryPage.loadingForm")} />
          </div>
        }
      >
        <Show
          when={!space.error && !forms.error}
          fallback={
            <section class="surface emptyState" role="alert">
              <p>{t("entryPage.failedLoad")}</p>
              <button
                class="btn"
                type="button"
                onClick={() => {
                  void refetchSpace();
                  void refetchForms();
                }}
              >
                {t("common.retry")}
              </button>
            </section>
          }
        >
          <Show
            when={selectedForm()}
            fallback={
              <section class="surface emptyState" role="alert">
                <p>
                  {requestedForm() && requestedFormExists()
                    ? t("entryPage.unavailableFormTarget", {
                      form: requestedForm(),
                    })
                    : requestedForm()
                    ? t("entriesPage.unknownFormHint", {
                      form: requestedForm(),
                    })
                    : hasRequestedForm()
                    ? t("entryPage.invalidFormTarget")
                    : t("entryPage.noForms")}
                </p>
                <button
                  class="btn"
                  type="button"
                  onClick={() => navigate(spaceFormsPath(spaceId()))}
                >
                  {t("entryPage.backToForms")}
                </button>
              </section>
            }
          >
            {(form) => (
              <>
                <div class="ui-inline-actions">
                  <A
                    class="ui-button ui-button-text"
                    href={`${
                      spaceDashboardPath(spaceId())
                    }?workTargetKind=entry&workTargetForm=${
                      encodeURIComponent(form().name)
                    }&workPrompt=`}
                  >
                    <UiIcon name="agent" />
                    {t("work.request")}
                  </A>
                </div>
                <EntryDetailPane
                  spaceId={spaceId}
                  forms={available}
                  createForm={() => form()}
                  initialToolPackageWork={transferredToolWork()}
                  onCreateFormChange={(name) =>
                    setSelection({
                      routeKey: routeSelectionKey(),
                      formName: name,
                    })}
                  onDeleted={() =>
                    navigate(
                      returnToForms() ? formsHref() : spaceFormsPath(spaceId()),
                    )}
                  onCreated={({ id: entryId }) => {
                    if (returnToForms()) {
                      navigate(formsHref(), { replace: true });
                      return;
                    }
                    navigate(spaceEntryPath(spaceId(), entryId), {
                      replace: true,
                    });
                  }}
                />
              </>
            )}
          </Show>
        </Show>
      </Show>
    </>
  );
}
