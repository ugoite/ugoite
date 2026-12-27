// #2842 automated contract only: icon-only accessible names, disabled
// anchor no-activation, no bogus aria-label on generic spans, and the 44px
// target / 390px single-row CSS rules. Real-device iPhone Safari remains an
// optional manual checklist, never a gate.
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { ActionIconBar } from "./ActionIconBar";
import { GlobalShell } from "./GlobalShell";
import { IconButton } from "./IconButton";
import { IconLink } from "./IconLink";
import { ResultPagination } from "./ResultPagination";

vi.mock("@solidjs/router", () => ({
  A: (props: { href: string; children: unknown }) => (
    <a href={props.href}>{props.children}</a>
  ),
}));

const stylesheet = () => readFileSync(join(__dirname, "..", "app.css"), "utf8");

describe("#2842 automated accessibility contract", () => {
  beforeEach(() => {
    setLocale("en");
  });

  it("gives every icon-only control an accessible name on the control itself", () => {
    const { container } = render(() => (
      <div>
        <IconButton icon="settings" label="Settings" />
        <IconLink icon="spaces" label="Spaces" href="/spaces" />
        <ActionIconBar
          label="Entry actions"
          actions={[
            { id: "save", icon: "save", label: "Save" },
            { id: "history", icon: "history", label: "History", href: "/h" },
          ]}
        />
      </div>
    ));

    expect(
      screen.getByRole("button", { name: "Settings" }).tagName,
    ).toBe("BUTTON");
    expect(screen.getByRole("link", { name: "Spaces" })).toHaveAttribute(
      "href",
      "/spaces",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "History" })).toBeInTheDocument();
    // Decorative icon slots never introduce their own names: every svg is
    // hidden from assistive technology.
    for (const svg of container.querySelectorAll("svg")) {
      expect(svg).toHaveAttribute("aria-hidden", "true");
    }
  });

  it("REQ-UX-ACTION-001: keeps icon-only utilities at 44px with visible focus", () => {
    const css = stylesheet();
    const tool = css.match(/\.tool\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(tool).toMatch(/min-width:\s*44px/);
    expect(tool).toMatch(/min-height:\s*44px/);
    expect(css).toMatch(
      /\.tool--icon-only\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*padding:\s*0;/,
    );
    expect(css).toMatch(
      /\.tool:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus,\s*var\(--brand\)\);[^}]*outline-offset:\s*-3px;/,
    );
    expect(css).toMatch(
      /\.actionbar\.compact-actions\.actionbar--icon-only\s*\{[^}]*display:\s*flex;[^}]*flex-flow:\s*row nowrap;[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;/,
    );
    expect(css).toMatch(/\.tool--icon-only\s*\{[^}]*flex:\s*0 0 44px;/);
  });

  it("never renders a disabled anchor: unavailable nav targets are omitted", () => {
    const { container } = render(() => (
      <ActionIconBar
        label="Entry actions"
        actions={[
          {
            id: "history",
            icon: "history",
            label: "History",
            href: "/history",
            disabled: true,
          },
        ]}
      />
    ));

    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector('[aria-disabled="true"]')).toBeNull();
  });

  it("keeps aria-label off generic spans and removes the decorative Konase marker", () => {
    const { container } = render(() => (
      <GlobalShell authenticated={false}>
        <p>content</p>
      </GlobalShell>
    ));

    // Global navigation does not add a decorative, non-operable Konase
    // marker. The generic span itself carries no (bogus) aria-label either.
    expect(container.querySelector("span[aria-label]")).toBeNull();
    expect(screen.queryByText("Konase")).not.toBeInTheDocument();
    expect(container.querySelector(".assistantDot")).toBeNull();
  });

  it("REQ-UX-NAV-001: declares 44px targets and a visible focus ring for icon-only links", () => {
    const css = stylesheet();
    const block = (selector: string): string => {
      const start = css.indexOf(selector);
      expect(start, `${selector} rule`).toBeGreaterThan(-1);
      const open = css.indexOf("{", start);
      const close = css.indexOf("}", open);
      return css.slice(open, close);
    };
    for (
      const selector of [
        ".tool {",
        ".pill.iconpill {",
        ".icononly {",
        ".ui-entry-tool {",
      ]
    ) {
      const declarations = block(selector);
      expect(declarations, `${selector} min-width`).toMatch(
        /min-width:\s*44px/,
      );
      expect(declarations, `${selector} min-height`).toMatch(
        /min-height:\s*44px/,
      );
    }
    expect(css).toMatch(
      /\.pill\.iconpill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus,\s*var\(--brand\)\);[^}]*outline-offset:\s*2px;/,
    );
    expect(css).toMatch(
      /\.result-pagination\.history-detail-pagination\s*\{[^}]*justify-content:\s*flex-start;[^}]*margin-top:\s*10px;/,
    );
    expect(css).toMatch(
      /\.result-pagination\.form-table-pagination\s*\{[^}]*justify-content:\s*flex-end;[^}]*margin-top:\s*24px;/,
    );
  });

  it("REQ-UX-DISMISS-001: keeps close controls at 44px with a visible focus ring", () => {
    const { container } = render(() => (
      <IconButton
        icon="close"
        label="Close"
      />
    ));
    const button = screen.getByRole("button", { name: "Close" });
    expect(button).toHaveClass("pill", "iconpill", "icononly");
    expect(container.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );

    const css = stylesheet();
    const start = css.indexOf(".pill.iconpill {");
    expect(start).toBeGreaterThan(-1);
    const open = css.indexOf("{", start);
    const close = css.indexOf("}", open);
    const declarations = css.slice(open, close);
    expect(declarations).toMatch(/min-width:\s*44px/);
    expect(declarations).toMatch(/min-height:\s*44px/);
    expect(css).toMatch(
      /\.pill\.iconpill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus,\s*var\(--brand\)\);[^}]*outline-offset:\s*2px;/,
    );
  });

  it("REQ-UX-PAGINATION-001: keeps page chevrons at 44px with a visible focus ring", () => {
    render(() => (
      <ResultPagination
        canPrevious
        canNext
        busy={false}
        previousLabel="Previous"
        nextLabel="Next"
        ariaLabel="Result pages"
        onPrevious={() => {}}
        onNext={() => {}}
      />
    ));
    expect(screen.getByRole("button", { name: "Previous" })).toHaveClass(
      "pill",
      "iconpill",
      "icononly",
    );
    expect(screen.getByRole("button", { name: "Next" })).toHaveClass(
      "pill",
      "iconpill",
      "icononly",
    );

    const css = stylesheet();
    const start = css.indexOf(".pill.iconpill {");
    expect(start).toBeGreaterThan(-1);
    const open = css.indexOf("{", start);
    const close = css.indexOf("}", open);
    const declarations = css.slice(open, close);
    expect(declarations).toMatch(/min-width:\s*44px/);
    expect(declarations).toMatch(/min-height:\s*44px/);
    expect(css).toMatch(
      /\.pill\.iconpill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus,\s*var\(--brand\)\);[^}]*outline-offset:\s*2px;/,
    );
  });

  it("keeps the one-row action bar at 390px widths", () => {
    const css = stylesheet();
    // The narrow-viewport override keeps four flexible columns with no
    // wrapping or horizontal scrolling.
    expect(css).toMatch(
      /@media\s*\(max-width:\s*560px\)[\s\S]*?\.actionbar\.compact-actions\s*\{[\s\S]*?grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/,
    );
  });
});
