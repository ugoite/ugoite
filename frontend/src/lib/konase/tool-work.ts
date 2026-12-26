import type { Capability, CapabilityEffect, ResourceContent } from "./host";
import type { McpRequest, McpResult } from "./mcp";

export type KonaseToolWorkSnapshot = {
  version: number;
  files: ReadonlyMap<string, Uint8Array>;
};

/** One binding per active Entry draft. The editor applies the version check atomically. */
export type KonaseToolWork = {
  spaceId: string;
  snapshot(): KonaseToolWorkSnapshot | undefined;
  replaceFiles(
    expectedVersion: number,
    files: ReadonlyMap<string, Uint8Array>,
  ): boolean;
};

const MAX_FILE_BYTES = 2 * 1024;
const MAX_AUTHORIZED_FILES = 12;
const MAX_PATH_BYTES = 512;
const MAX_PACKAGE_FILES = 256;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const WORK_URI = "ugoite-work://file/";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const operationSpecs = {
  tool_work_list: ["read", "List the selected Tool Work files and files created this turn", []],
  tool_work_read: ["read", "Read one selected Tool Work text file", ["path"]],
  tool_work_create: ["write", "Propose a new Tool Work text file", ["path", "content"]],
  tool_work_update: ["write", "Propose replacement text for a selected Tool Work file", ["path", "content"]],
  tool_work_move: ["write", "Propose moving a selected Tool Work file", ["path", "destination"]],
  tool_work_delete: ["write", "Propose deleting a selected Tool Work file", ["path"]],
  tool_work_snapshot: ["read", "Describe the current version and authorized files of this Tool Work", []],
} as const;

type Operation = keyof typeof operationSpecs;

export const toolWorkCapabilities: Capability[] = Object.entries(operationSpecs)
  .map(([name, [effect, description, fields]]) => ({
    name,
    description,
    effect,
    input_schema: {
      type: "object",
      properties: Object.fromEntries(fields.map((field) => [
        field,
        { type: "string", maxLength: field === "content" ? MAX_FILE_BYTES : MAX_PATH_BYTES + 8 },
      ])),
      required: [...fields],
      additionalProperties: false,
    },
  }));

export type ToolWorkFileChange = {
  action: "create" | "update" | "move" | "delete";
  path: string;
  destination?: string;
  before?: string;
  after?: string;
};

export const toolWorkEffect = (operation: string): CapabilityEffect | undefined =>
  Object.hasOwn(operationSpecs, operation)
    ? operationSpecs[operation as Operation][0]
    : undefined;

export const toolWorkFileUri = (path: string): string => WORK_URI + path;
export const toolWorkFilePath = (uri: string): string | undefined =>
  uri.startsWith(WORK_URI) ? uri.slice(WORK_URI.length) : undefined;

function safePath(path: string): boolean {
  if (
    !/^(runtime|source)\/[A-Za-z0-9._/-]+$/.test(path) ||
    path.length - path.indexOf("/") - 1 > MAX_PATH_BYTES
  ) return false;
  if (!/\.(html?|[cm]?js|jsx|ts|tsx|css|json|md|txt|csv)$/i.test(path)) {
    return false;
  }
  return path.split("/").every((segment) =>
    segment.length > 0 && segment.length <= 100 &&
    !segment.startsWith(".") && !segment.endsWith(".") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9]|credentials?|secrets?|tokens?|node_modules)(\.|$)/i.test(segment)
  );
}

function hasDisallowedControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code <= 0x08 || code === 0x0b || code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) || code === 0x7f
    ) return true;
  }
  return false;
}

function safeText(text: string): boolean {
  return !hasDisallowedControlCharacter(text) &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text);
}

function readText(path: string, bytes: Uint8Array | undefined): string | undefined {
  if (!safePath(path) || !bytes || bytes.byteLength > MAX_FILE_BYTES) return;
  try {
    const text = decoder.decode(bytes);
    return safeText(text) ? text : undefined;
  } catch {
    return;
  }
}

export function selectableToolWorkFiles(work: KonaseToolWork): string[] {
  const files = work.snapshot()?.files;
  return files && files.size <= MAX_PACKAGE_FILES
    ? [...files].filter(([path, bytes]) => readText(path, bytes) !== undefined)
      .map(([path]) => path).sort()
    : [];
}

function requirePath(value: unknown): string {
  if (typeof value !== "string" || !safePath(value)) {
    throw new Error("Invalid Tool Work file path");
  }
  return value;
}

function requireArguments(request: McpRequest): void {
  if (!toolWorkEffect(request.operation)) {
    throw new Error("Unsupported Tool Work operation");
  }
  const fields: readonly string[] = operationSpecs[request.operation as Operation][2];
  const keys = Object.keys(request.arguments);
  if (keys.length !== fields.length || !fields.every((key) => keys.includes(key))) {
    throw new Error("Invalid Tool Work file arguments");
  }
}

function requireContent(value: unknown): { text: string; bytes: Uint8Array } {
  if (typeof value === "string" && value.length <= MAX_FILE_BYTES && safeText(value)) {
    const bytes = encoder.encode(value);
    if (bytes.byteLength <= MAX_FILE_BYTES && decoder.decode(bytes) === value) {
      return { text: value, bytes };
    }
  }
  throw new Error("Tool Work file must contain bounded UTF-8 text");
}

