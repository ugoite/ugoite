import {
  catalogFromPiModels,
  OPENAI_PROVIDER_ID,
  OPENAI_RESPONSES_MIN_OUTPUT_TOKENS,
  type PiCatalogModel,
  validateModelSettings,
} from "./model-catalog";
import type { ModelSettingsInput, WorkMessage } from "./types";

/**
 * pi-ai adapter for one Work model turn.
 *
 * Semantics port the reference OpenAI Responses adapter: the provider
 * catalog decides capabilities, an explicit effort is the only effort
 * sent, payloads are forced to `store:false` /
 * `parallel_tool_calls:false`, typed verbosity is the only extra
 * provider option that may be applied, and a requested output cap
 * must be visible on the outgoing payload or the turn fails closed.
 * Final assistant messages are kept in adapter memory only (for
 * transcript replay) and are never logged or persisted.
 */

export type WorkModelProfile = {
  providerId?: string;
  modelId: string;
  baseUrl?: string;
  availableIds?: readonly string[];
  supportsVerbosity?: boolean;
};

export type WorkModelToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type WorkModelContext = {
  messages: WorkMessage[];
  tools?: WorkModelToolDef[];
};

export type WorkModelTurnHost = {
  apiKey: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  keepContinuation?: (finalMessage: unknown) => void;
};

export type WorkModelCallResult = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

export type WorkModelTurnResult =
  | {
    state: "ready";
    text: string;
    calls: WorkModelCallResult[];
    message?: unknown;
  }
  | {
    state: "stopped" | "incomplete" | "provider_error" | "invalid_tool_calls";
    message?: string;
  };

/** Structural subset of a pi-ai assistant message consumed here. */
export type PiAssistantMessageLike = {
  content?: Array<{
    type?: string;
    text?: string;
    id?: string;
    name?: string;
    arguments?: unknown;
  }>;
  stopReason?: string;
  errorMessage?: string;
  [key: string]: unknown;
};

export type PiEventStreamLike =
  | { result: () => Promise<PiAssistantMessageLike> }
  | AsyncIterable<unknown>
  | PiAssistantMessageLike
  | Promise<PiAssistantMessageLike>;

export type PiModelsLike = {
  setProvider: (provider: unknown) => void;
  streamSimple: (
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ) => PiEventStreamLike;
  getModels?: (providerId?: string) => readonly PiCatalogModel[];
  getModel?: (
    providerId: string,
    modelId: string,
  ) => PiCatalogModel | undefined;
};

export type PiModuleLike = {
  createModels?: () => PiModelsLike;
  streamSimple?: PiModelsLike["streamSimple"];
  getSupportedThinkingLevels?: (model: PiCatalogModel) => readonly string[];
  openaiProvider?: () => unknown;
  getModels?: (providerId?: string) => readonly PiCatalogModel[];
};

/** Injectable pi-ai loader so tests can substitute a capturing fake. */
export type PiLoader = () => Promise<PiModuleLike>;

const DEFAULT_ENDPOINT = "https://api.openai.com/v1";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const boundMessage = (value: string): string =>
  value.length > 500 ? `${value.slice(0, 500)}…` : value;

/**
 * Validate a model endpoint: https only, no embedded credentials, query,
 * or fragment. Returns the normalized URL or throws a bounded error.
 */
