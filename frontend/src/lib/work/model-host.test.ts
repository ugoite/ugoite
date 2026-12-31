import { describe, expect, it, vi } from "vitest";
import {
  PiAiModelHost,
  type PiAssistantMessageLike,
  type PiLoader,
  type PiModelsLike,
  validateModelEndpoint,
  type WorkModelProfile,
} from "./model-host";
import type { PiCatalogModel } from "./model-catalog";

const FAKE_MODELS: PiCatalogModel[] = [
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 mini",
    api: "openai-responses",
    reasoning: true,
    maxTokens: 128000,
    contextWindow: 400000,
  },
  {
    id: "gpt-4.1",
    name: "GPT-4.1",
    api: "openai-responses",
    reasoning: false,
    maxTokens: 32768,
    contextWindow: 1047576,
  },
];

const readyMessage = (
  overrides: Partial<PiAssistantMessageLike> = {},
): PiAssistantMessageLike => ({
  role: "assistant",
  content: [
    { type: "text", text: "done" },
    {
      type: "toolCall",
      id: "call-1",
      name: "entry.query",
      arguments: { query: { scope: { kind: "all" } } },
    },
  ],
  stopReason: "toolUse",
  ...overrides,
});

type Captured = {
  model: unknown;
  context: unknown;
  options: Record<string, unknown>;
  payload: Record<string, unknown> | undefined;
};

const fakePi = (
  final: PiAssistantMessageLike | (() => PiAssistantMessageLike),
  payload: Record<string, unknown> = {
    model: "gpt-5.4-mini",
    reasoning: { effort: "medium" },
    include: ["reasoning.encrypted_content"],
  },
) => {
  const captured: Captured[] = [];
  const models: PiModelsLike = {
    setProvider: vi.fn(),
    getModels: () => FAKE_MODELS,
    streamSimple: (model, context, options) => {
      const opts = (options ?? {}) as Record<string, unknown>;
      const onPayload = opts.onPayload as
        | ((payload: unknown) => unknown)
        | undefined;
      const outgoing = onPayload?.({ ...payload }) as
        | Record<string, unknown>
        | undefined;
      captured.push({
        model,
        context,
        options: opts,
        payload: outgoing,
      });
      const message = typeof final === "function" ? final() : final;
      return { result: async () => message };
    },
  };
  const loader: PiLoader = async () => ({
    createModels: () => models,
    openaiProvider: () => ({}),
    getSupportedThinkingLevels: (model) =>
      model.reasoning ? ["off", "low", "medium", "high"] : [],
  });
  return { loader, captured, models };
};

const profile: WorkModelProfile = {
  providerId: "openai",
  modelId: "gpt-5.4-mini",
  supportsVerbosity: true,
};

describe("validateModelEndpoint", () => {
  it("requires https without credentials, query, or fragment", () => {
    expect(validateModelEndpoint(undefined).href).toBe(
      "https://api.openai.com/v1",
    );
    expect(() => validateModelEndpoint("http://api.openai.com/v1")).toThrow(
      /https/,
    );
    expect(() => validateModelEndpoint("https://user:secret@api.openai.com/v1"))
      .toThrow(/credentials/);
    expect(() => validateModelEndpoint("https://api.openai.com/v1?x=1"))
      .toThrow(/query/);
    expect(() => validateModelEndpoint("https://api.openai.com/v1#frag"))
      .toThrow(/query/);
    expect(() => validateModelEndpoint("not a url")).toThrow(/invalid/);
  });
});