function availablePath(files: ReadonlyMap<string, Uint8Array>, path: string): boolean {
  const segments = path.split("/");
  for (const other of files.keys()) {
    const otherSegments = other.split("/");
    for (let index = 0; index < Math.min(segments.length, otherSegments.length); index++) {
      if (segments[index].toLowerCase() !== otherSegments[index].toLowerCase()) break;
      if (
        segments[index] !== otherSegments[index] ||
        index === segments.length - 1 || index === otherSegments.length - 1
      ) return false;
    }
  }
  return true;
}

/** Same immutable starting version for context, reads, and proposed file edits. */
export class ToolWorkRun {
  readonly resources: ResourceContent[];
  private readonly allowedPaths: Set<string>;
  private version: number;

  constructor(
    private readonly work: KonaseToolWork,
    paths: readonly string[],
  ) {
    const snapshot = work.snapshot();
    if (!snapshot || snapshot.files.size > MAX_PACKAGE_FILES) {
      throw new Error("Tool Work is no longer active");
    }
    this.version = snapshot.version;
    this.allowedPaths = new Set(paths);
    this.resources = paths.map((path) => {
      const content = this.allowedText(snapshot, path);
      return { uri: toolWorkFileUri(path), content };
    });
  }

  current(): KonaseToolWorkSnapshot {
    const snapshot = this.work.snapshot();
    if (!snapshot || snapshot.version !== this.version) {
      throw new Error("Tool Work changed. Review the current files before continuing.");
    }
    return snapshot;
  }

  previewChange(request: McpRequest): ToolWorkFileChange {
    return this.prepareChange(request).preview;
  }

  call(request: McpRequest): McpResult {
    const snapshot = this.current();
    requireArguments(request);
    let result: Record<string, unknown>;
    if (request.operation === "tool_work_list" || request.operation === "tool_work_snapshot") {
      const files = [...this.allowedPaths].sort().map((path) => ({
        path,
        size: snapshot.files.get(path)?.byteLength ?? 0,
      }));
      result = request.operation === "tool_work_snapshot"
        ? { version: snapshot.version, files }
        : { files };
    } else if (request.operation === "tool_work_read") {
      const path = requirePath(request.arguments.path);
      result = { path, content: this.allowedText(snapshot, path) };
    } else {
      const { preview, files } = this.prepareChange(request);
      if (!this.work.replaceFiles(snapshot.version, files)) {
        throw new Error("Tool Work changed. Review the current files before continuing.");
      }
      const next = this.work.snapshot();
      if (!next) throw new Error("Tool Work is no longer active");
      this.version = next.version;
      if (preview.action === "delete" || preview.action === "move") {
        this.allowedPaths.delete(preview.path);
      }
      if (preview.action === "create") this.allowedPaths.add(preview.path);
      if (preview.destination) this.allowedPaths.add(preview.destination);
      result = { action: preview.action, path: preview.path, destination: preview.destination };
    }
    return {
      request_id: request.request_id,
      operation: request.operation,
      success: true,
      resources: [],
      resource_contents: [],
      structured_content: { ...result, _untrusted_content: true },
    };
  }

  private allowedText(snapshot: KonaseToolWorkSnapshot, path: string): string {
    const content = this.allowedPaths.has(path)
      ? readText(path, snapshot.files.get(path))
      : undefined;
    if (content === undefined) throw new Error("Tool Work file is unavailable");
    return content;
  }

  private prepareChange(request: McpRequest): {
    preview: ToolWorkFileChange;
    files: ReadonlyMap<string, Uint8Array>;
  } {
    const snapshot = this.current();
    requireArguments(request);
    const path = requirePath(request.arguments.path);
    const files = new Map(snapshot.files);
    let preview: ToolWorkFileChange;
    switch (request.operation) {
      case "tool_work_create":
      case "tool_work_update": {
        const { text, bytes } = requireContent(request.arguments.content);
        if (request.operation === "tool_work_create") {
          if (this.allowedPaths.size >= MAX_AUTHORIZED_FILES || !availablePath(files, path)) {
            throw new Error("Tool Work file cannot be created");
          }
          preview = { action: "create", path, after: text };
        } else {
          preview = { action: "update", path, before: this.allowedText(snapshot, path), after: text };
        }
        files.set(path, bytes);
        break;
      }
      case "tool_work_move": {
        const destination = requirePath(request.arguments.destination);
        this.allowedText(snapshot, path);
        const oldBytes = files.get(path)!;
        files.delete(path);
        if (path === destination || !availablePath(files, destination)) {
          throw new Error("Tool Work file cannot be moved");
        }
        files.set(destination, oldBytes);
        preview = { action: "move", path, destination };
        break;
      }
      case "tool_work_delete": {
        preview = { action: "delete", path, before: this.allowedText(snapshot, path) };
        files.delete(path);
        break;
      }
      default:
        throw new Error("Unsupported Tool Work file change");
    }
    if (
      files.size > MAX_PACKAGE_FILES ||
      [...files.values()].reduce((size, bytes) => size + bytes.byteLength, 0) >
        MAX_PACKAGE_BYTES
    ) throw new Error("Tool Work exceeds its file budget");
    return { preview, files };
  }
}
