import { describe, expect, it } from "vitest";
import {
  parseToolMarkup,
  parseToolPackageDocument,
  TOOL_ENTRYPOINT_MAX_BYTES,
  TOOL_MARKUP_MAX_NODES,
  ToolMarkupError,
} from "./markup";

describe("parseToolPackageDocument", () => {
  const parse = (html: string, files = new Map<string, Uint8Array>()) =>
    parseToolPackageDocument("runtime/index.html", html, files);

  it("keeps safe form markup and preserves the ordered inline scripts", () => {
    const parsed = parse(`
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

    expect(parsed.runtimeProgram.scripts).toHaveLength(1);
    expect(parsed.runtimeProgram.scripts[0]?.source).toContain(
      'tool.ui.on("submit", "expense"',
    );
    expect(parsed.runtimeProgram.scripts[0]?.kind).toBe("inline");
    expect(JSON.stringify(parsed.nodes)).toContain('"tag":"form"');
    expect(JSON.stringify(parsed.nodes)).toContain('"tag":"input"');
    expect(JSON.stringify(parsed.nodes)).not.toContain("tool.ui.on");
  });

  it("drops scriptable elements, event attributes, URLs, styles, and unsafe input types", () => {
    const parsed = parse(`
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
      parse(
        '<meta name="ugoite-api" content="1"><script src="https://example.test/tool.js"></script>',
      )
    )
      .toThrowError(ToolMarkupError);
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><script type="module">import "https://example.test/tool.js"</script>',
      )
    )
      .toThrowError(ToolMarkupError);
  });

  it("requires one explicit supported API version", () => {
    expect(() => parse("<form></form>"))
      .toThrowError(/declare exactly one/i);
    expect(() => parse('<meta name="ugoite-api" content="2">'))
      .toThrowError(/declare exactly one/i);
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><meta name="ugoite-api" content="1">',
      )
    )
      .toThrowError(/declare exactly one/i);
  });

  it("accepts render fragments without an API marker and discards their scripts", () => {
    const rendered = parseToolMarkup(
      '<form id="entry"><label for="name">Name</label><input id="name"><script>globalThis.compromised=true</script></form>',
    );
    expect(rendered.runtimeProgram.scripts).toEqual([]);
    expect(JSON.stringify(rendered.nodes)).toContain('"tag":"form"');
    expect(JSON.stringify(rendered.nodes)).not.toContain("compromised");
  });

  it("bounds source bytes before parsing", () => {
    expect(() => parse("x".repeat(TOOL_ENTRYPOINT_MAX_BYTES + 1)))
      .toThrowError(/source exceeds its size limit/i);
  });

  it("bounds the number of parsed nodes and nesting depth", () => {
    const tooManyNodes = '<meta name="ugoite-api" content="1">' +
      "<p>x</p>".repeat(TOOL_MARKUP_MAX_NODES);
    expect(() => parse(tooManyNodes)).toThrowError(
      /structure limit/i,
    );
    const tooDeep = "<div>".repeat(40) + "x" + "</div>".repeat(40);
    expect(() => parse(tooDeep)).toThrowError(/structure limit/i);
  });

  it("keeps the first duplicate ID so event targets remain unambiguous", () => {
    const parsed = parse(
      '<meta name="ugoite-api" content="1"><button id="save">A</button><button id="save">B</button>',
    );
    const buttons = parsed.nodes.filter((node) => node.kind === "element");
    expect(buttons).toHaveLength(2);
    if (buttons[0]?.kind === "element" && buttons[1]?.kind === "element") {
      expect(buttons[0].attributes.id).toBe("save");
      expect(buttons[1].attributes).not.toHaveProperty("id");
    }
  });

  it("resolves relative Package scripts in exact document order", () => {
    const parsed = parse(
      `
      <meta name="ugoite-api" content="1">
      <script>globalThis.order = ["inline-1"];</script>
      <script src="./vendor/chart.js"></script>
      <script src="app.js"></script>
      <script>globalThis.order.push("inline-2");</script>
    `,
      new Map([
        [
          "runtime/vendor/chart.js",
          new TextEncoder().encode("globalThis.order.push('vendor');"),
        ],
        [
          "runtime/app.js",
          new TextEncoder().encode("globalThis.order.push('app');"),
        ],
      ]),
    );

    expect(parsed.runtimeProgram.scripts.map(({ path, kind }) => [path, kind]))
      .toEqual([
        ["runtime/index.html", "inline"],
        ["runtime/vendor/chart.js", "package"],
        ["runtime/app.js", "package"],
        ["runtime/index.html", "inline"],
      ]);
  });

  it("rejects external, ambiguous, dynamic, and unresolved script loads", () => {
    const invalidReferences = [
      "https://example.test/app.js",
      "//example.test/app.js",
      "/app.js",
      "../app.js",
      "./%61pp.js",
      "./app.js?mode=1",
      "./app.js#part",
      "./app.ts",
    ];
    for (const reference of invalidReferences) {
      expect(() =>
        parse(
          `<meta name="ugoite-api" content="1"><script src="${reference}"></script>`,
        )
      ).toThrowError(ToolMarkupError);
    }
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><script async src="app.js"></script>',
      )
    ).toThrowError(ToolMarkupError);
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><script src="missing.js"></script>',
      )
    ).toThrowError(/missing from the Package/i);
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><script>import("./app.js")</script>',
      )
    ).toThrowError(/dynamically import/i);
  });

  it("rejects JavaScript that escapes the isolated function wrapper", () => {
    expect(() =>
      parse(
        '<meta name="ugoite-api" content="1"><script>} self.secret = true; function escape() {}</script>',
      )
    ).toThrowError(ToolMarkupError);
  });
});
