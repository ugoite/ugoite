import { describe, expect, it } from "vitest";
import {
  buildRestrictedToolAccess,
  emptyToolFormAccessDraft,
  updateToolReadGrant,
  updateToolUpdateGrant,
} from "./tool-scope";

const formId = "11111111-1111-4111-8111-111111111111";
const entryA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const entryB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("Tool launch scope drafts", () => {
  it("serializes selected stable IDs and removes write access for history", () => {
    const draft = {
      ...emptyToolFormAccessDraft(),
      readKind: "only" as const,
      readEntryIds: [entryB, entryA, entryA],
      create: true,
      updateKind: "only" as const,
      updateEntryIds: [entryA],
    };
    expect(buildRestrictedToolAccess({ [formId]: draft })).toEqual({
      kind: "restricted",
      forms: {
        [formId]: {
          read: { kind: "only", entry_ids: [entryA, entryB] },
          create: true,
          update: { kind: "only", entry_ids: [entryA] },
        },
      },
    });
    expect(buildRestrictedToolAccess({ [formId]: draft }, true)).toEqual({
      kind: "restricted",
      forms: {
        [formId]: {
          read: { kind: "only", entry_ids: [entryA, entryB] },
          create: false,
          update: { kind: "none" },
        },
      },
    });
  });

  it("keeps update within the read grant when the read selection narrows", () => {
    const all = updateToolUpdateGrant(
      { ...emptyToolFormAccessDraft(), readKind: "all_current" },
      "all_current",
    );
    const narrowed = updateToolReadGrant({
      ...all,
      updateKind: "all_current",
      updateEntryIds: [],
      readEntryIds: [entryA, entryB],
    }, "only");
    expect(narrowed).toMatchObject({
      readKind: "only",
      updateKind: "only",
      updateEntryIds: [entryA, entryB],
    });

    const afterRemoval = updateToolReadGrant({
      ...narrowed,
      readEntryIds: [entryB],
      updateEntryIds: [entryA, entryB],
    }, "only");
    expect(afterRemoval.updateEntryIds).toEqual([entryB]);
  });

  it("does not allow update without read", () => {
    const draft = updateToolUpdateGrant(emptyToolFormAccessDraft(), "only");
    expect(draft.updateKind).toBe("none");
    expect(draft.updateEntryIds).toEqual([]);
  });
});
