import type { EntryRevisionContent, Form } from "./types";

export const HTML_TOOL_SEMANTIC_ROLE = "ugoite.tool.html";

export interface HtmlToolSource {
  sourceFieldName: string;
  source: string;
  formId: string;
  formVersion: number;
}

/** Classify a Tool from the Form schema captured by this exact revision. */
export function htmlToolSource(
  revision: EntryRevisionContent,
): HtmlToolSource | null {
  const form = revision.form_definition as Form | undefined;
  if (
    !form || typeof form.id !== "string" || !Number.isInteger(form.version) ||
    !form.fields || typeof form.fields !== "object" ||
    Array.isArray(form.fields)
  ) return null;

  const sources = Object.entries(form.fields).filter(([, field]) =>
    field?.semantic_role === HTML_TOOL_SEMANTIC_ROLE
  );
  if (sources.length !== 1) return null;
  const [sourceFieldName, definition] = sources[0];
  const source = revision.fields?.[sourceFieldName];
  if (definition.type !== "string" || typeof source !== "string") return null;

  return {
    sourceFieldName,
    source,
    formId: form.id,
    formVersion: form.version,
  };
}
