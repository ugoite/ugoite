import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { spaceApi } from "~/lib/ugoite-client";
import SpaceTestConnectionRoute from "./test-connection";
import { expectBackLinkAtHeaderStart } from "~/test/back-link-placement";

const routeState = vi.hoisted(() => ({
  getSpaceMock: vi.fn(),
  setSpaceId: undefined as ((spaceId: string) => void) | undefined,
}));

vi.mock("@solidjs/router", async () => {
  const { createSignal } = await import("solid-js");
  const [spaceId, setSpaceId] = createSignal("default");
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
        {props.children as never}
      </a>
    ),
    useParams: () => ({
      get space_id() {
        return spaceId();
      },
    }),
  };
});

vi.mock("~/lib/ugoite-client", () => ({
  spaceApi: {
    get: (...args: unknown[]) => routeState.getSpaceMock(...args),
    testConnection: vi.fn(),
  },
}));

describe("SpaceTestConnectionRoute", () => {
  beforeEach(() => {
    setLocale("en");
    routeState.setSpaceId?.("default");
    vi.mocked(spaceApi.testConnection).mockReset();
    routeState.getSpaceMock.mockReset().mockResolvedValue({
      storage_config: { uri: "file:///tmp/space" },
    });
  });

  it("places its single storage-settings back link at the header start", async () => {
    render(() => <SpaceTestConnectionRoute />);

    const back = await screen.findByRole("link", {
      name: "Back to Storage settings",
    });
    expect(back).toHaveAttribute(
      "href",
      "/spaces/default/settings?section=storage",
    );
    expect(screen.getAllByRole("link", {
      name: "Back to Storage settings",
    })).toHaveLength(1);
    expectBackLinkAtHeaderStart(back);
  });

  it("discards a connection result when the tested values change in flight", async () => {
    let finishTest: (result: { status: string }) => void;
    vi.mocked(spaceApi.testConnection).mockImplementation(() =>
      new Promise((resolve) => {
        finishTest = resolve;
      })
    );
    render(() => <SpaceTestConnectionRoute />);
    const uri = await screen.findByDisplayValue("file:///tmp/space");

    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    fireEvent.input(uri, { target: { value: "file:///tmp/edited-space" } });
    finishTest!({ status: "ok" });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Test Connection" }))
        .not.toBeDisabled()
    );
    expect(screen.queryByText("Connection successful (ok)"))
      .not.toBeInTheDocument();
  });

  it("keeps storage inputs disabled until the selected Space loads", async () => {
    let finishLoad: (value: { storage_config: { uri: string } }) => void;
    routeState.getSpaceMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishLoad = resolve;
      }),
    );
    render(() => <SpaceTestConnectionRoute />);

    expect(screen.getByLabelText("URI")).toBeDisabled();
    expect(screen.getByLabelText("URI")).toBeRequired();
    expect(screen.getByLabelText("Endpoint")).toBeDisabled();
    finishLoad!({ storage_config: { uri: "file:///tmp/loaded-space" } });
    expect(await screen.findByDisplayValue("file:///tmp/loaded-space"))
      .toBeEnabled();
  });

  it("hydrates the newly selected Space after a route change", async () => {
    let finishLoad: (value: { storage_config: { uri: string } }) => void;
    routeState.getSpaceMock.mockImplementation((requestedSpaceId: string) => {
      if (requestedSpaceId === "default") {
        return Promise.resolve({
          storage_config: { uri: "file:///tmp/default-space" },
        });
      }
      return new Promise((resolve) => {
        finishLoad = resolve;
      });
    });
    render(() => <SpaceTestConnectionRoute />);
    await screen.findByDisplayValue("file:///tmp/default-space");

    routeState.setSpaceId!("space-2");
    expect(screen.getByLabelText("URI")).toBeDisabled();
    finishLoad!({ storage_config: { uri: "s3://space-2/bucket" } });

    expect(await screen.findByDisplayValue("s3://space-2/bucket"))
      .toBeEnabled();
  });

  it("re-hydrates a Space after returning before another Space finishes loading", async () => {
    let finishSpaceTwoLoad: (value: {
      storage_config: { uri: string };
    }) => void;
    routeState.getSpaceMock.mockImplementation((requestedSpaceId: string) => {
      if (requestedSpaceId === "default") {
        return Promise.resolve({
          storage_config: { uri: "file:///tmp/default-space" },
        });
      }
      return new Promise((resolve) => {
        finishSpaceTwoLoad = resolve;
      });
    });
    render(() => <SpaceTestConnectionRoute />);
    await screen.findByDisplayValue("file:///tmp/default-space");

    routeState.setSpaceId!("space-2");
    expect(screen.getByLabelText("URI")).toBeDisabled();
    routeState.setSpaceId!("default");
    expect(await screen.findByDisplayValue("file:///tmp/default-space"))
      .toBeEnabled();
    finishSpaceTwoLoad!({
      storage_config: { uri: "s3://space-2/obsolete-response" },
    });

    await waitFor(() =>
      expect(screen.getByLabelText("URI"))
        .toHaveValue("file:///tmp/default-space")
    );
  });
});
