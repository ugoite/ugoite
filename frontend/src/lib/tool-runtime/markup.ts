import { parse } from "parse5";
import { parse as parseJavaScript } from "@babel/parser";

export const TOOL_ENTRYPOINT_MAX_BYTES = 1_000_000;
export const TOOL_RUNTIME_SCRIPT_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const TOOL_RUNTIME_SCRIPT_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
export const TOOL_RUNTIME_MAX_SCRIPTS = 256;
// Package paths permit 512 bytes below the `runtime/` root.
export const TOOL_RUNTIME_PATH_MAX_LENGTH = "runtime/".length + 512;
export const TOOL_MARKUP_MAX_NODES = 10_000;
export const TOOL_MARKUP_MAX_DEPTH = 32;

export type SafeToolTag =
  | "form"
  | "label"
  | "input"
  | "select"
  | "option"
  | "textarea"
  | "button"
  | "fieldset"
  | "legend"
  | "div"
  | "p"
  | "span"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "ul"
  | "ol"
  | "li"
  | "table"
  | "thead"
  | "tbody"
  | "tr"
  | "th"
  | "td"
  | "br"
  | "hr"
  | "strong"
  | "em"
  | "small"
  | "pre"
  | "code";

export type SafeToolNode =
  | { kind: "text"; text: string }
  | {
    kind: "element";
    tag: SafeToolTag;
    attributes: Record<string, string | boolean>;
    children: SafeToolNode[];
  };

export type ToolRuntimeScript = {
  /** Exact Package path, or the entrypoint path for inline scripts. */
  path: string;
  /** JavaScript bytes decoded as strict UTF-8. */
  source: string;
  kind: "inline" | "package";
};

/**
 * Fully resolved input for the fixed Tool Runner. The HTML is retained as the
 * identity of the entrypoint and for diagnostics; only the safe node tree and
 * the ordered scripts are handed to the iframe/Worker.
 */
export type ToolRuntimeProgram = {
  entrypointPath: string;
  entrypointHtml: string;
  scripts: ToolRuntimeScript[];
};

export type ParsedToolDocument = {
  nodes: SafeToolNode[];
  runtimeProgram: ToolRuntimeProgram;
  apiVersion: 1;
};

export class ToolMarkupError extends Error {
  constructor(
    readonly code:
      | "source-too-large"
      | "script-source-not-allowed"
      | "script-reference-invalid"
      | "script-file-missing"
      | "script-file-too-large"
      | "script-program-invalid"
      | "unsupported-api-version"
      | "markup-too-large"
      | "markup-too-complex",
    message: string,
  ) {
    super(message);
    this.name = "ToolMarkupError";
  }
}

type ParseNode = {
  nodeName?: string;
  tagName?: string;
  namespaceURI?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: ParseNode[];
};

const safeTags = new Set<SafeToolTag>([
  "form",
  "label",
  "input",
  "select",
  "option",
  "textarea",
  "button",
  "fieldset",
  "legend",
  "div",
  "p",
  "span",
  "h1",
  "h2",
  "h3",
  "h4",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "br",
  "hr",
  "strong",
  "em",
  "small",
  "pre",
  "code",
]);

const discardedSubtrees = new Set([
  "audio",
  "base",
  "canvas",
  "embed",
  "iframe",
  "img",
  "link",
  "math",
  "meta",
  "object",
  "script",
  "source",
  "style",
  "noscript",
  "svg",
  "template",
  "track",
  "video",
]);

const allowedAttributes: Partial<Record<SafeToolTag, ReadonlySet<string>>> = {
  form: new Set(["id", "name"]),
  label: new Set(["id", "for"]),
  input: new Set([
    "id",
    "name",
    "type",
    "value",
    "placeholder",
    "required",
    "disabled",
    "checked",
    "min",
    "max",
    "step",
    "readonly",
    "maxlength",
    "minlength",
    "aria-label",
  ]),
  select: new Set([
    "id",
    "name",
    "required",
    "disabled",
    "multiple",
    "aria-label",
  ]),
  option: new Set(["id", "value", "selected", "disabled"]),
  textarea: new Set([
    "id",
    "name",
    "placeholder",
    "required",
    "disabled",
    "readonly",
    "rows",
    "cols",
    "maxlength",
    "minlength",
    "aria-label",
  ]),
  button: new Set(["id", "name", "type", "value", "disabled"]),
  fieldset: new Set(["id", "disabled"]),
  legend: new Set(["id"]),
  th: new Set(["scope"]),
};

const booleanAttributes = new Set([
  "checked",
  "disabled",
  "multiple",
  "readonly",
  "required",
  "selected",
]);

