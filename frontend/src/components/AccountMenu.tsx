import { A, useNavigate } from "@solidjs/router";
import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { UiIcon } from "~/components/UiIcon";
import { authApi } from "~/lib/ugoite-client";
import { getDocsiteHref } from "~/lib/docsite-links";
import { t } from "~/lib/i18n";
import { resetWorkConnectionState } from "~/lib/work/connection-store";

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

  const [signingOut, setSigningOut] = createSignal(false);
  const signOut = async () => {
    if (signingOut()) return;
    setSigningOut(true);
    setOpen(false);
    try {
      await authApi.clearSession();
    } catch {
      // The session may already be gone or unreachable; leaving the
      // workspace is still the requested outcome.
    }
    // Session Work credentials and probe proofs never carry across
    // accounts, even when the server sign-out itself failed.
    resetWorkConnectionState();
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
        onClick={(event) => {
          const nextOpen = !open();
          setOpen(nextOpen);
          // Keyboard activation (detail 0) moves focus into the menu;
          // pointer activation keeps focus on the trigger so the
          // focus/pointer dismissal paths cannot race item activation.
          if (nextOpen && event.detail === 0) focusFirstItem();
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
            disabled={signingOut()}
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
