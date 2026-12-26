import type { EntryRevisionContent, Form } from "./types";
import { changeApi, entryApi } from "./ugoite-client";
import {
  buildToolPackageV1,
  type BuiltToolPackageV1,
  decodeToolPackageBytes,
  inspectToolPackageManifestV1,
  protocolFetch,
  protocolFetchResponse,
  type ToolPackageDescriptor,
  type UgoiteApiOperation,
} from "./ugoite-client/protocol";

/** The stable semantic role that makes a Form field a Tool Package reference. */
export const TOOL_PACKAGE_SEMANTIC_ROLE = "ugoite.tool.package";
export const TOOL_PACKAGE_PROFILE_V1 = 1;
const ROOT_DIGEST = /^sha256:[0-9a-f]{64}$/;

export const toolPackageField = (
  form: Pick<Form, "tool_package_profile" | "fields"> | null | undefined,
) => {
  if (form?.tool_package_profile !== TOOL_PACKAGE_PROFILE_V1) return null;
  const candidates = Object.entries(form.fields).filter(([, field]) =>
    field?.semantic_role === TOOL_PACKAGE_SEMANTIC_ROLE
  );
  return candidates.length === 1 ? candidates[0] : null;
};

export type ToolPackageReference = {
  packageFieldName: string;
  rootDigest: string;
  formId: string;
  formVersion: number;
};

export type ToolPackageConfigV1 = {
  format_version: 1;
  runtime_root: "runtime/";
  entrypoint: string;
  source_root?: "source/";
};

export type BuiltToolPackageWork = {
  rootDigest: string;
  manifestBytes: Uint8Array;
  config: ToolPackageConfigV1;
  descriptors: ToolPackageDescriptor[];
  blobs: Map<string, Uint8Array>;
};

export type AuthorizedToolPackage = {
  reference: ToolPackageReference;
  manifestBytes: Uint8Array;
  config: ToolPackageConfigV1;
  files: Map<string, Uint8Array>;
  runtimeFiles: Map<string, Uint8Array>;
  entrypointPath: string;
  entrypointHtml: string;
  /** Exact immutable bytes for metadata-only edits and OCI Layout export. */
  packageWork?: BuiltToolPackageWork;
};

