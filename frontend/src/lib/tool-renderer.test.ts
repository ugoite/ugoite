import { afterEach, describe, expect, it } from "vitest";
import { renderToolNodes, toolEventValues } from "./tool-renderer";
import type { SafeToolNode } from "./tool-runtime/markup";

describe("Tool host renderer", () => {
  let root: HTMLDivElement | undefined;
  afterEach(() => root?.remove());

  it("namespaces IDs and builds only safe form controls", () => {
    root = document.createElement("div");
    const nodes: SafeToolNode[] = [{
      kind: "element",
      tag: "form",
      attributes: { id: "expense" },
      children: [{
        kind: "element",
        tag: "label",
        attributes: { for: "amount" },
        children: [{ kind: "text", text: "Amount" }],
      }, {
        kind: "element",
        tag: "input",
        attributes: {
          id: "amount",
          name: "amount",
          type: "number",
          value: "42",
        },
        children: [],
      }],
    }];
    renderToolNodes(root, nodes, "tool-one");

    const form = root.querySelector("form")!;
    const input = root.querySelector("input")!;
    expect(form.id).toBe("tool-one-expense");
    expect(root.querySelector("label")?.htmlFor).toBe("tool-one-amount");
    expect(input.id).toBe("tool-one-amount");
    expect(input.name).toBe("tool-one-amount");
    expect(input.value).toBe("42");
    expect(toolEventValues(form)).toEqual({ amount: "42" });
  });
});
