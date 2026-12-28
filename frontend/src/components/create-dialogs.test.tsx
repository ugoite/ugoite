import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import {
  CreateEntryDialog,
  CreateFormDialog,
  EditFormDialog,
} from "./create-dialogs";
import { setLocale } from "~/lib/i18n";
import { entryApi } from "~/lib/entry-api";
import type { Form } from "~/lib/types";

vi.mock("~/lib/entry-api", () => ({
  entryApi: { query: vi.fn(), get: vi.fn() },
}));

const entryQueryMock = vi.mocked(entryApi.query);
const entryGetMock = vi.mocked(entryApi.get);

beforeEach(() => {
  vi.restoreAllMocks();
  entryQueryMock.mockReset();
  entryGetMock.mockReset();
  setLocale("en");
});

describe("CreateFormDialog", () => {
  const columnTypes = ["string", "double", "boolean"];

  it("stores a Tool Package as a string field with its semantic role", async () => {
    const onSubmit = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "ExpenseTool" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    fireEvent.input(screen.getByPlaceholderText("Column Name"), {
      target: { value: "Source" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Field type" }), {
      target: { value: "__ugoite_tool_package__" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        name: "ExpenseTool",
        fields: {
          Source: {
            type: "string",
            required: false,
            semantic_role: "ugoite.tool.package",
            target_form: undefined,
            items: undefined,
          },
        },
      }))
    );
  });

  it("blocks duplicate submissions while the create request is pending", async () => {
    let resolveSubmit: (() => void) | undefined;
    const onSubmit = vi.fn(() =>
      new Promise<void>((resolve) => {
        resolveSubmit = resolve;
      })
    );
    const { container } = render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Work" },
    });

    const submit = screen.getByRole("button", { name: "Create Form" });
    const dialog = screen.getByRole("dialog");
    submit.focus();
    fireEvent.click(submit);
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText("Name", { exact: true })).toBeDisabled();
    expect(screen.getByRole("button", { name: "+ Add Column" }))
      .toBeDisabled();
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog).toHaveFocus();
    fireEvent.submit(container.querySelector("form")!);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    resolveSubmit?.();
    await waitFor(() => expect(submit).not.toHaveAttribute("aria-busy"));
  });

  it("returns focus to the submit action when a create request fails", async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error("Request failed"));
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));
    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Work" },
    });

    const submit = screen.getByRole("button", { name: "Create Form" });
    fireEvent.click(submit);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(submit).toHaveFocus();
    });
  });

  it("fills editable Tool preset columns without creating the Form", async () => {
    const onSubmit = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Tool preset" }));

    expect(screen.queryByRole("button", { name: "Tool preset" }))
      .not.toBeInTheDocument();
    expect(
      (screen.getAllByPlaceholderText("Column Name") as HTMLInputElement[])
        .map((input) => input.value),
    ).toEqual(["Name", "Description", "Tool"]);
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Tools" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        fields: {
          Name: {
            type: "string",
            required: true,
            semantic_role: undefined,
            target_form: undefined,
            items: undefined,
          },
          Description: {
            type: "string",
            required: false,
            semantic_role: undefined,
            target_form: undefined,
            items: undefined,
          },
          Tool: {
            type: "string",
            required: true,
            semantic_role: "ugoite.tool.package",
            target_form: undefined,
            items: undefined,
          },
        },
      }))
    );
  });

  it("hides the Tool preset after a column is added", () => {
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    expect(screen.getByRole("button", { name: "Tool preset" }))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ Add Column" }));
    expect(screen.queryByRole("button", { name: "Tool preset" }))
      .not.toBeInTheDocument();
  });

  it("limits a Form draft to one Tool Package field", () => {
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "+ Add Column" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add Column" }));
    const fieldTypes = screen.getAllByRole("combobox", { name: "Field type" });
    fireEvent.change(fieldTypes[0], {
      target: { value: "__ugoite_tool_package__" },
    });

    const packageOption = within(fieldTypes[1]).getByRole("option", {
      name: "Tool",
    });
    expect(packageOption).toBeDisabled();
  });

  it("keeps the empty Form editor action-first without empty-state copy or card chrome", () => {
    const { container } = render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    expect(screen.queryByText("No columns defined")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Add Column" }))
      .toBeInTheDocument();
    expect(container.querySelector(".ui-card")).toBeNull();
  });

  it("keeps form dialog actions at their intrinsic height", () => {
    const { container } = render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));
    expect(container.querySelector("form")).toHaveClass(
      "ui-dialog-form-content",
    );
  });

  it("maintains focus on column name input when typing", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    // Enter entryForm name
    const nameInput = screen.getByLabelText("Name", { exact: true });
    fireEvent.input(nameInput, { target: { value: "TestForm" } });

    // Add a column
    const addButton = screen.getByText("+ Add Column");
    fireEvent.click(addButton);

    // Find the column name input
    const columnInput = screen.getByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement;
    columnInput.focus();
    expect(document.activeElement).toBe(columnInput);

    // Type the first character
    fireEvent.input(columnInput, { target: { value: "f" } });

    // Check if focus is STILL on the input
    // In the buggy version using <For>, this should FAIL because the input is recreated
    expect(document.activeElement).toBe(columnInput);

    // Type the second character
    fireEvent.input(columnInput, { target: { value: "fi" } });
    expect(document.activeElement).toBe(columnInput);
  });

  it("keeps field type selection clear without helper copy", async () => {
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={[
          "string",
          "markdown",
          "row_reference",
          "date",
          "timestamp_tz",
        ]}
        formNames={["Project"]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));
    expect(screen.getByRole("textbox", { name: "Column Name" }))
      .toBeInTheDocument();
    const type = screen.getByRole("combobox", { name: "Field type" });
    expect(type).not.toHaveAttribute("aria-describedby");
    expect(type).toHaveValue("string");

    fireEvent.change(type, { target: { value: "markdown" } });
    expect(type).toHaveValue("markdown");

    fireEvent.change(type, { target: { value: "row_reference" } });
    expect(type).toHaveValue("row_reference");
    expect(screen.getByPlaceholderText("e.g. Project")).toBeInTheDocument();

    fireEvent.change(type, { target: { value: "date" } });
    expect(type).toHaveValue("date");

    fireEvent.change(type, { target: { value: "timestamp_tz" } });
    expect(type).toHaveValue("timestamp_tz");
  });

  it("names the dialog and traps keyboard focus until it closes", async () => {
    const onClose = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={vi.fn()}
      />
    ));

    const dialog = screen.getByRole("dialog", { name: "Create New Form" });
    const nameInput = screen.getByLabelText("Name", { exact: true });
    fireEvent.input(nameInput, { target: { value: "Work" } });
    const submit = screen.getByRole("button", { name: "Create Form" });
    await waitFor(() => expect(document.activeElement).toBe(nameInput));

    submit.focus();
    fireEvent.keyDown(submit, { key: "Tab" });
    expect(document.activeElement).toBe(nameInput);
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog).toHaveAttribute("aria-modal", "true");
  });

  it("keeps complex field type selection free of repeated helper copy", async () => {
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={["binary", "object_list"]}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));
    const type = screen.getByRole("combobox", { name: "Field type" });
    fireEvent.change(type, { target: { value: "binary" } });
    expect(type).toHaveValue("binary");

    fireEvent.change(type, { target: { value: "object_list" } });
    expect(type).toHaveValue("object_list");
  });

  it("configures scalar and typed-list Asset fields without a target Form", () => {
    const onSubmit = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={["asset_reference", "list"]}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Samples" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    fireEvent.input(screen.getByPlaceholderText("Column Name"), {
      target: { value: "thumbnail" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Field type" }), {
      target: { value: "asset_reference" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    const fieldTypes = screen.getAllByRole("combobox", { name: "Field type" });
    fireEvent.input(screen.getAllByPlaceholderText("Column Name")[1], {
      target: { value: "documents" },
    });
    fireEvent.change(fieldTypes[1], { target: { value: "list" } });
    fireEvent.change(
      screen.getByRole("combobox", { name: "List item type" }),
      { target: { value: "asset_reference" } },
    );

    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      fields: {
        thumbnail: { type: "asset_reference", required: false },
        documents: {
          type: "list",
          required: false,
          items: { type: "asset_reference" },
        },
      },
    }));
  });

  it("REQ-FE-039: blocks reserved metadata column names", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "TestForm" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    const columnInput = screen.getByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement;
    fireEvent.input(columnInput, { target: { value: "id" } });

    expect(screen.getByText("Reserved metadata column name"))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create Form" })).toBeDisabled();
  });

  it("REQ-FE-039: hides reserved-name guidance until a reserved name is entered in create form", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "TestForm" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    const columnInput = screen.getByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement;

    expect(
      screen.queryByText(
        /Reserved metadata columns are system-owned and cannot be used/,
      ),
    ).not.toBeInTheDocument();

    fireEvent.input(columnInput, { target: { value: "id" } });
    expect(screen.getByText("Reserved metadata column name"))
      .toBeInTheDocument();
    expect(columnInput).toHaveAttribute("aria-describedby");

    fireEvent.input(columnInput, { target: { value: "summary" } });
    expect(
      screen.queryByText(
        /Reserved metadata columns are system-owned and cannot be used/,
      ),
    ).not.toBeInTheDocument();

    fireEvent.input(columnInput, { target: { value: "id" } });
    expect(screen.getByText("Reserved metadata column name"))
      .toBeInTheDocument();
  });

  it("REQ-FE-055: keeps create-form column inputs readable on narrow layouts", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));

    const columnInput = screen.getByPlaceholderText("Column Name");
    expect(columnInput).toHaveClass("w-full");
    expect(columnInput).toHaveClass("sm:min-w-[14rem]");
    expect(columnInput).toHaveClass("sm:flex-1");
    expect(columnInput.parentElement).toHaveClass("flex-col");
    expect(columnInput.parentElement).toHaveClass("sm:flex-row");
    const controls = columnInput.nextElementSibling;
    expect(controls).toHaveClass("grid");
    expect(controls).toHaveClass("grid-cols-[minmax(0,1fr)_auto]");
  });

  it("REQ-UX-ENTRY-001: renders create-form fields as plain FieldStack rows without card sections", async () => {
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));

    const list = screen.getByRole("list", { name: "Columns" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    // Plain rows: editors and guidance render without card chrome.
    expect(list.querySelector(".ui-card")).toBeNull();
    expect(screen.getByPlaceholderText("Column Name")).toBeInTheDocument();
  });

  it("creates form with valid name and fields", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "NewForm" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    const columnInput = screen.getByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement;
    fireEvent.input(columnInput, { target: { value: "field1" } });

    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "NewForm",
        fields: expect.objectContaining({ field1: expect.any(Object) }),
      }),
    );
  });

  it("rejects names with spaces before making a request and focuses the field", () => {
    const onSubmit = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    const nameInput = screen.getByLabelText("Name", { exact: true });
    fireEvent.input(nameInput, { target: { value: "Audit Notes" } });

    expect(screen.getByText(
      "Use 1–128 ASCII letters, digits, '-' or '_' only; spaces are not allowed.",
    )).toBeInTheDocument();
    expect(screen.queryByText(
      /Reserved metadata columns are system-owned and cannot be used/,
    )).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(document.activeElement).toBe(nameInput);
  });

  it.each(["SQL", "User", "UserGroup"])(
    "rejects reserved metadata form name %s",
    (reservedName) => {
      const onSubmit = vi.fn();
      render(() => (
        <CreateFormDialog
          open={true}
          columnTypes={columnTypes}
          formNames={[]}
          onClose={vi.fn()}
          onSubmit={onSubmit}
        />
      ));

      fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
        target: { value: reservedName },
      });

      expect(screen.getByText("Reserved metadata form name"))
        .toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Create Form" }));
      expect(onSubmit).not.toHaveBeenCalled();
    },
  );

  it("rejects an existing form name before making a request", () => {
    const onSubmit = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "ExistingForm" },
    });

    expect(screen.getByText("A Form with this name already exists."))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("REQ-FE-043: create-form dialog renders rejected submit errors inline", async () => {
    const onSubmit = vi.fn().mockRejectedValue(
      new Error("Form already exists"),
    );
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "NewForm" },
    });
    fireEvent.click(screen.getByText("+ Add Column"));
    fireEvent.input(screen.getByPlaceholderText("Column Name"), {
      target: { value: "field1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Form already exists",
    );
  });

  it("removes a column from create form dialog", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));
    expect(screen.getByPlaceholderText("Column Name")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove column" }));
    expect(screen.queryByPlaceholderText("Column Name")).not
      .toBeInTheDocument();
  });

  it("REQ-FE-044: localizes create-form dialog copy in Japanese", async () => {
    setLocale("ja");
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateFormDialog
        open={true}
        columnTypes={columnTypes}
        formNames={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    expect(screen.getByRole("heading", { name: "新しいフォームを作成" }))
      .toBeInTheDocument();
    expect(screen.getByLabelText("名前")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ カラムを追加" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "フォームを作成" }))
      .toBeInTheDocument();
  });
});