/** Classify a Package from the Form definition and fields captured by this exact Revision. */
export const toolPackageReference = (
  revision: EntryRevisionContent,
): ToolPackageReference | null => {
  const form = revision.form_definition as Form | undefined;
  if (
    !form || typeof form.id !== "string" || !Number.isInteger(form.version) ||
    !form.fields || typeof form.fields !== "object" ||
    Array.isArray(form.fields)
  ) return null;
  const candidate = toolPackageField(form);
  if (!candidate) return null;
  const [packageFieldName, definition] = candidate;
  const rootDigest = revision.fields?.[packageFieldName];
  if (
    definition.type !== "string" || definition.required !== true ||
    typeof rootDigest !== "string" || !ROOT_DIGEST.test(rootDigest)
  ) return null;
  return {
    packageFieldName,
    rootDigest,
    formId: form.id,
    formVersion: form.version,
  };
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const parseConfig = (bytes: Uint8Array): ToolPackageConfigV1 => {
  const value: unknown = JSON.parse(textDecoder.decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Tool Package config is invalid");
  }
  const config = value as Record<string, unknown>;
  if (
    config.format_version !== 1 || config.runtime_root !== "runtime/" ||
    typeof config.entrypoint !== "string" || config.entrypoint.length === 0 ||
    Object.keys(config).some((key) =>
      !["format_version", "runtime_root", "entrypoint", "source_root"].includes(
        key,
      )
    ) ||
    (config.source_root !== undefined && config.source_root !== "source/")
  ) throw new TypeError("Tool Package config is invalid");
  return config as ToolPackageConfigV1;
};

/** Create a deterministic Package snapshot from one ordinary Work file map. */
export const buildToolPackageWork = async (
  files: ReadonlyMap<string, Uint8Array>,
  entrypoint: string,
): Promise<BuiltToolPackageWork> => {
  const built: BuiltToolPackageV1 = await buildToolPackageV1(
    entrypoint,
    files,
  );
  const manifestBytes = decodeToolPackageBytes(built.manifestBytesBase64);
  const configBytes = decodeToolPackageBytes(built.configBytesBase64);
  const blobs = new Map<string, Uint8Array>([
    [built.configDigest, configBytes],
    ...[...files].map(([path, bytes]) => {
      const descriptor = built.descriptors.find((item) => item.path === path);
      if (!descriptor) {
        throw new TypeError("Tool Package descriptor is missing");
      }
      return [descriptor.digest, bytes] as const;
    }),
  ]);
  return {
    rootDigest: built.rootDigest,
    manifestBytes,
    config: parseConfig(configBytes),
    descriptors: built.descriptors,
    blobs,
  };
};

const packageOperation = (name: UgoiteApiOperation): UgoiteApiOperation => name;

const readRevisionPackageBytes = async (
  spaceId: string,
  entryId: string,
  revisionId: string,
  digest?: string,
): Promise<Uint8Array> => {
  const operation = packageOperation(
    digest ? "tool.packages.revision.blob" : "tool.packages.revision.manifest",
  );
  const response = await protocolFetchResponse(
    operation,
    { space_id: spaceId },
    {
      jsonBody: {
        entry_id: entryId,
        revision_id: revisionId,
        ...(digest ? { digest } : {}),
      },
      cache: "no-store",
      redirect: "error",
    },
  );
  return new Uint8Array(await response.arrayBuffer());
};

const digestMatches = async (
  digest: string,
  expectedSize: number,
  bytes: Uint8Array,
): Promise<boolean> => {
  if (
    bytes.byteLength !== expectedSize || !ROOT_DIGEST.test(digest) ||
    !globalThis.crypto?.subtle
  ) return false;
  const hash = new Uint8Array(
    await globalThis.crypto.subtle.digest(
      "SHA-256",
      new Uint8Array(bytes).buffer,
    ),
  );
  const actual = `sha256:${
    [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  }`;
  return actual === digest;
};

/** Read one exact authorized Entry Revision's complete Package closure. */
export const loadAuthorizedToolPackage = async (
  spaceId: string,
  entryId: string,
  revisionId: string,
  reference: ToolPackageReference,
  options: { includeSource?: boolean } = {},
): Promise<AuthorizedToolPackage> => {
  const manifestBytes = await readRevisionPackageBytes(
    spaceId,
    entryId,
    revisionId,
  );
  const inspected = await inspectToolPackageManifestV1(manifestBytes);
  if (inspected.rootDigest !== reference.rootDigest) {
    throw new TypeError("Tool Package root does not match the Entry Revision");
  }
  const configBytes = await readRevisionPackageBytes(
    spaceId,
    entryId,
    revisionId,
    inspected.configDigest,
  );
  if (
    !(await digestMatches(
      inspected.configDigest,
      inspected.configSize,
      configBytes,
    ))
  ) throw new TypeError("Tool Package config failed its digest or size check");
  const config = parseConfig(configBytes);
  const descriptors = options.includeSource
    ? inspected.descriptors
    : inspected.descriptors.filter(({ path }) =>
      path.startsWith(config.runtime_root)
    );
  const uniqueBlobs = new Map<string, number>([
    ...descriptors.map(({ digest, size }) => [digest, size] as const),
  ]);
  const verifiedBlobs = new Map<string, Uint8Array>();
  const pending = [...uniqueBlobs];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const index = cursor++;
      const [digest, size] = pending[index];
      const bytes = await readRevisionPackageBytes(
        spaceId,
        entryId,
        revisionId,
        digest,
      );
      if (!(await digestMatches(digest, size, bytes))) {
        throw new TypeError(
          "Tool Package blob failed its digest or size check",
        );
      }
      verifiedBlobs.set(digest, bytes);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(8, pending.length) }, () => worker()),
  );
  const files = new Map<string, Uint8Array>();
  for (const descriptor of descriptors) {
    const bytes = verifiedBlobs.get(descriptor.digest);
    if (!bytes) throw new TypeError("Tool Package file blob is missing");
    files.set(descriptor.path, bytes);
  }
  const entrypointPath = toolPackagePathForEntrypoint(config);
  const entrypointBytes = files.get(entrypointPath);
  if (!entrypointBytes) {
    throw new TypeError("Tool Package entrypoint is missing");
  }
  const runtimeFiles = new Map(
    [...files].filter(([path]) => path.startsWith(config.runtime_root)),
  );
  const packageWork = options.includeSource
    ? {
      rootDigest: inspected.rootDigest,
      manifestBytes,
      config,
      descriptors: inspected.descriptors,
      blobs: new Map<ToolPackageDescriptor["digest"], Uint8Array>([
        [inspected.configDigest, configBytes],
        ...inspected.descriptors.map((descriptor) => {
          const bytes = verifiedBlobs.get(descriptor.digest);
          if (!bytes) throw new TypeError("Tool Package file blob is missing");
          return [descriptor.digest, bytes] as const;
        }),
      ]),
    }
    : undefined;
  return {
    reference,
    manifestBytes,
    config,
    files,
    runtimeFiles,
    entrypointPath,
    entrypointHtml: textDecoder.decode(entrypointBytes),
    packageWork,
  };
};

