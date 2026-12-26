import { describe, expect, it } from "vitest";
import type { McpRequest } from "./mcp";
import {
  type KonaseToolWork,
  selectableToolWorkFiles,
  ToolWorkRun,
} from "./tool-work";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fixture() {
  let version = 0;
  let files: ReadonlyMap<string, Uint8Array> = new Map([
    ["runtime/index.html", encoder.encode("<p>Original</p>")],
    ["source/notes.md", encoder.encode("Unselected\t\n")],
    ["source/controls.txt", Uint8Array.of(0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1f, 0x7f)],
    ["source/secrets.json", encoder.encode('{"credential":"hidden"}')],
    ["source/blob.txt", new Uint8Array([255])],
    ["runtime/build.js", new Uint8Array(2049)],
  ]);
  const work: KonaseToolWork = {
    spaceId: "space-a",
    snapshot: () => ({ version, files }),
    replaceFiles(expected, next) {
      if (version !== expected) return false;
      files = next;
      version += 1;
      return true;
    },
  };
  return { work, files: () => files };
}

function request(operation: string, args: Record<string, unknown> = {}): McpRequest {
  return { request_id: "file-effect", server: "ugoite", operation, arguments: args };
}

describe("Konase Tool Work file capability", () => {
  it("offers only safe text and limits reads and snapshots to selected or created files", () => {
    const { work } = fixture();
    expect(selectableToolWorkFiles(work)).toEqual(["runtime/index.html", "source/notes.md"]);
    const run = new ToolWorkRun(work, ["runtime/index.html"]);
    expect(run.call(request("tool_work_read", { path: "runtime/index.html" })))
      .toMatchObject({ structured_content: { content: "<p>Original</p>", _untrusted_content: true } });
    expect(() => run.call(request("tool_work_read", { path: "source/notes.md" })))
      .toThrow(/unavailable/);
    expect(run.call(request("tool_work_snapshot")).structured_content).toEqual({
      _untrusted_content: true,
      version: 0,
      files: [{ path: "runtime/index.html", size: 15 }],
    });
    expect(run.call(request("tool_work_list")).structured_content).toEqual({
      _untrusted_content: true,
      files: [{ path: "runtime/index.html", size: 15 }],
    });
  });

  it("creates, updates, moves and deletes from the same versioned draft", () => {
    const { work, files } = fixture();
    const run = new ToolWorkRun(work, ["runtime/index.html"]);
    const update = request("tool_work_update", {
      path: "runtime/index.html",
      content: "<p>Updated</p>",
    });
    expect(run.previewChange(update)).toEqual({
      action: "update",
      path: "runtime/index.html",
      before: "<p>Original</p>",
      after: "<p>Updated</p>",
    });
    expect(decoder.decode(files().get("runtime/index.html"))).toBe("<p>Original</p>");
    run.call(update);
    run.call(request("tool_work_create", { path: "runtime/app.js", content: "const n = 1;" }));
    run.call(request("tool_work_move", { path: "runtime/app.js", destination: "runtime/app.mjs" }));
    expect(run.call(request("tool_work_read", { path: "runtime/app.mjs" })).structured_content)
      .toMatchObject({ content: "const n = 1;" });
    run.call(request("tool_work_delete", { path: "runtime/app.mjs" }));
    expect(files().has("runtime/app.mjs")).toBe(false);
    expect(files().has("runtime/app.js")).toBe(false);
    expect(decoder.decode(files().get("runtime/index.html"))).toBe("<p>Updated</p>");
    expect(decoder.decode(files().get("source/notes.md"))).toBe("Unselected\t\n");
  });

  it("rejects unsafe paths, unselected writes, oversized files and collisions", () => {
    const { work, files } = fixture();
    const run = new ToolWorkRun(work, ["runtime/index.html"]);
    for (const path of [
      "runtime/../outside.js", "/runtime/file.js", "runtime/secrets.json",
      "runtime/Index.html", "source/blob.txt/nested.js",
    ]) {
      expect(() => run.call(request("tool_work_create", { path, content: "x" }))).toThrow();
    }
    expect(() => run.call(request("tool_work_update", {
      path: "source/notes.md",
      content: "overwritten",
    }))).toThrow(/unavailable/);
    expect(() => run.call(request("tool_work_update", {
      path: "runtime/index.html",
      content: "界".repeat(700),
    }))).toThrow(/bounded/);
    expect(decoder.decode(files().get("runtime/index.html"))).toBe("<p>Original</p>");
    expect(work.snapshot()?.version).toBe(0);
  });

  it("rejects a prepared change when the editor advances or refuses the draft version", () => {
    const { work, files } = fixture();
    const run = new ToolWorkRun(work, ["runtime/index.html"]);
    const update = request("tool_work_update", {
      path: "runtime/index.html",
      content: "<p>Model</p>",
    });
    run.previewChange(update);
    const edited = new Map(files());
    edited.set("runtime/index.html", encoder.encode("<p>Human</p>"));
    expect(work.replaceFiles(0, edited)).toBe(true);
    expect(() => run.call(update)).toThrow(/Work changed/);
    const refuses = new ToolWorkRun({
      ...work,
      replaceFiles: () => false,
    }, ["runtime/index.html"]);
    expect(() => refuses.call(update)).toThrow(/Work changed/);
    expect(decoder.decode(files().get("runtime/index.html"))).toBe("<p>Human</p>");
  });

  it("preserves the file count and byte budgets before invoking the editor", () => {
    const create = request("tool_work_create", { path: "runtime/new.js", content: "x" });
    const largeFile = new Uint8Array(8 * 1024 * 1024);
    const cases = [
      new Map(Array.from({ length: 256 }, (_, index) => [
        `runtime/${index}.js`,
        new Uint8Array(),
      ] as const)),
      new Map(Array.from({ length: 4 }, (_, index) => [
        `runtime/${index}.js`,
        largeFile,
      ] as const)),
    ];
    for (const files of cases) {
      let applied = false;
      const run = new ToolWorkRun({
        spaceId: "space-a",
        snapshot: () => ({ version: 0, files }),
        replaceFiles: () => {
          applied = true;
          return true;
        },
      }, []);
      expect(() => run.previewChange(create)).toThrow(/budget/);
      expect(() => run.call(create)).toThrow(/budget/);
      expect(applied).toBe(false);
    }
  });
});
