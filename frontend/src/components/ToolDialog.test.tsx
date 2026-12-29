import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import {
  ToolWriteOutcomeUnknownError,
  type ToolWriteProposal,
} from "~/lib/tool-write";
import { ToolDialog } from "./ToolDialog";

const mocks = vi.hoisted(() => ({
  openToolRun: vi.fn(),
  callToolReadApi: vi.fn(),
  prepareToolWriteProposal: vi.fn(),
  commitToolWrite: vi.fn(),
  inspectToolWriteOutcome: vi.fn(),
  startToolRuntime: vi.fn(),
  stop: vi.fn(),
  sendUiEvent: vi.fn(),
  listForms: vi.fn(),
  queryEntries: vi.fn(),
  loadAuthorizedToolPackage: vi.fn(),
}));

vi.mock("~/lib/tool-api", () => ({
  openToolRun: mocks.openToolRun,
  callToolReadApi: mocks.callToolReadApi,
}));

vi.mock("~/lib/tool-write", async () => {
  const actual = await vi.importActual<typeof import("~/lib/tool-write")>(
    "~/lib/tool-write",
  );
  return {
    ...actual,
    prepareToolWriteProposal: mocks.prepareToolWriteProposal,
    commitToolWrite: mocks.commitToolWrite,
    inspectToolWriteOutcome: mocks.inspectToolWriteOutcome,
  };
});

vi.mock("~/lib/tool-runtime/bridge", () => ({
  startToolRuntime: mocks.startToolRuntime,
}));

vi.mock("~/lib/tool-package", () => ({
  loadAuthorizedToolPackage: mocks.loadAuthorizedToolPackage,
}));

vi.mock("~/lib/ugoite-client", () => ({
  entryApi: { query: mocks.queryEntries },
  formApi: { list: mocks.listForms },
}));

