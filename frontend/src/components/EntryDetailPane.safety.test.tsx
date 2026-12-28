// PR-06 safety/recovery: destructive confirmations and 409 draft preservation.
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { EntryDetailPane } from "./EntryDetailPane";
import { entryApi, RevisionConflictError } from "~/lib/ugoite-client";
import { UgoiteApiError } from "~/lib/ugoite-client/protocol";
import { setLocale } from "~/lib/i18n";
import type { Form } from "~/lib/types";

let capturedBeforeLeave:
  | ((event: {
    defaultPrevented: boolean;
    preventDefault: () => void;
    retry: (force?: boolean) => void;
  }) => void)
  | undefined;

vi.mock("@solidjs/router", () => ({
  A: (
    props: {
      href: string;
      class?: string;
      title?: string;
      "aria-label"?: string;
      children: unknown;
    },
  ) => (
    <a
      href={props.href}
      class={props.class}
      title={props.title}
      aria-label={props["aria-label"]}
    >
      {props.children}
    </a>
  ),
  useBeforeLeave: (handler: typeof capturedBeforeLeave) => {
    capturedBeforeLeave = handler;
  },
}));

vi.mock("~/lib/ugoite-client", () => {
  class RevisionConflictError extends Error {
    currentRevisionId?: string;
    apiError?: unknown;
    constructor(
      message: string,
      currentRevisionId?: string,
      apiError?: unknown,
    ) {
      super(message);
      this.name = "RevisionConflictError";
      this.currentRevisionId = currentRevisionId;
      this.apiError = apiError;
    }
  }
  return {
    entryApi: {
      get: vi.fn(),
      getRevision: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    assetApi: {
      upload: vi.fn(),
      read: vi.fn(),
    },
    RevisionConflictError,
  };
});

const notesForm: Form = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "Notes",
  version: 1,
  template: "# Notes\n\n## Notes\n",
  fields: {
    Notes: { id: 100, type: "string", required: false },
  },
  allow_extra_attributes: "deny" as const,
};

const markdownForm: Form = {
  id: "00000000-0000-7000-8000-000000000002",
  name: "Markdown",
  version: 1,
  template: "# Markdown\n\n## Body\n",
  fields: {
    Body: { id: 101, type: "markdown", required: false },
  },
  allow_extra_attributes: "deny" as const,
};

const storedEntry = (overrides: Record<string, unknown> = {}) => ({
  id: "entry-1",
  form: "Notes",
  fields: { Notes: "hello" },
  revision_id: "rev-1",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
});

