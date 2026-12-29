import { A, useNavigate } from "@solidjs/router";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { UiIcon } from "~/components/UiIcon";
import { authApi } from "~/lib/ugoite-client";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";

const docsHref = getDocsiteHref(
  "/docs/get-started",
  "docs/get-started/index.md",
);

export function AccountMenu(props: { settingsHref?: string } = {}) {
  const navigate = useNavigate();
  const [open, setOpen] = createSignal(false);
  let rootElement!: HTMLDivElement;
  let triggerElement!: HTMLButtonElement;
  let menuElement!: HTMLDivElement;

  createEffect(() => {
    if (!open() || typeof document === "undefined") return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootElement.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    onCleanup(() => document.removeEventListener("pointerdown", closeOutside));
  });

  const signOut = async () => {
    setOpen(false);
    await authApi.clearSession();
    navigate("/login", { replace: true });
  };
  const settingsHref = () => props.settingsHref ?? "/settings/security";
  const focusFirstItem = () => {
    queueMicrotask(() =>
      menuElement?.querySelector<HTMLElement>(
        '[role="menuitem"]',
      )?.focus()
    );
  };
  const handleTriggerKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" || open()) return;
    event.preventDefault();
    setOpen(true);
    focusFirstItem();
  };
  const handleMenuKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      triggerElement.focus();
      return;
    }
    if (
      ![
        "ArrowDown",
        "ArrowUp",
        "Home",
        "End",
      ].includes(event.key)
    ) return;

    const items = [...menuElement.querySelectorAll<HTMLElement>(
      '[role="menuitem"]',
    )];
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
      ? items.length - 1
      : (currentIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
        items.length;
    event.preventDefault();
    items[nextIndex]?.focus();
  };
  const handleFocusOut = (event: FocusEvent) => {
    if (!rootElement.contains(event.relatedTarget as Node | null)) {
      setOpen(false);
    }
  };

  return (
    <div
      class="accountMenu"
      ref={rootElement}
      onFocusOut={handleFocusOut}
    >
      <button
        class="avatar"
        type="button"
        ref={triggerElement}
        aria-label={t("account.title")}
        aria-expanded={open()}
        aria-haspopup="menu"
        onKeyDown={handleTriggerKeyDown}
        onClick={() => {
          const nextOpen = !open();
          setOpen(nextOpen);
          if (nextOpen) focusFirstItem();
        }}
      >
        <UiIcon name="members" />
      </button>
      <Show when={open()}>
        <div
          class="accountMenuPanel"
          role="menu"
          ref={menuElement}
          onKeyDown={handleMenuKeyDown}
        >
          <A
            href={settingsHref()}
            role="menuitem"
            onClick={() => setOpen(false)}
          >
            <UiIcon name="settings" />
            <span>{t("account.settings")}</span>
          </A>
          <a
            href={docsHref}
            target="_blank"
            rel="noopener"
            role="menuitem"
            onClick={() => setOpen(false)}
          >
            <UiIcon name="info" />
            <span>{t("account.docs")}</span>
          </a>
          <button
            type="button"
            role="menuitem"
            onClick={() => void signOut()}
          >
            <UiIcon name="logout" />
            <span>{t("account.signOut")}</span>
          </button>
        </div>
      </Show>
    </div>
  );
}
