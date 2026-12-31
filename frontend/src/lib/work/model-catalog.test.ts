import { describe, expect, it } from "vitest";
import {
  catalogFromPiModels,
  type PiCatalogModel,
  validateModelSettings,
} from "./model-catalog";
import type { ModelDescriptor } from "./types";

const fakeModels: PiCatalogModel[] = [
  {
    id: "gpt-4.1",
    name: "GPT-4.1",
    api: "openai-responses",
    reasoning: false,
    maxTokens: 32768,
    contextWindow: 1047576,
  },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 mini",
    api: "openai-responses",
    reasoning: true,
    maxTokens: 128000,
    contextWindow: 400000,
  },
];

const levels = (model: PiCatalogModel): string[] =>
  model.reasoning ? ["off", "low", "medium", "high"] : [];

const descriptors = catalogFromPiModels(fakeModels, levels);
const reasoningModel = descriptors[1];
const plainModel = descriptors[0];

describe("catalogFromPiModels", () => {
  it("maps provider models without inventing capabilities", () => {
    expect(descriptors).toEqual([
      {
        id: "gpt-4.1",
        label: "GPT-4.1",
        api: "openai-responses",
        efforts: [],
        maxOutputTokens: 32768,
        contextWindow: 1047576,
      },
      {
        id: "gpt-5.4-mini",
        label: "GPT-5.4 mini",
        api: "openai-responses",
        efforts: ["off", "low", "medium", "high"],
        maxOutputTokens: 128000,
        contextWindow: 400000,
      },
    ]);
  });

  it("narrows to allowed ids only", () => {
    expect(
      catalogFromPiModels(fakeModels, levels, ["gpt-4.1"]).map((m) => m.id),
    ).toEqual(["gpt-4.1"]);
    expect(catalogFromPiModels(fakeModels, levels, [])).toEqual([]);
  });
});

describe("validateModelSettings", () => {
  it("accepts unset or default effort even with no supported levels", () => {
    expect(() => validateModelSettings(plainModel, {})).not.toThrow();
    expect(() => validateModelSettings(plainModel, { effort: "default" })).not
      .toThrow();
  });

  it("rejects an explicit effort outside the descriptor levels", () => {
    expect(() => validateModelSettings(plainModel, { effort: "high" })).toThrow(
      /unsupported effort/,
    );
    expect(() => validateModelSettings(reasoningModel, { effort: "extreme" }))
      .toThrow(/unsupported effort/);
    expect(() => validateModelSettings(reasoningModel, { effort: "high" })).not
      .toThrow();
  });

  it("enforces integer token bounds against provider minimum and model maximum", () => {
    expect(() =>
      validateModelSettings(reasoningModel, { maxOutputTokens: 15 }, 16)
    ).toThrow(/outside the supported range 16\.\.=128000/);
    expect(() =>
      validateModelSettings(reasoningModel, { maxOutputTokens: 128001 }, 16)
    ).toThrow(/outside the supported range/);
    expect(() =>
      validateModelSettings(reasoningModel, { maxOutputTokens: 16.5 }, 16)
    ).toThrow(/integer/);
    expect(() =>
      validateModelSettings(reasoningModel, { maxOutputTokens: 16 }, 16)
    ).not.toThrow();
    expect(() =>
      validateModelSettings(reasoningModel, { maxOutputTokens: 128000 }, 16)
    ).not.toThrow();
  });

  it("rejects protected providerOptions keys", () => {
    for (
      const key of [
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
      ]
    ) {
      expect(() =>
        validateModelSettings(reasoningModel, {
          providerOptions: { [key]: "x" },
        })
      ).toThrow(new RegExp(`providerOptions key "${key}" is protected`));
    }
  });

  it("allow-lists providerOptions values per api", () => {
    expect(() =>
      validateModelSettings(reasoningModel, {
        providerOptions: { verbosity: "low" },
      })
    ).not.toThrow();
    expect(() =>
      validateModelSettings(reasoningModel, {
        providerOptions: { verbosity: "ultra" },
      })
    ).toThrow(/providerOptions\.verbosity/);
    expect(() =>
      validateModelSettings(reasoningModel, {
        providerOptions: { temperature: 0.5 },
      })
    ).toThrow(/not allowed/);
    const completions: ModelDescriptor = {
      ...reasoningModel,
      api: "openai-completions",
    };
    expect(() =>
      validateModelSettings(completions, {
        providerOptions: { verbosity: "high" },
      })
    ).not.toThrow();
    const unknownApi: ModelDescriptor = { ...reasoningModel, api: "other" };
    expect(() =>
      validateModelSettings(unknownApi, {
        providerOptions: { verbosity: "high" },
      })
    ).toThrow(/not allowed/);
  });
});
