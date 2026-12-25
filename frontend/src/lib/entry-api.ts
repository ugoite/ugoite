import type {
  Entry,
  EntryCreatePayload,
  EntryRecord,
  EntryRevision,
  EntryRevisionContent,
  EntryUpdatePayload,
  Form,
  StructuredEntryFields,
} from "./types";
import type {
  EntryCount,
  EntryCountRequest,
  EntryPage,
  EntryPageRequest,
} from "./entry-query";
import { normalizeEntryRecord, normalizeTimestamp } from "./date-format";
import { buildStructuredEntryFields } from "./entry-input";
import {
  protocolFetch,
  UgoiteApiError,
  type ProtocolFetchOptions,
} from "./ugoite-client/protocol";

type EntryResponse = Entry;

/** Wire shape returned by the canonical `entry.list` operation. */
type EntryListResponse = Omit<
  EntryRecord,
  "properties" | "created_at" | "updated_at"
> & {
  created_at?: string | number;
  updated_at: string | number;
  fields: Record<string, unknown>;
};

const normalizeEntryListRecord = (entry: EntryListResponse): EntryRecord => {
  const { fields, created_at, updated_at, ...record } = entry;
  return normalizeEntryRecord({
    ...record,
    ...(created_at === undefined
      ? {}
      : { created_at: normalizeTimestamp(created_at) }),
    updated_at: normalizeTimestamp(updated_at),
    properties: fields,
  });
};

export type EntryRestoreReceipt = {
  revision_id: string;
  change_id?: string;
  restored_from?: string;
  source_revision_id?: string;
  timestamp?: string | number;
};

const normalizeEntry = (entry: EntryResponse): Entry => ({
  ...entry,
  created_at: normalizeTimestamp(entry.created_at),
  updated_at: normalizeTimestamp(entry.updated_at),
});

const currentRevisionIdFromError = (
  error: UgoiteApiError,
): string | undefined => {
  if (!error.payload || typeof error.payload !== "object") return undefined;
  const payload = error.payload as Record<string, unknown>;
  const detail = payload.detail as Record<string, unknown> | undefined;
  const value = detail?.["current_revision_id"];
  return typeof value === "string" ? value : undefined;
};

/** Entry API client backed by the shared Rust/WASM protocol. */
export const entryApi = {
  async query(
    spaceId: string,
    request: EntryPageRequest,
    signal?: AbortSignal,
  ): Promise<EntryPage> {
    return await protocolFetch<EntryPage>(
      "entry.query",
      { space_id: spaceId },
      request,
      { signal },
    );
  },

  async count(
    spaceId: string,
    request: EntryCountRequest,
    signal?: AbortSignal,
  ): Promise<EntryCount> {
    return await protocolFetch<EntryCount>(
      "entry.query.count",
      { space_id: spaceId },
      request,
      { signal },
    );
  },

  async list(
    spaceId: string,
    limit?: number,
    offset?: number,
  ): Promise<EntryRecord[]> {
    const entries = await protocolFetch<EntryListResponse[]>("entry.list", {
      space_id: spaceId,
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
    });
    return entries.map(normalizeEntryListRecord);
  },

  async get(
    spaceId: string,
    entryId: string,
    pin?: string,
  ): Promise<Entry> {
    const entry = await protocolFetch<EntryResponse>("entry.get", {
      space_id: spaceId,
      entry_id: entryId,
      ...(pin ? { pin } : {}),
    });
    return normalizeEntry(entry);
  },

  async create(
    spaceId: string,
    payload: EntryCreatePayload,
  ): Promise<{ id: string; revision_id: string }> {
    return await protocolFetch<{ id: string; revision_id: string }>(
      "entry.create",
      { space_id: spaceId },
      payload,
    );
  },

  async createStructured(
    spaceId: string,
    payload: EntryCreatePayload & { form: string },
  ): Promise<{ id: string; revision_id: string }> {
    return await this.create(spaceId, payload);
  },

  async updateStructured(
    spaceId: string,
    entryId: string,
    payload: EntryUpdatePayload,
  ): Promise<{ id: string; revision_id: string }> {
    return await this.update(spaceId, entryId, payload);
  },

  async createFromWebform(
    spaceId: string,
    formDef: Form,
    fieldValues: StructuredEntryFields,
    id?: string,
  ): Promise<{ id: string; revision_id: string }> {
    const fields = buildStructuredEntryFields(formDef, fieldValues);
    return await this.create(spaceId, {
      id,
      form: formDef.name,
      fields,
    });
  },

  async createFromChat(
    spaceId: string,
    formDef: Form,
    answers: StructuredEntryFields,
    id?: string,
  ): Promise<{ id: string; revision_id: string }> {
    // Chat answers ride the same structured path as webforms (no Markdown
    // detour). Input UX and answer content are unchanged; delegate so the
    // two paths cannot drift.
    return await this.createFromWebform(spaceId, formDef, answers, id);
  },

  async update(
    spaceId: string,
    entryId: string,
    payload: EntryUpdatePayload,
  ): Promise<{ id: string; revision_id: string }> {
    try {
      return await protocolFetch<{ id: string; revision_id: string }>(
        "entry.update",
        { space_id: spaceId, entry_id: entryId },
        payload,
      );
    } catch (error) {
      if (error instanceof UgoiteApiError && error.status === 409) {
        throw new RevisionConflictError(
          error.message,
          currentRevisionIdFromError(error),
          error,
        );
      }
      throw error;
    }
  },

  async delete(spaceId: string, entryId: string): Promise<void> {
    await protocolFetch<unknown>("entry.delete", {
      space_id: spaceId,
      entry_id: entryId,
    });
  },

  async history(
    spaceId: string,
    entryId: string,
    pin?: string,
    limit?: number,
    offset?: number,
  ): Promise<{ revisions: EntryRevision[] }> {
    return await protocolFetch<{ revisions: EntryRevision[] }>(
      "entry.history",
      {
        space_id: spaceId,
        entry_id: entryId,
        ...(pin ? { pin } : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      },
    );
  },

  async getRevision(
    spaceId: string,
    entryId: string,
    revisionId: string,
    pin?: string,
    options?: ProtocolFetchOptions,
  ): Promise<EntryRevisionContent> {
    return await protocolFetch<EntryRevisionContent>("entry.revision", {
      space_id: spaceId,
      entry_id: entryId,
      revision_id: revisionId,
      ...(pin ? { pin } : {}),
    }, undefined, options);
  },

  async restore(
    spaceId: string,
    entryId: string,
    revisionId: string,
    pin?: string,
  ): Promise<EntryRestoreReceipt> {
    return await protocolFetch<EntryRestoreReceipt>(
      "entry.restore",
      { space_id: spaceId, entry_id: entryId },
      { revision_id: revisionId, ...(pin ? { pin } : {}) },
    );
  },
};

export class RevisionConflictError extends Error {
  constructor(
    message: string,
    public currentRevisionId?: string,
    public apiError?: UgoiteApiError,
  ) {
    super(message);
    this.name = "RevisionConflictError";
  }
}
