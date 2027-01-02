import { describe, expect, it } from "vitest";
import {
  acceptProbe,
  availability,
  canDispatch,
  changeEnabled,
  changeProfile,
  connectionError,
  type ConnectionInput,
  probeConnection,
  validateBaseUrl,
} from "./connection";

const blank: ConnectionInput = {
  policyLoaded: true,
  accountId: "a",
  credentialPresent: false,
  generation: 1,
};
const configured: ConnectionInput = {
  ...blank,
  profileId: "personal",
  credentialPresent: true,
  probeId: "probe-1",
};
const staged = (
  data: ConnectionInput,
  kind: "checking" | "ok" | "error",
  reason?: string,
) => ({
  accountId: data.accountId,
  generation: data.generation,
  id: data.probeId ?? "",
  kind,
  reason,
});

describe("work connection readiness", () => {
  it("fresh setup has an error before any Work authorization", () => {
    expect(availability(blank)).toEqual({
      kind: "unconfigured",
      reason: "missing_profile",
    });
    expect(availability({ ...blank, policyLoaded: false }).kind).toBe(
      "loading",
    );
    expect(availability({ ...blank, policyError: true })).toEqual({
      kind: "error",
      reason: "settings_unavailable",
    });
    expect(availability({ ...blank, enabled: false }).kind).toBe("off");
    // Unset enabled means on.
    expect(availability({ ...blank, enabled: null }).kind).toBe("unconfigured");
  });

  it("metadata and presence of a credential do not imply readiness", () => {
    expect(availability(configured)).toEqual({
      kind: "unconfigured",
      reason: "unverified",
    });
    expect(
      availability({ ...configured, credentialPresent: false }),
    ).toEqual({ kind: "unconfigured", reason: "missing_credential" });
    expect(
      availability(acceptProbe(configured, staged(configured, "checking")))
        .kind,
    ).toBe("checking");
    expect(
      availability(
        acceptProbe(configured, staged(configured, "error", "authentication")),
      ),
    ).toEqual({ kind: "error", reason: "authentication" });
  });

  it("late probe cannot resurrect an old account or configuration", () => {
    const proof = staged(configured, "ok");
    const next = changeProfile(configured, "new");
    expect(acceptProbe(next, proof)).toBe(next);
    const retried = { ...configured, probeId: "probe-2" };
    expect(acceptProbe(retried, proof)).toBe(retried);
    const switched = { ...configured, accountId: "b" };
    expect(acceptProbe(switched, proof)).toBe(switched);
  });

  it("a probe from another account never becomes ready here", () => {
    const foreign = {
      ...configured,
      probe: {
        accountId: "other",
        generation: 1,
        id: "probe-1",
        kind: "ok" as const,
      },
    };
    expect(availability(foreign)).toEqual({
      kind: "unconfigured",
      reason: "unverified",
    });
  });

  it("turn-off, removal and changing profile invalidate a signed-in lease", () => {
    const ready = acceptProbe(configured, staged(configured, "ok"));
    const lease = { accountId: "a", profileId: "personal", generation: 1 };
    expect(canDispatch(ready, lease)).toBe(true);
    const off = changeEnabled(ready, false);
    expect(canDispatch(off, lease)).toBe(false);
    expect(canDispatch(changeProfile(ready, undefined), lease)).toBe(false);
    expect(canDispatch(changeEnabled(off, true), lease)).toBe(false);
  });

  it("maps bounded provider diagnostics", () => {
    expect(connectionError(0, true)).toBe("network");
    expect(connectionError(401)).toBe("authentication");
    expect(connectionError(403)).toBe("authentication");
    expect(connectionError(404)).toBe("endpoint_or_model");
    expect(connectionError(429)).toBe("limited");
    expect(connectionError(503)).toBe("provider");
    expect(connectionError(418)).toBe("incompatible");
  });

  it("validates base URLs like the saved-profile rule", () => {
    expect(validateBaseUrl("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1",
    );
    expect(validateBaseUrl("http://127.0.0.1:11434/v1")).toBe(
      "http://127.0.0.1:11434/v1",
    );
    expect(validateBaseUrl("http://api.openai.com/v1")).toBeUndefined();
    expect(validateBaseUrl("https://user:pw@api.openai.com/v1"))
      .toBeUndefined();
    expect(validateBaseUrl("https://api.openai.com/v1?x=1")).toBeUndefined();
    expect(validateBaseUrl("api.openai.com/v1")).toBeUndefined();
  });

  it("probe reports a missing model before spending a completion", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ data: [{ id: "other" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const outcome = await probeConnection({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "fixture",
      modelId: "gpt-5.4-mini",
      fetchFn,
    });
    expect(outcome).toEqual({ ok: false, reason: "endpoint_or_model" });
    expect(calls).toHaveLength(1);
  });

  it("probe classifies authentication failures from the Responses call", async () => {
    const fetchFn =
      (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response("{}", { status: 401 });
        }
        return new Response(JSON.stringify({ data: [{ id: "m" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
    const outcome = await probeConnection({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "fixture",
      modelId: "m",
      fetchFn,
    });
    expect(outcome).toEqual({ ok: false, reason: "authentication" });
  });
});
