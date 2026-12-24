import { createSignal, createUniqueId, onCleanup, Show } from "solid-js";
import { IconButton } from "~/components/IconButton";
import { handleDialogKeyDown, useDialogFocus } from "~/components/dialog-focus";
import { isReservedMetadataForm } from "~/lib/metadata-forms";
import type { Form, SqlFormBinding } from "~/lib/types";
import { t } from "~/lib/i18n";
import { SqlFormPicker } from "./SqlFormPicker";

interface SqlFormStarterProps {
  sql: () => string;
  scope?: () => string;
  forms: () => readonly Form[];
  formBindingGuards?: () => readonly SqlFormBinding[];
  onFormBindingSelected: (
    selection: { sql: string; name: string; form_id: string },
  ) => void;
  disabled?: () => boolean;
}

/** Form query starter built from the browser's Rust SQL Document adapter. */
export function SqlFormStarter(props: SqlFormStarterProps) {
  const [open, setOpen] = createSignal(false);
  const [returnFocus, setReturnFocus] = createSignal<HTMLElement | null>(null);
  const dialogTitleId = `sql-form-starter-title-${createUniqueId()}`;
  let dialog: HTMLDivElement | undefined;
  let generation = 0;
  onCleanup(() => generation++);

  const forms = () => {
    const seen = new Set<string>();
    const guards = props.formBindingGuards?.() ?? [];
    return props.forms().flatMap((form) => {
      const relation = form.name.trim();
      const guard = guards.find((candidate) => candidate.name === relation);
      if (
        !form.id || !relation || !form.sql_relation?.trim() ||
        isReservedMetadataForm(relation) || seen.has(relation) ||
        guard && guard.formId !== form.id
      ) return [];
      seen.add(relation);
      return [{ relation, label: relation, formId: form.id }];
    });
  };
  const disabled = () => Boolean(
    props.disabled?.() || forms().length === 0,
  );
  const close = () => {
    generation++;
    setOpen(false);
  };
  useDialogFocus(() => open(), {
    dialog: () => dialog,
    returnFocus,
    inert: false,
    onClose: close,
  });

  return (
    <>
      <div class="sql-workspace__action-bar">
        <div
          class="sql-workspace__actions"
          role="group"
          aria-label={t("sqlPage.sql")}
        >
          <IconButton
            icon="forms"
            label={t("sqlPage.structure.form")}
            title={t("sqlPage.structure.form")}
            disabled={disabled()}
            onClick={(event) => {
              setReturnFocus(event.currentTarget);
              setOpen(true);
            }}
          />
        </div>
      </div>
      <Show when={open()}>
        <div
          class="ui-backdrop sql-structure-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={(element) => dialog = element}
            class="ui-dialog sql-structure-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            tabIndex={-1}
            onKeyDown={(event) => handleDialogKeyDown(event, dialog, close)}
          >
            <header class="ui-dialog-header">
              <h2 id={dialogTitleId} class="ui-dialog-title">
                {t("sqlPage.structure.form")}
              </h2>
              <IconButton
                icon="close"
                label={t("common.close")}
                onClick={close}
              />
            </header>
            <div class="sql-structure-dialog-content">
              <SqlFormPicker
                sql={props.sql}
                scope={props.scope}
                disabled={props.disabled}
                forms={forms}
                onSelectedForm={(selection) => {
                  props.onFormBindingSelected(selection);
                  close();
                }}
              />
            </div>
          </div>
        </div>
      </Show>
    </>
  );
}