const allowedInputTypes = new Set([
  "button",
  "checkbox",
  "date",
  "email",
  "number",
  "radio",
  "reset",
  "search",
  "submit",
  "tel",
  "text",
  "url",
]);

const isParseElement = (node: ParseNode): boolean =>
  typeof node.tagName === "string";

const isAstNode = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  "type" in value && typeof (value as { type?: unknown }).type === "string";

const childrenOf = (node: ParseNode): ParseNode[] => node.childNodes ?? [];

const elementAttributes = (node: ParseNode): Map<string, string> =>
  new Map((node.attrs ?? []).map((attribute) => [
    attribute.name.toLowerCase(),
    attribute.value,
  ]));

const bodyChildren = (root: ParseNode): ParseNode[] => {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.tagName === "body") return childrenOf(node);
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return childrenOf(root);
};

const assertClassicScriptAttributes = (
  attributes: Map<string, string>,
): void => {
  for (const name of attributes.keys()) {
    if (name !== "src" && name !== "type" && name !== "id") {
      throw new ToolMarkupError(
        "script-source-not-allowed",
        "Tool scripts must use predictable Package order",
      );
    }
  }
  const type = (attributes.get("type") ?? "").trim().toLowerCase();
  if (
    type !== "" && type !== "text/javascript" &&
    type !== "application/javascript"
  ) {
    throw new ToolMarkupError(
      "script-source-not-allowed",
      "Tool scripts must use classic JavaScript",
    );
  }
};

const resolveScriptPath = (
  entrypointPath: string,
  reference: string,
): string => {
  if (
    reference.length === 0 || reference !== reference.trim() ||
    reference.includes("\\") || reference.includes("%") ||
    reference.includes("?") || reference.includes("#") ||
    reference.includes(":") || reference.startsWith("/") ||
    !/^[A-Za-z0-9._/-]+$/.test(reference)
  ) {
    throw new ToolMarkupError(
      "script-reference-invalid",
      "Tool script references must be plain relative Package paths",
    );
  }
  const requestedSegments = reference.split("/");
  if (requestedSegments[0] === ".") requestedSegments.shift();
  if (
    requestedSegments.length === 0 ||
    requestedSegments.some((segment) =>
      segment.length === 0 || segment === "." || segment === ".."
    )
  ) {
    throw new ToolMarkupError(
      "script-reference-invalid",
      "Tool script references cannot move outside their Package directory",
    );
  }
  const directory = entrypointPath.slice(
    0,
    entrypointPath.lastIndexOf("/") + 1,
  );
  const resolved = `${directory}${requestedSegments.join("/")}`;
  if (
    !resolved.startsWith("runtime/") ||
    resolved.length > TOOL_RUNTIME_PATH_MAX_LENGTH ||
    !resolved.toLowerCase().endsWith(".js")
  ) {
    throw new ToolMarkupError(
      "script-reference-invalid",
      "Tool script references must name a runtime JavaScript file",
    );
  }
  return resolved;
};

const decodeUtf8 = (bytes: Uint8Array, path: string): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ToolMarkupError(
      "script-source-not-allowed",
      `Tool script ${path} must be UTF-8`,
    );
  }
};

const collectPackageScripts = (
  root: ParseNode,
  entrypointPath: string,
  runtimeFiles: ReadonlyMap<string, Uint8Array>,
): ToolRuntimeScript[] => {
  const scripts: ToolRuntimeScript[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.tagName !== undefined && !isHtmlElement(node)) continue;
    if (node.tagName === "script") {
      const attributes = elementAttributes(node);
      assertClassicScriptAttributes(attributes);
      const inlineSource = childrenOf(node)
        .filter((child) => child.nodeName === "#text")
        .map((child) => child.value ?? "")
        .join("");
      if (attributes.has("src")) {
        if (inlineSource.trim().length > 0) {
          throw new ToolMarkupError(
            "script-source-not-allowed",
            "A Tool script cannot mix inline code and a Package reference",
          );
        }
        const path = resolveScriptPath(entrypointPath, attributes.get("src")!);
        const bytes = runtimeFiles.get(path);
        if (!bytes) {
          throw new ToolMarkupError(
            "script-file-missing",
            `Tool script ${path} is missing from the Package`,
          );
        }
        if (bytes.byteLength > TOOL_RUNTIME_SCRIPT_FILE_MAX_BYTES) {
          throw new ToolMarkupError(
            "script-file-too-large",
            `Tool script ${path} exceeds its file size limit`,
          );
        }
        scripts.push({
          path,
          source: decodeUtf8(bytes, path),
          kind: "package",
        });
      } else if (inlineSource.trim().length > 0) {
        scripts.push({
          path: entrypointPath,
          source: inlineSource,
          kind: "inline",
        });
      }
      continue;
    }
    if (isDiscardedRuntimeSubtree(node)) continue;
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return scripts;
};

