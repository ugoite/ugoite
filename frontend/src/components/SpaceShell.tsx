import { A, useNavigate } from "@solidjs/router";
import type { JSX } from "solid-js";
import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { t, type TranslationKey } from "~/lib/i18n";
import { UiIcon, type UiIconName } from "~/components/UiIcon";
import { AccountMenu } from "~/components/AccountMenu";
import { KonasePanel } from "~/components/konase/KonasePanel";
import { createSpaceStore } from "~/lib/space-store";
import { spaceDisplayLabel } from "~/lib/space-label";
import { spaceUid } from "~/lib/space-list";
import { spacePath, spaceSettingsPath } from "~/lib/space-path";
import type { KonaseToolWork } from "~/lib/konase/tool-work";
import { SpaceShellContext } from "~/components/space-shell-context";

// Form-first navigation: Forms is the entry point to a Form's Entries.
// Desktop: Home / Knowledge(Assets, Forms, Tools) / Explore(Search)
//   / Recovery(History) / Settings.
// Mobile bottom nav: Home, Forms, Tools, Search, More — More contains
// History, Assets, and Settings. Both surfaces expose the same destinations;
// Entries is not an independent destination.
export type SpaceNavigation =
  | "home"
  | "assets"
  | "forms"
  | "tools"
  | "search"
  | "history"
  | "settings";

interface SpaceShellProps {
  spaceId: string;
  activeNavigation: SpaceNavigation;
  showBottomTabs?: boolean;
  bottomTabHrefSuffix?: string;
  children: JSX.Element;
}

export interface SpaceNavItem {
  id: SpaceNavigation;
  icon: UiIconName;
  path: string;
  labelKey: TranslationKey;
}

export const SPACE_NAV_ITEMS: SpaceNavItem[] = [
  {
    id: "home",
    icon: "home",
    path: "dashboard",
    labelKey: "spaceShell.nav.home",
  },
  {
    id: "assets",
    icon: "asset",
    path: "assets",
    labelKey: "spaceShell.nav.assets",
  },
  {
    id: "forms",
    icon: "forms",
    path: "forms",
    labelKey: "spaceShell.nav.forms",
  },
  {
    id: "tools",
    icon: "tool",
    path: "tools",
    labelKey: "spaceShell.nav.tools",
  },
  {
    id: "search",
    icon: "search",
    path: "search",
    labelKey: "spaceShell.nav.search",
  },
  {
    id: "history",
    icon: "history",
    path: "history",
    labelKey: "spaceShell.nav.history",
  },
  {
    id: "settings",
    icon: "settings",
    path: "settings",
    labelKey: "spaceShell.nav.settings",
  },
];

export const MOBILE_PRIMARY_NAV: SpaceNavigation[] = [
  "home",
  "forms",
  "tools",
  "search",
];

export const MOBILE_MORE_NAV: SpaceNavigation[] = [
  "history",
  "assets",
  "settings",
];

export interface SpaceNavGroup {
  labelKey: TranslationKey | null;
  items: SpaceNavigation[];
}

export const DESKTOP_NAV_GROUPS: SpaceNavGroup[] = [
  { labelKey: null, items: ["home"] },
  {
    labelKey: "spaceShell.nav.knowledge",
    items: ["assets", "forms", "tools"],
  },
  { labelKey: "spaceShell.nav.explore", items: ["search"] },
  { labelKey: "spaceShell.nav.recovery", items: ["history"] },
  { labelKey: null, items: ["settings"] },
];

const navItemById = new Map<SpaceNavigation, SpaceNavItem>(
  SPACE_NAV_ITEMS.map((item) => [item.id, item]),
);

export function spaceNavItem(id: SpaceNavigation): SpaceNavItem {
  const item = navItemById.get(id);
  if (!item) throw new Error(`Unknown space navigation: ${id}`);
  return item;
}

export function inferSpaceNavigation(pathname: string): SpaceNavigation {
  if (pathname.includes("/settings")) return "settings";
  if (pathname.includes("/history")) return "history";
  if (
    pathname.includes("/search") || pathname.includes("/sql")
  ) return "search";
  if (pathname.includes("/assets")) return "assets";
  if (pathname.includes("/tools")) return "tools";
  if (pathname.includes("/forms")) return "forms";
  // Entry detail, creation, and history routes live under Forms: Forms is
  // the entry point to a Form's Entries.
  if (pathname.includes("/entries")) return "forms";
  return "home";
}

