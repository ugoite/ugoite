import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { assetApi } from "~/lib/ugoite-client";
import type { AssetListItem } from "~/lib/asset-api";
import SpaceAssetDetailRoute from "./[asset_id]";

const navigateMock = vi.fn();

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
  useNavigate: () => navigateMock,
  useParams: () => ({
    space_id: "default",
    asset_id: "01900000-0000-7000-8000-000000000001",
  }),
}));

vi.mock("~/lib/ugoite-client", () => ({
  assetApi: { list: vi.fn(), read: vi.fn(), delete: vi.fn() },
}));

const item = (
  overrides: Partial<AssetListItem> = {},
): AssetListItem => ({
  asset_id: "01900000-0000-7000-8000-000000000001",
  name: "report.pdf",
  media_type: "application/pdf",
  size_bytes: 2048,
  sha256: "a".repeat(64),
  form: "Reports",
  entry_id: "entry-1",
  field: "Attachments",
  ...overrides,
});

describe("/spaces/:space_id/assets/:asset_id", () => {
  beforeEach(() => {
    setLocale("en");
    navigateMock.mockReset();
    vi.mocked(assetApi.list).mockReset();
    vi.mocked(assetApi.read).mockReset();
    vi.mocked(assetApi.delete).mockReset();
  });

  it("REQ-UX-ACTION-001: collapses only Download in the asset detail toolbar", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([item()]);

    const { container } = render(() => <SpaceAssetDetailRoute />);

    expect(await screen.findByRole("heading", { name: "report.pdf" }))
      .toBeInTheDocument();
    const download = screen.getByRole("button", { name: "Download" });
    expect(download).toHaveAttribute("title", "Download");
    expect(download).toHaveClass("tool--icon-only");
    expect(download.querySelector(".toolLabel")).toHaveTextContent("Download");
    expect(download.querySelector(".toolLabel")).toHaveClass("ui-sr-only");

    const blockedDelete = screen.getByRole("button", {
      name:
        "Delete is blocked: this asset is still referenced by Reports · Attachments.",
    });
    expect(blockedDelete).toBeDisabled();
    expect(blockedDelete).toHaveClass("tool-danger");
    expect(blockedDelete.querySelector(".toolLabel")).toHaveTextContent(
      "Delete Asset",
    );
    expect(blockedDelete.querySelector(".toolLabel")).not.toHaveClass(
      "ui-sr-only",
    );
    expect(container.querySelectorAll(".actionbar")).toHaveLength(1);
  });

  it("REQ-UX-LIST-001: keeps Entry IDs out of asset references and reveals Asset ID only on demand", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([
      item(),
      item({ entry_id: "entry-2", field: "Cover" }),
    ]);

    render(() => <SpaceAssetDetailRoute />);

    expect(await screen.findByRole("heading", { name: "report.pdf" }))
      .toBeInTheDocument();
    expect(screen.getByText(/application\/pdf/)).toBeInTheDocument();
    // Download/delete action bar. Delete is BLOCKED while visible Entry
    // references exist: disabled, naming the referencing Entry+field.
    const blockedDelete = screen.getByRole("button", {
      name:
        "Delete is blocked: this asset is still referenced by Reports · Attachments, Reports · Cover.",
    });
    expect(blockedDelete).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Reports · Attachments",
    );
    expect(screen.getByRole("note")).not.toHaveTextContent("entry-1");
    expect(screen.getByRole("note")).not.toHaveTextContent("entry-2");
    expect(blockedDelete).not.toHaveAccessibleName(/entry-[12]/);
    expect(document.body.textContent).not.toMatch(/entry-[12]/);
    expect(
      screen.queryByRole("button", { name: "Delete Asset: report.pdf" }),
    ).toBeNull();
    // References resolve to their owning Entries.
    const references = await screen.findAllByRole("link", {
      name: /Reports/,
    });
    expect(references).toHaveLength(2);
    expect(references[0]).toHaveAttribute(
      "href",
      "/spaces/default/entries/entry-1",
    );
    expect(references[1]).toHaveAttribute(
      "href",
      "/spaces/default/entries/entry-2",
    );
    // The exact Asset ID stays hidden until its advanced disclosure opens.
    const assetId = screen.getByText("01900000-0000-7000-8000-000000000001");
    const advancedDetails = assetId.closest("details");
    expect(advancedDetails).not.toBeNull();
    if (!advancedDetails) throw new Error("Advanced details were not rendered");
    expect(advancedDetails).not.toHaveAttribute("open");
    expect(assetId).not.toBeVisible();
    fireEvent.click(within(advancedDetails).getByText("Advanced details"));
    expect(assetId).toBeVisible();
  });

  it("REQ-UX-LIST-001: hides Asset ID in the zero-reference fallback until Advanced details opens", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([]);

    render(() => <SpaceAssetDetailRoute />);

    expect(
      await screen.findByText("No current Entry references this asset."),
    ).toBeInTheDocument();

    const assetId = screen.getByText("01900000-0000-7000-8000-000000000001");
    const advancedDetails = assetId.closest("details");
    expect(advancedDetails).not.toBeNull();
    if (!advancedDetails) throw new Error("Advanced details were not rendered");
    expect(advancedDetails).not.toHaveAttribute("open");
    expect(assetId).not.toBeVisible();

    fireEvent.click(within(advancedDetails).getByText("Advanced details"));
    expect(assetId).toBeVisible();
  });

  it("PR6: blocks delete while a visible Entry references the asset", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([item()]);
    vi.mocked(assetApi.delete).mockResolvedValue({
      status: "deleted",
      id: "01900000-0000-7000-8000-000000000001",
    });

    render(() => <SpaceAssetDetailRoute />);

    const blockedDelete = await screen.findByRole("button", {
      name:
        "Delete is blocked: this asset is still referenced by Reports · Attachments.",
    });
    expect(blockedDelete).toBeDisabled();
    // A disabled destructive action never fires, even on direct activation.
    fireEvent.click(blockedDelete);
    expect(assetApi.delete).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("previews a referenced PDF inline through the shared asset preview", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([item()]);
    vi.mocked(assetApi.read).mockResolvedValue(
      new Blob(["%PDF"], { type: "application/octet-stream" }),
    );
    const originalCreateObjectURL = URL.createObjectURL;
    const createObjectURL = vi.fn((blob: Blob) => {
      expect(blob.type).toBe("application/pdf");
      return "blob:asset-preview";
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    try {
      const { container } = render(() => <SpaceAssetDetailRoute />);
      expect(await screen.findByRole("heading", { name: "report.pdf" }))
        .toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: "Preview report.pdf" }),
      );

      const frame = await waitFor(() => {
        const element = container.querySelector(
          'object[data="blob:asset-preview"]',
        );
        if (!element) throw new Error("PDF preview frame not rendered");
        return element;
      });
      expect(frame).toHaveAttribute("type", "application/pdf");
      expect(assetApi.read).toHaveBeenCalledWith(
        "default",
        "01900000-0000-7000-8000-000000000001",
        "Reports",
        "entry-1",
      );
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectURL,
      });
    }
  });

  it("PR6: deletes an unreferenced asset behind a confirmation", async () => {
    vi.mocked(assetApi.list).mockResolvedValue([]);
    vi.mocked(assetApi.delete).mockResolvedValue({
      status: "deleted",
      id: "01900000-0000-7000-8000-000000000001",
    });

    render(() => <SpaceAssetDetailRoute />);

    expect(
      await screen.findByText("No current Entry references this asset."),
    ).toBeInTheDocument();
    const remove = await screen.findByRole("button", {
      name: "Delete Asset",
    });
    expect(remove).toBeEnabled();
    fireEvent.click(remove);

    // Zero visible refs: confirmation first, server delete only on confirm.
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Delete Asset");
    expect(assetApi.delete).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete Asset" }),
    );

    await waitFor(() => {
      expect(assetApi.delete).toHaveBeenCalledWith(
        "default",
        "01900000-0000-7000-8000-000000000001",
      );
      expect(navigateMock).toHaveBeenCalledWith("/spaces/default/assets");
    });
  });
});