describe("CreateEntryDialog", () => {
  it("keeps keyboard focus inside and closes from a dialog control", () => {
    const onClose = vi.fn();
    render(() => (
      <CreateEntryDialog
        open={true}
        forms={[
          {
            name: "Notes",
            version: 1,
            fields: {},
            template: "",
            allow_extra_attributes: "deny" as const,
          },
        ]}
        onClose={onClose}
        onSubmit={vi.fn()}
      />
    ));

    const firstControl = screen.getByRole("combobox", { name: "Form *" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    const submit = screen.getByRole("button", { name: "Create" });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(submit).toHaveFocus();

    fireEvent.keyDown(submit, { key: "Tab" });
    expect(firstControl).toHaveFocus();

    fireEvent.keyDown(firstControl, { key: "Tab", shiftKey: true });
    expect(submit).toHaveFocus();

    fireEvent.keyDown(submit, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("REQ-FE-037: requires form selection before creating an entry", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms: Form[] = [
      {
        name: "Meeting",
        version: 1,
        fields: { Date: { type: "date", required: true } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
      {
        name: "Task",
        version: 1,
        fields: { Status: { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    expect(
      screen.getByRole("dialog", { name: "Create New Entry" }),
    ).toBeInTheDocument();
    // Title-less Entry: no title input is rendered.
    expect(
      screen.queryByPlaceholderText("Enter entry title..."),
    ).not.toBeInTheDocument();
    expect(document.querySelector("#entry-title")).toBeNull();

    const createButton = screen.getByRole("button", { name: "Create" });
    expect(createButton).toBeDisabled();
    const inputMode = screen.getByRole("group", { name: "Input mode" });
    const webFormMode = within(inputMode).getByRole("button", {
      name: "Web form",
    });
    const chatMode = within(inputMode).getByRole("button", { name: "Chat" });
    expect(webFormMode).toHaveAttribute("aria-pressed", "true");
    expect(chatMode).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chatMode);
    expect(chatMode).toHaveAttribute("aria-pressed", "true");
    expect(webFormMode).toHaveAttribute("aria-pressed", "false");

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Meeting" },
    });
    expect(createButton).not.toBeDisabled();
  });

  it("allows an empty title after selecting a form", async () => {
    const onSubmit = vi.fn();
    const forms: Form[] = [
      {
        name: "Notes",
        version: 1,
        fields: {},
        template: "# Notes\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    // Entries have no intrinsic title, so no title input exists.
    expect(
      screen.queryByPlaceholderText("Enter entry title..."),
    ).not.toBeInTheDocument();
    expect(document.querySelector("#entry-title")).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Notes" },
    });

    const createButton = screen.getByRole("button", { name: "Create" });
    expect(createButton).toBeEnabled();
    fireEvent.click(createButton);

    expect(onSubmit).toHaveBeenCalledWith("Notes", {}, "webform");
  });

  it("REQ-FE-037: blocks submission when required fields are empty", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { Status: { type: "string", required: true } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    const createButton = screen.getByRole("button", { name: "Create" });
    fireEvent.click(createButton);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText("Please fill required fields: Status."))
      .toBeInTheDocument();
  });

  it("REQ-FE-043: create-entry dialog renders rejected submit errors inline", async () => {
    const onSubmit = vi.fn().mockRejectedValue(
      new Error("Entry already exists"),
    );
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { Summary: { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Entry already exists",
    );
  });

  it("REQ-FE-037: pre-fills defaults for required fields", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Event",
        version: 1,
        fields: {
          Date: { type: "date", required: true },
          Time: { type: "time", required: true },
          StartsAt: { type: "timestamp", required: true },
          Count: { type: "integer", required: true },
        },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Event" },
    });

    const dateInput = screen.getByLabelText(/Date/);
    const timeInput = screen.getByLabelText(/Time/);
    const startsAtInput = screen.getByLabelText(/StartsAt/);
    const countInput = screen.getByLabelText(/Count/);

    expect((dateInput as HTMLInputElement).value).not.toBe("");
    expect((timeInput as HTMLInputElement).value).not.toBe("");
    expect((startsAtInput as HTMLInputElement).value).toMatch(
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/,
    );
    expect((countInput as HTMLInputElement).value).toBe("0");
  });

  it("REQ-FE-037: does not default or require deprecated fields in webform mode", async () => {
    const onSubmit = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          RetiredAt: { type: "date", required: true, deprecated: true },
        },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    expect(screen.getByLabelText(/RetiredAt/)).toHaveValue("");
    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Active summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      { Summary: "Active summary" },
      "webform",
    );
  });

  it("REQ-FE-037: does not block webform submission on a deprecated row reference", async () => {
    const onSubmit = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Retired: {
            type: "row_reference",
            required: true,
            deprecated: true,
            target_form: "Legacy",
          },
        },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        spaceId="default"
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Active summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      { Summary: "Active summary" },
      "webform",
    );
  });

  it("REQ-FE-037: keeps numeric and temporal fields writable while editing", async () => {
    const onSubmit = vi.fn();
    const forms = [
      {
        name: "Event",
        version: 1,
        fields: {
          Amount: { type: "double", required: false },
          StartedAt: { type: "timestamp_tz", required: false },
        },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Event" },
    });

    const amount = screen.getByLabelText(/Amount/);
    expect(amount).toHaveAttribute("type", "text");
    expect(amount).toHaveAttribute("inputmode", "decimal");
    fireEvent.input(amount, { target: { value: "12." } });
    expect(amount).toHaveValue("12.");

    const startedAt = screen.getByLabelText(/StartedAt/);
    expect(startedAt).toHaveAttribute("type", "datetime-local");
    const startedAtValue = "2026-07-18T12:34:56.123";
    fireEvent.input(startedAt, {
      target: { value: startedAtValue },
    });
    expect(startedAt).toHaveValue(startedAtValue);

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(onSubmit).toHaveBeenCalledWith(
      "Event",
      {
        Amount: "12.",
        StartedAt: startedAtValue,
      },
      "webform",
    );
  });

  it("REQ-FE-037: renders optional fields in webform mode", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { Summary: { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    const summaryInput = screen.getByLabelText(/Summary/);
    expect(summaryInput).toBeInTheDocument();
    fireEvent.input(summaryInput, { target: { value: "Optional summary" } });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      expect.objectContaining({ Summary: "Optional summary" }),
      "webform",
    );
  });

  it("REQ-FE-037: sanitizes webform field ids for labels", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { "Due Date / ETA": { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    const scheduleInput = screen.getByLabelText(/Due Date \/ ETA/);
    expect(scheduleInput).toHaveAttribute("id", "webform-0-due-date-eta");
  });

  it("REQ-FE-037: falls back to a stable id when a field name slug is empty", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { "!!!": { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    const fallbackInput = screen.getByRole("textbox", { name: /!!!/ });
    expect(fallbackInput).toHaveAttribute("id", "webform-0-field");
  });

  it("REQ-FE-053: renders English entry guidance across supported input modes", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Done: { type: "boolean", required: false },
          Tags: { type: "list", required: false },
          Project: {
            type: "row_reference",
            required: false,
            target_form: "Project",
          },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    expect(
      screen.getByText(
        "Fill attributes in the form below. Required fields must be completed before creation.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "In form/chat mode, search the target form and choose a match. Ugoite still stores the stable entry_id underneath.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    expect(
      screen.getByRole("button", { name: /^Summary/ }),
    ).toHaveAttribute("aria-current", "step");
    expect(
      screen.getByText(
        "Chat walks through each field one at a time. Required fields must be answered before creation, and optional fields can be skipped.",
      ),
    ).toBeInTheDocument();
  });

  it("routes Row Reference selection through the target Form EntryQuery", async () => {
    entryQueryMock.mockResolvedValue({
      rows: [{
        id: "entry-project-1",
        form_id: "form-project",
        revision_id: "revision-1",
        created_at_micros: 1_772_960_000_000_000,
        updated_at_micros: 1_772_960_000_000_000,
        preview: "Project Alpha",
      }],
      has_more: false,
    });
    entryGetMock.mockResolvedValue({
      id: "entry-project-1",
      form: "Project",
      content: "",
      frontmatter: { Name: "Project Alpha" },
      revision_id: "revision-1",
      created_at: "2026-03-01T00:00:00Z",
      updated_at: "2026-03-01T00:00:00Z",
    });
    const onSubmit = vi.fn();
    const forms: Form[] = [
      {
        id: "form-task",
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Project: {
            type: "row_reference",
            required: true,
            target_form: "Project",
          },
        },
        template: "# Task",
        allow_extra_attributes: "deny" as const,
      },
      {
        id: "form-project",
        name: "Project",
        version: 1,
        fields: {
          Name: { type: "string", required: true },
        },
        template: "# Project",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        spaceId="default"
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Track the launch" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Select entry" }));

    expect(await screen.findByText("Project Alpha")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use this entry" }));
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      {
        Summary: "Track the launch",
        Project: "entry-project-1",
      },
      "webform",
    );
    expect(entryQueryMock).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({
        query: expect.objectContaining({
          scope: { kind: "form", form_id: "form-project" },
        }),
      }),
      expect.any(AbortSignal),
    );
  });

  it("REQ-FE-053: keeps web-form guidance free of Markdown-only instructions", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    expect(
      screen.getByText(
        "Fill attributes in the form below. Required fields must be completed before creation.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "After creation, edit attributes under Markdown `## field name` headings.",
      ),
    ).not.toBeInTheDocument();

    expect(
      screen.queryByText(
        "After creation, edit attributes under Markdown `## field name` headings.",
      ),
    ).not.toBeInTheDocument();
  });

  it("REQ-FE-037: submits in webform mode successfully", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { Status: { type: "string", required: false } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    expect(screen.getByLabelText(/Status/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      expect.any(Object),
      "webform",
    );
  });

  it("REQ-FE-057: chat mode walks through optional fields instead of only required ones", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
          Done: { type: "boolean", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    expect(screen.getByText("Question 1 / 3")).toBeInTheDocument();
    expect(screen.getByLabelText(/Summary/)).toBeInTheDocument();

    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));

    expect(screen.getByText("Question 2 / 3")).toBeInTheDocument();
    expect(screen.getByLabelText(/Notes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip optional field" }))
      .toBeInTheDocument();
  });

  it("REQ-FE-057: chat mode treats deprecated required fields as optional", async () => {
    const onSubmit = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Retired: {
            type: "row_reference",
            required: true,
            deprecated: true,
            target_form: "Legacy",
          },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        spaceId="default"
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));

    expect(screen.getByRole("button", { name: "Retired (optional)" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip optional field" }))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    expect(screen.getByText("Question 3 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retired (optional)" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Skip optional field" }),
    );

    expect(screen.getByText("Question 3 / 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      { Summary: "Conversation summary" },
      "chat",
    );
  });
  it("REQ-FE-057: chat step pills react to answers and current step", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    expect(screen.getByRole("button", { name: "Summary (required)" }))
      .toHaveClass(
        "ui-button-primary",
      );
    expect(screen.getByRole("button", { name: "Notes (optional)" }))
      .toHaveClass(
        "ui-button-secondary",
      );

    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });

    expect(screen.getByRole("button", { name: "Summary (answered)" }))
      .toHaveClass(
        "ui-button-primary",
      );

    fireEvent.click(screen.getByRole("button", { name: "Next question" }));

    expect(screen.getByRole("button", { name: "Summary (answered)" }))
      .toHaveClass(
        "ui-button-secondary",
      );
    expect(screen.getByRole("button", { name: "Notes (optional)" }))
      .toHaveClass(
        "ui-button-primary",
      );
  });

  it("REQ-FE-057: chat step pills let users jump back to answered questions", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    fireEvent.click(screen.getByRole("button", { name: "Summary (answered)" }));

    expect(screen.getByText("Question 1 / 2")).toBeInTheDocument();
    expect(screen.getByLabelText(/Summary/)).toBeInTheDocument();
  });

  it("REQ-FE-057: chat mode blocks advancing past an empty required field", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));

    expect(screen.getByText("Please answer required field: Summary."))
      .toBeInTheDocument();
    expect(screen.getByText("Question 1 / 2")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("REQ-FE-057: chat mode blocks skipping a required field", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip field" }));

    expect(screen.getByText("Required field cannot be skipped: Summary."))
      .toBeInTheDocument();
    expect(screen.getByText("Question 1 / 2")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("REQ-FE-057: chat mode submits answered required and optional fields", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    fireEvent.input(screen.getByLabelText(/Notes/), {
      target: { value: "Optional note" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      expect.objectContaining({
        Summary: "Conversation summary",
        Notes: "Optional note",
      }),
      "chat",
    );
  });

  it("REQ-FE-057: skipping an optional chat field clears its draft answer", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: {
          Summary: { type: "string", required: true },
          Notes: { type: "markdown", required: false },
        },
        template: "# Task\n\n## Summary\n",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.input(screen.getByLabelText(/Summary/), {
      target: { value: "Conversation summary" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    fireEvent.input(screen.getByLabelText(/Notes/), {
      target: { value: "Draft note" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Skip optional field" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(onSubmit).toHaveBeenCalledWith(
      "Task",
      expect.not.objectContaining({
        Notes: "Draft note",
      }),
      "chat",
    );
  });

  it("REQ-FE-037: keeps the form open and shows required-field errors on submit", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Task",
        version: 1,
        fields: { Status: { type: "string", required: true } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.change(screen.getByRole("combobox", { name: "Form *" }), {
      target: { value: "Task" },
    });

    const form = screen.getByRole("button", { name: "Create" }).closest("form");
    if (!form) throw new Error("Could not find create-entry form");
    fireEvent.submit(form);

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText("Please fill required fields: Status."))
      .toBeInTheDocument();
    // Title-less Entry: no title input exists to preserve.
    expect(
      screen.queryByPlaceholderText("Enter entry title..."),
    ).not.toBeInTheDocument();
  });

  it("REQ-FE-037: permits an ordinary user form named Assets", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms: Form[] = [
      {
        name: "Assets",
        version: 1,
        fields: {
          link: { type: "string", required: true },
        },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
      {
        name: "Meeting",
        version: 1,
        fields: { Date: { type: "date", required: true } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    const select = screen.getByRole("combobox", { name: "Form *" });
    expect(screen.getByRole("option", { name: "Assets" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Meeting" })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "Assets" } });
    expect((select as HTMLSelectElement).value).toBe("Assets");
  });

  it("REQ-FE-037: closes the create-entry dialog from the backdrop and Escape key", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={[]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    onClose.mockClear();
    fireEvent.click(dialog, { target: dialog });

    expect(onClose).toHaveBeenCalled();
  });

  it("REQ-FE-044: localizes create-entry dialog copy in Japanese", async () => {
    setLocale("ja");
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const forms = [
      {
        name: "Meeting",
        version: 1,
        fields: { Date: { type: "date", required: true } },
        template: "",
        allow_extra_attributes: "deny" as const,
      },
    ];

    render(() => (
      <CreateEntryDialog
        open={true}
        forms={forms}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    expect(screen.getByRole("heading", { name: "新しいエントリを作成" }))
      .toBeInTheDocument();
    // Title-less Entry: no title field is rendered in any locale.
    expect(screen.queryByLabelText("タイトル")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Webフォーム" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: "作成" })).toBeInTheDocument();
    expect(screen.getByText("フォームフィールド")).toBeInTheDocument();
  });
});

describe("EditFormDialog", () => {
  const columnTypes = ["string", "double", "boolean", "row_reference"];
  const mockForm: Form = {
    name: "ExistingForm",
    version: 1,
    template: "# ExistingForm\n\n## field1\n\n",
    fields: {
      field1: { type: "string", required: false },
    },
    allow_extra_attributes: "deny" as const,
  };

  it("does not offer a Tool Package preset while editing an existing Form", () => {
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={{
          name: "Empty",
          version: 1,
          template: "# Empty\n\n",
          fields: {},
          allow_extra_attributes: "deny",
        }}
        columnTypes={columnTypes}
        formNames={["Empty"]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    expect(screen.queryByRole("button", { name: "Tool preset" }))
      .not.toBeInTheDocument();
  });

  it("keeps focus in the edit dialog while a save request is pending", async () => {
    let resolveSubmit: (() => void) | undefined;
    const onSubmit = vi.fn(() =>
      new Promise<void>((resolve) => {
        resolveSubmit = resolve;
      })
    );
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={[mockForm.name]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    const submit = screen.getByRole("button", { name: "Save Changes" });
    const dialog = screen.getByRole("dialog");
    submit.focus();
    fireEvent.click(submit);

    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(dialog).toHaveFocus();

    resolveSubmit?.();
    await waitFor(() => expect(submit).not.toHaveAttribute("aria-busy"));
  });

  it("preserves an existing Tool Package semantic role while editing the Form", async () => {
    const onSubmit = vi.fn();
    const toolForm: Form = {
      ...mockForm,
      tool_package_profile: 1,
      fields: {
        Source: {
          type: "string",
          required: false,
          semantic_role: "ugoite.tool.package",
        },
      },
    };
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={toolForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "+ Add Column" }));
    const names = screen.getAllByPlaceholderText("Column Name");
    fireEvent.input(names[1], { target: { value: "Notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        fields: expect.objectContaining({
          Source: expect.objectContaining({
            type: "string",
            semantic_role: "ugoite.tool.package",
          }),
        }),
        tool_package_profile: 1,
      }))
    );
  });

  it("preserves a matching generic semantic role without activating Tool semantics", async () => {
    const onSubmit = vi.fn();
    const genericForm: Form = {
      ...mockForm,
      fields: {
        Payload: {
          type: "string",
          required: false,
          semantic_role: "ugoite.tool.package",
        },
      },
    };
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={genericForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "+ Add Column" }));
    fireEvent.input(screen.getAllByPlaceholderText("Column Name")[1], {
      target: { value: "Notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        fields: expect.objectContaining({
          Payload: expect.objectContaining({
            semantic_role: "ugoite.tool.package",
          }),
        }),
      }))
    );
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty(
      "tool_package_profile",
    );
  });

  it("REQ-UX-ENTRY-001: renders edit-form fields as plain FieldStack rows without card sections", () => {
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    const list = screen.getByRole("list", { name: "Columns" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.querySelector(".ui-card")).toBeNull();
  });

  it("REQ-UX-LIST-002: keeps edit-form save on a single-row action bar with a strong save", () => {
    const { container } = render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    const bars = container.querySelectorAll(".ui-dialog-actions");
    expect(bars).toHaveLength(1);
    const bar = bars[0];
    expect(bar.querySelector('[type="submit"]')).toHaveClass(
      "ui-button-primary",
    );
    expect(
      screen.getByRole("button", { name: "Save Changes" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" }))
      .toBeInTheDocument();
  });

  it("maintains focus on column name input when typing in edit dialog", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    // Add a new column
    const addButton = screen.getByText("+ Add Column");
    fireEvent.click(addButton);

    // Find the new column name input (the one that is empty)
    const inputs = screen.getAllByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement[];
    const columnInput = inputs.find((i) => i.value === "");
    if (!columnInput) throw new Error("Could not find new column input");

    columnInput.focus();
    expect(document.activeElement).toBe(columnInput);

    // Type the first character
    fireEvent.input(columnInput, { target: { value: "g" } });

    // Check if focus is STILL on the input
    expect(document.activeElement).toBe(columnInput);

    // Type the second character
    fireEvent.input(columnInput, { target: { value: "ge" } });
    expect(document.activeElement).toBe(columnInput);
  });

  it("REQ-FE-039: shows target form input when row_reference type is selected", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();
    const formWithRowRef: Form = {
      name: "ProjectTask",
      version: 1,
      template: "# ProjectTask\n\n## project\n\n",
      fields: {
        project: {
          type: "row_reference",
          required: false,
          target_form: "Project",
        },
      },
      allow_extra_attributes: "deny" as const,
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={formWithRowRef}
        columnTypes={columnTypes}
        formNames={["ProjectTask", "Project"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    // The row_reference field should show Target Form input
    expect(screen.getByPlaceholderText("e.g. Project")).toBeInTheDocument();
  });

  it("preserves a typed list row_reference target on a no-op edit", () => {
    const onSubmit = vi.fn();
    const formWithListRowRef: Form = {
      name: "ProjectTask",
      version: 1,
      template: "# ProjectTask\n\n## projects\n\n",
      fields: {
        projects: {
          type: "list",
          required: false,
          items: { type: "row_reference", target_form: "Project" },
        },
      },
      allow_extra_attributes: "deny" as const,
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={formWithListRowRef}
        columnTypes={["list", "row_reference"]}
        formNames={["ProjectTask", "Project"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    expect(screen.getByRole("combobox", { name: "List item type" }))
      .toHaveValue("row_reference");
    expect(screen.getByPlaceholderText("e.g. Project")).toHaveValue("Project");

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      fields: expect.objectContaining({
        projects: expect.objectContaining({
          items: { type: "row_reference", target_form: "Project" },
        }),
      }),
    }));
  });

  it("preserves deprecated fields on a no-op edit", () => {
    const onSubmit = vi.fn();
    const formWithDeprecatedField: Form = {
      name: "LegacyForm",
      version: 1,
      template: "# LegacyForm\n\n## retired\n\n",
      fields: {
        retired: { type: "string", required: true, deprecated: true },
      },
      allow_extra_attributes: "deny" as const,
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={formWithDeprecatedField}
        columnTypes={columnTypes}
        formNames={["LegacyForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      fields: expect.objectContaining({
        retired: expect.objectContaining({
          required: true,
          deprecated: true,
        }),
      }),
    }));
  });

  it("REQ-FE-055: keeps edit-form column inputs readable on narrow layouts", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));

    const inputs = screen.getAllByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement[];
    const newInput = inputs.find((input) => input.value === "");
    if (!newInput) {
      throw new Error("Could not find new edit-dialog column input");
    }

    expect(newInput).toHaveClass("w-full");
    expect(newInput).toHaveClass("sm:min-w-[14rem]");
    expect(newInput).toHaveClass("sm:flex-1");
    expect(newInput.parentElement).toHaveClass("flex-col");
    expect(newInput.parentElement).toHaveClass("sm:flex-row");
    const controls = newInput.nextElementSibling;
    expect(controls).toHaveClass("grid");
    expect(controls).toHaveClass("grid-cols-[minmax(0,1fr)_auto]");
  });

  it("keeps edit-form actions at their intrinsic button height", () => {
    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
      />
    ));

    expect(screen.getByRole("button", { name: "Save Changes" }).parentElement)
      .toHaveClass("ui-dialog-actions");
    expect(screen.getByRole("button", { name: "Save Changes" }).closest("form"))
      .toHaveClass("ui-dialog-form-content");
  });

  it("REQ-FE-039: hides reserved-name guidance until a reserved name is entered in edit form", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByText("+ Add Column"));

    const inputs = screen.getAllByPlaceholderText(
      "Column Name",
    ) as HTMLInputElement[];
    const newInput = inputs.find((input) => input.value === "");
    if (!newInput) {
      throw new Error("Could not find new edit-dialog column input");
    }

    expect(
      screen.queryByText(
        /Reserved metadata columns are system-owned and cannot be used/,
      ),
    ).not.toBeInTheDocument();

    fireEvent.input(newInput, { target: { value: "id" } });
    expect(screen.getByText("Reserved metadata column name"))
      .toBeInTheDocument();
    expect(newInput).toHaveAttribute("aria-describedby");

    fireEvent.input(newInput, { target: { value: "summary" } });
    expect(
      screen.queryByText(
        /Reserved metadata columns are system-owned and cannot be used/,
      ),
    ).not.toBeInTheDocument();

    fireEvent.input(newInput, { target: { value: "title" } });
    expect(
      screen.queryByText(
        /Reserved metadata columns are system-owned and cannot be used/,
      ),
    ).not.toBeInTheDocument();
  });

  it("submits the edited form successfully", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ExistingForm",
        fields: expect.objectContaining({ field1: expect.any(Object) }),
      }),
    );
  });

  it("round-trips the existing extra-attributes policy on edit", () => {
    const onSubmit = vi.fn();
    const policyForm: Form = {
      ...mockForm,
      allow_extra_attributes: "allow_json",
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={policyForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      allow_extra_attributes: "allow_json",
    }));
  });

  it("REQ-FE-043: blocks unsupported existing field type changes before submit", async () => {
    const onSubmit = vi.fn();
    const timestampForm: Form = {
      ...mockForm,
      fields: {
        time: { type: "timestamp", required: false },
      },
      allow_extra_attributes: "deny" as const,
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={timestampForm}
        columnTypes={["timestamp", "date"]}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    expect(screen.getByRole("combobox")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: {
          time: { type: "timestamp", required: false, target_form: undefined },
        },
      }),
    );
  });

  it("REQ-FE-043: blocks existing list item type changes before submit", () => {
    const onSubmit = vi.fn();
    const listForm: Form = {
      ...mockForm,
      fields: {
        labels: {
          type: "list",
          required: false,
          items: { type: "string" },
        },
      },
      allow_extra_attributes: "deny" as const,
    };

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={listForm}
        columnTypes={["list", "string", "asset_reference"]}
        formNames={["ExistingForm"]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    expect(screen.getByRole("combobox", { name: "List item type" }))
      .toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: {
          labels: {
            type: "list",
            required: false,
            target_form: undefined,
            items: { type: "string", target_form: undefined },
          },
        },
      }),
    );
  });

  it("REQ-FE-043: blocks removing an existing column before submit", async () => {
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    const removeButton = screen.getByRole("button", { name: "Remove column" });
    expect(removeButton).toBeDisabled();
    fireEvent.click(removeButton);

    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "ExistingForm",
        fields: expect.objectContaining({ field1: expect.any(Object) }),
      }),
    );
  });

  it("REQ-FE-044: localizes rejected edit-form submit fallback in Japanese", async () => {
    setLocale("ja");
    const onSubmit = vi.fn().mockRejectedValue("network");
    const onClose = vi.fn();

    render(() => (
      <EditFormDialog
        open={true}
        entryForm={mockForm}
        columnTypes={columnTypes}
        formNames={["ExistingForm"]}
        onClose={onClose}
        onSubmit={onSubmit}
      />
    ));

    fireEvent.click(screen.getByRole("button", { name: "変更を保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "フォームの更新に失敗しました",
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "変更を保存" }))
        .toHaveFocus();
    });
  });
});
