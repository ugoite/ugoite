import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { PageHeader } from "./PageHeader";

describe("PageHeader", () => {
  it("places the parent link before the title and groups page actions", () => {
    render(() => (
      <PageHeader
        back={<a class="back-link" href="/parent">Back to parent</a>}
        title={<h1>Entry history</h1>}
        actions={<button type="button">Restore</button>}
      />
    ));

    const heading = screen.getByRole("heading", { name: "Entry history" });
    const header = heading.closest(".screenHead");
    expect(header?.classList.contains("screenHead")).toBe(true);

    const start = header?.querySelector(".screenHeadStart");
    const back = screen.getByRole("link", { name: "Back to parent" });
    const action = screen.getByRole("button", { name: "Restore" });
    expect(start?.firstElementChild).toBe(back);
    expect(start?.contains(heading)).toBe(true);
    expect(action.parentElement?.classList.contains("actions")).toBe(true);
  });

  it("uses the same title structure when a route has no back link or actions", () => {
    render(() => <PageHeader title={<h1>Spaces</h1>} />);

    const heading = screen.getByRole("heading", { name: "Spaces" });
    expect(heading.closest(".screenTitle")).not.toBeNull();
    expect(heading.closest(".screenHeadStart")).not.toBeNull();
    expect(document.querySelector(".screenHead .actions")).toBeNull();
  });
});