export function SpaceShell(props: SpaceShellProps) {
  const spaceStore = createSpaceStore();
  const navigate = useNavigate();
  const [konaseOpen, setKonaseOpen] = createSignal(false);
  const [konaseToolWork, setKonaseToolWork] = createSignal<KonaseToolWork>();
  const bindToolWork = (work: KonaseToolWork) => {
    if (work.spaceId !== props.spaceId) return () => undefined;
    setKonaseToolWork(work);
    return () => {
      setKonaseToolWork((current) => current === work ? undefined : current);
    };
  };
  onMount(() => {
    void spaceStore.loadSpaces().catch(() => undefined);
  });
  const active = createMemo<SpaceNavigation>(() => {
    if (props.activeNavigation) return props.activeNavigation;
    const pathname = typeof window === "undefined"
      ? ""
      : window.location.pathname;
    return inferSpaceNavigation(pathname);
  });
  const activePath = createMemo(() =>
    navItemById.get(active())?.path ?? "dashboard"
  );
  const switchSpace = (spaceId: string) => {
    if (!spaceId || spaceId === props.spaceId) return;
    spaceStore.selectSpace(spaceId);
    navigate(spacePath(spaceId, activePath()));
  };

  const navLink = (id: SpaceNavigation, mobile = false) => {
    const item = spaceNavItem(id);
    return (
      <A
        href={spacePath(props.spaceId, item.path)}
        class={mobile ? "mobileNavItem" : "navItem"}
        classList={{ active: active() === item.id }}
        aria-current={active() === item.id ? "page" : undefined}
        onClick={(event) => {
          const menu = event.currentTarget.closest("details");
          if (menu) menu.open = false;
        }}
      >
        <span class="navIconSlot" aria-hidden="true">
          <UiIcon name={item.icon} />
        </span>
        <span class="navLabel">{t(item.labelKey)}</span>
      </A>
    );
  };

  const desktopNavigation = () => (
    <nav class="navGroup" aria-label={t("spaceShell.navigation")}>
      <For each={DESKTOP_NAV_GROUPS}>
        {(group) => (
          <div
            class="navGroupSection"
            role={group.labelKey ? "group" : undefined}
            aria-label={group.labelKey ? t(group.labelKey) : undefined}
          >
            <Show when={group.labelKey}>
              <div class="navGroupLabel" aria-hidden="true">
                {t(group.labelKey as TranslationKey)}
              </div>
            </Show>
            <For each={group.items}>
              {(id) => navLink(id)}
            </For>
          </div>
        )}
      </For>
    </nav>
  );

  const mobileNavigation = () => (
    <nav
      class="bottomNav"
      aria-label={t("spaceShell.navigation")}
    >
      <For each={MOBILE_PRIMARY_NAV}>
        {(id) => navLink(id, true)}
      </For>
      <details class="moreMenu">
        <summary
          classList={{ active: MOBILE_MORE_NAV.includes(active()) }}
          aria-label={t("spaceShell.nav.more")}
          aria-current={MOBILE_MORE_NAV.includes(active()) ? "page" : undefined}
        >
          <span class="navIconSlot" aria-hidden="true">
            <UiIcon name="menu" />
          </span>
          <span class="navLabel">{t("spaceShell.nav.more")}</span>
        </summary>
        <div class="moreMenuItems">
          <For each={MOBILE_MORE_NAV}>
            {(id) => navLink(id, true)}
          </For>
        </div>
      </details>
    </nav>
  );

  return (
    <SpaceShellContext.Provider
      value={{
        bindToolWork,
        openKonase: () => setKonaseOpen(true),
        spaces: spaceStore.spaces,
      }}
    >
      <main class="app workspaceApp">
        <div class="desktopSidebar">{sidebar()}</div>
        <section class="main">
          <header class="topbar">
            <div class="topbarTools">
              <button
                class="pill iconpill"
                type="button"
                aria-label={t("konase.title")}
                aria-expanded={konaseOpen()}
                onClick={() => setKonaseOpen((open) => !open)}
              >
                <UiIcon name="agent" />
                <span class="ui-sr-only">{t("konase.title")}</span>
              </button>
              <AccountMenu
                settingsHref={spaceSettingsPath(
                  props.spaceId,
                  "?section=credentials",
                )}
              />
            </div>
          </header>
          <div class="konasePopover" hidden={!konaseOpen()}>
            <KonasePanel
              spaceId={props.spaceId}
              toolWork={konaseToolWork()?.spaceId === props.spaceId
                ? konaseToolWork()
                : undefined}
            />
          </div>
          <div class="content">{props.children}</div>
        </section>
        {mobileNavigation()}
      </main>
    </SpaceShellContext.Provider>
  );

  function sidebar() {
    return (
      <aside class="sidebar">
        <A class="brand" href={spacePath(props.spaceId, "dashboard")}>
          <img
            class="brandMark"
            src="/brand/ugoite-mark.svg"
            alt=""
            aria-hidden="true"
          />
          <span>Ugoite</span>
        </A>
        {spaceSelector()}
        {desktopNavigation()}
        <div class="sideFoot">
          <A class="navItem" href="/spaces" end>
            <UiIcon name="spaces" />
            <span>{t("nav.spaces")}</span>
          </A>
        </div>
      </aside>
    );
  }

  function spaceSelector() {
    return (
      <label class="sidebarSpaceSelect">
        <span class="ui-sr-only">{t("common.space")}</span>
        <select
          aria-label={t("common.space")}
          value={props.spaceId}
          onChange={(event) => switchSpace(event.currentTarget.value)}
        >
          <Show
            when={!spaceStore.spaces().some((space) =>
              spaceUid(space) === props.spaceId
            )}
          >
            <option value={props.spaceId}>
              {spaceStore.loading()
                ? t("spacesPage.loading")
                : t("common.space")}
            </option>
          </Show>
          <For each={spaceStore.spaces()}>
            {(space) => (
              <option
                value={spaceUid(space)}
                selected={spaceUid(space) === props.spaceId}
              >
                {spaceDisplayLabel(space)}
              </option>
            )}
          </For>
        </select>
        <span class="spaceSelectChevron" aria-hidden="true">
          <UiIcon name="chevron-down" />
        </span>
      </label>
    );
  }
}
