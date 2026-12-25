import type { ToolAccessScope, ToolEntryGrant } from "./tool-api";

export type ToolGrantKind = "none" | "all_current" | "only";

export interface ToolFormAccessDraft {
  readKind: ToolGrantKind;
  readEntryIds: string[];
  create: boolean;
  updateKind: ToolGrantKind;
  updateEntryIds: string[];
}

export const emptyToolFormAccessDraft = (): ToolFormAccessDraft => ({
  readKind: "none",
  readEntryIds: [],
  create: false,
  updateKind: "none",
  updateEntryIds: [],
});

const grant = (
  kind: ToolGrantKind,
  entryIds: readonly string[],
): ToolEntryGrant => {
  if (kind === "only") {
    return { kind, entry_ids: [...new Set(entryIds)].sort() };
  }
  return { kind };
};

export function buildRestrictedToolAccess(
  forms: Readonly<Record<string, ToolFormAccessDraft>>,
  readOnly = false,
): ToolAccessScope {
  const access: Record<string, {
    read: ToolEntryGrant;
    create: boolean;
    update: ToolEntryGrant;
  }> = {};
  for (const [formId, draft] of Object.entries(forms)) {
    access[formId] = {
      read: grant(draft.readKind, draft.readEntryIds),
      create: readOnly ? false : draft.create,
      update: readOnly
        ? { kind: "none" }
        : grant(draft.updateKind, draft.updateEntryIds),
    };
  }
  return { kind: "restricted", forms: access };
}

export function updateToolReadGrant(
  draft: ToolFormAccessDraft,
  readKind: ToolGrantKind,
): ToolFormAccessDraft {
  if (readKind === "none") {
    return {
      ...draft,
      readKind,
      readEntryIds: [],
      updateKind: "none",
      updateEntryIds: [],
    };
  }
  if (readKind === "all_current") {
    return {
      ...draft,
      readKind,
      readEntryIds: [],
      updateKind: draft.updateKind === "only" ? "only" : draft.updateKind,
    };
  }
  const readEntryIds = [...new Set(draft.readEntryIds)].sort();
  const updateWasAllCurrent = draft.updateKind === "all_current";
  return {
    ...draft,
    readKind,
    readEntryIds,
    updateKind: draft.updateKind === "all_current"
      ? (readEntryIds.length > 0 ? "only" : "none")
      : draft.updateKind,
    updateEntryIds: updateWasAllCurrent
      ? readEntryIds
      : draft.updateEntryIds.filter((id) => readEntryIds.includes(id)),
  };
}

export function updateToolUpdateGrant(
  draft: ToolFormAccessDraft,
  updateKind: ToolGrantKind,
): ToolFormAccessDraft {
  if (updateKind === "all_current" && draft.readKind !== "all_current") {
    return { ...draft, updateKind: "none", updateEntryIds: [] };
  }
  if (updateKind === "only" && draft.readKind === "none") {
    return { ...draft, updateKind: "none", updateEntryIds: [] };
  }
  return {
    ...draft,
    updateKind,
    updateEntryIds: updateKind === "only"
      ? [...new Set(draft.updateEntryIds)].filter((id) =>
        draft.readKind !== "only" || draft.readEntryIds.includes(id)
      ).sort()
      : [],
  };
}

export function toggleToolEntryId(
  values: readonly string[],
  entryId: string,
): string[] {
  return values.includes(entryId)
    ? values.filter((id) => id !== entryId)
    : [...values, entryId].sort();
}
