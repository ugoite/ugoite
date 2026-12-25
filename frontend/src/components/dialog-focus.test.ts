import { describe, expect, it } from "vitest";
import { focusableDialogItems } from "./dialog-focus";

describe("focusableDialogItems", () => {
  it("does not trap focus on controls inside hidden or inert content", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <button id="visible">Visible</button>
      <section hidden><button id="hidden">Hidden</button></section>
      <section inert><input id="inert" /></section>
    `;

    expect(focusableDialogItems(root).map((item) => item.id)).toEqual([
      "visible",
    ]);
  });
});
