import { describe, expect, it } from "vitest";
import { validateToolEntryPageRequest } from "./tool-api";

const formId = "11111111-1111-4111-8111-111111111111";

describe("validateToolEntryPageRequest", () => {
  it("rebuilds a bounded canonical query DTO", () => {
    expect(validateToolEntryPageRequest({
      query: {
        scope: { kind: "form", form_id: formId },
        text: "invoice",
        filters: [{
          field: { kind: "property", field_id: 104 },
          operator: "equals",
          value: "open",
        }],
        sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
      },
      projection: {
        kind: "fields",
        fields: [{ kind: "property", field_id: 104 }],
      },
      limit: 50,
      after: "cursor",
    })).toEqual({
      query: {
        scope: { kind: "form", form_id: formId },
        text: "invoice",
        filters: [{
          field: { kind: "property", field_id: 104 },
          operator: "equals",
          value: "open",
        }],
        sort: [{ field: { kind: "updated_at" }, direction: "desc" }],
      },
      projection: {
        kind: "fields",
        fields: [{ kind: "property", field_id: 104 }],
      },
      limit: 50,
      after: "cursor",
    });
  });

  it("rejects host authority and unsupported DTO fields", () => {
    expect(() =>
      validateToolEntryPageRequest({
        query: {
          scope: { kind: "all" },
          filters: [],
          sort: [],
          tool_access: { kind: "caller" },
        },
        projection: { kind: "preview" },
        limit: 10,
      })
    ).toThrow(/unsupported fields/i);
    expect(() =>
      validateToolEntryPageRequest({
        query: {
          scope: { kind: "form", form_id: "bad" },
          filters: [],
          sort: [],
        },
        projection: { kind: "preview" },
        limit: 10,
      })
    ).toThrow(/scope/i);
    expect(() =>
      validateToolEntryPageRequest({
        query: { scope: { kind: "all" }, filters: [], sort: [] },
        projection: { kind: "preview" },
        limit: 101,
      })
    ).toThrow(/limit/i);
  });
});
