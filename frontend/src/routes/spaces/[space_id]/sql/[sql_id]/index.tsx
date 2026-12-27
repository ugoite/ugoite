import { A, useNavigate, useParams } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  Show,
  Switch,
} from "solid-js";
import { ActionIconBar } from "~/components/ActionIconBar";
import { BackLink } from "~/components/BackLink";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { PageHeader } from "~/components/PageHeader";
import { SQLWorkspace } from "~/components/SQLWorkspace";
import { SqlArgumentDefinitionsEditor } from "~/components/SqlArgumentDefinitionsEditor";
import { formatDateLabel } from "~/lib/date-format";
import {
  applySqlVariableDefaultDrafts,
  buildSqlSchema,
  normalizeSqlVariables,
  type SqlVariableDefaultDraft,
} from "~/lib/sql";
import {
  createSqlEditorSession,
  createSqlWorkspaceController,
  normalizeSqlWorkspaceVariables,
} from "~/lib/sql-workspace";
import {
  replaceSqlFormBindingGuard,
  retainReferencedSqlFormBindingGuards,
} from "~/lib/form-binding-guards";
import {
  formApi,
  renameSqlDocumentParameter,
  sqlApi,
} from "~/lib/ugoite-client";
import { createResource } from "~/lib/recoverable-resource";
import { t } from "~/lib/i18n";
import { displaySqlName } from "~/lib/sql-metadata";
import { formatUserFacingError } from "~/lib/user-facing-error";
import { spaceRoute } from "~/lib/space-shell-route";
import type { Form, SqlFormBinding, SqlVariable } from "~/lib/types";

export const route = spaceRoute({
  navigation: "search",
});

function selectSavedSqlPreviewRevision(input: {
  id: string;
  revisionId: string;
  sql: string;
  storedSql: string;
  variables: readonly SqlVariable[];
  storedVariables: readonly SqlVariable[];
}) {
  const types = (variables: readonly SqlVariable[]) =>
    variables.map(({ name, type }) => ({ name, type }));
  if (
    input.sql !== input.storedSql ||
    JSON.stringify(types(input.variables)) !==
      JSON.stringify(types(input.storedVariables))
  ) return undefined;
  return { id: input.id, revisionId: input.revisionId };
}

