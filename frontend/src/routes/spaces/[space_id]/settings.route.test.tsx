import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SpaceSettingsRoute from "./settings";
import { UgoiteApiError } from "~/lib/ugoite-client/protocol";
import { setLocale } from "~/lib/i18n";
import { spaceApi } from "~/lib/ugoite-client";
import { authApi } from "~/lib/auth-api";

const searchParams: Record<string, string> = {};
const setSearchParams = vi.fn();
const routeState = vi.hoisted(() => ({
  setSpaceId: undefined as ((spaceId: string) => void) | undefined,
}));

vi.mock("@solidjs/router", async () => {
  const { createSignal } = await import("solid-js");
  const [spaceId, setSpaceId] = createSignal("space-1");
  routeState.setSpaceId = setSpaceId;
  return {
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
    useParams: () => ({
      get space_id() {
        return spaceId();
      },
    }),
    useNavigate: () => () => {},
    useSearchParams: () => [searchParams, setSearchParams],
  };
});

vi.mock("~/components/SpaceShell", () => ({
  SpaceShell: (props: { children: unknown }) => <div>{props.children}</div>,
}));

vi.mock("~/components/AuditLogViewer", () => ({
  SpaceAuditLogViewer: () => <div>Audit viewer</div>,
}));

vi.mock("~/lib/auth-api", () => ({
  authApi: {
    listAudit: vi.fn(),
    listPasskeys: vi.fn(),
    listSessions: vi.fn(),
    listDevices: vi.fn(),
    listOidcProviders: vi.fn(),
    listOidcLinks: vi.fn(),
    addPasskey: vi.fn(),
    revokePasskey: vi.fn(),
    revokeSession: vi.fn(),
    revokeDevice: vi.fn(),
    linkOidc: vi.fn(),
    unlinkOidc: vi.fn(),
    addBootstrapPasskey: vi.fn(),
    startTotpEnrollment: vi.fn(),
    finishTotpEnrollment: vi.fn(),
  },
  oidcIssuerLabel: (issuer: string) => issuer.replace(/^https?:\/\//, ""),
}));

vi.mock("~/lib/ugoite-client", () => ({
  spaceApi: {
    get: vi.fn(),
    patch: vi.fn(),
    testConnection: vi.fn(),
    listMembers: vi.fn(),
    listAgents: vi.fn(),
    listAudit: vi.fn(),
    inviteMember: vi.fn(),
    updateMemberRole: vi.fn(),
    revokeMember: vi.fn(),
    createAgent: vi.fn(),
    revokeAgent: vi.fn(),
  },
}));

describe("SpaceSettingsRoute", () => {
  beforeEach(() => {
    setLocale("en");
    routeState.setSpaceId?.("space-1");
    for (const key of Object.keys(searchParams)) delete searchParams[key];
    setSearchParams.mockReset();
    setSearchParams.mockImplementation((params) =>
      Object.assign(searchParams, params)
    );
    vi.mocked(spaceApi.get).mockResolvedValue({
      space_uid: "space-1",
      name: "Operations",
      created_at: "2026-01-01T00:00:00Z",
      storage_config: { uri: "file:///tmp/operations" },
    });
    vi.mocked(spaceApi.patch).mockResolvedValue({
      space_uid: "space-1",
      name: "Operations",
      created_at: "2026-01-01T00:00:00Z",
    });
    vi.mocked(spaceApi.testConnection).mockResolvedValue({ status: "ok" });
    vi.mocked(spaceApi.listMembers).mockResolvedValue([]);
    vi.mocked(spaceApi.listAgents).mockResolvedValue([]);
    vi.mocked(spaceApi.listAudit).mockResolvedValue({
      items: [],
      total: 0,
      offset: 0,
      limit: 25,
    });
    vi.mocked(authApi.listPasskeys).mockResolvedValue([]);
    vi.mocked(authApi.listSessions).mockResolvedValue([]);
    vi.mocked(authApi.listOidcLinks).mockResolvedValue([]);
    vi.mocked(authApi.listOidcProviders).mockResolvedValue([]);
    vi.mocked(spaceApi.createAgent).mockReset();
  });

  it("remounts Space settings for the newly selected route Space", async () => {
    let finishSpaceLoad: (value: {
      space_uid: string;
      name: string;
      created_at: string;
      storage_config: { uri: string };
    }) => void;
    let deferSpaceTwoLoad = true;
    vi.mocked(spaceApi.get).mockImplementation((requestedSpaceId) => {
      if (requestedSpaceId === "space-1") {
        return Promise.resolve({
          space_uid: "space-1",
          name: "Alpha",
          created_at: "2026-01-01T00:00:00Z",
          storage_config: { uri: "file:///tmp/alpha" },
        });
      }
      const space = {
        space_uid: "space-2",
        name: "Beta",
        created_at: "2026-01-02T00:00:00Z",
        storage_config: { uri: "file:///tmp/beta" },
      };
      if (deferSpaceTwoLoad) {
        deferSpaceTwoLoad = false;
        return new Promise((resolve) => {
          finishSpaceLoad = resolve;
        });
      }
      return Promise.resolve(space);
    });
    render(() => <SpaceSettingsRoute />);
    const initialName = await screen.findByDisplayValue("Alpha");
    fireEvent.input(initialName, { target: { value: "Unsaved Alpha" } });

    routeState.setSpaceId!("space-2");
    await waitFor(() =>
      expect(screen.queryByDisplayValue("Unsaved Alpha"))
        .not.toBeInTheDocument()
    );
    finishSpaceLoad!({
      space_uid: "space-2",
      name: "Beta",
      created_at: "2026-01-02T00:00:00Z",
      storage_config: { uri: "file:///tmp/beta" },
    });

    const currentName = await screen.findByDisplayValue("Beta");
    fireEvent.input(currentName, { target: { value: "Updated Beta" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(spaceApi.patch).toHaveBeenCalledWith("space-2", {
        name: "Updated Beta",
      })
    );
  });

  it("shows members only from the selected route Space", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockImplementation((requestedSpaceId) =>
      Promise.resolve([{
        principal: {
          principal_id: `principal-${requestedSpaceId}`,
          display_name: `Member ${requestedSpaceId}`,
          kind: "human",
          state: "active",
        },
        role: "viewer",
        actions: ["read"],
        is_current: false,
      }])
    );
    render(() => <SpaceSettingsRoute />);
    expect(
      await screen.findByRole("row", { name: /Member space-1/ }),
    ).toBeInTheDocument();

    routeState.setSpaceId!("space-2");
    expect(
      await screen.findByRole("row", { name: /Member space-2/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("row", { name: /Member space-1/ }),
    ).not.toBeInTheDocument();
  });

  it("binds a storage probe to the Space that rendered the storage form", async () => {
    searchParams.section = "storage";
    vi.mocked(spaceApi.get).mockImplementation((requestedSpaceId) =>
      Promise.resolve({
        space_uid: requestedSpaceId,
        name: requestedSpaceId,
        created_at: "2026-01-01T00:00:00Z",
        storage_config: { uri: `s3://${requestedSpaceId}/bucket` },
      })
    );
    render(() => <SpaceSettingsRoute />);
    await screen.findByDisplayValue("s3://space-1/bucket");

    routeState.setSpaceId!("space-2");
    const currentUri = await screen.findByDisplayValue("s3://space-2/bucket");
    expect(currentUri).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));

    await waitFor(() =>
      expect(spaceApi.testConnection).toHaveBeenCalledWith("space-2", {
        storage_config: { uri: "s3://space-2/bucket" },
      })
    );
  });

  it("renders the shared credential settings and preserves Space context when switching tabs", async () => {
    searchParams.section = "credentials";
    searchParams.tab = "sessions";
    render(() => <SpaceSettingsRoute />);

    expect(await screen.findByRole("heading", { name: "Credentials" }))
      .toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Sessions" }))
      .toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("tabpanel", { name: "Sessions" }))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Passkeys" }));
    expect(searchParams.section).toBe("credentials");
    expect(searchParams.tab).toBe("passkeys");
    expect(screen.getByRole("tabpanel", { name: "Passkeys" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Storage" }))
      .toBeInTheDocument();
  });

  it("renders the credential settings in Japanese", async () => {
    setLocale("ja");
    searchParams.section = "credentials";
    render(() => <SpaceSettingsRoute />);

    expect(await screen.findByRole("heading", { name: "認証情報" }))
      .toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "パスキー" }))
      .toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "セッション" }))
      .toBeInTheDocument();
  });

  it.each([401, 403, 500])(
    "keeps credential API read failure %i local to the credential section",
    async (status) => {
      searchParams.section = "credentials";
      vi.mocked(authApi.listPasskeys).mockRejectedValue(
        new UgoiteApiError({
          kind: status === 500 ? "internal" : "forbidden",
          code: status === 500 ? "INTERNAL_ERROR" : "FORBIDDEN",
          status,
          message: status === 500 ? "internal" : "forbidden",
        }),
      );
      render(() => <SpaceSettingsRoute />);

      await waitFor(() =>
        expect(document.querySelector(".ui-alert-error")?.textContent)
          .toBeTruthy()
      );
      expect(screen.getByRole("button", { name: "Members" }))
        .toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Credentials" }))
        .toBeInTheDocument();
      expect(screen.queryByText(/unexpected error occurred/i)).toBeNull();
    },
  );

  it("renders the general, language, and storage route surfaces", async () => {
    render(() => <SpaceSettingsRoute />);

    expect(screen.getByRole("heading", { name: "Settings" }))
      .toHaveClass("ui-sr-only");
    expect(await screen.findByRole("heading", { name: "General" }))
      .toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Language" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Members" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Agents" })).toBeNull();
    expect(screen.getByRole("button", { name: "Credentials" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Storage" })).toBeInTheDocument();

    cleanup();
    searchParams.section = "storage";
    render(() => <SpaceSettingsRoute />);
    expect(await screen.findByRole("heading", { name: "Storage" }))
      .toBeInTheDocument();

    cleanup();
    searchParams.section = "audit";
    render(() => <SpaceSettingsRoute />);
    expect(await screen.findByRole("heading", { name: "Audit Log" }))
      .toBeInTheDocument();
    expect(screen.getByText("Audit viewer")).toBeInTheDocument();
  });

  it("PR6: navigates settings as flat rows with History reaching space history", async () => {
    const { container } = render(() => <SpaceSettingsRoute />);
    await screen.findByRole("heading", { name: "General" });

    const nav = container.querySelector(
      'nav[aria-labelledby="settings-page-title"]',
    );
    expect(nav).not.toBeNull();
    expect(nav!.querySelector(".rowList")).not.toBeNull();
    expect(container.querySelector(".settingsNav")).toBeNull();
    expect(screen.getByRole("button", { name: "Members" })).toBeInTheDocument();
    const historyLink = screen.getByRole("link", { name: /History/ });
    expect(historyLink).toHaveAttribute("href", "/spaces/space-1/history");

    cleanup();
    searchParams.section = "history";
    render(() => <SpaceSettingsRoute />);
    expect(await screen.findByRole("heading", { name: "History" }))
      .toBeInTheDocument();
  });

  it("opens the settings navigation as a drawer and closes it on selection", async () => {
    const { container } = render(() => <SpaceSettingsRoute />);
    await screen.findByRole("heading", { name: "General" });

    // One category list only: desktop sidebar and mobile drawer share it.
    expect(
      container.querySelectorAll(
        'nav[aria-labelledby="settings-page-title"]',
      ),
    ).toHaveLength(1);
    const menuButton = screen.getByRole("button", {
      name: "Settings menu: General",
    });
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(menuButton).toHaveAttribute("aria-controls", "settings-nav");
    expect(container.querySelector(".drawerBackdrop")).toBeNull();

    fireEvent.click(menuButton);
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(container.querySelector(".drawerBackdrop")).not.toBeNull();
    // Focus moves into the drawer close control for keyboard users.
    const closeButton = container.querySelector(
      "#settings-nav button",
    ) as HTMLButtonElement;
    await waitFor(() => expect(document.activeElement).toBe(closeButton));

    fireEvent.click(screen.getByRole("button", { name: "Members" }));
    expect(setSearchParams).toHaveBeenCalledWith({ section: "members" });
    // Selecting a category closes the drawer and returns focus.
    expect(container.querySelector(".drawerBackdrop")).toBeNull();
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(menuButton);
  });

  it("closes the settings drawer on Escape", async () => {
    const { container } = render(() => <SpaceSettingsRoute />);
    await screen.findByRole("heading", { name: "General" });

    const menuButton = screen.getByRole("button", {
      name: "Settings menu: General",
    });
    fireEvent.click(menuButton);
    expect(container.querySelector(".drawerBackdrop")).not.toBeNull();

    const nav = container.querySelector("#settings-nav")!;
    fireEvent.keyDown(nav, { key: "Escape" });
    expect(container.querySelector(".drawerBackdrop")).toBeNull();
    expect(document.activeElement).toBe(menuButton);
  });

  it("keeps protocol role tokens visible on the route", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-1",
        display_name: "Alice",
        kind: "user",
        state: "active",
      },
      role: "owner",
      actions: ["read", "create", "update", "delete", "share"],
      is_current: false,
    }]);
    render(() => <SpaceSettingsRoute />);
    expect(await screen.findByRole("option", { name: /owner.*Owner/ }))
      .toBeInTheDocument();

    expect(screen.queryByText("No agents found.")).toBeNull();
  });

  it("renders members with display names while exact IDs stay advanced-only", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([
      {
        principal: {
          principal_id: "principal-1",
          display_name: "Alice Example",
          kind: "human",
          state: "active",
          created_at: "2026-01-01T00:00:00Z",
        },
        role: "owner",
        actions: ["read", "create", "update", "delete", "share"],
        is_current: false,
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        principal: {
          principal_id: "principal-2",
          display_name: "Bob",
          kind: "human",
          state: "invited",
          created_at: "2026-01-02T00:00:00Z",
        },
        role: "editor",
        actions: ["read", "create", "update"],
        is_current: false,
        created_at: "2026-01-02T00:00:00Z",
      },
    ]);
    const { container } = render(() => <SpaceSettingsRoute />);

    for (const name of ["Member", "Role", "State", "Actions"]) {
      expect(await screen.findByRole("columnheader", { name }))
        .toBeInTheDocument();
    }
    expect(container.querySelector(".ui-table-wrapper .ui-table.membersTable"))
      .toBeInTheDocument();
    expect(container.querySelector(".rowStack")).toBeNull();

    const nameCells = await screen.findAllByText("Alice Example");
    // Row + advanced disclosure.
    expect(nameCells).toHaveLength(2);
    const nameCell = nameCells[0];
    expect(nameCell).toHaveClass("membersPrimary");
    // No UUID list: rows never show raw principal IDs; exact IDs live in
    // the advanced disclosure only.
    for (const id of ["principal-1", "principal-2"]) {
      const node = screen.getByText(id);
      const details = node.closest<HTMLDetailsElement>("details");
      expect(details).not.toBeNull();
      expect(details?.open).toBe(false);
      expect(details?.querySelector("summary")).toHaveTextContent(
        "Advanced details",
      );
      expect(node.closest("tr")).toBeNull();
    }
    expect(screen.getByText("invited")).toBeInTheDocument();
    // Exact IDs live in the advanced disclosure only.
    expect(screen.getByText("principal-2").closest("details")).not.toBeNull();

    const ownerRow = screen.getAllByText("Alice Example")[0].closest("tr")!;
    const ownerRole = ownerRow.querySelector("select")!;
    expect(ownerRole).toBeDisabled();
    expect(ownerRow.querySelector("button")).toBeDisabled();

    const editorRow = screen.getAllByText("Bob")[0].closest("tr")!;
    expect(editorRow.querySelector("select")).not.toBeDisabled();
    expect(editorRow.querySelector("button")).not.toBeDisabled();
  });

  it("keeps role updates and revokes working from the members table", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-2",
        display_name: "Bob",
        kind: "human",
        state: "active",
        created_at: "2026-01-02T00:00:00Z",
      },
      role: "editor",
      actions: ["read", "create", "update"],
      is_current: false,
      created_at: "2026-01-02T00:00:00Z",
    }]);
    vi.mocked(spaceApi.updateMemberRole).mockResolvedValue({
      principal_id: "principal-2",
      role: "viewer",
    });
    vi.mocked(spaceApi.revokeMember).mockResolvedValue({
      principal_id: "principal-2",
      state: "revoked",
    });
    render(() => <SpaceSettingsRoute />);
    const row = await screen.findByRole("row", { name: /Bob/ });

    fireEvent.change(row.querySelector("select")!, {
      target: { value: "viewer" },
    });
    await waitFor(() => {
      expect(spaceApi.updateMemberRole).toHaveBeenCalledWith(
        "space-1",
        "principal-2",
        { role: "viewer" },
      );
    });

    await waitFor(() =>
      expect(
        screen.getByRole("row", { name: /Bob/ }).querySelector("button"),
      ).toBeEnabled()
    );
    fireEvent.click(
      screen.getByRole("row", { name: /Bob/ }).querySelector("button")!,
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Revoke access for Bob?",
    });
    expect(spaceApi.revokeMember).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => {
      expect(spaceApi.revokeMember).toHaveBeenCalledWith(
        "space-1",
        "principal-2",
      );
    });
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Members" })).toHaveFocus()
    );
  });

  it("confirms a role increase with the target and before/after roles", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-2",
        display_name: "Bob",
        kind: "human",
        state: "active",
      },
      role: "viewer",
      actions: ["read"],
      is_current: false,
    }]);
    vi.mocked(spaceApi.updateMemberRole).mockResolvedValue({
      principal_id: "principal-2",
      role: "editor",
    });
    render(() => <SpaceSettingsRoute />);
    const row = await screen.findByRole("row", { name: /Bob/ });

    const select = row.querySelector("select")!;
    fireEvent.change(select, { target: { value: "editor" } });

    const dialog = await screen.findByRole("dialog", {
      name: "Change Bob's role?",
    });
    expect(within(dialog).getByText("Viewer → Editor")).toBeInTheDocument();
    expect(select).toHaveValue("viewer");
    expect(spaceApi.updateMemberRole).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(select).toHaveFocus());

    fireEvent.change(select, { target: { value: "owner" } });
    const ownerDialog = await screen.findByRole("dialog", {
      name: "Change Bob's role?",
    });
    expect(within(ownerDialog).getByText("Viewer → Owner")).toBeInTheDocument();
    fireEvent.click(
      within(ownerDialog).getByRole("button", { name: "Change role" }),
    );
    await waitFor(() =>
      expect(spaceApi.updateMemberRole).toHaveBeenCalledWith(
        "space-1",
        "principal-2",
        { role: "owner" },
      )
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Members" })).toHaveFocus()
    );
  });

  it("clears an invitation URL before a later invitation can fail", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.inviteMember)
      .mockResolvedValueOnce({
        invitation_id: "invite-a",
        expires_at: "2027-01-01T00:00:00Z",
        invitation_url: "https://ugoite.test/invite-a",
      })
      .mockRejectedValueOnce(new Error("offline"));
    render(() => <SpaceSettingsRoute />);

    const label = screen.getByLabelText("Invitation label");
    fireEvent.input(label, { target: { value: "Alice" } });
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByText("https://ugoite.test/invite-a"))
      .toBeInTheDocument();
    expect(screen.getByText("Alice · Viewer")).toBeInTheDocument();

    fireEvent.input(label, { target: { value: "Bob" } });
    expect(screen.queryByText("https://ugoite.test/invite-a"))
      .not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
    expect(await screen.findByText(/Failed to invite member/))
      .toBeInTheDocument();
    expect(screen.queryByText("https://ugoite.test/invite-a"))
      .not.toBeInTheDocument();
  });

  it("confirms an Owner invitation using the submitted label and role", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.inviteMember).mockResolvedValue({
      invitation_id: "invite-owner",
      expires_at: "2027-01-01T00:00:00Z",
      invitation_url: "https://ugoite.test/invite-owner",
    });
    render(() => <SpaceSettingsRoute />);

    fireEvent.input(screen.getByLabelText("Invitation label"), {
      target: { value: "Primary owner" },
    });
    fireEvent.change(screen.getByLabelText("Role"), {
      target: { value: "owner" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Invite Primary owner as Owner?",
    });
    expect(within(dialog).getByText(/owner access to this Space/i))
      .toBeInTheDocument();
    expect(spaceApi.inviteMember).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Invite" }));
    await waitFor(() =>
      expect(spaceApi.inviteMember).toHaveBeenCalledWith("space-1", {
        label: "Primary owner",
        role: "owner",
      })
    );
    expect(await screen.findByText("Primary owner · Owner"))
      .toBeInTheDocument();
    expect(screen.getByLabelText("Role")).toHaveValue("viewer");
  });

  it("restores the committed role after a failed immediate downgrade", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-2",
        display_name: "Bob",
        kind: "human",
        state: "active",
      },
      role: "editor",
      actions: ["read", "create", "update"],
      is_current: false,
    }]);
    vi.mocked(spaceApi.updateMemberRole).mockRejectedValue(
      new Error("offline"),
    );
    render(() => <SpaceSettingsRoute />);
    await screen.findByRole("row", { name: /Bob/ });

    const row = screen.getByRole("row", { name: /Bob/ });
    const select = row.querySelector("select")!;
    fireEvent.change(select, { target: { value: "viewer" } });

    expect(await screen.findByText(/Failed to update role/))
      .toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("row", { name: /Bob/ }).querySelector("select"))
        .toHaveValue("editor")
    );
  });

  it("shows a fallback name when the display name is missing with the ID advanced-only", async () => {
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-9",
        display_name: "",
        kind: "human",
        state: "active",
        created_at: "2026-01-03T00:00:00Z",
      },
      role: "viewer",
      actions: ["read"],
      is_current: false,
      created_at: "2026-01-03T00:00:00Z",
    }]);
    const { container } = render(() => <SpaceSettingsRoute />);
    const untitled = await screen.findAllByText("Untitled");
    // Row + advanced disclosure.
    expect(untitled).toHaveLength(2);

    // The exact ID stays available in the advanced disclosure.
    const idNode = screen.getByText("principal-9");
    expect(idNode.closest("details")).not.toBeNull();
    expect(idNode.closest("tr")).toBeNull();
  });

  it("localizes the Member heading in Japanese", async () => {
    setLocale("ja");
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockResolvedValue([{
      principal: {
        principal_id: "principal-1",
        display_name: "Alice",
        kind: "human",
        state: "active",
        created_at: "2026-01-01T00:00:00Z",
      },
      role: "owner",
      actions: ["read", "create", "update", "delete", "share"],
      is_current: false,
      created_at: "2026-01-01T00:00:00Z",
    }]);
    render(() => <SpaceSettingsRoute />);
    expect(await screen.findByRole("columnheader", { name: "メンバー" }))
      .toBeInTheDocument();
  });

  it("renders localized known errors with unknown details for a section route", async () => {
    setLocale("ja");
    searchParams.section = "members";
    vi.mocked(spaceApi.listMembers).mockRejectedValue(
      new UgoiteApiError({
        kind: "forbidden",
        code: "FORBIDDEN",
        status: 403,
        message: "forbidden",
        detail: { request_id: "members-1" },
      }),
    );
    render(() => <SpaceSettingsRoute />);
    await waitFor(() => {
      expect(screen.getByText(/権限がありません/)).toBeInTheDocument();
    });
    expect(screen.getByText(/members-1/)).toBeInTheDocument();
  });

  it("falls back from the future agents section to general settings", async () => {
    searchParams.section = "agents";
    render(() => <SpaceSettingsRoute />);

    expect(await screen.findByRole("heading", { name: "General" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Agents" })).toBeNull();
  });
});
