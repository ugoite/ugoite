import { inspectToolPackageManifestV1 } from "~/lib/ugoite-client/protocol";
import { toolPackagePathForEntrypoint } from "~/lib/tool-package";
import type { ToolPackageConfigV1 } from "~/lib/tool-package";

const decoder = new TextDecoder("utf-8", { fatal: true });
export const TOOL_PACKAGE_IMPORT_MAX_FILES = 256;
const MAX_CONFIG_BYTES = 16 * 1024;
export const TOOL_PACKAGE_IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const WORK_CONFIG_FILE = "tool-package.json";
const MAX_TOTAL_BYTES = TOOL_PACKAGE_IMPORT_MAX_BYTES;
const MAX_PATH_BYTES = 512;
const MAX_PATH_SEGMENT_BYTES = 100;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const pathEncoder = new TextEncoder();

export type ImportedPackageWork = {
  files: Map<string, Uint8Array>;
  entrypoint: string;
};

export type InspectedPackageWork = {
  files: Map<string, Uint8Array>;
  entrypoint?: string;
  entrypointCandidates: string[];
};

export type PackageImportFile = { path: string; bytes: Uint8Array };

const fail = (reason: string): never => {
  throw new TypeError(reason);
};

const normalizePath = (path: string): string => {
  const normalized = path.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") || normalized.includes("\0") ||
    /^[a-zA-Z]:/.test(normalized)
  ) return fail("Package import contains an absolute path");
  const parts = normalized.split("/");
  if (parts.at(-1) === "") parts.pop();
  if (
    parts.length === 0 ||
    parts.some((part) => !part || part === "." || part === "..")
  ) return fail("Package import contains an invalid path");
  if (
    pathEncoder.encode(parts.join("/")).byteLength > MAX_PATH_BYTES ||
    parts.some((part) =>
      pathEncoder.encode(part).byteLength > MAX_PATH_SEGMENT_BYTES
    )
  ) return fail("Package import path is too long");
  return parts.join("/");
};

const stripCommonDirectory = (files: Map<string, Uint8Array>) => {
  const paths = [...files.keys()];
  if (
    paths.some((path) =>
      path === "oci-layout" || path.startsWith("runtime/") ||
      path.startsWith("source/")
    )
  ) return files;
  const firstParts = paths.map((path) => path.split("/"));
  if (
    firstParts.length > 0 &&
    firstParts.every((parts) =>
      parts.length > 1 && parts[0] === firstParts[0][0]
    )
  ) {
    const prefix = `${firstParts[0][0]}/`;
    return new Map(
      [...files].map(([path, bytes]) => [path.slice(prefix.length), bytes]),
    );
  }
  return files;
};

const checkUniquePaths = (files: Map<string, Uint8Array>) => {
  if (files.size > TOOL_PACKAGE_IMPORT_MAX_FILES) {
    return fail("Package import has too many files");
  }
  let total = 0;
  const folded = new Set<string>();
  for (const [path, bytes] of files) {
    total += bytes.byteLength;
    const key = path.toLocaleLowerCase("en-US");
    if (folded.has(key)) return fail("Package import has duplicate paths");
    folded.add(key);
    if (total > MAX_TOTAL_BYTES) return fail("Package import is too large");
  }
};

const normalizeFileEntries = (entries: Iterable<PackageImportFile>) => {
  const files = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const path = normalizePath(entry.path);
    if (entry.path.endsWith("/")) continue;
    if (files.has(path)) return fail("Package import has duplicate paths");
    if (path.endsWith("/")) continue;
    files.set(path, entry.bytes);
  }
  return stripCommonDirectory(files);
};

const parseJson = (
  bytes: Uint8Array,
  label: string,
): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return fail(`Package import ${label} is malformed`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return fail(`Package import ${label} is malformed`);
  }
  return value as Record<string, unknown>;
};

