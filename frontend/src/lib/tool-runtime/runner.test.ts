import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const runnerHtml = readFileSync(
  join(__dirname, "../../../public/tool-runner.html"),
  "utf8",
);
const runnerSource = readFileSync(join(__dirname, "runner.html"), "utf8");
const runnerCsp = readFileSync(
  join(__dirname, "runner-csp.txt"),
  "utf8",
).trim();
const appConfig = readFileSync(
  join(__dirname, "../../../vite.config.ts"),
  "utf8",
);

describe("Tool runner security boundary", () => {
  it("pins the trusted bootstrap bytes to its route-specific CSP hash", () => {
    expect(runnerHtml).toBe(runnerSource);
    const scriptStart = runnerHtml.indexOf("<script>");
    const scriptEnd = runnerHtml.indexOf("</script>", scriptStart);
    expect(scriptStart).toBeGreaterThanOrEqual(0);
    expect(scriptEnd).toBeGreaterThan(scriptStart);
    expect(runnerHtml.indexOf("<script>", scriptStart + 1)).toBe(-1);
    const bootstrapHash = createHash("sha256")
      .update(
        runnerHtml.slice(scriptStart + "<script>".length, scriptEnd),
        "utf8",
      )
      .digest("base64");

    expect(runnerCsp).toContain(`script-src 'sha256-${bootstrapHash}'`);
    expect(runnerCsp).toContain("connect-src 'none'");
    expect(runnerCsp).toContain("worker-src blob:");
    expect(runnerCsp).toContain("frame-ancestors 'self'");
    expect(runnerCsp).toContain("sandbox allow-scripts");
    expect(runnerHtml).not.toContain("allow-same-origin");
  });

  it("keeps the fixed runner out of the service worker cache", () => {
    expect(appConfig).toMatch(/globIgnores:\s*\["tool-runner\.html"\]/);
  });

  it("keeps the ordered Package program inside a dedicated Worker", () => {
    expect(runnerHtml).toContain(
      'new Worker(workerUrl, { name: "ugoite-tool" })',
    );
    expect(runnerHtml).toContain("const scripts = event.data.scripts");
    expect(runnerHtml).toContain('Object.defineProperty(self, "tool"');
    expect(runnerHtml).not.toContain("__TOOL_SOURCE__");
    expect(runnerHtml).not.toContain("event.data.source");
    expect(runnerHtml).toContain(
      "Tool Package JavaScript exceeds its total size limit",
    );
    expect(runnerHtml).toContain("event.stopImmediatePropagation()");
    expect(runnerCsp).toContain("connect-src 'none'");
    for (
      const api of [
        "tool.forms.list",
        "tool.forms.get",
        "tool.entries.query",
        "tool.entries.get",
        "tool.entries.create",
        "tool.entries.patch",
      ]
    ) {
      expect(runnerHtml).toContain(`\"${api}\"`);
    }
    expect(runnerHtml).toContain("Tool stopped responding");
    expect(runnerHtml).toContain("tool.runner.ready");
  });

  it("closes the trusted bootstrap before Tool code and blocks external I/O", () => {
    const programStart = runnerHtml.indexOf("const workerProgram =");
    const bootstrapSource = runnerHtml.indexOf(
      "workerBootstrap.toString()",
      programStart,
    );
    expect(programStart).toBeGreaterThanOrEqual(0);
    expect(bootstrapSource).toBeGreaterThan(programStart);
    expect(runnerHtml).toContain("const workerProgram =");
    expect(runnerHtml).toContain(
      "workerBootstrap.toString()})();\\n(function () {\\n",
    );
    expect(runnerHtml).toContain(
      '"use strict";\\n${source}\\n}).call(undefined);',
    );
    for (
      const disabled of [
        '"fetch"',
        '"XMLHttpRequest"',
        '"WebSocket"',
        '"EventSource"',
        '"importScripts"',
        '"Worker"',
      ]
    ) {
      expect(runnerHtml).toContain(disabled);
    }
  });
});
