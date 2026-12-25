import { describe, expect, it } from "vitest";
import { HTML_TOOL_SEMANTIC_ROLE, htmlToolSource } from "./tool-source";
import type { EntryRevisionContent } from "./types";

const revision = (
  formFields: Record<
    string,
    { type: string; required: boolean; semantic_role?: string }
  >,
  fields: Record<string, unknown>,
): EntryRevisionContent => ({
  revision_id: "revision-a",
  markdown: "",
  fields,
  form_id: "11111111-1111-4111-8111-111111111111",
  form_version: 3,
  form_definition: {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Tool",
    version: 3,
    template: "",
    fields: formFields,
    allow_extra_attributes: "deny",
  },
});

describe("htmlToolSource", () => {
  it("classifies from the exact revision's historical Form definition", () => {
    expect(htmlToolSource(revision({
      Source: {
        type: "string",
        required: true,
        semantic_role: HTML_TOOL_SEMANTIC_ROLE,
      },
    }, { Source: '<meta name="ugoite-api" content="1"><script>' })))
      .toEqual({
        sourceFieldName: "Source",
        source: '<meta name="ugoite-api" content="1"><script>',
        formId: "11111111-1111-4111-8111-111111111111",
        formVersion: 3,
      });
  });

  it("requires one string source field with a saved string value", () => {
    expect(htmlToolSource(revision({
      Source: {
        type: "string",
        required: true,
        semantic_role: HTML_TOOL_SEMANTIC_ROLE,
      },
    }, { Source: 7 }))).toBeNull();
    expect(htmlToolSource(revision({
      Source: {
        type: "markdown",
        required: true,
        semantic_role: HTML_TOOL_SEMANTIC_ROLE,
      },
    }, { Source: "<script>" }))).toBeNull();
    expect(htmlToolSource(revision({
      A: {
        type: "string",
        required: false,
        semantic_role: HTML_TOOL_SEMANTIC_ROLE,
      },
      B: {
        type: "string",
        required: false,
        semantic_role: HTML_TOOL_SEMANTIC_ROLE,
      },
    }, { A: "a", B: "b" }))).toBeNull();
    expect(htmlToolSource(revision({
      Source: { type: "string", required: true },
    }, { Source: "<script>" }))).toBeNull();
  });
});
