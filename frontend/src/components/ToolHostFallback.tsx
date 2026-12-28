import { t } from "~/lib/i18n";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";

export function ToolHostFallback(props: {
  state: "closed" | "failed" | "loading";
}) {
  if (props.state === "loading") {
    return (
      <main class="publicShell">
        <section class="publicCard" aria-busy="true">
          <LocalBusyIndicator label={t("tool.host.loading")} />
        </section>
      </main>
    );
  }

  return (
    <main class="publicShell">
      <section
        class="publicCard ui-stack-sm"
        aria-labelledby="tool-host-title"
      >
        <h1 id="tool-host-title" class="ui-page-title">
          {props.state === "closed"
            ? t("tool.host.closed")
            : t("tool.host.title")}
        </h1>
        {props.state === "failed" && (
          <p class="ui-alert ui-alert-error" role="alert">
            {t("tool.openError")}
          </p>
        )}
        <a href="/spaces" class="ui-button ui-button-primary">
          {t("tool.host.openUgoite")}
        </a>
      </section>
    </main>
  );
}
