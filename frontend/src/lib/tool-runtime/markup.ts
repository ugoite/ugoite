import { parse } from "parse5";

export const TOOL_SOURCE_MAX_BYTES = 1_000_000;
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

export type ParsedToolDocument = {
  nodes: SafeToolNode[];
  script: string;
  apiVersion: 1;
};

export class ToolMarkupError extends Error {
  constructor(
    readonly code:
      | "source-too-large"
      | "script-source-not-allowed"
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
  "svg",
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

const collectInlineScripts = (root: ParseNode): string[] => {
  const scripts: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.tagName === "script") {
      const attributes = elementAttributes(node);
      if (attributes.has("src")) {
        throw new ToolMarkupError(
          "script-source-not-allowed",
          "Tool scripts must be stored in the HTML source",
        );
      }
      const type = (attributes.get("type") ?? "").trim().toLowerCase();
      if (
        type !== "" && type !== "text/javascript" &&
        type !== "application/javascript"
      ) {
        throw new ToolMarkupError(
          "script-source-not-allowed",
          "Tool scripts must use classic inline JavaScript",
        );
      }
      const scriptText = childrenOf(node)
        .filter((child) => child.nodeName === "#text")
        .map((child) => child.value ?? "")
        .join("");
      if (scriptText.trim().length > 0) scripts.push(scriptText);
      continue;
    }
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]);
    }
  }
  return scripts;
};

const validateApiVersion = (root: ParseNode): void => {
  const versions: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.tagName?.toLowerCase() === "meta") {
      const attributes = elementAttributes(node);
      if (attributes.get("name")?.trim().toLowerCase() === "ugoite-api") {
        versions.push(attributes.get("content")?.trim() ?? "");
      }
    }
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
): ParsedToolDocument => {
  const sourceBytes = new TextEncoder().encode(source).byteLength;
  if (sourceBytes > TOOL_SOURCE_MAX_BYTES) {
    throw new ToolMarkupError(
      "source-too-large",
      "Tool source exceeds its size limit",
    );
  }
  const root = parse(source) as unknown as ParseNode;
  validateDocumentComplexity(root);
  if (requireApiVersion) validateApiVersion(root);
  const scripts = requireApiVersion ? collectInlineScripts(root) : [];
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
    // Render fragments are data. Never return their script content to a caller
    // that could accidentally evaluate it after constructing the safe tree.
    script: requireApiVersion ? scripts.join("\n") : "",
    apiVersion: 1,
  };
};

export const parseToolDocument = (source: string): ParsedToolDocument =>
  parseToolMarkupDocument(source, true);

/** Parse safe UI markup emitted by a running Tool; scripts are discarded. */
export const parseToolMarkup = (source: string): ParsedToolDocument =>
  parseToolMarkupDocument(source, false);