export default function SpaceSqlDetailRoute() {
  const params = useParams<{ space_id: string; sql_id: string }>();
  const navigate = useNavigate();
  const spaceId = () => params.space_id;
  const sqlId = () => params.sql_id;
  const editorSession = createSqlEditorSession();
  const routeIdentity = () => JSON.stringify([spaceId(), sqlId()]);
  editorSession.activate(routeIdentity());
  const [entryResource] = createResource(routeIdentity, async (identity) => {
    const [entrySpaceId, entrySqlId] = JSON.parse(identity) as [string, string];
    const result = await sqlApi.get(entrySpaceId, entrySqlId);
    return { identity, value: result };
  });
  const currentEntry = () => {
    const loaded = entryResource();
    return loaded?.identity === routeIdentity() ? loaded.value : undefined;
  };
  const [forms] = createResource(
    spaceId,
    (entrySpaceId) => formApi.list(entrySpaceId),
  );
  const [queryName, setQueryName] = createSignal("");
  const [sqlInput, setSqlInput] = createSignal("");
  const [savedName, setSavedName] = createSignal("");
  const [savedSql, setSavedSql] = createSignal("");
  const [savedVariables, setSavedVariables] = createSignal<SqlVariable[]>([]);
  const [defaultDrafts, setDefaultDrafts] = createSignal<
    Record<string, SqlVariableDefaultDraft>
  >({});
  const [formBindingGuards, setFormBindingGuards] = createSignal<
    SqlFormBinding[]
  >([]);
  const [normalized, setNormalized] = createSignal({
    sql: "",
    variables: [] as SqlVariable[],
  });
  const [normalizationPending, setNormalizationPending] = createSignal(true);
  const [formGuardPruningPending, setFormGuardPruningPending] = createSignal(
    false,
  );
  const [routeGeneration, setRouteGeneration] = createSignal(0);
  const [undeclaredArgument, setUndeclaredArgument] = createSignal<
    string | null
  >(null);
  const [revisionVariables, setRevisionVariables] = createSignal<SqlVariable[]>(
    [],
  );
  const [revisionId, setRevisionId] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<"save" | "delete" | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = createSignal(false);

  createEffect(() => {
    if (!editorSession.activate(routeIdentity())) return;
    setNormalizationPending(true);
    setFormGuardPruningPending(false);
    setNormalized({ sql: "", variables: [] });
    setUndeclaredArgument(null);
    setQueryName("");
    setSqlInput("");
    setSavedName("");
    setSavedSql("");
    setSavedVariables([]);
    setDefaultDrafts({});
    setFormBindingGuards([]);
    setRevisionVariables([]);
    setRevisionId(null);
    setBusy(null);
    setActionError(null);
    setDeleteConfirmOpen(false);
    setRouteGeneration((generation) => generation + 1);
  });

  createEffect(() => {
    const current = currentEntry();
    if (!current) return;
    setQueryName(current.name ?? "");
    setSqlInput(current.sql);
    setSavedName(current.name ?? "");
    setSavedSql(current.sql);
    const declared = current.variables ?? [];
    setSavedVariables([...declared]);
    setDefaultDrafts({});
    setRevisionVariables([...declared]);
    setRevisionId(current.revision_id);
    setFormBindingGuards(current.metadata?.formBindings ?? []);
  });

  createEffect(() => {
    routeGeneration();
    const current = currentEntry();
    if (!current) {
      setNormalizationPending(true);
      return;
    }
    const source = sqlInput();
    const existing = savedVariables();
    const operation = editorSession.begin("normalize");
    setNormalizationPending(true);
    setNormalized({ sql: "", variables: [] });
    setUndeclaredArgument(null);
    void normalizeSqlWorkspaceVariables(source, existing).then((result) => {
      if (!editorSession.isCurrent(operation)) return;
      setNormalized({ sql: result.sql, variables: result.variables });
      const declared = new Set(existing.map((variable) => variable.name));
      setUndeclaredArgument(
        result.variables.find((variable) => !declared.has(variable.name))
          ?.name ?? null,
      );
    }).catch(() => {
      if (editorSession.isCurrent(operation)) {
        setNormalized({ sql: "", variables: [] });
      }
    }).finally(() => {
      if (editorSession.isCurrent(operation)) {
        setNormalizationPending(false);
      }
    });
  });
  const declaredVariablesWithDefaults = createMemo(() =>
    applySqlVariableDefaultDrafts(savedVariables(), defaultDrafts())
  );
  const variablesWithDefaults = createMemo(() => {
    const declared = new Set(savedVariables().map((variable) => variable.name));
    return applySqlVariableDefaultDrafts(
      normalized().variables.filter((variable) => declared.has(variable.name)),
      defaultDrafts(),
    );
  });
  const definitionError = createMemo(() => {
    if (formGuardPruningPending() || normalizationPending()) {
      return t("common.loading");
    }
    const undeclared = undeclaredArgument();
    if (undeclared) {
      return t("sqlPage.undeclaredArgument", { name: undeclared });
    }
    const referenced = new Set(
      normalized().variables.map((variable) => variable.name),
    );
    const unused = savedVariables().find((variable) =>
      !referenced.has(variable.name)
    );
    if (unused) return t("sqlPage.unusedArgument", { name: unused.name });
    const defaults = declaredVariablesWithDefaults();
    return defaults.invalid
      ? t("sqlPage.defaultInvalid", defaults.invalid)
      : undefined;
  });
  const workspaceVariables = createMemo(() => {
    const declared = new Set(savedVariables().map((variable) => variable.name));
    const values = variablesWithDefaults();
    const resolved = values.invalid
      ? normalized().variables.filter((variable) => declared.has(variable.name))
      : values.variables;
    return resolved.map((variable) => ({
      ...variable,
      required: variable.default === undefined,
    }));
  });
  const variableCount = createMemo(() => normalized().variables.length);
  const pruneFormGuardsForSql = (sql: string, selected?: SqlFormBinding) => {
    const operation = editorSession.begin("form-guards");
    setFormGuardPruningPending(true);
    const current = formBindingGuards();
    const pruning = selected
      ? replaceSqlFormBindingGuard(sql, current, selected)
      : retainReferencedSqlFormBindingGuards(sql, current);
    void pruning.then((retained) => {
      if (!editorSession.isCurrent(operation) || sqlInput() !== sql) return;
      setFormBindingGuards(retained);
    }).catch(() => {
      // Guard pruning is advisory UI state; current failures must unblock the
      // workspace so the server remains responsible for authorization.
    }).finally(() => {
      if (!editorSession.isCurrent(operation) || sqlInput() !== sql) return;
      setFormGuardPruningPending(false);
    });
  };

  const handleSqlChange = (sql: string) => {
    setFormGuardPruningPending(true);
    setSqlInput(sql);
    pruneFormGuardsForSql(sql);
  };
  const updateArgument = async (oldName: string, variable: SqlVariable) => {
    if (oldName !== variable.name) {
      const source = sqlInput();
      const operation = editorSession.begin("rename");
      try {
        const document = await renameSqlDocumentParameter(
          (await normalizeSqlVariables(source)).sql,
          oldName,
          variable.name,
        );
        if (!editorSession.isCurrent(operation) || sqlInput() !== source) {
          return false;
        }
        setSqlInput(document.source);
      } catch {
        return false;
      }
      setDefaultDrafts((current) => {
        if (!current[oldName]) return current;
        const next = { ...current, [variable.name]: current[oldName] };
        delete next[oldName];
        return next;
      });
    }
    setSavedVariables((current) =>
      current.map((item) => item.name === oldName ? variable : item)
    );
    return true;
  };

  const removeArgument = (name: string) => {
    if (normalized().variables.some((variable) => variable.name === name)) {
      return false;
    }
    setSavedVariables((current) =>
      current.filter((item) => item.name !== name)
    );
    setDefaultDrafts((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
    return true;
  };
  const bindingDiagnostics = createMemo(() => {
    if (forms.state !== "ready") return [];
    const bindings = currentEntry()?.metadata?.formBindings ?? [];
    const available = (forms() ?? []) as Form[];
    return bindings.map((binding) => ({
      ...binding,
      currentName: available.find((form) => form.id === binding.formId)?.name ??
        null,
    }));
  });
  const isDirty = createMemo(() => {
    const nextVariables = declaredVariablesWithDefaults();
    return queryName().trim() !== savedName() || sqlInput() !== savedSql() ||
      nextVariables.invalid !== undefined ||
      JSON.stringify(nextVariables.variables) !==
        JSON.stringify(revisionVariables());
  });
  const queryVariablesHref = () =>
    `/spaces/${encodeURIComponent(spaceId())}/sql/${
      encodeURIComponent(sqlId())
    }/variables`;

  const workspace = createSqlWorkspaceController({
    spaceId,
    sql: () => normalized().sql,
    variables: workspaceVariables,
    definitionError,
    planParameters: "definition",
    planSavedSql: () => undefined,
    formBindingGuards,
    bindingBase: () => {
      const current = currentEntry();
      const baseRevisionId = revisionId() ?? current?.revision_id;
      return current && baseRevisionId
        ? { id: current.id, revisionId: baseRevisionId }
        : undefined;
    },
    savedSql: () => {
      const current = currentEntry();
      if (!current) return undefined;
      return selectSavedSqlPreviewRevision({
        id: current.id,
        revisionId: revisionId() ?? current.revision_id,
        sql: sqlInput(),
        storedSql: savedSql(),
        variables: savedVariables(),
        storedVariables: revisionVariables(),
      });
    },
  });

  const handleRun = () => {
    if (
      !currentEntry() || isDirty() || normalizationPending() ||
      variableCount() > 0
    ) return;
    navigate(
      `/spaces/${encodeURIComponent(spaceId())}/sql/${
        encodeURIComponent(sqlId())
      }/run`,
    );
  };

  const handleSave = async () => {
    const current = currentEntry();
    if (!current || current.kind !== "user-query" || busy() !== null) return;
    const operation = editorSession.begin("save");
    setActionError(null);
    const saveIdentity = JSON.stringify({
      sql: sqlInput(),
      arguments: savedVariables(),
      defaults: defaultDrafts(),
      revision: revisionId() ?? current.revision_id,
    });
    let normalizedQuery: Awaited<ReturnType<typeof normalizeSqlVariables>>;
    try {
      normalizedQuery = await normalizeSqlVariables(
        sqlInput(),
        savedVariables(),
      );
    } catch (error) {
      if (editorSession.isCurrent(operation)) {
        setActionError(formatUserFacingError(error, "sqlPage.failedSave"));
      }
      return;
    }
    if (!editorSession.isCurrent(operation)) return;
    const sql = normalizedQuery.sql.trim();
    if (!sql) {
      setActionError(t("sqlPage.sqlRequired"));
      return;
    }
    const declared = new Set(savedVariables().map((variable) => variable.name));
    const undeclared = normalizedQuery.variables.find((variable) =>
      !declared.has(variable.name)
    );
    if (undeclared) {
      setActionError(
        t("sqlPage.undeclaredArgument", { name: undeclared.name }),
      );
      return;
    }
    const nextVariables = applySqlVariableDefaultDrafts(
      normalizedQuery.variables,
      defaultDrafts(),
    );
    if (nextVariables.invalid) {
      setActionError(t("sqlPage.defaultInvalid", nextVariables.invalid));
      return;
    }
    const currentPlan = workspace.plan();
    if (
      JSON.stringify({
          sql: sqlInput(),
          arguments: savedVariables(),
          defaults: defaultDrafts(),
          revision: revisionId() ?? currentEntry()?.revision_id,
        }) !== saveIdentity ||
      currentPlan.status !== "success" ||
      !currentPlan.isCurrent
    ) {
      setActionError(currentPlan.error ?? t("sqlPage.planPending"));
      return;
    }
    const name = queryName().trim() || null;
    const nextRevisionId = revisionId() ?? current.revision_id;
    setBusy("save");
    try {
      const result = await sqlApi.update(spaceId(), sqlId(), {
        name,
        kind: "user-query",
        metadata: !name || formBindingGuards().length
          ? {
            ...(!name ? { generatedName: "untitled" as const } : {}),
            ...(formBindingGuards().length
              ? { formBindings: formBindingGuards() }
              : {}),
          }
          : undefined,
        sql,
        variables: nextVariables.variables,
        parent_revision_id: nextRevisionId,
      });
      if (!editorSession.isCurrent(operation)) return;
      setQueryName(name ?? "");
      setSqlInput(sql);
      setSavedName(name ?? "");
      setSavedSql(sql);
      setSavedVariables(nextVariables.variables);
      setRevisionVariables(nextVariables.variables);
      setDefaultDrafts({});
      setRevisionId(result.revisionId);
    } catch (error) {
      if (editorSession.isCurrent(operation)) {
        setActionError(formatUserFacingError(error, "sqlPage.failedSave"));
      }
    } finally {
      if (editorSession.isCurrent(operation)) setBusy(null);
    }
  };

  const openDeleteConfirm = () => {
    if (!currentEntry() || busy() !== null) return;
    setActionError(null);
    setDeleteConfirmOpen(true);
  };

  const closeDeleteConfirm = () => {
    if (busy() !== null) return;
    setActionError(null);
    setDeleteConfirmOpen(false);
  };

  const handleDelete = async () => {
    const current = currentEntry();
    if (!current || current.kind !== "user-query" || busy() !== null) return;
    const operation = editorSession.begin("delete");
    const deleteSpaceId = spaceId();
    const deleteSqlId = current.id;
    setActionError(null);
    setBusy("delete");
    try {
      await sqlApi.delete(deleteSpaceId, deleteSqlId);
      if (!editorSession.isCurrent(operation)) {
        return;
      }
      setDeleteConfirmOpen(false);
      navigate(`/spaces/${encodeURIComponent(spaceId())}/sql`);
    } catch (error) {
      if (editorSession.isCurrent(operation)) {
        setActionError(formatUserFacingError(error, "sqlPage.failedDelete"));
      }
      if (editorSession.isCurrent(operation)) setBusy(null);
    }
  };

  return (
    <>
      <PageHeader
        back={
          <BackLink
            href={`/spaces/${encodeURIComponent(spaceId())}/sql`}
            label={t("sqlPage.backToSavedSql")}
          />
        }
        title={
          <div class="ui-stack-sm">
            <Show
              when={currentEntry()}
              fallback={<h1>{t("sqlPage.detail")}</h1>}
            >
              {(data) => (
                <h1>
                  {data().kind === "search-history"
                    ? displaySqlName(data())
                    : queryName().trim() || t("sqlPage.untitledQuery")}
                </h1>
              )}
            </Show>
          </div>
        }
      />
      <section
        class="settingsMain surface"
        aria-busy={entryResource.loading || undefined}
      >
        <Switch>
          {/* Panel-local spinner: loaded query stays mounted on refetch. */}
          <Match when={entryResource.loading && !currentEntry()}>
            <LocalBusyIndicator label={t("sqlPage.loadingQuery")} />
          </Match>
          <Match when={entryResource.error}>
            <div class="ui-stack-sm">
              <p class="text-sm ui-text-danger">
                {formatUserFacingError(
                  entryResource.error,
                  "sqlPage.failedLoadQuery",
                )}
              </p>
              <p class="text-sm ui-muted">
                {t("sqlPage.failedLoadQueryDescription")}
              </p>
            </div>
          </Match>
          <Match when={currentEntry()}>
            {(data) => (
              <>
                <Show when={entryResource.loading}>
                  <LocalBusyIndicator
                    size="sm"
                    label={t("sqlPage.loadingQuery")}
                  />
                </Show>
                <dl class="grid gap-4 text-sm sm:grid-cols-3">
                  <div class="ui-stack-sm">
                    <dt class="font-semibold">{t("sqlPage.updated")}</dt>
                    <dd class="ui-muted">
                      {formatDateLabel(data().updated_at)}
                    </dd>
                  </div>
                  <div class="ui-stack-sm">
                    <dt class="font-semibold">{t("sqlPage.created")}</dt>
                    <dd class="ui-muted">
                      {formatDateLabel(data().created_at)}
                    </dd>
                  </div>
                  <div class="ui-stack-sm">
                    <dt class="font-semibold">{t("sqlPage.variables")}</dt>
                    <dd class="ui-muted">
                      {variableCount() === 0 ? t("sqlPage.noVariables") : t(
                        variableCount() === 1
                          ? "sqlPage.variableCount.one"
                          : "sqlPage.variableCount.other",
                        { count: variableCount() },
                      )}
                    </dd>
                  </div>
                </dl>

                <Show when={data().kind === "user-query"}>
                  <div class="ui-stack-sm">
                    <label class="ui-label" for="saved-query-name">
                      {t("sqlPage.queryName")}
                    </label>
                    <input
                      id="saved-query-name"
                      class="ui-input"
                      placeholder={t("sqlPage.untitledQuery")}
                      value={queryName()}
                      disabled={busy() !== null}
                      onInput={(event) =>
                        setQueryName(event.currentTarget.value)}
                    />
                  </div>
                </Show>

                <Show when={bindingDiagnostics().length > 0}>
                  <section
                    class="ui-stack-sm"
                    aria-label={t("sqlPage.formBindings")}
                  >
                    <h2 class="text-sm font-semibold">
                      {t("sqlPage.formBindings")}
                    </h2>
                    <ul class="list-disc space-y-1 pl-5 text-sm ui-muted">
                      <For each={bindingDiagnostics()}>
                        {(binding) => {
                          const [
                            technicalDetailsOpen,
                            setTechnicalDetailsOpen,
                          ] = createSignal(false);
                          return (
                            <li>
                              {binding.currentName === binding.name
                                ? t("sqlPage.boundForm", {
                                  name: binding.name,
                                })
                                : binding.currentName
                                ? t("sqlPage.renamedBoundForm", {
                                  savedName: binding.name,
                                  currentName: binding.currentName,
                                })
                                : t("sqlPage.missingBoundForm", {
                                  name: binding.name,
                                })}
                              <details
                                class="mt-1"
                                onToggle={(event) =>
                                  setTechnicalDetailsOpen(
                                    event.currentTarget.open,
                                  )}
                              >
                                <summary>
                                  {t("sqlPage.technicalDetails")}
                                </summary>
                                <Show when={technicalDetailsOpen()}>
                                  <dl>
                                    <dt>{t("sqlPage.formId")}</dt>
                                    <dd class="font-mono break-all">
                                      {binding.formId}
                                    </dd>
                                  </dl>
                                </Show>
                              </details>
                            </li>
                          );
                        }}
                      </For>
                    </ul>
                  </section>
                </Show>

                <SQLWorkspace
                  id="saved-sql-workspace"
                  sql={sqlInput()}
                  onSqlChange={data().kind === "user-query"
                    ? handleSqlChange
                    : undefined}
                  schema={buildSqlSchema((forms() || []) as Form[])}
                  readOnly={data().kind !== "user-query" || busy() !== null}
                  variables={workspaceVariables()}
                  parameterValues={workspace.parameterValues()}
                  onParameterChange={workspace.onParameterChange}
                  parametersReadOnly={data().kind !== "user-query" ||
                    busy() !== null}
                  planner={workspace.plan()}
                  previewDisabled={Boolean(definitionError()) ||
                    data().kind !== "user-query" ||
                    busy() !== null || normalizationPending() ||
                    undeclaredArgument() !== null ||
                    !normalized().sql.trim()}
                  onPreview={workspace.run}
                  onCount={workspace.count}
                  onPrevious={workspace.previous}
                  onNext={workspace.next}
                  preview={workspace.preview()}
                />
                <Show
                  when={data().kind === "user-query" &&
                    !normalizationPending() &&
                    (savedVariables().length > 0 ||
                      undeclaredArgument() !== null)}
                >
                  <SqlArgumentDefinitionsEditor
                    idPrefix="saved-sql-parameter"
                    variables={savedVariables()}
                    referencedNames={normalized().variables.map((variable) =>
                      variable.name
                    )}
                    defaults={defaultDrafts()}
                    disabled={busy() !== null}
                    onAdd={(variable) => {
                      if (
                        savedVariables().some((item) =>
                          item.name === variable.name
                        )
                      ) return false;
                      setSavedVariables((current) => [...current, variable]);
                    }}
                    onUpdate={updateArgument}
                    onRemove={removeArgument}
                    onDefaultsChange={setDefaultDrafts}
                  />
                </Show>
                <Show when={undeclaredArgument()}>
                  {(name) => (
                    <p class="ui-alert ui-alert-error" role="alert">
                      {t("sqlPage.undeclaredArgument", { name: name() })}
                    </p>
                  )}
                </Show>
              </>
            )}
          </Match>
        </Switch>

        <Show when={actionError() && !deleteConfirmOpen()}>
          <p class="ui-alert ui-alert-error" role="alert">
            {actionError()}
          </p>
        </Show>
        <div class="flex flex-wrap items-center gap-3">
          <Show when={currentEntry()?.kind === "user-query"}>
            <button
              type="button"
              class="btn primary"
              onClick={() => void handleSave()}
              disabled={!currentEntry() || busy() !== null || !isDirty() ||
                workspace.plan().status !== "success" ||
                !workspace.plan().isCurrent}
              aria-busy={busy() === "save" || undefined}
            >
              {busy() === "save" ? t("sqlPage.saving") : t("common.save")}
            </button>
            <ActionIconBar
              label={t("sqlPage.detailActions")}
              actions={[{
                id: "delete-saved-sql",
                icon: "trash",
                label: t("sqlPage.delete"),
                danger: true,
                disabled: busy() !== null || !currentEntry(),
                busy: busy() === "delete",
                onClick: openDeleteConfirm,
              }]}
            />
          </Show>
          <Show when={currentEntry() && variableCount() === 0 && !isDirty()}>
            <button
              type="button"
              class="btn"
              onClick={handleRun}
            >
              {t("sqlPage.results")}
            </button>
          </Show>
          <Show when={currentEntry() && variableCount() > 0 && !isDirty()}>
            <A href={queryVariablesHref()} class="btn">
              {t("sqlPage.openVariables")}
            </A>
          </Show>
        </div>
        <Show when={isDirty()}>
          <p class="text-sm ui-muted">{t("sqlPage.unsavedChanges")}</p>
        </Show>
        <ConfirmDestructiveAction
          open={deleteConfirmOpen() && currentEntry()?.kind === "user-query"}
          title={t("sqlPage.delete")}
          body={t("sqlPage.confirmDelete")}
          confirmLabel={t("sqlPage.delete")}
          busy={busy() === "delete"}
          error={actionError()}
          onConfirm={() => void handleDelete()}
          onClose={closeDeleteConfirm}
        />
      </section>
    </>
  );
}
