import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
} from "solid-js";
import type { EntryRecord, Form } from "~/lib/types";
import {
  encodeSpreadsheetCsv,
  entryApi,
  spreadsheetCsvRequestBytes,
} from "~/lib/ugoite-client";
import {
  createEntryQueryController,
  type EntryFieldCapability,
  type EntryFieldRef,
  type EntryFilter,
  type EntryProjection,
  type EntryQueryCapabilities,
  type EntryQueryResult,
  integerFilterTextInRange,
  systemEntryCapabilities,
} from "~/lib/entry-query";
import { t } from "~/lib/i18n";
import { formatUserFacingError } from "~/lib/user-facing-error";
import { IconButton } from "~/components/IconButton";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { ResultPagination } from "~/components/ResultPagination";
import {
  type EntryTableColumnOption,
  EntryTableColumnPicker,
} from "~/components/EntryTableColumnPicker";
import { formatDateLabel } from "~/lib/date-format";
import {
  formatValueForDisplay,
  formatValueForInput,
  isPlainEditableValue,
} from "~/lib/display-value";

interface FormTableProps {
  spaceId: string;
  // Form drafts may omit an ID, but FormTable queries persisted Forms only.
  entryForm: Form & { id: string };
  onEntryClick: (entryId: string) => void;
  onAddRow?: () => void;
}

type SortDirection = "asc" | "desc" | null;
type FormTableSystemColumn = "created_at" | "updated_at";
interface QueryFieldOption {
  key: string;
  field: EntryFieldRef;
  label: string;
  capability: EntryFieldCapability;
}

function SortIcon(props: { active: boolean; direction: SortDirection }) {
  /* v8 ignore start */
  if (!props.active || !props.direction) {
    return (
      <svg
        class="w-4 h-4 ui-muted opacity-50"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <title>{t("formTable.sort")}</title>
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4"
        />
      </svg>
    );
  }
  if (props.direction === "asc") {
    return (
      <svg
        class="w-4 h-4 ui-focus-text"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <title>{t("formTable.ascending")}</title>
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12"
        />
      </svg>
    );
  }
  return (
    <svg
      class="w-4 h-4 ui-focus-text"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <title>{t("formTable.descending")}</title>
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="2"
        d="M3 4h13M3 8h9m-9 4h5m1 5v6m0 0l4-4m-4 4l-4-4"
      />
    </svg>
  );
}
/* v8 ignore stop */

/** Build the display values for one entry; shared Rust owns CSV encoding. */
/* v8 ignore start */
function formatCsvValues(entry: EntryRecord, headers: string[]) {
  return headers
    .map((field) => {
      let val = "";
      if (field === "id") val = entry.id;
      else if (field === "updated_at") {
        try {
          val = new Date(entry.updated_at).toISOString();
        } catch {
          val = entry.updated_at;
        }
      } else {
        val = formatValueForDisplay(entry.properties?.[field], "en-US", "");
      }
      return val;
    });
}
/* v8 ignore stop */

/**
 * Per-call budget for one `encodeSpreadsheetCsv` WASM request. Mirrors the
 * 256 KiB JSON protocol input limit enforced by the Rust/WASM bridge, so a
 * large Form export stays a bounded sequence of small requests instead of a
 * single oversized one. CSV encoding is row-independent (cells encode alone,
 * rows join with CRLF), so joining chunk outputs reproduces the single-call
 * bytes exactly. Size checks measure the exact serialized protocol request
 * envelope; no guessed margin is subtracted.
 */
export const CSV_EXPORT_WASM_JSON_LIMIT_BYTES = 256 * 1024;

/**
 * Split rows while accounting for the exact UTF-8 JSON size incrementally.
 * The empty request establishes the fixed action/envelope/array overhead;
 * each serialized row and (after the first row) its comma are additive.
 */
function chunkCsvRows(
  dataRows: readonly (readonly string[])[],
  initialRows: readonly (readonly string[])[],
  limitBytes: number,
): readonly (readonly (readonly string[])[])[] {
  const chunks: (readonly (readonly string[])[])[] = [];
  let current: (readonly string[])[] = [];
  const initialBytes = spreadsheetCsvRequestBytes(initialRows);
  const emptyBytes = spreadsheetCsvRequestBytes([]);
  let currentBytes = initialBytes;
  let currentRowCount = initialRows.length;
  const encoder = new TextEncoder();
  for (const row of dataRows) {
    const rowBytes = encoder.encode(JSON.stringify(row)).length;
    const additionBytes = rowBytes + (currentRowCount > 0 ? 1 : 0);
    if (current.length > 0 && currentBytes + additionBytes > limitBytes) {
      chunks.push(current);
      current = [row];
      currentBytes = emptyBytes + rowBytes;
      currentRowCount = 1;
      continue;
    }
    current.push(row);
    currentBytes += additionBytes;
    currentRowCount++;
  }
  if (current.length > 0 || initialRows.length > 0) chunks.push(current);
  return chunks;
}

/** Split data rows into chunks that each fit one WASM encode request. */
export function chunkCsvRowsForExport(
  headers: readonly string[],
  dataRows: readonly (readonly string[])[],
  limitBytes: number = CSV_EXPORT_WASM_JSON_LIMIT_BYTES,
): readonly (readonly (readonly string[])[])[] {
  return chunkCsvRows(dataRows, [headers], limitBytes);
}