export type ToolPackagePublishRequest = {
  spaceId: string;
  formId: string;
  formVersion: number;
  packageFieldName: string;
  entryId?: string;
  parentRevisionId?: string;
  fields: Record<string, unknown>;
  tags: string[];
  extraAttributes: Record<string, unknown>;
  packageWork: BuiltToolPackageWork;
  reuseFrom?: Array<{ entryId: string; revisionId: string }>;
};

export type ToolPackagePublishedEntry = {
  id: string;
  revision_id: string;
  change_id: string;
  fields: Record<string, unknown>;
  tags: string[];
  [key: string]: unknown;
};

type ToolPackagePublishPrepareResult = {
  attemptId: string;
  entryId: string;
  changeId: string;
  rootDigest: string;
  requiredBlobs: Array<{ digest: string; size: number }>;
  expiresAtMicros: number;
};

export type ToolPackagePublishJournal = {
  version: 1;
  spaceId: string;
  accountId: string;
  formId: string;
  formVersion: number;
  packageFieldName: string;
  originEntryId: string | null;
  entryId: string;
  baseRevisionId: string | null;
  attemptId: string;
  changeId: string;
  rootDigest: string;
  expiresAtMicros: number;
};

const publishJournalKey = (
  journal: Pick<
    ToolPackagePublishJournal,
    "spaceId" | "accountId" | "formId" | "originEntryId"
  >,
): string =>
  [
    "ugoite:tool-package-publish:v1",
    journal.accountId,
    journal.spaceId,
    journal.formId,
    journal.originEntryId ?? "__new__",
  ].map(encodeURIComponent).join(":");

export const saveToolPackagePublishJournal = (
  journal: ToolPackagePublishJournal,
): void => {
  const existing = loadToolPackagePublishJournal(
    journal.accountId,
    journal.spaceId,
    journal.formId,
    journal.originEntryId,
  );
  if (existing && existing.attemptId !== journal.attemptId) {
    throw new ToolPackagePublishPendingError(existing);
  }
  sessionStorage.setItem(publishJournalKey(journal), JSON.stringify(journal));
};

export const loadToolPackagePublishJournal = (
  accountId: string,
  spaceId: string,
  formId: string,
  originEntryId: string | null,
): ToolPackagePublishJournal | undefined => {
  const raw = sessionStorage.getItem(publishJournalKey({
    accountId,
    spaceId,
    formId,
    originEntryId,
  }));
  if (raw === null) return undefined;
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (
    value.version !== 1 || value.accountId !== accountId ||
    value.spaceId !== spaceId || value.formId !== formId ||
    value.originEntryId !== originEntryId ||
    typeof value.formVersion !== "number" ||
    typeof value.packageFieldName !== "string" ||
    typeof value.entryId !== "string" || typeof value.attemptId !== "string" ||
    typeof value.changeId !== "string" ||
    typeof value.rootDigest !== "string" ||
    typeof value.expiresAtMicros !== "number" ||
    !(typeof value.baseRevisionId === "string" || value.baseRevisionId === null)
  ) throw new TypeError("Tool Package publication journal is invalid");
  return value as ToolPackagePublishJournal;
};

