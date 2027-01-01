import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GlobalShell } from "./GlobalShell";
import { authApi } from "~/lib/ugoite-client";
import { setLocale } from "~/lib/i18n";

const docsHref = "https://ugoite.github.io/ugoite/docs/get-started";
const navigate = vi.hoisted(() => vi.fn());

vi.mock("~/lib/ugoite-client", () => ({
  authApi: {
    clearSession: vi.fn(),
  },
}));

vi.mock("@solidjs/router", () => ({
  A: (props: Record<string, unknown>) => {
    const { children, ...rest } = props;
    return <a {...(rest as never)}>{children as never}</a>;
  },
  useNavigate: () => navigate,
  useParams: () => ({}),
}));

describe("GlobalShell account menu", () => {
  beforeEach(() => {
    setLocale("en");
    vi.mocked(authApi.clearSession).mockReset();
    navigate.mockReset();
  });

  it("does not sign out when the account menu is opened", () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(
      screen.getByRole("button", { name: "Account" }).querySelector("svg"),
    ).toBeInTheDocument();

    const menu = screen.getByRole("menu");
    expect(menu).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Account settings" }))
      .toHaveAttribute("href", "/settings/security");
    expect(authApi.clearSession).not.toHaveBeenCalled();
  });

  it("offers Settings, Docs, and Logout without a menu heading", () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));

    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Account settings",
      "Docs",
      "Sign out",
    ]);
    expect(
      within(menu).getByRole("menuitem", { name: "Docs" }),
    ).toHaveAttribute("href", docsHref);
    expect(
      within(menu).getByRole("menuitem", { name: "Docs" }),
    ).toHaveAttribute("target", "_blank");
    expect(within(menu).queryByText("Account")).not.toBeInTheDocument();
  });

  it("keeps Spaces in the mobile navigation", () => {
    const { container } = render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));
    expect(container.querySelectorAll(".globalBottomNav a")).toHaveLength(1);
  });

  it("supports menu keys and returns focus to the account trigger on Escape", async () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    const trigger = screen.getByRole("button", { name: "Account" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const items = screen.getAllByRole("menuitem");
    await waitFor(() => expect(items[0]).toHaveFocus());

    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: "End" });
    expect(items[2]).toHaveFocus();
    fireEvent.keyDown(items[2], { key: "Escape" });

    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it("wraps ArrowUp from the first item and Home returns from the last", async () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.keyDown(screen.getByRole("button", { name: "Account" }), {
      key: "ArrowDown",
    });
    const items = screen.getAllByRole("menuitem");
    await waitFor(() => expect(items[0]).toHaveFocus());

    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(items[2]).toHaveFocus();
    fireEvent.keyDown(items[2], { key: "Home" });
    expect(items[0]).toHaveFocus();
  });

  it("closes the menu when pointer focus moves outside the account control", async () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByText("Content"));
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("signs out only from the explicit menu action", async () => {
    let resolveClearSession!: () => void;
    vi.mocked(authApi.clearSession).mockReturnValue(
      new Promise<void>((resolve) => {
        resolveClearSession = resolve;
      }),
    );
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));

    expect(authApi.clearSession).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    resolveClearSession();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith("/login", { replace: true })
    );
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("still leaves for login when clearing the session fails", async () => {
    vi.mocked(authApi.clearSession).mockRejectedValue(new Error("offline"));
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const signOut = screen.getByRole("menuitem", { name: "Sign out" });
    // A pointer press inside the menu must not cancel item activation.
    fireEvent.pointerDown(signOut);
    fireEvent.click(signOut);

    expect(authApi.clearSession).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith("/login", { replace: true })
    );
  });

  it("shows a sign-in link when used for a public route", () => {
    render(() => (
      <GlobalShell authenticated={false}>
        <p>Content</p>
      </GlobalShell>
    ));

    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/login",
    );
    expect(screen.queryByRole("button", { name: "Account" })).toBeNull();
  });

  it("REQ-UX-NAV-001: keeps global navigation limited to Spaces without an About entry", () => {
    render(() => (
      <GlobalShell>
        <p>Content</p>
      </GlobalShell>
    ));

    expect(screen.getAllByRole("link", { name: "Spaces" })).toHaveLength(2);
    expect(screen.queryByRole("link", { name: "About" })).not
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Home" })).not
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Forms" })).not
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Search" })).not
      .toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings" })).not
      .toBeInTheDocument();
  });
});
