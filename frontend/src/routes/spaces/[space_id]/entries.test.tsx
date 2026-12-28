import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { RouteSectionProps } from "@solidjs/router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SpaceEntriesRoute from "./entries";

const { navigateMock } = vi.hoisted(() => ({ navigateMock: vi.fn() }));

vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigateMock,
  useParams: () => ({ space_id: "demo" }),
}));

vi.mock("~/lib/space-store", () => ({
  createSpaceStore: () => ({}),
}));

vi.mock("~/lib/entry-store", () => ({
  createEntryStore: () => ({}),
}));

vi.mock("~/lib/ugoite-client", () => ({
  formApi: { list: vi.fn() },
}));

vi.mock("~/lib/recoverable-resource", () => ({
  createResource: () => {
    const resource = Object.assign(
      () => ({ forms: [], columnTypes: [] }),
      { error: undefined, loading: false },
    );
    return [resource, { refetch: vi.fn() }];
  },
}));

describe("Space Entries compatibility route", () => {
  beforeEach(() => navigateMock.mockReset());

  it("redirects the standalone Entries URL to Forms", async () => {
    render(() =>
      SpaceEntriesRoute({ children: undefined } as RouteSectionProps)
    );

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith("/spaces/demo/forms", {
        replace: true,
      });
    });
  });

  it("keeps nested Entry routes mounted", () => {
    render(() =>
      SpaceEntriesRoute({
        children: <p>Nested Entry route</p>,
      } as RouteSectionProps)
    );

    expect(screen.getByText("Nested Entry route")).toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
