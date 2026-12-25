import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { emptyToolFormAccessDraft } from "~/lib/tool-scope";
import { ToolFormScopeEditor } from "./ToolFormScopeEditor";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("~/lib/ugoite-client", () => ({
  entryApi: { query: mocks.query },
}));

describe("ToolFormScopeEditor", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setLocale("en");
    mocks.query.mockResolvedValue({
      rows: [{
        id: "entry-1",
        form_id: "11111111-1111-4111-8111-111111111111",
        revision_id: "revision-1",
        created_at_micros: 1_772_960_000_000_000,
        updated_at_micros: 1_772_963_000_000_000,
        preview: "Readable entry",
      }],
      has_more: false,
    });
  });

  it("loads the Form-scoped EntryBrowser when a selected-ID grant is opened", async () => {
    const onChange = vi.fn();
    render(() => (
      <ToolFormScopeEditor
        spaceId="space-1"
        form={{
          id: "11111111-1111-4111-8111-111111111111",
          name: "Orders",
          version: 1,
          template: "",
          fields: {},
          allow_extra_attributes: "deny",
        }}
        draft={{
          ...emptyToolFormAccessDraft(),
          readKind: "only",
        }}
        onChange={onChange}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Choose entries (0)" }));
    const selectEntry = await screen.findByRole("button", {
      name: "Add entry to scope",
    });
    await waitFor(() =>
      expect(mocks.query).toHaveBeenCalledWith(
        "space-1",
        expect.objectContaining({
          query: expect.objectContaining({
            scope: {
              kind: "form",
              form_id: "11111111-1111-4111-8111-111111111111",
            },
          }),
        }),
        expect.any(AbortSignal),
      )
    );
    fireEvent.click(selectEntry);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      readKind: "only",
      readEntryIds: ["entry-1"],
    }));
  });
});