/** Find an unresolved publication even when the editor's Form has changed. */
export const findToolPackagePublishJournal = (
  accountId: string,
  spaceId: string,
  originEntryId: string | null,
): ToolPackagePublishJournal | undefined => {
  const prefix = [
    "ugoite:tool-package-publish:v1",
    accountId,
    spaceId,
  ].map(encodeURIComponent).join(":") + ":";
  const matches: ToolPackagePublishJournal[] = [];
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const raw = sessionStorage.getItem(key);
    if (!raw) continue;
    const candidate = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof candidate.formId !== "string" ||
      candidate.originEntryId !== originEntryId
    ) continue;
    const journal = loadToolPackagePublishJournal(
      accountId,
      spaceId,
      candidate.formId,
      originEntryId,
    );
    if (journal) matches.push(journal);
  }
  if (matches.length > 1) {
    throw new TypeError("Multiple unresolved Tool Package publications exist");
  }
  return matches[0];
};

export const clearToolPackagePublishJournal = (
  journal: ToolPackagePublishJournal,
): void => {
  const existing = loadToolPackagePublishJournal(
    journal.accountId,
    journal.spaceId,
    journal.formId,
    journal.originEntryId,
  );
  if (existing?.attemptId === journal.attemptId) {
    sessionStorage.removeItem(publishJournalKey(journal));
  }
};

export class ToolPackagePublishPendingError extends Error {
  constructor(
    readonly journal: ToolPackagePublishJournal,
    message = "Tool Package publication result is still being checked",
  ) {
    super(message);
    this.name = "ToolPackagePublishPendingError";
  }
}

export class ToolPackagePublishRejectedError extends Error {
  constructor(
    readonly journal: ToolPackagePublishJournal,
    message = "Tool Package publication was rejected before commit",
  ) {
    super(message);
    this.name = "ToolPackagePublishRejectedError";
  }
}

const asPublishedEntry = (
  value: unknown,
  journal: ToolPackagePublishJournal,
): ToolPackagePublishedEntry => {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    typeof (value as Record<string, unknown>).id !== "string" ||
    typeof (value as Record<string, unknown>).revision_id !== "string" ||
    typeof (value as Record<string, unknown>).change_id !== "string"
  ) throw new TypeError("Tool Package publication result is invalid");
  const entry = value as ToolPackagePublishedEntry;
  if (
    entry.id !== journal.entryId || entry.change_id !== journal.changeId ||
    entry.form_id !== journal.formId ||
    entry.form_version !== journal.formVersion ||
    (entry.parent_revision_id ?? null) !== journal.baseRevisionId ||
    entry.fields?.[journal.packageFieldName] !== journal.rootDigest
  ) {
    throw new TypeError(
      "Tool Package publication receipt does not match its journal",
    );
  }
  return entry;
};

const committedStatusEntry = (
  value: unknown,
  journal: ToolPackagePublishJournal,
): ToolPackagePublishedEntry | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const status = value as Record<string, unknown>;
  if (status.state === "committed" && status.entry) {
    return asPublishedEntry(status.entry, journal);
  }
  return null;
};

