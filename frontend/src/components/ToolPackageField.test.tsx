import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { ToolPackageField } from "./ToolPackageField";

describe("ToolPackageField controls", () => {
  it("shows the primary Work actions and groups package imports", () => {
    setLocale("en");
    const files = new Map([
      ["runtime/index.html", new TextEncoder().encode("<main>Tool</main>")],
    ]);
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files}
        entrypoint="runtime/index.html"
        onPreview={vi.fn()}
        onKonase={vi.fn()}
        onChange={vi.fn()}
      />
    ));

    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Konase for this Tool Work" }))
      .toBeVisible();
    expect(screen.getByLabelText("Add Package files")).toBeInTheDocument();

    const importMenu = screen.getByText("Import").closest("details");
    expect(importMenu).not.toBeNull();
    fireEvent.click(within(importMenu!).getByText("Import"));
    expect(within(importMenu!).getByText("Import folder or OCI Layout"))
      .toBeVisible();
    expect(within(importMenu!).getByText("Import ZIP archive")).toBeVisible();
  });
});
