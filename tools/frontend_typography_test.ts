import { assertEquals } from "@std/assert/equals";

const stylesheet = await Deno.readTextFile(
  new URL("../frontend/src/app.css", import.meta.url),
);

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return stylesheet.match(
    new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "m"),
  )?.[1] ?? "";
}

Deno.test("REQ-UX-TYPE-001: shared typography uses restrained tokens", () => {
  for (
    const token of [
      "--ui-type-caption: 12px;",
      "--ui-type-body: 14px;",
      "--ui-type-content: 16px;",
      "--ui-type-section: 16px;",
      "--ui-type-title: 22px;",
      "--ui-type-display: 30px;",
      "--ui-font-weight-regular: 400;",
      "--ui-font-weight-medium: 500;",
      "--ui-font-weight-strong: 600;",
    ]
  ) {
    assertEquals(stylesheet.includes(token), true, token);
  }

  const sharedRules = [
    ["body", "font-family: var(--ui-font-family);"],
    [".screenTitle h1, .ui-page-title", "font-size: var(--ui-type-title);"],
    [
      ".screenTitle h1, .ui-page-title",
      "font-weight: var(--ui-font-weight-medium);",
    ],
    [".sectionHead h2", "font-size: var(--ui-type-section);"],
    [".btn, .ui-button", "font-weight: var(--ui-font-weight-medium);"],
    [".ui-label", "font-size: var(--ui-type-body);"],
    [".ui-label", "font-weight: var(--ui-font-weight-medium);"],
    [".ui-dialog-title", "font-size: var(--ui-type-content);"],
    [".publicCard h1", "font-size: var(--ui-type-display);"],
  ] as const;

  for (const [selector, declaration] of sharedRules) {
    assertEquals(
      ruleBody(selector).includes(declaration),
      true,
      `${selector} must include ${declaration}`,
    );
  }

  assertEquals(/font-weight:\s*\d{3}\s*;/.test(stylesheet), false);
  assertEquals(/letter-spacing:\s*-/.test(stylesheet), false);
});
