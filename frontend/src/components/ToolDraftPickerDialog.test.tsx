import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import * as toolPackageApi from "~/lib/tool-package";
import { TOOL_PACKAGE_IMPORT_MAX_FILES } from "~/lib/tool-package-import";
import { ToolDraftPickerDialog } from "./ToolDraftPickerDialog";

const setFiles = (input: HTMLInputElement, files: File[]) => {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: files,
  });
  fireEvent.change(input);
};

const makeFile = (
  name: string,
  content: string,
  relativePath?: string,
) => {
  const file = new File([content], name, { type: "text/html" });
  const bytes = new TextEncoder().encode(content);
  Object.defineProperty(file, "arrayBuffer", {
    value: async () =>
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ),
  });
  if (relativePath) {
    Object.defineProperty(file, "webkitRelativePath", {
      value: relativePath,
    });
  }
  return file;
};

const toolHtml = '<meta name="ugoite-api" content="1"><main>Tool draft</main>';

describe("ToolDraftPickerDialog", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setLocale("en");
  });

  it("offers HTML, folder, ZIP, and OCI sources", () => {
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));

    expect(screen.getByRole("dialog", { name: "Try draft" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "HTML file" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Folder" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import ZIP archive" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "OCI Image Layout" }))
      .toBeInTheDocument();
    expect(screen.getByLabelText("Folder"))
      .toHaveAttribute("webkitdirectory");
    expect(screen.getByLabelText("OCI Image Layout"))
      .toHaveAttribute("webkitdirectory");
    expect(screen.queryByRole("button", { name: /^Try$/ }))
      .not.toBeInTheDocument();
  });

  it("imports an HTML draft and previews a frozen copy", async () => {
    const onPreview = vi.fn();
    const build = vi.spyOn(toolPackageApi, "buildToolPackageWork")
      .mockResolvedValue({
        rootDigest: `sha256:${"a".repeat(64)}`,
        manifestBytes: new Uint8Array(),
        config: {
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "index.html",
        },
        descriptors: [],
        blobs: new Map(),
      });
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={onPreview}
      />
    ));

    setFiles(
      screen.getByLabelText("HTML file") as HTMLInputElement,
      [makeFile("index.html", toolHtml)],
    );
    expect(await screen.findByText("runtime/index.html")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Try$/ }));

    await waitFor(() => expect(onPreview).toHaveBeenCalledTimes(1));
    expect(build).toHaveBeenCalledWith(
      expect.any(Map),
      "index.html",
    );
    const preview = onPreview.mock.calls[0][0];
    expect(preview.entrypointPath).toBe("runtime/index.html");
    expect(preview.entrypointHtml).toBe(toolHtml);
    expect(preview.runtimeFiles.get("runtime/index.html"))
      .toBeInstanceOf(Uint8Array);
    expect(screen.getByRole("dialog", { name: "Try draft" }))
      .toBeInTheDocument();
  });

  it("rejects an oversized folder before reading any file bytes", async () => {
    const arrayBufferReads = Array.from(
      { length: TOOL_PACKAGE_IMPORT_MAX_FILES + 1 },
      () => vi.fn(async () => new ArrayBuffer(0)),
    );
    const selected = arrayBufferReads.map((arrayBuffer, index) => {
      const file = new File([""], `file-${index}.txt`);
      Object.defineProperty(file, "webkitRelativePath", {
        value: `bundle/file-${index}.txt`,
      });
      Object.defineProperty(file, "arrayBuffer", { value: arrayBuffer });
      return file;
    });
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));

    setFiles(screen.getByLabelText("Folder") as HTMLInputElement, selected);

    expect(await screen.findByRole("alert"))
      .toHaveTextContent("Package import could not be read");
    expect(arrayBufferReads.every((read) => read.mock.calls.length === 0))
      .toBe(true);
  });

  it("lets the user search and choose between ambiguous entrypoints", async () => {
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    setFiles(screen.getByLabelText("Folder") as HTMLInputElement, [
      makeFile("one.html", toolHtml, "bundle/runtime/one.html"),
      makeFile("two.html", toolHtml, "bundle/runtime/two.html"),
    ]);

    const entrypoint = await screen.findByRole("combobox", {
      name: "Tool entrypoint",
    });
    expect(entrypoint).toHaveValue("");
    fireEvent.input(entrypoint, { target: { value: "two.html" } });
    fireEvent.click(
      await screen.findByRole("option", { name: "runtime/two.html" }),
    );
    expect(entrypoint).toHaveValue("runtime/two.html");
    expect(screen.getByRole("button", { name: /^Try$/ }))
      .toBeEnabled();
  });

  it("keeps the previous draft when a later import fails", async () => {
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    const htmlInput = screen.getByLabelText("HTML file") as HTMLInputElement;
    setFiles(htmlInput, [makeFile("index.html", toolHtml)]);
    expect(await screen.findByText("runtime/index.html")).toBeInTheDocument();

    setFiles(htmlInput, [makeFile("notes.txt", "not a Tool entrypoint")]);
    expect(await screen.findByRole("alert"))
      .toHaveTextContent("Package import could not be read");
    expect(screen.getByText("runtime/index.html")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Try$/ }))
      .toBeEnabled();
  });

  it("keeps the draft in the picker when Preview validation fails", async () => {
    vi.spyOn(toolPackageApi, "buildToolPackageWork")
      .mockRejectedValueOnce(new Error("invalid Work"));
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    setFiles(
      screen.getByLabelText("HTML file") as HTMLInputElement,
      [makeFile("index.html", toolHtml)],
    );
    await screen.findByText("runtime/index.html");
    fireEvent.click(screen.getByRole("button", { name: /^Try$/ }));

    expect(await screen.findByText("Tool Work cannot be previewed"))
      .toBeInTheDocument();
    expect(screen.getByText("runtime/index.html")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Try$/ }))
      .toBeEnabled();
  });

  it("hands a cloned draft to Continue editing and keeps Preview available", async () => {
    const onContinueEditing = vi.fn();
    const build = vi.spyOn(toolPackageApi, "buildToolPackageWork")
      .mockResolvedValue({
        rootDigest: `sha256:${"a".repeat(64)}`,
        manifestBytes: new Uint8Array(),
        config: {
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "index.html",
        },
        descriptors: [],
        blobs: new Map(),
      });
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        canContinueEditing={true}
        onContinueEditing={onContinueEditing}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    setFiles(
      screen.getByLabelText("HTML file") as HTMLInputElement,
      [makeFile("index.html", toolHtml)],
    );
    await screen.findByText("runtime/index.html");
    expect(screen.getByRole("button", { name: "Continue editing" }))
      .toBeEnabled();
    expect(screen.getByRole("button", { name: /^Try$/ })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Continue editing" }));
    await waitFor(() => expect(onContinueEditing).toHaveBeenCalledTimes(1));
    const transferred = onContinueEditing.mock.calls[0][0];
    const bytes = transferred.files.get("runtime/index.html")!;
    expect(transferred.entrypoint).toBe("runtime/index.html");
    expect(new TextDecoder().decode(bytes)).toBe(toolHtml);
    bytes.fill(0);

    fireEvent.click(screen.getByRole("button", { name: /^Try$/ }));
    await waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    expect(
      new TextDecoder().decode(
        build.mock.calls[0][0].get("runtime/index.html"),
      ),
    ).toBe(toolHtml);
  });

  it("keeps the draft when Continue editing cannot set up its route", async () => {
    const onContinueEditing = vi.fn().mockRejectedValue(new Error("route"));
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        canContinueEditing={true}
        onContinueEditing={onContinueEditing}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    setFiles(
      screen.getByLabelText("HTML file") as HTMLInputElement,
      [makeFile("index.html", toolHtml)],
    );
    await screen.findByText("runtime/index.html");
    fireEvent.click(screen.getByRole("button", { name: "Continue editing" }));

    expect(await screen.findByRole("alert"))
      .toHaveTextContent("Could not open the Entry editor");
    expect(screen.getByRole("dialog", { name: "Try draft" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Try$/ })).toBeEnabled();
    expect(screen.getByText("runtime/index.html")).toBeInTheDocument();
  });

  it("blocks repeated handoffs while Continue editing is pending", async () => {
    let finish: (() => void) | undefined;
    const onContinueEditing = vi.fn(() =>
      new Promise<void>((resolve) => finish = resolve)
    );
    render(() => (
      <ToolDraftPickerDialog
        open={true}
        canContinueEditing={true}
        onContinueEditing={onContinueEditing}
        onClose={vi.fn()}
        onPreview={vi.fn()}
      />
    ));
    setFiles(
      screen.getByLabelText("HTML file") as HTMLInputElement,
      [makeFile("index.html", toolHtml)],
    );
    await screen.findByText("runtime/index.html");
    const continueButton = screen.getByRole("button", {
      name: "Continue editing",
    });
    fireEvent.click(continueButton);

    await waitFor(() => expect(continueButton).toBeDisabled());
    expect(screen.getByRole("button", { name: /^Try$/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    fireEvent.click(continueButton);
    expect(onContinueEditing).toHaveBeenCalledTimes(1);

    finish?.();
    await waitFor(() => expect(continueButton).toBeEnabled());
  });
});
