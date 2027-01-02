import { describe, expect, it } from "vitest";
import { parseFormUpsertReceipt } from "./form-api";

const header = (name: string, value: string) => ({ name, value });

describe("parseFormUpsertReceipt", () => {
  it("returns undefined for an older server without receipt headers", () => {
    expect(parseFormUpsertReceipt([])).toBeUndefined();
    expect(parseFormUpsertReceipt([header("content-type", "application/json")]))
      .toBeUndefined();
  });

  it("parses an applied receipt with its committed Change ID", () => {
    expect(
      parseFormUpsertReceipt([
        header("x-ugoite-form-id", "form-1"),
        header("x-ugoite-form-version", "3"),
        header("x-ugoite-form-applied", "true"),
        header("x-ugoite-change-id", "change-9"),
      ]),
    ).toEqual({
      formId: "form-1",
      formVersion: 3,
      applied: true,
      changeId: "change-9",
    });
  });

  it("parses a no-op receipt without a Change ID", () => {
    expect(
      parseFormUpsertReceipt([
        header("X-Ugoite-Form-Id", "form-1"),
        header("X-Ugoite-Form-Version", "3"),
        header("X-Ugoite-Form-Applied", "false"),
      ]),
    ).toEqual({ formId: "form-1", formVersion: 3, applied: false });
  });

  it("rejects applied receipts without a Change ID and no-ops with one", () => {
    const base = [
      header("x-ugoite-form-id", "form-1"),
      header("x-ugoite-form-version", "3"),
    ];
    expect(() =>
      parseFormUpsertReceipt([...base, header("x-ugoite-form-applied", "true")])
    ).toThrow(/missing its committed Change ID/);
    expect(() =>
      parseFormUpsertReceipt([
        ...base,
        header("x-ugoite-form-applied", "false"),
        header("x-ugoite-change-id", "change-9"),
      ])
    ).toThrow(/must not contain a Change ID/);
  });

  it("rejects partial or invalid receipt metadata", () => {
    expect(() => parseFormUpsertReceipt([header("x-ugoite-form-id", "form-1")]))
      .toThrow(/incomplete receipt metadata/);
    expect(() =>
      parseFormUpsertReceipt([
        header("x-ugoite-form-id", "form-1"),
        header("x-ugoite-form-version", "0"),
        header("x-ugoite-form-applied", "true"),
        header("x-ugoite-change-id", "change-9"),
      ])
    ).toThrow(/invalid Form version/);
    expect(() =>
      parseFormUpsertReceipt([
        header("x-ugoite-form-id", "form-1"),
        header("x-ugoite-form-id", "form-2"),
        header("x-ugoite-form-version", "3"),
        header("x-ugoite-form-applied", "true"),
        header("x-ugoite-change-id", "change-9"),
      ])
    ).toThrow(/duplicate/);
  });
});
