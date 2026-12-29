import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@solidjs/testing-library";
import { CreateFormDialog, EditFormDialog } from "./create-dialogs";
import { setLocale } from "~/lib/i18n";
import type { Form } from "~/lib/types";

beforeEach(() => {
  vi.restoreAllMocks();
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

  it("keeps the Tool Package field required in the first-run preset", async () => {
    const onSubmit = vi.fn();
    render(() => (
      <CreateFormDialog
        open={true}
        initialPreset="tool"
        columnTypes={columnTypes}
        formNames={[]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    ));

    const fieldNames = screen.getAllByPlaceholderText("Column Name");
    const fieldTypes = screen.getAllByRole("combobox", { name: "Field type" });
    const removeButtons = screen.getAllByRole("button", {
      name: "Remove column",
    });
    const requiredFields = screen.getAllByRole("checkbox", {
      name: "Required",
    });
    expect(fieldNames[2]).toHaveValue("Tool");
    expect(fieldNames[2]).toHaveAttribute("readonly");
    expect(fieldTypes[2]).toBeDisabled();
    expect(removeButtons[2]).toBeDisabled();
    expect(requiredFields[2]).toBeChecked();
    expect(requiredFields[2]).toBeDisabled();

    fireEvent.input(screen.getByLabelText("Name", { exact: true }), {
      target: { value: "Tools" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create Form" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        tool_package_profile: 1,
        fields: expect.objectContaining({
          Tool: expect.objectContaining({
            type: "string",
            required: true,
            semantic_role: "ugoite.tool.package",
          }),
        }),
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
