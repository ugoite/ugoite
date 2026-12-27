import { type JSX, Show } from "solid-js";

interface PageHeaderProps {
  title: JSX.Element;
  back?: JSX.Element;
  actions?: JSX.Element;
}

/** Shared route header for the page title, optional parent link, and actions. */
export function PageHeader(props: PageHeaderProps) {
  return (
    <div class="screenHead">
      <div class="screenHeadStart">
        {props.back}
        <div class="screenTitle">{props.title}</div>
      </div>
      <Show when={props.actions}>
        <div class="actions">{props.actions}</div>
      </Show>
    </div>
  );
}
