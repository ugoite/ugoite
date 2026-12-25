import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { ToolWriteReview } from "./ToolWriteReview";

describe("ToolWriteReview", () => {
  it("renders Tool values as text and confirms only the displayed proposal", () => {
    setLocale("en");
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const value = '<img src=x onerror="alert(1)">';
    render(() => (
      <ToolWriteReview
        review={{
          operation: "tool.entries.patch",
          formName: "Expenses",
          entryId: "entry-1",
          entryLabel: "Title: Travel",
          changes: [{
            label: "Description",
            beforePresent: true,
            before: "Old value",
            after: value,
          }],
        }}
        busy={false}
        outcomeUnknown={false}
        error={null}
        onConfirm={onConfirm}
        onCheckOutcome={vi.fn()}
        onCancel={onCancel}
      />
    ));

    const dialog = screen.getByRole("region", {
      name: "Review Tool changes",
    });
    expect(within(dialog).getByText(value)).toBeInTheDocument();
    expect(within(dialog).queryByRole("img")).not.toBeInTheDocument();
    expect(within(dialog).getByText("Title: Travel")).toBeInTheDocument();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Save changes" }),
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("offers only outcome inspection after a write result becomes unknown", () => {
    setLocale("en");
    const onConfirm = vi.fn();
    const onCheckOutcome = vi.fn();
    render(() => (
      <ToolWriteReview
        review={{
          operation: "tool.entries.create",
          formName: "Expenses",
          changes: [],
        }}
        busy={false}
        outcomeUnknown={true}
        error="The outcome is unclear."
        onConfirm={onConfirm}
        onCheckOutcome={onCheckOutcome}
        onCancel={vi.fn()}
      />
    ));
    const dialog = screen.getByRole("region", {
      name: "Review Tool changes",
    });
    expect(within(dialog).getByRole("button", { name: "Cancel" }))
      .toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: "Create Entry" }))
      .not.toBeInTheDocument();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Check outcome" }),
    );
    expect(onCheckOutcome).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
