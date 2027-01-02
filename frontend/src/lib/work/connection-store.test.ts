import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/lib/ugoite-client", () => ({
  preferencesApi: { getMe: vi.fn(), patchMe: vi.fn() },
}));
vi.mock("~/lib/preferences-store", () => ({
  patchPortablePreferences: vi.fn(async () => ({})),
}));

import { preferencesApi } from "~/lib/ugoite-client";
import {
  resetWorkConnectionState,
  saveWorkConnectionProfile,
  workConnectionApiKey,
  workConnectionLease,
  workConnectionState,
} from "./connection-store";

const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const target = String(url);
  if (target.endsWith("/models")) {
    return new Response(
      JSON.stringify({ data: [{ id: "m1" }, { id: "m2" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (target.endsWith("/responses") && init?.method === "POST") {
    return new Response(JSON.stringify({ status: "completed" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

describe("work connection store", () => {
  beforeEach(() => {
    resetWorkConnectionState();
    vi.mocked(preferencesApi.patchMe).mockImplementation(
      async (patch) =>
        ({
          selected_space_id: null,
          locale: null,
          work_enabled: true,
          work_profile: patch.work_profile ?? null,
        }) as never,
    );
    vi.stubGlobal("fetch", okFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("re-saving with the same session key re-verifies instead of sticking unverified", async () => {
    const first = await saveWorkConnectionProfile(
      { baseUrl: "https://api.openai.com/v1", modelId: "m1" },
      "same-key",
    );
    expect(first.ok).toBe(true);
    expect(workConnectionState().kind).toBe("ready");

    const second = await saveWorkConnectionProfile(
      { baseUrl: "https://api.openai.com/v1", modelId: "m2" },
      "same-key",
    );
    expect(second.ok).toBe(true);
    expect(workConnectionState().kind).toBe("ready");
    expect(workConnectionLease()).toBeDefined();
  });

  it("reset revokes the session key, lease, and readiness", async () => {
    const saved = await saveWorkConnectionProfile(
      { baseUrl: "https://api.openai.com/v1", modelId: "m1" },
      "key-1",
    );
    expect(saved.ok).toBe(true);
    expect(workConnectionState().kind).toBe("ready");

    resetWorkConnectionState();
    expect(workConnectionApiKey()).toBeUndefined();
    expect(workConnectionLease()).toBeUndefined();
    expect(workConnectionState().kind).toBe("loading");
  });
});
