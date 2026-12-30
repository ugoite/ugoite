import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal, type JSX } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { entryApi, formApi, spaceApi } from "~/lib/ugoite-client";
import type { EntryRevisionContent, Form, SpaceMember } from "~/lib/types";
import { setLocale } from "~/lib/i18n";
import {
  consumeToolDraftTransfer,
  peekToolDraftTransfer,
  stageToolDraftTransfer,
} from "~/lib/tool-draft-transfer";
import SpaceToolsRoute from "./tools";

const [searchParams, updateSearchParams] = createStore<
  Record<string, string | string[] | undefined>
>({});
const setSearchParams = vi.fn((next: Record<string, unknown>) =>
  updateSearchParams(reconcile(
    next as Record<
      string,
      string | string[] | undefined
    >,
  ))
);
const navigate = vi.fn();
const [spaceId, setSpaceId] = createSignal("space-one");

vi.mock("@solidjs/router", () => ({
  A: (
    props: {
      href: string;
      class?: string;
      children: JSX.Element;
      title?: string;
      id?: string;
      onClick?: (event: MouseEvent) => void;
    },
  ) => (
    <a
      href={props.href}
      class={props.class}
      title={props.title}
      id={props.id}
      onClick={props.onClick}
    >
      {props.children}
    </a>
  ),
  useParams: () => ({
    get space_id() {
      return spaceId();
    },
  }),
  useNavigate: () => navigate,
  useSearchParams: () => [searchParams, setSearchParams],
}));

const toolForm = (name: string, id: string): Form => ({
  id,
  name,
  version: 1,
  template: "",
  tool_package_profile: 1,
  fields: {
    Name: { type: "string", required: true },
    Package: {
      type: "string",
      required: true,
      semantic_role: "ugoite.tool.package",
    },
  },
  allow_extra_attributes: "deny",
});

const entry = (id: string, preview: string) => ({
  id,
  form_id: "tool-form",
  revision_id: `revision-${id}`,
  created_at_micros: 1_772_960_000_000_000,
  updated_at_micros: 1_772_963_000_000_000,
  preview,
});

const spaceMember = (
  role: SpaceMember["role"],
  actions: SpaceMember["actions"],
  isCurrent = true,
): SpaceMember => ({
  principal: {
    principal_id: "owner-one",
    kind: "human",
    display_name: "Owner",
    state: "active",
    created_at: "2026-01-01T00:00:00.000Z",
  },
  role,
  actions,
  is_current: isCurrent,
  created_at: "2026-01-01T00:00:00.000Z",
});

