import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import { EntryDetailPane } from "./EntryDetailPane";
import { SpaceShellContext } from "./space-shell-context";
import { setLocale } from "~/lib/i18n";
import type { KonaseToolWork } from "~/lib/konase/tool-work";
import type { Form } from "~/lib/types";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  getRevision: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  delete: vi.fn(),
  buildToolPackageWork: vi.fn(),
  loadAuthorizedToolPackage: vi.fn(),
  publishToolPackage: vi.fn(),
  validateEntryDraftViaWasm: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("~/lib/ugoite-client", () => ({
  entryApi: {
    get: mocks.get,
    getRevision: mocks.getRevision,
    update: mocks.update,
    create: mocks.create,
    delete: mocks.delete,
  },
  RevisionConflictError: class RevisionConflictError extends Error {
    currentRevisionId?: string;
    constructor(message: string, currentRevisionId?: string) {
      super(message);
      this.currentRevisionId = currentRevisionId;
    }
  },
}));

vi.mock("~/lib/entry-validation", () => ({
  isActiveRequiredField: () => false,
  validateEntryDraftViaWasm: mocks.validateEntryDraftViaWasm,
}));

vi.mock("~/lib/ugoite-client/protocol", () => ({
  inspectToolPackageManifestV1: vi.fn(),
}));

vi.mock("~/lib/auth-api", () => ({
  authApi: { getSession: mocks.getSession },
}));

vi.mock("@solidjs/router", () => ({
  A: (props: {
    href: string;
    class?: string;
    title?: string;
    "aria-label"?: string;
    children: unknown;
  }) => (
    <a
      href={props.href}
      class={props.class}
      title={props.title}
      aria-label={props["aria-label"]}
    >
      {props.children}
    </a>
  ),
  useBeforeLeave: () => undefined,
}));

vi.mock("~/lib/tool-package", () => ({
  TOOL_PACKAGE_SEMANTIC_ROLE: "ugoite.tool.package",
  findToolPackagePublishJournal: () => undefined,
  clearToolPackagePublishJournal: vi.fn(),
  saveToolPackagePublishJournal: vi.fn(),
  toolPackageField: (form: {
    tool_package_profile?: number;
    fields: Record<string, { semantic_role?: string }>;
  }) => {
    if (form.tool_package_profile !== 1) return null;
    const candidates = Object.entries(form.fields).filter(([, field]) =>
      field.semantic_role === "ugoite.tool.package"
    );
    return candidates.length === 1 ? candidates[0] : null;
  },
  buildToolPackageWork: mocks.buildToolPackageWork,
  loadAuthorizedToolPackage: mocks.loadAuthorizedToolPackage,
  publishToolPackage: mocks.publishToolPackage,
  toolPackagePathForEntrypoint: (config: { entrypoint: string }) =>
    `runtime/${config.entrypoint}`,
  toolPackageReference: () => ({
    packageFieldName: "Bundle",
    rootDigest: `sha256:${"a".repeat(64)}`,
    formId: "10000000-0000-4000-8000-000000000001",
    formVersion: 1,
  }),
}));

const toolForm: Form = {
  id: "10000000-0000-4000-8000-000000000001",
  name: "Tool",
  version: 1,
  tool_package_profile: 1,
  template: "",
  fields: {
    Bundle: {
      id: 1,
      type: "string",
      required: true,
      semantic_role: "ugoite.tool.package",
    },
    Name: { id: 2, type: "string", required: false },
  },
  allow_extra_attributes: "deny",
};

const bind = (onOpen = vi.fn()) => {
  let active: KonaseToolWork | undefined;
  const detached: KonaseToolWork[] = [];
  const value = {
    bindToolWork(work: KonaseToolWork) {
      active = work;
      return () => {
        if (active === work) active = undefined;
        detached.push(work);
      };
    },
    openKonase: onOpen,
  };
  return { value, active: () => active, detached, onOpen };
};

const renderToolEntry = (context: ReturnType<typeof bind>) =>
  render(() => (
    <SpaceShellContext.Provider value={context.value}>
      <EntryDetailPane
        spaceId={() => "space-1"}
        entryId={() => "entry-1"}
        forms={() => [toolForm]}
        onDeleted={vi.fn()}
      />
    </SpaceShellContext.Provider>
  ));

