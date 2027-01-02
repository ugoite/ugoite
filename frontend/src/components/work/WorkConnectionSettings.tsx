import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { UiIcon } from "~/components/UiIcon";
import { t, type TranslationKey } from "~/lib/i18n";
import { loadOpenAiCatalog } from "~/lib/work/model-catalog";
import {
  DEFAULT_WORK_BASE_URL,
  OPENAI_API_KEYS_URL,
} from "~/lib/work/connection";
import {
  loadWorkConnection,
  probeWorkConnection,
  removeWorkConnectionProfile,
  saveWorkConnectionProfile,
  setWorkConnectionApiKey,
  setWorkConnectionEnabled,
  workConnectionApiKey,
  workConnectionProfile,
  workConnectionState,
} from "~/lib/work/connection-store";
import type { ModelDescriptor } from "~/lib/work/types";

const ERROR_KEYS: Record<string, TranslationKey> = {
  authentication: "work.connection.error.authentication",
  endpoint_or_model: "work.connection.error.endpoint_or_model",
  limited: "work.connection.error.limited",
  provider: "work.connection.error.provider",
  network: "work.connection.error.network",
  incompatible: "work.connection.error.incompatible",
  settings_unavailable: "work.connection.error.settings_unavailable",
};

/**
 * Personal AI connection settings: enable switch, provider/API key, base
 * URL, default model, verify-and-save, and removal on one surface. The
 * API key is session-only: it is never prefilled and never persisted.
 */
