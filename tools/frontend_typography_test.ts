import { assertEquals } from "@std/assert/equals";

const stylesheet = await Deno.readTextFile(
  new URL("../frontend/src/app.css", import.meta.url),
);
const searchSurfaceSources = await Promise.all([
  "../frontend/src/components/SearchBar.tsx",
  "../frontend/src/components/EntryBrowser.tsx",
  "../frontend/src/components/konase/KonasePanel.tsx",
  "../frontend/src/routes/spaces/[space_id]/forms/index.tsx",
  "../frontend/src/routes/spaces/[space_id]/history.tsx",
].map((path) => Deno.readTextFile(new URL(path, import.meta.url))));

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/, /g, ",\\s*");
  return [...stylesheet.matchAll(
    new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "gm"),
  )].map((match) => match[1]).join("\n");
}

Deno.test("REQ-UX-TYPE-001: shared typography uses expressive tokens", () => {
  assertEquals(stylesheet.includes("@theme inline {"), true);
  for (
    const token of [
      "--ui-type-caption: 12px;",
      "--ui-type-body: 14px;",
      "--ui-type-content: 16px;",
      "--ui-type-section: 16px;",
      "--ui-type-title-large: 22px;",
      "--ui-type-title: 28px;",
      "--ui-type-display: 36px;",
      "--ui-icon-size: 24px;",
      "--ui-font-weight-regular: 400;",
      "--ui-font-weight-medium: 500;",
      "--ui-font-weight-strong: 500;",
      "--ui-line-body: 20px;",
      "--ui-line-content: 24px;",
      "--ui-line-title-large: 28px;",
      "--ui-line-title: 36px;",
      "--ui-line-display: 44px;",
      "--ui-shape-extra-small: 4px;",
      "--ui-shape-small: 12px;",
      "--ui-shape-medium: 16px;",
      "--ui-shape-large: 24px;",
      "--ui-shape-extra-large: 32px;",
      "--ui-shape-brand-inner: calc(var(--ui-shape-extra-small) * 2);",
      "--ui-shape-expressive: 28px 16px 28px 16px;",
      "--ui-shape-expressive-hero: 40px 24px 40px 24px;",
      "--ui-shape-full: 999px;",
      "--ui-motion-fast: 120ms;",
      "--ui-motion-medium: 240ms;",
      "--ui-motion-long: 360ms;",
      "--ui-motion-easing-standard: cubic-bezier(0.2, 0, 0, 1);",
      "--ui-motion-easing-emphasized: linear(0, .22 13%, .68 32%, .94 52%, 1.016 72%, 1);",
      "--ui-motion-easing-spring: linear(0, .14 8%, .48 22%, .84 40%, 1.035 60%, .99 78%, 1.004 92%, 1);",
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
    [
      ".ui-consent-review-dialog .ui-dialog-title",
      "font-size: var(--ui-type-title-large);",
    ],
    [
      ".ui-consent-review-dialog .ui-confirm-destructive-body",
      "font-size: var(--ui-type-content);",
    ],
  ] as const;

  for (const [selector, declaration] of sharedRules) {
    assertEquals(
      ruleBody(selector).includes(declaration),
      true,
      `${selector} must include ${declaration}`,
    );
  }

  assertEquals(
    ruleBody(".ui-consent-review-dialog")
      .includes("width: min(560px, calc(100vw - 32px));"),
    true,
    "consent review uses the planned desktop width",
  );
  assertEquals(
    ruleBody(".ui-consent-review-dialog")
      .includes("border-radius: var(--ui-shape-extra-large);"),
    true,
    "consent review uses the shared expressive shape token",
  );
  assertEquals(
    ruleBody(".ui-consent-review-backdrop").includes("z-index: 90;"),
    true,
    "consent review covers the fixed locale control and page scrim",
  );
  assertEquals(
    stylesheet.includes(
      ".ui-consent-review-backdrop {\n    place-items: stretch;",
    ),
    true,
    "consent review becomes a full-screen mobile surface",
  );
  assertEquals(
    stylesheet.includes(
      ".ui-consent-review-dialog .ui-dialog-actions {\n    flex-direction: column;\n    align-items: stretch;\n    margin-top: auto;",
    ),
    true,
    "consent actions stay at the end of the full-screen mobile surface",
  );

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
  assertEquals(
    stylesheet.includes("@keyframes ui-expressive-enter"),
    true,
    "expressive entry motion is defined once for shared surfaces",
  );
  assertEquals(
    stylesheet.includes("@media (prefers-reduced-motion: reduce)"),
    true,
    "expressive motion respects the reduced-motion preference",
  );
  assertEquals(
    stylesheet.includes(
      ".btn:hover,\n  .ui-button:hover {\n    transform: none;\n  }",
    ),
    true,
    "spring button motion is removed when reduced motion is requested",
  );
  assertEquals(
    /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.localspinner\s*\{[^}]*animation:\s*none;/
      .test(
        stylesheet,
      ),
    true,
    "busy state remains visible without spinning under reduced motion",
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

Deno.test("REQ-FE-041: shared expressive control dimensions", () => {
  for (
    const token of [
      "--ui-control-height: 48px;",
      "--ui-input-height: 56px;",
      "--ui-auth-control-height: 56px;",
    ]
  ) {
    assertEquals(stylesheet.includes(token), true, token);
  }

  const sharedRules = [
    [".btn, .ui-button", "min-height: var(--ui-control-height);"],
    [".btn, .ui-button", "border-radius: var(--ui-shape-full);"],
    [".ui-button-sm", "min-height: var(--ui-control-height);"],
    [
      ".ui-input, .ui-select, .settingsMain input, .settingsMain textarea, .settingsMain select",
      "min-height: var(--ui-input-height);",
    ],
    [
      ".ui-input, .ui-select, .settingsMain input, .settingsMain textarea, .settingsMain select",
      "border-radius: var(--ui-shape-small);",
    ],
    [
      ".publicCard input, .publicCard select",
      "min-height: var(--ui-input-height);",
    ],
    [
      ".publicCard .ui-button, .publicCard > .btn, .publicCard > .tonal",
      "min-height: var(--ui-auth-control-height);",
    ],
    [".searchBox", "height: var(--ui-control-height);"],
    [".searchBox", "border-radius: var(--ui-shape-full);"],
    [".ui-search-input", "min-height: var(--ui-control-height);"],
    [".ui-search-input", "border-radius: var(--ui-shape-full);"],
    [
      ".ui-search-input",
      "background: var(--md-sys-color-surface-container-high);",
    ],
    [".searchBox", "background: var(--md-sys-color-surface-container-high);"],
    [
      ".sql-workspace__actions > .pill",
      "flex: 0 0 var(--ui-control-height);",
    ],
    [
      ".sql-workspace__actions > .pill",
      "width: var(--ui-control-height);",
    ],
    [
      ".loginError summary",
      "min-height: var(--ui-control-height);",
    ],
    [".loginError summary", "line-height: var(--ui-line-body);"],
    [".loginError summary", "padding-block: 12px;"],
  ] as const;

  for (const [selector, declaration] of sharedRules) {
    assertEquals(
      ruleBody(selector).includes(declaration),
      true,
      `${selector} must include ${declaration}`,
    );
  }

  for (const [index, source] of searchSurfaceSources.entries()) {
    assertEquals(
      source.includes("ui-search-input"),
      true,
      `search surface source ${index + 1} must use the shared search control`,
    );
  }
});
