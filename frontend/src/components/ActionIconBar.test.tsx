import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { setLocale } from "~/lib/i18n";
import { ActionIconBar } from "./ActionIconBar";

describe("ActionIconBar", () => {
  it("REQ-UX-ACTION-001: keeps icon labels visible by default", () => {
    const { container } = render(() => (
      <ActionIconBar
        actions={[
          {
            icon: "refresh",
            label: "Refresh",
            accessibleName: "Refresh entry",
          },
        ]}
      />
    ));

    const action = screen.getByRole("button", { name: "Refresh entry" });
    expect(action).toHaveAttribute("title", "Refresh entry");
    expect(action).not.toHaveClass("tool--icon-only");
    expect(action.querySelector(".toolLabel")).toHaveTextContent("Refresh");
    expect(action.querySelector(".toolLabel")).not.toHaveClass("ui-sr-only");
    expect(container.querySelector(".actionbar--icon-only")).toBeNull();
  });

  it("REQ-UX-ACTION-001: supports a named icon-only toolbar presentation", () => {
    const { container } = render(() => (
      <ActionIconBar
        label="Entry actions"
        presentation="icon-only"
        actions={[
          {
            icon: "history",
            label: "History",
            accessibleName: "History and recovery",
            href: "/history",
          },
          {
            icon: "refresh",
            label: "Refresh",
            accessibleName: "Refresh entry",
            disabled: true,
          },
        ]}
      />
    ));

    expect(container.querySelector(".actionbar--icon-only"))
      .toBeInTheDocument();
    const history = screen.getByRole("link", { name: "History and recovery" });
    expect(history).toHaveAttribute("title", "History and recovery");
    expect(history.querySelector(".toolLabel")).toHaveTextContent("History");
    expect(history.querySelector(".toolLabel")).toHaveClass("ui-sr-only");
    expect(history).toHaveClass("tool--icon-only");

    const refresh = screen.getByRole("button", { name: "Refresh entry" });
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveAttribute("title", "Refresh entry");
    expect(refresh.querySelector(".toolLabel")).toHaveClass("ui-sr-only");
  });

  it("REQ-UX-ACTION-001: collapses selected utilities without hiding primary or destructive labels", () => {
    const { container } = render(() => (
      <ActionIconBar
        label="Entry actions"
        presentation="icon-label"
        actions={[
          { icon: "save", label: "Save" },
          {
            icon: "history",
            label: "History",
            accessibleName: "History and recovery",
            presentation: "icon-only",
            href: "/history",
          },
          {
            icon: "info",
            label: "Info",
            accessibleName: "Entry info",
            presentation: "icon-only",
            href: "/info",
          },
          {
            icon: "trash",
            label: "Delete",
            danger: true,
          },
        ]}
      />
    ));

    expect(container.querySelector(".actionbar--icon-only")).toBeNull();
    for (const name of ["History and recovery", "Entry info"]) {
      const control = screen.getByRole("link", { name });
      expect(control).toHaveAttribute("title", name);
      expect(control).toHaveClass("tool--icon-only");
      expect(control.querySelector(".toolLabel")).toHaveClass("ui-sr-only");
    }
    for (const name of ["Save", "Delete"]) {
      const control = screen.getByRole("button", { name });
      expect(control.querySelector(".toolLabel")).not.toHaveClass("ui-sr-only");
    }
    expect(screen.getByRole("button", { name: "Delete" })).toHaveClass(
      "tool-danger",
    );
  });

  it("renders short-labelled actions with 44px tool targets", () => {
    setLocale("en");
    const onRefresh = vi.fn();
    const { container } = render(() => (
      <ActionIconBar
        label="Entry actions"
        actions={[
          { icon: "refresh", label: "更新", onClick: onRefresh },
          { icon: "history", label: "履歴", href: "/history" },
          { icon: "info", label: "情報" },
          { icon: "trash", label: "削除", danger: true },
        ]}
      />
    ));

    const bar = container.querySelector(".actionbar.compact-actions");
    expect(bar).toBeInTheDocument();
    expect(bar).toHaveAttribute("aria-label", "Entry actions");
    expect(screen.getByRole("button", { name: "更新" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "履歴" })).toHaveAttribute(
      "href",
      "/history",
    );
    for (const tool of container.querySelectorAll(".tool")) {
      expect(tool).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("button", { name: "更新" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("omits an unavailable nav target instead of a disabled link", () => {
    const { container } = render(() => (
      <ActionIconBar
        label="Entry actions"
        actions={[
          { icon: "history", label: "履歴", href: "/history", disabled: true },
          { icon: "trash", label: "削除", onClick: () => {} },
        ]}
      />
    ));

    expect(container.querySelector('a[href="/history"]')).toBeNull();
    expect(screen.getByRole("button", { name: "削除" })).toBeInTheDocument();
  });

  it("renders a true disabled button for disabled actions", () => {
    render(() => (
      <ActionIconBar
        actions={[
          { icon: "trash", label: "削除", disabled: true },
        ]}
      />
    ));

    const button = screen.getByRole("button", { name: "削除" });
    expect(button).toBeDisabled();
    expect(button.tagName).toBe("BUTTON");
  });

  it("keeps the interactive child as the accessible name owner", () => {
    const { container } = render(() => (
      <ActionIconBar
        actions={[{ icon: "info", label: "情報" }]}
      />
    ));

    const label = container.querySelector(".toolLabel");
    expect(label).not.toHaveAttribute("aria-label");
    expect(screen.getByRole("button", { name: "情報" })).toBeInTheDocument();
  });

  it("passes in Japanese as well as English", () => {
    setLocale("ja");
    render(() => (
      <ActionIconBar
        label="エントリー操作"
        actions={[
          { icon: "refresh", label: "更新" },
          { icon: "history", label: "履歴", href: "/history" },
        ]}
      />
    ));

    expect(screen.getByRole("button", { name: "更新" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "履歴" })).toBeInTheDocument();
    setLocale("en");
  });
});
