import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { EntryResultTable } from "./EntryResultTable";
import type { EntryQueryResult } from "~/lib/entry-query";

const rows = (count: number): EntryQueryResult[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `entry-${index}`,
    form_id: "form-1",
    revision_id: `revision-${index}`,
    created_at_micros: 1_772_960_000_000_000,
    updated_at_micros: 1_772_963_000_000_000,
    preview: `Entry ${index}`,
  }));

const columns = [{
  key: "preview",
  label: "Preview",
  cell: (row: EntryQueryResult) => <span>{row.preview}</span>,
}];

const renderTable = (overrides?: {
  count?: number;
  selectedEntryId?: string;
  trailingAction?: "open" | "confirm";
}) => {
  const onSelectEntry = vi.fn();
  const onOpenEntry = vi.fn();
  render(() => (
    <EntryResultTable
      columns={columns}
      rows={rows(overrides?.count ?? 2)}
      pageIdentity="entry-page-1"
      tableLabel="Entry pages"
      selectedEntryId={overrides?.selectedEntryId}
      onSelectEntry={onSelectEntry}
      trailingAction={overrides?.trailingAction ?? "open"}
      openLabel="Open entry"
      confirmLabel="Use this entry"
      busy={false}
      onOpenEntry={onOpenEntry}
    />
  ));
  return { onSelectEntry, onOpenEntry };
};

describe("EntryResultTable", () => {
  it("renders the current page as a native table with Entry identity", () => {
    renderTable();
    expect(screen.getByRole("table", { name: "Entry pages" }))
      .toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Entry pages" }))
      .toHaveAttribute("tabindex", "0");
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(
      document.querySelector('[data-entry-id="entry-0"]'),
    ).not.toBeNull();
    expect(screen.queryByText("entry-0")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  });

  it("aligns numeric columns without changing Entry row actions", () => {
    const onOpenEntry = vi.fn();
    render(() => (
      <EntryResultTable
        columns={[{
          key: "amount",
          label: "Amount",
          numeric: () => true,
          cell: () => <span title="42">42</span>,
        }]}
        rows={rows(1)}
        pageIdentity="entry-page-numeric"
        tableLabel="Entry amounts"
        trailingAction="open"
        openLabel="Open entry"
        onOpenEntry={onOpenEntry}
      />
    ));
    const row = screen.getByRole("row", { name: /42/ });
    expect(screen.getByRole("columnheader", { name: "Amount" })).toHaveClass(
      "result-table-header--numeric",
    );
    expect(within(row).getByRole("cell", { name: "42" })).toHaveClass(
      "result-table-cell--numeric",
    );
    expect(within(row).getByRole("button", { name: "Open entry" }))
      .toBeInTheDocument();
    expect(onOpenEntry).not.toHaveBeenCalled();
  });

  it("selects on row click and opens only from the trailing control", () => {
    const { onSelectEntry, onOpenEntry } = renderTable();
    const row = screen.getByRole("row", { name: /Entry 0/ });
    fireEvent.click(row);
    expect(onSelectEntry).toHaveBeenCalledTimes(1);
    expect(onOpenEntry).not.toHaveBeenCalled();

    fireEvent.click(
      within(row).getByRole("button", { name: "Open entry" }),
    );
    expect(onOpenEntry).toHaveBeenCalledTimes(1);
    expect(onSelectEntry).toHaveBeenCalledTimes(1);
  });

  it("marks the selected Entry without navigating", () => {
    renderTable({ selectedEntryId: "entry-1" });
    const row = screen.getByRole("row", { name: /Entry 1/ });
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByRole("row", { name: /Entry 0/ }),
    ).not.toHaveAttribute("aria-selected");
  });

  it("keeps the open action in a sticky trailing cell", () => {
    renderTable({ count: 1 });
    const row = screen.getByRole("row", { name: /Entry 0/ });
    const action = within(row).getByRole("button", { name: "Open entry" });
    expect(action.closest("td")).toHaveClass("entry-browser-trailing-cell");
    expect(screen.getByRole("columnheader", { name: "Open entry" }))
      .toHaveClass("entry-browser-trailing-header");
  });

  it("REQ-FE-065: confirms with a compact, accessibly named chevron in select mode", () => {
    const { onSelectEntry, onOpenEntry } = renderTable({
      trailingAction: "confirm",
      count: 1,
    });
    const action = screen.getByRole("button", { name: "Use this entry" });
    expect(action).toHaveClass("entry-browser-open");
    expect(action).toHaveAttribute("title", "Use this entry");
    expect(action).not.toHaveTextContent("Use this entry");
    expect(action.querySelector(".rowListChevron")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    fireEvent.click(action);
    expect(onOpenEntry).toHaveBeenCalledTimes(1);
    expect(onSelectEntry).not.toHaveBeenCalled();
  });

  it("toggles many stable Entry selections and disables IDs outside the read grant", () => {
    const onToggleEntry = vi.fn();
    render(() => (
      <EntryResultTable
        columns={columns}
        rows={rows(2)}
        pageIdentity="entry-page-scope"
        tableLabel="Scope entries"
        trailingAction="toggle"
        toggleSelectedLabel="Remove entry from scope"
        toggleUnselectedLabel="Add entry to scope"
        selectedEntryIds={["entry-0"]}
        selectableEntryIds={["entry-0"]}
        onToggleEntry={onToggleEntry}
      />
    ));
    const selected = screen.getByRole("button", {
      name: "Remove entry from scope",
    });
    expect(selected).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("row", { name: /Entry 0/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(selected);
    expect(onToggleEntry).toHaveBeenCalledTimes(1);
    expect(onToggleEntry.mock.calls[0][0].id).toBe("entry-0");
    expect(screen.getByRole("button", { name: "Add entry to scope" }))
      .toBeDisabled();
  });

  it("moves keyboard focus between row actions", async () => {
    renderTable();
    const actions = screen.getAllByRole("button", { name: "Open entry" });
    expect(actions).toHaveLength(2);
    fireEvent.keyDown(actions[0], { key: "ArrowDown" });
    await waitFor(() => expect(actions[1]).toHaveFocus());
    fireEvent.keyDown(actions[1], { key: "ArrowUp" });
    await waitFor(() => expect(actions[0]).toHaveFocus());
  });
});
