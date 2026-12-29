import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { createSignal } from "solid-js";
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
        workIdentity="test-entry"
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

  it("stages path replacements until they are explicitly confirmed", async () => {
    setLocale("en");
    const onChange = vi.fn();
    const files = new Map([
      ["runtime/index.html", new TextEncoder().encode("old entry")],
      ["runtime/old.css", new TextEncoder().encode("old style")],
    ]);
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={files}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    const input = screen.getByLabelText("Add Package files");
    fireEvent.change(input, {
      target: {
        files: [
          new File(["new entry"], "INDEX.HTML", { type: "text/html" }),
          new File(["new style"], "main.css", { type: "text/css" }),
        ],
      },
    });

    const dialog = await screen.findByRole("dialog", {
      name: "Replace existing files?",
    });
    expect(dialog).toHaveClass("tool-package-field__replace-dialog");
    expect(within(dialog).getByText("runtime/index.html")).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Replace" }));

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const [nextFiles, nextEntrypoint] = onChange.mock.calls[0];
    expect(nextEntrypoint).toBe("runtime/index.html");
    expect(new TextDecoder().decode(nextFiles.get("runtime/index.html")))
      .toBe("new entry");
    expect(new TextDecoder().decode(nextFiles.get("runtime/main.css")))
      .toBe("new style");
    expect(new TextDecoder().decode(nextFiles.get("runtime/old.css")))
      .toBe("old style");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Add Package files" }))
        .toHaveFocus();
    });
  });

  it("cancels a staged replacement without changing Work", async () => {
    setLocale("en");
    const onChange = vi.fn();
    const files = new Map([
      ["runtime/index.html", new TextEncoder().encode("old entry")],
    ]);
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={files}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    fireEvent.change(screen.getByLabelText("Add Package files"), {
      target: { files: [new File(["new entry"], "index.html")] },
    });

    const dialog = await screen.findByRole("dialog", {
      name: "Replace existing files?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add Package files" }))
      .toHaveFocus();
  });

  it("keeps Work unchanged and shows an inline error for rename collisions", () => {
    setLocale("en");
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={new Map([
          ["runtime/index.html", new TextEncoder().encode("entry")],
          ["runtime/other.html", new TextEncoder().encode("other")],
        ])}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    fireEvent.input(screen.getByLabelText("Package file path"), {
      target: { value: "runtime/OTHER.HTML" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename file" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "A file with that path already exists",
    );
    expect(screen.getByLabelText("Package file path")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("clears a removed entrypoint and lets an existing runtime page be selected", () => {
    setLocale("en");
    const initialFiles = new Map([
      ["runtime/index.html", new TextEncoder().encode("entry")],
      ["runtime/other.html", new TextEncoder().encode("other")],
    ]);
    const onChange = vi.fn();
    render(() => {
      const [state, setState] = createSignal({
        files: initialFiles,
        entrypoint: "runtime/index.html",
      });
      return (
        <ToolPackageField
          label="Tool Package"
          workIdentity="test-entry"
          files={state().files}
          entrypoint={state().entrypoint}
          onPreview={vi.fn()}
          onChange={(files, entrypoint) => {
            onChange(files, entrypoint);
            setState({ files, entrypoint });
          }}
        />
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));

    expect(onChange).toHaveBeenCalledWith(
      new Map([[
        "runtime/other.html",
        initialFiles.get("runtime/other.html")!,
      ]]),
      "",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "No runtime HTML entrypoint",
    );
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();

    fireEvent.click(
      screen.getByRole("button", { name: "Use as entrypoint" }),
    );

    expect(onChange).toHaveBeenLastCalledWith(
      new Map([[
        "runtime/other.html",
        initialFiles.get("runtime/other.html")!,
      ]]),
      "runtime/other.html",
    );
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeEnabled();
  });

  it("clears an ineligible renamed entrypoint without promoting another file", () => {
    setLocale("en");
    const initialFiles = new Map([
      ["runtime/index.html", new TextEncoder().encode("entry")],
      ["runtime/other.html", new TextEncoder().encode("other")],
    ]);
    const onChange = vi.fn();
    render(() => {
      const [state, setState] = createSignal({
        files: initialFiles,
        entrypoint: "runtime/index.html",
      });
      return (
        <ToolPackageField
          label="Tool Package"
          workIdentity="test-entry"
          files={state().files}
          entrypoint={state().entrypoint}
          onPreview={vi.fn()}
          onChange={(files, entrypoint) => {
            onChange(files, entrypoint);
            setState({ files, entrypoint });
          }}
        />
      );
    });

    fireEvent.input(screen.getByLabelText("Package file path"), {
      target: { value: "source/moved.html" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename file" }));

    expect(onChange).toHaveBeenCalledWith(
      new Map([
        ["runtime/other.html", initialFiles.get("runtime/other.html")!],
        ["source/moved.html", initialFiles.get("runtime/index.html")!],
      ]),
      "",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "No runtime HTML entrypoint",
    );
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
  });

  it("does not choose a newly added HTML file as an entrypoint", async () => {
    setLocale("en");
    const initialFiles = new Map([
      ["runtime/notes.txt", new TextEncoder().encode("work")],
    ]);
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={initialFiles}
        entrypoint=""
        onPreview={vi.fn()}
        onChange={onChange}
      />
    ));

    fireEvent.change(screen.getByLabelText("Add Package files"), {
      target: { files: [new File(["<main />"], "index.html")] },
    });

    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const [nextFiles, nextEntrypoint] = onChange.mock.calls[0];
    expect(nextFiles.has("runtime/index.html")).toBe(true);
    expect(nextEntrypoint).toBe("");
  });

  it("invalidates staged files when the active Work changes", async () => {
    setLocale("en");
    const initialFiles = new Map([
      ["runtime/index.html", new TextEncoder().encode("first entry")],
    ]);
    const onChange = vi.fn();
    let switchWork: () => void = () => {};
    render(() => {
      const [work, setWork] = createSignal({
        files: initialFiles,
        entrypoint: "runtime/index.html",
        identity: "first-entry",
      });
      switchWork = () => {
        setWork({
          files: initialFiles,
          entrypoint: "runtime/index.html",
          identity: "second-entry",
        });
      };
      return (
        <ToolPackageField
          label="Tool Package"
          workIdentity={work().identity}
          files={work().files}
          entrypoint={work().entrypoint}
          onChange={onChange}
        />
      );
    });

    fireEvent.change(screen.getByLabelText("Add Package files"), {
      target: { files: [new File(["replacement"], "index.html")] },
    });
    await screen.findByRole("dialog", { name: "Replace existing files?" });

    switchWork();

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Tool Work changed. Select the files again.",
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText("runtime/index.html")).toBeVisible();
  });

  it("shows binary paths and sizes without a text editor", () => {
    setLocale("en");
    const files = new Map([
      ["runtime/image.bin", new Uint8Array([0, 255, 1])],
      ["runtime/invalid-utf8.bin", new Uint8Array([255, 254])],
    ]);
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={files}
        entrypoint=""
        onPreview={vi.fn()}
        onChange={vi.fn()}
      />
    ));

    expect(screen.getAllByText("runtime/image.bin")).toHaveLength(2);
    expect(screen.getByText("Size: 3 B")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "runtime/image.bin" }))
      .not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "runtime/invalid-utf8.bin" }),
    );
    expect(screen.getByText("Size: 2 B")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "runtime/invalid-utf8.bin" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
  });

  it("leaves Work unchanged when a ZIP import cannot be resolved", async () => {
    setLocale("en");
    const onChange = vi.fn();
    render(() => (
      <ToolPackageField
        label="Tool Package"
        workIdentity="test-entry"
        files={new Map([
          ["runtime/index.html", new TextEncoder().encode("entry")],
        ])}
        entrypoint="runtime/index.html"
        onChange={onChange}
      />
    ));

    fireEvent.change(screen.getByLabelText("Import ZIP archive"), {
      target: { files: [new File(["invalid zip"], "tool.zip")] },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Package import could not be read",
    );
    expect(onChange).not.toHaveBeenCalled();
  });
});