describe("EntryDetailPane safety/recovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    capturedBeforeLeave = undefined;
    setLocale("en");
  });

  it("REQ-UX-ACTION-001: keeps Save and Delete visible while collapsing History and Info", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );

    const { container } = render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
      />
    ));

    await screen.findByLabelText("Notes");
    const history = screen.getByRole("link", { name: "History & recovery" });
    const info = screen.getByRole("link", { name: "Info" });
    for (const control of [history, info]) {
      expect(control).toHaveClass("tool--icon-only");
      expect(control.querySelector(".toolLabel")).toHaveClass("ui-sr-only");
    }
    expect(history).toHaveAttribute("title", "History & recovery");
    expect(info).toHaveAttribute("title", "Info");

    const save = screen.getByRole("button", { name: "Save" });
    const remove = screen.getByRole("button", { name: "Delete entry" });
    for (const control of [save, remove]) {
      expect(control.querySelector(".toolLabel")).not.toHaveClass(
        "ui-sr-only",
      );
    }
    expect(remove).toHaveClass("tool-danger");
    expect(container.querySelectorAll(".actionbar")).toHaveLength(1);
    expect(screen.queryByLabelText("Open Tool")).not.toBeInTheDocument();
  });

  it("uses the Entry's visible title field and keeps its stable ID hidden", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry({
        fields: { Title: "Quarterly plan" },
      }),
    );

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
      />
    ));

    expect(await screen.findByRole("heading", { name: "Quarterly plan" }))
      .toBeInTheDocument();
    expect(screen.queryByText("entry-1")).not.toBeInTheDocument();
  });

  it("offers Open Tool from the saved revision's historical Form definition", async () => {
    const currentForm: Form = {
      id: "00000000-0000-7000-8000-000000000003",
      name: "ToolForm",
      version: 2,
      tool_package_profile: 1,
      template: "# ToolForm\n\n## Source\n",
      fields: { Source: { id: 102, type: "string", required: true } },
      allow_extra_attributes: "deny",
    };
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry({ form: "ToolForm", fields: { Source: "saved source" } }),
    );
    (entryApi.getRevision as ReturnType<typeof vi.fn>).mockResolvedValue({
      revision_id: "rev-1",
      markdown: "",
      form_id: currentForm.id,
      form_version: 1,
      form_definition: {
        ...currentForm,
        version: 1,
        fields: {
          Source: {
            id: 102,
            type: "string",
            required: true,
            semantic_role: "ugoite.tool.package",
          },
        },
      },
      fields: {
        Source: `sha256:${"a".repeat(64)}`,
      },
    });

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [currentForm]}
        onDeleted={vi.fn()}
      />
    ));

    const openTool = await screen.findByRole("button", { name: "Open Tool" });
    fireEvent.click(openTool);
    expect(screen.getByRole("dialog", { name: "ToolForm · Tool" }))
      .toBeInTheDocument();
  });

  it("REQ-FE-005: saves Markdown Entry content with Ctrl+S and Cmd+S", async () => {
    const getMock = entryApi.get as ReturnType<typeof vi.fn>;
    getMock.mockResolvedValue(
      storedEntry({ form: "Markdown", fields: { Body: "# Original" } }),
    );
    const updateMock = entryApi.update as ReturnType<typeof vi.fn>;
    updateMock.mockResolvedValue({ id: "entry-1", revision_id: "rev-2" });

    render(() => (
      <>
        <button type="button" aria-label="Workspace search">Search</button>
        <EntryDetailPane
          spaceId={() => "default"}
          entryId={() => "entry-1"}
          forms={() => [markdownForm]}
          onDeleted={vi.fn()}
        />
      </>
    ));

    const body = await screen.findByLabelText("Body");
    fireEvent.input(body, { target: { value: "# Updated" } });
    const search = screen.getByRole("button", { name: "Workspace search" });
    search.focus();
    expect(fireEvent.keyDown(search, { key: "s", ctrlKey: true })).toBe(true);
    expect(updateMock).not.toHaveBeenCalled();

    body.focus();
    expect(fireEvent.keyDown(body, { key: "s", ctrlKey: true })).toBe(false);

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const firstPayload = updateMock.mock.calls[0][2] as Record<string, unknown>;
    expect(firstPayload.parent_revision_id).toBe("rev-1");
    expect(firstPayload.fields).toEqual({ Body: "# Updated" });

    fireEvent.input(body, { target: { value: "# Updated again" } });
    expect(fireEvent.keyDown(body, { key: "s", metaKey: true })).toBe(false);
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
    const secondPayload = updateMock.mock.calls[1][2] as Record<
      string,
      unknown
    >;
    expect(secondPayload.parent_revision_id).toBe("rev-2");
    expect(secondPayload.fields).toEqual({ Body: "# Updated again" });
  });

  it("REQ-FE-010: keeps edits made during a save unsaved until explicitly saved", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry({ form: "Markdown", fields: { Body: "# Original" } }),
    );
    const updateMock = entryApi.update as ReturnType<typeof vi.fn>;
    let resolveFirstSave!: (result: {
      id: string;
      revision_id: string;
    }) => void;
    updateMock
      .mockImplementationOnce(() =>
        new Promise((resolve) => {
          resolveFirstSave = resolve;
        })
      )
      .mockResolvedValueOnce({ id: "entry-1", revision_id: "rev-3" });

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [markdownForm]}
      />
    ));

    const body = await screen.findByLabelText("Body");
    fireEvent.input(body, { target: { value: "# Save started" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0][2]).toMatchObject({
      parent_revision_id: "rev-1",
      fields: { Body: "# Save started" },
    });

    fireEvent.input(body, { target: { value: "# Edited while saving" } });
    resolveFirstSave({ id: "entry-1", revision_id: "rev-2" });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    );
    expect(body).toHaveValue("# Edited while saving");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
    expect(updateMock.mock.calls[1][2]).toMatchObject({
      parent_revision_id: "rev-2",
      fields: { Body: "# Edited while saving" },
    });
  });

  it("prevents the browser save action without mutating a clean Entry", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(storedEntry());

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    notes.focus();
    expect(fireEvent.keyDown(notes, { key: "s", ctrlKey: true })).toBe(false);
    expect(entryApi.update).not.toHaveBeenCalled();
  });

  it("does not save the Entry behind an open confirmation dialog", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(storedEntry());

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "local edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete entry" }));
    const dialog = await screen.findByRole("dialog");

    expect(fireEvent.keyDown(dialog, { key: "s", ctrlKey: true })).toBe(
      false,
    );
    expect(entryApi.update).not.toHaveBeenCalled();
  });

  it("REQ-FE-035: hides internal identifiers when Entry loading fails and keeps recovery actions", async () => {
    const getMock = entryApi.get as ReturnType<typeof vi.fn>;
    getMock.mockRejectedValueOnce(new Error("Temporary network failure"))
      .mockResolvedValueOnce(storedEntry());

    const { container } = render(() => (
      <EntryDetailPane
        spaceId={() => "space-private-opaque-id"}
        entryId={() => "entry-private-opaque-id"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    await screen.findByText(/Failed to load the entry/);
    expect(container).not.toHaveTextContent("space-private-opaque-id");
    expect(container).not.toHaveTextContent("entry-private-opaque-id");
    expect(screen.getByRole("button", { name: "Back to Form" }))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByLabelText("Notes");
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it("cancelling the delete dialog sends nothing and keeps the draft", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );
    const onDeleted = vi.fn();

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={onDeleted}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    const back = screen.getByRole("link", { name: "Back to Form" });
    expect(screen.getAllByRole("link", { name: "Back to Form" }))
      .toHaveLength(1);
    const entryHeader = back.closest(".ui-entry-header");
    expect(entryHeader?.firstElementChild?.firstElementChild).toBe(back);
    fireEvent.input(notes, { target: { value: "local edit" } });

    fireEvent.click(screen.getByRole("button", { name: "Delete entry" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Delete this entry?");
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toHaveFocus();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(entryApi.delete).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    // The draft survives the cancelled delete.
    expect(screen.getByLabelText("Notes")).toHaveValue("local edit");
  });

  it("keeps the user draft on 409, gives ID-free conflict guidance, and re-saves on the adopted base", async () => {
    const getMock = entryApi.get as ReturnType<typeof vi.fn>;
    getMock.mockResolvedValueOnce(storedEntry()).mockResolvedValueOnce(
      storedEntry({
        fields: { Notes: "teammate version" },
        revision_id: "server-rev",
      }),
    );
    const updateMock = entryApi.update as ReturnType<typeof vi.fn>;
    updateMock.mockRejectedValueOnce(
      new RevisionConflictError(
        "Revision conflict",
        "server-rev",
        new UgoiteApiError({
          kind: "conflict",
          code: "REVISION_CONFLICT",
          operation: "entry.update",
          status: 409,
          message: "Revision conflict",
          detail: { current_revision_id: "server-rev" },
        }),
      ),
    );
    updateMock.mockResolvedValue({ id: "entry-1", revision_id: "rev-3" });

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "my draft edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // No Reload-destroys-draft: the conflict guidance and exact typed draft
    // stay visible without exposing the raw server revision ID.
    const conflict = await screen.findByText(
      "Someone else saved first — your draft is kept",
    );
    expect(conflict).toBeInTheDocument();
    const conflictAlert = conflict.closest('[role="alert"]')!;
    expect(conflictAlert).toHaveTextContent("The server has a newer revision.");
    expect(conflictAlert).not.toHaveTextContent("server-rev");
    expect(document.body).not.toHaveTextContent("server-rev");
    expect(screen.getByLabelText("Notes")).toHaveValue("my draft edit");

    // Side-by-side review: latest is read-only text, local stays editable.
    fireEvent.click(
      screen.getByRole("button", { name: "Show latest saved version" }),
    );
    const latestSection = await screen.findByLabelText(
      "Latest saved version (read-only)",
    );
    expect(latestSection).toHaveTextContent("teammate version");
    expect(
      within(latestSection).queryByRole("textbox"),
    ).toBeNull();
    const localSection = screen.getByLabelText(
      "Your draft (keeps your edits)",
    );
    expect(localSection).toHaveTextContent("my draft edit");

    // Adopting the base re-points the next save; the draft is untouched and
    // no auto-merge rewrites either side.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Continue editing on the latest revision",
      }),
    );
    expect(screen.getByLabelText("Notes")).toHaveValue("my draft edit");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
    const retryPayload = updateMock.mock.calls[1][2] as Record<
      string,
      unknown
    >;
    expect(retryPayload.parent_revision_id).toBe("server-rev");
    await waitFor(() =>
      expect(
        screen.queryByText("Someone else saved first — your draft is kept"),
      ).not.toBeInTheDocument()
    );
  });

  it("confirms unsaved-work navigation through the shared dialog, never window.confirm", async () => {
    // The navigation guard covers authoring sessions (create flow): typing
    // marks dirty work, and leaving asks through the shared dialog.
    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        forms={() => [notesForm]}
        createForm={() => notesForm}
        onCreated={vi.fn()}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "unsaved draft" } });
    expect(capturedBeforeLeave).toBeDefined();

    let prevented = false;
    let retried = false;
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
      retry: () => {
        retried = true;
      },
    });

    expect(prevented).toBe(true);
    expect(retried).toBe(false);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Leave without saving?");
    expect(dialog).toHaveAccessibleDescription(
      "You have unsaved Entry work. Leave and discard it?",
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Discard changes" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(retried).toBe(true);
  });

  it("keeps an existing Entry edit when navigation is cancelled and confirms an explicit discard", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );
    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "unsaved existing edit" } });
    expect(capturedBeforeLeave).toBeDefined();

    let retryCount = 0;
    const attemptLeave = () =>
      capturedBeforeLeave!({
        defaultPrevented: false,
        preventDefault: vi.fn(),
        retry: () => retryCount++,
      });

    attemptLeave();
    const cancelDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(cancelDialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(notes).toHaveValue("unsaved existing edit");
    expect(retryCount).toBe(0);

    attemptLeave();
    const discardDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(discardDialog).getByRole("button", { name: "Discard changes" }),
    );
    expect(retryCount).toBe(1);
  });

  it("warns before closing or reloading with unsaved edits to an existing Entry", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );
    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "unsaved existing edit" } });
    const event = new Event("beforeunload", { cancelable: true });
    const dispatchResult = window.dispatchEvent(event);

    expect(dispatchResult).toBe(false);
    expect(event.defaultPrevented).toBe(true);
  });

  it("blocks SPA navigation while an existing Entry save is in flight", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );
    const updateMock = entryApi.update as ReturnType<typeof vi.fn>;
    let resolveSave!: (result: { id: string; revision_id: string }) => void;
    updateMock.mockImplementationOnce(() =>
      new Promise((resolve) => {
        resolveSave = resolve;
      })
    );

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "save is pending" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));

    let prevented = false;
    let retryCount = 0;
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
      retry: () => retryCount++,
    });

    expect(prevented).toBe(true);
    expect(retryCount).toBe(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resolveSave({ id: "entry-1", revision_id: "rev-2" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    );
    expect(notes).toHaveValue("save is pending");
  });

  it("offers the normal leave choice after an in-flight Entry save fails", async () => {
    (entryApi.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      storedEntry(),
    );
    const updateMock = entryApi.update as ReturnType<typeof vi.fn>;
    let rejectSave!: (error: Error) => void;
    updateMock.mockImplementationOnce(() =>
      new Promise((_, reject) => {
        rejectSave = reject;
      })
    );

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        entryId={() => "entry-1"}
        forms={() => [notesForm]}
        onDeleted={vi.fn()}
      />
    ));

    const notes = await screen.findByLabelText("Notes");
    fireEvent.input(notes, { target: { value: "save did not finish" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));

    let prevented = false;
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
      retry: vi.fn(),
    });
    expect(prevented).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rejectSave(new Error("request failed"));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    );
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: vi.fn(),
      retry: vi.fn(),
    });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(notes).toHaveValue("save did not finish");
  });

  it("does not treat an untouched new Entry as unsaved work", async () => {
    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        forms={() => [notesForm]}
        createForm={() => notesForm}
        onDeleted={vi.fn()}
      />
    ));

    await screen.findByLabelText("Notes");
    let prevented = false;
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
      retry: vi.fn(),
    });
    const event = new Event("beforeunload", { cancelable: true });

    expect(prevented).toBe(false);
    expect(window.dispatchEvent(event)).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("blocks navigation and browser leave while an empty new Entry is being saved", async () => {
    let resolveCreate!: (result: { id: string; revision_id: string }) => void;
    const createMock = entryApi.create as ReturnType<typeof vi.fn>;
    createMock.mockImplementationOnce(() =>
      new Promise((resolve) => {
        resolveCreate = resolve;
      })
    );
    let createNavigationPrevented = true;
    const onCreated = vi.fn(() => {
      let prevented = false;
      capturedBeforeLeave!({
        defaultPrevented: false,
        preventDefault: () => {
          prevented = true;
        },
        retry: vi.fn(),
      });
      createNavigationPrevented = prevented;
    });

    render(() => (
      <EntryDetailPane
        spaceId={() => "default"}
        forms={() => [notesForm]}
        createForm={() => notesForm}
        onCreated={onCreated}
        onDeleted={vi.fn()}
      />
    ));

    const save = await screen.findByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));

    let prevented = false;
    capturedBeforeLeave!({
      defaultPrevented: false,
      preventDefault: () => {
        prevented = true;
      },
      retry: vi.fn(),
    });
    const event = new Event("beforeunload", { cancelable: true });

    expect(prevented).toBe(true);
    expect(window.dispatchEvent(event)).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    resolveCreate({ id: "entry-1", revision_id: "rev-1" });
    await waitFor(() =>
      expect(onCreated).toHaveBeenCalledWith({
        id: "entry-1",
        revision_id: "rev-1",
      })
    );
    expect(createNavigationPrevented).toBe(false);
  });
});
