import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PublicLocaleButton } from "./PublicLocaleButton";
import { setLocale } from "~/lib/i18n";
import { LOCAL_PREFERENCE_KEYS } from "~/lib/preferences-local";

describe("PublicLocaleButton", () => {
  beforeEach(() => {
    localStorage.clear();
    setLocale("en");
  });

  afterEach(() => {
    localStorage.clear();
    setLocale("en");
  });

  it("switches the visible locale and stores the public preference locally", () => {
    render(() => <PublicLocaleButton />);

    const button = screen.getByRole("button", { name: "日本語" });
    fireEvent.click(button);

    expect(document.documentElement).toHaveAttribute("lang", "ja");
    expect(localStorage.getItem(LOCAL_PREFERENCE_KEYS.locale)).toBe("ja");
    expect(button).toHaveAccessibleName("英語");
  });
});
