import { useParams } from "@solidjs/router";
import { createEffect, createSignal, Show } from "solid-js";
import { BackLink } from "~/components/BackLink";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { t } from "~/lib/i18n";
import { spaceApi } from "~/lib/ugoite-client";
import type { Space, StorageConnectionConfig } from "~/lib/types";
import { createResource } from "~/lib/recoverable-resource";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "settings" });

type SpaceLoadResult =
  | { requestedSpaceId: string; status: "loaded"; space: Space }
  | {
    requestedSpaceId: string;
    status: "failed";
    error: unknown;
    previousSpace?: Space;
  };

export default function SpaceTestConnectionRoute() {
  const params = useParams<{ space_id: string }>();
  const spaceId = () => params.space_id;
  const [uri, setUri] = createSignal("");
  const [endpoint, setEndpoint] = createSignal("");
  const [status, setStatus] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [isTesting, setIsTesting] = createSignal(false);
  const [hydrationVersion, setHydrationVersion] = createSignal(0);
  let inputVersion = 0;
  let testVersion = 0;
  let lastSpaceId = spaceId();
  let hydratedSpaceId: string | undefined;

  const [space] = createResource(
    spaceId,
    async (
      requestedSpaceId,
      { value: previous },
    ): Promise<SpaceLoadResult> => {
      try {
        const value = await spaceApi.get(requestedSpaceId);
        return { requestedSpaceId, status: "loaded", space: value };
      } catch (loadError) {
        const previousSpace = previous?.requestedSpaceId === requestedSpaceId
          ? previous.status === "loaded"
            ? previous.space
            : previous.previousSpace
          : undefined;
        return {
          requestedSpaceId,
          status: "failed",
          error: loadError,
          previousSpace,
        };
      }
    },
  );
  const currentSpace = () => {
    const result = space();
    if (result?.requestedSpaceId !== spaceId()) return undefined;
    return result.status === "loaded" ? result.space : result.previousSpace;
  };
  const spaceError = () => {
    const result = space();
    return result?.requestedSpaceId === spaceId() && result.status === "failed"
      ? result.error
      : undefined;
  };
  const inputsHydrated = () => {
    hydrationVersion();
    return !!currentSpace() && hydratedSpaceId === spaceId();
  };

  createEffect(() => {
    const currentSpaceId = spaceId();
    if (currentSpaceId !== lastSpaceId) {
      lastSpaceId = currentSpaceId;
      inputVersion += 1;
      testVersion += 1;
      hydratedSpaceId = undefined;
      setHydrationVersion((version) => version + 1);
      setUri("");
      setEndpoint("");
      setStatus(null);
      setError(null);
      setIsTesting(false);
    }
    const loadedSpace = currentSpace();
    if (loadedSpace && hydratedSpaceId !== currentSpaceId) {
      hydratedSpaceId = currentSpaceId;
      setUri(loadedSpace.storage_config?.uri || "");
      setEndpoint(loadedSpace.storage_config?.endpoint || "");
      setHydrationVersion((version) => version + 1);
    }
  });

  const clearResult = () => {
    inputVersion += 1;
    setStatus(null);
    setError(null);
  };

  const buildStorageConfig = (): StorageConnectionConfig => {
    const trimmedUri = uri().trim();
    const storage_config: StorageConnectionConfig = { uri: trimmedUri };
    const trimmedEndpoint = endpoint().trim();
    if (trimmedUri.toLowerCase().startsWith("s3://") && trimmedEndpoint) {
      storage_config.endpoint = trimmedEndpoint;
    }
    return storage_config;
  };

  const handleTest = async () => {
    const requestSpaceId = spaceId();
    const requestVersion = inputVersion;
    const requestId = ++testVersion;
    setError(null);
    setStatus(null);
    setIsTesting(true);
    try {
      const result = await spaceApi.testConnection(requestSpaceId, {
        storage_config: buildStorageConfig(),
      });
      if (
        requestId === testVersion && requestVersion === inputVersion &&
        requestSpaceId === spaceId()
      ) setStatus(result.status);
    } catch (err) {
      if (
        requestId === testVersion && requestVersion === inputVersion &&
        requestSpaceId === spaceId()
      ) {
        setError(
          err instanceof Error ? err.message : "Failed to test connection",
        );
      }
    } finally {
      if (requestId === testVersion) setIsTesting(false);
    }
  };

  return (
    <>
      <div class="screenHead">
        <div class="screenHeadStart">
          <BackLink
            href={`/spaces/${
              encodeURIComponent(spaceId())
            }/settings?section=storage`}
            label={t("spaceSettings.backToStorage")}
          />
          <div class="screenTitle">
            <h1>{t("spaceSettings.testConnection")}</h1>
          </div>
        </div>
      </div>

      {/* Panel-local spinner: the form stays mounted during load. */}
      <Show when={space.loading}>
        <LocalBusyIndicator label="Loading space" />
      </Show>
      <Show when={!space.loading && !currentSpace() && !spaceError()}>
        <LocalBusyIndicator label="Loading space" />
      </Show>
      <Show when={spaceError()}>
        <p class="ui-alert ui-alert-error text-sm">Failed to load space.</p>
      </Show>

      <div class="settingsMain surface">
        <label for="storage-uri">
          Storage URI
          <input
            id="storage-uri"
            type="text"
            value={inputsHydrated() ? uri() : ""}
            disabled={!inputsHydrated() || !!spaceError()}
            onInput={(event) => {
              clearResult();
              setUri(event.currentTarget.value);
            }}
            placeholder="file:///local/path or s3://bucket/path"
          />
        </label>
        <label for="storage-endpoint">
          Storage Endpoint (optional)
          <input
            id="storage-endpoint"
            type="url"
            value={inputsHydrated() ? endpoint() : ""}
            disabled={!inputsHydrated() || !!spaceError()}
            onInput={(event) => {
              clearResult();
              setEndpoint(event.currentTarget.value);
            }}
            placeholder="https://s3.example.com"
          />
        </label>
        <p class="ui-muted">
          Use this for remote storage services that need an explicit HTTP or
          HTTPS endpoint.
        </p>
        <button
          type="button"
          class="btn primary"
          aria-label={t("spaceSettings.testConnection")}
          aria-busy={isTesting() || undefined}
          onClick={handleTest}
          disabled={!inputsHydrated() || !!spaceError() || isTesting() ||
            !uri().trim()}
        >
          <Show when={isTesting()}>
            <ButtonSpinner />
          </Show>
          {t("spaceSettings.test")}
        </button>
        <Show when={status()}>
          <p class="ui-alert ui-alert-success">
            Connection successful ({status()})
          </p>
        </Show>
        <Show when={error()}>
          <p class="ui-alert ui-alert-error">{error()}</p>
        </Show>
      </div>
    </>
  );
}
