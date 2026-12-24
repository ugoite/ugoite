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
  join(__dirname, "../../../app.config.ts"),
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
      .update(runnerHtml.slice(scriptStart + "<script>".length, scriptEnd), "utf8")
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

  it("keeps untrusted Tool source inside a dedicated Worker", () => {
    expect(runnerHtml).toContain(
      'new Worker(workerUrl, { name: "ugoite-tool" })',
    );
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
});
