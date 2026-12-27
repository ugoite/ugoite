import { useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createSignal, For, Show } from "solid-js";
import { authApi, oidcIssuerLabel } from "~/lib/auth-api";
import { GlobalShell } from "~/components/GlobalShell";
import { PageHeader } from "~/components/PageHeader";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
import { createResource } from "~/lib/recoverable-resource";
import { t, type TranslationKey } from "~/lib/i18n";
import { formatUserFacingError } from "~/lib/user-facing-error";
import { formatDateTimeLabel } from "~/lib/date-format";
import { NodeAuditLogViewer } from "~/components/AuditLogViewer";

const credentialTabs = [
  ["passkeys", "securityPage.passkeys"],
  ["sessions", "securityPage.sessions"],
  ["audit", "securityPage.auditLog"],
] as const;

type CredentialTab = typeof credentialTabs[number][0];
type PasskeyRevokeTarget = { credentialId: string; number: number };

const credentialTabFromSearch = (value: unknown): CredentialTab =>
  credentialTabs.some(([id]) => id === value)
    ? value as CredentialTab
    : "passkeys";

export default function SecuritySettingsRoute() {
  return (
    <GlobalShell>
      <PageHeader title={<h1>{t("securityPage.title")}</h1>} />
      <main class="settingsMain surface">
        <CredentialSettings />
      </main>
    </GlobalShell>
  );
}

