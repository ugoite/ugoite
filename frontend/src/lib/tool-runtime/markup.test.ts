import { describe, expect, it } from "vitest";
import {
  parseToolDocument,
  parseToolMarkup,
  TOOL_MARKUP_MAX_NODES,
  TOOL_SOURCE_MAX_BYTES,
  ToolMarkupError,
} from "./markup";

describe("parseToolDocument", () => {
  it("keeps a small Ugoite-style form and extracts inline JavaScript as source text", () => {
    const parsed = parseToolDocument(`
      <!doctype html>
      <html><head><title>Expense</title></head>
      <meta name="ugoite-api" content="1">
      <body>
        <form id="expense">
          <label for="amount">Amount</label>
          <input id="amount" name="amount" type="number" required>
          <button id="save" type="submit">Save</button>
        </form>
        <script>tool.ui.on("submit", "expense", async () => {});</script>
      </body></html>
    `);

    expect(parsed.script).toContain('tool.ui.on("submit", "expense"');
    expect(JSON.stringify(parsed.nodes)).toContain('"tag":"form"');
    expect(JSON.stringify(parsed.nodes)).toContain('"tag":"input"');
    expect(JSON.stringify(parsed.nodes)).not.toContain("tool.ui.on");
  });

  it("drops scriptable elements, event attributes, URLs, styles, and unsafe input types", () => {
    const parsed = parseToolDocument(`
      <meta name="ugoite-api" content="1">
      <form id="safe" action="https://example.test/submit" style="background:url(https://example.test)">
        <input id="amount" type="hidden" value="secret" onfocus="fetch('/steal')">
        <input id="visible" type="text" value="ok" oninput="alert(1)">
        <a href="https://example.test">External</a>
        <img src="https://example.test/image.png" onerror="fetch('/steal')">
        <svg><script>fetch('/steal')</script></svg>
      </form>
    `);

    const serialized = JSON.stringify(parsed.nodes);
    expect(serialized).toContain('"tag":"form"');
    expect(serialized).toContain('"tag":"input"');
    expect(serialized).toContain('"id":"visible"');
    expect(serialized).not.toContain("example.test");
    expect(serialized).not.toContain("oninput");
    expect(serialized).not.toContain("onfocus");
    expect(serialized).not.toContain("hidden");
    expect(serialized).not.toContain("fetch");
  });

  it("rejects external and module scripts instead of importing them", () => {
    expect(() =>
      parseToolDocument(
        '<meta name="ugoite-api" content="1"><script src="https://example.test/tool.js"></script>',
      )
    )
      .toThrowError(ToolMarkupError);
    expect(() =>
      parseToolDocument(
        '<meta name="ugoite-api" content="1"><script type="module">import "https://example.test/tool.js"</script>',
      )
    )
      .toThrowError(ToolMarkupError);
  });

  it("requires one explicit supported API version", () => {
    expect(() => parseToolDocument("<form></form>"))
      .toThrowError(/declare exactly one/i);
    expect(() => parseToolDocument('<meta name="ugoite-api" content="2">'))
      .toThrowError(/declare exactly one/i);
    expect(() =>
      parseToolDocument(
        '<meta name="ugoite-api" content="1"><meta name="ugoite-api" content="1">',
      )
    )
      .toThrowError(/declare exactly one/i);
  });

  it("accepts render fragments without an API marker and discards their scripts", () => {
    const rendered = parseToolMarkup(
      '<form id="entry"><label for="name">Name</label><input id="name"><script>globalThis.compromised=true</script></form>',
    );
    expect(rendered.script).toBe("");
    expect(JSON.stringify(rendered.nodes)).toContain('"tag":"form"');
    expect(JSON.stringify(rendered.nodes)).not.toContain("compromised");
  });

  it("bounds source bytes before parsing", () => {
    expect(() => parseToolDocument("x".repeat(TOOL_SOURCE_MAX_BYTES + 1)))
      .toThrowError(/source exceeds its size limit/i);
  });

  it("bounds the number of parsed nodes and nesting depth", () => {
    const tooManyNodes = '<meta name="ugoite-api" content="1">' +
      "<p>x</p>".repeat(TOOL_MARKUP_MAX_NODES);
    expect(() => parseToolDocument(tooManyNodes)).toThrowError(
      /structure limit/i,
    );
    const tooDeep = "<div>".repeat(40) + "x" + "</div>".repeat(40);
    expect(() => parseToolDocument(tooDeep)).toThrowError(/structure limit/i);
  });

  it("keeps the first duplicate ID so event targets remain unambiguous", () => {
    const parsed = parseToolDocument(
      '<meta name="ugoite-api" content="1"><button id="save">A</button><button id="save">B</button>',
    );
    const buttons = parsed.nodes.filter((node) => node.kind === "element");
    expect(buttons).toHaveLength(2);
    if (buttons[0]?.kind === "element" && buttons[1]?.kind === "element") {
      expect(buttons[0].attributes.id).toBe("save");
      expect(buttons[1].attributes).not.toHaveProperty("id");
    }
  });
});
