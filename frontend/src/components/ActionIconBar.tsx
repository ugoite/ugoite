import { Index, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { UiIcon, type UiIconName } from "~/components/UiIcon";

export interface ActionItem {
  icon?: UiIconName;
  /** Short localized label; icon-only presentation keeps it screen-reader-only. */
  label: string;
  /** Long accessible name (existing i18n string). Falls back to `label`. */
  accessibleName?: string;
  /** Per-action presentation override for mixed action bars. */
  presentation?: ActionPresentation;
  /** Keep a stable toolbar slot while conditionally omitting the action. */
  hidden?: boolean;
  href?: string;
  disabled?: boolean;
  /**
   * Busy state: the icon slot swaps to a fixed-size spinner and the
   * control reports `aria-busy`. The visible label stays stable so the bar
   * never shifts layout mid-action.
   */
  busy?: boolean;
  danger?: boolean;
  /** Extra classes for surface-specific tool styling. */
  class?: string;
  onClick?:
    | JSX.EventHandlerUnion<
      HTMLButtonElement & HTMLAnchorElement,
      MouseEvent
    >
    | (() => void);
}

export type ActionPresentation = "icon-label" | "icon-only";

export interface ActionIconBarProps {
  /** Accessible name for the toolbar (existing i18n string). */
  label?: string;
  /** Presentation default for every action; omitted means `icon-label`. */
  presentation?: ActionPresentation;
  actions?: ActionItem[];
  /** Extra classes for surface-specific toolbar styling. */
  class?: string;
}

/**
 * Shared compact action strip. Primary actions stay in the page header;
 * secondary actions live here with 44px targets and long accessible names.
 * The bar defaults to visible short labels; a bar or an individual utility
 * action can opt into icon-only presentation. Icon-only bars stay on one row
 * and scroll horizontally when their actions exceed the available width; other
 * action bars do not scroll.
 * A nav target that is unavailable is omitted (never a disabled `<a>`);
 * a disabled action renders a true disabled `<button>`.
 * Conditional actions keep their slot with `hidden` so changing visibility
 * does not change the link or button kind at any position.
 *
 * Rows render through `Index` (positional, nodes never recreated): when an
 * action flips between disabled and enabled or busy and idle, the same
 * button node updates in place, so focus is never
 * dropped and previously queried references stay attached.
 */
export function ActionIconBar(props: ActionIconBarProps) {
  const list = () => props.actions ?? [];
  const barPresentation = () => props.presentation ?? "icon-label";
  const allIconOnly = () => {
    const actions = list();
    return actions.length > 0 &&
      actions.every((action) =>
        (action.presentation ?? barPresentation()) === "icon-only"
      );
  };
  const barClass = () =>
    [
      "actionbar",
      "compact-actions",
      allIconOnly() ? "actionbar--icon-only" : "",
      props.class ?? "",
    ].filter(Boolean).join(" ");
  return (
    <div
      class={barClass()}
      role={props.label ? "toolbar" : undefined}
      aria-label={props.label}
    >
      <Index each={list()}>
        {(action) => (
          <ActionTile action={action} defaultPresentation={barPresentation} />
        )}
      </Index>
    </div>
  );
}

function ActionTile(props: {
  action: Accessor<ActionItem>;
  defaultPresentation: () => ActionPresentation;
}) {
  const item = () => props.action();
  const accessibleName = () => item().accessibleName ?? item().label;
  const iconOnly = () =>
    (item().presentation ?? props.defaultPresentation()) === "icon-only";
  const cls = () =>
    ["tool", iconOnly() ? "tool--icon-only" : "", item().class ?? ""]
      .filter(Boolean)
      .join(" ");
  const busy = () => item().busy ?? false;
  const content = () => (
    <>
      <Show
        when={busy()}
        fallback={
          <Show when={item().icon}>
            {(icon) => <UiIcon name={icon()} />}
          </Show>
        }
      >
        <ButtonSpinner />
      </Show>
      <span class="toolLabel" classList={{ "ui-sr-only": iconOnly() }}>
        {item().label}
      </span>
    </>
  );
  // Row kind (link vs button) is fixed when the row is created: Index keeps
  // each positional row's node across state flips so weak/disabled,
  // strong/enabled, and busy/idle all update the same node in place (no
  // focus loss, no detached references). All callers keep a static kind per
  // position (save/delete buttons; history/info links). A nav target that
  // is unavailable at creation is omitted (never a disabled `<a>`); a
  // disabled action renders a true disabled `<button>`.
  const initial = props.action();
  return (
    <Show when={!item().hidden}>
      {initial.href !== undefined
        ? initial.disabled ? null : (
          <a
            class={cls()}
            classList={{ "tool-danger": item().danger }}
            href={item().href as string}
            title={accessibleName()}
            aria-label={accessibleName()}
            aria-busy={busy() || undefined}
            onClick={item().onClick as JSX.EventHandlerUnion<
              HTMLAnchorElement,
              MouseEvent
            >}
          >
            {content()}
          </a>
        )
        : (
          <button
            class={cls()}
            classList={{ "tool-danger": item().danger }}
            type="button"
            title={accessibleName()}
            aria-label={accessibleName()}
            aria-busy={busy() || undefined}
            disabled={item().disabled}
            onClick={item().onClick as JSX.EventHandlerUnion<
              HTMLButtonElement,
              MouseEvent
            >}
          >
            {content()}
          </button>
        )}
    </Show>
  );
}
