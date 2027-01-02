import type { Form, FormCreatePayload } from "./types";
import {
  protocolFetch,
  protocolFetchWithHeaders,
} from "./ugoite-client/protocol";

/** Form API client backed by the shared Rust/WASM protocol. */
export const formApi = {
  async listTypes(spaceId: string): Promise<string[]> {
    return await protocolFetch<string[]>("form.list_types", {
      space_id: spaceId,
    });
  },

  async list(spaceId: string): Promise<Form[]> {
    return await protocolFetch<Form[]>("form.list", { space_id: spaceId });
  },

  async get(spaceId: string, formName: string): Promise<Form> {
    return await protocolFetch<Form>("form.get", {
      space_id: spaceId,
      form_name: formName,
    });
  },

  async save(
    spaceId: string,
    payload: FormCreatePayload,
  ): Promise<FormCreatePayload> {
    return await protocolFetch<FormCreatePayload>(
      "form.upsert",
      { space_id: spaceId },
      payload,
    );
  },

  async create(
    spaceId: string,
    payload: FormCreatePayload,
  ): Promise<FormCreatePayload> {
    return await protocolFetch<FormCreatePayload>(
      "form.upsert",
      { space_id: spaceId, create_only: true },
      payload,
    );
  },

  async saveWithReceipt(
    spaceId: string,
    payload: FormCreatePayload,
  ): Promise<FormSaveResult> {
    const { value, headers } = await protocolFetchWithHeaders<
      FormCreatePayload
    >(
      "form.upsert",
      { space_id: spaceId },
      payload,
    );
    return { form: value, receipt: parseFormUpsertReceipt(headers) };
  },

  async createWithReceipt(
    spaceId: string,
    payload: FormCreatePayload,
  ): Promise<FormSaveResult> {
    const { value, headers } = await protocolFetchWithHeaders<
      FormCreatePayload
    >(
      "form.upsert",
      { space_id: spaceId, create_only: true },
      payload,
    );
    return { form: value, receipt: parseFormUpsertReceipt(headers) };
  },
};

export type FormUpsertReceipt = {
  formId: string;
  formVersion: number;
  applied: boolean;
  changeId?: string;
};

export type FormSaveResult = {
  form: FormCreatePayload;
  /** Undefined when the server predates receipt headers. */
  receipt?: FormUpsertReceipt;
};

const RECEIPT_HEADERS = {
  formId: "x-ugoite-form-id",
  formVersion: "x-ugoite-form-version",
  applied: "x-ugoite-form-applied",
  changeId: "x-ugoite-change-id",
} as const;

/**
 * Parse Form upsert receipt headers with the same rules as the Rust
 * protocol (`parse_form_upsert_metadata`): no headers means an older
 * server (undefined); partial or inconsistent metadata throws instead of
 * producing a fabricated receipt.
 */
export function parseFormUpsertReceipt(
  headers: ReadonlyArray<{ name: string; value: string }>,
): FormUpsertReceipt | undefined {
  const values = new Map<string, string[]>();
  for (const header of headers) {
    const name = header.name.toLowerCase();
    const existing = values.get(name) ?? [];
    existing.push(header.value);
    values.set(name, existing);
  }
  const single = (name: string): string | undefined => {
    const found = values.get(name) ?? [];
    if (found.length > 1) {
      throw new Error(`Form receipt contains duplicate ${name} headers`);
    }
    return found[0];
  };
  const formId = single(RECEIPT_HEADERS.formId);
  const formVersionRaw = single(RECEIPT_HEADERS.formVersion);
  const appliedRaw = single(RECEIPT_HEADERS.applied);
  const changeId = single(RECEIPT_HEADERS.changeId);
  if (
    formId === undefined && formVersionRaw === undefined &&
    appliedRaw === undefined && changeId === undefined
  ) {
    return undefined;
  }
  if (!formId?.trim() || !formVersionRaw || !appliedRaw) {
    throw new Error(
      "Form save succeeded but the server returned incomplete receipt metadata",
    );
  }
  const formVersion = Number(formVersionRaw);
  if (!Number.isInteger(formVersion) || formVersion <= 0) {
    throw new Error("Form receipt has an invalid Form version");
  }
  if (appliedRaw !== "true" && appliedRaw !== "false") {
    throw new Error("Form receipt has an invalid applied flag");
  }
  const applied = appliedRaw === "true";
  if (applied) {
    if (!changeId?.trim()) {
      throw new Error(
        "Applied Form receipt is missing its committed Change ID",
      );
    }
    return { formId, formVersion, applied, changeId };
  }
  if (changeId !== undefined) {
    throw new Error("No-op Form receipt must not contain a Change ID");
  }
  return { formId, formVersion, applied };
}