const configFromBytes = (bytes: Uint8Array): ToolPackageConfigV1 => {
  if (bytes.byteLength > MAX_CONFIG_BYTES) {
    return fail("Package import config exceeds its size limit");
  }
  const config = parseJson(bytes, "config");
  if (
    config.format_version !== 1 || config.runtime_root !== "runtime/" ||
    typeof config.entrypoint !== "string" || !config.entrypoint ||
    Object.keys(config).some((key) =>
      !["format_version", "runtime_root", "entrypoint", "source_root"].includes(
        key,
      )
    ) ||
    (config.source_root !== undefined && config.source_root !== "source/")
  ) return fail("Package import config is invalid");
  normalizePath(`${config.runtime_root}${config.entrypoint}`);
  return config as ToolPackageConfigV1;
};

const digestMatches = async (
  digest: string,
  size: number,
  bytes: Uint8Array,
) => {
  if (
    !DIGEST.test(digest) || !Number.isSafeInteger(size) || size < 0 ||
    bytes.byteLength !== size
  ) return false;
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer),
  );
  const actual = `sha256:${
    [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  }`;
  return actual === digest;
};

const blobPath = (digest: string) =>
  `blobs/sha256/${digest.slice("sha256:".length)}`;

const resolveOciLayout = async (
  files: Map<string, Uint8Array>,
): Promise<ImportedPackageWork> => {
  const layoutBytes = files.get("oci-layout");
  const indexBytes = files.get("index.json");
  if (!layoutBytes || !indexBytes) return fail("OCI Layout files are missing");
  const layout = parseJson(layoutBytes, "layout marker");
  const index = parseJson(indexBytes, "index");
  if (layout.imageLayoutVersion !== "1.0.0") {
    return fail("OCI Layout version is unsupported");
  }
  if (!Array.isArray(index.manifests) || index.manifests.length !== 1) {
    return fail("OCI Layout must contain exactly one Package manifest");
  }
  const descriptor = index.manifests[0];
  if (
    !descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)
  ) {
    return fail("OCI Layout manifest descriptor is invalid");
  }
  const root = descriptor as Record<string, unknown>;
  if (typeof root.digest !== "string" || !Number.isSafeInteger(root.size)) {
    return fail("OCI Layout manifest descriptor is invalid");
  }
  const manifestBytes = files.get(blobPath(root.digest));
  if (
    !manifestBytes ||
    !(await digestMatches(root.digest, root.size as number, manifestBytes))
  ) {
    return fail("OCI Layout manifest blob failed its digest or size check");
  }
  const inspected = await inspectToolPackageManifestV1(manifestBytes);
  if (inspected.rootDigest !== root.digest) {
    return fail("OCI Layout root is not a Tool Package");
  }
  const configBytes = files.get(blobPath(inspected.configDigest));
  if (
    !configBytes ||
    !(await digestMatches(
      inspected.configDigest,
      inspected.configSize,
      configBytes,
    ))
  ) {
    return fail("OCI Layout config blob failed its digest or size check");
  }
  const config = configFromBytes(configBytes);
  const result = new Map<string, Uint8Array>();
  for (const item of inspected.descriptors) {
    const bytes = files.get(blobPath(item.digest));
    if (!bytes || !(await digestMatches(item.digest, item.size, bytes))) {
      return fail("OCI Layout file blob failed its digest or size check");
    }
    result.set(item.path, bytes);
  }
  const entrypoint = toolPackagePathForEntrypoint(config);
  if (!result.has(entrypoint)) return fail("OCI Layout entrypoint is missing");
  checkUniquePaths(result);
  return { files: result, entrypoint };
};

