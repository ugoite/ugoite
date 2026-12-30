import type { JSX } from "solid-js";

export type UiIconName =
  | "home"
  | "forms"
  | "tool"
  | "search"
  | "settings"
  | "spaces"
  | "menu"
  | "plus"
  | "minus"
  | "entry"
  | "asset"
  | "sql"
  | "members"
  | "agent"
  | "credential"
  | "storage"
  | "appearance"
  | "translate"
  | "history"
  | "refresh"
  | "save"
  | "info"
  | "warning"
  | "trash"
  | "edit"
  | "preview"
  | "play"
  | "download"
  | "close"
  | "chevron-down"
  | "arrow-up"
  | "arrow-down"
  | "logout"
  | "chevron-left"
  | "chevron-right"
  | "columns"
  | "filter"
  | "sort"
  | "aggregate"
  | "group-by"
  | "distinct"
  | "row-limit"
  | "tree"
  | "canvas-text"
  | "canvas-metric"
  | "canvas-table"
  | "canvas-input";

const paths: Record<UiIconName, () => JSX.Element> = {
  home: () => (
    <>
      <path d="M3 10.5 12 3l9 7.5" />
      <path d="M5 10v10h14V10" />
      <path d="M9 20v-6h6v6" />
    </>
  ),
  forms: () => (
    <>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M8 9h8M8 12h8M8 15h5" />
    </>
  ),
  tool: () => (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="4" />
      <path d="m10 8 6 4-6 4z" />
    </>
  ),
  search: () => (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 5 5" />
    </>
  ),
  settings: () => (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5l1.2 2.4 2.7.4 1.8-1.7 1.8 1.8-1.7 1.8.4 2.7 2.3 1.1v2l-2.3 1.1-.4 2.7 1.7 1.8-1.8 1.8-1.8-1.7-2.7.4L12 20.5l-1.2-2.4-2.7-.4-1.8 1.7-1.8-1.8 1.7-1.8-.4-2.7L3.5 12V10l2.3-1.1.4-2.7-1.7-1.8 1.8-1.8 1.8 1.7 2.7-.4z" />
    </>
  ),
  spaces: () => (
    <>
      <path d="M4 7.5 12 4l8 3.5-8 3.5-8-3.5z" />
      <path d="M4 12.5 12 16l8-3.5" />
      <path d="M4 17 12 20l8-3" />
    </>
  ),
  menu: () => (
    <>
      <path d="M4 5h16" />
      <path d="M4 12h16" />
      <path d="M4 19h16" />
    </>
  ),
  plus: () => (
    <>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </>
  ),
  minus: () => <path d="M5 12h14" />,
  entry: () => (
    <>
      <path d="m12 3 7 7-7 11-7-11Z" />
    </>
  ),
  asset: () => (
    <>
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="m7 16 4-4 3 3 3-3" />
    </>
  ),
  sql: () => (
    <>
      <path d="M8 4 5 20M16 4l-3 16M3 9h17M2 15h17" />
    </>
  ),
  members: () => (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c1.8-4 14.2-4 16 0" />
    </>
  ),
  agent: () => (
    <>
      <path d="M12 3v4" />
      <rect x="5" y="7" width="14" height="11" rx="4" />
      <path d="M9 12h.01M15 12h.01M9 16h6" />
    </>
  ),
  credential: () => (
    <>
      <circle cx="8" cy="12" r="4" />
      <path d="M12 12h8M17 12v3M20 12v3" />
    </>
  ),
  storage: () => (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
      <path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
    </>
  ),
  appearance: () => (
    <>
      <path d="M4 8h10M18 8h2M4 16h4M12 16h8" />
      <circle cx="16" cy="8" r="2" />
      <circle cx="10" cy="16" r="2" />
    </>
  ),
  translate: () => (
    <>
      <path d="M3 5h11M8.5 3v2c0 5-2.3 8-5.5 10" />
      <path d="M5 9c1.5 2.1 3.4 3.8 6 5" />
      <path d="m14 21 4-12 4 12M15.5 17h5" />
    </>
  ),
  history: () => (
    <>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  edit: () => (
    <>
      <path d="M4 20l1-4.5L16.5 4a2.1 2.1 0 0 1 3 3L8 18.5 4 20z" />
      <path d="m14 6.5 3 3" />
    </>
  ),
  refresh: () => (
    <>
      <path d="M20 6v5h-5" />
      <path d="M4 18v-5h5" />
      <path d="M18.5 9A7 7 0 0 0 6.2 6.2L4 11" />
      <path d="M5.5 15A7 7 0 0 0 17.8 17.8L20 13" />
    </>
  ),
  save: () => (
    <>
      <path d="M12 4v9" />
      <path d="m8 9 4 4 4-4" />
      <path d="M5 20h14" />
    </>
  ),
  info: () => (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6M12 7h.01" />
    </>
  ),
  warning: () => (
    <>
      <path d="m12 3 9.1 16H2.9L12 3z" />
      <path d="M12 9v4M12 16h.01" />
    </>
  ),
  trash: () => (
    <>
      <path d="M4 7h16M9 7V4h6v3" />
      <path d="M8 10v8M12 10v8M16 10v8M6 7l1 14h10l1-14" />
    </>
  ),
  preview: () => (
    <>
      <path d="M2.5 12s3.3-5 9.5-5 9.5 5 9.5 5-3.3 5-9.5 5-9.5-5-9.5-5Z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  play: () => <path d="M7 4.75v14.5L19 12 7 4.75z" />,
  download: () => (
    <>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </>
  ),
  close: () => (
    <>
      <path d="m6 6 12 12M18 6 6 18" />
    </>
  ),
  "chevron-down": () => <path d="m6 9 6 6 6-6" />,
  "arrow-up": () => (
    <>
      <path d="M12 19V5" />
      <path d="m6 11 6-6 6 6" />
    </>
  ),
  "arrow-down": () => (
    <>
      <path d="M12 5v14" />
      <path d="m18 13-6 6-6-6" />
    </>
  ),
  logout: () => (
    <>
      <path d="M10 17l5-5-5-5M15 12H3" />
      <path d="M12 4h5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-5" />
    </>
  ),
  "chevron-left": () => <path d="m15 18-6-6 6-6" />,
  "chevron-right": () => <path d="m9 18 6-6-6-6" />,
  columns: () => (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M9 4v16M15 4v16" />
    </>
  ),
  filter: () => (
    <>
      <path d="M3 5h18l-7 8v5l-4 2v-7z" />
    </>
  ),
  sort: () => (
    <>
      <path d="M8 5v14M8 5l-3 3M8 5l3 3M16 19V5m0 14-3-3m3 3 3-3" />
    </>
  ),
  aggregate: () => <path d="M19 4H7l7 8-7 8h12" />,
  "group-by": () => (
    <>
      <path d="M4 5h5M4 12h5M4 19h5M9 5l7 7-7 7M16 12h4" />
    </>
  ),
  distinct: () => (
    <>
      <circle cx="8" cy="12" r="4" />
      <circle cx="16" cy="12" r="4" />
      <path d="M5 19 19 5" />
    </>
  ),
  "row-limit": () => (
    <>
      <path d="M4 6h16M4 11h13M4 16h9" />
      <path d="m16 17 2 2 3-4" />
    </>
  ),
  tree: () => (
    <>
      <rect x="3" y="3" width="7" height="5" rx="1" />
      <rect x="14" y="3" width="7" height="5" rx="1" />
      <rect x="8.5" y="16" width="7" height="5" rx="1" />
      <path d="M6.5 8v4h9V8M12 12v4" />
    </>
  ),
  "canvas-text": () => (
    <>
      <path d="M5 6V4h14v2M12 4v16M9 20h6" />
    </>
  ),
  "canvas-metric": () => (
    <>
      <path d="M4 20V10M10 20V4M16 20v-8M21 20H3" />
    </>
  ),
  "canvas-table": () => (
    <>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M3.5 9.5h17M9 9.5V20M15 9.5V20" />
    </>
  ),
  "canvas-input": () => (
    <>
      <rect x="3" y="7" width="18" height="10" rx="2" />
      <path d="M7 12h10M12 9.5v5" />
    </>
  ),
};

export function UiIcon(props: { name: UiIconName; class?: string }) {
  return (
    <svg
      class={props.class ?? "icon"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      vector-effect="non-scaling-stroke"
      aria-hidden="true"
    >
      {paths[props.name]()}
    </svg>
  );
}
