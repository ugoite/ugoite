import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStore, reconcile } from "solid-js/store";
import type { Form, Space } from "~/lib/types";
import {
  consumeToolDraftTransfer,
  peekToolDraftTransfer,
  stageToolDraftTransfer,
} from "~/lib/tool-draft-transfer";
import { formApi, spaceApi } from "~/lib/ugoite-client";
import NewEntryRoute from "./new";

const [searchParams, setSearchParams] = createStore<
  Partial<Record<string, string>>
>({});
const navigate = vi.fn();

vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigate,
  useParams: () => ({ space_id: "default" }),
  useSearchParams: () => [searchParams, setSearchParams],
  A: (props: { href: string; class?: string; children?: unknown }) => (
    <a href={props.href} class={props.class}>{props.children}</a>
  ),
}));
vi.mock("~/components/SpaceShell", () => ({
  SpaceShell: (props: { children: unknown }) => <div>{props.children}</div>,
}));
vi.mock("~/components/EntryDetailPane", () => ({
  EntryDetailPane: (props: {
    createForm?: () => Form | undefined;
    initialToolPackageWork?: {
      spaceId: string;
      form: { id: string; name: string; version: number };
      files: Map<string, Uint8Array>;
      entrypoint: string;
    };
    onCreateFormChange?: (name: string) => void;
    onCreated?: (result: { id: string; revision_id: string }) => void;
    onDeleted: () => void;
  }) => (
    <div>
      <p>Shared entry editor: {props.createForm?.()?.name}</p>
      <output data-testid="selected-form-schema">
        {JSON.stringify(props.createForm?.()?.fields)}
      </output>
      <output data-testid="transferred-tool-work">
        {props.initialToolPackageWork
          ? new TextDecoder().decode(
            props.initialToolPackageWork.files.get("runtime/index.html"),
          )
          : ""}
      </output>
      <button
        type="button"
        onClick={() => props.onCreateFormChange?.("Meeting")}
      >
        Select Meeting
      </button>
      <button
        type="button"
        onClick={() =>
          props.onCreated?.({ id: "entry-1", revision_id: "revision-1" })}
      >
        Save entry
      </button>
      <button type="button" onClick={props.onDeleted}>Cancel</button>
    </div>
  ),
}));
vi.mock("~/lib/ugoite-client", () => ({
  formApi: { list: vi.fn() },
  spaceApi: { get: vi.fn() },
}));

const forms: Form[] = [
  {
    name: "Notes",
    version: 1,
    template: "",
    fields: {},
    allow_extra_attributes: "deny" as const,
  },
  {
    id: "form-meeting",
    name: "Meeting",
    version: 1,
    template: "",
    fields: {},
    allow_extra_attributes: "deny" as const,
  },
  {
    name: "Typed",
    version: 1,
    template: "",
    fields: {
      Status: { type: "string", required: true },
      Count: { type: "integer", required: true },
    },
    allow_extra_attributes: "deny" as const,
  },
];
const space: Space = {
  space_uid: "default",
  name: "Default",
  created_at: "2026-01-01T00:00:00Z",
  // Legacy preference: entry creation must ignore it and offer the
  // available Forms without a hidden default.
  settings: { default_form: "Meeting" },
};

