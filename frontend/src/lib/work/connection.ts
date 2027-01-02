/**
 * Work connection readiness policy shared by every Work entry point.
 *
 * A request may run only in the `ready` state: settings loaded, feature
 * enabled, a profile selected, a session credential present, and a probe
 * result bound to the same account and profile generation. Presence of a
 * credential or a readable model catalog never implies readiness on its
 * own; a key can also stop working after a successful probe, so execution
 * errors stay typed (`connectionError`) and surface through the same
 * states. Credential objects live in a separate session-only host; no key
 * appears in this module.
 */

export type ConnectionProbeKind = "checking" | "ok" | "error";

export type ConnectionProbe = {
  accountId: string;
  generation: number;
  id: string;
  kind: ConnectionProbeKind;
  reason?: string;
};

export type ConnectionInput = {
  policyLoaded: boolean;
  policyError?: boolean;
  enabled?: boolean | null;
  accountId: string;
  profileId?: string;
  credentialPresent: boolean;
  generation: number;
  probeId?: string;
  probe?: ConnectionProbe;
};

export type ConnectionAvailability =
  | { kind: "error"; reason: string }
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "unconfigured"; reason: string }
  | { kind: "checking" }
  | { kind: "ready"; profileId: string; generation: number };

export type ConnectionLease = {
  accountId: string;
  profileId: string;
  generation: number;
};

export function availability(
  input: ConnectionInput,
): ConnectionAvailability {
  if (input.policyError) {
    return { kind: "error", reason: "settings_unavailable" };
  }
  if (!input.policyLoaded) return { kind: "loading" };
  if ((input.enabled ?? true) === false) return { kind: "off" };
  if (!input.profileId) {
    return { kind: "unconfigured", reason: "missing_profile" };
  }
  if (!input.credentialPresent) {
    return { kind: "unconfigured", reason: "missing_credential" };
  }
  const probe = input.probe;
  if (
    !probe || probe.accountId !== input.accountId ||
    probe.generation !== input.generation ||
    probe.id !== input.probeId
  ) {
    return { kind: "unconfigured", reason: "unverified" };
  }
  if (probe.kind === "checking") return { kind: "checking" };
  if (probe.kind === "error") {
    return { kind: "error", reason: probe.reason ?? "provider" };
  }
  return {
    kind: "ready",
    profileId: input.profileId,
    generation: input.generation,
  };
}

/** A proof is bound to the local profile generation and active account. */
export function acceptProbe(
  input: ConnectionInput,
  result: ConnectionProbe,
): ConnectionInput {
  if (
    result.generation !== input.generation || result.id !== input.probeId ||
    result.accountId !== input.accountId || !input.credentialPresent ||
    input.enabled === false
  ) {
    return input;
  }
  return { ...input, probe: result };
}

export function canDispatch(
  input: ConnectionInput,
  lease: ConnectionLease,
): boolean {
  const state = availability(input);
  return state.kind === "ready" && input.accountId === lease.accountId &&
    state.profileId === lease.profileId &&
    state.generation === lease.generation;
}

export function changeProfile(
  input: ConnectionInput,
  nextProfileId: string | undefined,
): ConnectionInput {
  return {
    ...input,
    profileId: nextProfileId,
    credentialPresent: false,
    probe: undefined,
    probeId: undefined,
    generation: input.generation + 1,
  };
}

export function changeEnabled(
  input: ConnectionInput,
  enabled: boolean,
): ConnectionInput {
  if ((input.enabled ?? true) === enabled) return input;
  return {
    ...input,
    enabled,
    generation: input.generation + 1,
    probe: undefined,
    probeId: undefined,
  };
}

/** Bounded provider diagnostics: status (or a network failure) to a reason. */
export function connectionError(
  status: number,
  networkFailure = false,
): string {
  if (networkFailure) return "network";
  if (status === 401 || status === 403) return "authentication";
  if (status === 404) return "endpoint_or_model";
  if (status === 429) return "limited";
  if (status >= 500) return "provider";
  return "incompatible";
}

export const DEFAULT_WORK_BASE_URL = "https://api.openai.com/v1";
export const WORK_PROFILE_ID = "personal";
export const OPENAI_API_KEYS_URL = "https://platform.openai.com/api-keys";

/**
 * Validate a model base URL the same way the server validates a saved
 * profile: https (http only for loopback), no credentials, query, or
 * fragment. Returns the normalized URL (no trailing slash) or undefined.
 */
export function validateBaseUrl(raw: string): string | undefined {
  const url = raw.trim();
  const schemeEnd = url.indexOf("://");
  if (schemeEnd <= 0) return undefined;
  const scheme = url.slice(0, schemeEnd);
  const rest = url.slice(schemeEnd + 3);
  const authority = rest.split("/")[0] ?? "";
  if (
    !authority || rest.includes("@") || rest.includes("?") || rest.includes("#")
  ) {
    return undefined;
  }
  const bareHost = authority.startsWith("[")
    ? authority.slice(1, authority.indexOf("]"))
    : authority.split(":")[0] ?? "";
  const isLoopback = bareHost === "localhost" || bareHost === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(bareHost);
  if (scheme !== "https" && !(scheme === "http" && isLoopback)) {
    return undefined;
  }
  return url.replace(/\/+$/, "");
}

export type ProbeOutcome = { ok: true } | { ok: false; reason: string };

type ProbeFetch = typeof fetch;

/**
 * Probe a model connection with a fixed short Responses request. Sends no
 * Knowledge and no tool definitions. When the endpoint publishes a model
 * list and the selected model is absent, that is reported before spending
 * a completion.
 */
export async function probeConnection(
  args: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    fetchFn?: ProbeFetch;
  },
): Promise<ProbeOutcome> {
  const doFetch = args.fetchFn ?? fetch;
  const headers = {
    Authorization: `Bearer ${args.apiKey}`,
    "Content-Type": "application/json",
  };
  try {
    const modelsResponse = await doFetch(`${args.baseUrl}/models`, {
      headers,
    });
    if (modelsResponse.ok) {
      const listed = await modelsResponse.json().catch(() => undefined) as
        | { data?: Array<{ id?: string }> }
        | undefined;
      const ids = listed?.data?.map((model) => model.id).filter(Boolean) ?? [];
      if (ids.length > 0 && !ids.includes(args.modelId)) {
        return { ok: false, reason: "endpoint_or_model" };
      }
    }
  } catch {
    // A failed model listing is not decisive; the Responses probe below
    // classifies the actual failure.
  }
  let response: Response;
  try {
    response = await doFetch(`${args.baseUrl}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: args.modelId,
        input: "ping",
        max_output_tokens: 16,
        store: false,
      }),
    });
  } catch {
    return { ok: false, reason: connectionError(0, true) };
  }
  if (!response.ok) {
    return { ok: false, reason: connectionError(response.status) };
  }
  const body = await response.json().catch(() => undefined) as
    | { status?: string }
    | undefined;
  if (!body || (body.status !== undefined && body.status !== "completed")) {
    return { ok: false, reason: "incompatible" };
  }
  return { ok: true };
}
