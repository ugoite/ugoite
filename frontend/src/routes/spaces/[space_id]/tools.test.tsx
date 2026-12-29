import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { entryApi, formApi } from "~/lib/ugoite-client";
import type { EntryRevisionContent, Form } from "~/lib/types";
import { setLocale } from "~/lib/i18n";
import SpaceToolsRoute from "./tools";

const searchParams: Record<string, string | string[] | undefined> = {};
const setSearchParams = vi.fn((next: Record<string, unknown>) => {
  for (const key of Object.keys(searchParams)) delete searchParams[key];
  Object.assign(searchParams, next);
});
let spaceId = "space-one";

vi.mock("@solidjs/router", () => ({
  A: (
    props: { href: string; class?: string; children: unknown; title?: string },
  ) => (
    <a href={props.href} class={props.class} title={props.title}>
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
    for (const key of Object.keys(searchParams)) delete searchParams[key];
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

    fireEvent.change(screen.getByRole("combobox", { name: "Tool Form" }), {
      target: { value: "form-b" },
    });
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