describe("NewEntryRoute", () => {
  beforeEach(() => {
    navigate.mockReset();
    setSearchParams(reconcile({}));
    vi.mocked(formApi.list).mockResolvedValue(forms);
    vi.mocked(spaceApi.get).mockResolvedValue(space);
  });

  it("reuses the shared editor and prefers the Form requested by the route", async () => {
    setSearchParams("form", "Meeting");
    render(() => <NewEntryRoute />);
    await waitFor(() =>
      expect(screen.getByText("Shared entry editor: Meeting"))
        .toBeInTheDocument()
    );
  });

  it("does not open a different Form when the requested Form is missing", async () => {
    setSearchParams("form", "Missing");
    render(() => <NewEntryRoute />);
    expect(await screen.findByText(/No such form “Missing”/))
      .toBeInTheDocument();
    expect(screen.queryByText(/Shared entry editor:/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Forms" }))
      .toBeInTheDocument();
  });

  it("uses the first available Form only when the route has no Form target", async () => {
    render(() => <NewEntryRoute />);
    await waitFor(() =>
      expect(screen.getByText("Shared entry editor: Notes"))
        .toBeInTheDocument()
    );
  });

  it("does not use the unscoped fallback for an empty form target", async () => {
    setSearchParams("form", "");
    render(() => <NewEntryRoute />);
    expect(await screen.findByText("The requested Form is unavailable."))
      .toBeInTheDocument();
    expect(screen.queryByText(/Shared entry editor:/)).not.toBeInTheDocument();
  });

  it("shows a distinct unavailable state for an existing noncreatable Form", async () => {
    setSearchParams("form", "SQL");
    vi.mocked(formApi.list).mockResolvedValue([{
      name: "SQL",
      version: 1,
      template: "",
      fields: {},
      allow_extra_attributes: "deny" as const,
    }, ...forms]);
    render(() => <NewEntryRoute />);

    expect(await screen.findByText(/cannot be used for new Entries/))
      .toBeInTheDocument();
    expect(screen.queryByText(/Shared entry editor:/)).not.toBeInTheDocument();
  });

  it("follows a changed route target instead of keeping its prior selection", async () => {
    render(() => <NewEntryRoute />);
    expect(await screen.findByText("Shared entry editor: Notes"))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Select Meeting" }));
    expect(screen.getByText("Shared entry editor: Meeting"))
      .toBeInTheDocument();

    setSearchParams("form", "Missing");

    expect(await screen.findByText(/No such form “Missing”/))
      .toBeInTheDocument();
    expect(screen.queryByText(/Shared entry editor:/)).not.toBeInTheDocument();
  });

  it("preserves required typed fields when opening the shared editor", async () => {
    setSearchParams("form", "Typed");
    render(() => <NewEntryRoute />);

    await waitFor(() =>
      expect(screen.getByTestId("selected-form-schema")).toHaveTextContent(
        '"Status":{"type":"string","required":true}',
      )
    );
    expect(screen.getByTestId("selected-form-schema")).toHaveTextContent(
      '"Count":{"type":"integer","required":true}',
    );
  });

  it("waits for both route resources before opening the editor", async () => {
    let resolveForms: (forms: Form[]) => void;
    let resolveSpace: (space: Space) => void;
    vi.mocked(formApi.list).mockReturnValue(
      new Promise<Form[]>((resolve) => {
        resolveForms = resolve;
      }),
    );
    vi.mocked(spaceApi.get).mockReturnValue(
      new Promise<Space>((resolve) => {
        resolveSpace = resolve;
      }),
    );

    render(() => <NewEntryRoute />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading entry form");
    resolveForms!(forms);
    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    resolveSpace!(space);
    await waitFor(() =>
      expect(screen.getByText("Shared entry editor: Notes")).toBeInTheDocument()
    );
  });

  it("consumes a transferred draft once after the exact Form resolves", async () => {
    const bytes = new TextEncoder().encode("<main>transferred</main>");
    stageToolDraftTransfer(
      "default",
      forms[1],
      new Map([["runtime/index.html", bytes]]),
      "runtime/index.html",
    );
    setSearchParams("form", "Meeting");
    render(() => <NewEntryRoute />);

    expect(await screen.findByTestId("transferred-tool-work"))
      .toHaveTextContent("<main>transferred</main>");
    expect(consumeToolDraftTransfer("default", forms[1]))
      .toBeUndefined();
  });

  it("preserves a transfer when the requested Form cannot be resolved", async () => {
    stageToolDraftTransfer(
      "default",
      forms[1],
      new Map([[
        "runtime/index.html",
        new TextEncoder().encode("<main>waiting</main>"),
      ]]),
      "runtime/index.html",
    );
    setSearchParams("form", "Missing");
    render(() => <NewEntryRoute />);

    expect(await screen.findByText(/No such form “Missing”/))
      .toBeInTheDocument();
    expect(peekToolDraftTransfer("default", forms[1])?.entrypoint)
      .toBe("runtime/index.html");
    expect(consumeToolDraftTransfer("default", forms[1]))
      .toBeDefined();
  });

  it("navigates to the created entry and returns to Forms on cancel", async () => {
    render(() => <NewEntryRoute />);
    fireEvent.click(await screen.findByRole("button", { name: "Save entry" }));
    expect(navigate).toHaveBeenCalledWith(
      "/spaces/default/entries/entry-1",
      { replace: true },
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(navigate).toHaveBeenCalledWith("/spaces/default/forms");
  });

  it("returns to the selected Form grid after Add Row creation", async () => {
    setSearchParams("form", "Meeting");
    setSearchParams("returnTo", "forms");
    render(() => <NewEntryRoute />);

    fireEvent.click(await screen.findByRole("button", { name: "Save entry" }));

    expect(navigate).toHaveBeenCalledWith(
      "/spaces/default/forms/Meeting/entries",
      { replace: true },
    );
  });
});
