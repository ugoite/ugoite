import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import "./src/app.css";
import { ToolDialog } from "./src/components/ToolDialog";
import { initializeLocale, t } from "./src/lib/i18n";
import type { HtmlToolSource } from "./src/lib/tool-source";

type ToolLaunch = {
  spaceId: string;
  entryId: string;
  revisionId: string;
  source: HtmlToolSource;
  readOnly: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const requiredId = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new TypeError(`${name} is invalid`);
  }
  return value;
};

const readSource = (value: unknown): HtmlToolSource => {
  if (typeof value === "string") {
    if (new TextEncoder().encode(value).byteLength > 1_000_000) {
      throw new TypeError("Tool source is invalid");
    }
    return {
      sourceFieldName: "",
      source: value,
      formId: "",
      formVersion: 0,
    };
  }
  if (
    isRecord(value) && typeof value.source === "string" &&
    new TextEncoder().encode(value.source).byteLength <= 1_000_000 &&
    typeof value.sourceFieldName === "string" &&
    typeof value.formId === "string" && Number.isInteger(value.formVersion)
  ) {
    return {
      sourceFieldName: value.sourceFieldName,
      source: value.source,
      formId: value.formId,
      formVersion: value.formVersion as number,
    };
  }
  throw new TypeError("Tool source is invalid");
};

const readLaunch = (value: unknown): ToolLaunch => {
  if (!isRecord(value) || typeof value.read_only !== "boolean") {
    throw new TypeError("Tool launch is invalid");
  }
  return {
    spaceId: requiredId(value.space_id, "Space ID"),
    entryId: requiredId(value.entry_id, "Entry ID"),
    revisionId: requiredId(value.revision_id, "Revision ID"),
    source: readSource(value.source),
    readOnly: value.read_only,
  };
};

const exchangeSession = async (token: string): Promise<ToolLaunch> => {
  const response = await fetch("/api/session/exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Tool session could not be opened");
  return readLaunch(await response.json());
};

const closeSession = async (): Promise<void> => {
  try {
    await fetch("/api/session/close", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      keepalive: true,
    });
  } catch {
    // The CLI also expires an idle or disconnected loopback session.
  }
};

initializeLocale();

const [launch, setLaunch] = createSignal<ToolLaunch>();
const [failed, setFailed] = createSignal(false);
let closing = false;

const close = () => {
  if (closing) return;
  closing = true;
  setLaunch(undefined);
  void closeSession();
};

window.addEventListener("pagehide", close);

const root = document.getElementById("tool-host");
if (!root) throw new Error("Tool host root is missing");

render(() => (
  <Show
    when={launch()}
    fallback={failed()
      ? (
        <div class="ui-alert ui-alert-error" role="alert">
          {t("tool.openError")}
        </div>
      )
      : null}
  >
    {(current) => (
      <ToolDialog
        open={true}
        spaceId={current().spaceId}
        entryId={current().entryId}
        revisionId={current().revisionId}
        source={current().source}
        readOnly={current().readOnly}
        onClose={close}
      />
    )}
  </Show>
), root);

const launchToken = new URLSearchParams(location.hash.slice(1)).get("token");
history.replaceState(null, "", `${location.pathname}${location.search}`);
if (!launchToken || launchToken.length > 256) {
  setFailed(true);
} else {
  void exchangeSession(launchToken).then(setLaunch).catch(() =>
    setFailed(true)
  );
}
