import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { createMemo, type JSX, Show } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { entryApi, formApi, preferencesApi } from "~/lib/ugoite-client";
import {
  resetWorkConnectionState,
  seedReadyWorkConnectionForTests,
} from "~/lib/work/connection-store";
import type { Form } from "~/lib/types";
import SpaceDashboardRoute from "./dashboard";

const navigate = vi.fn();
const spaceShellState = vi.hoisted(() => ({
  spaces: [] as Array<{ space_uid: string; name?: string; slug?: string }>,
}));
vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigate,
  useParams: () => ({ space_id: "default" }),
  useSearchParams: () => [{}, vi.fn()],
  A: (props: { href: string; class?: string; children: JSX.Element }) => (
    <a href={props.href} class={props.class}>{props.children}</a>
  ),
}));
vi.mock("~/components/space-shell-context", () => ({
  useSpaceShellContext: () => ({ spaces: () => spaceShellState.spaces }),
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
    preferencesApi: { getMe: vi.fn(), patchMe: vi.fn() },
  }),
);

const readyProfile = {
  id: "personal",
  provider: "openai",
  base_url: "https://api.openai.com/v1",
  model_id: "gpt-5.4-mini",
  generation: 1,
};

describe("v5 space Home", () => {
  const emptyPage = { rows: [], has_more: false };
  beforeEach(() => {
    navigate.mockReset();
    spaceShellState.spaces = [];
    setLocale("en");
    resetWorkConnectionState();
    seedReadyWorkConnectionForTests(readyProfile, "fixture-key");
    vi.mocked(preferencesApi.getMe).mockResolvedValue({
      selected_space_id: null,
      locale: null,
      work_enabled: true,
      work_profile: readyProfile,
    });
    vi.mocked(entryApi.query).mockResolvedValue(emptyPage);
    vi.mocked(formApi.list).mockResolvedValue([]);
    vi.mocked(formApi.listTypes).mockResolvedValue([]);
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
    expect(
      screen.getByRole("button", { name: "Entry" }).compareDocumentPosition(
        screen.getByRole("link", { name: "Tools" }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
  it("shows the matching human Space name and ignores a stale slug match", async () => {
    spaceShellState.spaces = [
      { space_uid: "other-space", name: "Stale Name", slug: "default" },
      {
        space_uid: "default",
        name: "  Field Work for Community Archive  ",
        slug: "cached-space-slug",
      },
    ];
    render(() => <SpaceDashboardRoute />);

    expect(
      await screen.findByRole("heading", {
        name: "Field Work for Community Archive",
        level: 2,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("default")).not.toBeInTheDocument();
    expect(screen.queryByText("cached-space-slug")).not.toBeInTheDocument();
  });
  it("uses the localized Space fallback instead of an ID, slug, or stale name", async () => {
    spaceShellState.spaces = [{
      space_uid: "different-uid",
      name: "Stale Name",
      slug: "default",
    }];
    render(() => <SpaceDashboardRoute />);

    expect(
      await screen.findByRole("heading", { name: "Space", level: 2 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("default")).not.toBeInTheDocument();
    expect(screen.queryByText("different-uid")).not.toBeInTheDocument();
  });
  it("shows the five newest query Entries and preserves duplicate Form and label identities", async () => {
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
    const recentLinks = recent.getAllByRole("link");
    expect(recentLinks).toHaveLength(5);
    expect(recent.getAllByRole("listitem")).toHaveLength(5);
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
  it("shows the connection error instead of the composer when not configured", async () => {
    resetWorkConnectionState();
    vi.mocked(preferencesApi.getMe).mockResolvedValue({
      selected_space_id: null,
      locale: null,
      work_enabled: true,
      work_profile: null,
    });
    render(() => <SpaceDashboardRoute />);
    expect(
      await screen.findByRole("alert"),
    ).toHaveTextContent("AI connection is not set up");
    expect(screen.getByRole("link", { name: "Set up connection" }))
      .toHaveAttribute("href", "/spaces/default/settings?section=work");
    expect(document.querySelector(".workComposer")).toBeNull();
  });
  it("hides the request position entirely when Work is off", async () => {
    resetWorkConnectionState();
    vi.mocked(preferencesApi.getMe).mockResolvedValue({
      selected_space_id: null,
      locale: null,
      work_enabled: false,
      work_profile: readyProfile,
    });
    render(() => <SpaceDashboardRoute />);
    expect(
      await screen.findByRole("heading", { name: "Home" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector(".workComposer")).toBeNull()
    );
    expect(screen.queryByText("AI connection is not set up"))
      .not.toBeInTheDocument();
  });
});
