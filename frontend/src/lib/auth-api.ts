import { UgoiteApiError } from "./ugoite-client/protocol";
import { clearPendingLoginPath, rememberPendingLoginPath } from "./auth-route";
import { auditApi } from "./audit-api";
import type { NodeAuditEvent } from "./types";

export type AuthConfig = {
  status: "uninitialized" | "active";
  nodeId: string;
  issuer: string;
  rpId: string;
  passkey: boolean;
  oidc: boolean;
};

export type AuthSessionState = {
  authenticated: boolean;
  account?: { account_id: string; display_name: string };
};

export type OidcProvider = {
  provider_id: string;
  issuer: string;
  client_id: string;
};

export type OidcLink = {
  method_id: string;
  issuer: string;
  created_at: string;
  last_used_at?: string | null;
};

export type PasskeySummary = {
  credential_id: string;
  created_at?: string | null;
  last_used_at?: string | null;
  rp_id?: string;
};

export type BrowserSessionSummary = {
  session_id: string;
  credential_id?: string | null;
  created_at?: string | null;
  last_seen_at?: string | null;
  revoked_at?: string | null;
};

export const oidcIssuerLabel = (issuer: string): string => {
  try {
    const url = new URL(issuer);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return issuer;
  }
};

type ChallengeEnvelope = {
  challenge_id: string;
  public_key: {
    publicKey:
      | PublicKeyCredentialCreationOptions
      | PublicKeyCredentialRequestOptions;
  };
};

type InvitationRegistrationStart =
  | ChallengeEnvelope & { status: "register" }
  | { status: "resume" };

const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(`/api${path}`, {
    ...init,
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const payload = await response.json().catch(() => ({})) as Record<
    string,
    unknown
  >;
  if (!response.ok) {
    const message = typeof payload.message === "string"
      ? payload.message
      : typeof payload.detail === "string"
      ? payload.detail
      : `Authentication failed (${response.status})`;
    throw new UgoiteApiError({
      kind: typeof payload.kind === "string" ? payload.kind : "internal",
      message,
      code: typeof payload.code === "string" ? payload.code : undefined,
      status: response.status,
      detail: payload.detail,
      payload,
    });
  }
  return payload as T;
};

const decode = (value: string): ArrayBuffer => {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0))
    .buffer;
};

const encode = (value: ArrayBuffer): string => {
  const binary = String.fromCharCode(...new Uint8Array(value));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
};

const creationOptions = (
  options: PublicKeyCredentialCreationOptions,
): PublicKeyCredentialCreationOptions => ({
  ...options,
  challenge: decode(options.challenge as unknown as string),
  user: { ...options.user, id: decode(options.user.id as unknown as string) },
  excludeCredentials: options.excludeCredentials?.map((credential) => ({
    ...credential,
    id: decode(credential.id as unknown as string),
  })),
});

const requestOptions = (
  options: PublicKeyCredentialRequestOptions,
): PublicKeyCredentialRequestOptions => ({
  ...options,
  challenge: decode(options.challenge as unknown as string),
  allowCredentials: options.allowCredentials?.map((credential) => ({
    ...credential,
    id: decode(credential.id as unknown as string),
  })),
});

const passkeyCancelledError = (): UgoiteApiError =>
  new UgoiteApiError({
    kind: "cancelled",
    code: "PASSKEY_CANCELLED",
    operation: "auth.passkey",
    message: "",
  });

const isPasskeyCancellation = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  return "name" in error &&
    (error as { name?: unknown }).name === "NotAllowedError";
};

const serializeCredential = (
  credential: PublicKeyCredential,
): Record<string, unknown> => {
  const response = credential.response;
  if (response instanceof AuthenticatorAttestationResponse) {
    return {
      id: credential.id,
      rawId: encode(credential.rawId),
      type: credential.type,
      response: {
        attestationObject: encode(response.attestationObject),
        clientDataJSON: encode(response.clientDataJSON),
        transports: response.getTransports?.() ?? [],
      },
      clientExtensionResults: credential.getClientExtensionResults(),
    };
  }
  const assertion = response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: encode(credential.rawId),
    type: credential.type,
    response: {
      authenticatorData: encode(assertion.authenticatorData),
      clientDataJSON: encode(assertion.clientDataJSON),
      signature: encode(assertion.signature),
      userHandle: assertion.userHandle ? encode(assertion.userHandle) : null,
    },
    clientExtensionResults: credential.getClientExtensionResults(),
  };
};

