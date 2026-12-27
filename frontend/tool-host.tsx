import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import "./src/app.css";
import { ToolDialog } from "./src/components/ToolDialog";
import { initializeLocale, t } from "./src/lib/i18n";
import type { ToolPackageReference } from "./src/lib/tool-package";

type ToolLaunch = {
  spaceId: string;
  entryId: string;
  revisionId: string;
  packageReference: ToolPackageReference;
  readOnly: boolean;
  draftPreview: boolean;
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROOT_DIGEST = /^sha256:[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const requiredId = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new TypeError(`${name} is invalid`);
  }
  return value;
};

const readPackageReference = (value: unknown): ToolPackageReference => {
  if (
    !isRecord(value) ||
    typeof value.package_field_name !== "string" ||
    value.package_field_name.length === 0 ||
    typeof value.root_digest !== "string" ||
    !ROOT_DIGEST.test(value.root_digest) ||
    typeof value.form_id !== "string" || !UUID.test(value.form_id) ||
    !Number.isSafeInteger(value.form_version) ||
    Number(value.form_version) < 1
  ) throw new TypeError("Tool Package reference is invalid");
  return {
    packageFieldName: value.package_field_name,
    rootDigest: value.root_digest,
    formId: value.form_id,
    formVersion: Number(value.form_version),
  };
};

const readLaunch = (value: unknown): ToolLaunch => {
  if (
    !isRecord(value) || typeof value.read_only !== "boolean" ||
    typeof value.draft_preview !== "boolean"
  ) {
    throw new TypeError("Tool launch is invalid");
  }
  if (value.draft_preview && !value.read_only) {
    throw new TypeError("Draft Tool preview must be read-only");
  }
  return {
    spaceId: requiredId(value.space_id, "Space ID"),
    entryId: requiredId(value.entry_id, "Entry ID"),
    revisionId: requiredId(value.revision_id, "Revision ID"),
    packageReference: readPackageReference(value.package_reference),
    readOnly: value.read_only,
    draftPreview: value.draft_preview,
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
const [closed, setClosed] = createSignal(false);
let closing = false;

const close = () => {
  if (closing) return;
  closing = true;
  setLaunch(undefined);
  setClosed(true);
  void closeSession();
};

window.addEventListener("pagehide", close);

const root = document.getElementById("tool-host");
if (!root) throw new Error("Tool host root is missing");

render(() => (
  <Show
    when={launch()}
    fallback={
      <Show
        when={failed()}
        fallback={
          <Show when={closed()}>
            <main class="publicShell">
              <section class="publicCard ui-stack-sm">
                <h1 class="ui-page-title">{t("tool.host.closed")}</h1>
                <a href="/spaces" class="btn primary">
                  {t("tool.host.openUgoite")}
                </a>
              </section>
            </main>
          </Show>
        }
      >
        <div class="ui-alert ui-alert-error" role="alert">
          {t("tool.openError")}
        </div>
      </Show>
    }
  >
    {(current) => (
      <ToolDialog
        open={true}
        spaceId={current().spaceId}
        entryId={current().entryId}
        revisionId={current().revisionId}
        packageReference={current().packageReference}
        readOnly={current().readOnly}
        draftPreview={current().draftPreview}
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