export const validateModelEndpoint = (
  baseUrl: string | undefined,
): URL => {
  const raw = baseUrl?.trim() ? baseUrl.trim() : DEFAULT_ENDPOINT;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid model endpoint: ${boundMessage(raw)}`);
  }
  if (url.protocol !== "https:") {
    throw new Error("model endpoint must use https");
  }
  if (url.username || url.password) {
    throw new Error("model endpoint must not contain credentials");
  }
  if (url.search || url.hash) {
    throw new Error("model endpoint must not contain a query or fragment");
  }
  return url;
};

const defaultPiLoader: PiLoader = async () => {
  if (typeof window === "undefined") {
    throw new Error("model host is only available in the browser");
  }
  const pi = await import("@earendil-works/pi-ai");
  const { openaiProvider } = await import(
    "@earendil-works/pi-ai/providers/openai"
  );
  return {
    ...(pi as unknown as PiModuleLike),
    openaiProvider: openaiProvider as () => unknown,
  };
};

type LoadedPi = {
  pi: PiModuleLike;
  models: PiModelsLike;
};

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const errorState = (
  state: "provider_error" | "stopped" | "incomplete" | "invalid_tool_calls",
  message?: string,
): WorkModelTurnResult => ({ state, message });

const resolveStream = async (
  stream: PiEventStreamLike,
): Promise<PiAssistantMessageLike> => {
  const resolved = await stream;
  if (resolved && typeof resolved === "object") {
    const candidate = resolved as {
      result?: unknown;
      content?: unknown;
      [Symbol.asyncIterator]?: unknown;
    };
    if (typeof candidate.result === "function") {
      return await (candidate.result as () => Promise<
        PiAssistantMessageLike
      >)();
    }
    if (
      typeof candidate.content === "undefined" &&
      typeof candidate[Symbol.asyncIterator] === "function"
    ) {
      let last: PiAssistantMessageLike | undefined;
      for await (const event of resolved as AsyncIterable<unknown>) {
        if (isRecord(event)) {
          const message = event.message ?? event.partial;
          if (isRecord(message)) last = message as PiAssistantMessageLike;
        }
      }
      if (last) return last;
    }
  }
  return resolved as PiAssistantMessageLike;
};

export class PiAiModelHost {
  private readonly piLoader: PiLoader;
  private loaded: Promise<LoadedPi> | undefined;
  /** Final assistant messages by contained tool-call id (memory only). */
  private readonly assistantByCallId = new Map<
    string,
    PiAssistantMessageLike
  >();
  private continuation: PiAssistantMessageLike | undefined;

  constructor(options: { piLoader?: PiLoader } = {}) {
    this.piLoader = options.piLoader ?? defaultPiLoader;
  }

  /** The last ready final message kept in memory, if any. */
  lastContinuation(): PiAssistantMessageLike | undefined {
    return this.continuation;
  }

  private load(): Promise<LoadedPi> {
    this.loaded ??= (async () => {
      const pi = await this.piLoader();
      if (pi.createModels) {
        const models = pi.createModels();
        if (pi.openaiProvider) models.setProvider(pi.openaiProvider());
        return { pi, models };
      }
      if (pi.streamSimple) {
        const streamSimple = pi.streamSimple;
        const models: PiModelsLike = {
          setProvider: () => {},
          streamSimple,
          getModels: (providerId) => pi.getModels?.(providerId) ?? [],
        };
        return { pi, models };
      }
      throw new Error("pi-ai module does not expose a streaming entry point");
    })();
    return this.loaded;
  }

  async completeTurn(
    profile: WorkModelProfile,
    settings: ModelSettingsInput,
    context: WorkModelContext,
    host: WorkModelTurnHost,
  ): Promise<WorkModelTurnResult> {
    if (!host.apiKey?.trim()) {
      return errorState("provider_error", "model API key is required");
    }
    let endpoint: URL;
    try {
      endpoint = validateModelEndpoint(profile.baseUrl);
    } catch (error) {
      return errorState(
        "provider_error",
        error instanceof Error ? error.message : String(error),
      );
    }

    let loaded: LoadedPi;
    try {
      loaded = await this.load();
    } catch (error) {
      this.loaded = undefined;
      return errorState(
        "provider_error",
        boundMessage(error instanceof Error ? error.message : String(error)),
      );
    }
    const { pi, models } = loaded;
    const providerId = profile.providerId ?? OPENAI_PROVIDER_ID;

    const rawModel = findModel(models, providerId, profile.modelId);
    if (!rawModel) {
      return errorState(
        "provider_error",
        `unknown model ${profile.modelId} for provider ${providerId}`,
      );
    }
    if (
      profile.availableIds !== undefined &&
      !profile.availableIds.includes(profile.modelId)
    ) {
      return errorState(
        "provider_error",
        `model ${profile.modelId} is not in the allowed catalog`,
      );
    }

    const getLevels = pi.getSupportedThinkingLevels ?? (() => []);
    const descriptor = catalogFromPiModels([rawModel], getLevels)[0];
    const providerMin = descriptor.api === "openai-responses"
      ? OPENAI_RESPONSES_MIN_OUTPUT_TOKENS
      : 1;
    try {
      validateModelSettings(descriptor, settings, providerMin);
    } catch (error) {
      return errorState(
        "provider_error",
        error instanceof Error ? error.message : String(error),
      );
    }

    const explicitEffort = settings.effort !== undefined &&
      settings.effort !== "default";
    const maxOutputTokens = settings.maxOutputTokens;
    const verbosity = settings.providerOptions?.verbosity;

    const options: Record<string, unknown> = {
      apiKey: host.apiKey,
      signal: host.signal,
      fetch: host.fetch,
      transport: "sse",
      cacheRetention: "none",
      maxRetries: 0,
      onPayload: (payload: unknown) => {
        if (!isRecord(payload)) return payload;
        const outgoing: Record<string, unknown> = {
          ...payload,
          store: false,
          parallel_tool_calls: false,
        };
        if (!explicitEffort) {
          delete outgoing.reasoning;
          delete outgoing.include;
        }
        if (typeof verbosity === "string" && profile.supportsVerbosity) {
          const text = isRecord(outgoing.text) ? outgoing.text : {};
          outgoing.text = { ...text, verbosity };
        }
        if (
          maxOutputTokens !== undefined &&
          outgoing.max_output_tokens !== maxOutputTokens
        ) {
          throw new Error(
            `model provider did not apply maxOutputTokens ${maxOutputTokens}`,
          );
        }
        return outgoing;
      },
    };
    if (explicitEffort) options.reasoning = settings.effort;
    if (maxOutputTokens !== undefined) options.maxTokens = maxOutputTokens;

    const piContext = convertContext(context, {
      api: descriptor.api,
      providerId,
      modelId: profile.modelId,
    }, (toolCallId) => this.assistantByCallId.get(toolCallId));

    let final: PiAssistantMessageLike;
    try {
      const stream = models.streamSimple(
        { ...rawModel, baseUrl: endpoint.href },
        piContext,
        options,
      );
      final = await resolveStream(stream);
    } catch (error) {
      if (host.signal?.aborted || isAbortError(error)) {
        return errorState("stopped");
      }
      return errorState(
        "provider_error",
        boundMessage(error instanceof Error ? error.message : String(error)),
      );
    }
    return this.mapFinal(final, host);
  }

  private mapFinal(
    final: PiAssistantMessageLike,
    host: WorkModelTurnHost,
  ): WorkModelTurnResult {
    if (!isRecord(final) || !Array.isArray(final.content)) {
      return errorState("provider_error", "model provider returned no message");
    }
    switch (final.stopReason) {
      case "aborted":
        return errorState("stopped");
      case "length":
        return errorState(
          "incomplete",
          final.errorMessage ?? "model output reached the output limit",
        );
      case "error":
        return errorState(
          "provider_error",
          final.errorMessage ?? "model provider returned an error",
        );
      case "deferred":
        return errorState(
          "provider_error",
          "deferred model responses are not supported by the browser Work host",
        );
      case undefined:
      case "stop":
      case "toolUse":
      case "pending":
        break;
      default:
        return errorState(
          "provider_error",
          `model provider returned unexpected stop reason ${
            String(final.stopReason)
          }`,
        );
    }

    const textParts: string[] = [];
    const calls: WorkModelCallResult[] = [];
    const seenIds = new Set<string>();
    for (const block of final.content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "toolCall") {
        const id = typeof block.id === "string" ? block.id : "";
        const name = typeof block.name === "string" ? block.name : "";
        if (!id || !name || seenIds.has(id)) {
          return errorState(
            "invalid_tool_calls",
            !id || !name
              ? "model tool call is missing an id or name"
              : `duplicate model tool call id ${id}`,
          );
        }
        seenIds.add(id);
        const args = parseArguments(block.arguments);
        if (args === undefined) {
          return errorState(
            "invalid_tool_calls",
            `model tool call ${name} has invalid arguments`,
          );
        }
        calls.push({ id, name, args });
      }
    }

    this.continuation = final;
    for (const call of calls) this.assistantByCallId.set(call.id, final);
    host.keepContinuation?.(final);
    return { state: "ready", text: textParts.join(""), calls, message: final };
  }
}

const findModel = (
  models: PiModelsLike,
  providerId: string,
  modelId: string,
): PiCatalogModel | undefined => {
  const byId = models.getModel?.(providerId, modelId);
  if (byId) return byId;
  return (models.getModels?.(providerId) ?? []).find(
    (model) => model.id === modelId,
  );
};

const parseArguments = (
  value: unknown,
): Record<string, unknown> | undefined => {
  if (value === undefined || value === null) return {};
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
};

const isAbortError = (error: unknown): boolean =>
  isRecord(error) && (error as { name?: unknown }).name === "AbortError";

const isRejectedToolContent = (content: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) && parsed.status === "rejected";
  } catch {
    return false;
  }
};

type ConvertTarget = { api: string; providerId: string; modelId: string };

const convertContext = (
  context: WorkModelContext,
  target: ConvertTarget,
  storedAssistant: (toolCallId: string) => PiAssistantMessageLike | undefined,
): Record<string, unknown> => {
  const base = Date.now();
  const systemParts: string[] = [];
  const messages: Array<Record<string, unknown>> = [];
  context.messages.forEach((message, index) => {
    const timestamp = base + index;
    switch (message.role) {
      case "system":
        systemParts.push(message.content);
        break;
      case "assistant": {
        const stored = message.toolCallId
          ? storedAssistant(message.toolCallId)
          : undefined;
        messages.push(
          stored ?? {
            role: "assistant",
            content: message.content
              ? [{ type: "text", text: message.content }]
              : [],
            api: target.api,
            provider: target.providerId,
            model: target.modelId,
            usage: zeroUsage,
            stopReason: "stop",
            timestamp,
          },
        );
        break;
      }
      case "tool":
        messages.push({
          role: "toolResult",
          toolCallId: message.toolCallId ?? "",
          toolName: message.toolName ?? "tool",
          content: [{ type: "text", text: message.content }],
          isError: isRejectedToolContent(message.content),
          timestamp,
        });
        break;
      default:
        messages.push({
          role: "user",
          content: message.content,
          timestamp,
        });
    }
  });
  return {
    ...(systemParts.length ? { systemPrompt: systemParts.join("\n") } : {}),
    messages,
    ...(context.tools?.length ? { tools: context.tools } : {}),
  };
};

/** Factory used by the panel's default host construction. */
export const createWorkModelHost = (
  options: { piLoader?: PiLoader } = {},
): PiAiModelHost => new PiAiModelHost(options);
