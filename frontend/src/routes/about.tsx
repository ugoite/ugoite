import { onMount } from "solid-js";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";

export const aboutDocsHref = getDocsiteHref(
  "/docs/get-started",
  "docs/get-started/index.md",
);

// The in-app About page was removed: documentation is the single authority
// for product overview copy. Bookmarks and deep links to /about land here
// and continue to Docs; there is no About entry in any navigation shell.
export default function AboutRedirectRoute() {
  onMount(() => {
    window.location.replace(aboutDocsHref);
  });

  return (
    <main class="ui-page text-center mx-auto">
      <h1 class="ui-page-title my-10">Ugoite</h1>
      <a href={aboutDocsHref} class="ui-button ui-button-primary">
        {t("account.docs")}
      </a>
    </main>
  );
}
