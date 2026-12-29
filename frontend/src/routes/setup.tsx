import { useNavigate, useSearchParams } from "@solidjs/router";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { PublicLocaleButton } from "~/components/PublicLocaleButton";
import { authApi } from "~/lib/auth-api";
import { getSafeNextPath } from "~/lib/auth-route";
import { t } from "~/lib/i18n";
import { formatUserFacingError } from "~/lib/user-facing-error";

export default function SetupRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  let cancelled = false;
  onCleanup(() => cancelled = true);
  const nextPath = () => getSafeNextPath(params.next);
  const nextQuery = () =>
    params.next ? `?next=${encodeURIComponent(nextPath())}` : "";
  const initialSecret = typeof location === "undefined"
    ? ""
    : new URLSearchParams(location.hash.slice(1)).get("secret") ?? "";
  const [secret, setSecret] = createSignal(initialSecret);
  const [displayName, setDisplayName] = createSignal("");
  const [recoveryCodes, setRecoveryCodes] = createSignal<string[]>([]);
  const [hasInitialPasskey, setHasInitialPasskey] = createSignal(false);
  const [accountId, setAccountId] = createSignal("");
  const [strengthComplete, setStrengthComplete] = createSignal(false);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [strengthening, setStrengthening] = createSignal(false);

  onMount(async () => {
    const config = await authApi.getConfig().catch(() => undefined);
    if (cancelled) return;
    if (config?.status === "active") {
      navigate(`/login${nextQuery()}`, { replace: true });
      return;
    }
    const session = await authApi.getSession().catch(() => undefined);
    if (!cancelled && session?.authenticated) {
      setHasInitialPasskey(true);
      setAccountId(session.account?.account_id ?? "");
    }
  });

  const setup = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await authApi.setup(secret(), displayName());
      if (cancelled) return;
      history.replaceState(null, "", `${location.pathname}${nextQuery()}`);
      setRecoveryCodes(result.recovery_codes);
      setAccountId(result.account.account_id);
      setHasInitialPasskey(true);
    } catch (cause) {
      setError(formatUserFacingError(cause, "setup.failure"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main class="publicShell expressiveAuthShell">
      <PublicLocaleButton />
      <section
        class="publicCard expressiveAuthCard ui-stack"
        aria-labelledby="setup-title"
      >
        <PublicBrandArt />
        <h1 id="setup-title" class="ui-page-title">
          {hasInitialPasskey()
            ? strengthComplete()
              ? t("setup.complete")
              : t("setup.completeSetup")
            : t("setup.initialize")}
        </h1>
        <Show
          when={!hasInitialPasskey()}
          fallback={
            <div class="ui-stack-sm">
              <Show
                when={recoveryCodes().length > 0}
              >
                <p class="ui-muted">{t("setup.recoveryCodesInstruction")}</p>
                <p>
                  {t("setup.accountId")}{" "}
                  <code data-testid="recovery-account-id">{accountId()}</code>
                </p>
                <pre class="ui-card" data-testid="bootstrap-recovery-codes">
                  {recoveryCodes().join("\n")}
                </pre>
              </Show>
              <Show
                when={strengthComplete()}
                fallback={
                  <div class="ui-stack-sm">
                    <button
                      type="button"
                      class="ui-button ui-button-primary"
                      disabled={strengthening()}
                      aria-busy={strengthening() || undefined}
                      onClick={async () => {
                        setStrengthening(true);
                        setError("");
                        try {
                          await authApi.addPasskey();
                          setStrengthComplete(true);
                        } catch (cause) {
                          setError(
                            formatUserFacingError(cause, "setup.failure"),
                          );
                        } finally {
                          setStrengthening(false);
                        }
                      }}
                    >
                      {strengthening()
                        ? t("setup.waitingForPasskey")
                        : t("setup.registerSecondPasskey")}
                    </button>
                  </div>
                }
              >
                <button
                  type="button"
                  class="ui-button ui-button-primary"
                  onClick={() => navigate(nextPath(), { replace: true })}
                >
                  {t("common.continue")}
                </button>
              </Show>
            </div>
          }
        >
          <form class="ui-stack-sm" onSubmit={setup}>
            <label class="ui-field">
              <span class="ui-label">{t("setup.secret")}</span>
              <input
                class="ui-input"
                type="password"
                autocomplete="off"
                spellcheck={false}
                value={secret()}
                onInput={(event) => setSecret(event.currentTarget.value)}
                required
              />
            </label>
            <label class="ui-field">
              <span class="ui-label">{t("setup.displayName")}</span>
              <input
                class="ui-input"
                value={displayName()}
                onInput={(event) => setDisplayName(event.currentTarget.value)}
                required
              />
            </label>
            <button
              type="submit"
              class="ui-button ui-button-primary"
              disabled={busy()}
              aria-busy={busy() || undefined}
            >
              {busy() ? t("setup.creatingPasskey") : t("setup.createPasskey")}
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
