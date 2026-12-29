import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createStore, reconcile } from "solid-js/store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { entryApi, formApi } from "~/lib/ugoite-client";
import type { EntryRevisionContent, Form } from "~/lib/types";
import { setLocale } from "~/lib/i18n";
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
let spaceId = "space-one";

vi.mock("@solidjs/router", () => ({
  A: (
    props: {
      href: string;
      class?: string;
      children: unknown;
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
      return spaceId;
    },
  }),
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

describe("/spaces/:space_id/tools", () => {
  beforeEach(() => {
    setLocale("en");
    spaceId = "space-one";
    window.history.replaceState(null, "");
    updateSearchParams(reconcile({}));
    setSearchParams.mockClear();
    vi.restoreAllMocks();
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
});
