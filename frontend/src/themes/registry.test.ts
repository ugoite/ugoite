import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

function roleBlock(selector: string, css: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
}

function colorValue(block: string, role: string): string {
  const value = block.match(
    new RegExp(`--md-sys-color-${role}:\\s*(#[\\da-f]{6})`, "i"),
  )?.[1];
  if (!value) throw new Error(`Missing color role ${role}`);
  return value;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) =>
    Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
  ).map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(background: string, foreground: string): number {
  const values = [luminance(background), luminance(foreground)].sort((a, b) =>
    b - a
  );
  return (values[0] + 0.05) / (values[1] + 0.05);
}

describe("Material Design 3 system", () => {
  const css = fs.readFileSync(
    path.resolve(process.cwd(), "src/app.css"),
    "utf8",
  );
  it("uses shared semantic color roles in light and dark palettes", () => {
    for (
      const role of [
        "primary",
        "on-primary",
        "primary-container",
        "on-primary-container",
        "error",
        "on-error",
        "error-container",
        "on-error-container",
        "background",
        "on-background",
        "surface",
        "on-surface",
        "surface-container-low",
        "outline",
        "outline-variant",
        "success",
        "on-success",
        "warning",
        "on-warning",
      ]
    ) {
      expect(css).toContain(`--md-sys-color-${role}:`);
    }
    expect(css).toMatch(/--bg:\s*var\(--md-sys-color-background\)/);
    expect(css).toMatch(
      /--panel:\s*var\(--md-sys-color-surface-container-lowest\)/,
    );
    expect(css).toMatch(/--ink:\s*var\(--md-sys-color-on-surface\)/);
    expect(css).toMatch(/--line:\s*var\(--md-sys-color-outline-variant\)/);
  });
  it("keeps paired text and container roles readable in both modes", () => {
    const pairs = [
      ["primary", "on-primary"],
      ["primary-container", "on-primary-container"],
      ["secondary", "on-secondary"],
      ["secondary-container", "on-secondary-container"],
      ["tertiary", "on-tertiary"],
      ["error", "on-error"],
      ["error-container", "on-error-container"],
      ["success", "on-success"],
      ["success-container", "on-success-container"],
      ["warning", "on-warning"],
      ["warning-container", "on-warning-container"],
      ["background", "on-background"],
      ["surface", "on-surface"],
      ["surface-variant", "on-surface-variant"],
      ["inverse-surface", "inverse-on-surface"],
    ] as const;
    const palettes = [
      ["light", roleBlock(":root", css)],
      ["dark", roleBlock(':root[data-color-mode="dark"]', css)],
    ] as const;

    for (const [mode, block] of palettes) {
      for (const [background, foreground] of pairs) {
        expect(
          contrastRatio(
            colorValue(block, background),
            colorValue(block, foreground),
          ),
          `${mode} ${foreground} on ${background}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it("uses the approved shell dimensions and responsive breakpoint", () => {
    expect(css).toContain("grid-template-columns: 228px minmax(0, 1fr)");
    const topBar = css.match(/\.topbar\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(topBar).toMatch(/height:\s*58px/);
    expect(css).toContain("max-width: 1280px");
    expect(css).toContain("@media (max-width: 899px)");
    const bottomNavHeightRules = [...css.matchAll(/\.bottomNav\s*\{([^}]*)\}/g)]
      .map((match) => match[1])
      .filter((block) => /height:\s*calc\(/.test(block));
    expect(bottomNavHeightRules).toHaveLength(1);
    expect(bottomNavHeightRules[0]).toMatch(/height:\s*calc\(66px/);
  });
  it("provides one expressive shape and motion system for shared surfaces", () => {
    expect(css).toContain("--ui-shape-expressive: 28px 16px 28px 16px");
    expect(css).toContain("--ui-shape-expressive-hero: 40px 24px 40px 24px");
    expect(css).toContain("--ui-motion-medium: 240ms");
    expect(css).toContain(
      "--ui-motion-easing-emphasized: linear(0, .22 13%, .68 32%, .94 52%, 1.016 72%, 1)",
    );
    expect(css).toContain(
      "--ui-motion-easing-spring: linear(0, .14 8%, .48 22%, .84 40%, 1.035 60%, .99 78%, 1.004 92%, 1)",
    );
    expect(css).toMatch(
      /\.btn,\s*\.ui-button\s*\{[^}]*transform var\(--ui-motion-medium\) var\(--ui-motion-easing-spring\)/s,
    );
    expect(css).toMatch(
      /\.navItem\s*\{[^}]*transform var\(--ui-motion-medium\) var\(--ui-motion-easing-spring\)/s,
    );
    expect(css).toMatch(
      /\.btn:hover,\s*\.ui-button:hover\s*\{[^}]*transform:\s*translateY\(-1px\)/s,
    );
    expect(css).toContain(
      ".btn:hover,\n  .ui-button:hover {\n    transform: none;\n  }",
    );
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.navItem:hover\s*\{\s*transform:\s*none;/,
    );
    expect(css).toContain("@keyframes ui-expressive-enter");
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(css).not.toContain("Quiet Motion");
  });
  it("does not import the retired theme stylesheets", () => {
    expect(css).not.toContain("themes/classic.css");
    expect(css).not.toContain("themes/materialize.css");
    expect(css).not.toContain("themes/pop.css");
  });
  it("keeps dark-mode roles explicit without theme or accent variants", () => {
    expect(css).toContain(':root[data-color-mode="dark"]');
    expect(css).toMatch(/--md-sys-color-surface:\s*#[\da-f]{6}/i);
    expect(css).toMatch(/--md-sys-color-on-surface:\s*#[\da-f]{6}/i);
    expect(css).toMatch(/--md-sys-color-outline:\s*#[\da-f]{6}/i);
    expect(css).not.toContain("data-ui-theme");
    expect(css).not.toContain("data-primary-color");
  });
});