/** Split data-only rows into bounded WASM requests (without a repeated header). */
export function chunkCsvDataRowsForExport(
  dataRows: readonly (readonly string[])[],
  limitBytes: number = CSV_EXPORT_WASM_JSON_LIMIT_BYTES,
): readonly (readonly (readonly string[])[])[] {
  return chunkCsvRows(dataRows, [], limitBytes);
}

/** Encode all rows in bounded WASM requests and join with CRLF. */
export async function encodeSpreadsheetCsvChunked(
  headers: readonly string[],
  dataRows: readonly (readonly string[])[],
  limitBytes: number = CSV_EXPORT_WASM_JSON_LIMIT_BYTES,
): Promise<string> {
  const chunks = chunkCsvRowsForExport(headers, dataRows, limitBytes);
  const parts: string[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const rows = index === 0 ? [headers, ...chunk] : chunk;
    parts.push(await encodeSpreadsheetCsv(rows));
  }
  return parts.join("\r\n");
}

/** Encode data-only rows in bounded WASM requests without duplicating headers. */
export async function encodeSpreadsheetCsvDataRowsChunked(
  dataRows: readonly (readonly string[])[],
  limitBytes: number = CSV_EXPORT_WASM_JSON_LIMIT_BYTES,
): Promise<string> {
  const chunks = chunkCsvDataRowsForExport(dataRows, limitBytes);
  const parts: string[] = [];
  for (const chunk of chunks) {
    parts.push(await encodeSpreadsheetCsv(chunk));
  }
  return parts.join("\r\n");
}

const entryQueryDate = (micros: number): string =>
  new Date(micros / 1_000).toISOString();

const entryResultToRecord = (
  result: EntryQueryResult,
  formName: string,
): EntryRecord => ({
  id: result.id,
  form: formName,
  created_at: entryQueryDate(result.created_at_micros),
  updated_at: entryQueryDate(result.updated_at_micros),
  properties: result.properties && typeof result.properties === "object"
    ? result.properties as Record<string, unknown>
    : {},
  tags: [],
});

const sameField = (left: EntryFieldRef, right: EntryFieldRef): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

