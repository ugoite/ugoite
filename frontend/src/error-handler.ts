import type { NitroErrorHandler } from "nitro/types";

// Nitro requires a default-exported error handler. It receives the thrown
// error and may answer with a Response; the built-in Nitro handler remains
// the fallback for anything this handler does not answer.
const errorHandler: NitroErrorHandler = (error) => {
  // biome-ignore lint/style/noDefaultExport: Nitro requires default export for error handler
  // biome-ignore lint/suspicious/noConsole: Error handler should log to console
  console.error("[ugoite-error-handler] Server Error:", error);

  const isDev = process.env.NODE_ENV === "development";
  const stack = isDev
    ? `<details>
  <summary>Technical details</summary>
  <pre>${escapeHtml(error?.stack || error)}</pre>
</details>`
    : "";

  return new Response(
    `<!DOCTYPE html>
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
</html>`,
    {
      status: 503,
      statusText: "Service Unavailable",
      headers: {
        "Content-Type": "text/html; charset=UTF-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    },
  );
};

export default errorHandler;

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