describe("Entry Detail Tool Work binding", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    mocks.getSession.mockResolvedValue({
      account: { account_id: "account-1" },
      authenticated: true,
    });
    mocks.get.mockResolvedValue({
      id: "entry-1",
      form: "Tool",
      fields: { Bundle: `sha256:${"a".repeat(64)}`, Name: "Before" },
      tags: [],
      revision_id: "revision-1",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    mocks.getRevision.mockResolvedValue({
      id: "entry-1",
      revision_id: "revision-1",
      markdown: "",
      form_definition: toolForm,
      fields: { Bundle: `sha256:${"a".repeat(64)}`, Name: "Before" },
      tags: [],
    });
    mocks.loadAuthorizedToolPackage.mockResolvedValue({
      files: new Map([
        [
          "runtime/index.html",
          new TextEncoder().encode('<meta name="ugoite-api" content="1">'),
        ],
      ]),
      config: {
        format_version: 1,
        runtime_root: "runtime/",
        entrypoint: "index.html",
      },
      packageWork: {
        rootDigest: `sha256:${"a".repeat(64)}`,
        manifestBytes: new Uint8Array([1, 2, 3]),
        config: {
          format_version: 1,
          runtime_root: "runtime/",
          entrypoint: "index.html",
        },
        descriptors: [],
        blobs: new Map([[
          `sha256:${"a".repeat(64)}`,
          new Uint8Array([4, 5, 6]),
        ]]),
      },
    });
    mocks.validateEntryDraftViaWasm.mockResolvedValue({ ok: true });
    mocks.buildToolPackageWork.mockImplementation(async (
      files: Map<string, Uint8Array>,
    ) => ({
      rootDigest: `sha256:${"b".repeat(64)}`,
      manifestBytes: new Uint8Array(),
      config: {
        format_version: 1,
        runtime_root: "runtime/",
        entrypoint: "index.html",
      },
      descriptors: [],
      blobs: new Map([...files]),
    }));
    mocks.publishToolPackage.mockResolvedValue({
      id: "entry-1",
      revision_id: "revision-2",
      change_id: "change-2",
      fields: { Bundle: `sha256:${"b".repeat(64)}` },
      tags: [],
    });
  });

  it("places Open Tool between Save and the utility actions", async () => {
    renderToolEntry(bind());
    await screen.findByRole("button", { name: "Open Tool" });

    const toolbar = screen.getByRole("toolbar", { name: "Entry actions" });
    const actions = Array.from(
      toolbar.querySelectorAll(":scope > button, :scope > a"),
      (action) => action.getAttribute("aria-label"),
    );
    expect(actions).toEqual([
      "Save",
      "Open Tool",
      "History & recovery",
      "Info",
      "Delete entry",
    ]);
  });

  it("keeps Tool Work in its own column after the Entry header anchor", async () => {
    renderToolEntry(bind());
    await screen.findByLabelText("Package files");

    const workspace = document.querySelector(".ui-entry-workspace");
    expect(workspace).toHaveClass("ui-entry-workspace--tool");
    expect(screen.getByRole("link", { name: "Go to Tool Work" }))
      .toHaveAttribute("href", "#entry-tool-work");
    expect(screen.getByRole("heading", { name: "Tool Work" }))
      .toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Bundle" }))
      .not.toBeInTheDocument();

    const tags = screen.getByRole("heading", { name: "Tags" });
    const work = screen.getByRole("heading", { name: "Tool Work" });
    expect(
      tags.compareDocumentPosition(work) & Node.DOCUMENT_POSITION_FOLLOWING,
    )
      .toBeTruthy();
  });

  it("installs transferred Work as isolated dirty Tool Work on New Entry", async () => {
    const context = bind();
    const sourceBytes = new TextEncoder().encode("<main>continued</main>");
    render(() => (
      <SpaceShellContext.Provider value={context.value}>
        <EntryDetailPane
          spaceId={() => "space-1"}
          createForm={() => toolForm}
          forms={() => [toolForm]}
          initialToolPackageWork={{
            spaceId: "space-1",
            form: {
              id: toolForm.id!,
              name: toolForm.name,
              version: toolForm.version,
            },
            files: new Map([["runtime/index.html", sourceBytes]]),
            entrypoint: "runtime/index.html",
          }}
          onDeleted={vi.fn()}
        />
      </SpaceShellContext.Provider>
    ));

    await screen.findByLabelText("runtime/index.html");
    await waitFor(() => expect(context.active()).toBeDefined());
    const installedBytes = context.active()!.snapshot()!.files.get(
      "runtime/index.html",
    )!;
    expect(installedBytes).not.toBe(sourceBytes);
    expect(new TextDecoder().decode(installedBytes))
      .toBe("<main>continued</main>");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    sourceBytes.fill(0);
    expect(new TextDecoder().decode(
      context.active()!.snapshot()!.files.get("runtime/index.html"),
    )).toBe("<main>continued</main>");
  });

  it("adds and removes tags and saves them with the Tool Work change", async () => {
    mocks.get.mockResolvedValueOnce({
      id: "entry-1",
      form: "Tool",
      fields: { Bundle: `sha256:${"a".repeat(64)}`, Name: "Before" },
      tags: ["existing"],
      revision_id: "revision-1",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    mocks.getRevision.mockResolvedValueOnce({
      id: "entry-1",
      revision_id: "revision-1",
      markdown: "",
      form_definition: toolForm,
      fields: { Bundle: `sha256:${"a".repeat(64)}`, Name: "Before" },
      tags: ["existing"],
    });
    renderToolEntry(bind());
    await screen.findByRole("button", { name: "Remove existing" });

    const input = screen.getByRole("textbox", { name: "New tag" });
    fireEvent.input(input, { target: { value: "release" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Remove release" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove existing" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Remove release" }))
        .toHaveFocus()
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove release" }));
    await waitFor(() => expect(input).toHaveFocus());

    fireEvent.input(input, { target: { value: "release" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.input(input, { target: { value: "later" } });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.publishToolPackage).toHaveBeenCalledTimes(1)
    );
    expect(mocks.publishToolPackage.mock.calls[0][0].tags).toEqual([
      "release",
    ]);
    expect(input).toHaveValue("later");
  });

  it("keeps a pending tag in the New Entry editor after the initial Save", async () => {
    const context = bind();
    const onCreated = vi.fn();
    mocks.create.mockResolvedValue({
      id: "entry-created",
      revision_id: "revision-created",
      form: "Tool",
      fields: { Bundle: `sha256:${"b".repeat(64)}`, Name: "After" },
      tags: [],
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    render(() => (
      <SpaceShellContext.Provider value={context.value}>
        <EntryDetailPane
          spaceId={() => "space-1"}
          createForm={() => toolForm}
          forms={() => [toolForm]}
          onCreated={onCreated}
          onDeleted={vi.fn()}
        />
      </SpaceShellContext.Provider>
    ));

    const tagInput = await screen.findByRole("textbox", { name: "New tag" });
    fireEvent.input(tagInput, { target: { value: "later" } });
    fireEvent.input(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "After" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mocks.publishToolPackage).toHaveBeenCalledTimes(1)
    );
    expect(onCreated).not.toHaveBeenCalled();
    expect(tagInput).toHaveValue("later");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("applies a file proposal as dirty Work and publishes it through normal Save", async () => {
    const context = bind();
    renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await waitFor(() => expect(context.active()).toBeDefined());
    const binding = context.active()!;
    fireEvent.click(
      screen.getByRole("button", { name: "Konase for this Tool Work" }),
    );
    expect(context.onOpen).toHaveBeenCalledTimes(1);
    const before = binding.snapshot()!;
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    const proposed = new Map(before.files);
    proposed.set(
      "runtime/index.html",
      new TextEncoder().encode("<main>updated</main>"),
    );
    expect(binding.replaceFiles(before.version, proposed)).toBe(true);
    expect(binding.snapshot()!.version).toBeGreaterThan(before.version);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.publishToolPackage).toHaveBeenCalledTimes(1)
    );
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.publishToolPackage.mock.calls[0][0]).toMatchObject({
      spaceId: "space-1",
      entryId: "entry-1",
      parentRevisionId: "revision-1",
      packageFieldName: "Bundle",
      fields: { Bundle: `sha256:${"b".repeat(64)}` },
    });
  });

  it("reuses the exact saved manifest and blobs for a metadata-only Entry Save", async () => {
    const context = bind();
    renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await screen.findByLabelText("runtime/index.html");
    await screen.findByLabelText("Name");
    fireEvent.input(screen.getByLabelText("Name"), {
      target: { value: "After" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.publishToolPackage).toHaveBeenCalledTimes(1)
    );
    expect(mocks.buildToolPackageWork).not.toHaveBeenCalled();
    const loadedSnapshot = await mocks.loadAuthorizedToolPackage.mock.results[0]
      .value;
    expect(mocks.publishToolPackage.mock.calls[0][0].packageWork).toBe(
      loadedSnapshot.packageWork,
    );
  });

  it("rejects stale file proposals after the Work version advances", async () => {
    const context = bind();
    renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await waitFor(() => expect(context.active()).toBeDefined());
    const binding = context.active()!;
    const version = binding.snapshot()!.version;
    expect(binding.replaceFiles(
      version,
      new Map([
        ["runtime/index.html", new TextEncoder().encode("<main>one</main>")],
      ]),
    )).toBe(true);
    expect(binding.replaceFiles(
      version,
      new Map([
        ["runtime/index.html", new TextEncoder().encode("<main>stale</main>")],
      ]),
    )).toBe(false);
  });

  it("keeps Package draft files keyed to the selected Form", async () => {
    const otherToolForm: Form = {
      ...toolForm,
      id: "10000000-0000-4000-8000-000000000002",
      name: "Other Tool",
    };
    const [selectedForm, setSelectedForm] = createSignal(toolForm);
    let binding: KonaseToolWork | undefined;
    const context = bind();
    context.value.bindToolWork = (work) => {
      binding = work;
      return () => {
        if (binding === work) binding = undefined;
      };
    };
    render(() => (
      <SpaceShellContext.Provider value={context.value}>
        <EntryDetailPane
          spaceId={() => "space-1"}
          createForm={selectedForm}
          forms={() => [toolForm, otherToolForm]}
          onCreateFormChange={(name) => {
            setSelectedForm(name === toolForm.name ? toolForm : otherToolForm);
          }}
          onDeleted={vi.fn()}
        />
      </SpaceShellContext.Provider>
    ));
    await screen.findByLabelText("Package files");
    await waitFor(() => expect(binding).toBeDefined());
    const firstBinding = binding!;
    const initial = firstBinding.snapshot()!;
    const proposal = new Map(initial.files);
    proposal.set("runtime/from-first-form.js", new TextEncoder().encode("one"));
    expect(firstBinding.replaceFiles(initial.version, proposal)).toBe(true);

    fireEvent.change(screen.getByLabelText("Form"), {
      target: { value: otherToolForm.name },
    });
    await waitFor(() => expect(binding).toBeDefined());
    expect(firstBinding.snapshot()).toBeUndefined();
    expect(binding).not.toBe(firstBinding);
    expect([...binding!.snapshot()!.files.keys()]).toEqual([
      "runtime/index.html",
    ]);
  });

  it("rejects a Konase CAS write while Save has frozen its Package snapshot", async () => {
    let finishPublish!: (value: unknown) => void;
    mocks.publishToolPackage.mockImplementation(() =>
      new Promise((resolve) => finishPublish = resolve)
    );
    const context = bind();
    renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await waitFor(() => expect(context.active()).toBeDefined());
    const binding = context.active()!;
    const initial = binding.snapshot()!;
    const files = new Map(initial.files);
    files.set(
      "runtime/index.html",
      new TextEncoder().encode("<main>saved</main>"),
    );
    expect(binding.replaceFiles(initial.version, files)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.publishToolPackage).toHaveBeenCalledTimes(1)
    );
    const frozen = binding.snapshot()!;
    expect(binding.replaceFiles(
      frozen.version,
      new Map([
        ["runtime/index.html", new TextEncoder().encode("<main>late</main>")],
      ]),
    )).toBe(false);
    finishPublish({
      id: "entry-1",
      revision_id: "revision-2",
      change_id: "change-2",
      fields: { Bundle: `sha256:${"b".repeat(64)}` },
      tags: [],
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    );
  });

  it("builds and opens unsaved Tool Work in the same local preview dialog", async () => {
    const context = bind();
    renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await screen.findByLabelText("runtime/index.html");
    const packageReadCount = mocks.loadAuthorizedToolPackage.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Preview Tool Work" }));
    expect(await screen.findByRole("dialog", { name: "Tool" }))
      .toBeInTheDocument();
    expect(mocks.buildToolPackageWork).toHaveBeenCalledWith(
      expect.any(Map),
      "index.html",
    );
    expect(mocks.loadAuthorizedToolPackage).toHaveBeenCalledTimes(
      packageReadCount,
    );
  });

  it("keeps Tool Save and Preview blocked until an existing entrypoint is explicitly selected", async () => {
    renderToolEntry(bind());
    await screen.findByLabelText("runtime/index.html");

    fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
    expect(screen.getByRole("status")).toHaveTextContent("Entrypoint missing");
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    const addInput = document.querySelector<HTMLInputElement>(
      ".tool-package-field__header input.ui-sr-only",
    )!;
    fireEvent.change(addInput, {
      target: { files: [new File(["<main>next</main>"], "next.html")] },
    });
    await screen.findByRole("button", { name: "runtime/next.html" });
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.click(
      screen.getByRole("button", { name: "Use as entrypoint" }),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview Tool Work" }))
      .toBeEnabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("detaches only the current binding when navigation unmounts the pane", async () => {
    const context = bind();
    const rendered = renderToolEntry(context);
    await screen.findByLabelText("Package files");
    await waitFor(() => expect(context.active()).toBeDefined());
    const binding = context.active()!;
    rendered.unmount();
    expect(context.detached).toContain(binding);
    expect(binding.snapshot()).toBeUndefined();
    expect(binding.replaceFiles(0, new Map())).toBe(false);
  });
});
