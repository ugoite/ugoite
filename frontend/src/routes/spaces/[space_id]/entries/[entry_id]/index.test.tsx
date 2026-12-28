import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { formApi } from "~/lib/ugoite-client";
import SpaceEntryDetailRoute from "./index";

const navigate = vi.fn();
vi.mock("@solidjs/router", () => ({
  useNavigate: () => navigate,
  useParams: () => ({ space_id: "default", entry_id: "entry-1" }),
}));
vi.mock("~/components/SpaceShell", () => ({
  SpaceShell: (props: { children: unknown }) => <div>{props.children}</div>,
}));
vi.mock("~/components/EntryDetailPane", () => ({
  EntryDetailPane: () => <div>Entry detail</div>,
}));
vi.mock("~/lib/ugoite-client", () => ({
  formApi: { list: vi.fn(), listTypes: vi.fn() },
}));

describe("/spaces/:space_id/entries/:entry_id", () => {
  beforeEach(() => {
    setLocale("en");
    navigate.mockReset();
    vi.mocked(formApi.list).mockReset().mockResolvedValue([]);
    vi.mocked(formApi.listTypes).mockReset().mockResolvedValue([]);
  });

  it("loads its own Form metadata without a parent route context", async () => {
    render(() => <SpaceEntryDetailRoute />);

    expect(await screen.findByText("Entry detail")).toBeInTheDocument();
    expect(formApi.list).toHaveBeenCalledWith("default");
    expect(formApi.listTypes).toHaveBeenCalledWith("default");
  });

  it("surfaces form metadata failures with a retry action", async () => {
    vi.mocked(formApi.list)
      .mockRejectedValueOnce(new Error("Forbidden"))
      .mockResolvedValueOnce([]);
    render(() => <SpaceEntryDetailRoute />);

    expect(await screen.findByText("Failed to load Forms."))
      .toBeInTheDocument();
    expect(screen.queryByText("Entry detail")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.getByText("Entry detail")).toBeInTheDocument()
    );
  });
});
