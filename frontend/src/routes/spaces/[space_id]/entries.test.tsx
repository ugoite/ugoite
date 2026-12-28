import "@testing-library/jest-dom/vitest";
import { render, screen } from "@solidjs/testing-library";
import type { RouteSectionProps } from "@solidjs/router";
import { describe, expect, it, vi } from "vitest";
import SpaceEntriesRoute from "./entries";

vi.mock("@solidjs/router", () => ({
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

describe("Space Entries route layout", () => {
  it("keeps nested Entry routes mounted", () => {
    render(() =>
      SpaceEntriesRoute({
        children: <p>Nested Entry route</p>,
      } as RouteSectionProps)
    );

    expect(screen.getByText("Nested Entry route")).toBeInTheDocument();
  });
});
