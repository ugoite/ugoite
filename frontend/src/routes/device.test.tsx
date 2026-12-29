import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import {
  computeAccessibleDescription,
  computeAccessibleName,
} from "dom-accessibility-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DeviceApprovalRoute from "./device";
import { setLocale } from "~/lib/i18n";
import { spaceApi } from "~/lib/ugoite-client";

const fetchMock = vi.fn();
const routeParams = vi.hoisted(() => ({
  user_code: "ABCD" as string | undefined,
}));

vi.mock("@solidjs/router", () => ({
  useSearchParams: () => [routeParams],
}));

vi.mock("~/lib/ugoite-client", () => ({
  spaceApi: {
    list: vi.fn(),
  },
}));

describe("/device", () => {
  beforeEach(() => {
    setLocale("en");
    routeParams.user_code = "ABCD";
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(spaceApi.list).mockReset();
  });

  it("explains unsupported resources with recovery guidance", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        device_name: "Other client",
        requested_actions: ["read"],
        resource: "https://other.example/mcp",
        requested_space_uid: null,
      }),
    });

    render(() => <DeviceApprovalRoute />);

    expect(
      await screen.findByRole("heading", {
        name: "Unsupported device authorization",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: "One-time code" }))
      .toBeVisible();
  });

  it("uses the shared expressive auth composition for code entry", () => {
    routeParams.user_code = undefined;

    render(() => <DeviceApprovalRoute />);

    expect(document.querySelector("main.expressiveAuthShell"))
      .toBeInTheDocument();
    expect(document.querySelector("section.expressiveAuthCard"))
      .toBeInTheDocument();
    expect(document.querySelector(".publicBrandArt[aria-hidden='true']"))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "日本語" }))
      .toBeInTheDocument();
  });

  it("approves a supported REST CLI request", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        device_name: "CLI",
        requested_actions: ["read", "create", "update"],
        resource: null,
        requested_space_uid: null,
      }),
    });
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }]);

    render(() => <DeviceApprovalRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Review CLI access request" }),
    );
    // Approval runs behind the shared confirmation dialog: nothing is sent
    // until the explicit confirm action.
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveClass("ui-consent-review-dialog");
    expect(dialog).toHaveAccessibleName("Approve CLI access?");
    expect(dialog).toHaveAccessibleDescription(
      "Allow CLI to use read, create, update in Docs?",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Approve CLI access" }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/oauth/device/approve",
        expect.objectContaining({ method: "POST" }),
      )
    );
    expect(await screen.findByRole("heading", { name: "CLI access approved" }))
      .toBeInTheDocument();
  });

  it("cancelling the approval dialog sends nothing", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        device_name: "CLI",
        requested_actions: ["read"],
        resource: null,
        requested_space_uid: null,
      }),
    });
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }]);

    render(() => <DeviceApprovalRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Review CLI access request" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("heading", { name: "CLI access approved" }),
    ).toBeNull();
  });

  it("leaves the approval dialog retryable after a network failure", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          device_name: "CLI",
          requested_actions: ["read"],
          resource: null,
          requested_space_uid: null,
        }),
      })
      .mockRejectedValueOnce(new Error("network down"));
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }]);

    render(() => <DeviceApprovalRoute />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Review CLI access request" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Approve CLI access" }),
    );
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Approve CLI access" }),
      ).toBeEnabled()
    );
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Could not approve this request.",
    );
  });

  it("loads a request from a manually entered code", async () => {
    routeParams.user_code = undefined;
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          device_name: "CLI",
          requested_actions: ["read"],
          resource: null,
          requested_space_uid: null,
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }]);

    render(() => <DeviceApprovalRoute />);

    const codeInput = screen.getByRole("textbox", { name: "One-time code" });
    fireEvent.input(codeInput, { target: { value: "WXYZ-1234" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Review CLI access request" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Approve CLI access" }),
    );

    await waitFor(() =>
      expect(JSON.parse(fetchMock.mock.calls[1][1].body).user_code).toBe(
        "WXYZ-1234",
      )
    );
  });

  it("shows an invalid-code error after loading ends", async () => {
    routeParams.user_code = undefined;
    let finishLookup!: (value: {
      ok: boolean;
      status: number;
      json: () => Promise<Record<string, never>>;
    }) => void;
    fetchMock.mockImplementationOnce(() =>
      new Promise((resolve) => finishLookup = resolve)
    );

    render(() => <DeviceApprovalRoute />);

    const codeInput = screen.getByRole("textbox", { name: "One-time code" });
    fireEvent.input(codeInput, { target: { value: "BAD-CODE" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("button", { name: "Checking…" }))
      .toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();

    finishLookup({ ok: false, status: 404, json: async () => ({}) });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Code is invalid or expired.",
    );
    expect(screen.queryByRole("button", { name: "Checking…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("blocks approval when the pending response has no requested actions", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        device_name: "CLI",
        requested_actions: [],
        resource: null,
        requested_space_uid: null,
      }),
    });

    render(() => <DeviceApprovalRoute />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not verify this request.",
    );
    expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
    expect(vi.mocked(spaceApi.list)).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("blocks approval when the pending response cannot be parsed", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => {
        throw new Error("invalid json");
      },
    });

    render(() => <DeviceApprovalRoute />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not verify this request.",
    );
    expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
    expect(vi.mocked(spaceApi.list)).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not fall back when a requested Space is unavailable", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        device_name: "MCP client",
        requested_actions: ["read"],
        resource: `${location.origin}/mcp`,
        requested_space_uid: "space-uid-2",
      }),
    });
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }]);

    render(() => <DeviceApprovalRoute />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The requested Space is unavailable for this account.",
    );
    expect(screen.queryByRole("button", { name: /Review/ })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("localizes the code-entry state in Japanese", () => {
    routeParams.user_code = undefined;
    setLocale("ja");

    render(() => <DeviceApprovalRoute />);

    expect(screen.getByRole("heading", { name: "端末を認証" }))
      .toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "ワンタイムコード" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "続行" })).toBeDisabled();
  });

  it("REQ-UX-RESP-001: keeps the approval controls labeled with a single context", async () => {
    const userCode = "ABCD";
    const firstSpaceUid = "space-uid-1";
    const requestedSpaceUid = "space-uid-2";
    const resource = `${location.origin}/mcp`;
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          device_name: "MCP client",
          requested_actions: ["read"],
          resource,
          requested_space_uid: requestedSpaceUid,
        }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    vi.mocked(spaceApi.list).mockResolvedValue([{
      name: "Docs",
      space_uid: "space-uid-1",
    }, {
      name: "Current Space",
      space_uid: "space-uid-2",
    }]);

    render(() => <DeviceApprovalRoute />);

    const reviewButton = await screen.findByRole("button", {
      name: "Review MCP access request",
    });
    const requestSummary = screen.getByText((_, element) =>
      element?.tagName === "P" &&
      element.textContent?.includes("MCP client") ===
        true
    );
    expect(requestSummary).toHaveTextContent(
      "Requested by MCP client: read.",
    );
    expect(screen.getByText("Current Space")).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Space" })).toBeNull();

    fireEvent.click(reviewButton);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAccessibleName("Approve MCP access?");
    expect(dialog).toHaveAccessibleDescription(
      "Allow MCP client to use read in Current Space?",
    );
    const confirmButton = within(dialog).getByRole("button", {
      name: "Approve MCP access",
    });
    expect(confirmButton).toHaveClass("ui-button-primary");
    expect(confirmButton).not.toHaveClass("ui-button-danger");
    const renderedElements = Array.from(
      document.body.querySelectorAll<HTMLElement>("*"),
    );
    const userFacingText = [
      document.body.textContent ?? "",
      ...renderedElements.flatMap((element) => [
        computeAccessibleName(element),
        computeAccessibleDescription(element),
        element.getAttribute("title") ?? "",
      ]),
      ...Array.from(
        document.body.querySelectorAll("label"),
        (label) => label.textContent ?? "",
      ),
    ].join("\n");
    for (
      const internalIdentifier of [
        userCode,
        firstSpaceUid,
        requestedSpaceUid,
        resource,
      ]
    ) {
      expect(userFacingText).not.toContain(internalIdentifier);
    }
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Approve MCP access" }),
    );
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/oauth/device/approve",
        expect.objectContaining({ method: "POST" }),
      )
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      user_code: "ABCD",
      space_id: "space-uid-2",
      granted_actions: ["read"],
    });
    expect(await screen.findByRole("heading", { name: "MCP access approved" }))
      .toBeInTheDocument();
  });
});
