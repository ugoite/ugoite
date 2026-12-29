import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { createMemo, createSignal, type JSX, Show } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { entryApi, formApi, spaceApi } from "~/lib/ugoite-client";
import type { Form } from "~/lib/types";
import SpaceDashboardRoute from "./dashboard";

const navigate = vi.fn();
const [activeSpaceId, setActiveSpaceId] = createSignal("default");
vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigate,
  useParams: () => ({
    get space_id() {
      return activeSpaceId();
    },
  }),
  A: (props: { href: string; class?: string; children: JSX.Element }) => (
    <a href={props.href} class={props.class}>{props.children}</a>
  ),
}));
vi.mock(
  "~/components/create-dialogs",
  () => ({
    CreateFormDialog: (props: { open: boolean }) => {
      const open = createMemo(() => props.open);
      return (
        <Show when={open()}>
          <div>Create Form Dialog</div>
        </Show>
      );
    },
  }),
);
vi.mock(
  "~/lib/ugoite-client",
  () => ({
    entryApi: { query: vi.fn() },
    formApi: { list: vi.fn(), listTypes: vi.fn(), create: vi.fn() },
    spaceApi: { get: vi.fn() },
  }),
);

describe("v5 space Home", () => {
  const emptyPage = { rows: [], has_more: false };
  beforeEach(() => {
    navigate.mockReset();
    setActiveSpaceId("default");
    setLocale("en");
    vi.mocked(entryApi.query).mockResolvedValue(emptyPage);
    vi.mocked(formApi.list).mockResolvedValue([]);
    vi.mocked(formApi.listTypes).mockResolvedValue([]);
    vi.mocked(spaceApi.get).mockResolvedValue({
      space_uid: "space-uid",
      name: "Example Space",
      created_at: "2026-01-01T00:00:00Z",
    });
  });
  it("shows one creation action and omits fake Continue and Pinned sections", async () => {
    vi.mocked(formApi.list).mockResolvedValue([{
      name: "Notes",
      version: 1,
      template: "",
      fields: { body: { type: "markdown", required: false } },
      allow_extra_attributes: "deny" as const,
    }]);
    render(() => <SpaceDashboardRoute />);
    expect(await screen.findByRole("heading", { name: "Home" }))
      .toBeInTheDocument();
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Example Space",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recent" })).not
      .toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Continue" }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Pinned" }))
      .not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Entry" })).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Tools" })).toHaveAttribute(
      "href",
      "/spaces/default/tools",
    );
    const actions = document.querySelector(".dashboardHeroActions")!;
    expect(actions.children[0]).toHaveClass("dashboardPrimaryAction");
    expect(actions.children[1]).toHaveClass("dashboardToolAction");
    expect(document.querySelector(".dashboardHeroArt img")).toBeInTheDocument();
  });
  it("shows the latest query results without dropping distinct Entries", async () => {
    vi.mocked(formApi.list).mockResolvedValue([{
      id: "form-notes",
      name: "Notes",
      version: 1,
      template: "",
      fields: {},
      allow_extra_attributes: "deny",
    }]);
    vi.mocked(entryApi.query).mockResolvedValue({
      rows: [
        {
          id: "entry-a",
          form_id: "form-notes",
          revision_id: "r1",
          created_at_micros: 1,
          updated_at_micros: 8,
          preview: "Alpha",
        },
        {
          id: "entry-b",
          form_id: "form-notes",
          revision_id: "r2",
          created_at_micros: 1,
          updated_at_micros: 7,
          preview: "Beta",
        },
        {
          id: "entry-b2",
          form_id: "form-notes",
          revision_id: "r3",
          created_at_micros: 1,
          updated_at_micros: 6,
          preview: "Beta",
        },
        {
          id: "entry-c",
          form_id: "form-notes",
          revision_id: "r4",
          created_at_micros: 1,
          updated_at_micros: 5,
          preview: "Gamma",
        },
        {
          id: "entry-d",
          form_id: "form-notes",
          revision_id: "r5",
          created_at_micros: 1,
          updated_at_micros: 4,
          preview: "Delta",
        },
      ],
      has_more: true,
    });

    render(() => <SpaceDashboardRoute />);

    const recentSection = (await screen.findByRole("heading", {
      name: "Recent",
    }))
      .closest<HTMLElement>("section");
    expect(recentSection).not.toBeNull();
    const recent = within(recentSection!);
    expect(recent.getByRole("list", { name: "Recent" })).toHaveClass(
      "dashboardRecentRows",
    );
    const recentLinks = recent.getAllByRole("link");
    expect(recentLinks).toHaveLength(5);
    expect(recentLinks.map((link) => link.getAttribute("href"))).toEqual([
      "/spaces/default/entries/entry-a",
      "/spaces/default/entries/entry-b",
      "/spaces/default/entries/entry-b2",
      "/spaces/default/entries/entry-c",
      "/spaces/default/entries/entry-d",
    ]);
    expect(recent.getAllByText("Beta")).toHaveLength(2);
    expect(recent.getAllByText("Notes")).toHaveLength(5);
    expect(vi.mocked(entryApi.query).mock.calls[0][1]).toMatchObject({
      query: {
        sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
      },
      projection: { kind: "preview" },
      limit: 5,
    });
  });
  it("starts the dedicated New Entry route when a creatable Form exists", async () => {
    vi.mocked(formApi.list).mockResolvedValue([{
      name: "Notes",
      version: 1,
      template: "",
      fields: {},
      allow_extra_attributes: "deny" as const,
    }]);
    render(() => <SpaceDashboardRoute />);
    const button = (await screen.findAllByRole("button", { name: /Entry/ }))[0];
    fireEvent.click(button);
    expect(navigate).toHaveBeenCalledWith("/spaces/default/entries/new");
  });
  it("opens Form creation and shows the walkthrough for a fresh Space", async () => {
    vi.mocked(formApi.list).mockResolvedValue([]);
    render(() => <SpaceDashboardRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Create your first form" }),
    );
    expect(screen.getByText("Create Form Dialog")).toBeInTheDocument();
    expect(
      await screen.findByRole("link", {
        name: "Create your first entry with the browser walkthrough",
      }),
    )
      .toHaveAttribute(
        "href",
        "https://ugoite.github.io/ugoite/docs/get-started/quickstart",
      );
    const actions = document.querySelector(".dashboardHeroActions")!;
    expect(actions.children[0]).toHaveClass("dashboardPrimaryAction");
    expect(actions.children[1]).toHaveClass("dashboardToolAction");
  });
  it("reserves the hero identity slot and never substitutes the Space ID", async () => {
    vi.mocked(spaceApi.get).mockRejectedValue(new Error("space unavailable"));
    const { container } = render(() => <SpaceDashboardRoute />);

    await waitFor(() => {
      expect(container.querySelector(".dashboardHero"))
        .toHaveAttribute("aria-busy", "false");
    });
    expect(container.querySelector(".dashboardSpaceName"))
      .toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("default");
    expect(screen.getByRole("link", { name: "Tools" })).toBeInTheDocument();
  });
  it("does not retain a previous Space name while the route Space is loading", async () => {
    let resolveNextSpace: (space: {
      space_uid: string;
      name: string;
      created_at: string;
    }) => void;
    vi.mocked(spaceApi.get).mockImplementation((requestedSpaceId) => {
      if (requestedSpaceId === "default") {
        return Promise.resolve({
          space_uid: "space-uid",
          name: "Example Space",
          created_at: "2026-01-01T00:00:00Z",
        });
      }
      return new Promise((resolve) => {
        resolveNextSpace = resolve;
      });
    });
    const { container } = render(() => <SpaceDashboardRoute />);

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Example Space",
      }),
    ).toBeInTheDocument();
    setActiveSpaceId("other");

    await waitFor(() => {
      expect(spaceApi.get).toHaveBeenCalledWith("other");
    });
    expect(container.querySelector(".dashboardHero"))
      .toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("heading", { name: "Example Space" }))
      .not.toBeInTheDocument();
    expect(container.textContent).not.toContain("Example Space");

    resolveNextSpace!({
      space_uid: "other-uid",
      name: "Other Space",
      created_at: "2026-01-02T00:00:00Z",
    });
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Other Space",
      }),
    ).toBeInTheDocument();
  });
  it("shows a loading state and keeps entry creation disabled until forms are ready", async () => {
    let resolveForms: (
      forms: Form[],
    ) => void;
    vi.mocked(formApi.list).mockReturnValue(
      new Promise((resolve) => {
        resolveForms = resolve;
      }),
    );
    render(() => <SpaceDashboardRoute />);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getAllByRole("status")[0]).toHaveTextContent(
      "Loading forms...",
    );
    expect(screen.getAllByRole("button", { name: /Entry/ })[0]).toBeDisabled();

    resolveForms!([{
      name: "Notes",
      version: 1,
      template: "",
      fields: {},
      allow_extra_attributes: "deny",
    }]);
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /Entry/ })[0]).toBeEnabled();
    });
    await waitFor(() => {
      expect(
        screen.queryAllByRole("status").every((status) =>
          !status.textContent?.includes("Loading forms...")
        ),
      ).toBe(true);
    });
  });
  it("keeps entry creation disabled after a form load failure and offers retry", async () => {
    let rejectForms: (reason?: unknown) => void;
    vi.mocked(formApi.list).mockReturnValue(
      new Promise((_, reject) => {
        rejectForms = reject;
      }),
    );
    render(() => <SpaceDashboardRoute />);
    rejectForms!(new Error("forms unavailable"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load Forms",
    );
    expect(screen.getAllByRole("button", { name: /Entry/ })[0]).toBeDisabled();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
  it("distinguishes an empty form list from a failed form load", async () => {
    vi.mocked(formApi.list).mockResolvedValue([]);
    render(() => <SpaceDashboardRoute />);

    expect(
      await screen.findByRole("button", { name: "Create your first form" }),
    )
      .toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Entry" })).not
      .toBeInTheDocument();
  });
  it("shows a retryable Entry load error and no fresh-Space action", async () => {
    vi.mocked(entryApi.query).mockRejectedValue(
      new Error("entry query failed"),
    );
    render(() => <SpaceDashboardRoute />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load recent Entries.",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /browser walkthrough/ })).not
      .toBeInTheDocument();
  });
  it("uses the Japanese v5 copy", async () => {
    setLocale("ja");
    vi.mocked(formApi.list).mockResolvedValue([]);
    vi.mocked(entryApi.query).mockResolvedValue({
      rows: [{
        id: "entry-ja",
        form_id: "form-ja",
        revision_id: "revision-ja",
        created_at_micros: 1,
        updated_at_micros: 2,
        preview: "会議メモ",
      }],
      has_more: false,
    });
    render(() => <SpaceDashboardRoute />);
    expect(await screen.findByRole("heading", { name: "ホーム" }))
      .toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "最近" }))
      .toBeInTheDocument();
    expect(screen.getByText("会議メモ")).toBeInTheDocument();
  });
});
