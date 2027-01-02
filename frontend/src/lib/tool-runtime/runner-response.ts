import toolRunnerHtml from "./runner.html?raw";
import toolRunnerCsp from "./runner-csp.txt?raw";

const TOOL_RUNNER_PATH = "/_ugoite/tool-runner";
const TOOL_RUNNER_HTML = toolRunnerHtml;
const TOOL_RUNNER_CSP = toolRunnerCsp.trim();

export const toolRunnerResponse = (
  request: Request,
): Response | undefined => {
  const url = new URL(request.url, "http://ugoite.invalid");
  if (url.pathname !== TOOL_RUNNER_PATH) return undefined;
  const method = request.method.toUpperCase();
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
