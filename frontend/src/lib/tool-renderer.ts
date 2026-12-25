import type { SafeToolNode } from "./tool-runtime/markup";

const setBooleanAttribute = (element: Element, name: string) => {
  if (name === "checked" && element instanceof HTMLInputElement) {
    element.checked = true;
  } else if (name === "selected" && element instanceof HTMLOptionElement) {
    element.selected = true;
  } else if (name === "readonly" && "readOnly" in element) {
    (element as HTMLInputElement | HTMLTextAreaElement).readOnly = true;
  } else {
    element.setAttribute(name, "");
  }
};

const renderNode = (
  node: SafeToolNode,
  namespace: string,
): Node => {
  if (node.kind === "text") return document.createTextNode(node.text);

  const element = document.createElement(node.tag);
  const originalId = node.attributes.id;
  for (const [name, value] of Object.entries(node.attributes)) {
    if (name === "id" && typeof value === "string") {
      element.id = `${namespace}-${value}`;
      element.dataset.toolId = value;
    } else if (name === "for" && typeof value === "string") {
      element.setAttribute("for", `${namespace}-${value}`);
    } else if (name === "name" && typeof value === "string") {
      element.setAttribute("name", `${namespace}-${value}`);
      element.dataset.toolName = value;
    } else if (typeof value === "boolean") {
      setBooleanAttribute(element, name);
    } else if (name === "value" && element instanceof HTMLInputElement) {
      element.value = value;
    } else {
      element.setAttribute(name, value);
    }
  }
  if (typeof originalId !== "string") delete element.dataset.toolId;
  for (const child of node.children) {
    element.append(renderNode(child, namespace));
  }
  return element;
};

/** Build host DOM from the parser's closed safe node vocabulary. */
export function renderToolNodes(
  root: HTMLElement,
  nodes: SafeToolNode[],
  namespace: string,
): void {
  const fragment = document.createDocumentFragment();
  for (const node of nodes) fragment.append(renderNode(node, namespace));
  root.replaceChildren(fragment);
}

export function toolEventValues(
  form: HTMLFormElement | null,
): Record<string, string | boolean | string[]> {
  if (!form) return {};
  const values: Record<string, string | boolean | string[]> = Object.create(
    null,
  );
  for (
    const control of form.querySelectorAll<
      HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >("input[data-tool-name], select[data-tool-name], textarea[data-tool-name]")
  ) {
    const name = control.dataset.toolName;
    if (!name) continue;
    if (control instanceof HTMLInputElement && control.type === "checkbox") {
      values[name] = control.checked;
    } else if (
      control instanceof HTMLInputElement && control.type === "radio"
    ) {
      if (control.checked) values[name] = control.value;
    } else if (control instanceof HTMLSelectElement && control.multiple) {
      values[name] = Array.from(
        control.selectedOptions,
        (option) => option.value,
      );
    } else {
      values[name] = control.value;
    }
  }
  return values;
}
