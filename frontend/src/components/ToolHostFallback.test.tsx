import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "~/lib/i18n";
import { ToolHostFallback } from "./ToolHostFallback";

describe("ToolHostFallback", () => {
  afterEach(() => {
    cleanup();
    setLocale("en");
  });

  it("shows a quiet, announced loading state while opening a Tool", () => {
    render(() => <ToolHostFallback state="loading" />);

    expect(screen.getByRole("status")).toHaveTextContent("Opening Tool");
    expect(
      screen.getByRole("status").closest('[aria-busy="true"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("shows a clear closed state and a route back to Ugoite", () => {
    render(() => <ToolHostFallback state="closed" />);

    expect(screen.getByRole("heading", { name: "Tool closed" }))
      .toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Ugoite" }))
      .toHaveAttribute("href", "/spaces");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a recoverable alert when a Tool session cannot open", () => {
    render(() => <ToolHostFallback state="failed" />);

    expect(screen.getByRole("heading", { name: "Tool" }))
      .toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not open Tool.");
    expect(screen.getByRole("link", { name: "Open Ugoite" }))
      .toHaveAttribute("href", "/spaces");
  });
});
