import { GlobalShell } from "~/components/GlobalShell";
import { PageHeader } from "~/components/PageHeader";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";

const docsHref = getDocsiteHref(
  "/docs/get-started",
  "docs/get-started/index.md",
);

export default function NotFound() {
  return (
    <GlobalShell authenticated={false}>
      <PageHeader
        title={<h1>{t("page.notFound")}</h1>}
        actions={
          <>
            <a href="/" class="ui-button ui-button-primary">
              {t("nav.home")}
            </a>
            <a
              href={docsHref}
              class="ui-button ui-button-text"
              target="_blank"
              rel="noopener"
            >
              {t("account.docs")}
            </a>
          </>
        }
      />
    </GlobalShell>
  );
}