const recoverCommittedToolPackageJournal = async (
  journal: ToolPackagePublishJournal,
): Promise<ToolPackagePublishedEntry | undefined> => {
  const inspection = await changeApi.inspect(journal.spaceId, journal.changeId);
  if (inspection.change_id !== journal.changeId) return undefined;
  if (inspection.targets.length !== 1) return undefined;
  const [target] = inspection.targets;
  if (
    target.entry_id !== journal.entryId || target.form_id !== journal.formId ||
    target.before_revision_id !== journal.baseRevisionId
  ) return undefined;
  const revision = await entryApi.getRevision(
    journal.spaceId,
    journal.entryId,
    target.after_revision_id,
  );
  if (
    revision.revision_id !== target.after_revision_id ||
    revision.form_id !== journal.formId ||
    revision.form_version !== journal.formVersion ||
    (revision.parent_revision_id ?? null) !== journal.baseRevisionId ||
    revision.fields?.[journal.packageFieldName] !== journal.rootDigest
  ) return undefined;
  return {
    id: journal.entryId,
    revision_id: revision.revision_id,
    change_id: journal.changeId,
    fields: revision.fields ?? {},
    tags: revision.tags ?? [],
    ...(revision.extra_attributes
      ? { extra_attributes: revision.extra_attributes }
      : {}),
  };
};

const readToolPackagePublishStatus = async (
  journal: ToolPackagePublishJournal,
): Promise<unknown> =>
  await protocolFetch<unknown>(
    packageOperation("tool.packages.publish.status"),
    { space_id: journal.spaceId },
    { attempt_id: journal.attemptId },
  );

const finalizePreparedToolPackage = async (
  journal: ToolPackagePublishJournal,
): Promise<ToolPackagePublishedEntry> => {
  try {
    return asPublishedEntry(
      await protocolFetch<unknown>(
        packageOperation("tool.packages.publish.finalize"),
        { space_id: journal.spaceId },
        { attempt_id: journal.attemptId },
      ),
      journal,
    );
  } catch (finalizeError) {
    let status: unknown;
    try {
      status = await readToolPackagePublishStatus(journal);
    } catch {
      throw new ToolPackagePublishPendingError(journal);
    }
    const committed = committedStatusEntry(status, journal);
    if (committed) return committed;
    if (
      status && typeof status === "object" &&
      (status as Record<string, unknown>).state === "rejected"
    ) {
      assertToolPackagePublishCoordinates(status, journal);
      throw new ToolPackagePublishRejectedError(journal);
    }
    throw new ToolPackagePublishPendingError(
      journal,
      finalizeError instanceof Error
        ? finalizeError.message
        : "Tool Package publication result is still being checked",
    );
  }
};

const assertToolPackagePublishCoordinates = (
  value: unknown,
  journal: ToolPackagePublishJournal,
): void => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Tool Package publication status is invalid");
  }
  const status = value as Record<string, unknown>;
  if (
    status.attempt_id !== journal.attemptId ||
    status.entry_id !== journal.entryId ||
    status.change_id !== journal.changeId ||
    status.root_digest !== journal.rootDigest
  ) {
    throw new TypeError(
      "Tool Package publication status does not match its journal",
    );
  }
};

/** Resume only the exact prepared Change. It never starts another Prepare. */
export const reconcileToolPackagePublish = async (
  journal: ToolPackagePublishJournal,
): Promise<ToolPackagePublishedEntry> => {
  let status: unknown;
  try {
    status = await readToolPackagePublishStatus(journal);
  } catch {
    try {
      const recovered = await recoverCommittedToolPackageJournal(journal);
      if (recovered) return recovered;
    } catch {
      // A missing or unavailable Change is not proof that the write failed.
    }
    throw new ToolPackagePublishPendingError(journal);
  }
  const committed = committedStatusEntry(status, journal);
  if (committed) return committed;
  if (
    status && typeof status === "object" &&
    (status as Record<string, unknown>).state === "rejected"
  ) {
    assertToolPackagePublishCoordinates(status, journal);
    throw new ToolPackagePublishRejectedError(journal);
  }
  assertToolPackagePublishCoordinates(status, journal);
  const state = (status as Record<string, unknown>).state;
  if (state === "prepared" || state === "finalizing" || state === "unknown") {
    return await finalizePreparedToolPackage(journal);
  }
  throw new ToolPackagePublishPendingError(journal);
};

