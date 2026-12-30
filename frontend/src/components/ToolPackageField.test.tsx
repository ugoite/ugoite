import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { setLocale } from "~/lib/i18n";
import { ToolPackageField } from "./ToolPackageField";

vi.mock("~/lib/ugoite-client/protocol", () => ({
  inspectToolPackageManifestV1: vi.fn(),
}));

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
    expect(
      screen.getByRole("button", { name: "Add Package files" }),
    ).toBeVisible();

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

  it("requires explicit confirmation before replacing a normalized path collision", async () => {
    const oldBytes = new TextEncoder().encode("old tool");
    const files = new Map([["runtime/index.html", oldBytes]]);
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    const input = document.querySelector<HTMLInputElement>(
      ".tool-package-field__header input.ui-sr-only",
    )!;
    fireEvent.change(input, {
      target: { files: [new File(["replacement"], "index.html")] },
    });

    const collision = screen.getByRole("group", {
      name: "Replace matching Package files?",
    });
    const cancelButton = within(collision).getByRole("button", {
      name: "Cancel",
    });
    await waitFor(() => expect(cancelButton).toHaveFocus());
    expect(collision).toHaveAttribute("aria-live", "polite");
    expect(within(collision).getByText("runtime/index.html")).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(files.get("runtime/index.html")).toBe(oldBytes);

    fireEvent.click(cancelButton);
    expect(onChange).not.toHaveBeenCalled();
    expect(files.get("runtime/index.html")).toBe(oldBytes);
    expect(screen.getByRole("button", { name: "Add Package files" }))
      .toHaveFocus();
  });

  it("replaces all confirmed collisions together and keeps the selected entrypoint", async () => {
    const files = new Map([
      ["runtime/index.html", new TextEncoder().encode("old entry")],
      ["runtime/style.css", new TextEncoder().encode("old style")],
    ]);
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    const input = document.querySelector<HTMLInputElement>(
      ".tool-package-field__header input.ui-sr-only",
    )!;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["new entry"], "INDEX.html"),
          new File(["new style"], "style.css"),
        ],
      },
    });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Replace files" }));

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const [next, nextEntrypoint] = onChange.mock.calls[0];
    expect(nextEntrypoint).toBe("runtime/INDEX.html");
    expect(new TextDecoder().decode(next.get("runtime/INDEX.html")))
      .toBe("new entry");
    expect(new TextDecoder().decode(next.get("runtime/style.css")))
      .toBe("new style");
  });

  it("refreshes confirmation when Work changes while a collision prompt is open", async () => {
    const [files, setFiles] = createSignal(
      new Map([[
        "runtime/index.html",
        new TextEncoder().encode("old entry"),
      ]]),
    );
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files()}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    const input = document.querySelector<HTMLInputElement>(
      ".tool-package-field__header input.ui-sr-only",
    )!;
    fireEvent.change(input, {
      target: {
        files: [
          new File(["new entry"], "index.html"),
          new File(["new style"], "style.css"),
        ],
      },
    });
    const collision = screen.getByRole("group", {
      name: "Replace matching Package files?",
    });
    expect(within(collision).getByText("runtime/index.html")).toBeVisible();
    expect(within(collision).queryByText("runtime/style.css"))
      .not.toBeInTheDocument();

    setFiles(
      new Map([
        ...files(),
        ["runtime/style.css", new TextEncoder().encode("remote style")],
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Replace files" }));

    await waitFor(() =>
      expect(within(collision).getByText("runtime/style.css")).toBeVisible()
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Replace files" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(
      new TextDecoder().decode(
        onChange.mock.calls[0][0].get("runtime/style.css"),
      ),
    ).toBe("new style");
  });

  it("keeps rename collisions inline and returns focus to the path", async () => {
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={new Map([
          ["runtime/index.html", new TextEncoder().encode("entry")],
          ["runtime/other.html", new TextEncoder().encode("other")],
        ])}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "runtime/other.html" }));
    const pathInput = screen.getByRole("textbox", {
      name: "Package file path",
    });
    fireEvent.input(pathInput, { target: { value: "runtime/INDEX.html" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename file" }));

    await waitFor(() => expect(pathInput).toHaveFocus());
    expect(pathInput).toHaveAttribute("aria-invalid", "true");
    expect(pathInput).toHaveValue("runtime/INDEX.html");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "A file with that path already exists",
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows a missing entrypoint after removal without promoting another HTML file", () => {
    const [files, setFiles] = createSignal(
      new Map([
        ["runtime/index.html", new TextEncoder().encode("entry")],
        ["runtime/other.html", new TextEncoder().encode("other")],
      ]),
    );
    const [entrypoint, setEntrypoint] = createSignal("runtime/index.html");
    const onChange = vi.fn(
      (nextFiles: Map<string, Uint8Array>, next: string) => {
        setFiles(nextFiles);
        setEntrypoint(next);
      },
    );
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files()}
        entrypoint={entrypoint()}
        onPreview={vi.fn()}
        onChange={onChange}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));

    expect(screen.getByRole("status")).toHaveTextContent("Entrypoint missing");
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
    const [nextFiles, nextEntrypoint] = onChange.mock.calls[0];
    expect([...nextFiles.keys()]).toEqual(["runtime/other.html"]);
    expect(nextEntrypoint).toBe("");
  });

  it("shows binary path and byte size without a text editor", () => {
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={new Map([
          ["runtime/image.bin", new Uint8Array([0xff, 0xfe, 0x80, 0x81])],
        ])}
        entrypoint=""
        onChange={vi.fn()}
      />
    ));

    expect(screen.getByText("Binary file · 4 bytes")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "runtime/image.bin" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Entrypoint missing");
  });

  it("does not promote a different HTML file when the current entrypoint is renamed to a non-HTML path", () => {
    const [files, setFiles] = createSignal(
      new Map([
        ["runtime/index.html", new TextEncoder().encode("entry")],
        ["runtime/other.html", new TextEncoder().encode("other")],
      ]),
    );
    const [entrypoint, setEntrypoint] = createSignal("runtime/index.html");
    const onChange = vi.fn(
      (nextFiles: Map<string, Uint8Array>, next: string) => {
        setFiles(nextFiles);
        setEntrypoint(next);
      },
    );
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files()}
        entrypoint={entrypoint()}
        onPreview={vi.fn()}
        onChange={onChange}
      />
    ));

    fireEvent.input(
      screen.getByRole("textbox", { name: "Package file path" }),
      { target: { value: "runtime/index.js" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Rename file" }));

    expect(screen.getByRole("status")).toHaveTextContent("Entrypoint missing");
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
    const [nextFiles, nextEntrypoint] = onChange.mock.calls[0];
    expect([...nextFiles.keys()]).toEqual([
      "runtime/other.html",
      "runtime/index.js",
    ]);
    expect(nextEntrypoint).toBe("runtime/index.html");
  });

  it("keeps current Work unchanged when an import fails validation", async () => {
    const oldBytes = new TextEncoder().encode("current work");
    const files = new Map([["runtime/index.html", oldBytes]]);
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        files={files}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    const importMenu = screen.getByText("Import").closest("details")!;
    fireEvent.click(within(importMenu).getByText("Import"));
    fireEvent.change(
      within(importMenu).getByLabelText("Import ZIP archive"),
      {
        target: { files: [new File(["not a zip"], "broken.zip")] },
      },
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Package import could not be read",
      )
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(files.get("runtime/index.html")).toBe(oldBytes);
  });
});
