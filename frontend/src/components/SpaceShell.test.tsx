import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { SpaceShell } from "./SpaceShell";

const spaceStoreState = vi.hoisted(() => ({
  initialSpaces: [] as Array<{
    space_uid: string;
    name: string;
    slug?: string;
    created_at: string;
  }>,
  loadSpaces: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("@solidjs/router", () => ({
  A: (props: Record<string, unknown>) => {
    const { children, ...rest } = props;
    return <a {...(rest as never)}>{children as never}</a>;
  },
  useNavigate: () => spaceStoreState.navigate,
  useParams: () => ({ space_id: "my-space-uid" }),
}));

vi.mock("~/lib/space-store", () => ({
  createSpaceStore: () => {
    const [spaces, setSpaces] = createSignal(spaceStoreState.initialSpaces);
    const [loading, setLoading] = createSignal(false);
    return {
      spaces,
      loading,
      loadSpaces: async () => {
        setLoading(true);
        try {
          const loaded = await spaceStoreState.loadSpaces();
          if (Array.isArray(loaded)) setSpaces(loaded);
          return "my-space-uid";
        } finally {
          setLoading(false);
        }
      },
      selectSpace: vi.fn(),
    };
  },
}));

describe("v5 SpaceShell", () => {
  beforeEach(() => {
    setLocale("en");
    spaceStoreState.initialSpaces = [
      { space_uid: "my-space-uid", name: "My Space", created_at: "" },
      { space_uid: "other-space-uid", name: "Other Space", created_at: "" },
    ];
    spaceStoreState.loadSpaces.mockResolvedValue(
      spaceStoreState.initialSpaces,
    );
    spaceStoreState.navigate.mockReset();
  });
  it("reaches the Forms workspace from desktop and mobile primary navigation", () => {
    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    expect(screen.getByText("Content")).toBeInTheDocument();
    const expected: Array<[string, string]> = [
      ["Home", "/spaces/my-space-uid/dashboard"],
      ["Assets", "/spaces/my-space-uid/assets"],
      ["Forms", "/spaces/my-space-uid/forms"],
      ["Tools", "/spaces/my-space-uid/tools"],
      ["Search", "/spaces/my-space-uid/search"],
      ["History", "/spaces/my-space-uid/history"],
      ["Settings", "/spaces/my-space-uid/settings"],
    ];
    for (const [name, href] of expected) {
      const links = screen.getAllByRole("link", { name });
      expect(links.length).toBeGreaterThanOrEqual(2);
      for (const link of links) {
        expect(link).toHaveAttribute("href", href);
      }
    }
    // Forms and Tools are primary destinations in the persistent shell.
    const bottomNav = container.querySelector(".bottomNav");
    expect(bottomNav).toBeInTheDocument();
    const primaryLabels = [...bottomNav!.querySelectorAll("a")].map((link) =>
      link.textContent
    );
    expect(primaryLabels).toEqual(
      expect.arrayContaining(["Home", "Forms", "Tools", "Search"]),
    );
    // Desktop groups Knowledge/Explore/Recovery; mobile More holds history.
    expect(screen.getByRole("group", { name: "Knowledge" }))
      .toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Explore" }))
      .toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Recovery" }))
      .toBeInTheDocument();
    expect(screen.getByText("More")).toBeInTheDocument();
  });
  it("marks the selected destination in desktop and mobile navigation", () => {
    render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="forms">
        <p>Content</p>
      </SpaceShell>
    ));
    for (const link of screen.getAllByRole("link", { name: "Forms" })) {
      expect(link).toHaveClass("active");
    }
  });
  it("encodes Space segments across desktop and mobile targets", () => {
    render(() => (
      <SpaceShell spaceId="space/with space" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    for (
      const link of screen.getAllByRole("link", { name: "Forms" })
    ) {
      expect(link).toHaveAttribute(
        "href",
        "/spaces/space%2Fwith%20space/forms",
      );
    }
    for (const link of screen.getAllByRole("link", { name: "History" })) {
      expect(link).toHaveAttribute(
        "href",
        "/spaces/space%2Fwith%20space/history",
      );
    }
  });
  it("opens account settings inside the current Space settings navigation", () => {
    render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));

    expect(screen.getByRole("menuitem", { name: "Account settings" }))
      .toHaveAttribute(
        "href",
        "/spaces/my-space-uid/settings?section=credentials",
      );
  });
  it("REQ-FE-058: keeps Space navigation usable while Spaces load without showing IDs", async () => {
    let resolveSpaces!: (
      spaces: typeof spaceStoreState.initialSpaces,
    ) => void;
    spaceStoreState.initialSpaces = [];
    spaceStoreState.loadSpaces.mockImplementation(
      () => new Promise((resolve) => resolveSpaces = resolve),
    );

    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    const mobileSelect = container.querySelector(
      ".sidebarSpaceSelect select",
    ) as HTMLSelectElement;

    expect(
      within(mobileSelect).getByRole("option", {
        name: "Loading spaces...",
      }),
    )
      .toHaveValue("my-space-uid");
    expect(within(mobileSelect).queryByRole("option", { name: "my-space-uid" }))
      .not.toBeInTheDocument();
    expect(container).not.toHaveTextContent("my-space-uid");
    resolveSpaces([
      { space_uid: "my-space-uid", name: "My Space", created_at: "" },
      { space_uid: "other-space-uid", name: "Other Space", created_at: "" },
      {
        space_uid: "unnamed-space-uid",
        name: "",
        slug: "",
        created_at: "",
      },
    ]);
    expect(
      await within(mobileSelect).findByRole("option", { name: "My Space" }),
    )
      .toHaveValue("my-space-uid");
    expect(within(mobileSelect).getByRole("option", { name: "My Space" }))
      .toHaveValue(
        "my-space-uid",
      );
    expect(within(mobileSelect).getByRole("option", { name: "Other Space" }))
      .toHaveValue(
        "other-space-uid",
      );
    expect(within(mobileSelect).getByRole("option", { name: "Untitled" }))
      .toHaveValue(
        "unnamed-space-uid",
      );
    expect(mobileSelect).toHaveValue("my-space-uid");
    expect(container).not.toHaveTextContent("my-space-uid");
  });
  it("REQ-FE-058: hides a missing Space UID after the authorized list finishes loading", async () => {
    spaceStoreState.initialSpaces = [];
    spaceStoreState.loadSpaces.mockResolvedValue([
      { space_uid: "other-space-uid", name: "Other Space", created_at: "" },
    ]);

    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    const mobileSelect = container.querySelector(
      ".sidebarSpaceSelect select",
    ) as HTMLSelectElement;

    expect(await within(mobileSelect).findByRole("option", { name: "Space" }))
      .toHaveValue("my-space-uid");
    expect(within(mobileSelect).getByRole("option", { name: "Other Space" }))
      .toHaveValue(
        "other-space-uid",
      );
    expect(container).not.toHaveTextContent("my-space-uid");
  });
  it("preserves Konase state while the utility panel is closed", () => {
    render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));

    const utility = screen.getByRole("button", { name: "Konase" });
    fireEvent.click(utility);
    const apiKey = screen.getByLabelText("Model API key");
    fireEvent.input(apiKey, { target: { value: "test-key" } });
    fireEvent.click(utility);

    expect(screen.getByLabelText("Model API key")).toHaveValue("test-key");
    expect(screen.getByLabelText("Model API key").closest(".konasePopover"))
      .toHaveAttribute("hidden");

    fireEvent.click(utility);
    expect(screen.getByLabelText("Model API key")).toHaveValue("test-key");
  });
  it("keeps one Space switcher and named utility actions in the shell", () => {
    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));

    const topbar = container.querySelector(".topbar");
    expect(topbar).toBeInTheDocument();
    const assistant = topbar!.querySelector("button.pill.iconpill");
    expect(assistant).toBeInTheDocument();
    expect(assistant).toHaveAttribute("aria-label", "Konase");
    expect(assistant!.querySelector("svg")).toBeInTheDocument();
    expect(container.querySelector(".sidebarSpaceSelect select"))
      .toHaveAttribute(
        "aria-label",
        "Space",
      );
    expect(container.querySelectorAll(".sidebarSpaceSelect")).toHaveLength(1);
    expect(
      container.querySelector(".sidebarSpaceSelect .spaceSelectChevron svg"),
    )
      .toBeInTheDocument();
    expect(topbar!.querySelector(".sidebarSpaceSelect")).toBeNull();
    const visibleKonase = [...topbar!.querySelectorAll("span")].filter(
      (el) =>
        !el.classList.contains("ui-sr-only") &&
        el.textContent?.includes("Konase"),
    );
    expect(visibleKonase).toHaveLength(0);
    // Account menu stays visible next to the icon-only assistant.
    expect(
      screen.getByRole("button", { name: "Account" }),
    ).toBeInTheDocument();
  });
  it("keeps More destinations in a bounded popover above the bottom bar", () => {
    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    const more = container.querySelector(".moreMenu") as HTMLDetailsElement;
    expect(more).toBeInTheDocument();
    fireEvent.click(within(more).getByText("More"));
    expect(more.open).toBe(true);
    expect(within(more).getByRole("link", { name: "Assets" }))
      .toHaveAttribute("href", "/spaces/my-space-uid/assets");
    const settings = within(more).getByRole("link", { name: "Settings" });
    expect(settings).toHaveAttribute("href", "/spaces/my-space-uid/settings");
    expect(container.querySelector(".moreMenuItems"))
      .toHaveClass("moreMenuItems");
    fireEvent.click(settings);
    expect(more.open).toBe(false);
  });
  it("shows More as the current destination for Assets and Settings", () => {
    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="assets">
        <p>Content</p>
      </SpaceShell>
    ));

    expect(container.querySelector(".moreMenu > summary"))
      .toHaveClass("active");
    expect(container.querySelector(".moreMenu > summary"))
      .toHaveAttribute("aria-current", "page");
  });
  it("shows More as the current destination for History", () => {
    const { container } = render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="history">
        <p>Content</p>
      </SpaceShell>
    ));

    expect(container.querySelector(".moreMenu > summary"))
      .toHaveClass("active");
  });
  it("localizes navigation", () => {
    setLocale("ja");
    render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Content</p>
      </SpaceShell>
    ));
    expect(screen.getAllByRole("link", { name: "ホーム" }).length)
      .toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: "フォーム" }).length)
      .toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: "ツール" }).length)
      .toBeGreaterThan(0);
  });
  it("keeps shell and children mounted", () => {
    render(() => (
      <SpaceShell spaceId="my-space-uid" activeNavigation="home">
        <p>Child content</p>
      </SpaceShell>
    ));
    expect(screen.getByText("Child content")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "Home" })[0])
      .toBeInTheDocument();
  });
  it("keeps the route space selected when the route changes", () => {
    const [spaceId, setSpaceId] = createSignal("my-space-uid");
    const { container } = render(() => (
      <SpaceShell spaceId={spaceId()} activeNavigation="home">
        <p>Space content</p>
      </SpaceShell>
    ));
    setSpaceId("other-space-uid");
    expect(container.querySelector(".sidebarSpaceSelect select"))
      .toHaveValue("other-space-uid");
  });
});
