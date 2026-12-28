const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

const rawJson = (JSON as typeof JSON & {
  rawJSON?: (text: string) => unknown;
}).rawJSON;

/** Return an exact JSON integer token for a typed Rust i64 field. */
export const exactIntegerJsonValue = (value: string | number): unknown => {
  let integer: bigint;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("Unsafe integer number cannot be encoded exactly");
    }
    integer = BigInt(value);
  } else {
    if (value.length > 20 || !/^-?(?:0|[1-9]\d*)$/.test(value)) {
      throw new RangeError("Expected a canonical integer value");
    }
    integer = BigInt(value);
  }
  if (integer < I64_MIN || integer > I64_MAX) {
    throw new RangeError("Integer is outside the supported i64 range");
  }
  if (Number.isSafeInteger(Number(integer))) return Number(integer);
  if (!rawJson) {
    throw new Error("This browser cannot preserve large integer values");
  }
  return rawJson(integer.toString());
};

/**
 * Preserve an exact integer token as a raw JSON number in opaque nested
 * values. Falls back to the token string where raw JSON is unavailable;
 * typed scalar fields use `exactIntegerSourceValue` strings instead.
 */
export const rawIntegerToken = (token: string): unknown =>
  rawJson ? rawJson(token) : token;

export type ExactJsonParseResult<T> = {
  value: T;
  integerSource(parent: object, key: string): string | undefined;
};

/** Parse JSON while retaining source tokens for later typed i64 decoding. */
export const parseJsonWithNumberSources = <T>(
  text: string,
): ExactJsonParseResult<T> => {
  const sources = new WeakMap<object, Map<string, string>>();
  const value = JSON.parse(text, function (
    this: Record<string, unknown>,
    key: string,
    parsed: unknown,
    context?: { source?: string },
  ) {
    if (
      typeof parsed === "number" && typeof context?.source === "string" &&
      this && typeof this === "object"
    ) {
      const parentSources = sources.get(this) ?? new Map<string, string>();
      parentSources.set(key, context.source);
      sources.set(this, parentSources);
    }
    return parsed;
  }) as T;
  return {
    value,
    integerSource: (parent, key) => sources.get(parent)?.get(key),
  };
};

export const exactIntegerSourceValue = (
  parent: Record<string, unknown>,
  key: string,
  integerSource: (parent: object, key: string) => string | undefined,
): string => {
  const source = integerSource(parent, key);
  if (source !== undefined) {
    // Reuse the exact-token validator without producing a JSON value.
    if (source.length > 20 || !/^-?(?:0|[1-9]\d*)$/.test(source)) {
      throw new RangeError("Protocol integer source is malformed");
    }
    const integer = BigInt(source);
    if (integer < I64_MIN || integer > I64_MAX) {
      throw new RangeError(
        "Protocol integer is outside the supported i64 range",
      );
    }
    return integer.toString();
  }
  const value = parent[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("This browser cannot read this large integer exactly");
  }
  return String(value);
};
