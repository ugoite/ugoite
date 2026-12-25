// @refresh skip
import { eventHandler } from "vinxi/http";
import { brandIconLinksHtml } from "~/lib/brand-icon-links";
import toolRunnerHtml from "~/lib/tool-runtime/runner.html?raw";
import toolRunnerCsp from "~/lib/tool-runtime/runner-csp.txt?raw";

const TOOL_RUNNER_PATH = "/_ugoite/tool-runner";
const TOOL_RUNNER_HTML = toolRunnerHtml;
const TOOL_RUNNER_CSP = toolRunnerCsp.trim();

type ToolRunnerRequestEvent = {
  node?: { req?: { url?: string; method?: string } };
  req?: { url?: string; method?: string };
};

export const toolRunnerResponse = (event: unknown): Response | undefined => {
  const requestEvent = event as ToolRunnerRequestEvent;
  const request = requestEvent.node?.req ?? requestEvent.req;
  if (typeof request?.url !== "string") return undefined;
  const url = new URL(request.url, "http://ugoite.invalid");
  if (url.pathname !== TOOL_RUNNER_PATH) return undefined;
  const method = request.method?.toUpperCase() ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  }
  return new Response(method === "HEAD" ? null : TOOL_RUNNER_HTML, {
    headers: {
      "cache-control": "no-store",
      "content-security-policy": TOOL_RUNNER_CSP,
      "content-type": "text/html; charset=utf-8",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "SAMEORIGIN",
    },
  });
};

type ManifestAsset = {
  attrs: Record<string, string>;
  tag: string;
  children?: string;
};

export type APIEvent = {
  request: Request;
  response?: Response;
  params?: Record<string, string>;
  nativeEvent?: unknown;
  context?: Record<string, unknown>;
};

export type HandlerOptions = {
  mode?: "sync" | "stream" | "async";
  nonce?: string;
  onCompleteAll?: (options: { write: (value: string) => void }) => void;
  onCompleteShell?: (options: { write: (value: string) => void }) => void;
};

export type DocumentComponentProps = {
  assets: unknown;
  scripts: unknown;
  children: unknown;
};

export type PageEvent = APIEvent & {
  assets: ManifestAsset[];
  manifest: unknown;
  router: {
    submission: unknown;
  };
  routes: unknown[];
  complete: boolean;
  $islands: Set<unknown>;
  nonce?: string;
  response: Response;
};

const buildClientBootHtml = async (): Promise<string> => {
  const env = (import.meta as unknown as {
    env: {
      MANIFEST?: Record<string, any>;
    };
  }).env;
  const clientManifest = env.MANIFEST?.client;
  const clientHandler = clientManifest?.handler;
  const clientInput = clientHandler
    ? clientManifest.inputs[clientHandler]
    : "/_build/client.js";
  const scriptPath = clientInput && typeof clientInput !== "string"
    ? clientInput.output.path
    : "/_build/client.js";
  const serializableManifest = clientManifest?.json
    ? await clientManifest.json()
    : Object.fromEntries(
      await Promise.all(
        Object.entries(clientManifest?.inputs ?? {}).map(async (
          [name, input],
        ) => {
          const manifestInput = input as {
            output: { path: string };
            assets: () => Promise<unknown[]>;
          };
          return [
            name,
            {
              output: { path: manifestInput.output.path },
              assets: await manifestInput.assets(),
            },
          ];
        }),
      ),
    );
  const manifestScript = `window.manifest = ${
    JSON.stringify(serializableManifest)
  }`;

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${brandIconLinksHtml()}
    <script>${manifestScript}</script>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="${scriptPath}"></script>
  </body>
</html>`;
};

export function createHandler(
  _fn: (context: PageEvent) => unknown,
  _options?: HandlerOptions,
) {
  return eventHandler(async (event) => {
    const runner = toolRunnerResponse(event);
    if (runner) return runner;
    return new Response(await buildClientBootHtml(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
      },
    });
  });
}

export function StartServer(_props: {
  document: (props: DocumentComponentProps) => unknown;
}) {
  return null;
}
