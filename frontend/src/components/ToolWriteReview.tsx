import { createUniqueId, For, Show } from "solid-js";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { t } from "~/lib/i18n";
import type { ToolWriteReview } from "~/lib/tool-write";

export interface ToolWriteReviewProps {
  review: ToolWriteReview | null;
  busy: boolean;
  outcomeUnknown: boolean;
  error: string | null;
  cancelRef?: (element: HTMLButtonElement) => void;
  actionRef?: (element: HTMLButtonElement) => void;
  onConfirm: () => void;
  onCheckOutcome: () => void;
  onCancel: () => void;
}

const formatValue = (value: unknown): string => {
  return typeof value === "string" ? value : JSON.stringify(value) ?? "";
};

export function ToolWriteReview(props: ToolWriteReviewProps) {
  const titleId = `tool-write-review-title-${createUniqueId()}`;

  return (
    <Show when={props.review}>
      {(review) => (
        <section
          class="tool-write-review ui-stack-sm"
          role="region"
          aria-labelledby={titleId}
        >
          <h3 id={titleId} class="ui-dialog-title">
            {t("tool.write.review")}
          </h3>
          <dl class="ui-stack-sm tool-write-review-target">
            <div>
              <dt>{t("tool.write.form")}</dt>
              <dd>{review().formName}</dd>
            </div>
            <Show when={review().entryId}>
              <div>
                <dt>{t("tool.write.entry")}</dt>
                <dd>{review().entryLabel || t("tool.write.update")}</dd>
              </div>
            </Show>
          </dl>
          <ul class="ui-stack-sm tool-write-review-changes">
            <For each={review().changes}>
              {(change) => (
                <li class="tool-write-review-change">
                  <span class="font-medium">{change.label}</span>
                  <Show when={change.beforePresent}>
                    <div class="tool-write-review-value">
                      <span>{t("tool.write.before")}</span>
                      <span>
                        {formatValue(change.before) || t("tool.write.empty")}
                      </span>
                    </div>
                  </Show>
                  <div class="tool-write-review-value">
                    <span>{t("tool.write.after")}</span>
                    <span>
                      {formatValue(change.after) || t("tool.write.empty")}
                    </span>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <div class="ui-dialog-actions">
            <button
              ref={props.cancelRef}
              type="button"
              class="ui-button ui-button-secondary"
              disabled={props.busy || props.outcomeUnknown}
              onClick={() => props.onCancel()}
            >
              {t("common.cancel")}
            </button>
            <Show
              when={props.outcomeUnknown}
              fallback={
                <button
                  type="button"
                  class="ui-button ui-button-primary"
                  ref={props.actionRef}
                  disabled={props.busy}
                  aria-busy={props.busy || undefined}
                  onClick={props.onConfirm}
                >
                  <Show when={props.busy}>
                    <ButtonSpinner />
                  </Show>
                  {review().operation === "tool.entries.create"
                    ? t("tool.write.confirmCreate")
                    : t("tool.write.confirmUpdate")}
                </button>
              }
            >
              <button
                type="button"
                class="ui-button ui-button-primary"
                ref={props.actionRef}
                disabled={props.busy}
                aria-busy={props.busy || undefined}
                onClick={props.onCheckOutcome}
              >
                <Show when={props.busy}>
                  <ButtonSpinner />
                </Show>
                {t("tool.write.checkOutcome")}
              </button>
            </Show>
          </div>
          <Show when={props.error}>
            <p class="ui-alert ui-alert-error mt-3" role="alert">
              {props.error}
            </p>
          </Show>
        </section>
      )}
    </Show>
  );
}
