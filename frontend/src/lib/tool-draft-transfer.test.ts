import { describe, expect, it } from "vitest";
import {
  consumeToolDraftTransfer,
  peekToolDraftTransfer,
  stageToolDraftTransfer,
} from "./tool-draft-transfer";

const form = { id: "form-a", name: "Tool", version: 3 };

describe("Tool draft transfer", () => {
  it("matches the exact Space and Form and consumes one deep copy once", () => {
    const sourceBytes = new Uint8Array([1, 2, 3]);
    const sourceFiles = new Map([[
      "runtime/index.html",
      sourceBytes,
    ]]);
    expect(
      stageToolDraftTransfer(
        "space-a",
        form,
        sourceFiles,
        "runtime/index.html",
      ),
    ).toBe(true);
    sourceBytes[0] = 9;

    expect(consumeToolDraftTransfer("space-b", form)).toBeUndefined();
    expect(consumeToolDraftTransfer("space-a", { ...form, version: 4 }))
      .toBeUndefined();

    const preview = peekToolDraftTransfer("space-a", form)!;
    const previewBytes = preview.files.get("runtime/index.html")!;
    expect([...previewBytes]).toEqual([1, 2, 3]);
    expect(previewBytes).not.toBe(sourceBytes);
    previewBytes[0] = 8;

    const consumed = consumeToolDraftTransfer("space-a", form)!;
    const consumedBytes = consumed.files.get("runtime/index.html")!;
    expect([...consumedBytes]).toEqual([1, 2, 3]);
    expect(consumedBytes).not.toBe(previewBytes);
    consumedBytes[0] = 7;
    expect(consumeToolDraftTransfer("space-a", form)).toBeUndefined();
  });

  it("does not stage an incomplete handoff", () => {
    expect(
      stageToolDraftTransfer("space-a", { ...form, id: "" }, new Map(), ""),
    ).toBe(false);
  });
});
