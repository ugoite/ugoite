import { createEffect, createUniqueId, type JSX, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { handleDialogKeyDown, useDialogFocus } from "~/components/dialog-focus";
import { t } from "~/lib/i18n";

export interface ConfirmDestructiveActionProps {
  /** Dialog visibility. Mounts the modal only while true. */
  open: boolean;
  /** Dialog heading; also the accessible name. */
  title: string;
  /** Consequence statement; also the accessible description. */
  body: string;
  /** Confirmation action label (e.g. "Delete entry" or "Change role"). */
  confirmLabel: string;
  /** Use a primary action for high-impact confirmations that are not destructive. */
  confirmTone?: "danger" | "primary";
  /** Consent review uses the larger responsive expressive dialog composition. */
  presentation?: "expressive-consent";
  /** Optional surface class for specialized confirmation content. */
  dialogClass?: string;
  /** Safe label. Defaults to Cancel and always receives initial focus. */
  cancelLabel?: string;
  /** While true, both actions disable and Escape/backdrop dismiss is held. */
  busy?: boolean;
  /** Server failure surfaced inside the dialog; the draft stays intact. */
  error?: string | null;
  /** Optional focus target when the invoking control will be removed. */
  returnFocus?: () => HTMLElement | null | undefined;
  /** Extra dialog content (e.g. an optional revert message field). */
  children?: JSX.Element;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * Shared high-impact action confirmation (POL-UI-007, POL-UI-008).
 *
 * The safe action (Cancel) receives initial focus, Tab cycles inside the
 * dialog, Escape dismisses to the safe action, the background is inert while
 * open, and focus returns to the invoking control on dismiss. Destructive
 * actions use the danger tone; consequential role changes can use the
 * primary tone. No `window.confirm`/`alert` on the product surface.
 */
export function ConfirmDestructiveAction(
  props: ConfirmDestructiveActionProps,
) {
  const titleId = `confirm-destructive-title-${createUniqueId()}`;
  const bodyId = `confirm-destructive-body-${createUniqueId()}`;
  let dialogRef: HTMLDivElement | undefined;
  let cancelRef: HTMLButtonElement | undefined;

  const busy = () => props.busy ?? false;

  const close = () => {
    if (busy()) return;
    props.onClose();
  };

  // Cancel is the default: focus lands on the safe action first.
  useDialogFocus(() => props.open, {
    dialog: () => dialogRef,
    initialFocus: () => cancelRef,
    returnFocus: () => props.returnFocus?.(),
    onClose: close,
  });

  // While pending, both actions disable and a focused button would drop
  // focus to the page behind the modal. Keep focus on the dialog itself,
  // then restore the safe action if the pending request settles open.
  // Declared after useDialogFocus so its opener capture (which reads
  // document.activeElement) runs before this effect moves focus here;
  // the queued initial-focus microtask still loses to the synchronous
  // dialog focus because Cancel is disabled while busy.
  let wasBusy = false;
  createEffect(() => {
    const pending = busy();
    if (pending && props.open) {
      const active = document.activeElement;
      const activeDisabled = active instanceof HTMLButtonElement &&
        active.disabled;
      if (!active || activeDisabled || !dialogRef?.contains(active)) {
        dialogRef?.focus();
      }
    }
    if (wasBusy && !pending && props.open) {
      cancelRef?.focus();
    }
    wasBusy = pending;
  });

  const handleKeyDown = (event: KeyboardEvent) =>
    handleDialogKeyDown(event, dialogRef, close);

  return (
    <Portal>
      <Show when={props.open}>
        <div
          class="ui-backdrop"
          classList={{
            "ui-consent-review-backdrop":
              props.presentation === "expressive-consent",
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            ref={dialogRef}
            tabindex={-1}
            class={`ui-dialog ui-confirm-destructive-dialog ${
              props.dialogClass ?? ""
            }`}
            classList={{
              "ui-consent-review-dialog":
                props.presentation === "expressive-consent",
            }}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={bodyId}
            onKeyDown={handleKeyDown}
          >
            <h2 id={titleId} class="ui-dialog-title">
              {props.title}
            </h2>
            <p id={bodyId} class="ui-confirm-destructive-body">
              {props.body}
            </p>
            {props.children}
            <Show
              when={props.presentation === "expressive-consent" && props.error}
            >
              <p class="ui-alert ui-alert-error mt-3" role="alert">
                {props.error}
              </p>
            </Show>
            <div class="ui-dialog-actions">
              <button
                ref={cancelRef}
                type="button"
                class="ui-button ui-button-secondary"
                disabled={busy()}
                onClick={close}
              >
                {props.cancelLabel ?? t("common.cancel")}
              </button>
              <button
                type="button"
                class="ui-button ui-button-primary"
                classList={{
                  "ui-button-danger": (props.confirmTone ?? "danger") ===
                    "danger",
                }}
                aria-busy={busy() || undefined}
                disabled={busy()}
                onClick={props.onConfirm}
              >
                <Show when={busy()}>
                  <ButtonSpinner />
                </Show>
                {props.confirmLabel}
              </button>
            </div>
            <Show
              when={props.presentation !== "expressive-consent" && props.error}
            >
              <p class="ui-alert ui-alert-error mt-3" role="alert">
                {props.error}
              </p>
            </Show>
          </div>
        </div>
      </Show>
    </Portal>
  );
}