export function CredentialSettings() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [passkeyRevokeTarget, setPasskeyRevokeTarget] = createSignal<
    PasskeyRevokeTarget
  >();
  const [passkeyRevokeBusy, setPasskeyRevokeBusy] = createSignal(false);
  const [passkeyRevokeError, setPasskeyRevokeError] = createSignal<
    string | null
  >(null);
  const [recoverySecret, setRecoverySecret] = createSignal<string | null>(null);
  const [recoveryUri, setRecoveryUri] = createSignal<string | null>(null);
  const [recoveryCode, setRecoveryCode] = createSignal("");
  const [recoveryConfigured, setRecoveryConfigured] = createSignal(false);
  const [activeTab, setActiveTab] = createSignal<CredentialTab>(
    credentialTabFromSearch(searchParams.tab),
  );
  createEffect(() => setActiveTab(credentialTabFromSearch(searchParams.tab)));
  const selectTab = (tab: CredentialTab) => {
    setActiveTab(tab);
    setSearchParams({ tab });
  };
  const runAction = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError(
        formatUserFacingError(error, "securityPage.actionFailed"),
      );
    }
  };
  const confirmPasskeyRevocation = async () => {
    const target = passkeyRevokeTarget();
    if (!target || passkeyRevokeBusy()) return;
    setPasskeyRevokeBusy(true);
    setPasskeyRevokeError(null);
    let revoked = false;
    try {
      await authApi.revokePasskey(target.credentialId);
      revoked = true;
    } catch (error) {
      setPasskeyRevokeError(
        formatUserFacingError(error, "securityPage.actionFailed"),
      );
    } finally {
      setPasskeyRevokeBusy(false);
    }
    if (revoked) {
      setPasskeyRevokeTarget(undefined);
      // The server revokes every active account session with the credential.
      // Do not refetch through the session that was just invalidated.
      navigate("/login", { replace: true });
    }
  };
  const [credentials, { refetch }] = createResource(
    () => activeTab() === "audit" ? null : "credentials",
    async () => ({
      passkeys: await authApi.listPasskeys(),
      sessions: await authApi.listSessions(),
      oidcLinks: await authApi.listOidcLinks(),
      oidcProviders: await authApi.listOidcProviders(),
    }),
  );
  return (
    <>
      <h2 id="credential-settings-heading">
        {t("securityPage.credentials")}
      </h2>
      <div
        class="tabs"
        role="tablist"
        aria-labelledby="credential-settings-heading"
      >
        <For each={credentialTabs}>
          {([id, label]) => (
            <button
              type="button"
              role="tab"
              id={`credential-tab-${id}`}
              aria-selected={activeTab() === id}
              aria-controls={`credential-panel-${id}`}
              class="tab"
              classList={{ active: activeTab() === id }}
              onClick={() => selectTab(id)}
            >
              {t(label as TranslationKey)}
            </button>
          )}
        </For>
      </div>
      <section
        class="ui-card ui-stack-sm"
        aria-labelledby="account-recovery-heading"
      >
        <div>
          <h2 id="account-recovery-heading" class="text-lg font-medium">
            {t("securityPage.accountRecovery")}
          </h2>
          <p class="ui-muted">{t("securityPage.accountRecoveryDescription")}</p>
        </div>
        <Show when={recoveryConfigured()}>
          <p role="status">{t("securityPage.configured")}</p>
        </Show>
        <Show
          when={recoverySecret()}
          fallback={
            <button
              type="button"
              class="ui-button ui-button-secondary"
              onClick={() =>
                void runAction(async () => {
                  const enrollment = await authApi.startTotpEnrollment();
                  setRecoverySecret(enrollment.secret);
                  setRecoveryUri(enrollment.otpauth_uri);
                  setRecoveryConfigured(false);
                  setRecoveryCode("");
                })}
            >
              {t("securityPage.setUpRecoveryAuthenticator")}
            </button>
          }
        >
          {(secret) => (
            <div class="ui-stack-sm">
              <p>{t("securityPage.secretHelp")}</p>
              <code data-testid="recovery-secret">{secret()}</code>
              <Show when={recoveryUri()}>
                {(uri) => <code data-testid="recovery-uri">{uri()}</code>}
              </Show>
              <label class="ui-stack-sm">
                <span>{t("securityPage.currentCode")}</span>
                <input
                  class="ui-input font-mono"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  pattern="[0-9]{6}"
                  value={recoveryCode()}
                  onInput={(event) =>
                    setRecoveryCode(event.currentTarget.value)}
                  required
                />
              </label>
              <button
                type="button"
                class="ui-button ui-button-primary"
                onClick={() =>
                  void runAction(async () => {
                    await authApi.finishTotpEnrollment(recoveryCode().trim());
                    setRecoverySecret(null);
                    setRecoveryUri(null);
                    setRecoveryCode("");
                    setRecoveryConfigured(true);
                  })}
              >
                {t("securityPage.confirmTotp")}
              </button>
            </div>
          )}
        </Show>
      </section>
      <Show when={credentials.error}>
        <p class="ui-alert ui-alert-error">
          {formatUserFacingError(
            credentials.error,
            "securityPage.failedLoad",
          )}
        </p>
      </Show>
      <Show when={actionError()}>
        <p class="ui-alert ui-alert-error" role="alert">{actionError()}</p>
      </Show>
      <Show when={credentials()}>
        {(value) => (
          <section
            class="ui-card ui-stack-sm"
            aria-labelledby="external-sign-ins"
          >
            <h2 id="external-sign-ins" class="text-lg font-medium">
              {t("securityPage.externalSignIns")}
            </h2>
            <p class="ui-muted">
              {t("securityPage.externalSignInsDescription")}
            </p>
            <For each={value().oidcLinks}>
              {(link) => (
                <div class="flex items-center justify-between">
                  <span>
                    {oidcIssuerLabel(link.issuer)} · {t("securityPage.linked")}
                    {link.last_used_at
                      ? ` · ${t("securityPage.lastUsed")} ${
                        formatDateTimeLabel(link.last_used_at)
                      }`
                      : ""}
                  </span>
                  <button
                    type="button"
                    class="ui-button ui-button-secondary"
                    onClick={() =>
                      void runAction(async () => {
                        await authApi.unlinkOidc(link.method_id);
                        await refetch();
                      })}
                  >
                    {t("securityPage.unlink")}
                  </button>
                </div>
              )}
            </For>
            <For
              each={value().oidcProviders.filter((provider) =>
                !value().oidcLinks.some((link) =>
                  link.issuer === provider.issuer
                )
              )}
            >
              {(provider) => (
                <button
                  type="button"
                  class="ui-button ui-button-secondary"
                  onClick={() => authApi.linkOidc(provider.provider_id)}
                >
                  {t("securityPage.link", {
                    issuer: oidcIssuerLabel(provider.issuer),
                  })}
                </button>
              )}
            </For>
          </section>
        )}
      </Show>
      <Show when={searchParams.bootstrap === "1"}>
        <Show when={credentials()?.passkeys.length === 0}>
          <section
            class="ui-card ui-stack-sm"
            aria-labelledby="bootstrap-passkey"
          >
            <h2 id="bootstrap-passkey" class="text-lg font-medium">
              {t("securityPage.bootstrapTitle")}
            </h2>
            <p class="ui-muted">
              {t("securityPage.bootstrapDescription")}
            </p>
            <button
              type="button"
              class="ui-button ui-button-primary"
              onClick={() => void runAction(async () => {
                await authApi.addBootstrapPasskey();
                await refetch();
              })}
            >
              {t("securityPage.bootstrapPasskey")}
            </button>
          </section>
        </Show>
      </Show>
      <Show when={activeTab() === "passkeys"}>
        <section
          id="credential-panel-passkeys"
          role="tabpanel"
          aria-labelledby="credential-tab-passkeys"
          class="ui-card ui-stack-sm"
        >
          <div class="flex items-center justify-between">
            <button
              type="button"
              class="ui-button ui-button-primary"
              onClick={() =>
                void runAction(async () => {
                  await authApi.addPasskey();
                  await refetch();
                })}
            >
              {t("securityPage.addPasskey")}
            </button>
          </div>
          <Show when={credentials()}>
            {(value) => (
              <For each={value().passkeys}>
                {(credential, index) => (
                  <div class="ui-stack-sm">
                    <div class="flex items-center justify-between">
                      <span>
                        {t("securityPage.passkeyNumberedLabel", {
                          number: index() + 1,
                        })} · {t("securityPage.lastUsed")}{" "}
                        {credential.last_used_at
                          ? formatDateTimeLabel(credential.last_used_at)
                          : t("securityPage.never")}
                      </span>
                      <Show when={value().passkeys.length > 1}>
                        <button
                          type="button"
                          class="ui-button ui-button-secondary"
                          aria-label={t("securityPage.revokePasskeyAction", {
                            number: index() + 1,
                          })}
                          onClick={() => {
                            setPasskeyRevokeError(null);
                            setPasskeyRevokeTarget({
                              credentialId: String(credential.credential_id),
                              number: index() + 1,
                            });
                          }}
                        >
                          {t("settings.revoke")}
                        </button>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            )}
          </Show>
          <Show when={credentials()?.passkeys.length === 1}>
            <p class="ui-muted">{t("securityPage.lastPasskeyRequired")}</p>
          </Show>
        </section>
      </Show>
      <Show when={activeTab() === "sessions"}>
        <section
          id="credential-panel-sessions"
          role="tabpanel"
          aria-labelledby="credential-tab-sessions"
          class="ui-card ui-stack-sm"
        >
          <Show when={credentials()}>
            {(value) => (
              <For each={value().sessions}>
                {(session, index) => (
                  <div class="ui-stack-sm">
                    <div class="flex items-center justify-between">
                      <span>
                        {t("securityPage.browserSessionNumberedLabel", {
                          number: index() + 1,
                        })} · {t("securityPage.lastSeen")} {session.last_seen_at
                          ? formatDateTimeLabel(session.last_seen_at)
                          : t("securityPage.never")}
                        {session.revoked_at
                          ? ` · ${t("securityPage.revoked")}`
                          : ""}
                      </span>
                      <Show when={!session.revoked_at}>
                        <button
                          type="button"
                          class="ui-button ui-button-secondary"
                          aria-label={t("securityPage.revokeSessionAction", {
                            number: index() + 1,
                          })}
                          onClick={() =>
                            void runAction(async () => {
                              await authApi.revokeSession(
                                String(session.session_id),
                              );
                              await refetch();
                            })}
                        >
                          {t("settings.revoke")}
                        </button>
                      </Show>
                    </div>
                  </div>
                )}
              </For>
            )}
          </Show>
        </section>
      </Show>
      <Show when={activeTab() === "audit"}>
        <section
          id="credential-panel-audit"
          role="tabpanel"
          aria-labelledby="credential-tab-audit"
          class="ui-card ui-stack-sm"
        >
          <NodeAuditLogViewer />
        </section>
      </Show>
      <ConfirmDestructiveAction
        open={Boolean(passkeyRevokeTarget())}
        title={t("securityPage.revokePasskeyTitle")}
        body={t("securityPage.revokePasskeyConfirmation", {
          number: passkeyRevokeTarget()?.number ?? "",
        })}
        confirmLabel={t("settings.revoke")}
        busy={passkeyRevokeBusy()}
        error={passkeyRevokeError()}
        onConfirm={() => void confirmPasskeyRevocation()}
        onClose={() => {
          if (passkeyRevokeBusy()) return;
          setPasskeyRevokeError(null);
          setPasskeyRevokeTarget(undefined);
        }}
      />
    </>
  );
}
