import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AuthGate } from "./AuthGate";
import { authApi } from "~/lib/auth-api";

const navigateMock = vi.fn();
const [pathname, setPathname] = createSignal("/spaces/demo/dashboard");
const [search, setSearch] = createSignal("?tab=recent");
const locationMock = {
  get pathname() {
    return pathname();
  },
  get search() {
    return search();
  },
};

vi.mock("@solidjs/router", () => ({
  useLocation: () => locationMock,
  useNavigate: () => navigateMock,
}));

vi.mock("~/lib/auth-api", () => ({
  authApi: {
    getSession: vi.fn(),
  },
}));

describe("AuthGate", () => {
  beforeEach(() => {
    setPathname("/spaces/demo/dashboard");
    setSearch("?tab=recent");
    sessionStorage.clear();
    navigateMock.mockReset();
    vi.mocked(authApi.getSession).mockReset();
  });

  it("does not render protected content while the session is pending", async () => {
    let resolveSession: (value: { authenticated: boolean }) => void = () => {};
    vi.mocked(authApi.getSession).mockReturnValue(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    render(() => (
      <AuthGate>
        <p>Protected dashboard</p>
      </AuthGate>
    ));

    expect(screen.queryByText("Protected dashboard")).not.toBeInTheDocument();
    // Spinner-only pending UI: the label is screen-reader-only.
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Checking session…");
    expect(status.querySelector(".localspinner")).toBeInTheDocument();
    expect(status.querySelector(".ui-sr-only")).toHaveTextContent(
      "Checking session…",
    );

    resolveSession({ authenticated: false });
    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        "/login?next=%2Fspaces%2Fdemo%2Fdashboard%3Ftab%3Drecent",
        { replace: true },
      );
    });
    expect(screen.queryByText("Protected dashboard")).not.toBeInTheDocument();
  });

  it("renders protected content only after an authenticated session", async () => {
    vi.mocked(authApi.getSession).mockResolvedValue({ authenticated: true });

    render(() => (
      <AuthGate>
        <p>Protected dashboard</p>
      </AuthGate>
    ));

    expect(screen.queryByText("Protected dashboard")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText("Protected dashboard")).toBeInTheDocument()
    );
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("keeps the protected page gated and offers retry when the session check fails", async () => {
    vi.mocked(authApi.getSession)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ authenticated: true });

    render(() => (
      <AuthGate>
        <p>Protected dashboard</p>
      </AuthGate>
    ));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not check session.",
    );
    expect(screen.queryByText("Protected dashboard")).not.toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByText("Protected dashboard")).toBeInTheDocument()
    );
    expect(authApi.getSession).toHaveBeenCalledTimes(2);
  });

  it("does not let a stale protected check redirect after a public navigation", async () => {
    let resolveSession: (value: { authenticated: boolean }) => void = () => {};
    vi.mocked(authApi.getSession).mockReturnValue(
      new Promise((resolve) => {
        resolveSession = resolve;
      }),
    );

    render(() => (
      <AuthGate>
        <p>Invitation join</p>
      </AuthGate>
    ));

    setPathname("/about");
    setSearch("");
    expect(screen.getByText("Invitation join")).toBeInTheDocument();

    resolveSession({ authenticated: false });
    await Promise.resolve();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("keeps the admitted tree mounted while a later navigation rechecks", async () => {
    let resolveRecheck: (value: { authenticated: boolean }) => void = () => {};
    let calls = 0;
    vi.mocked(authApi.getSession).mockImplementation(() => {
      calls += 1;
      return calls === 1
        ? Promise.resolve({ authenticated: true })
        : new Promise((resolve) => {
          resolveRecheck = resolve;
        });
    });
    const [marker, setMarker] = createSignal("before-navigation");

    render(() => (
      <AuthGate>
        <p data-marker={marker()}>{marker()}</p>
      </AuthGate>
    ));
    const admitted = await screen.findByText("before-navigation");

    setMarker("after-navigation");
    setPathname("/spaces/demo/settings");
    setSearch("?section=general");
    await Promise.resolve();

    // The pending recheck must not unmount the admitted tree.
    expect(screen.getByText("after-navigation")).toBe(admitted);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    resolveRecheck({ authenticated: true });
    await Promise.resolve();
    expect(screen.getByText("after-navigation")).toBe(admitted);
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("leaves public routes available without a session request", () => {
    setPathname("/spaces/join");
    setSearch("");

    render(() => (
      <AuthGate>
        <p>Invitation join</p>
      </AuthGate>
    ));

    expect(screen.getByText("Invitation join")).toBeInTheDocument();
    expect(authApi.getSession).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
