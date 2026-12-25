import { createMemo, For, Show } from "solid-js";
import type { JSX } from "solid-js";
import type { EntryQueryResult } from "~/lib/entry-query";
import { createRowActionKeyHandler } from "~/lib/row-action-focus";
import { RowListChevron } from "./RowList";
import { UiIcon } from "./UiIcon";

export interface EntryResultColumn {
  key: string;
  label: string;
  numeric?: (row: EntryQueryResult) => boolean;
  cell: (row: EntryQueryResult) => JSX.Element;
}

export interface EntryResultTableProps {
  rows: readonly EntryQueryResult[];
  columns: readonly EntryResultColumn[];
  pageIdentity: string;
  tableLabel: string;
  selectedEntryId?: string;
  onSelectEntry?: (row: EntryQueryResult) => void;
  /** Trailing control variant. Omitted for read-only Entry presentation. */
  trailingAction?: "open" | "confirm" | "toggle";
  openLabel?: string;
  confirmLabel?: string;
  toggleSelectedLabel?: string;
  toggleUnselectedLabel?: string;
  selectedEntryIds?: readonly string[];
  selectableEntryIds?: readonly string[];
  busy?: boolean;
  onOpenEntry?: (row: EntryQueryResult) => void;
  onToggleEntry?: (row: EntryQueryResult) => void;
}

/**
 * Entry-owned presentation for the current EntryQuery page.
 * Renders Entry display columns, selected-Entry appearance, the trailing
 * open/confirm control, sticky action column, and row-action keyboard
 * movement. Search, filter, sort, fetching, paging, loading, error, and
 * empty states stay with the owner: this table shows an already-fetched
 * page only. Row click selects; only the trailing control navigates.
 * Without selection and trailing action props the table is read-only
 * Entry presentation for embedded result surfaces.
 */
export function EntryResultTable(props: EntryResultTableProps) {
  let tableElement: HTMLTableElement | undefined;
  const handleKeyDown = createRowActionKeyHandler(() => tableElement);
  const showTrailingAction = () =>
    props.trailingAction === "toggle"
      ? props.onToggleEntry !== undefined
      : props.trailingAction !== undefined && props.onOpenEntry !== undefined;
  const isEntrySelected = (entryId: string) =>
    props.selectedEntryIds?.includes(entryId) ?? false;
  const isEntrySelectable = (entryId: string) =>
    props.selectableEntryIds === undefined ||
    props.selectableEntryIds.includes(entryId);
  const actionLabel = (entryId: string) =>
    props.trailingAction === "toggle"
      ? isEntrySelected(entryId)
        ? props.toggleSelectedLabel
        : props.toggleUnselectedLabel
      : props.trailingAction === "confirm"
      ? props.confirmLabel
      : props.openLabel;
  const numericColumns = createMemo(() =>
    props.columns.map((column) =>
      props.rows.some((row) => column.numeric?.(row) ?? false)
    )
  );

  return (
    <Show when={props.rows.length > 0}>
      <div
        class="result-table-viewport entry-browser-table-scroll"
        data-page-identity={props.pageIdentity}
        role="region"
        tabIndex={0}
        aria-label={props.tableLabel}
      >
        <table
          ref={tableElement}
          class="result-table result-table--entry entry-browser-table"
          classList={{
            "result-table--static": props.onSelectEntry === undefined,
          }}
          aria-label={props.tableLabel}
        >
          <thead>
            <tr>
              <For each={props.columns}>
                {(column, columnIndex) => (
                  <th
                    scope="col"
                    class="result-table-header"
                    classList={{
                      "result-table-header--numeric": numericColumns()[
                        columnIndex()
                      ],
                    }}
                  >
                    {column.label}
                  </th>
                )}
              </For>
              <Show when={showTrailingAction()}>
                <th scope="col" class="entry-browser-trailing-header">
                  <span class="ui-sr-only">
                    {props.trailingAction === "toggle"
                      ? props.toggleUnselectedLabel
                      : props.trailingAction === "confirm"
                      ? props.confirmLabel
                      : props.openLabel}
                  </span>
                </th>
              </Show>
            </tr>
          </thead>
          <tbody onKeyDown={handleKeyDown}>
            <For each={props.rows}>
              {(row, index) => (
                <tr
                  data-row-index={index()}
                  data-row-key={row.id}
                  data-entry-id={row.id}
                  aria-selected={(props.trailingAction === "toggle"
                    ? isEntrySelected(row.id)
                    : props.selectedEntryId === row.id) || undefined}
                  onClick={() => props.onSelectEntry?.(row)}
                  onFocusIn={() => props.onSelectEntry?.(row)}
                >
                  <For each={props.columns}>
                    {(column, columnIndex) => (
                      <td
                        class="result-table-cell"
                        classList={{
                          "result-table-cell--numeric": numericColumns()[
                            columnIndex()
                          ],
                        }}
                        data-column-key={column.key}
                      >
                        {column.cell(row)}
                      </td>
                    )}
                  </For>
                  <Show when={showTrailingAction()}>
                    <td class="entry-browser-trailing-cell">
                      <button
                        type="button"
                        class="entry-browser-open"
                        aria-label={actionLabel(row.id)}
                        title={actionLabel(row.id)}
                        aria-pressed={props.trailingAction === "toggle"
                          ? isEntrySelected(row.id)
                          : undefined}
                        disabled={(props.busy ?? false) ||
                          (props.trailingAction === "toggle" &&
                            !isEntrySelectable(row.id))}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (props.trailingAction === "toggle") {
                            props.onToggleEntry?.(row);
                          } else {
                            props.onOpenEntry?.(row);
                          }
                        }}
                      >
                        {props.trailingAction === "toggle"
                          ? (
                            <UiIcon
                              name={isEntrySelected(row.id) ? "minus" : "plus"}
                            />
                          )
                          : <RowListChevron />}
                      </button>
                    </td>
                  </Show>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}
