import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SecuritySettingsRoute from "./security";
import { authApi } from "~/lib/auth-api";
import { UgoiteApiError } from "~/lib/ugoite-client/protocol";
import { setLocale } from "~/lib/i18n";

const searchParams: Record<string, string> = {};
const setSearchParams = vi.fn();
const navigate = vi.fn();

vi.mock("@solidjs/router", () => ({
  useSearchParams: () => [searchParams, setSearchParams],
  useNavigate: () => navigate,
}));

vi.mock("~/components/GlobalShell", () => ({
  GlobalShell: (props: { children: unknown }) => <div>{props.children}</div>,
}));

vi.mock("~/lib/auth-api", () => ({
  authApi: {
    listAudit: vi.fn(),
    listPasskeys: vi.fn(),
    listSessions: vi.fn(),
    listDevices: vi.fn(),
    listOidcProviders: vi.fn(),
    listOidcLinks: vi.fn(),
    addPasskey: vi.fn(),
    revokePasskey: vi.fn(),
    revokeSession: vi.fn(),
    revokeDevice: vi.fn(),
    linkOidc: vi.fn(),
    unlinkOidc: vi.fn(),
    addBootstrapPasskey: vi.fn(),
    startTotpEnrollment: vi.fn(),
    finishTotpEnrollment: vi.fn(),
  },
  oidcIssuerLabel: (issuer: string) => issuer.replace(/^https?:\/\//, ""),
}));

vi.mock("~/components/AuditLogViewer", () => ({
  NodeAuditLogViewer: () => <div>Audit viewer</div>,
}));

describe("SecuritySettingsRoute", () => {
  beforeEach(async () => {
    setLocale("en");
    for (const key of Object.keys(searchParams)) delete searchParams[key];
    setSearchParams.mockReset();
    navigate.mockReset();
    const { authApi } = await import("~/lib/auth-api");
    vi.mocked(authApi.listAudit).mockResolvedValue([]);
    vi.mocked(authApi.listPasskeys).mockResolvedValue([]);
    vi.mocked(authApi.listSessions).mockResolvedValue([]);
    vi.mocked(authApi.listDevices).mockResolvedValue([]);
    vi.mocked(authApi.listOidcProviders).mockResolvedValue([]);
    vi.mocked(authApi.listOidcLinks).mockResolvedValue([]);
    vi.mocked(authApi.addPasskey).mockResolvedValue(undefined);
    vi.mocked(authApi.revokePasskey).mockResolvedValue(undefined);
    vi.mocked(authApi.revokeSession).mockResolvedValue(undefined);
    vi.mocked(authApi.revokeDevice).mockResolvedValue(undefined);
    vi.mocked(authApi.linkOidc).mockImplementation(() => undefined);
    vi.mocked(authApi.unlinkOidc).mockResolvedValue(undefined);
    vi.mocked(authApi.addBootstrapPasskey).mockResolvedValue(undefined);
    vi.mocked(authApi.startTotpEnrollment).mockResolvedValue({
      secret: "secret",
      otpauth_uri: "otpauth://totp/test",
    });
    vi.mocked(authApi.finishTotpEnrollment).mockResolvedValue(undefined);
  });

  it("REQ-UX-RESP-001: keeps credential tabs named with a visible focus path", async () => {
    render(() => <SecuritySettingsRoute />);

    const tablist = await screen.findByRole("tablist", {
      name: "Credentials",
    });
    expect(tablist).toBeInTheDocument();
    for (const name of ["Passkeys", "Sessions", "Audit Log"]) {
      const tab = screen.getByRole("tab", { name });
      expect(tab).toHaveAttribute("aria-selected");
      expect(tab.getAttribute("aria-controls")).toMatch(
        /^credential-panel-/,
      );
    }
    const panel = screen.getByRole("tabpanel", { name: "Passkeys" });
    expect(panel).toHaveAttribute("aria-labelledby", "credential-tab-passkeys");
  });

  it("shows only the selected credential panel", () => {
    render(() => <SecuritySettingsRoute />);

    expect(screen.getByRole("tabpanel", { name: "Passkeys" }))
      .toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Recovery TOTP" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "OIDC" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "CLI / MCP" })).toBeNull();
  });

  it("confirms passkey revocation impact and signs out after revoking the exact credential", async () => {
    setLocale("ja");
    const credentialIds = ["credential-private-1", "credential-private-2"];
    vi.mocked(authApi.listPasskeys).mockResolvedValue([{
      credential_id: credentialIds[0],
      created_at: "2026-01-01T00:00:00Z",
      last_used_at: null,
      rp_id: "localhost",
    }, {
      credential_id: credentialIds[1],
      created_at: "2026-01-01T00:00:00Z",
      last_used_at: null,
      rp_id: "localhost",
    }]);

    render(() => <SecuritySettingsRoute />);

    expect(
      await screen.findByText("パスキー 1 · 最終使用 未使用", {
        exact: true,
      }),
    )
      .toBeInTheDocument();
    expect(screen.getByText("パスキー 2 · 最終使用 未使用", {
      exact: true,
    })).toBeInTheDocument();
    for (const credentialId of credentialIds) {
      expect(screen.queryByText(credentialId)).not.toBeInTheDocument();
    }
    const revokes = screen.getAllByRole("button", {
      name: /取り消し: パスキー \d/,
    });
    expect(revokes).toHaveLength(2);
    expect(revokes[1]).toHaveAccessibleName("取り消し: パスキー 2");
    expect(revokes[1]).toHaveTextContent("取り消し");
    fireEvent.click(revokes[1]);
    let dialog = await screen.findByRole("dialog", {
      name: "パスキーを取り消しますか？",
    });
    expect(dialog).toHaveAccessibleDescription(
      "パスキー2を削除し、すべての有効なセッションを終了します。",
    );
    expect(authApi.revokePasskey).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "キャンセル" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    );
    expect(authApi.revokePasskey).not.toHaveBeenCalled();

    fireEvent.click(revokes[1]);
    dialog = await screen.findByRole("dialog", {
      name: "パスキーを取り消しますか？",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "取り消し" }),
    );
    await waitFor(() =>
      expect(authApi.revokePasskey).toHaveBeenCalledWith(credentialIds[1])
    );
    expect(authApi.listPasskeys).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("/login", { replace: true });
  });

  it("explains why the final passkey cannot be revoked", async () => {
    vi.mocked(authApi.listPasskeys).mockResolvedValue([{
      credential_id: "credential-private-1",
      created_at: "2026-01-01T00:00:00Z",
      last_used_at: null,
      rp_id: "localhost",
    }]);

    render(() => <SecuritySettingsRoute />);

    expect(
      await screen.findByText("Add another passkey before revoking this one."),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Revoke passkey 1" }),
    ).not.toBeInTheDocument();
    expect(authApi.revokePasskey).not.toHaveBeenCalled();
  });

  it("REQ-UX-LIST-001: keeps session IDs out of the Sessions list and revokes by exact session identity", async () => {
    setLocale("ja");
    searchParams.tab = "sessions";
    const sessionIds = ["session-private-1", "session-private-2"];
    const credentialId = "credential-private-2";
    vi.mocked(authApi.listSessions).mockResolvedValue([{
      session_id: sessionIds[0],
      credential_id: credentialId,
      created_at: "2026-01-01T00:00:00Z",
      last_seen_at: null,
      revoked_at: null,
    }, {
      session_id: sessionIds[1],
      credential_id: credentialId,
      created_at: "2026-01-01T00:00:00Z",
      last_seen_at: null,
      revoked_at: null,
    }]);

    render(() => <SecuritySettingsRoute />);

    expect(
      await screen.findByText("ブラウザーセッション 1 · 最終確認 未使用", {
        exact: true,
      }),
    )
      .toBeInTheDocument();
    expect(screen.getByText("ブラウザーセッション 2 · 最終確認 未使用", {
      exact: true,
    })).toBeInTheDocument();
    for (const sessionId of sessionIds) {
      expect(screen.queryByText(sessionId)).not.toBeInTheDocument();
    }
    expect(screen.queryByText(credentialId)).not.toBeInTheDocument();
    const revokes = screen.getAllByRole("button", {
      name: /取り消し: セッション \d/,
    });
    expect(revokes).toHaveLength(2);
    expect(revokes[1]).toHaveAccessibleName("取り消し: セッション 2");
    expect(revokes[1]).toHaveTextContent("取り消し");
    fireEvent.click(revokes[1]);
    await waitFor(() =>
      expect(authApi.revokeSession).toHaveBeenCalledWith(sessionIds[1])
    );
  });

  it("opens the credential panel selected by the URL", () => {
    searchParams.tab = "sessions";
    render(() => <SecuritySettingsRoute />);

    expect(screen.getByRole("tabpanel", { name: "Sessions" }))
      .toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Sessions" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("shows a localized revoked session without a revoke action", async () => {
    setLocale("ja");
    searchParams.tab = "sessions";
    vi.mocked(authApi.listSessions).mockResolvedValue([{
      session_id: "revoked-session-1",
      credential_id: "credential-1",
      created_at: "2026-01-01T00:00:00Z",
      last_seen_at: null,
      revoked_at: "2026-01-02T00:00:00Z",
    }]);

    render(() => <SecuritySettingsRoute />);

    expect(await screen.findByText(/取り消し済み/)).toBeVisible();
    const sessionPanel = screen.getByRole("tabpanel", { name: "セッション" });
    expect(sessionPanel).not.toHaveTextContent("revoked-session-1");
    expect(sessionPanel).not.toHaveTextContent("credential-1");
    expect(within(sessionPanel).queryByRole("button"))
      .not.toBeInTheDocument();
  });

  it("REQ-UX-LIST-001: hides passkey and session identifiers from credential lists", async () => {
    const credentialId = "passkey-internal-id";
    const secondCredentialId = "passkey-second-internal-id";
    const sessionId = "session-internal-id";
    const secondSessionId = "session-second-internal-id";
    vi.mocked(authApi.listPasskeys).mockResolvedValue([{
      credential_id: credentialId,
      last_used_at: null,
    }, {
      credential_id: secondCredentialId,
      last_used_at: null,
    }]);
    vi.mocked(authApi.listSessions).mockResolvedValue([{
      session_id: sessionId,
      last_seen_at: null,
    }, {
      session_id: secondSessionId,
      last_seen_at: null,
    }]);

    const { container } = render(() => <SecuritySettingsRoute />);

    await screen.findByText("Passkey 1 · last used never");
    expect(screen.getByText("Passkey 1 · last used never")).toBeVisible();
    expect(screen.getByText("Passkey 2 · last used never")).toBeVisible();
    expect(screen.getByRole("button", { name: "Revoke passkey 1" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Revoke passkey 2" }))
      .toBeVisible();
    for (const identifier of [credentialId, secondCredentialId]) {
      expect(container.innerHTML).not.toContain(identifier);
    }

    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    await screen.findByText("Browser session 1 · last seen never");
    expect(screen.getByText("Browser session 1 · last seen never"))
      .toBeVisible();
    expect(screen.getByText("Browser session 2 · last seen never"))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Revoke session 1" }))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Revoke session 2" }))
      .toBeVisible();
    for (const identifier of [sessionId, secondSessionId]) {
      expect(container.innerHTML).not.toContain(identifier);
    }
  });

  it("exposes the node audit viewer from account security settings", async () => {
    searchParams.tab = "audit";
    render(() => <SecuritySettingsRoute />);

    expect(await screen.findByRole("tabpanel", { name: "Audit Log" }))
      .toBeInTheDocument();
    expect(screen.getByText("Audit viewer")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Audit Log" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("shows one localized error for passkey actions", async () => {
    setLocale("ja");
    const error = new UgoiteApiError({
      kind: "invalid_arguments",
      code: "INVALID_TOTP",
      status: 422,
      message: "invalid credential",
      detail: { request_id: "credential-1" },
    });
    vi.mocked(authApi.addPasskey).mockRejectedValue(error);

    render(() => <SecuritySettingsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "パスキーを追加" }),
    );

    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "TOTP コードが正しくありません。",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("credential-1");
  });

  it("sets up the recovery-only authenticator without adding a login method", async () => {
    render(() => <SecuritySettingsRoute />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Set up or replace recovery authenticator",
      }),
    );
    expect(await screen.findByTestId("recovery-secret")).toHaveTextContent(
      "secret",
    );
    fireEvent.input(screen.getByLabelText("Current six-digit code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm TOTP" }));

    await waitFor(() =>
      expect(authApi.finishTotpEnrollment).toHaveBeenCalledWith("123456")
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Recovery TOTP configured.",
    );
  });

  it("localizes a client-side passkey cancellation", async () => {
    setLocale("ja");
    vi.mocked(authApi.addPasskey).mockRejectedValue(
      new UgoiteApiError({
        kind: "cancelled",
        code: "PASSKEY_CANCELLED",
        operation: "auth.passkey",
        message: "",
      }),
    );

    render(() => <SecuritySettingsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "パスキーを追加" }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("パスキーの操作をキャンセルしました。");
    expect(alert).not.toHaveTextContent("Passkey");
  });

  it("falls back to a supported panel for a future tab URL", () => {
    searchParams.tab = "totp";
    render(() => <SecuritySettingsRoute />);

    expect(screen.getByRole("tabpanel", { name: "Passkeys" }))
      .toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Passkeys" }))
      .toHaveAttribute("aria-selected", "true");
  });

  it("routes session failures through the same action state", async () => {
    setLocale("ja");
    const failure = new UgoiteApiError({
      kind: "forbidden",
      code: "FORBIDDEN",
      status: 403,
      message: "forbidden",
    });

    searchParams.tab = "sessions";
    vi.mocked(authApi.listSessions).mockResolvedValue([
      { session_id: "session-1", last_seen_at: "2026-01-01T00:00:00Z" },
    ]);
    vi.mocked(authApi.revokeSession).mockRejectedValue(failure);
    render(() => <SecuritySettingsRoute />);
    fireEvent.click(
      await screen.findByRole("button", { name: "取り消し: セッション 1" }),
    );
    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "この操作を行う権限がありません。",
    );
  });

  it("lists OIDC links and keeps linking actions behind the security settings", async () => {
    vi.mocked(authApi.listOidcProviders).mockResolvedValue([{
      provider_id: "provider-2",
      issuer: "https://link.example/tenant-b",
      client_id: "client",
    }]);
    vi.mocked(authApi.listOidcLinks).mockResolvedValue([{
      method_id: "method-1",
      issuer: "https://id.example/tenant-a",
      created_at: "2026-01-01T00:00:00Z",
      last_used_at: null,
    }]);

    render(() => <SecuritySettingsRoute />);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.getByText("External sign-ins")).toBeInTheDocument();
    expect(screen.getByText("id.example/tenant-a", { exact: false }))
      .toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Link link.example/tenant-b" }),
    );
    expect(authApi.linkOidc).toHaveBeenCalledWith("provider-2");
    (screen.getByRole("button", { name: "Unlink" }) as HTMLButtonElement)
      .click();
    await waitFor(() =>
      expect(authApi.unlinkOidc).toHaveBeenCalledWith("method-1")
    );
  });

  it("offers the first-Passkey bootstrap only on the invitation callback journey", async () => {
    searchParams.bootstrap = "1";
    vi.mocked(authApi.addBootstrapPasskey).mockResolvedValue(undefined);

    render(() => <SecuritySettingsRoute />);

    await new Promise((resolve) => setTimeout(resolve, 10));
    (
      screen.getByRole("button", {
        name: "Register first Passkey",
      }) as HTMLButtonElement
    ).click();
    await waitFor(() =>
      expect(authApi.addBootstrapPasskey).toHaveBeenCalledTimes(1)
    );
  });
});
