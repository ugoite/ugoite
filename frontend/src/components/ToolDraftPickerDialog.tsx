import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  Show,
} from "solid-js";
import { IconButton } from "~/components/IconButton";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import { FormTargetSelect } from "~/components/FormTargetSelect";
import { handleDialogKeyDown, useDialogFocus } from "~/components/dialog-focus";
import { UiIcon, type UiIconName } from "~/components/UiIcon";
import { t } from "~/lib/i18n";
import {
  buildToolPackageWork,
  toolPackagePathForEntrypoint,
} from "~/lib/tool-package";
import {
  inspectToolPackageImport,
  readToolPackageZip,
  TOOL_PACKAGE_IMPORT_MAX_BYTES,
  TOOL_PACKAGE_IMPORT_MAX_FILES,
} from "~/lib/tool-package-import";
import { parseToolPackageDocument } from "~/lib/tool-runtime/markup";
import type { ToolPackageRuntimeInput } from "~/components/ToolDialog";
import type { ToolDraftTransfer } from "~/lib/tool-draft-transfer";

type ImportSource = "html" | "folder" | "zip" | "oci";

export interface ToolDraftPickerDialogProps {
  open: boolean;
  onClose: () => void;
  onPreview: (preview: ToolPackageRuntimeInput) => void;
  canContinueEditing?: boolean;
  onContinueEditing?: (work: {
    files: Map<string, Uint8Array>;
    entrypoint: string;
  }) => void | Promise<void>;
  restoreWork?: () => ToolDraftTransfer | undefined;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Route-memory-only source picker and isolated preview for unsaved Tool Work. */
export function ToolDraftPickerDialog(props: ToolDraftPickerDialogProps) {
  const headingId = `tool-draft-picker-heading-${createUniqueId()}`;
  const [files, setFiles] = createSignal<Map<string, Uint8Array>>(new Map());
  const [entrypointOptions, setEntrypointOptions] = createSignal<string[]>([]);
  const [entrypoint, setEntrypoint] = createSignal("");
  const [importing, setImporting] = createSignal(false);
  const [previewing, setPreviewing] = createSignal(false);
  const [continuing, setContinuing] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const hasWork = createMemo(() => files().size > 0);
  let dialogRef: HTMLDialogElement | undefined;
  let firstChoiceRef: HTMLButtonElement | undefined;
  let htmlInput: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;
  let zipInput: HTMLInputElement | undefined;
  let ociInput: HTMLInputElement | undefined;
  let restoredIdentity: string | undefined;

  useDialogFocus(() => props.open, {
    dialog: () => dialogRef,
    initialFocus: () => firstChoiceRef,
    inert: false,
    onClose: props.onClose,
  });

  createEffect(() => {
    const transfer = props.restoreWork?.();
    if (!props.open || !transfer) return;
    const identity = JSON.stringify([
      transfer.spaceId,
      transfer.form.id,
      transfer.form.name,
      transfer.form.version,
    ]);
    if (identity === restoredIdentity) return;
    restoredIdentity = identity;
    setFiles(
      new Map(
        [...transfer.files].map(([path, bytes]) => [path, bytes.slice()]),
      ),
    );
    setEntrypointOptions([transfer.entrypoint]);
    setEntrypoint(transfer.entrypoint);
    setError(undefined);
  });

  const close = () => {
    if (!importing() && !previewing() && !continuing()) props.onClose();
  };

  const continueEditing = async () => {
    if (
      !props.canContinueEditing || !props.onContinueEditing || !hasWork() ||
      !entrypoint() || importing() || previewing() || continuing()
    ) return;
    setContinuing(true);
    setError(undefined);
    try {
      await props.onContinueEditing({
        files: new Map(
          [...files()].map(([path, bytes]) => [path, bytes.slice()]),
        ),
        entrypoint: entrypoint(),
      });
    } catch {
      setError(t("toolDraft.continueFailed"));
    } finally {
      setContinuing(false);
    }
  };

  const importSelection = async (
    input: HTMLInputElement,
    source: ImportSource,
  ) => {
    const selected = [...(input.files ?? [])];
    if (!selected.length) return;
    setImporting(true);
    setError(undefined);
    try {
      let entries: { path: string; bytes: Uint8Array }[];
      if (source === "zip") {
        if (selected[0].size > TOOL_PACKAGE_IMPORT_MAX_BYTES) {
          throw new TypeError("Package import is too large");
        }
        entries = await readToolPackageZip(
          new Uint8Array(await selected[0].arrayBuffer()),
        );
      } else {
        if (selected.length > TOOL_PACKAGE_IMPORT_MAX_FILES) {
          throw new TypeError("Package import has too many files");
        }
        if (
          selected.reduce((total, file) => total + file.size, 0) >
            TOOL_PACKAGE_IMPORT_MAX_BYTES
        ) throw new TypeError("Package import is too large");
        entries = await Promise.all(selected.map(async (file) => ({
          path: source === "html"
            ? file.name
            : (file as File & { webkitRelativePath?: string })
              .webkitRelativePath || file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })));
      }
      const inspected = await inspectToolPackageImport(entries);
      setFiles(
        new Map(
          [...inspected.files].map(([path, bytes]) => [path, bytes.slice()]),
        ),
      );
      setEntrypointOptions(inspected.entrypointCandidates);
      setEntrypoint(inspected.entrypoint ?? "");
    } catch {
      setError(t("toolPackage.importFailed"));
    } finally {
      input.value = "";
      setImporting(false);
    }
  };

  const preview = async () => {
    if (!hasWork() || !entrypoint() || importing() || previewing()) return;
    setPreviewing(true);
    setError(undefined);
    const frozenFiles = new Map(
      [...files()].map(([path, bytes]) => [path, bytes.slice()]),
    );
    try {
      const packageWork = await buildToolPackageWork(
        frozenFiles,
        entrypoint().replace(/^runtime\//, ""),
      );
      const entrypointPath = toolPackagePathForEntrypoint(packageWork.config);
      const entrypointBytes = frozenFiles.get(entrypointPath);
      if (!entrypointBytes) throw new TypeError("Tool entrypoint is missing");
      const runtimeFiles = new Map(
        [...frozenFiles]
          .filter(([path]) => path.startsWith("runtime/"))
          .map(([path, bytes]) => [path, bytes.slice()]),
      );
      const input: ToolPackageRuntimeInput = {
        entrypointPath,
        entrypointHtml: decoder.decode(entrypointBytes),
        runtimeFiles,
      };
      parseToolPackageDocument(
        input.entrypointPath,
        input.entrypointHtml,
        input.runtimeFiles,
      );
      props.onPreview(input);
    } catch {
      setError(t("toolPackage.previewFailed"));
    } finally {
      setPreviewing(false);
    }
  };

  const sourceChoice = (
    source: ImportSource,
    label: string,
    icon: UiIconName,
    input: () => HTMLInputElement | undefined,
    ref: (element: HTMLInputElement) => void,
    accept?: string,
    directory = false,
  ) => (
    <>
      <button
        ref={(element) => {
          if (source === "html") firstChoiceRef = element;
        }}
        type="button"
        class="toolDraftOption"
        disabled={importing() || previewing() || continuing()}
        onClick={() => input()?.click()}
      >
        <UiIcon name={icon} />
        <span>{label}</span>
      </button>
      <input
        class="ui-sr-only"
        type="file"
        aria-label={label}
        accept={accept}
        multiple={directory}
        ref={(element) => {
          ref(element);
          if (directory) {
            element.setAttribute("webkitdirectory", "");
            element.setAttribute("directory", "");
          }
        }}
        onChange={(event) => void importSelection(event.currentTarget, source)}
      />
    </>
  );

  return (
    <Show when={props.open}>
      <dialog
        ref={dialogRef}
        open
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        class="fixed inset-0 z-[70] flex items-center justify-center ui-backdrop w-full h-full"
        onClick={(event) => {
          if (event.target === dialogRef) close();
        }}
        onKeyDown={(event) => handleDialogKeyDown(event, dialogRef, close)}
      >
        <div class="ui-dialog toolDraftDialog flex flex-col" role="document">
          <div class="toolDraftDialogHeader">
            <h2 id={headingId} class="ui-dialog-title">
              {t("toolDraft.title")}
            </h2>
            <IconButton
              icon="close"
              label={t("common.close")}
              title={t("common.close")}
              disabled={importing() || previewing() || continuing()}
              onClick={close}
            />
          </div>

          <div class="toolDraftOptions" aria-label={t("toolDraft.title")}>
            {sourceChoice(
              "html",
              t("toolDraft.html"),
              "canvas-text",
              () => htmlInput,
              (element) => htmlInput = element,
              ".html,text/html",
            )}
            {sourceChoice(
              "folder",
              t("toolDraft.folder"),
              "forms",
              () => folderInput,
              (element) => folderInput = element,
              undefined,
              true,
            )}
            {sourceChoice(
              "zip",
              t("toolPackage.importZip"),
              "download",
              () => zipInput,
              (element) => zipInput = element,
              ".zip,application/zip",
            )}
            {sourceChoice(
              "oci",
              t("toolDraft.ociLayout"),
              "storage",
              () => ociInput,
              (element) => ociInput = element,
              undefined,
              true,
            )}
          </div>

          <fieldset
            class="toolDraftEntryFieldset"
            disabled={importing() || previewing() || continuing()}
          >
            <Show when={entrypointOptions().length > 1}>
              <FormTargetSelect
                label={t("toolDraft.entrypoint")}
                value={entrypoint()}
                options={entrypointOptions()}
                placeholder={t("toolDraft.entrypoint")}
                inputClass="ui-input toolDraftEntrypointSelect"
                onChange={setEntrypoint}
              />
            </Show>
            <Show when={entrypoint() && entrypointOptions().length === 1}>
              <div class="toolDraftEntrypoint">
                <UiIcon name="play" />
                <span>{entrypoint()}</span>
              </div>
            </Show>
          </fieldset>

          <Show when={importing() || previewing()}>
            <span class="toolDraftLoading" aria-live="polite" aria-busy="true">
              <LocalBusyIndicator label={t("toolDraft.loading")} />
            </span>
          </Show>
          <Show when={error()}>
            <div class="ui-alert ui-alert-error toolDraftError" role="alert">
              <UiIcon name="info" />
              <span>{error()}</span>
            </div>
          </Show>

          <div class="ui-dialog-actions toolDraftDialogActions">
            <Show
              when={hasWork() && props.canContinueEditing &&
                props.onContinueEditing}
            >
              <button
                type="button"
                class="ui-button ui-button-primary"
                disabled={!entrypoint() || importing() || previewing() ||
                  continuing()}
                aria-busy={continuing() ? "true" : undefined}
                onClick={() => void continueEditing()}
              >
                <Show when={continuing()} fallback={<UiIcon name="edit" />}>
                  <LocalBusyIndicator label={t("toolDraft.continuing")} />
                </Show>
                {t("toolDraft.continueEditing")}
              </button>
            </Show>
            <Show when={hasWork()}>
              <button
                type="button"
                class="ui-button ui-button-secondary"
                disabled={!entrypoint() || importing() || previewing() ||
                  continuing()}
                onClick={() => void preview()}
              >
                <UiIcon name="play" />
                {t("toolDraft.try")}
              </button>
            </Show>
          </div>
        </div>
      </dialog>
    </Show>
  );
}