/** Publish an ordinary Entry draft and its immutable Package root as one Change. */
export const publishToolPackage = async (
  request: ToolPackagePublishRequest,
  options: {
    accountId: string;
    originEntryId: string | null;
    beforeFinalize(journal: ToolPackagePublishJournal): void;
  },
): Promise<ToolPackagePublishedEntry> => {
  const fields = {
    ...request.fields,
    [request.packageFieldName]: request.packageWork.rootDigest,
  };
  const manifest = textDecoder.decode(request.packageWork.manifestBytes);
  const prepare = await protocolFetch<ToolPackagePublishPrepareResult>(
    packageOperation("tool.packages.publish.prepare"),
    { space_id: request.spaceId },
    {
      form_id: request.formId,
      form_version: request.formVersion,
      ...(request.entryId ? { entry_id: request.entryId } : {}),
      ...(request.parentRevisionId
        ? { parent_revision_id: request.parentRevisionId }
        : {}),
      manifest,
      fields,
      tags: request.tags,
      extra_attributes: request.extraAttributes,
      reuse_from: (request.reuseFrom ?? []).map(({ entryId, revisionId }) => ({
        entry_id: entryId,
        revision_id: revisionId,
      })),
    },
  );
  if (
    prepare.rootDigest !== request.packageWork.rootDigest ||
    (request.entryId && prepare.entryId !== request.entryId) ||
    (request.parentRevisionId && prepare.entryId !== request.entryId) ||
    !Array.isArray(prepare.requiredBlobs)
  ) throw new TypeError("Tool Package Prepare result does not match Work");

  const journal: ToolPackagePublishJournal = {
    version: 1,
    spaceId: request.spaceId,
    accountId: options.accountId,
    formId: request.formId,
    formVersion: request.formVersion,
    packageFieldName: request.packageFieldName,
    originEntryId: options.originEntryId,
    entryId: prepare.entryId,
    baseRevisionId: request.parentRevisionId ?? null,
    attemptId: prepare.attemptId,
    changeId: prepare.changeId,
    rootDigest: prepare.rootDigest,
    expiresAtMicros: prepare.expiresAtMicros,
  };

  let uploadError: unknown;
  for (const required of prepare.requiredBlobs) {
    try {
      if (
        !ROOT_DIGEST.test(required.digest) ||
        !Number.isSafeInteger(required.size)
      ) {
        throw new TypeError("Tool Package Prepare blob declaration is invalid");
      }
      const bytes = request.packageWork.blobs.get(required.digest);
      if (!bytes || bytes.byteLength !== required.size) {
        throw new TypeError("Tool Package Work is missing a declared blob");
      }
      const body = new FormData();
      body.set(
        "file",
        new Blob([new Uint8Array(bytes).buffer], {
          type: "application/octet-stream",
        }),
      );
      await protocolFetchResponse(
        packageOperation("tool.packages.publish.upload"),
        {
          space_id: request.spaceId,
          attempt_id: prepare.attemptId,
          digest: required.digest,
        },
        { body, redirect: "error" },
      );
    } catch (error) {
      uploadError = error;
      break;
    }
  }

  options.beforeFinalize(journal);
  try {
    return await finalizePreparedToolPackage(journal);
  } catch (error) {
    if (error instanceof ToolPackagePublishRejectedError && uploadError) {
      throw uploadError;
    }
    throw error;
  }
};

export const toolPackagePathForEntrypoint = (
  config: ToolPackageConfigV1,
): string => `${config.runtime_root}${config.entrypoint}`;

export const toolPackageTextFile = (
  files: ReadonlyMap<string, Uint8Array>,
  path: string,
): string => {
  const bytes = files.get(path);
  if (!bytes) throw new TypeError(`Tool Package is missing ${path}`);
  return textDecoder.decode(bytes);
};

export const toolPackageManifestUtf8 = (manifestBytes: Uint8Array): string =>
  textDecoder.decode(manifestBytes);

export const toolPackageFileBytes = (value: string): Uint8Array =>
  textEncoder.encode(value);
