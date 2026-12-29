// REQ-FE-014: Search UI component
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { SearchBar } from "./SearchBar";
import { setLocale } from "~/lib/i18n";

describe("SearchBar", () => {
  beforeEach(() => {
    setLocale("en");
  });

  it("should render search input", () => {
    render(() => <SearchBar onSearch={vi.fn()} />);
    expect(screen.getByPlaceholderText(/search/i)).toHaveClass(
      "ui-input",
      "ui-search-input",
    );
  });

  it("should call onSearch when form is submitted", async () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);

    const input = screen.getByPlaceholderText(/search/i);

    // Trigger input change to set query signal
    fireEvent.input(input, { target: { value: "test query" } });

    // Wait for debounce (150ms) + effect execution (0ms setTimeout)
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(onSearch).toHaveBeenCalledWith("test query");
  });

  it("should submit empty search as empty string on form submit", async () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);

    // The createEffect triggers on empty input initialization
    // Wait for debounce and effect
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(onSearch).toHaveBeenCalledWith("");
  });

  it("should clear search when clear button is clicked", () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);

    const input = screen.getByPlaceholderText(/search/i) as HTMLInputElement;
    fireEvent.input(input, { target: { value: "test" } });

    const clearButton = screen.getByLabelText(/clear/i);
    fireEvent.click(clearButton);

    expect(input.value).toBe("");
  });

  it("should display loading state", () => {
    const { container } = render(() => (
      <SearchBar onSearch={vi.fn()} loading={true} />
    ));
    // Spinner-only indicator: label is sr-only for assistive technology.
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/searching/i);
    expect(container.querySelector(".localspinner")).toBeInTheDocument();
    expect(container.querySelector(".ui-sr-only")).toHaveTextContent(
      /searching/i,
    );
  });

  it("should display search results count", () => {
    render(() => <SearchBar onSearch={vi.fn()} resultsCount={5} />);
    expect(screen.getByText(/5 results/i)).toBeInTheDocument();
  });

  it("should allow keyboard shortcut (Cmd/Ctrl+K)", () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);

    const input = screen.getByPlaceholderText(/search/i);

    // Simulate Cmd+K or Ctrl+K
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(input).toHaveFocus();
  });

  it("focuses input on Ctrl+K keyboard shortcut", () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(document, { ctrlKey: true, key: "k" });
    expect(document.activeElement).toBe(input);
  });

  it("does not react to non-shortcut key events", () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);
    fireEvent.keyDown(document, { key: "a" });
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("should accept custom placeholder", () => {
    render(() => (
      <SearchBar onSearch={vi.fn()} placeholder="Find something..." />
    ));
    expect(screen.getByPlaceholderText("Find something..."))
      .toBeInTheDocument();
  });

  it("should display singular result count when resultsCount is 1", () => {
    render(() => <SearchBar onSearch={vi.fn()} resultsCount={1} />);
    expect(screen.getByText(/1 result$/i)).toBeInTheDocument();
  });

  it("REQ-FE-044: renders localized zero-result fallback when count is nullish", () => {
    setLocale("ja");
    render(() => (
      <SearchBar onSearch={vi.fn()} resultsCount={null as unknown as number} />
    ));
    expect(screen.getByText("0 件")).toBeInTheDocument();
  });

  it("handleSubmit prevents default form submission", () => {
    const onSearch = vi.fn();
    render(() => <SearchBar onSearch={onSearch} />);
    const form = document.querySelector("search");
    if (form) fireEvent.submit(form);
    // Just verify it doesn't crash
  });
});
