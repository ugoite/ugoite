import type { ModelDescriptor, ModelSettingsInput } from "./types";

/**
 * Provider model catalog access for the browser Work host.
 *
 * Descriptors come only from the lazily loaded provider catalog
 * (pi-ai). Capabilities are never invented locally: if the catalog
 * cannot be loaded the error propagates and the UI shows its error
 * state instead of a fabricated model list.
 */

export const OPENAI_PROVIDER_ID = "openai";

/** OpenAI Responses rejects output caps below this; checked pre-flight. */
export const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;

/**
 * Injectable catalog loader. `providerId` is the pi-ai provider id
 * (only "openai" is wired in this release); `allowedIds` optionally
 * narrows the catalog to an allow-list.
 */
export type ModelCatalogLoader = (
  providerId: string,
  allowedIds?: readonly string[],
) => Promise<ModelDescriptor[]>;

/** Structural subset of a pi-ai model used by the catalog mapping. */
export type PiCatalogModel = {
  id: string;
  name?: string;
  api?: string;
  reasoning?: boolean;
  maxTokens?: number;
  contextWindow?: number;
  [key: string]: unknown;
};

export type PiThinkingLevels = (model: PiCatalogModel) => readonly string[];

/**
 * Map pi-ai provider models to descriptors. Pure: callers inject the
 * thinking-level resolver so tests never import pi-ai.
 */
export const catalogFromPiModels = (
  models: readonly PiCatalogModel[],
  getThinkingLevels: PiThinkingLevels,
  allowedIds?: readonly string[],
): ModelDescriptor[] => {
  const allowed = allowedIds === undefined ? undefined : new Set(allowedIds);
  return models
    .filter((model) => allowed === undefined || allowed.has(model.id))
    .map((model) => ({
      id: model.id,
      label: model.name?.trim() ? model.name : model.id,
      api: model.api ?? "",
      efforts: model.reasoning ? [...getThinkingLevels(model)] : [],
      maxOutputTokens: model.maxTokens ?? 0,
      contextWindow: model.contextWindow ?? 0,
    }));
};

type PiAiModule = {
  getSupportedThinkingLevels?: (model: PiCatalogModel) => readonly string[];
};

type PiOpenAiProviderModule = {
  openaiProvider: () => { getModels: () => readonly PiCatalogModel[] };
};

/**
 * Default loader: lazily imports pi-ai in the browser. Only the OpenAI
 * provider is wired; other providers fail with a clear error rather
 * than silently returning an empty or invented catalog.
 */
export const defaultModelCatalogLoader: ModelCatalogLoader = async (
  providerId,
  allowedIds,
) => {
  if (typeof window === "undefined") {
    throw new Error("model catalog is only available in the browser");
  }
  if (providerId !== OPENAI_PROVIDER_ID) {
    throw new Error(`unsupported model provider: ${providerId}`);
  }
  const pi = await import(
    "@earendil-works/pi-ai"
  ) as unknown as PiAiModule;
  const { openaiProvider } = await import(
    "@earendil-works/pi-ai/providers/openai"
  ) as unknown as PiOpenAiProviderModule;
  const provider = openaiProvider();
  const getLevels: PiThinkingLevels = pi.getSupportedThinkingLevels ??
    (() => []);
  return catalogFromPiModels(
    provider.getModels(),
    getLevels,
    allowedIds,
  );
};

/** Load the OpenAI catalog through the default loader. */
export const loadOpenAiCatalog = (
  allowedIds?: readonly string[],
): Promise<ModelDescriptor[]> =>
  defaultModelCatalogLoader(OPENAI_PROVIDER_ID, allowedIds);

/** Provider-option keys that may never be overridden by settings. */
export const PROTECTED_PROVIDER_OPTION_KEYS: readonly string[] = [
  "model",
  "api",
  "input",
  "messages",
  "tools",
  "tool_choice",
  "headers",
  "apiKey",
  "baseUrl",
  "store",
  "parallel_tool_calls",
];

/**
 * Allow-list schema map for typed provider options, keyed by pi-ai api
 * id, then option name -> permitted string values. Anything outside
 * this map is rejected instead of being forwarded unvalidated.
 */
export const PROVIDER_OPTIONS_SCHEMA: Record<
  string,
  Record<string, readonly string[]>
> = {
  "openai-responses": { verbosity: ["low", "medium", "high"] },
  "openai-completions": { verbosity: ["low", "medium", "high"] },
};

/**
 * Validate settings against a model descriptor, mirroring the domain
 * `ModelSettings::validate` rules plus the providerOptions allow-list.
 * Throws on the first violation; callers surface the message.
 */
export const validateModelSettings = (
  descriptor: ModelDescriptor,
  settings: ModelSettingsInput,
  providerMinTokens = 1,
): void => {
  const effort = settings.effort;
  if (effort !== undefined && effort !== "default") {
    if (!descriptor.efforts.includes(effort)) {
      throw new Error(
        `unsupported effort "${effort}" for model ${descriptor.id}`,
      );
    }
  }
  const maxTokens = settings.maxOutputTokens;
  if (maxTokens !== undefined) {
    if (!Number.isInteger(maxTokens)) {
      throw new Error("maxOutputTokens must be an integer");
    }
    if (
      maxTokens < providerMinTokens || maxTokens > descriptor.maxOutputTokens
    ) {
      throw new Error(
        `maxOutputTokens ${maxTokens} is outside the supported range ${providerMinTokens}..=${descriptor.maxOutputTokens}`,
      );
    }
  }
  validateProviderOptions(descriptor, settings.providerOptions);
};

const validateProviderOptions = (
  descriptor: ModelDescriptor,
  providerOptions: Record<string, unknown> | undefined,
): void => {
  if (providerOptions === undefined) return;
  if (
    typeof providerOptions !== "object" || providerOptions === null ||
    Array.isArray(providerOptions)
  ) {
    throw new Error("providerOptions must be an object");
  }
  const schema = PROVIDER_OPTIONS_SCHEMA[descriptor.api] ?? {};
  for (const [key, value] of Object.entries(providerOptions)) {
    if (PROTECTED_PROVIDER_OPTION_KEYS.includes(key)) {
      throw new Error(`providerOptions key "${key}" is protected`);
    }
    const allowedValues = schema[key];
    if (allowedValues === undefined) {
      throw new Error(
        `providerOptions key "${key}" is not allowed for api ${descriptor.api}`,
      );
    }
    if (typeof value !== "string" || !allowedValues.includes(value)) {
      throw new Error(
        `providerOptions.${key} must be one of: ${allowedValues.join(", ")}`,
      );
    }
  }
};