/** Validate an import and identify any entrypoint choice the caller must make. */
export const inspectToolPackageImport = async (
  entries: Iterable<PackageImportFile>,
): Promise<InspectedPackageWork> => {
  const files = normalizeFileEntries(entries);
  if (files.has("oci-layout")) {
    checkUniquePaths(files);
    if (files.has(WORK_CONFIG_FILE)) {
      return fail("OCI Layout must not contain a Work config sidecar");
    }
    const imported = await resolveOciLayout(files);
    return {
      ...imported,
      entrypointCandidates: [imported.entrypoint],
    };
  }
  const configBytes = files.get(WORK_CONFIG_FILE);
  const config = configBytes ? configFromBytes(configBytes) : undefined;
  files.delete(WORK_CONFIG_FILE);
  checkUniquePaths(files);
  const runtimeFiles = new Map<string, Uint8Array>();
  const runtimePathKeys = new Set<string>();
  for (const [path, bytes] of files) {
    const runtimePath = path.startsWith("source/") ||
        path.startsWith("runtime/")
      ? path
      : `runtime/${path}`;
    const key = runtimePath.toLocaleLowerCase("en-US");
    if (runtimePathKeys.has(key)) {
      return fail("Package import has duplicate paths");
    }
    runtimePathKeys.add(key);
    runtimeFiles.set(runtimePath, bytes);
  }
  const hasSource = [...runtimeFiles.keys()].some((path) =>
    path.startsWith("source/")
  );
  if (config && config.source_root !== (hasSource ? "source/" : undefined)) {
    return fail("Package import source root does not match its files");
  }
  const htmlPaths = [...runtimeFiles.keys()].filter((path) =>
    path.startsWith("runtime/") && path.toLowerCase().endsWith(".html")
  ).sort();
  const configuredEntrypoint = config
    ? toolPackagePathForEntrypoint(config)
    : undefined;
  const defaultEntrypoint = configuredEntrypoint ??
    (htmlPaths.includes("runtime/index.html")
      ? "runtime/index.html"
      : htmlPaths.length === 1
      ? htmlPaths[0]
      : undefined);
  if (htmlPaths.length === 0) {
    return fail("Package import has no runtime HTML entrypoint");
  }
  if (configuredEntrypoint && !runtimeFiles.has(configuredEntrypoint)) {
    return fail("Package import entrypoint is missing");
  }
  if (defaultEntrypoint && !defaultEntrypoint.toLowerCase().endsWith(".html")) {
    return fail("Package import entrypoint must be HTML");
  }
  checkUniquePaths(runtimeFiles);
  return {
    files: runtimeFiles,
    entrypoint: defaultEntrypoint,
    entrypointCandidates: defaultEntrypoint ? [defaultEntrypoint] : htmlPaths,
  };
};

/** Resolve a folder's files or an OCI Layout folder into one validated Work map. */
export const resolveToolPackageImport = async (
  entries: Iterable<PackageImportFile>,
  entrypointOverride?: string,
): Promise<ImportedPackageWork> => {
  const inspected = await inspectToolPackageImport(entries);
  const entrypoint = entrypointOverride ?? inspected.entrypoint;
  if (!entrypoint) return fail("Package import has multiple HTML entrypoints");
  if (!inspected.entrypointCandidates.includes(entrypoint)) {
    return fail("Package import entrypoint is invalid");
  }
  if (!inspected.files.has(entrypoint)) {
    return fail("Package import entrypoint is missing");
  }
  return { files: inspected.files, entrypoint };
};

const u16 = (view: DataView, offset: number) => view.getUint16(offset, true);
const u32 = (view: DataView, offset: number) => view.getUint32(offset, true);

const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const inflateRawBounded = async (
  compressed: Uint8Array,
  expectedSize: number,
): Promise<Uint8Array> => {
  const stream = new Blob([compressed.slice().buffer as ArrayBuffer])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw" as CompressionFormat));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expectedSize || total > MAX_TOTAL_BYTES) {
        await reader.cancel();
        return fail("ZIP file exceeds its declared size");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total !== expectedSize) {
    return fail("ZIP file size does not match its index");
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
};

