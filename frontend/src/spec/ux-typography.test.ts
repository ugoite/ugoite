/* @vitest-environment node */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stylesheet = readFileSync(path.join(__dirname, "../app.css"), "utf8");

const ruleBody = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return stylesheet.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
};

describe("Ugoite shared typography", () => {
  it("defines one compact type and weight scale", () => {
    for (const token of [
      "--ui-type-caption: 12px;",
      "--ui-type-body: 14px;",
      "--ui-type-content: 16px;",
      "--ui-type-section: 16px;",
      "--ui-type-title: 22px;",
      "--ui-type-display: 30px;",
      "--ui-font-weight-regular: 400;",
      "--ui-font-weight-medium: 500;",
      "--ui-font-weight-strong: 600;",
    ]) {
      expect(stylesheet, token).toContain(token);
    }
  });

  it("uses shared tokens for page, section, control, and dialog hierarchy", () => {
    expect(ruleBody("body")).toContain("font-family: var(--ui-font-family);");
    expect(ruleBody(".screenTitle h1, .ui-page-title")).toContain(
      "font-size: var(--ui-type-title);",
    );
    expect(ruleBody(".screenTitle h1, .ui-page-title")).toContain(
      "font-weight: var(--ui-font-weight-medium);",
    );
    expect(ruleBody(".sectionHead h2")).toContain(
      "font-size: var(--ui-type-section);",
    );
    expect(ruleBody(".btn, .ui-button")).toContain(
      "font-weight: var(--ui-font-weight-medium);",
    );
    expect(ruleBody(".ui-label")).toContain(
      "font-size: var(--ui-type-body);",
    );
    expect(ruleBody(".ui-label")).toContain(
      "font-weight: var(--ui-font-weight-medium);",
    );
    expect(ruleBody(".ui-dialog-title")).toContain(
      "font-size: var(--ui-type-content);",
    );
    expect(ruleBody(".publicCard h1")).toContain(
      "font-size: var(--ui-type-display);",
    );
  });

  it("avoids ad hoc weights and compressed letter spacing", () => {
    expect(stylesheet).not.toMatch(/font-weight:\s*\d{3}\s*;/);
    expect(stylesheet).not.toMatch(/letter-spacing:\s*-/);
  });
});
