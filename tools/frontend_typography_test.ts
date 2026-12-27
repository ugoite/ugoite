import { assertEquals } from "@std/assert/equals";

const stylesheet = await Deno.readTextFile(
  new URL("../frontend/src/app.css", import.meta.url),
);

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/, /g, ",\\s*");
  return [...stylesheet.matchAll(
    new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "gm"),
  )].map((match) => match[1]).join("\n");
}

Deno.test("REQ-UX-TYPE-001: shared typography uses restrained tokens", () => {
  assertEquals(stylesheet.includes("@theme inline {"), true);
  for (
    const token of [
      "--ui-type-caption: 12px;",
      "--ui-type-body: 14px;",
      "--ui-type-content: 16px;",
      "--ui-type-section: 16px;",
      "--ui-type-title-large: 22px;",
      "--ui-type-title: 24px;",
      "--ui-type-display: 32px;",
      "--ui-icon-size: 24px;",
      "--ui-font-weight-regular: 400;",
      "--ui-font-weight-medium: 500;",
      "--ui-font-weight-strong: 500;",
      "--ui-line-body: 20px;",
      "--ui-line-content: 24px;",
      "--ui-line-title-large: 28px;",
      "--ui-line-title: 32px;",
      "--ui-line-display: 40px;",
      "--ui-shape-extra-small: 4px;",
      "--ui-shape-small: 8px;",
      "--ui-shape-medium: 12px;",
      "--ui-shape-large: 16px;",
      "--ui-shape-extra-large: 28px;",
      "--ui-shape-full: 999px;",
      "--text-xs: var(--ui-type-caption);",
      "--text-sm: var(--ui-type-body);",
      "--text-base: var(--ui-type-content);",
      "--text-lg: var(--ui-type-title-large);",
      "--text-xl: var(--ui-type-title);",
      "--text-2xl: var(--ui-type-display);",
      "--md-sys-color-primary:",
      "--md-sys-color-on-primary:",
      "--md-sys-color-error:",
      "--md-sys-color-on-error:",
      "--md-sys-color-surface-container-low:",
      "--md-sys-color-outline-variant:",
    ]
  ) {
    assertEquals(stylesheet.includes(token), true, token);
  }

  const sharedRules = [
    ["body", "font-family: var(--ui-font-family);"],
    [".screenTitle h1, .ui-page-title", "font-size: var(--ui-type-title);"],
    [
      ".screenTitle h1, .ui-page-title",
      "font-weight: var(--ui-font-weight-regular);",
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
  const fontSizes = [...stylesheet.matchAll(/font-size:\s*([^;]+);/g)].map((
    match,
  ) => match[1].trim());
  for (const fontSize of fontSizes) {
    assertEquals(
      /^var\(--ui-(?:type-[\w-]+|icon-size)\)$/.test(fontSize),
      true,
      `font size must use a shared type role: ${fontSize}`,
    );
  }
  const radii = [...stylesheet.matchAll(/border-radius:\s*([^;]+);/g)].map((
    match,
  ) => match[1]);
  assertEquals(
    radii.some((radius) => /\d+(?:\.\d+)?(?:px|rem)/.test(radius)),
    false,
    "shape values must use shared Material 3 shape roles",
  );
  assertEquals(/letter-spacing:\s*-/.test(stylesheet), false);
  assertEquals(stylesheet.includes(':root[data-color-mode="dark"] {'), true);
  assertEquals(
    stylesheet.includes(".ui-button-primary.ui-button-danger"),
    true,
  );
  assertEquals(
    stylesheet.includes("background: var(--md-sys-color-error)"),
    true,
  );
  assertEquals(
    stylesheet.includes("color: var(--md-sys-color-on-error)"),
    true,
  );
  assertEquals(/linear-gradient\(/.test(stylesheet), false);
  assertEquals(/^a:hover\s*\{/m.test(stylesheet), false);
  assertEquals(
    stylesheet.includes(".primary:active:not(:disabled)"),
    true,
    "primary actions keep their paired on-primary color while pressed",
  );
  const entrySavePressed = ruleBody(
    ".ui-entry-tool-primary:active:not(:disabled)",
  );
  assertEquals(
    entrySavePressed.includes("var(--md-sys-color-on-primary)"),
    true,
    "Entry save pressed state keeps the on-primary foreground",
  );
  assertEquals(
    entrySavePressed.includes("var(--md-sys-color-primary)"),
    true,
    "Entry save pressed state uses the primary surface",
  );
  assertEquals(
    stylesheet.includes(
      "--ui-surface-raised: var(--md-sys-color-surface-container-high);",
    ),
    true,
    "selected tool files use a defined M3 surface role",
  );
  const componentStyles = stylesheet.slice(stylesheet.indexOf("* {"));
  assertEquals(
    /#[\da-f]{3,8}\b|rgba?\(/i.test(componentStyles),
    false,
    "surface styles must use shared semantic color roles",
  );
});
