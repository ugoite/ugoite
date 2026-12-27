import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceSettings } from "./SpaceSettings";
import { setLocale } from "~/lib/i18n";
import type { Space } from "~/lib/types";

const space: Space = {
  space_uid: "demo",
  name: "Demo",
  created_at: "2026-01-01T00:00:00Z",
  storage: { type: "local", root: "/var/lib/ugoite/demo" },
  storage_config: {
    uri: "s3://bucket/demo",
    endpoint: "https://s3.example.com",
  },
  settings: { default_form: "Notes" },
};
describe("v5 SpaceSettings", () => {
  beforeEach(() => setLocale("en"));
  afterEach(() => setLocale("en"));
  it("renders and saves General independently", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(() => (
      <SpaceSettings
        space={space}
        section="general"
        onSave={save}
      />
    ));
    fireEvent.input(screen.getByLabelText("Space Name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        name: "Renamed",
      })
    );
    // No hidden default-Form preference: general settings edit only the name.
    expect(screen.queryByLabelText("Default Form")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Timezone")).not.toBeInTheDocument();
  });
  it("renders storage values and saves only storage configuration", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(() => (
      <SpaceSettings
        space={space}
        section="storage"
        onSave={save}
      />
    ));
    expect(screen.queryByRole("heading", { name: "Storage topology" }))
      .not.toBeInTheDocument();
    expect(screen.getByText("Local filesystem")).toBeInTheDocument();
    expect(screen.getByText("file:///var/lib/ugoite/demo")).toBeInTheDocument();
    expect(screen.getByText(/saved configuration metadata only/i))
      .toBeInTheDocument();
    expect(screen.getByDisplayValue("s3://bucket/demo")).toBeInTheDocument();
    // Endpoint and status stay collapsible advanced details.
    expect(screen.getByText("Advanced details")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        storage_config: {
          uri: "s3://bucket/demo",
          endpoint: "https://s3.example.com",
        },
      })
    );
  });
  it("tests the edited storage connection", async () => {
    const test = vi.fn().mockResolvedValue({ status: "ok" });
    render(() => (
      <SpaceSettings
        space={space}
        section="storage"
        onSave={vi.fn()}
        onTestConnection={test}
      />
    ));

    fireEvent.input(screen.getByDisplayValue("s3://bucket/demo"), {
      target: { value: "s3://bucket/edited" },
    });
    fireEvent.input(screen.getByDisplayValue("https://s3.example.com"), {
      target: { value: "https://s3-edited.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    await waitFor(() =>
      expect(test).toHaveBeenCalledWith({
        uri: "s3://bucket/edited",
        endpoint: "https://s3-edited.example.com",
      })
    );
    expect(screen.getByText("Connection successful (ok)")).toBeInTheDocument();

    fireEvent.input(screen.getByDisplayValue("https://s3-edited.example.com"), {
      target: { value: "https://s3-final.example.com" },
    });
    expect(screen.queryByText("Connection successful (ok)"))
      .not.toBeInTheDocument();
  });

  it("discards a connection result when its tested values change in flight", async () => {
    let finishTest: (result: { status: string }) => void;
    const test = vi.fn(() =>
      new Promise<{ status: string }>((resolve) => {
        finishTest = resolve;
      })
    );
    render(() => (
      <SpaceSettings
        space={space}
        section="storage"
        onSave={vi.fn()}
        onTestConnection={test}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    expect(screen.getByRole("button", { name: "Test Connection" }))
      .toHaveAttribute("aria-busy", "true");
    fireEvent.input(screen.getByDisplayValue("s3://bucket/demo"), {
      target: { value: "s3://bucket/edited" },
    });
    finishTest!({ status: "ok" });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Test Connection" }))
        .not.toBeDisabled()
    );
    expect(screen.queryByText("Connection successful (ok)"))
      .not.toBeInTheDocument();
  });
  it("clears an S3 endpoint when changing to local storage metadata", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(() => (
      <SpaceSettings
        space={space}
        section="storage"
        onSave={save}
      />
    ));

    fireEvent.input(screen.getByDisplayValue("s3://bucket/demo"), {
      target: { value: "file:///data/demo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        storage_config: { uri: "file:///data/demo" },
      })
    );
  });

  it("REQ-FE-044: renders space settings controls in Japanese", () => {
    setLocale("ja");
    render(() => (
      <SpaceSettings
        space={space}
        section="storage"
        onSave={vi.fn()}
        onTestConnection={vi.fn()}
      />
    ));

    expect(screen.getByRole("heading", { name: "ストレージ" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "保存トポロジ" }))
      .not.toBeInTheDocument();
    expect(screen.getByLabelText("URI")).toBeInTheDocument();
    expect(screen.getByText("詳細情報")).toBeInTheDocument();
    expect(screen.getByLabelText("エンドポイント")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "接続をテスト" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument();
    expect(screen.queryByText("Storage topology")).not.toBeInTheDocument();
  });
});