describe("PiAiModelHost.completeTurn", () => {
  it("omits reasoning on the default effort and forces store/parallel off", async () => {
    const { loader, captured } = fakePi(readyMessage());
    const host = new PiAiModelHost({ piLoader: loader });
    const keepContinuation = vi.fn();

    const result = await host.completeTurn(
      profile,
      {},
      { messages: [{ role: "user", content: "hi" }] },
      { apiKey: "sk-test", keepContinuation },
    );

    expect(result.state).toBe("ready");
    if (result.state === "ready") {
      expect(result.text).toBe("done");
      expect(result.calls).toEqual([{
        id: "call-1",
        name: "entry.query",
        args: { query: { scope: { kind: "all" } } },
      }]);
    }
    expect(keepContinuation).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0].options.reasoning).toBeUndefined();
    expect(captured[0].options.maxTokens).toBeUndefined();
    expect(captured[0].options.transport).toBe("sse");
    expect(captured[0].options.cacheRetention).toBe("none");
    expect(captured[0].options.maxRetries).toBe(0);
    expect(captured[0].payload?.store).toBe(false);
    expect(captured[0].payload?.parallel_tool_calls).toBe(false);
    expect(captured[0].payload?.reasoning).toBeUndefined();
    expect(captured[0].payload?.include).toBeUndefined();
    expect(
      (captured[0].model as { baseUrl?: string }).baseUrl,
    ).toBe("https://api.openai.com/v1");
  });

  it("sends an explicit effort through as pi reasoning (off included)", async () => {
    const { loader, captured } = fakePi(readyMessage());
    const host = new PiAiModelHost({ piLoader: loader });

    await host.completeTurn(
      profile,
      { effort: "high" },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(captured[0].options.reasoning).toBe("high");
    expect(captured[0].payload?.reasoning).toEqual({ effort: "medium" });

    await host.completeTurn(
      profile,
      { effort: "off" },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(captured[1].options.reasoning).toBe("off");
  });

  it("applies maxTokens and fails closed when the payload drops it", async () => {
    const applied = fakePi(readyMessage(), {
      model: "gpt-5.4-mini",
      max_output_tokens: 4096,
    });
    const host = new PiAiModelHost({ piLoader: applied.loader });
    const ok = await host.completeTurn(
      profile,
      { maxOutputTokens: 4096 },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(ok.state).toBe("ready");
    expect(applied.captured[0].options.maxTokens).toBe(4096);

    const dropped = fakePi(readyMessage(), { model: "gpt-5.4-mini" });
    const failingHost = new PiAiModelHost({ piLoader: dropped.loader });
    const failed = await failingHost.completeTurn(
      profile,
      { maxOutputTokens: 4096 },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(failed.state).toBe("provider_error");
    if (failed.state === "provider_error") {
      expect(failed.message).toMatch(/did not apply maxOutputTokens/);
    }
  });

  it("maps typed verbosity only when the profile allows it", async () => {
    const { loader, captured } = fakePi(readyMessage());
    const host = new PiAiModelHost({ piLoader: loader });

    await host.completeTurn(
      profile,
      { providerOptions: { verbosity: "low" } },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(captured[0].payload?.text).toEqual({ verbosity: "low" });

    await host.completeTurn(
      { ...profile, supportsVerbosity: false },
      { providerOptions: { verbosity: "low" } },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(captured[1].payload?.text).toBeUndefined();
  });

  it("rejects protected providerOptions before streaming", async () => {
    const { loader, captured } = fakePi(readyMessage());
    const host = new PiAiModelHost({ piLoader: loader });
    const result = await host.completeTurn(
      profile,
      { providerOptions: { store: true } },
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(result.state).toBe("provider_error");
    expect(captured).toHaveLength(0);
  });

  it("validates key, catalog membership, endpoint, and the Responses token floor", async () => {
    const { loader, captured } = fakePi(readyMessage());
    const host = new PiAiModelHost({ piLoader: loader });

    expect(
      (await host.completeTurn(profile, {}, { messages: [] }, {
        apiKey: "  ",
      })).state,
    ).toBe("provider_error");
    expect(
      (await host.completeTurn(
        { ...profile, modelId: "nope" },
        {},
        { messages: [] },
        { apiKey: "sk-test" },
      )).state,
    ).toBe("provider_error");
    expect(
      (await host.completeTurn(
        { ...profile, availableIds: ["gpt-4.1"] },
        {},
        { messages: [] },
        { apiKey: "sk-test" },
      )).state,
    ).toBe("provider_error");
    expect(
      (await host.completeTurn(
        { ...profile, baseUrl: "http://api.openai.com/v1" },
        {},
        { messages: [] },
        { apiKey: "sk-test" },
      )).state,
    ).toBe("provider_error");
    expect(
      (await host.completeTurn(
        profile,
        { maxOutputTokens: 8 },
        { messages: [] },
        { apiKey: "sk-test" },
      )).state,
    ).toBe("provider_error");
    expect(captured).toHaveLength(0);
  });

  it("maps stop reasons and duplicate tool call ids", async () => {
    const lengthHost = new PiAiModelHost({
      piLoader: fakePi(readyMessage({ stopReason: "length", content: [] }))
        .loader,
    });
    expect(
      (await lengthHost.completeTurn(profile, {}, { messages: [] }, {
        apiKey: "sk-test",
      })).state,
    ).toBe("incomplete");

    const abortedHost = new PiAiModelHost({
      piLoader: fakePi(readyMessage({ stopReason: "aborted", content: [] }))
        .loader,
    });
    expect(
      (await abortedHost.completeTurn(profile, {}, { messages: [] }, {
        apiKey: "sk-test",
      })).state,
    ).toBe("stopped");

    const dupHost = new PiAiModelHost({
      piLoader: fakePi(readyMessage({
        content: [
          { type: "toolCall", id: "x", name: "a", arguments: {} },
          { type: "toolCall", id: "x", name: "b", arguments: {} },
        ],
      })).loader,
    });
    expect(
      (await dupHost.completeTurn(profile, {}, { messages: [] }, {
        apiKey: "sk-test",
      })).state,
    ).toBe("invalid_tool_calls");
  });

  it("consumes async-iterable pi streams", async () => {
    const message = readyMessage();
    const models: PiModelsLike = {
      setProvider: () => {},
      getModels: () => FAKE_MODELS,
      streamSimple: () =>
        (async function* () {
          yield { type: "start" };
          yield { type: "done", message };
        })(),
    };
    const host = new PiAiModelHost({
      piLoader: async () => ({
        createModels: () => models,
        openaiProvider: () => ({}),
        getSupportedThinkingLevels: () => [],
      }),
    });
    const result = await host.completeTurn(
      profile,
      {},
      { messages: [] },
      { apiKey: "sk-test" },
    );
    expect(result.state).toBe("ready");
  });
});