export function WorkConnectionSettings() {
  const [keyInput, setKeyInput] = createSignal("");
  const [baseUrl, setBaseUrl] = createSignal(DEFAULT_WORK_BASE_URL);
  const [modelId, setModelId] = createSignal("");
  const [models, setModels] = createSignal<ModelDescriptor[]>();
  const [busy, setBusy] = createSignal(false);
  const [actionError, setActionError] = createSignal<string>();
  let initializedFromProfile = false;
  let disposed = false;

  onMount(() => {
    void loadWorkConnection();
    void loadOpenAiCatalog()
      .then((catalog) => {
        if (disposed) return;
        setModels(catalog);
        if (!modelId()) {
          setModelId(workConnectionProfile()?.model_id ?? catalog[0]?.id ?? "");
        }
      })
      .catch(() => undefined);
  });
  onCleanup(() => {
    disposed = true;
  });

  createEffect(() => {
    const saved = workConnectionProfile();
    if (!saved || initializedFromProfile) return;
    initializedFromProfile = true;
    setBaseUrl(saved.base_url);
    setModelId(saved.model_id);
  });

  const state = () => workConnectionState();
  const enabled = () => {
    const current = state();
    return current.kind !== "off";
  };
  const statusLabel = (): TranslationKey | undefined => {
    const current = state();
    if (current.kind === "ready") return "work.connection.connected";
    if (current.kind === "unconfigured" || current.kind === "off") {
      return "work.connection.notConnected";
    }
    return undefined;
  };
  const errorReason = (): string | undefined => {
    if (actionError()) return actionError();
    const current = state();
    return current.kind === "error" ? current.reason : undefined;
  };
  const effectiveKey = () => keyInput().trim() || workConnectionApiKey() || "";

  const save = async () => {
    if (busy()) return;
    setBusy(true);
    setActionError(undefined);
    try {
      const outcome = await saveWorkConnectionProfile(
        { baseUrl: baseUrl(), modelId: modelId() },
        effectiveKey(),
      );
      if (!outcome.ok) {
        setActionError(outcome.reason ?? "provider");
      } else {
        setKeyInput("");
      }
    } catch {
      setActionError("settings_unavailable");
    } finally {
      setBusy(false);
    }
  };

  const retryProbe = async () => {
    if (busy()) return;
    setBusy(true);
    setActionError(undefined);
    try {
      const key = effectiveKey();
      if (key) setWorkConnectionApiKey(key);
      const ok = await probeWorkConnection();
      if (!ok) {
        const current = state();
        setActionError(
          current.kind === "error" ? current.reason : "provider",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy()) return;
    setBusy(true);
    setActionError(undefined);
    try {
      await removeWorkConnectionProfile();
      setKeyInput("");
    } catch {
      setActionError("settings_unavailable");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (checked: boolean) => {
    if (busy()) return;
    setBusy(true);
    setActionError(undefined);
    try {
      await setWorkConnectionEnabled(checked);
    } catch {
      setActionError("settings_unavailable");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="settingsMain surface">
      <div class="flex items-center justify-between">
        <h2>{t("settings.section.work")}</h2>
        <input
          type="checkbox"
          role="switch"
          aria-label={t("settings.section.work")}
          checked={enabled()}
          disabled={busy() || state().kind === "loading"}
          onChange={(event) => void toggle(event.currentTarget.checked)}
        />
      </div>
      <Show
        when={state().kind === "loading"}
        fallback={
          <>
            <Show when={statusLabel()}>
              {(label) => (
                <p role="status">
                  <UiIcon name="agent" /> {t(label())}
                </p>
              )}
            </Show>
            <Show when={errorReason()}>
              {(reason) => (
                <div class="ui-alert ui-alert-error" role="alert">
                  <p>
                    {t(
                      ERROR_KEYS[reason()] ??
                        "work.connection.error.provider",
                    )}
                  </p>
                  <Show
                    when={reason() === "settings_unavailable"}
                    fallback={
                      <button
                        class="btn"
                        type="button"
                        disabled={busy()}
                        onClick={() => void retryProbe()}
                      >
                        <UiIcon name="refresh" />
                        {t("dashboard.retry")}
                      </button>
                    }
                  >
                    <button
                      class="btn"
                      type="button"
                      disabled={busy()}
                      onClick={() => void loadWorkConnection()}
                    >
                      <UiIcon name="refresh" />
                      {t("dashboard.retry")}
                    </button>
                  </Show>
                </div>
              )}
            </Show>
            <Show when={enabled()}>
              <div class="ui-stack">
                <p>
                  <UiIcon name="agent" /> OpenAI API{" "}
                  <a
                    href={OPENAI_API_KEYS_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("work.connection.issueApiKey")}
                  </a>
                </p>
                <label>
                  {t("work.apiKeyLabel")}
                  <input
                    type="password"
                    autocomplete="off"
                    value={keyInput()}
                    disabled={busy()}
                    onInput={(event) => setKeyInput(event.currentTarget.value)}
                  />
                </label>
                <label>
                  {t("work.connection.baseUrl")}
                  <input
                    type="text"
                    value={baseUrl()}
                    disabled={busy()}
                    onInput={(event) => setBaseUrl(event.currentTarget.value)}
                  />
                </label>
                <label>
                  {t("work.connection.defaultModel")}
                  <Show
                    when={models()}
                    fallback={
                      <input
                        type="text"
                        value={modelId()}
                        disabled={busy()}
                        onInput={(event) =>
                          setModelId(event.currentTarget.value)}
                      />
                    }
                  >
                    {(catalog) => (
                      <select
                        value={modelId()}
                        disabled={busy()}
                        onChange={(event) =>
                          setModelId(event.currentTarget.value)}
                      >
                        <For each={catalog()}>
                          {(model) => (
                            <option value={model.id}>{model.label}</option>
                          )}
                        </For>
                      </select>
                    )}
                  </Show>
                </label>
                <div class="flex items-center gap-2">
                  <button
                    class="btn primary"
                    type="button"
                    disabled={busy() || !effectiveKey() || !modelId().trim()}
                    aria-busy={busy() || undefined}
                    onClick={() => void save()}
                  >
                    <Show when={busy()}>
                      <ButtonSpinner />
                    </Show>
                    {t("work.connection.verifyAndSave")}
                  </button>
                  <Show when={workConnectionProfile()}>
                    <button
                      class="btn"
                      type="button"
                      disabled={busy()}
                      onClick={() => void remove()}
                    >
                      {t("work.connection.remove")}
                    </button>
                  </Show>
                </div>
              </div>
            </Show>
          </>
        }
      >
        <LocalBusyIndicator label={t("work.connection.checking")} />
      </Show>
    </section>
  );
}