describe("/spaces/:space_id/tools", () => {
  beforeEach(() => {
    setLocale("en");
    setSpaceId("space-one");
    window.history.replaceState(null, "");
    updateSearchParams(reconcile({}));
    setSearchParams.mockClear();
    navigate.mockClear();
    vi.restoreAllMocks();
    consumeToolDraftTransfer("space-one", toolForm("Tool", "tool-form"));
    vi.spyOn(formApi, "list").mockResolvedValue([
      toolForm("Tool", "tool-form"),
      {
        ...toolForm("Metadata", "metadata-form"),
        tool_package_profile: undefined,
      },
    ]);
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [entry("tool-entry", "Welcome")],
      has_more: false,
    });
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("owner", ["read", "create", "update", "delete", "share"]),
    ]);
    vi.spyOn(formApi, "listTypes").mockResolvedValue([
      "string",
      "double",
      "boolean",
    ]);
  });

  it("filters by the Tool Package profile and queries only that Form", async () => {
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: /Welcome/ }))
      .toHaveAttribute("href", "/spaces/space-one/entries/tool-entry");
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(1));
    expect(vi.mocked(entryApi.query).mock.calls[0][1].query.scope)
      .toEqual({ kind: "form", form_id: "tool-form" });
    expect(screen.queryByRole("option", { name: "Metadata" }))
      .not.toBeInTheDocument();
  });

  it("uses the selected Form and explicit search text", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      toolForm("Alpha", "form-a"),
      toolForm("Beta", "form-b"),
    ]);
    render(() => <SpaceToolsRoute />);
    await screen.findByRole("link", { name: /Welcome/ });

    const formSelector = screen.getByRole("combobox", { name: "Tool Form" });
    fireEvent.input(formSelector, {
      target: { value: "Beta" },
    });
    fireEvent.click(await screen.findByRole("option", { name: "Beta" }));
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(2));
    expect(vi.mocked(entryApi.query).mock.calls[1][1].query.scope)
      .toEqual({ kind: "form", form_id: "form-b" });
    fireEvent.input(screen.getByRole("searchbox", { name: "Search Tools" }), {
      target: { value: "Needle" },
    });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(3));
    expect(vi.mocked(entryApi.query).mock.calls[2][1].query.text).toBe(
      "Needle",
    );
    expect(setSearchParams).toHaveBeenCalledWith({ form: "Beta", q: "Needle" });
  });

  it("clears an empty search while preserving the selected Form and focus", async () => {
    setSearchParams({ form: "Tool", q: "missing" });
    vi.spyOn(entryApi, "query")
      .mockResolvedValueOnce({
        rows: [entry("tool-entry", "First matching page")],
        has_more: true,
        next: "cursor-next",
      })
      .mockResolvedValueOnce({ rows: [], has_more: false })
      .mockResolvedValueOnce({ rows: [], has_more: false });
    render(() => <SpaceToolsRoute />);

    await screen.findByRole("link", { name: /First matching page/ });
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Clear search" }),
    );

    const search = screen.getByRole("searchbox", { name: "Search Tools" });
    expect(search).toHaveValue("");
    expect(document.activeElement).toBe(search);
    expect(setSearchParams).toHaveBeenCalledWith({
      form: "Tool",
      q: undefined,
    });
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(3));
    const secondPageRequest = vi.mocked(entryApi.query).mock.calls[1][1];
    expect(secondPageRequest.after).toBe("cursor-next");
    const clearedRequest = vi.mocked(entryApi.query).mock.calls[2][1];
    expect(clearedRequest.query.scope).toEqual({
      kind: "form",
      form_id: "tool-form",
    });
    expect(clearedRequest.query.text).toBeUndefined();
    expect(clearedRequest).not.toHaveProperty("after");
  });

  it("shows New Entry when the active membership includes create", async () => {
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [],
      has_more: false,
    });
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: "New Entry" }))
      .toHaveAttribute("href", "/spaces/space-one/entries/new?form=Tool");
  });

  it("hides New Entry when the active membership lacks create", async () => {
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [],
      has_more: false,
    });
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("viewer", ["read"]),
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("heading", { name: "No accessible Tools" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New Entry" }))
      .not.toBeInTheDocument();
  });

  it("hides New Entry when no current Space principal is returned", async () => {
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [],
      has_more: false,
    });
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember(
        "owner",
        ["read", "create", "update", "delete", "share"],
        false,
      ),
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("heading", { name: "No accessible Tools" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New Entry" }))
      .not.toBeInTheDocument();
  });

  it("hides New Entry when the permission lookup fails", async () => {
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [],
      has_more: false,
    });
    vi.spyOn(spaceApi, "listMembers").mockRejectedValue(
      new Error("membership unavailable"),
    );
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("heading", { name: "No accessible Tools" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New Entry" }))
      .not.toBeInTheDocument();
  });

  it("keeps the Japanese no-match state and clear action concise", async () => {
    setLocale("ja");
    setSearchParams({ form: "Tool", q: "見つからない" });
    vi.spyOn(entryApi, "query").mockResolvedValue({
      rows: [],
      has_more: false,
    });
    render(() => <SpaceToolsRoute />);

    expect(
      await screen.findByRole("heading", {
        name: "一致するツールがありません",
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "検索をクリア" }));
    expect(setSearchParams).toHaveBeenCalledWith({
      form: "Tool",
      q: undefined,
    });
  });

  it("opens the exact revision returned by the Entry query", async () => {
    const form = toolForm("Tool", "tool-form");
    const revision: EntryRevisionContent = {
      revision_id: "revision-tool-entry",
      form_definition: form,
      fields: { Package: `sha256:${"a".repeat(64)}` },
      markdown: "",
    };
    vi.spyOn(entryApi, "get").mockResolvedValue({
      id: "tool-entry",
      revision_id: "revision-tool-entry",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    vi.spyOn(entryApi, "getRevision").mockResolvedValue(revision);
    render(() => <SpaceToolsRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Open Tool Welcome" }),
    );
    await waitFor(() =>
      expect(entryApi.getRevision).toHaveBeenCalledWith(
        "space-one",
        "tool-entry",
        "revision-tool-entry",
      )
    );
    expect(await screen.findByRole("dialog", { name: "Tool" }))
      .toBeInTheDocument();
  });

  it("asks for a list refresh when the Entry head changed", async () => {
    vi.spyOn(entryApi, "get").mockResolvedValue({
      id: "tool-entry",
      revision_id: "revision-newer",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
    });
    const getRevision = vi.spyOn(entryApi, "getRevision");
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Open Tool Welcome" }),
    );

    expect(await screen.findByText("A newer version is available."))
      .toBeInTheDocument();
    expect(getRevision).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(2));
  });

  it("follows form and search state changes from browser history", async () => {
    render(() => <SpaceToolsRoute />);
    await screen.findByRole("link", { name: /Welcome/ });
    setSearchParams({ form: "Tool", q: "newer" });

    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(2));
    expect(vi.mocked(entryApi.query).mock.calls[1][1].query.text).toBe("newer");

    setSearchParams({ form: "Tool", q: undefined });
    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(3));
    expect(vi.mocked(entryApi.query).mock.calls[2][1].query.text)
      .toBeUndefined();
  });

  it("uses the Form in browser history without querying the prior Form", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      toolForm("Alpha", "form-a"),
      toolForm("Beta", "form-b"),
    ]);
    render(() => <SpaceToolsRoute />);
    await screen.findByRole("link", { name: /Welcome/ });
    setSearchParams({ form: "Beta" });

    await waitFor(() => expect(entryApi.query).toHaveBeenCalledTimes(2));
    expect(vi.mocked(entryApi.query).mock.calls[1][1].query.scope)
      .toEqual({ kind: "form", form_id: "form-b" });
  });

  it("does not silently select a different Form from an invalid deep link", async () => {
    setSearchParams({ form: "Missing" });
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByText("Choose a Tool Form")).toBeInTheDocument();
    expect(entryApi.query).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Tool Form" }))
      .toHaveValue("");
  });

  it("restores a history entry's page cursor before returning focus to its Entry", async () => {
    window.history.replaceState({
      ugoiteToolsList: {
        spaceId: "space-one",
        formId: "tool-form",
        text: "",
        cursorStack: [undefined, "cursor-page-two"],
        scrollY: 180,
        focusEntryId: "tool-entry",
      },
    }, "");
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    render(() => <SpaceToolsRoute />);

    const row = await screen.findByRole("link", { name: /Welcome/ });
    await waitFor(() =>
      expect(vi.mocked(entryApi.query).mock.calls[0][1].after)
        .toBe("cursor-page-two")
    );
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(window.scrollTo).toHaveBeenCalledWith(0, 180);
  });

  it("saves list state on the current history entry before opening an Entry", async () => {
    render(() => <SpaceToolsRoute />);
    const row = await screen.findByRole("link", { name: /Welcome/ });
    fireEvent.click(row);

    expect(window.history.state.ugoiteToolsList).toMatchObject({
      spaceId: "space-one",
      formId: "tool-form",
      text: "",
      focusEntryId: "tool-entry",
    });
  });

  it("shows the Forms action when no Tool Form is available", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: "Forms" }))
      .toHaveAttribute("href", "/spaces/space-one/forms");
    expect(entryApi.query).not.toHaveBeenCalled();
  });

  it("creates a Tool Form from the first-run state and opens its new Entry", async () => {
    const ordinaryForm: Form = {
      id: "ordinary",
      name: "Ordinary",
      version: 1,
      template: "# Ordinary\n",
      fields: {},
      allow_extra_attributes: "deny",
    };
    vi.spyOn(formApi, "list").mockResolvedValue([ordinaryForm]);
    const create = vi.spyOn(formApi, "create").mockImplementation(
      async (_requestedSpaceId, payload) => payload,
    );
    render(() => <SpaceToolsRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    expect(await screen.findByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    expect(
      (screen.getAllByPlaceholderText("Column Name") as HTMLInputElement[])
        .map((input) => input.value),
    ).toEqual(["Name", "Description", "Tool"]);
    expect(screen.queryByRole("button", { name: "Tool preset" }))
      .not.toBeInTheDocument();

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Tools_2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith(
      "space-one",
      expect.objectContaining({
        name: "Tools_2",
        tool_package_profile: 1,
        fields: expect.objectContaining({
          Tool: {
            type: "string",
            required: true,
            semantic_role: "ugoite.tool.package",
            target_form: undefined,
            items: undefined,
          },
        }),
      }),
    );
    expect(navigate).toHaveBeenCalledWith(
      "/spaces/space-one/entries/new?form=Tools_2",
    );
  });

  it("rechecks every Form name before saving the Tool preset", async () => {
    const ordinary = (name: string): Form => ({
      id: `form-${name}`,
      name,
      version: 1,
      template: `# ${name}\n`,
      fields: {},
      allow_extra_attributes: "deny",
    });
    vi.spyOn(formApi, "list")
      .mockResolvedValueOnce([ordinary("Initial")])
      .mockResolvedValueOnce([ordinary("Initial"), ordinary("Taken")]);
    const create = vi.spyOn(formApi, "create");
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    await screen.findByRole("dialog", { name: "Create New Form" });
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Taken" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps the first-run dialog open when a create-only save detects a race", async () => {
    const ordinary: Form = {
      id: "ordinary",
      name: "Ordinary",
      version: 1,
      template: "# Ordinary\n",
      fields: {},
      allow_extra_attributes: "deny",
    };
    vi.spyOn(formApi, "list").mockResolvedValue([ordinary]);
    const create = vi.spyOn(formApi, "create").mockRejectedValue(
      new Error("Form already exists: Taken"),
    );
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    await screen.findByRole("dialog", { name: "Create New Form" });
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Taken" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      "space-one",
      expect.objectContaining({ name: "Taken", tool_package_profile: 1 }),
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps the dialog closed while Form types load and opens it after loading", async () => {
    let resolveTypes: ((types: string[]) => void) | undefined;
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    vi.spyOn(formApi, "listTypes").mockImplementationOnce(() =>
      new Promise((resolve) => resolveTypes = resolve)
    );
    render(() => <SpaceToolsRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create Tool Form" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    resolveTypes?.(["string"]);

    expect(await screen.findByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
  });

  it("clears stale Form type loading when switching Spaces", async () => {
    let resolveOldTypes: ((types: string[]) => void) | undefined;
    vi.spyOn(formApi, "list").mockImplementation(async (requestedSpaceId) => [
      {
        ...toolForm("Ordinary", `${requestedSpaceId}-ordinary`),
        tool_package_profile: undefined,
      },
    ]);
    vi.spyOn(formApi, "listTypes").mockImplementation((requestedSpaceId) =>
      requestedSpaceId === "space-one"
        ? new Promise((resolve) => resolveOldTypes = resolve)
        : Promise.resolve(["string"])
    );
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    expect(await screen.findByRole("status")).toBeInTheDocument();

    setSpaceId("space-two");
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    expect(await screen.findByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    resolveOldTypes?.(["double"]);
    expect(screen.getByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
  });

  it("offers a retry when Form types fail to load", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    const listTypes = vi.spyOn(formApi, "listTypes")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(["string"]);
    render(() => <SpaceToolsRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    expect(await screen.findByText("Could not load Form types."))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    expect(listTypes).toHaveBeenCalledTimes(2);
  });

  it("keeps first-run creation hidden without current create permission", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("viewer", ["read"]),
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: "Forms" }))
      .toHaveAttribute("href", "/spaces/space-one/forms");
    expect(screen.queryByRole("button", { name: "Create Tool Form" }))
      .not.toBeInTheDocument();
    expect(formApi.listTypes).not.toHaveBeenCalled();
  });

  it("hides first-run creation for a stale Space principal", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("owner", ["read", "create"], false),
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: "Forms" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create Tool Form" }))
      .not.toBeInTheDocument();
    expect(formApi.listTypes).not.toHaveBeenCalled();
  });

  it("hides first-run creation when membership lookup fails", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    vi.spyOn(spaceApi, "listMembers").mockRejectedValue(
      new Error("membership unavailable"),
    );
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("link", { name: "Forms" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create Tool Form" }))
      .not.toBeInTheDocument();
    expect(formApi.listTypes).not.toHaveBeenCalled();
  });

  it("keeps the first-run dialog open when the fresh Form list fails", async () => {
    const ordinary: Form = {
      id: "ordinary",
      name: "Ordinary",
      version: 1,
      template: "# Ordinary\n",
      fields: {},
      allow_extra_attributes: "deny",
    };
    vi.spyOn(formApi, "list")
      .mockResolvedValueOnce([ordinary])
      .mockRejectedValueOnce(new Error("offline"));
    const create = vi.spyOn(formApi, "create");
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    await screen.findByRole("dialog", { name: "Create New Form" });
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "NewTool" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Create New Form" }))
      .toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("closes the first-run dialog without saving when cancelled", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    const create = vi.spyOn(formApi, "create");
    render(() => <SpaceToolsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create Tool Form" }),
    );
    await screen.findByRole("dialog", { name: "Create New Form" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("offers draft Preview without a Tool Form or create permission", async () => {
    vi.spyOn(formApi, "list").mockResolvedValue([
      { ...toolForm("Ordinary", "ordinary"), tool_package_profile: undefined },
    ]);
    vi.spyOn(formApi, "listTypes");
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("viewer", ["read"]),
    ]);
    render(() => <SpaceToolsRoute />);

    fireEvent.click(await screen.findByRole("button", { name: "Try draft" }));
    expect(await screen.findByRole("dialog", { name: "Try draft" }))
      .toBeInTheDocument();
    expect(vi.mocked(formApi.listTypes)).not.toHaveBeenCalled();
    expect(entryApi.query).not.toHaveBeenCalled();
  });

  it("continues an imported draft into the selected Form's canonical New Entry", async () => {
    const file = new File(
      ['<meta name="ugoite-api" content="1"><main>continued</main>'],
      "index.html",
      { type: "text/html" },
    );
    const bytes = new TextEncoder().encode(
      '<meta name="ugoite-api" content="1"><main>continued</main>',
    );
    Object.defineProperty(file, "arrayBuffer", {
      value: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
    });
    render(() => <SpaceToolsRoute />);
    fireEvent.click(await screen.findByRole("button", { name: "Try draft" }));
    const input = screen.getByLabelText("HTML file") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [file],
    });
    fireEvent.change(input);
    await screen.findByText("runtime/index.html");

    fireEvent.click(
      screen.getByRole("button", { name: "Continue editing" }),
    );
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(
        "/spaces/space-one/entries/new?form=Tool",
      )
    );
    const transfer = peekToolDraftTransfer(
      "space-one",
      toolForm("Tool", "tool-form"),
    );
    expect(transfer?.entrypoint).toBe("runtime/index.html");
    expect(
      new TextDecoder().decode(transfer?.files.get("runtime/index.html")),
    ).toContain("continued");
    expect(consumeToolDraftTransfer(
      "space-one",
      toolForm("Tool", "tool-form"),
    )).toBeDefined();
  });

  it("keeps Preview but hides Continue editing without create permission", async () => {
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("viewer", ["read"]),
    ]);
    render(() => <SpaceToolsRoute />);
    fireEvent.click(await screen.findByRole("button", { name: "Try draft" }));
    const input = screen.getByLabelText("HTML file") as HTMLInputElement;
    const file = new File(["<main>draft</main>"], "index.html", {
      type: "text/html",
    });
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [file],
    });
    fireEvent.change(input);
    await screen.findByText("runtime/index.html");

    expect(screen.queryByRole("button", { name: "Continue editing" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Try$/ })).toBeEnabled();
  });

  it("restores an unconsumed transfer when returning to Tools", async () => {
    stageToolDraftTransfer(
      "space-one",
      toolForm("Tool", "tool-form"),
      new Map([[
        "runtime/index.html",
        new TextEncoder().encode("<main>restored draft</main>"),
      ]]),
      "runtime/index.html",
    );
    vi.spyOn(spaceApi, "listMembers").mockResolvedValue([
      spaceMember("viewer", ["read"]),
    ]);
    render(() => <SpaceToolsRoute />);

    expect(await screen.findByRole("dialog", { name: "Try draft" }))
      .toBeInTheDocument();
    expect(screen.getByText("runtime/index.html")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue editing" }))
      .not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Try$/ })).toBeEnabled();
    expect(consumeToolDraftTransfer(
      "space-one",
      toolForm("Tool", "tool-form"),
    )).toBeDefined();
  });
});
