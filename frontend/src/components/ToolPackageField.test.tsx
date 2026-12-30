import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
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
    expect(screen.getByRole("button", { name: "Add Package files" }))
      .toBeVisible();

    const importMenu = screen.getByText("Import").closest("details");
    expect(importMenu).not.toBeNull();
    fireEvent.click(within(importMenu!).getByText("Import"));
    expect(within(importMenu!).getByText("Import folder or OCI Layout"))
      .toBeVisible();
    expect(within(importMenu!).getByText("Import ZIP archive")).toBeVisible();
  });

  it("keeps the file input out of tab order and returns focus to Add", async () => {
    setLocale("en");
    const onChange = vi.fn();
    const { container } = render(() => (
      <ToolPackageField
        label="Tool Package"
        files={new Map([
          ["runtime/index.html", new TextEncoder().encode("<main />")],
        ])}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));
    const addButton = screen.getByRole("button", { name: "Add Package files" });
    const fileInput = container.querySelector<HTMLInputElement>(
      ".tool-package-field__header input.ui-sr-only",
    );
    expect(fileInput).not.toBeNull();
    expect(fileInput!.tabIndex).toBe(-1);
    const clickInput = vi.spyOn(fileInput!, "click").mockImplementation(
      () => {},
    );
    fireEvent.click(addButton);
    expect(clickInput).toHaveBeenCalledTimes(1);
    fileInput!.focus();
    fileInput!.dispatchEvent(new Event("cancel", { bubbles: true }));
    await waitFor(() => expect(addButton).toHaveFocus());

    const file = new File(["added"], "added.js");
    Object.defineProperty(fileInput!, "files", { value: [file] });
    fileInput!.focus();
    fireEvent.change(fileInput!);

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(addButton).toHaveFocus());
    expect(
      new TextDecoder().decode(
        onChange.mock.calls[0][0].get("runtime/added.js"),
      ),
    ).toBe("added");
  });
});
