import { Show } from "solid-js";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { t } from "~/lib/i18n";

export interface PasskeyReauthenticateButtonProps {
  /** The Passkey ceremony or its retry is in flight; label stays stable. */
  busy?: boolean;
  disabled?: boolean;
  /** Run the Passkey ceremony and whatever retry follows it. */
  onActivate: () => void;
  class?: string;
}

/**
 * Shared recovery action for surfaces refused with RECENT_PASSKEY_REQUIRED:
 * one localized label, spinner-only busy state, no explanatory copy.
 */
export function PasskeyReauthenticateButton(
  props: PasskeyReauthenticateButtonProps,
) {
  return (
    <button
      type="button"
      class={`ui-button ui-button-secondary ui-button-sm ${props.class ?? ""}`}
      disabled={props.disabled || props.busy || undefined}
      aria-busy={props.busy || undefined}
      onClick={() => props.onActivate()}
    >
      <Show when={props.busy}>
        <ButtonSpinner />
      </Show>
      {t("common.authenticateWithPasskey")}
    </button>
  );
}
