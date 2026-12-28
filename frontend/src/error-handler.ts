import { setResponseHeader, setResponseStatus } from "vinxi/http";

/**
 * Fundamental solution for SolidStart/Vinxi ERR_HTTP_HEADERS_SENT
 * This error handler checks if headers have already been sent before attempting to set them.
 */
// biome-ignore lint/style/noDefaultExport: Nitro requires default export for error handler
// biome-ignore lint/suspicious/noExplicitAny: handler for Nitro/Vinxi
export default function errorHandler(error: any, event: any) {
  // 1. Check if headers are already sent
  if (event.node?.res?.headersSent || event.res?.headersSent) {
    // biome-ignore lint/suspicious/noConsole: Error handler should log to console
    console.error(
      "[ugoite-error-handler] Error occurring after headers sent:",
      error,
    );
    if (event.node?.res && !event.node.res.writableEnded) {
      event.node.res.end();
    }
    return;
  }

  // 2. Clear out any state if possible (though we can't easily reset headers)
  // biome-ignore lint/suspicious/noConsole: Error handler should log to console
  console.error("[ugoite-error-handler] Server Error:", error);

  try {
    setResponseStatus(event, 503, "Service Unavailable");
    setResponseHeader(event, "Content-Type", "text/html; charset=UTF-8");
    setResponseHeader(
      event,
      "Cache-Control",
      "no-cache, no-store, must-revalidate",
    );

    const isDev = process.env.NODE_ENV === "development";
    const stack = isDev
      ? `<details>
  <summary>Technical details</summary>
  <pre>${escapeHtml(error?.stack || error)}</pre>
</details>`
      : "";

    event.node.res.end(`<!DOCTYPE html>
<html>
<head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>Service unavailable · Ugoite</title>
    <style>
      :root {
        color-scheme: light dark;
        --md-sys-color-background: #f9f9ff;
        --md-sys-color-on-background: #191b23;
        --md-sys-color-surface-container-low: #f3f3fa;
        --md-sys-color-surface-container-high: #e7e7ee;
        --md-sys-color-on-surface-variant: #454650;
        --md-sys-color-outline: #757680;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --md-sys-color-background: #11131a;
          --md-sys-color-on-background: #e2e2eb;
          --md-sys-color-surface-container-low: #191b23;
          --md-sys-color-surface-container-high: #282a32;
          --md-sys-color-on-surface-variant: #c6c6d0;
          --md-sys-color-outline: #8f909a;
        }
      }
      * { box-sizing: border-box; }
      body {
        min-height: 100vh;
        margin: 0;
        padding: 24px;
        display: grid;
        place-items: center;
        background: var(--md-sys-color-background);
        color: var(--md-sys-color-on-background);
        font-family: "Noto Sans JP", Inter, ui-sans-serif, system-ui, sans-serif;
        font-size: 14px;
        line-height: 20px;
      }
      main {
        width: min(100%, 560px);
        padding: 32px;
        border-radius: 28px;
        background: var(--md-sys-color-surface-container-low);
      }
      h1 {
        margin: 0;
        font-size: 24px;
        line-height: 32px;
        font-weight: 500;
      }
      p { margin: 16px 0 0; }
      details { margin-top: 24px; }
      summary {
        color: var(--md-sys-color-on-surface-variant);
        cursor: pointer;
      }
      summary:focus-visible {
        outline: 2px solid var(--md-sys-color-outline);
        outline-offset: 4px;
      }
      pre {
        max-height: 40vh;
        overflow: auto;
        padding: 16px;
        border-radius: 12px;
        background: var(--md-sys-color-surface-container-high);
        font: 12px/16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
    </style>
</head>
<body>
    <main>
      <h1>Service unavailable</h1>
      <p>Try again later.</p>
      ${stack}
    </main>
</body>
</html>`);
  } catch (e) {
    // biome-ignore lint/suspicious/noConsole: Error handler should log to console
    console.error("[ugoite-error-handler] Fatal error in error handler:", e);
    if (event.node?.res && !event.node.res.writableEnded) {
      event.node.res.end("Internal Server Error");
    }
  }
}

function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}
