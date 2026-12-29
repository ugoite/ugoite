import { useNavigate, useSearchParams } from "@solidjs/router";
import { createSignal, For, Show } from "solid-js";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { PublicLocaleButton } from "~/components/PublicLocaleButton";
import { authApi } from "~/lib/auth-api";
import { getSafeNextPath } from "~/lib/auth-route";
import { t } from "~/lib/i18n";
import { formatUserFacingError } from "~/lib/user-facing-error";

export default function AccountRecoveryRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [accountId, setAccountId] = createSignal("");
  const [recoveryCode, setRecoveryCode] = createSignal("");
  const [totpCode, setTotpCode] = createSignal("");
  const [recoveryCodes, setRecoveryCodes] = createSignal<string[]>([]);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const nextPath = () => getSafeNextPath(params.next);

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await authApi.recoverPasskey(
        accountId().trim(),
        recoveryCode().trim(),
        totpCode().trim(),
      );
      setRecoveryCodes(result.recovery_codes);
    } catch (cause) {
      setError(formatUserFacingError(cause, "accountRecovery.failure"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="publicShell expressiveAuthShell">
      <PublicLocaleButton />
      <section class="publicCard expressiveAuthCard ui-stack">
        <PublicBrandArt />
        <h1 id="recovery-title" class="ui-page-title">
          {recoveryCodes().length === 0
            ? t("accountRecovery.title")
            : t("accountRecovery.saveCodesTitle")}
        </h1>
        <Show
          when={recoveryCodes().length === 0}
          fallback={
            <section class="ui-stack-sm" aria-labelledby="recovery-title">
              <p class="ui-muted">{t("accountRecovery.codesInstruction")}</p>
              <ul class="font-mono">
                <For each={recoveryCodes()}>{(code) => <li>{code}</li>}</For>
              </ul>
              <button
                type="button"
                class="ui-button ui-button-primary"
                onClick={() =>
                  navigate(nextPath(), { replace: true })}
              >
                {t("accountRecovery.savedCodes")}
              </button>
            </section>
          }
        >
          <form class="ui-stack-sm" onSubmit={submit}>
            <label class="ui-field">
              <span class="ui-label">{t("accountRecovery.accountId")}</span>
              <input
                class="ui-input font-mono"
                autocomplete="off"
                spellcheck={false}
                value={accountId()}
                onInput={(event) => setAccountId(event.currentTarget.value)}
                required
              />
            </label>
            <label class="ui-field">
              <span class="ui-label">{t("accountRecovery.recoveryCode")}</span>
              <input
                class="ui-input font-mono"
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                value={recoveryCode()}
                onInput={(event) => setRecoveryCode(event.currentTarget.value)}
                required
              />
            </label>
            <label class="ui-field">
              <span class="ui-label">
                {t("accountRecovery.authenticatorCode")}
              </span>
              <input
                class="ui-input font-mono"
                inputmode="numeric"
                autocomplete="one-time-code"
                pattern="[0-9]{6}"
                value={totpCode()}
                onInput={(event) => setTotpCode(event.currentTarget.value)}
                required
              />
            </label>
            <button
              type="submit"
              class="ui-button ui-button-primary"
              disabled={busy()}
              aria-busy={busy() || undefined}
            >
              {busy()
                ? t("accountRecovery.waitingForPasskey")
                : t("accountRecovery.registerPasskey")}
            </button>
          </form>
        </Show>
        <Show when={error()}>
          <p class="ui-alert ui-alert-error" role="alert">{error()}</p>
        </Show>
      </section>
    </main>
  );
}
