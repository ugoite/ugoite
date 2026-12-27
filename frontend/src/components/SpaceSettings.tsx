import { createMemo, createSignal, Show } from "solid-js";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { t } from "~/lib/i18n";
import { summarizeSpaceStorage } from "~/lib/storage-topology";
import type {
  Space,
  SpacePatchPayload,
  StorageConnectionConfig,
} from "~/lib/types";
import { formatUserFacingError } from "~/lib/user-facing-error";

export interface SpaceSettingsProps {
  space: Space;
  section?: "general" | "storage";
  onSave: (payload: SpacePatchPayload) => Promise<void>;
  onTestConnection?: (
    config: StorageConnectionConfig,
  ) => Promise<{ status: string }>;
}

export function SpaceSettings(props: SpaceSettingsProps) {
  const [name, setName] = createSignal(props.space.name);
  const [uri, setUri] = createSignal(props.space.storage_config?.uri || "");
  const [endpoint, setEndpoint] = createSignal(
    props.space.storage_config?.endpoint || "",
  );
  const [pendingAction, setPendingAction] = createSignal<
    "save" | "test" | undefined
  >();
  const [message, setMessage] = createSignal("");
  const [messageType, setMessageType] = createSignal<"success" | "error">(
    "success",
  );
  let inputVersion = 0;
  const pending = () => pendingAction() !== undefined;
  const clearResult = () => {
    inputVersion += 1;
    setMessage("");
  };
  const section = () => props.section ?? "general";
  const storageSummary = createMemo(() => summarizeSpaceStorage(props.space));
  const config = (): StorageConnectionConfig => {
    const next: StorageConnectionConfig = {
      ...(props.space.storage_config ?? {}),
      uri: uri().trim(),
    };
    const storageUri = uri().trim().toLowerCase();
    const storageEndpoint = endpoint().trim();
    if (storageUri.startsWith("s3://") && storageEndpoint) {
      next.endpoint = storageEndpoint;
    } else {
      delete next.endpoint;
    }
    return next;
  };
  const save = async (event: Event) => {
    event.preventDefault();
    const requestVersion = inputVersion;
    setPendingAction("save");
    setMessage("");
    try {
      await props.onSave(
        section() === "general"
          ? { name: name() }
          : { storage_config: config() },
      );
      if (requestVersion === inputVersion) {
        setMessageType("success");
        setMessage(t("spaceSettings.saved"));
      }
    } catch (error) {
      if (requestVersion === inputVersion) {
        setMessageType("error");
        setMessage(formatUserFacingError(error, "spaceSettings.failedSave"));
      }
    } finally {
      setPendingAction(undefined);
    }
  };
  const test = async () => {
    if (!props.onTestConnection) return;
    const requestVersion = inputVersion;
    setPendingAction("test");
    setMessage("");
    try {
      const result = await props.onTestConnection(config());
      if (requestVersion === inputVersion) {
        setMessageType("success");
        setMessage(
          t("spaceSettings.connectionSuccessful", { status: result.status }),
        );
      }
    } catch (error) {
      if (requestVersion === inputVersion) {
        setMessageType("error");
        setMessage(
          formatUserFacingError(error, "spaceSettings.connectionFailed"),
        );
      }
    } finally {
      setPendingAction(undefined);
    }
  };
  return (
    <form class="settingsMain surface" onSubmit={save}>
      <Show
        when={section() === "general"}
        fallback={
          <div class="settingsSection ui-stack-sm">
            <h2 class="ui-sr-only">{t("spaceSettings.storage")}</h2>
            <p class="ui-muted">{storageSummary().description}</p>
            <p>
              <span class="ui-pill">{storageSummary().label}</span>
            </p>
            <Show when={storageSummary().uri}>
              <p class="ui-muted">
                <code>{storageSummary().uri}</code>
              </p>
            </Show>
            <p class="ui-alert ui-alert-warning">
              {t("spaceSettings.storageWarning")}
            </p>
            <div class="settingsGrid">
              <label>
                {t("spaceSettings.uri")}
                <input
                  id="storage-uri"
                  value={uri()}
                  onInput={(e) => {
                    clearResult();
                    setUri(e.currentTarget.value);
                  }}
                  placeholder="s3://ugoite-space/main"
                  required
                />
              </label>
            </div>
            <details class="settingsAdvanced">
              <summary>{t("settings.advancedDetails")}</summary>
              <div class="settingsGrid">
                <label>
                  {t("spaceSettings.endpoint")}
                  <input
                    id="storage-endpoint"
                    value={endpoint()}
                    onInput={(e) => {
                      clearResult();
                      setEndpoint(e.currentTarget.value);
                    }}
                    placeholder="https://s3.example.com"
                  />
                </label>
                <label>
                  {t("spaceSettings.status")}
                  <input
                    value={t("spaceSettings.configured")}
                    readOnly
                  />
                </label>
              </div>
            </details>
            <div class="actions">
              <button
                class="btn"
                type="button"
                onClick={() => void test()}
                disabled={pending() || !uri().trim()}
                aria-busy={pendingAction() === "test" || undefined}
              >
                <Show when={pendingAction() === "test"}>
                  <ButtonSpinner />
                </Show>
                {t("spaceSettings.testConnection")}
              </button>
              <button
                class="btn primary"
                type="submit"
                disabled={pending()}
                aria-busy={pendingAction() === "save" || undefined}
              >
                <Show when={pendingAction() === "save"}>
                  <ButtonSpinner />
                </Show>
                {t("spaceSettings.save")}
              </button>
            </div>
          </div>
        }
      >
        <div class="settingsSection">
          <h2 class="ui-sr-only">{t("spaceSettings.general")}</h2>
          <div class="settingsGrid">
            <label>
              {t("spaceSettings.spaceName")}
              <input
                id="space-name"
                value={name()}
                onInput={(e) => {
                  clearResult();
                  setName(e.currentTarget.value);
                }}
                required
              />
            </label>
          </div>
          <button
            class="btn primary"
            type="submit"
            disabled={pending()}
            aria-busy={pendingAction() === "save" || undefined}
          >
            <Show when={pendingAction() === "save"}>
              <ButtonSpinner />
            </Show>
            {t("spaceSettings.save")}
          </button>
        </div>
      </Show>
      <Show when={message()}>
        <p
          class="ui-alert"
          classList={{
            "ui-alert-success": messageType() === "success",
            "ui-alert-error": messageType() === "error",
          }}
        >
          {message()}
        </p>
      </Show>
    </form>
  );
}
