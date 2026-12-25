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
import { ToolDialog } from "./ToolDialog";

const mocks = vi.hoisted(() => ({
  openToolRun: vi.fn(),
  callToolReadApi: vi.fn(),
  startToolRuntime: vi.fn(),
  stop: vi.fn(),
  sendUiEvent: vi.fn(),
  listForms: vi.fn(),
}));

vi.mock("~/lib/tool-api", () => ({
  openToolRun: mocks.openToolRun,
  callToolReadApi: mocks.callToolReadApi,
}));

vi.mock("~/lib/tool-runtime/bridge", () => ({
  startToolRuntime: mocks.startToolRuntime,
}));

vi.mock("~/lib/ugoite-client", () => ({
  entryApi: { query: vi.fn() },
  formApi: { list: mocks.listForms },
}));

describe("ToolDialog", () => {
  const source = {
    sourceFieldName: "Source",
    source:
      '<meta name="ugoite-api" content="1"><script>tool.ui.on("click", "run", () => {})</script>',
    formId: "11111111-1111-4111-8111-111111111111",
    formVersion: 2,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    mocks.openToolRun.mockResolvedValue({
      spaceId: "space-1",
      capability: "opaque-capability",
    });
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
        source={source}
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
    expect(mocks.startToolRuntime.mock.calls[0][1]).toContain("tool.ui.on");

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
        source={source}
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
        source={source}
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
        source={source}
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
});
