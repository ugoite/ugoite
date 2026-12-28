import "@testing-library/jest-dom/vitest";
import { render, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SpaceEntriesIndexRoute from "./index";

const { navigateMock } = vi.hoisted(() => ({ navigateMock: vi.fn() }));

vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigateMock,
  useParams: () => ({ space_id: "demo" }),
}));

describe("Space Entries index compatibility route", () => {
  beforeEach(() => navigateMock.mockReset());

  it("replaces the standalone Entries URL with Forms", async () => {
    render(() => SpaceEntriesIndexRoute());

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith("/spaces/demo/forms", {
        replace: true,
      });
    });
  });
});
