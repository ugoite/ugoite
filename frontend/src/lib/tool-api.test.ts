import { describe, expect, it } from "vitest";
import {
  validateToolAccessScope,
  validateToolEntryPageRequest,
} from "./tool-api";

const formId = "11111111-1111-4111-8111-111111111111";
const entryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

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

describe("validateToolAccessScope", () => {
  it("preserves the caller read-only scope as a distinct server ceiling", () => {
    expect(validateToolAccessScope({ kind: "caller_read_only" })).toEqual({
      kind: "caller_read_only",
    });
  });

  it("rebuilds restricted scope with stable IDs and an update subset", () => {
    expect(validateToolAccessScope({
      kind: "restricted",
      forms: {
        [formId]: {
          read: { kind: "only", entry_ids: [entryId, entryId] },
          create: true,
          update: { kind: "only", entry_ids: [entryId] },
        },
      },
    })).toEqual({
      kind: "restricted",
      forms: {
        [formId]: {
          read: { kind: "only", entry_ids: [entryId] },
          create: true,
          update: { kind: "only", entry_ids: [entryId] },
        },
      },
    });
  });

  it("rejects authority fields, malformed IDs, and update outside read", () => {
    expect(() =>
      validateToolAccessScope({
        kind: "caller",
        capability: "forged",
      })
    ).toThrow(/unsupported fields/i);
    expect(() =>
      validateToolAccessScope({
        kind: "restricted",
        forms: {
          [formId]: {
            read: { kind: "only", entry_ids: ["bad id"] },
            create: false,
            update: { kind: "none" },
          },
        },
      })
    ).toThrow(/Entry ID/i);
    expect(() =>
      validateToolAccessScope({
        kind: "restricted",
        forms: {
          [formId]: {
            read: { kind: "none" },
            create: false,
            update: { kind: "only", entry_ids: [entryId] },
          },
        },
      })
    ).toThrow(/exceeds its read grant/i);
  });

  it("accepts domain-contract boundary IDs and rejects malformed ones", () => {
    const nilFormId = "00000000-0000-0000-0000-000000000000";
    const oddVersionFormId = "11111111-1111-f111-0111-111111111111";
    const boundaryEntryIds = ["-leading", "_leading", "a".repeat(128)];
    for (const boundaryFormId of [nilFormId, oddVersionFormId]) {
      expect(validateToolAccessScope({
        kind: "restricted",
        forms: {
          [boundaryFormId]: {
            read: { kind: "only", entry_ids: boundaryEntryIds },
            create: false,
            update: { kind: "none" },
          },
        },
      })).toEqual({
        kind: "restricted",
        forms: {
          [boundaryFormId]: {
            read: { kind: "only", entry_ids: boundaryEntryIds },
            create: false,
            update: { kind: "none" },
          },
        },
      });
    }
    expect(() =>
      validateToolAccessScope({
        kind: "restricted",
        forms: {
          [formId]: {
            read: { kind: "only", entry_ids: ["a".repeat(129)] },
            create: false,
            update: { kind: "none" },
          },
        },
      })
    ).toThrow(/Entry ID/i);
    for (const malformedEntryId of ["", ".", "..", "%2e%2e", "a/b", "a b"]) {
      expect(() =>
        validateToolAccessScope({
          kind: "restricted",
          forms: {
            [formId]: {
              read: { kind: "only", entry_ids: [malformedEntryId] },
              create: false,
              update: { kind: "none" },
            },
          },
        })
      ).toThrow(/Entry ID/i);
    }
    expect(() =>
      validateToolAccessScope({
        kind: "restricted",
        forms: {
          "not-a-uuid": {
            read: { kind: "none" },
            create: false,
            update: { kind: "none" },
          },
        },
      })
    ).toThrow(/Form ID/i);
  });
});
