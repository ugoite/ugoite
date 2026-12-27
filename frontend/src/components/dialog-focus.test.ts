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

  it("excludes controls disabled by a fieldset", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <button id="available">Available</button>
      <fieldset disabled>
        <input id="fieldset-disabled-input" />
        <button id="fieldset-disabled-button">Unavailable</button>
      </fieldset>
    `;

    expect(focusableDialogItems(root).map((item) => item.id)).toEqual([
      "available",
    ]);
  });
});