const createPasskey = async (
  challenge: ChallengeEnvelope,
): Promise<Record<string, unknown>> => {
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: creationOptions(
        challenge.public_key.publicKey as PublicKeyCredentialCreationOptions,
      ),
    });
  } catch (error) {
    if (isPasskeyCancellation(error)) throw passkeyCancelledError();
    throw error;
  }
  if (!(credential instanceof PublicKeyCredential)) {
    throw passkeyCancelledError();
  }
  return serializeCredential(credential);
};

export const authApi = {
  async getSession(): Promise<AuthSessionState> {
    return await request<AuthSessionState>("/auth/session", { method: "GET" });
  },
  async listAudit(): Promise<NodeAuditEvent[]> {
    return await auditApi.listNode();
  },
  async getConfig(): Promise<AuthConfig> {
    const payload = await request<Record<string, unknown>>("/auth/config", {
      method: "GET",
    });
    return {
      status: payload.status as AuthConfig["status"],
      nodeId: String(payload.node_id),
      issuer: String(payload.issuer),
      rpId: String(payload.rp_id),
      passkey: payload.passkey === true,
      oidc: payload.oidc === true,
    };
  },
  async listOidcProviders(): Promise<OidcProvider[]> {
    return await request<OidcProvider[]>("/auth/oidc/providers", {
      method: "GET",
    });
  },
  async listOidcLinks(): Promise<OidcLink[]> {
    return await request<OidcLink[]>("/auth/oidc/links", { method: "GET" });
  },
  async unlinkOidc(methodId: string): Promise<void> {
    await request(`/auth/oidc/links/${encodeURIComponent(methodId)}`, {
      method: "DELETE",
    });
  },
  loginWithOidc(
    providerId: string,
    invitationToken?: string,
    nextPath?: string,
  ): void {
    if (nextPath) rememberPendingLoginPath(nextPath);
    else clearPendingLoginPath();
    const query = invitationToken
      ? `?invitation_token=${encodeURIComponent(invitationToken)}`
      : "";
    location.assign(
      `/api/auth/oidc/${encodeURIComponent(providerId)}/start${query}`,
    );
  },
  linkOidc(providerId: string): void {
    location.assign(`/api/auth/oidc/${encodeURIComponent(providerId)}/link`);
  },
  async loginWithPasskey(): Promise<void> {
    const challenge = await request<ChallengeEnvelope>("/auth/passkey/start", {
      method: "POST",
      body: "{}",
    });
    let credential: Credential | null;
    try {
      credential = await navigator.credentials.get({
        publicKey: requestOptions(
          challenge.public_key.publicKey as PublicKeyCredentialRequestOptions,
        ),
        mediation: "optional",
      });
    } catch (error) {
      if (isPasskeyCancellation(error)) throw passkeyCancelledError();
      throw error;
    }
    if (!(credential instanceof PublicKeyCredential)) {
      throw passkeyCancelledError();
    }
    await request("/auth/passkey/finish", {
      method: "POST",
      body: JSON.stringify({
        challenge_id: challenge.challenge_id,
        credential: serializeCredential(credential),
      }),
    });
  },
  /** Completes bootstrap; recovery_codes are displayed once as offline backup material. */
  async setup(
    setupSecret: string,
    displayName: string,
  ): Promise<{
    recovery_codes: string[];
    account: { account_id: string; display_name: string };
  }> {
    const challenge = await request<ChallengeEnvelope>("/auth/setup/start", {
      method: "POST",
      body: JSON.stringify({
        setup_secret: setupSecret,
        display_name: displayName,
      }),
    });
    const credential = await createPasskey(challenge);
    return await request("/auth/setup/finish", {
      method: "POST",
      body: JSON.stringify({
        setup_secret: setupSecret,
        challenge_id: challenge.challenge_id,
        credential,
      }),
    });
  },
  async registerInvitation(invitationToken: string): Promise<void> {
    const challenge = await request<InvitationRegistrationStart>(
      "/auth/invitations/start",
      {
        method: "POST",
        body: JSON.stringify({ invitation_token: invitationToken }),
      },
    );
    if (challenge.status === "resume") {
      await authApi.loginWithPasskey();
      await authApi.acceptInvitation(invitationToken);
      return;
    }
    const credential = await createPasskey(challenge);
    await request("/auth/invitations/finish", {
      method: "POST",
      body: JSON.stringify({
        invitation_token: invitationToken,
        challenge_id: challenge.challenge_id,
        credential,
      }),
    });
  },
  async acceptInvitation(invitationToken: string): Promise<void> {
    await protocolFetch(
      "auth.accept_invitation",
      {},
      { invitation_token: invitationToken },
    );
  },
  async listPasskeys(): Promise<PasskeySummary[]> {
    return await request<PasskeySummary[]>("/auth/passkeys", {
      method: "GET",
    });
  },
  async addPasskey(): Promise<void> {
    const challenge = await request<ChallengeEnvelope>("/auth/passkeys/start", {
      method: "POST",
      body: "{}",
    });
    const credential = await createPasskey(challenge);
    await request("/auth/passkeys/finish", {
      method: "POST",
      body: JSON.stringify({
        challenge_id: challenge.challenge_id,
        credential,
      }),
    });
  },
  async addBootstrapPasskey(): Promise<void> {
    const challenge = await request<ChallengeEnvelope>(
      "/auth/passkeys/bootstrap/start",
      { method: "POST", body: "{}" },
    );
    const credential = await createPasskey(challenge);
    await request("/auth/passkeys/bootstrap/finish", {
      method: "POST",
      body: JSON.stringify({
        challenge_id: challenge.challenge_id,
        credential,
      }),
    });
  },
  async revokePasskey(credentialId: string): Promise<void> {
    await request(`/auth/passkeys/${encodeURIComponent(credentialId)}`, {
      method: "DELETE",
    });
  },
  async listSessions(): Promise<BrowserSessionSummary[]> {
    return await protocolFetch<BrowserSessionSummary[]>("auth.list_sessions");
  },
  async revokeSession(sessionId: string): Promise<void> {
    await protocolFetch("auth.revoke_session", { session_id: sessionId });
  },
  async listDevices(): Promise<Array<Record<string, unknown>>> {
    return await request("/auth/devices", { method: "GET" });
  },
  async revokeDevice(credentialId: string): Promise<void> {
    await request(`/auth/devices/${encodeURIComponent(credentialId)}`, {
      method: "DELETE",
    });
  },
  async startTotpEnrollment(): Promise<{
    secret: string;
    otpauth_uri: string;
  }> {
    return await request("/auth/recovery/totp/start", {
      method: "POST",
      body: "{}",
    });
  },
  async finishTotpEnrollment(code: string): Promise<void> {
    await request("/auth/recovery/totp/finish", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  },
  async recoverPasskey(
    accountId: string,
    recoveryCode: string,
    totpCode: string,
  ): Promise<{
    account: { account_id: string; display_name: string };
    recovery_codes: string[];
  }> {
    const challenge = await request<ChallengeEnvelope>("/auth/recovery/start", {
      method: "POST",
      body: JSON.stringify({
        account_id: accountId,
        recovery_code: recoveryCode,
        totp_code: totpCode,
      }),
    });
    const credential = await createPasskey(challenge);
    return await request<{
      account: { account_id: string; display_name: string };
      recovery_codes: string[];
    }>(
      "/auth/recovery/finish",
      {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId,
          challenge_id: challenge.challenge_id,
          credential,
        }),
      },
    );
  },
  async recoverSpaceAccess(ownerApprovalToken: string): Promise<{
    account: { account_id: string; display_name: string };
    recovery_codes: string[];
    audit_status: "delivered" | "pending";
  }> {
    const challenge = await request<ChallengeEnvelope>(
      "/auth/recovery/owner/start",
      {
        method: "POST",
        body: JSON.stringify({ owner_approval_token: ownerApprovalToken }),
      },
    );
    const credential = await createPasskey(challenge);
    return await request("/auth/recovery/owner/finish", {
      method: "POST",
      body: JSON.stringify({
        challenge_id: challenge.challenge_id,
        credential,
      }),
    });
  },
  async clearSession(): Promise<void> {
    await request("/auth/session", { method: "DELETE" });
  },
};
import { protocolFetch } from "./ugoite-client/protocol";
