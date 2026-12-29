import { useSearchParams } from "@solidjs/router";
import { createSignal, For, onMount, Show } from "solid-js";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
import { PublicBrandArt } from "~/components/PublicBrandArt";
import { PublicLocaleButton } from "~/components/PublicLocaleButton";
import { spaceApi } from "~/lib/ugoite-client";
import { locale, t } from "~/lib/i18n";
import { spaceUid } from "~/lib/space-list";
import type { Space } from "~/lib/types";

type DeviceAction = "read" | "create" | "update" | "delete" | "share";

type PendingMcpAuthorization = {
  device_name: string;
  requested_actions: DeviceAction[];
  resource: string | null;
  requested_space_uid?: string | null;
};

const deviceActions = new Set<DeviceAction>([
  "read",
  "create",
  "update",
  "delete",
  "share",
]);

const actionLabel = (action: DeviceAction): string => {
  switch (action) {
    case "read":
      return t("deviceApproval.action.read");
    case "create":
      return t("deviceApproval.action.create");
    case "update":
      return t("deviceApproval.action.update");
    case "delete":
      return t("deviceApproval.action.delete");
    case "share":
      return t("deviceApproval.action.share");
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const initialUserCode = (value?: string | string[]): string =>
  typeof value === "string" ? value : value?.[0] ?? "";

export default function DeviceApprovalRoute() {
  const [params] = useSearchParams();
  const [codeInput, setCodeInput] = createSignal(
    initialUserCode(params.user_code),
  );
  const [userCode, setUserCode] = createSignal("");
  const [spaceUidValue, setSpaceUidValue] = createSignal("");
  const [spaces, setSpaces] = createSignal<Space[]>([]);
  const [pending, setPending] = createSignal<PendingMcpAuthorization>();
  const [done, setDone] = createSignal(false);
  const [unsupported, setUnsupported] = createSignal(false);
  const [requestBusy, setRequestBusy] = createSignal(false);
  const [requestError, setRequestError] = createSignal<string | null>(null);
  const [approveConfirmOpen, setApproveConfirmOpen] = createSignal(false);
  const [approving, setApproving] = createSignal(false);
  const [approvalError, setApprovalError] = createSignal<string | null>(null);

  const selectedSpace = () =>
    spaces().find((space) => spaceUid(space) === spaceUidValue());

  const formattedActions = (request: PendingMcpAuthorization): string => {
    const actions = request.requested_actions.map(actionLabel);
    return actions.join(locale() === "ja" ? "、" : ", ");
  };

  const loadPending = async (rawCode: string) => {
    const submittedCode = rawCode.trim();
    if (!submittedCode || requestBusy()) return;
    setRequestBusy(true);
    setRequestError(null);
    setPending(undefined);
    setSpaces([]);
    setSpaceUidValue("");
    setUnsupported(false);
    setDone(false);

    try {
      const response = await fetch(
        `/api/oauth/device/pending?user_code=${
          encodeURIComponent(submittedCode)
        }`,
      );
      if (!response.ok) {
        setRequestError(
          response.status === 400 || response.status === 403 ||
            response.status === 404
            ? t("deviceApproval.invalidCode")
            : t("deviceApproval.requestFailed"),
        );
        return;
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        setRequestError(t("deviceApproval.unverifiedRequest"));
        return;
      }
      if (!isRecord(payload)) {
        setRequestError(t("deviceApproval.unverifiedRequest"));
        return;
      }
      const deviceName = payload.device_name;
      const requestedActions = payload.requested_actions;
      const resource = payload.resource;
      const requestedSpaceUid = payload.requested_space_uid;
      if (
        typeof deviceName !== "string" || !deviceName.trim() ||
        !Array.isArray(requestedActions) || requestedActions.length === 0 ||
        !requestedActions.every((action): action is DeviceAction =>
          typeof action === "string" &&
          deviceActions.has(action as DeviceAction)
        ) ||
        !("resource" in payload) ||
        !(resource === null || typeof resource === "string") ||
        !("requested_space_uid" in payload) ||
        !(requestedSpaceUid === null || typeof requestedSpaceUid === "string")
      ) {
        setRequestError(t("deviceApproval.unverifiedRequest"));
        return;
      }
      const normalizedResource = resource;
      if (
        normalizedResource === `${location.origin}/mcp` &&
        requestedActions.includes("share")
      ) {
        setRequestError(t("deviceApproval.unverifiedRequest"));
        return;
      }
      if (
        normalizedResource !== null &&
        normalizedResource !== `${location.origin}/mcp`
      ) {
        setUnsupported(true);
        return;
      }

      const pendingRequest: PendingMcpAuthorization = {
        device_name: deviceName.trim(),
        requested_actions: requestedActions,
        resource: normalizedResource,
        requested_space_uid: requestedSpaceUid,
      };
      const availableSpaces = await spaceApi.list();
      const requestedSpace = pendingRequest.requested_space_uid
        ? availableSpaces.find((space) =>
          spaceUid(space) === pendingRequest.requested_space_uid
        )
        : undefined;
      const selected = requestedSpace ?? availableSpaces[0];

      if (pendingRequest.requested_space_uid && !requestedSpace) {
        setRequestError(t("deviceApproval.requestedSpaceUnavailable"));
        return;
      }
      if (!selected) {
        setRequestError(t("deviceApproval.noAvailableSpace"));
        return;
      }

      setUserCode(submittedCode);
      setSpaces(availableSpaces);
      setSpaceUidValue(spaceUid(selected));
      setPending(pendingRequest);
    } catch {
      setRequestError(t("deviceApproval.requestFailed"));
    } finally {
      setRequestBusy(false);
    }
  };

  onMount(() => {
    const initialCode = initialUserCode(params.user_code);
    if (initialCode.trim()) void loadPending(initialCode);
  });

  const submitCode = (event: Event) => {
    event.preventDefault();
    if (!codeInput().trim()) return;
    void loadPending(codeInput());
  };

  const requestApproval = (event: Event) => {
    event.preventDefault();
    if (!pending() || !selectedSpace() || approving()) return;
    setApprovalError(null);
    setApproveConfirmOpen(true);
  };

  const closeApproveConfirm = () => {
    if (approving()) return;
    setApprovalError(null);
    setApproveConfirmOpen(false);
  };

  const approve = async () => {
    const request = pending();
    const space = selectedSpace();
    if (!request || !space || approving()) return;
    setApprovalError(null);
    setApproving(true);
    try {
      const response = await fetch("/api/oauth/device/approve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user_code: userCode(),
          space_id: spaceUidValue(),
          granted_actions: request.requested_actions,
        }),
      });
      if (!response.ok) {
        setApprovalError(t("deviceApproval.approvalFailed"));
        return;
      }
      setApproveConfirmOpen(false);
      setDone(true);
    } catch {
      setApprovalError(t("deviceApproval.approvalFailed"));
    } finally {
      setApproving(false);
    }
  };

  const approveSummary = () => {
    const request = pending();
    const space = selectedSpace();
    if (!request || !space) return "";
    return t("deviceApproval.confirmBody", {
      device: request.device_name,
      actions: formattedActions(request),
      space: space.name,
    });
  };

  const requestType = () => pending()?.resource ? "mcp" : "cli";

  return (
    <main class="publicShell expressiveAuthShell">
      <PublicLocaleButton />
      <section
        class="publicCard expressiveAuthCard ui-stack"
        aria-busy={requestBusy()}
      >
        <PublicBrandArt />
        <h1 class="ui-page-title">
          {unsupported()
            ? t("deviceApproval.unsupportedTitle")
            : done()
            ? requestType() === "mcp"
              ? t("deviceApproval.mcpApproved")
              : t("deviceApproval.cliApproved")
            : pending()
            ? requestType() === "mcp"
              ? t("deviceApproval.mcpTitle")
              : t("deviceApproval.cliTitle")
            : t("deviceApproval.title")}
        </h1>
        <Show when={unsupported()}>
          <p class="ui-alert ui-alert-error" role="alert">
            {t("deviceApproval.unsupportedResource")}
          </p>
        </Show>
        <Show when={done()}>
          <p class="ui-alert" role="status">
            {requestType() === "mcp"
              ? t("deviceApproval.returnToMcp")
              : t("deviceApproval.returnToCli")}
          </p>
        </Show>
        <Show when={!done()}>
          <Show
            when={pending()}
            fallback={
              <>
                <form class="ui-stack-sm" onSubmit={submitCode}>
                  <label class="ui-field">
                    <span class="ui-label">
                      {t("deviceApproval.codeLabel")}
                    </span>
                    <input
                      class="ui-input"
                      type="text"
                      name="user_code"
                      autocomplete="one-time-code"
                      autocapitalize="characters"
                      spellcheck={false}
                      value={codeInput()}
                      disabled={requestBusy()}
                      onInput={(event) => {
                        setCodeInput(event.currentTarget.value);
                        setRequestError(null);
                        setUnsupported(false);
                      }}
                    />
                  </label>
                  <button
                    type="submit"
                    class="ui-button ui-button-primary"
                    aria-busy={requestBusy() || undefined}
                    disabled={requestBusy() || !codeInput().trim()}
                  >
                    {requestBusy()
                      ? t("deviceApproval.loading")
                      : t("deviceApproval.lookup")}
                  </button>
                </form>
                <Show when={requestError()}>
                  <p class="ui-alert ui-alert-error" role="alert">
                    {requestError()}
                  </p>
                </Show>
              </>
            }
          >
            {(request) => (
              <form class="ui-stack-sm" onSubmit={requestApproval}>
                <p>
                  {t("deviceApproval.requestSummary", {
                    device: request().device_name,
                    actions: formattedActions(request()),
                  })}
                </p>
                <Show
                  when={!request().requested_space_uid}
                  fallback={
                    <dl class="ui-stack-sm">
                      <div>
                        <dt class="ui-label">{t("deviceApproval.space")}</dt>
                        <dd>{selectedSpace()?.name}</dd>
                      </div>
                    </dl>
                  }
                >
                  <label class="ui-field">
                    <span class="ui-label">{t("deviceApproval.space")}</span>
                    <select
                      class="ui-select"
                      value={spaceUidValue()}
                      onChange={(event) =>
                        setSpaceUidValue(event.currentTarget.value)}
                    >
                      <For each={spaces()}>
                        {(space) => (
                          <option value={spaceUid(space)}>{space.name}</option>
                        )}
                      </For>
                    </select>
                  </label>
                </Show>
                <button
                  type="submit"
                  class="ui-button ui-button-primary"
                  aria-label={request().resource
                    ? t("deviceApproval.reviewMcp")
                    : t("deviceApproval.reviewCli")}
                  disabled={!spaceUidValue()}
                >
                  {t("deviceApproval.review")}
                </button>
                <ConfirmDestructiveAction
                  open={approveConfirmOpen()}
                  title={request().resource
                    ? t("deviceApproval.confirmMcpTitle")
                    : t("deviceApproval.confirmCliTitle")}
                  body={approveSummary()}
                  confirmLabel={request().resource
                    ? t("deviceApproval.confirmMcp")
                    : t("deviceApproval.confirmCli")}
                  confirmTone="primary"
                  presentation="expressive-consent"
                  busy={approving()}
                  error={approvalError()}
                  onConfirm={() => void approve()}
                  onClose={closeApproveConfirm}
                />
              </form>
            )}
          </Show>
        </Show>
      </section>
    </main>
  );
}
