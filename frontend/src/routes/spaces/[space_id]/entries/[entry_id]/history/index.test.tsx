import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { formatDateTimeLabel } from "~/lib/date-format";
import { entryApi, spaceApi } from "~/lib/ugoite-client";
import SpaceEntryHistoryRoute from "./index";
import { expectBackLinkAtHeaderStart } from "~/test/back-link-placement";

vi.mock("@solidjs/router", () => ({
  A: (props: {
    href: string;
    class?: string;
    children: unknown;
    "aria-label"?: string;
    title?: string;
  }) => (
    <a
      href={props.href}
      class={props.class}
      aria-label={props["aria-label"]}
      title={props.title}
    >
      {props.children}
    </a>
  ),
  useParams: () => ({ space_id: "default", entry_id: "entry-1" }),
}));

vi.mock("~/lib/ugoite-client", () => ({
  entryApi: { history: vi.fn() },
  spaceApi: { listMembers: vi.fn(), listAgents: vi.fn() },
}));

describe("entry history route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    vi.mocked(spaceApi.listMembers).mockResolvedValue([]);
    vi.mocked(spaceApi.listAgents).mockResolvedValue([]);
  });

  it("renders the backend revision timestamp", async () => {
    const timestamp = 1767225600;
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-1",
        timestamp,
        checksum: "checksum",
      }],
    });

    render(() => <SpaceEntryHistoryRoute />);

    expect(await screen.findByText(formatDateTimeLabel(timestamp)))
      .toBeInTheDocument();
  });

  it("REQ-UX-NAV-001: exposes exactly one back control to the entry", async () => {
    vi.mocked(entryApi.history).mockResolvedValue({ revisions: [] });

    render(() => <SpaceEntryHistoryRoute />);

    const back = await screen.findByRole("link", { name: "Back to Entry" });
    expect(back).toHaveAttribute(
      "href",
      "/spaces/default/entries/entry-1",
    );
    expect(back).toHaveAttribute("title", "Back to Entry");
    expect(screen.getAllByRole("link", { name: "Back to Entry" }))
      .toHaveLength(1);
    expectBackLinkAtHeaderStart(back);
    // The space-history shortcut is gone: the shell owns that destination.
    expect(screen.queryByRole("link", { name: "View space history" }))
      .not.toBeInTheDocument();
  });

  it("routes revisions through the single History path with no /restore links", async () => {
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-1",
        timestamp: 1767225600,
        checksum: "checksum",
      }],
    });

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    const revisionLink = await screen.findByRole("link", {
      name: /^Changed ·/,
    });
    expect(revisionLink).toHaveAttribute(
      "href",
      "/spaces/default/entries/entry-1/history/rev-1",
    );
    expect(
      container.querySelector('a[href$="/restore"]'),
    ).not.toBeInTheDocument();
  });

  it("PR4: renders history rows through RowList with full-row activation", async () => {
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-1",
        timestamp: 1767225600,
        checksum: "checksum",
        title: "Hidden title",
        form: "Hidden form",
        operation: "upsert",
        entry_version: 2,
        actor: "alice",
      }],
    });

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    const list = await screen.findByRole("list", { name: "Entry history" });
    expect(list).toHaveClass("rowList");

    // One row link (operation primary, neutral actor label, timestamp meta)
    // routes to the revision; revision id, title, and form stay out of rows.
    const rowLink = await screen.findByRole("link", {
      name: /Updated · Unknown actor ·/,
    });
    expect(rowLink).toHaveAttribute(
      "href",
      "/spaces/default/entries/entry-1/history/rev-1",
    );
    expect(rowLink).toHaveClass("rowListMain");
    expect(screen.getByText("Unknown actor")).toBeInTheDocument();
    expect(
      await screen.findByText(formatDateTimeLabel(1767225600)),
    ).toBeInTheDocument();
    expect(screen.queryByText(/rev-1/)).toBeNull();
    expect(screen.queryByText("Hidden title")).toBeNull();
    expect(screen.queryByText("Hidden form")).toBeNull();
    expect(
      container.querySelector(".rowListItem .rowListChevron"),
    ).toHaveTextContent("›");
    // Native link activation covers click and keyboard Enter.
    expect(rowLink.tagName).toBe("A");
  });

  it("REQ-UX-ENTRY-HISTORY-001: resolves actor IDs to member names without showing IDs in rows", async () => {
    const actorId = "123e4567-e89b-12d3-a456-426614174000";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([
      {
        principal: {
          principal_id: actorId,
          kind: "human",
          display_name: "Ada Example",
          state: "active",
          created_at: "2026-01-01T00:00:00Z",
        },
        role: "editor",
        actions: ["read", "create", "update"],
        is_current: false,
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-9",
        timestamp: 1767225600,
        checksum: "checksum",
        operation: "upsert",
        entry_version: 2,
        actor: actorId,
      }],
    });

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    // The UUID fixture resolves to the member display name; the raw UUID
    // appears nowhere in list rows (actor UUID=0 in normal rows).
    expect(await screen.findByText("Ada Example")).toBeInTheDocument();
    expect(container.textContent).not.toContain(actorId);
    expect(container.textContent).not.toContain("123e4567-e89b");
  });

  it("REQ-UX-ENTRY-HISTORY-001: hides member names that echo actor IDs in rows", async () => {
    const actorId = "actor-7";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([
      {
        principal: {
          principal_id: actorId,
          kind: "human",
          display_name: "Member actor-7",
          state: "active",
          created_at: "2026-01-01T00:00:00Z",
        },
        role: "editor",
        actions: ["read", "create", "update"],
        is_current: false,
        created_at: "2026-01-01T00:00:00Z",
      },
    ]);
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-9",
        timestamp: 1767225600,
        checksum: "checksum",
        operation: "upsert",
        entry_version: 2,
        actor: actorId,
      }],
    });

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    expect(
      await screen.findByRole("link", { name: /Updated · Unknown actor ·/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Member actor-7")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain(actorId);
  });

  it("REQ-UX-ENTRY-HISTORY-001: uses a neutral label when the directory cannot resolve an actor", async () => {
    const actorId = "123e4567-e89b-12d3-a456-426614174000";
    vi.mocked(spaceApi.listMembers).mockRejectedValue(new Error("denied"));
    vi.mocked(entryApi.history).mockResolvedValue({
      revisions: [{
        revision_id: "rev-9",
        timestamp: 1767225600,
        checksum: "checksum",
        operation: "upsert",
        entry_version: 2,
        actor: actorId,
      }],
    });

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    expect(await screen.findByText("Unknown actor")).toBeInTheDocument();
    expect(container.textContent).not.toContain(actorId);
    expect(container.textContent).not.toContain("123e4567");
  });

  it("PR3: pagination keeps rows with a footer spinner while loading more", async () => {
    const revisions = Array.from({ length: 51 }, (_, index) => ({
      revision_id: `rev-${index}`,
      timestamp: 1767225600 + index,
      checksum: `checksum-${index}`,
      operation: "upsert",
      entry_version: 2,
      actor: "alice",
    }));
    vi.mocked(entryApi.history).mockResolvedValueOnce({ revisions });
    let resolveMore!: (value: { revisions: typeof revisions }) => void;
    vi.mocked(entryApi.history).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMore = resolve;
        }),
    );

    const { container } = render(() => <SpaceEntryHistoryRoute />);

    await screen.findByRole("list", { name: "Entry history" });
    expect(container.querySelectorAll(".rowListItem")).toHaveLength(50);

    const loadMore = await screen.findByRole("button", {
      name: "Load more history",
    });
    fireEvent.click(loadMore);

    // Rows stay mounted; only a small footer spinner appears next to the
    // button (spinner-only status, no visible loading text).
    await waitFor(() => {
      expect(
        container.querySelector('.localpending-sm[role="status"]'),
      ).not.toBeNull();
    });
    expect(container.querySelectorAll(".rowListItem")).toHaveLength(50);
    const footerStatus = container.querySelector(
      '.localpending-sm[role="status"]',
    )!;
    expect(footerStatus.querySelector(".localspinner")).not.toBeNull();
    expect(footerStatus.querySelector(".ui-sr-only")).not.toBeNull();

    resolveMore({ revisions: [] });
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Load more history" }),
      ).not.toBeInTheDocument();
    });
    expect(container.querySelectorAll(".rowListItem")).toHaveLength(50);
  });
});