const validateScriptProgram = (scripts: ToolRuntimeScript[]): void => {
  if (scripts.length > TOOL_RUNTIME_MAX_SCRIPTS) {
    throw new ToolMarkupError(
      "script-program-invalid",
      "Tool Package has too many runtime scripts",
    );
  }
  let totalBytes = 0;
  for (const script of scripts) {
    const bytes = new TextEncoder().encode(script.source).byteLength;
    totalBytes += bytes;
    if (
      script.kind === "package" &&
      bytes > TOOL_RUNTIME_SCRIPT_FILE_MAX_BYTES
    ) {
      throw new ToolMarkupError(
        "script-file-too-large",
        `Tool script ${script.path} exceeds its file size limit`,
      );
    }
  }
  if (totalBytes > TOOL_RUNTIME_SCRIPT_TOTAL_MAX_BYTES) {
    throw new ToolMarkupError(
      "script-program-invalid",
      "Tool JavaScript exceeds its total size limit",
    );
  }

  const source = scripts.map((script) => script.source).join("\n;\n");
  if (source.length === 0) return;
  const wrapToolProgram = (program: string) =>
    `(function () {\n"use strict";\n${program}\n}).call(undefined);`;
  try {
    // Every file and the final program use the strict function scope that the
    // fixed Runner executes. Parse files separately, then parse the exact
    // ordered wrapper to catch declarations that cannot coexist.
    for (const script of scripts) {
      const fileProgram = parseJavaScript(`"use strict";\n${script.source}`, {
        sourceType: "script",
      });
      assertNoDynamicImport(
        fileProgram.program as unknown as Record<string, unknown>,
      );
    }
    const parsed = parseJavaScript(wrapToolProgram(source), {
      sourceType: "script",
    });
    const stack: Array<Record<string, unknown>> = [
      parsed.program as unknown as Record<string, unknown>,
    ];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (
        node.type === "ImportExpression" ||
        (node.type === "CallExpression" && isAstNode(node.callee) &&
          node.callee.type === "Import")
      ) {
        throw new Error("Tool scripts cannot dynamically import modules");
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            if (isAstNode(item)) stack.push(item);
          }
        } else if (isAstNode(value)) stack.push(value);
      }
    }
  } catch (error) {
    throw new ToolMarkupError(
      "script-program-invalid",
      error instanceof Error
        ? `Tool JavaScript is invalid: ${error.message}`
        : "Tool JavaScript is invalid",
    );
  }
};

const assertNoDynamicImport = (program: Record<string, unknown>): void => {
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.type === "ImportExpression" ||
      (node.type === "CallExpression" && isAstNode(node.callee) &&
        node.callee.type === "Import")
    ) {
      throw new Error("Tool scripts cannot dynamically import modules");
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isAstNode(item)) stack.push(item);
      } else if (isAstNode(value)) {
        stack.push(value);
      }
    }
  }
};

const validateApiVersion = (root: ParseNode): void => {
  const versions: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.tagName !== undefined && !isHtmlElement(node)) continue;
    if (node.tagName?.toLowerCase() === "meta") {
      const attributes = elementAttributes(node);
      if (attributes.get("name")?.trim().toLowerCase() === "ugoite-api") {
        versions.push(attributes.get("content")?.trim() ?? "");
      }
    }
    if (isDiscardedRuntimeSubtree(node)) continue;
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  if (versions.length !== 1 || versions[0] !== "1") {
    throw new ToolMarkupError(
      "unsupported-api-version",
      "Tool source must declare exactly one Ugoite API version 1",
    );
  }
};

const validateDocumentComplexity = (root: ParseNode): void => {
  let nodesSeen = 0;
  const stack: Array<[ParseNode, number]> = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    nodesSeen += 1;
    if (nodesSeen > TOOL_MARKUP_MAX_NODES || depth > TOOL_MARKUP_MAX_DEPTH) {
      throw new ToolMarkupError(
        "markup-too-complex",
        "Tool UI exceeds its structure limit",
      );
    }
    for (const child of childrenOf(node)) stack.push([child, depth + 1]);
  }
};

const isHtmlElement = (node: ParseNode): boolean =>
  node.namespaceURI === "http://www.w3.org/1999/xhtml";

const isDiscardedRuntimeSubtree = (node: ParseNode): boolean =>
  node.tagName !== undefined && discardedSubtrees.has(node.tagName);