describe("ToolDialog", () => {
  const packageReference = {
    packageFieldName: "bundle",
    rootDigest: `sha256:${"a".repeat(64)}`,
    formId: "form-1",
    formVersion: 1,
  };
  const packageInput = {
    reference: packageReference,
    entrypointPath: "runtime/index.html",
    entrypointHtml:
      '<meta name="ugoite-api" content="1"><script>tool.ui.on("click", "run", () => {})</script>',
    runtimeFiles: new Map<string, Uint8Array>(),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    mocks.openToolRun.mockResolvedValue({
      spaceId: "space-1",
      capability: "opaque-capability",
    });
    mocks.loadAuthorizedToolPackage.mockResolvedValue(packageInput);
    mocks.listForms.mockResolvedValue([{
      id: "11111111-1111-4111-8111-111111111111",
      name: "Orders",
      version: 1,
      template: "",
      fields: {},
      allow_extra_attributes: "deny",
    }]);
    mocks.startToolRuntime.mockReturnValue({
      frame: document.createElement("iframe"),
      sendUiEvent: mocks.sendUiEvent,
      stop: mocks.stop,
    });
  });

  it("opens an exact revision through the fixed caller-scoped host and stops on close", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(screen.getByRole("group", { name: "Tool" })).toHaveFocus();
    expect(mocks.openToolRun).toHaveBeenCalledWith(
      "space-1",
      "tool-1",
      "revision-2",
      { kind: "caller" },
    );
    expect(mocks.startToolRuntime.mock.calls[0][1]).toMatchObject({
      entrypointPath: "runtime/index.html",
      scripts: [{
        kind: "inline",
        source: expect.stringContaining("tool.ui.on"),
      }],
    });

    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (
        call: { operation: string; arguments: Record<string, unknown> },
      ) => Promise<unknown>;
    };
    await callbacks.onApiCall({ operation: "tool.forms.list", arguments: {} });
    expect(mocks.callToolReadApi).toHaveBeenCalledWith(
      { spaceId: "space-1", capability: "opaque-capability" },
      { operation: "tool.forms.list", arguments: {} },
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(mocks.stop).toHaveBeenCalledTimes(1);
  });

  it("opens a CLI draft preview from loopback Package bytes without run access", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="draft-space"
        entryId="draft-entry"
        revisionId="draft-revision"
        packageReference={packageReference}
        readOnly
        draftPreview
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(mocks.loadAuthorizedToolPackage).toHaveBeenCalledWith(
      "draft-space",
      "draft-entry",
      "draft-revision",
      packageReference,
    );
    expect(mocks.openToolRun).not.toHaveBeenCalled();
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (
        call: { operation: string; arguments: Record<string, unknown> },
      ) => Promise<unknown>;
    };
    await expect(callbacks.onApiCall({
      operation: "tool.forms.list",
      arguments: {},
    })).rejects.toThrow("Tool preview cannot call the Knowledge API");
  });

  it("previews unsaved Tool Work without a Package read or Knowledge API access", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="draft-entry"
        revisionId="draft-revision"
        workPreview={{
          entrypointPath: packageInput.entrypointPath,
          entrypointHtml: packageInput.entrypointHtml,
          runtimeFiles: packageInput.runtimeFiles,
        }}
        readOnly
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    expect(within(dialog).queryByRole("radio")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(mocks.loadAuthorizedToolPackage).not.toHaveBeenCalled();
    expect(mocks.openToolRun).not.toHaveBeenCalled();
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (
        call: { operation: string; arguments: Record<string, unknown> },
      ) => Promise<unknown>;
    };
    await expect(callbacks.onApiCall({
      operation: "tool.forms.list",
      arguments: {},
    })).rejects.toThrow("Tool preview cannot call the Knowledge API");
  });

  it("auto-starts standalone draft Preview without a saved Package or run", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-draft-preview"
        revisionId="tool-draft-preview"
        workPreview={{
          entrypointPath: packageInput.entrypointPath,
          entrypointHtml: packageInput.entrypointHtml,
          runtimeFiles: packageInput.runtimeFiles,
        }}
        draftPreview
        autoStart
        readOnly
        onClose={vi.fn()}
      />
    ));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Open Tool" }))
      .not.toBeInTheDocument();
    expect(mocks.loadAuthorizedToolPackage).not.toHaveBeenCalled();
    expect(mocks.openToolRun).not.toHaveBeenCalled();
    expect(mocks.listForms).not.toHaveBeenCalled();
  });

  it("leaves a failed auto-started draft Preview in its error state", async () => {
    mocks.startToolRuntime.mockImplementationOnce(() => {
      throw new Error("runtime unavailable");
    });
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-draft-preview"
        revisionId="tool-draft-preview"
        workPreview={{
          entrypointPath: packageInput.entrypointPath,
          entrypointHtml: packageInput.entrypointHtml,
          runtimeFiles: packageInput.runtimeFiles,
        }}
        draftPreview
        autoStart
        readOnly
        onClose={vi.fn()}
      />
    ));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not open Tool.",
    );
    expect(mocks.startToolRuntime).toHaveBeenCalledTimes(1);
  });

  it("does not start a runtime when the launch is closed while opening", async () => {
    let resolveRun!: (value: {
      spaceId: string;
      capability: string;
    }) => void;
    mocks.openToolRun.mockReturnValue(
      new Promise((resolve) => {
        resolveRun = resolve;
      }),
    );
    const onClose = vi.fn();

    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={onClose}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    resolveRun({ spaceId: "space-1", capability: "opaque-capability" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.startToolRuntime).not.toHaveBeenCalled();
  });

  it("passes only the selected launch ceiling to the Tool run", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(
      within(dialog).getByRole("radio", { name: "Restrict access" }),
    );
    const formToggle = await within(dialog).findByRole("checkbox", {
      name: "Orders",
    });
    fireEvent.click(formToggle);
    fireEvent.change(within(dialog).getByLabelText("Read"), {
      target: { value: "all_current" },
    });
    fireEvent.change(within(dialog).getByLabelText("Update"), {
      target: { value: "all_current" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(mocks.openToolRun).toHaveBeenCalledWith(
      "space-1",
      "tool-1",
      "revision-2",
      {
        kind: "restricted",
        forms: {
          "11111111-1111-4111-8111-111111111111": {
            read: { kind: "all_current" },
            create: false,
            update: { kind: "all_current" },
          },
        },
      },
    );
  });

  it("opens a historical Tool revision with caller reads and no write grant", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-1"
        packageReference={packageReference}
        readOnly={true}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));

    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    expect(mocks.openToolRun).toHaveBeenCalledWith(
      "space-1",
      "tool-1",
      "revision-1",
      { kind: "caller_read_only" },
    );
  });

  it("waits for explicit host approval before dispatching a frozen create", async () => {
    const proposal = {
      operation: "tool.entries.create",
      changeId: "change-1",
      formId: packageReference.formId,
      formVersion: packageReference.formVersion,
      args: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
      review: {
        operation: "tool.entries.create",
        formName: "Expenses",
        changes: [{
          label: "Amount",
          beforePresent: false,
          after: 20,
        }],
      },
    } satisfies ToolWriteProposal;
    const receipt = {
      id: "entry-1",
      revision_id: "revision-1",
      change_id: "change-1",
    };
    mocks.prepareToolWriteProposal.mockResolvedValue(proposal);
    let resolveCommit!: (value: typeof receipt) => void;
    mocks.commitToolWrite.mockReturnValue(
      new Promise((resolve) => {
        resolveCommit = resolve;
      }),
    );
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (call: {
        operation: string;
        arguments: Record<string, unknown>;
      }) => Promise<unknown>;
    };
    const pending = callbacks.onApiCall({
      operation: "tool.entries.create",
      arguments: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
    });

    const review = await screen.findByRole("region", {
      name: "Review Tool changes",
    });
    expect(within(review).getByText("Amount")).toBeInTheDocument();
    expect(within(review).getByRole("button", { name: "Cancel" }))
      .toHaveFocus();
    expect(mocks.commitToolWrite).not.toHaveBeenCalled();

    fireEvent.click(
      within(review).getByRole("button", { name: "Create Entry" }),
    );

    await waitFor(() => {
      expect(within(dialog).getByRole("button", { name: "Close" }))
        .toHaveFocus();
    });
    resolveCommit(receipt);
    await expect(pending).resolves.toEqual(receipt);
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Tool" })).toHaveFocus();
    });
    expect(mocks.commitToolWrite).toHaveBeenCalledWith(
      { spaceId: "space-1", capability: "opaque-capability" },
      proposal,
    );
    expect(screen.queryByRole("region", { name: "Review Tool changes" }))
      .not.toBeInTheDocument();
  });

  it("cancels a write proposal without dispatching it", async () => {
    mocks.prepareToolWriteProposal.mockResolvedValue({
      operation: "tool.entries.create",
      changeId: "change-1",
      formId: packageReference.formId,
      formVersion: packageReference.formVersion,
      args: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
      review: {
        operation: "tool.entries.create",
        formName: "Expenses",
        changes: [],
      },
    });
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (call: {
        operation: string;
        arguments: Record<string, unknown>;
      }) => Promise<unknown>;
    };
    const pending = callbacks.onApiCall({
      operation: "tool.entries.create",
      arguments: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
    });
    let settled = false;
    void pending.then(
      () => settled = true,
      () => settled = true,
    );
    const review = await screen.findByRole("region", {
      name: "Review Tool changes",
    });

    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));

    await expect(pending).rejects.toThrow("cancelled");
    expect(mocks.commitToolWrite).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByRole("group", { name: "Tool" })).toHaveFocus();
    });
  });

  it("checks an unknown write outcome without dispatching the write again", async () => {
    const proposal = {
      operation: "tool.entries.create",
      changeId: "change-1",
      formId: packageReference.formId,
      formVersion: packageReference.formVersion,
      args: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
      review: {
        operation: "tool.entries.create",
        formName: "Expenses",
        changes: [],
      },
    } satisfies ToolWriteProposal;
    const receipt = {
      id: "entry-1",
      revision_id: "revision-1",
      change_id: "change-1",
    };
    mocks.prepareToolWriteProposal.mockResolvedValue(proposal);
    mocks.commitToolWrite.mockRejectedValue(
      new ToolWriteOutcomeUnknownError("change-1"),
    );
    mocks.inspectToolWriteOutcome.mockResolvedValue(receipt);
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (call: {
        operation: string;
        arguments: Record<string, unknown>;
      }) => Promise<unknown>;
      onError: () => void;
    };
    const pending = callbacks.onApiCall({
      operation: "tool.entries.create",
      arguments: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
    });
    const review = await screen.findByRole("region", {
      name: "Review Tool changes",
    });
    fireEvent.click(
      within(review).getByRole("button", { name: "Create Entry" }),
    );
    await screen.findByRole("button", { name: "Check outcome" });
    expect(within(review).getByRole("button", { name: "Cancel" }))
      .toBeDisabled();
    fireEvent.keyDown(review, { key: "Escape" });
    expect(screen.getByRole("region", { name: "Review Tool changes" }))
      .toBeInTheDocument();
    callbacks.onError();
    expect(screen.getByRole("region", { name: "Review Tool changes" }))
      .toBeInTheDocument();
    expect(within(review).getByRole("button", { name: "Check outcome" }))
      .toBeInTheDocument();
    fireEvent.click(
      within(review).getByRole("button", { name: "Check outcome" }),
    );

    await expect(pending).resolves.toEqual(receipt);
    expect(mocks.commitToolWrite).toHaveBeenCalledTimes(1);
    expect(mocks.inspectToolWriteOutcome).toHaveBeenCalledWith(
      { spaceId: "space-1", capability: "opaque-capability" },
      proposal,
    );
  });

  it("blocks closing while a Tool write is pending or its outcome is unknown", async () => {
    const proposal = {
      operation: "tool.entries.create",
      changeId: "change-1",
      formId: packageReference.formId,
      formVersion: packageReference.formVersion,
      args: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
      review: {
        operation: "tool.entries.create",
        formName: "Expenses",
        changes: [],
      },
    } satisfies ToolWriteProposal;
    const receipt = {
      id: "entry-1",
      revision_id: "revision-1",
      change_id: "change-1",
    };
    let rejectCommit!: (error: Error) => void;
    mocks.prepareToolWriteProposal.mockResolvedValue(proposal);
    mocks.commitToolWrite.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectCommit = reject;
      }),
    );
    const onClose = vi.fn();
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        packageReference={packageReference}
        onClose={onClose}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (call: {
        operation: string;
        arguments: Record<string, unknown>;
      }) => Promise<unknown>;
    };
    const pending = callbacks.onApiCall({
      operation: "tool.entries.create",
      arguments: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
    });
    let settled = false;
    void pending.then(
      () => settled = true,
      () => settled = true,
    );
    const review = await screen.findByRole("region", {
      name: "Review Tool changes",
    });
    fireEvent.click(
      within(review).getByRole("button", { name: "Create Entry" }),
    );
    await waitFor(() => expect(mocks.commitToolWrite).toHaveBeenCalledTimes(1));
    const closeButton = within(dialog).getByRole("button", { name: "Close" });
    expect(closeButton).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(closeButton);
    expect(onClose).not.toHaveBeenCalled();
    rejectCommit(new ToolWriteOutcomeUnknownError("change-1"));

    await screen.findByRole("button", { name: "Check outcome" });
    expect(mocks.commitToolWrite).toHaveBeenCalledTimes(1);
    expect(closeButton).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Tool" })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(settled).toBe(false);

    mocks.inspectToolWriteOutcome.mockResolvedValue(receipt);
    fireEvent.click(
      within(review).getByRole("button", { name: "Check outcome" }),
    );
    await expect(pending).resolves.toEqual(receipt);
  });

  it("uses the Form name as the Tool dialog title when available", () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-2"
        toolName="Expenses"
        packageReference={packageReference}
        onClose={vi.fn()}
      />
    ));
    expect(screen.getByRole("dialog", { name: "Expenses · Tool" }))
      .toBeInTheDocument();
  });

  it("rejects historical write requests before preparing or reviewing them", async () => {
    render(() => (
      <ToolDialog
        open={true}
        spaceId="space-1"
        entryId="tool-1"
        revisionId="revision-1"
        packageReference={packageReference}
        readOnly={true}
        onClose={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("dialog", { name: "Tool" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Open Tool" }));
    await waitFor(() => expect(mocks.startToolRuntime).toHaveBeenCalled());
    const callbacks = mocks.startToolRuntime.mock.calls[0][2] as {
      onApiCall: (call: {
        operation: string;
        arguments: Record<string, unknown>;
      }) => Promise<unknown>;
    };

    await expect(callbacks.onApiCall({
      operation: "tool.entries.create",
      arguments: {
        form_id: packageReference.formId,
        form_version: packageReference.formVersion,
      },
    })).rejects.toThrow("read-only");
    expect(mocks.prepareToolWriteProposal).not.toHaveBeenCalled();
    expect(mocks.commitToolWrite).not.toHaveBeenCalled();
  });
});