/** Read a bounded ZIP archive without accepting links, encryption, or Zip64. */
export const readToolPackageZip = async (
  archive: Uint8Array,
): Promise<PackageImportFile[]> => {
  if (archive.byteLength < 22) return fail("ZIP archive is malformed");
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength,
  );
  const minEocd = Math.max(0, archive.byteLength - 65_557);
  let eocd = -1;
  for (let offset = archive.byteLength - 22; offset >= minEocd; offset--) {
    if (u32(view, offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0 || eocd + 22 > archive.byteLength) {
    return fail("ZIP archive is malformed");
  }
  if (
    u16(view, eocd + 4) !== 0 || u16(view, eocd + 6) !== 0 ||
    u16(view, eocd + 8) !== u16(view, eocd + 10) ||
    u16(view, eocd + 10) > TOOL_PACKAGE_IMPORT_MAX_FILES ||
    eocd + 22 + u16(view, eocd + 20) !== archive.byteLength
  ) return fail("ZIP archive layout is unsupported");
  const count = u16(view, eocd + 10);
  const centralSize = u32(view, eocd + 12);
  const centralOffset = u32(view, eocd + 16);
  if (centralOffset + centralSize > eocd) {
    return fail("ZIP central directory is malformed");
  }
  const result: PackageImportFile[] = [];
  const names = new Set<string>();
  let cursor = centralOffset;
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > eocd || u32(view, cursor) !== 0x02014b50) {
      return fail("ZIP central entry is malformed");
    }
    const madeBy = u16(view, cursor + 4) >>> 8;
    const flags = u16(view, cursor + 8);
    const method = u16(view, cursor + 10);
    const checksum = u32(view, cursor + 16);
    const compressedSize = u32(view, cursor + 20);
    const size = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const disk = u16(view, cursor + 34);
    const externalAttributes = u32(view, cursor + 38);
    const localOffset = u32(view, cursor + 42);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (
      end > centralOffset + centralSize || disk !== 0 ||
      compressedSize === 0xffffffff || size === 0xffffffff ||
      localOffset === 0xffffffff || (flags & 1) !== 0 ||
      (method !== 0 && method !== 8)
    ) return fail("ZIP archive entry is unsupported");
    const rawName = decoder.decode(
      archive.subarray(cursor + 46, cursor + 46 + nameLength),
    );
    const isDirectory = rawName.endsWith("/");
    const path = normalizePath(rawName);
    const mode = externalAttributes >>> 16;
    const fileType = mode & 0o170000;
    if (
      madeBy === 3 && fileType !== 0 &&
      fileType !== (isDirectory ? 0o040000 : 0o100000)
    ) return fail("ZIP special files are not supported");
    if (names.has(path.toLocaleLowerCase("en-US"))) {
      return fail("ZIP archive has duplicate paths");
    }
    names.add(path.toLocaleLowerCase("en-US"));
    if (size > MAX_TOTAL_BYTES || (total += size) > MAX_TOTAL_BYTES) {
      return fail("ZIP archive is too large");
    }
    if (!isDirectory) {
      if (
        localOffset + 30 > centralOffset ||
        u32(view, localOffset) !== 0x04034b50 ||
        u16(view, localOffset + 6) !== flags ||
        u16(view, localOffset + 8) !== method
      ) return fail("ZIP local entry is malformed");
      const localNameLength = u16(view, localOffset + 26);
      const localExtraLength = u16(view, localOffset + 28);
      const localName = decoder.decode(
        archive.subarray(localOffset + 30, localOffset + 30 + localNameLength),
      );
      if (localName !== rawName) {
        return fail("ZIP local path does not match its index");
      }
      const bodyOffset = localOffset + 30 + localNameLength + localExtraLength;
      const bodyEnd = bodyOffset + compressedSize;
      if (bodyEnd > centralOffset) return fail("ZIP file data is truncated");
      const compressed = archive.subarray(bodyOffset, bodyEnd);
      const bytes = method === 0
        ? new Uint8Array(compressed)
        : await inflateRawBounded(compressed, size);
      if (bytes.byteLength !== size || crc32(bytes) !== checksum) {
        return fail("ZIP file failed its size or checksum check");
      }
      result.push({ path, bytes });
    }
    cursor = end;
  }
  if (cursor !== centralOffset + centralSize) {
    return fail("ZIP central directory size is invalid");
  }
  return result;
};
