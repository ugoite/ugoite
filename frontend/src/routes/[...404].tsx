import { GlobalShell } from "~/components/GlobalShell";
import { PageHeader } from "~/components/PageHeader";
import { getDocsiteHref } from "~/lib/docsite-links";

const docsHref = getDocsiteHref(
  "/docs/get-started",
  "docs/get-started/index.md",
);

export default function NotFound() {
  return (
    <GlobalShell authenticated={false}>
      <PageHeader
        title={<h1>Page not found</h1>}
        actions={
          <>
            <a href="/" class="btn primary">Home</a>
            <a href={docsHref} class="btn" target="_blank" rel="noopener">
              Docs
            </a>
          </>
        }
      />
    </GlobalShell>
  );
}
