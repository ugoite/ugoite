import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Form } from "~/lib/types";
import {
  createEntryQueryController,
  type EntryQueryCapabilities,
  type EntryQueryResult,
  previewProjection,
  systemEntryCapabilities,
} from "~/lib/entry-query";
import { t } from "~/lib/i18n";
import { EntryBrowser } from "~/components/EntryBrowser";
import {
  toggleToolEntryId,
  type ToolFormAccessDraft,
  type ToolGrantKind,
  updateToolReadGrant,
  updateToolUpdateGrant,
} from "~/lib/tool-scope";

export interface ToolFormScopeEditorProps {
  spaceId: string;
  form: Form & { id: string };
  draft: ToolFormAccessDraft;
  readOnly?: boolean;
  onChange: (draft: ToolFormAccessDraft) => void;
}

export function ToolFormScopeEditor(props: ToolFormScopeEditorProps) {
  const scope = () => ({ kind: "form" as const, form_id: props.form.id });
  const capabilities = createMemo<EntryQueryCapabilities>(() => ({
    scope: scope(),
    fields: [
      ...systemEntryCapabilities(scope()).fields,
      ...Object.values(props.form.fields ?? {})
        .map((field) => field.query_capability)
        .filter((field): field is NonNullable<typeof field> =>
          field !== undefined
        ),
    ],
  }));
  const controller = createEntryQueryController(
    () => props.spaceId,
    { scope: scope(), filters: [], sort: [] },
    previewProjection(),
  );
  const [pickerFor, setPickerFor] = createSignal<"read" | "update" | null>(
    null,
  );
  createEffect(() => {
    if (pickerFor()) void controller.load();
    else controller.cancel();
  });

  const updateRead = (kind: ToolGrantKind) =>
    props.onChange(updateToolReadGrant(props.draft, kind));
  const updateUpdate = (kind: ToolGrantKind) =>
    props.onChange(updateToolUpdateGrant(props.draft, kind));
  const updateEntrySelection = (row: EntryQueryResult) => {
    const currentTarget = pickerFor();
    if (!currentTarget) return;
    if (currentTarget === "read") {
      const readEntryIds = toggleToolEntryId(props.draft.readEntryIds, row.id);
      props.onChange({
        ...props.draft,
        readEntryIds,
        updateEntryIds: props.draft.updateEntryIds.filter((entryId) =>
          props.draft.updateKind !== "only" || readEntryIds.includes(entryId)
        ),
      });
      return;
    }
    if (
      props.draft.readKind === "only" &&
      !props.draft.readEntryIds.includes(row.id)
    ) return;
    props.onChange({
      ...props.draft,
      updateEntryIds: toggleToolEntryId(props.draft.updateEntryIds, row.id),
    });
  };

  const updateKinds = (): ToolGrantKind[] =>
    props.draft.readKind === "all_current"
      ? ["none", "all_current", "only"]
      : props.draft.readKind === "only"
      ? ["none", "only"]
      : ["none"];

  const grantLabel = (kind: ToolGrantKind) => t(`tool.scope.grant.${kind}`);
  const pickerSelection = () =>
    pickerFor() === "read"
      ? props.draft.readEntryIds
      : props.draft.updateEntryIds;
  const pickerSelectable = () =>
    pickerFor() === "update" && props.draft.readKind === "only"
      ? props.draft.readEntryIds
      : undefined;

  return (
    <div class="tool-form-scope">
      <label class="tool-scope-control">
        <span>{t("tool.scope.read")}</span>
        <select
          class="ui-input"
          value={props.draft.readKind}
          onChange={(event) =>
            updateRead(event.currentTarget.value as ToolGrantKind)}
        >
          <For each={["none", "all_current", "only"] as const}>
            {(kind) => <option value={kind}>{grantLabel(kind)}</option>}
          </For>
        </select>
      </label>
      <Show when={props.draft.readKind === "only"}>
        <button
          type="button"
          class="ui-button ui-button-secondary tool-scope-select-entries"
          aria-expanded={pickerFor() === "read"}
          onClick={() =>
            setPickerFor((current) => current === "read" ? null : "read")}
        >
          {t("tool.scope.chooseEntries", {
            count: props.draft.readEntryIds.length,
          })}
        </button>
      </Show>
      <Show when={!props.readOnly}>
        <label class="tool-scope-checkbox">
          <input
            type="checkbox"
            checked={props.draft.create}
            onChange={(event) =>
              props.onChange({
                ...props.draft,
                create: event.currentTarget.checked,
              })}
          />
          <span>{t("tool.scope.create")}</span>
        </label>
        <label class="tool-scope-control">
          <span>{t("tool.scope.update")}</span>
          <select
            class="ui-input"
            value={props.draft.updateKind}
            onChange={(event) =>
              updateUpdate(event.currentTarget.value as ToolGrantKind)}
          >
            <For each={updateKinds()}>
              {(kind) => <option value={kind}>{grantLabel(kind)}</option>}
            </For>
          </select>
        </label>
        <Show when={props.draft.updateKind === "only"}>
          <button
            type="button"
            class="ui-button ui-button-secondary tool-scope-select-entries"
            aria-expanded={pickerFor() === "update"}
            onClick={() =>
              setPickerFor((current) => current === "update" ? null : "update")}
          >
            {t("tool.scope.chooseEntries", {
              count: props.draft.updateEntryIds.length,
            })}
          </button>
        </Show>
      </Show>
      <Show when={pickerFor()}>
        <div class="tool-scope-entry-picker">
          <EntryBrowser
            mode="select_many"
            controller={controller}
            capabilities={capabilities()}
            selectedEntryIds={pickerSelection()}
            selectableEntryIds={pickerSelectable()}
            onToggleSelect={updateEntrySelection}
          />
        </div>
      </Show>
    </div>
  );
}