const safeAttributes = (
  tag: SafeToolTag,
  node: ParseNode,
  usedIds: Set<string>,
): Record<string, string | boolean> => {
  const result: Record<string, string | boolean> = {};
  const allow = allowedAttributes[tag] ?? new Set<string>();
  for (const [name, rawValue] of elementAttributes(node)) {
    if (!allow.has(name) || name.startsWith("on") || rawValue.length > 512) {
      continue;
    }
    if (name === "id") {
      if (
        !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(rawValue) || usedIds.has(rawValue)
      ) {
        continue;
      }
      usedIds.add(rawValue);
    }
    if (name === "for" && !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(rawValue)) {
      continue;
    }
    if (
      name === "type" && tag === "input" &&
      !allowedInputTypes.has(rawValue.toLowerCase())
    ) {
      continue;
    }
    if (
      name === "type" && tag === "button" &&
      !["button", "reset", "submit"].includes(rawValue.toLowerCase())
    ) {
      continue;
    }
    if (booleanAttributes.has(name)) {
      result[name] = true;
    } else {
      result[name] = rawValue;
    }
  }
  if (tag === "input" && !("type" in result)) result.type = "text";
  if (tag === "button" && !("type" in result)) result.type = "button";
  if (
    tag === "th" && result.scope &&
    !["row", "col", "rowgroup", "colgroup"].includes(String(result.scope))
  ) {
    delete result.scope;
  }
  return result;
};

const parseToolMarkupDocument = (
  source: string,
  requireApiVersion: boolean,
  entrypointPath = "runtime/index.html",
  runtimeFiles: ReadonlyMap<string, Uint8Array> = new Map(),
): ParsedToolDocument => {
  if (
    entrypointPath.length > TOOL_RUNTIME_PATH_MAX_LENGTH ||
    !/^runtime\/[A-Za-z0-9._/-]+$/.test(entrypointPath) ||
    entrypointPath.split("/").some((segment) =>
      segment.length === 0 || segment.length > 100 || segment === "." ||
      segment === ".." || segment.endsWith(".")
    )
  ) {
    throw new ToolMarkupError(
      "script-reference-invalid",
      "Tool entrypoint must be a safe Package runtime path",
    );
  }
  const sourceBytes = new TextEncoder().encode(source).byteLength;
  if (sourceBytes > TOOL_ENTRYPOINT_MAX_BYTES) {
    throw new ToolMarkupError(
      "source-too-large",
      "Tool source exceeds its size limit",
    );
  }
  const root = parse(source) as unknown as ParseNode;
  validateDocumentComplexity(root);
  if (requireApiVersion) validateApiVersion(root);
  const scripts = requireApiVersion
    ? collectPackageScripts(root, entrypointPath, runtimeFiles)
    : [];
  if (requireApiVersion) validateScriptProgram(scripts);
  let textBytes = 0;
  const usedIds = new Set<string>();
  const convert = (node: ParseNode, depth: number): SafeToolNode[] => {
    if (node.nodeName === "#text") {
      const text = node.value ?? "";
      textBytes += new TextEncoder().encode(text).byteLength;
      if (textBytes > 100_000) {
        throw new ToolMarkupError(
          "markup-too-complex",
          "Tool UI text exceeds its size limit",
        );
      }
      return text.length === 0 ? [] : [{ kind: "text", text }];
    }
    if (!isParseElement(node)) return [];
    const tagName = node.tagName!.toLowerCase();
    if (discardedSubtrees.has(tagName)) return [];
    if (tagName === "input") {
      const inputType = elementAttributes(node).get("type")?.toLowerCase();
      if (inputType && !allowedInputTypes.has(inputType)) return [];
    }
    const children = childrenOf(node)
      .flatMap((child) => convert(child, depth + 1));
    if (!safeTags.has(tagName as SafeToolTag)) return children;
    const tag = tagName as SafeToolTag;
    return [{
      kind: "element",
      tag,
      attributes: safeAttributes(tag, node, usedIds),
      children,
    }];
  };

  const nodes = bodyChildren(root).flatMap((node) => convert(node, 0));
  return {
    nodes,
    runtimeProgram: {
      entrypointPath,
      entrypointHtml: source,
      scripts,
    },
    apiVersion: 1,
  };
};

export const parseToolPackageDocument = (
  entrypointPath: string,
  entrypointHtml: string,
  runtimeFiles: ReadonlyMap<string, Uint8Array>,
): ParsedToolDocument =>
  parseToolMarkupDocument(
    entrypointHtml,
    true,
    entrypointPath,
    runtimeFiles,
  );

/** Parse safe UI markup emitted by a running Tool; scripts are discarded. */
export const parseToolMarkup = (source: string): ParsedToolDocument =>
  parseToolMarkupDocument(source, false);