export function FormTable(props: FormTableProps) {
  let sortMenuRef: HTMLDivElement | undefined;
  let filterToggleRef: HTMLButtonElement | undefined;

  const handleFilterToggle = () => {
    const hiding = showColumnFilters();
    // Capture focus before toggling: hiding detaches the focused input and
    // drops focus to the body, so the decision must use the pre-toggle tree.
    const active = hiding
      ? (document.activeElement as HTMLElement | null)
      : null;
    const inPanels = active?.closest?.(
      "#form-table-mobile-filters, #form-table-desktop",
    );
    const returnFocus = hiding && inPanels && active !== filterToggleRef;
    setShowColumnFilters((value) => !value);
    // When the panels close under a focused filter input, return focus to
    // the toggle so keyboard users are not stranded on detached content.
    // Removing the unfocused panel never moves focus away again.
    if (returnFocus) {
      filterToggleRef?.focus();
    }
  };
  // State for filtering and sorting
  const [columnFilters, setColumnFilters] = createSignal<
    Record<string, string>
  >({});
  const [showColumnFilters, setShowColumnFilters] = createSignal(true);
  const [showSortMenu, setShowSortMenu] = createSignal(false);
  const [visibleSystemColumns, setVisibleSystemColumns] = createSignal<
    FormTableSystemColumn[]
  >([]);
  const [isEditMode, setIsEditMode] = createSignal(false);
  const [editingCell, setEditingCell] = createSignal<
    { id: string; field: string } | null
  >(null);
  // Inline table action failures (export, cell update). No window.alert on
  // the product surface: the message renders here with a dismiss action.
  const [tableError, setTableError] = createSignal<string | null>(null);

  const canEditField = (field: string, value: unknown): boolean => {
    const type = props.entryForm.fields?.[field]?.type?.toLowerCase() ?? "";
    const structured = type === "list" || type.includes("asset") ||
      type.includes("object") || type.includes("relation");
    return !structured && isPlainEditableValue(value);
  };

  const fields = createMemo(
    () =>
      /* v8 ignore start */
      props.entryForm?.fields ? Object.keys(props.entryForm.fields) : [],
    /* v8 ignore stop */
  );

  const systemColumnLabel = (field: FormTableSystemColumn) =>
    field === "created_at" ? t("formTable.created") : t("formTable.updated");
  const formFieldLabel = (field: string) =>
    props.entryForm.fields?.[field]?.label?.trim() || field;
  const mobileEditValueLabel = (field: string, value: unknown) =>
    t("formTable.editFieldValue", {
      field: formFieldLabel(field),
      value: formatValueForDisplay(value),
    });
  const queryFieldKey = (field: EntryFieldRef) =>
    field.kind === "property"
      ? "property:" + field.field_id
      : "system:" + field.kind;
  const systemColumnOptions = (): EntryTableColumnOption[] =>
    (["created_at", "updated_at"] as const).map((field) => ({
      key: field,
      label: systemColumnLabel(field),
      selected: visibleSystemColumns().includes(field),
    }));

  const formScope = createMemo(() => ({
    kind: "form" as const,
    form_id: props.entryForm.id,
  }));

  const capabilities = createMemo<EntryQueryCapabilities>(() => ({
    scope: formScope(),
    fields: [
      ...systemEntryCapabilities(formScope()).fields,
      ...Object.values(props.entryForm.fields ?? {})
        .map((field) => field.query_capability)
        .filter((field): field is NonNullable<typeof field> =>
          field !== undefined
        ),
    ],
  }));

  const projection = createMemo<EntryProjection>(() => {
    const projected = capabilities().fields
      .filter((field) => field.projectable)
      .map((field) => field.field);
    return projected.length > 0
      ? { kind: "fields", fields: projected }
      : { kind: "preview" };
  });

  const controller = createEntryQueryController(
    () => props.spaceId,
    { scope: formScope(), filters: [], sort: [] },
    projection(),
    50,
    (spaceId, request, signal) => entryApi.query(spaceId, request, signal),
  );

  createEffect(() => {
    const currentQuery = untrack(() => controller.query());
    void controller.configure(
      {
        scope: formScope(),
        filters: currentQuery.filters,
        sort: currentQuery.sort,
      },
      projection(),
    );
  });

  const queryRows = createMemo(() => controller.rows());
  const queryLoading = createMemo(() => controller.loading());
  const queryError = createMemo(() => controller.error());
  const entries = createMemo(() =>
    queryRows().map((entry) => entryResultToRecord(entry, props.entryForm.name))
  );
  const processedEntries = entries;

  const capabilityForRef = (
    field: EntryFieldRef,
  ): EntryFieldCapability | undefined =>
    capabilities().fields.find((candidate) =>
      sameField(candidate.field, field)
    );

  const capabilityByFormField = createMemo(() => {
    const byName = new Map<string, EntryFieldCapability>();
    for (const capability of capabilities().fields) {
      if (
        capability.field.kind === "property" &&
        !byName.has(capability.name)
      ) {
        byName.set(capability.name, capability);
      }
    }
    return byName;
  });

  const capabilityForFormField = (
    field: string,
  ): EntryFieldCapability | undefined => capabilityByFormField().get(field);

  const queryKeyForFormField = (field: string) => {
    const capability = capabilityForFormField(field);
    return capability ? queryFieldKey(capability.field) : "field:" + field;
  };

  const queryFieldOptions = (
    canUse: (capability: EntryFieldCapability) => boolean,
  ): QueryFieldOption[] => {
    const all = capabilities().fields;
    const formFields = all.filter((capability) =>
      capability.field.kind === "property" && canUse(capability)
    );
    const updatedAt = all.find((capability) =>
      capability.field.kind === "updated_at" && canUse(capability)
    );
    return [...formFields, ...(updatedAt ? [updatedAt] : [])].map((
      capability,
    ) => ({
      key: queryFieldKey(capability.field),
      field: capability.field,
      label: capability.field.kind === "property"
        ? formFieldLabel(capability.name)
        : systemColumnLabel("updated_at"),
      capability,
    }));
  };

  const sortableFields = createMemo(() =>
    queryFieldOptions((capability) => capability.sortable)
  );
  const filterableFields = createMemo(() =>
    queryFieldOptions((capability) => capability.filterable)
  );
  const sortField = createMemo<string | null>(() => {
    const field = controller.query().sort[0]?.field;
    return field ? queryFieldKey(field) : null;
  });
  const sortDirection = createMemo<SortDirection>(() =>
    controller.query().sort[0]?.direction ?? null
  );

  const parseFilterValue = (
    capability: EntryFieldCapability,
    value: string,
  ): unknown => {
    const trimmed = value.trim();
    if (capability.field_type === "boolean") {
      if (trimmed.toLowerCase() === "true") return true;
      if (trimmed.toLowerCase() === "false") return false;
    }
    if (
      (capability.field_type === "integer" ||
        capability.field_type === "long") &&
      integerFilterTextInRange(capability.field_type, trimmed)
    ) {
      // String-backed: hand the exact text to the parser so the full
      // signed int64 range survives without JS Number rounding.
      return trimmed;
    }
    if (
      capability.field_type === "numeric" ||
      capability.field_type === "float" ||
      capability.field_type === "double"
    ) {
      const parsed = Number(trimmed);
      if (trimmed !== "" && Number.isFinite(parsed)) return parsed;
    }
    return value;
  };

  const filtersForValues = (
    values: Record<string, string>,
  ): EntryFilter[] =>
    Object.entries(values).flatMap(([fieldKey, value]) => {
      if (!value.trim()) return [];
      const capability = filterableFields().find(({ key }) => key === fieldKey)
        ?.capability;
      if (!capability || capability.supported_operators.length === 0) return [];
      const operator = capability.supported_operators.includes("contains")
        ? "contains"
        : "equals";
      return [{
        field: capability.field,
        operator,
        value: parseFilterValue(capability, value),
      }];
    });

  const handleHeaderClick = (fieldRef: EntryFieldRef) => {
    if (!capabilityForRef(fieldRef)?.sortable) return;
    const current = controller.query().sort;
    const index = current.findIndex((sort) => sameField(sort.field, fieldRef));
    if (index < 0) {
      controller.setSort([...current, { field: fieldRef, direction: "asc" }]);
    } else if (current[index].direction === "asc") {
      controller.setSort(
        current.map((sort, currentIndex) =>
          currentIndex === index ? { ...sort, direction: "desc" } : sort
        ),
      );
    } else {
      controller.setSort(
        current.filter((_, currentIndex) => index !== currentIndex),
      );
    }
  };

  const handleSortFieldChange = (value: string) => {
    const fieldRef = value
      ? sortableFields().find(({ key }) => key === value)?.field
      : undefined;
    const current = controller.query().sort;
    if (!value) {
      controller.setSort(current.slice(1));
      return;
    }
    if (!fieldRef) return;
    const next = { field: fieldRef, direction: sortDirection() ?? "asc" };
    controller.setSort(
      current.length > 0 ? [next, ...current.slice(1)] : [next],
    );
  };

  const handleSortDirectionChange = (
    direction: Exclude<SortDirection, null>,
  ) => {
    const current = controller.query().sort;
    if (current.length === 0) return;
    controller.setSort([{ ...current[0], direction }, ...current.slice(1)]);
  };

  /* v8 ignore start */
  const handleSortMenuPointer = (event: PointerEvent) => {
    if (!showSortMenu()) return;
    if (!sortMenuRef || sortMenuRef.contains(event.target as Node)) return;
    setShowSortMenu(false);
  };

  const handleSortMenuKeydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      setShowSortMenu(false);
    }
  };
  /* v8 ignore stop */

  onMount(() => {
    /* v8 ignore start */
    if (typeof document === "undefined") return;
    /* v8 ignore stop */
    document.addEventListener("pointerdown", handleSortMenuPointer);
    document.addEventListener("keydown", handleSortMenuKeydown);
  });

  onCleanup(() => {
    /* v8 ignore start */
    if (typeof document === "undefined") return;
    /* v8 ignore stop */
    document.removeEventListener("pointerdown", handleSortMenuPointer);
    document.removeEventListener("keydown", handleSortMenuKeydown);
  });

  const updateColumnFilter = (field: string, value: string) => {
    setColumnFilters((prev) => {
      const next = { ...prev, [field]: value };
      controller.setFilters(filtersForValues(next));
      return next;
    });
  };

  const downloadCSV = async () => {
    // Use untrack and try-catch for robustness in handler
    try {
      const { fieldNames, formName, query, projection } = untrack(() => ({
        fieldNames: fields(),
        /* v8 ignore start */
        formName: props.entryForm?.name || "export",
        /* v8 ignore stop */
        query: controller.query(),
        projection: controller.projection(),
      }));

      const headers = ["id", ...fieldNames, "updated_at"];
      const parts: string[] = [];
      let after: string | undefined;
      let firstPage = true;
      do {
        const page = await entryApi.query(props.spaceId, {
          query,
          projection,
          limit: 100,
          ...(after ? { after } : {}),
        });
        const dataRows = page.rows.map((entry) =>
          formatCsvValues(
            entryResultToRecord(entry, formName),
            headers,
          )
        );
        /* v8 ignore start */
        parts.push(
          firstPage
            ? await encodeSpreadsheetCsvChunked(headers, dataRows)
            : await encodeSpreadsheetCsvDataRowsChunked(dataRows),
        );
        /* v8 ignore stop */
        firstPage = false;
        after = page.next;
        if (!page.has_more) break;
      } while (after);
      const csvContent = parts.join("\r\n");

      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.setAttribute("href", url);
      link.setAttribute("download", `${formName}_export.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      // Clean up the URL object after some time
      setTimeout(() => URL.revokeObjectURL(url), 100);
    } catch (err) {
      /* v8 ignore start */
      // biome-ignore lint/suspicious/noConsole: error reporting
      console.error("CSV Export failed:", err);
      setTableError(t("formTable.exportFailed"));
      /* v8 ignore stop */
    }
  };

  const handleCellUpdate = async (
    entryId: string,
    field: string,
    value: string,
  ) => {
    try {
      const currentRow = entries().find((item) => item.id === entryId);

      // Fetch the structured Entry to get its complete field map and revision.
      const entry = await entryApi.get(props.spaceId, entryId);
      /* v8 ignore start */
      const currentValue = formatValueForInput(
        currentRow?.properties?.[field],
      );
      if (currentValue === value) return;
      /* v8 ignore stop */
      const fields = { ...(entry.fields ?? {}), [field]: value };

      await entryApi.update(props.spaceId, entryId, {
        form: entry.form,
        fields,
        parent_revision_id: entry.revision_id,
      });
    } catch (err) {
      /* v8 ignore start */
      // biome-ignore lint/suspicious/noConsole: error logging
      console.error(t("formTable.updateFailed"), err);
      setTableError(
        formatUserFacingError(err, "formTable.updateFailed", "entry.update"),
      );
      return;
      /* v8 ignore stop */
    }

    try {
      await controller.invalidate();
    } catch {
      setTableError(t("errors.savedButRefreshFailed"));
    }
  };

  // Determine if a cell is being edited
  const isCellEditing = (id: string, field: string) =>
    isEditMode() && editingCell()?.id === id && editingCell()?.field === field;

  // --- Drag Selection Logic ---
  const [selection, setSelection] = createSignal<{
    start: { r: number; c: number } | null;
    end: { r: number; c: number } | null;
  }>({ start: null, end: null });
  const applySystemColumns = (selectedKeys: string[]) => {
    setVisibleSystemColumns(
      (["created_at", "updated_at"] as const).filter((field) =>
        selectedKeys.includes(field)
      ),
    );
    setSelection({ start: null, end: null });
  };
  const [isSelecting, setIsSelecting] = createSignal(false);
  const handleGlobalMouseUp = () => setIsSelecting(false);
  const handleGlobalKeyDown = async (e: KeyboardEvent) => {
    /* v8 ignore start */
    if ((e.ctrlKey || e.metaKey) && e.key === "c") {
      // If focus is in an input or textarea, let the default copy behavior handle it
      const active = document.activeElement;
      if (
        active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
      ) {
        return;
      }
      e.preventDefault();
      await copySelection();
    }
    /* v8 ignore stop */
  };

  onMount(() => {
    document.addEventListener("mouseup", handleGlobalMouseUp);
    document.addEventListener("keydown", handleGlobalKeyDown);
  });

  onCleanup(() => {
    document.removeEventListener("mouseup", handleGlobalMouseUp);
    document.removeEventListener("keydown", handleGlobalKeyDown);
  });

  const getRowData = (
    entry: EntryRecord,
    currentFields: string[],
    c1: number,
    c2: number,
  ) => {
    const columns = [
      ...currentFields.map((field) => ({ kind: "property" as const, field })),
      ...visibleSystemColumns().map((field) => ({
        kind: "system" as const,
        field,
      })),
    ];
    return columns.slice(c1, c2 + 1).map(({ kind, field }) =>
      kind === "property"
        ? formatValueForDisplay(entry.properties?.[field], "en-US", "")
        : formatDateLabel(entry[field])
    ).join("\t");
  };

  const copySelection = async () => {
    const sel = selection();
    /* v8 ignore start */
    if (!sel.start || !sel.end || editingCell()) return;
    /* v8 ignore stop */

    const r1 = Math.min(sel.start.r, sel.end.r);
    const r2 = Math.max(sel.start.r, sel.end.r);
    const c1 = Math.min(sel.start.c, sel.end.c);
    const c2 = Math.max(sel.start.c, sel.end.c);

    const currentEntries = processedEntries();
    const currentFields = fields();

    const rowsData = [];
    for (let r = r1; r <= r2; r++) {
      const entry = currentEntries[r];
      /* v8 ignore start */
      if (!entry) continue;
      /* v8 ignore stop */
      rowsData.push(getRowData(entry, currentFields, c1, c2));
    }

    try {
      await navigator.clipboard.writeText(rowsData.join("\n"));
    } catch (err) {
      /* v8 ignore start */
      // biome-ignore lint/suspicious/noConsole: debugging
      console.error(t("common.copy"), err);
      /* v8 ignore stop */
    }
  };

  const handleCellMouseDown = (r: number, c: number) => {
    // Only set start/end, don't set isSelecting yet to allow text selection
    setSelection({ start: { r, c }, end: { r, c } });
  };

  const handleCellMouseEnter = (e: MouseEvent, r: number, c: number) => {
    /* v8 ignore start */
    if (isSelecting()) {
      setSelection((prev) => ({ ...prev, end: { r, c } }));
    } else if (selection().start && e.buttons === 1) {
      // Start drag selection if moving between cells with button down
      setIsSelecting(true);
      setSelection((prev) => ({ ...prev, end: { r, c } }));
    }
    /* v8 ignore stop */
  };

  const isSelected = (r: number, c: number) => {
    const sel = selection();
    if (!sel.start || !sel.end) return false;
    const r1 = Math.min(sel.start.r, sel.end.r);
    const r2 = Math.max(sel.start.r, sel.end.r);
    const c1 = Math.min(sel.start.c, sel.end.c);
    const c2 = Math.max(sel.start.c, sel.end.c);
    return r >= r1 && r <= r2 && c >= c1 && c <= c2;
  };

  /* v8 ignore start */
  return (
    <div
      class={`flex-1 h-full overflow-auto ui-surface ${
        isSelecting() ? "select-none" : ""
      }`}
    >
      <div class="p-4 sm:p-6">
        <div class="formTableToolbar mb-4 sm:mb-6 flex flex-wrap justify-between items-start gap-3">
          <div
            class="flex flex-wrap items-center gap-2"
            aria-busy={queryLoading() || undefined}
          >
            <p class="ui-muted text-sm">
              {queryError()
                ? t("formTable.recordsError")
                : t("formTable.recordsFound", {
                  count: processedEntries().length,
                })}
            </p>
            {/* Inline spinner: table rows stay mounted during refetch. */}
            <Show when={queryLoading()}>
              <LocalBusyIndicator
                size="sm"
                label={t("formTable.loading")}
              />
            </Show>
          </div>
          <div class="formTableActions flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={downloadCSV}
              class="ui-button ui-button-secondary text-sm flex items-center gap-2"
            >
              <svg
                class="w-4 h-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <title>{t("formTable.downloadCsv")}</title>
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
                />
              </svg>
              {t("formTable.exportCsv")}
            </button>
            <button
              type="button"
              onClick={() => setIsEditMode(!isEditMode())}
              class={`ui-button text-sm flex items-center gap-2 ${
                isEditMode() ? "ui-button-primary" : "ui-button-secondary"
              }`}
              title={isEditMode()
                ? t("formTable.disableEditing")
                : t("formTable.enableEditing")}
            >
              {isEditMode()
                ? (
                  <svg
                    class="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <title>{t("formTable.unlocked")}</title>
                    <path
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      stroke-width="2"
                      d="M13.5 10.5V6.75a4.5 4.5 0 1 1 9 0v3.75M3.75 21.75h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H3.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z"
                    />
                  </svg>
                )
                : (
                  <svg
                    class="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <title>{t("formTable.locked")}</title>
                    <path
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      stroke-width="2"
                      d="M16.5 10.5V6.75a4.5 4.5 0 1 0-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-6.75a2.25 2.25 0 0 0-2.25-2.25H6.75a2.25 2.25 0 0 0-2.25 2.25v6.75a2.25 2.25 0 0 0 2.25 2.25Z"
                    />
                  </svg>
                )}
              {isEditMode() ? t("formTable.editable") : t("formTable.locked")}
            </button>
            <Show when={isEditMode() && props.onAddRow}>
              <button
                type="button"
                onClick={() => props.onAddRow?.()}
                class="ui-button ui-button-primary text-sm flex items-center gap-2"
              >
                <svg
                  class="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M12 4v16m8-8H4"
                  />
                </svg>
                {t("formTable.addRow")}
              </button>
            </Show>
          </div>
        </div>

        <Show when={tableError()}>
          <div
            class="ui-alert ui-alert-error flex flex-wrap items-center justify-between gap-3"
            role="alert"
          >
            <span>{tableError()}</span>
            <IconButton
              icon="close"
              label={t("common.close")}
              title={t("common.close")}
              onClick={() => setTableError(null)}
            />
          </div>
        </Show>

        <Show when={queryError()}>
          <div
            class="ui-alert ui-alert-error flex flex-wrap items-center justify-between gap-3"
            role="alert"
          >
            <span>{t("formTable.loadRecordsError")}</span>
            <button
              class="btn"
              type="button"
              onClick={() => void controller.load()}
            >
              {t("common.retry")}
            </button>
          </div>
        </Show>

        <div class="mb-4 ui-card ui-stack-sm">
          <div class="flex flex-wrap items-center gap-2 justify-between">
            <input
              type="text"
              placeholder={t("formTable.globalSearch")}
              aria-label={t("formTable.globalSearch")}
              class="ui-input w-full max-w-md"
              value={controller.query().text ?? ""}
              onInput={(e) => controller.setText(e.currentTarget.value)}
            />
            <div class="flex flex-wrap gap-2">
              <div
                class="ui-menu"
                ref={(el) => {
                  sortMenuRef = el;
                }}
              >
                <button
                  type="button"
                  class="ui-button ui-button-secondary text-sm"
                  onClick={() => setShowSortMenu((value) => !value)}
                  aria-label={t("formTable.sortMenu")}
                  aria-expanded={showSortMenu()}
                >
                  {t("formTable.sort")}
                </button>
                <Show when={showSortMenu()}>
                  <div class="ui-menu-panel">
                    <div class="ui-menu-section">
                      <p class="ui-menu-title">{t("formTable.sortField")}</p>
                      <select
                        aria-label={t("formTable.sortField")}
                        class="ui-input"
                        value={sortField() ?? ""}
                        onChange={(e) =>
                          handleSortFieldChange(e.currentTarget.value)}
                      >
                        <option value="">{t("formTable.none")}</option>
                        <For each={sortableFields()}>
                          {(field) => (
                            <option value={field.key}>{field.label}</option>
                          )}
                        </For>
                      </select>
                    </div>
                    <div class="ui-menu-section">
                      <p class="ui-menu-title">{t("formTable.direction")}</p>
                      <div class="ui-menu-options">
                        <label class="ui-radio">
                          <input
                            type="radio"
                            name="sort-direction"
                            value="asc"
                            checked={sortDirection() === "asc"}
                            onChange={() => handleSortDirectionChange("asc")}
                          />
                          <span>{t("formTable.ascending")}</span>
                        </label>
                        <label class="ui-radio">
                          <input
                            type="radio"
                            name="sort-direction"
                            value="desc"
                            checked={sortDirection() === "desc"}
                            onChange={() => handleSortDirectionChange("desc")}
                          />
                          <span>{t("formTable.descending")}</span>
                        </label>
                      </div>
                    </div>
                  </div>
                </Show>
              </div>
              <EntryTableColumnPicker
                options={systemColumnOptions}
                onApply={applySystemColumns}
              />
              <button
                type="button"
                class={`ui-button text-sm ${
                  showColumnFilters()
                    ? "ui-button-primary"
                    : "ui-button-secondary"
                }`}
                ref={(el) => {
                  filterToggleRef = el;
                }}
                aria-expanded={showColumnFilters()}
                aria-controls="form-table-mobile-filters form-table-desktop"
                onClick={handleFilterToggle}
              >
                {t("formTable.filter")}
              </button>
            </div>
          </div>
        </div>

        <Show when={showColumnFilters()}>
          <div class="ui-table-mobile-filters" id="form-table-mobile-filters">
            <For each={filterableFields()}>
              {(field) => (
                <label class="ui-table-mobile-filter">
                  <span>{field.label}</span>
                  <input
                    type="text"
                    class="ui-input ui-input-sm"
                    placeholder={t("formTable.columnFilter")}
                    aria-label={`${field.label} ${t("formTable.columnFilter")}`}
                    value={columnFilters()[field.key] || ""}
                    onInput={(event) =>
                      updateColumnFilter(field.key, event.currentTarget.value)}
                  />
                </label>
              )}
            </For>
          </div>
        </Show>

        <div
          class="ui-table-wrapper ui-table-desktop overflow-x-auto"
          id="form-table-desktop"
        >
          <table class="ui-table">
            <thead class="ui-table-head">
              <tr>
                <th
                  scope="col"
                  class="ui-table-header-cell w-10 sticky top-0 z-10"
                  aria-label={t("formTable.actions")}
                >
                  <span class="sr-only">{t("formTable.actions")}</span>
                </th>
                <For each={fields()}>
                  {(field) => (
                    <th
                      scope="col"
                      class="ui-table-header-cell sticky top-0 z-10"
                    >
                      <div class="flex flex-col gap-2">
                        <button
                          type="button"
                          class="ui-table-header-button select-none"
                          onClick={() => {
                            const capability = capabilityForFormField(field);
                            if (capability) handleHeaderClick(capability.field);
                          }}
                        >
                          {formFieldLabel(field)}
                          <SortIcon
                            active={sortField() === queryKeyForFormField(field)}
                            direction={sortDirection()}
                          />
                        </button>
                        <Show
                          when={showColumnFilters() &&
                            capabilityForFormField(field)?.filterable}
                        >
                          <input
                            type="text"
                            class="ui-input ui-input-sm ui-table-filter text-xs"
                            placeholder={t("formTable.columnFilter")}
                            aria-label={`${formFieldLabel(field)} ${
                              t("formTable.columnFilter")
                            }`}
                            value={columnFilters()[
                              queryKeyForFormField(field)
                            ] ||
                              ""}
                            onInput={(e) =>
                              updateColumnFilter(
                                queryKeyForFormField(field),
                                e.currentTarget.value,
                              )}
                            onClick={(e) => e.stopPropagation()}
                          />
                        </Show>
                      </div>
                    </th>
                  )}
                </For>

                <For each={visibleSystemColumns()}>
                  {(field) => (
                    <th
                      scope="col"
                      class="ui-table-header-cell sticky top-0 z-10"
                    >
                      <div class="flex flex-col gap-2">
                        <Show
                          when={field === "updated_at"}
                          fallback={<span>{systemColumnLabel(field)}</span>}
                        >
                          <button
                            type="button"
                            class="ui-table-header-button select-none"
                            onClick={() => handleHeaderClick({ kind: field })}
                          >
                            {systemColumnLabel(field)}
                            <SortIcon
                              active={sortField() ===
                                queryFieldKey({ kind: field })}
                              direction={sortDirection()}
                            />
                          </button>
                        </Show>
                        <Show
                          when={field === "updated_at" && showColumnFilters()}
                        >
                          <input
                            type="text"
                            class="ui-input ui-input-sm ui-table-filter text-xs"
                            placeholder={t("formTable.columnFilter")}
                            aria-label={`${systemColumnLabel(field)} ${
                              t("formTable.columnFilter")
                            }`}
                            value={columnFilters()[
                              queryFieldKey({ kind: field })
                            ] || ""}
                            onInput={(event) =>
                              updateColumnFilter(
                                queryFieldKey({ kind: field }),
                                event.currentTarget.value,
                              )}
                            onClick={(event) => event.stopPropagation()}
                          />
                        </Show>
                      </div>
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody class="ui-table-body">
              <For each={processedEntries()}>
                {(entry, rowIndex) => (
                  <tr class="ui-table-row">
                    <td class="ui-table-cell ui-table-cell-muted whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => props.onEntryClick(entry.id)}
                        class="ui-button ui-button-secondary ui-button-sm inline-flex items-center gap-2 text-xs"
                        title={t("formTable.viewEntry")}
                        aria-label={t("formTable.viewEntry")}
                      >
                        <svg
                          class="w-4 h-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <title>{t("formTable.viewEntry")}</title>
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                          />
                        </svg>
                        <span>{t("formTable.view")}</span>
                      </button>
                    </td>
                    <For each={fields()}>
                      {(field, fieldIndex) => (
                        // biome-ignore lint/a11y/useKeyWithClickEvents: drag select is mouse-only for now
                        <td
                          class={`ui-table-cell ui-table-cell-muted whitespace-nowrap ${
                            isSelected(rowIndex(), fieldIndex())
                              ? "ui-table-cell-selected"
                              : ""
                          }`}
                          onMouseDown={() =>
                            handleCellMouseDown(rowIndex(), fieldIndex())}
                          onMouseEnter={(e) =>
                            handleCellMouseEnter(
                              e,
                              rowIndex(),
                              fieldIndex(),
                            )}
                          onClick={(e) => {
                            if (
                              isEditMode() &&
                              canEditField(field, entry.properties?.[field])
                            ) {
                              e.stopPropagation();
                              setEditingCell({ id: entry.id, field });
                            }
                          }}
                        >
                          <Show
                            when={isCellEditing(entry.id, field)}
                            fallback={formatValueForDisplay(
                              entry.properties?.[field],
                            )}
                          >
                            <input
                              value={formatValueForInput(
                                entry.properties?.[field],
                              )}
                              onBlur={(e) => {
                                const newVal = e.currentTarget.value;
                                handleCellUpdate(entry.id, field, newVal);
                                if (
                                  editingCell()?.id === entry.id &&
                                  editingCell()?.field === field
                                ) {
                                  setEditingCell(null);
                                }
                              }}
                              onKeyDown={(e) =>
                                e.key === "Enter" && e.currentTarget.blur()}
                              class="ui-table-cell-input"
                              autofocus
                              aria-label={formFieldLabel(field)}
                              onClick={(e) => e.stopPropagation()}
                            />
                          </Show>
                        </td>
                      )}
                    </For>
                    <For each={visibleSystemColumns()}>
                      {(field, systemIndex) => {
                        const columnIndex = () =>
                          fields().length +
                          systemIndex();
                        return (
                          <td
                            class={`ui-table-cell ui-table-cell-muted whitespace-nowrap ${
                              isSelected(rowIndex(), columnIndex())
                                ? "ui-table-cell-selected"
                                : ""
                            }`}
                            onMouseDown={() =>
                              handleCellMouseDown(rowIndex(), columnIndex())}
                            onMouseEnter={(event) =>
                              handleCellMouseEnter(
                                event,
                                rowIndex(),
                                columnIndex(),
                              )}
                          >
                            {formatDateLabel(entry[field])}
                          </td>
                        );
                      }}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <div
          class="ui-table-mobile-list"
          role="list"
          aria-label={t("formTable.mobileList")}
        >
          <For each={processedEntries()}>
            {(entry) => (
              <article class="ui-table-mobile-card" role="listitem">
                <div class="ui-table-mobile-card-header">
                  <button
                    type="button"
                    class="ui-button ui-button-secondary ui-button-sm"
                    onClick={() => props.onEntryClick(entry.id)}
                    aria-label={t("formTable.viewEntry")}
                  >
                    {t("formTable.view")}
                  </button>
                </div>
                <dl class="ui-table-mobile-fields">
                  <For each={fields().slice(0, 3)}>
                    {(field) => (
                      <div class="ui-table-mobile-field">
                        <dt>{formFieldLabel(field)}</dt>
                        <dd>
                          <Show
                            when={isCellEditing(entry.id, field)}
                            fallback={
                              <Show
                                when={isEditMode() &&
                                  canEditField(
                                    field,
                                    entry.properties?.[field],
                                  )}
                                fallback={
                                  <span class="ui-table-mobile-value">
                                    {formatValueForDisplay(
                                      entry.properties?.[field],
                                    )}
                                  </span>
                                }
                              >
                                <button
                                  type="button"
                                  class="ui-table-mobile-value"
                                  aria-label={mobileEditValueLabel(
                                    field,
                                    entry.properties?.[field],
                                  )}
                                  onClick={() =>
                                    setEditingCell({ id: entry.id, field })}
                                >
                                  {formatValueForDisplay(
                                    entry.properties?.[field],
                                  )}
                                </button>
                              </Show>
                            }
                          >
                            <input
                              value={formatValueForInput(
                                entry.properties?.[field],
                              )}
                              class="ui-table-cell-input"
                              autofocus
                              aria-label={formFieldLabel(field)}
                              onBlur={(event) => {
                                void handleCellUpdate(
                                  entry.id,
                                  field,
                                  event.currentTarget.value,
                                );
                                setEditingCell(null);
                              }}
                              onKeyDown={(event) =>
                                event.key === "Enter" &&
                                event.currentTarget.blur()}
                            />
                          </Show>
                        </dd>
                      </div>
                    )}
                  </For>
                  <For each={visibleSystemColumns()}>
                    {(field) => (
                      <div class="ui-table-mobile-field">
                        <dt>{systemColumnLabel(field)}</dt>
                        <dd>{formatDateLabel(entry[field])}</dd>
                      </div>
                    )}
                  </For>
                </dl>
                <Show when={fields().length > 3}>
                  <details class="ui-table-mobile-more">
                    <summary>
                      {t(
                        fields().length - 3 === 1
                          ? "formTable.showMoreField"
                          : "formTable.showMoreFields",
                        {
                          count: fields().length - 3,
                        },
                      )}
                    </summary>
                    <dl class="ui-table-mobile-fields ui-table-mobile-extra-fields">
                      <For each={fields().slice(3)}>
                        {(field) => (
                          <div class="ui-table-mobile-field">
                            <dt>{formFieldLabel(field)}</dt>
                            <dd>
                              <Show
                                when={isCellEditing(entry.id, field)}
                                fallback={
                                  <Show
                                    when={isEditMode() &&
                                      canEditField(
                                        field,
                                        entry.properties?.[field],
                                      )}
                                    fallback={
                                      <span class="ui-table-mobile-value">
                                        {formatValueForDisplay(
                                          entry.properties?.[field],
                                        )}
                                      </span>
                                    }
                                  >
                                    <button
                                      type="button"
                                      class="ui-table-mobile-value"
                                      aria-label={mobileEditValueLabel(
                                        field,
                                        entry.properties?.[field],
                                      )}
                                      onClick={() =>
                                        setEditingCell({ id: entry.id, field })}
                                    >
                                      {formatValueForDisplay(
                                        entry.properties?.[field],
                                      )}
                                    </button>
                                  </Show>
                                }
                              >
                                <input
                                  value={formatValueForInput(
                                    entry.properties?.[field],
                                  )}
                                  class="ui-table-cell-input"
                                  autofocus
                                  aria-label={formFieldLabel(field)}
                                  onBlur={(event) => {
                                    void handleCellUpdate(
                                      entry.id,
                                      field,
                                      event.currentTarget.value,
                                    );
                                    setEditingCell(null);
                                  }}
                                  onKeyDown={(event) =>
                                    event.key === "Enter" &&
                                    event.currentTarget.blur()}
                                />
                              </Show>
                            </dd>
                          </div>
                        )}
                      </For>
                    </dl>
                  </details>
                </Show>
              </article>
            )}
          </For>
        </div>
        <ResultPagination
          class="form-table-pagination"
          canPrevious={controller.canGoPrevious()}
          canNext={controller.hasMore()}
          busy={controller.loading()}
          previousLabel={t("common.previous")}
          nextLabel={t("common.next")}
          ariaLabel={t("formTable.pagination")}
          onPrevious={() => void controller.previous()}
          onNext={() => void controller.next()}
        />
      </div>
    </div>
  );
}
/* v8 ignore stop */
