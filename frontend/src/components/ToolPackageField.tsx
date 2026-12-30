import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { IconButton } from "~/components/IconButton";
import { UiIcon } from "~/components/UiIcon";
import { t } from "~/lib/i18n";
import {
  type PackageImportFile,
  readToolPackageZip,
  resolveToolPackageImport,
  TOOL_PACKAGE_IMPORT_MAX_BYTES,
} from "~/lib/tool-package-import";

export interface ToolPackageFieldProps {
  label: string;
  files: ReadonlyMap<string, Uint8Array>;
  entrypoint: string;
  disabled?: boolean;
  onKonase?: () => void;
  onPreview?: () => void;
  onChange: (files: Map<string, Uint8Array>, entrypoint: string) => void;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

const safeRuntimePath = (name: string): string => {
  const parts = name.replaceAll("\\", "/").split("/").filter(Boolean);
  if (
    parts.length === 0 || parts.some((part) => part === "." || part === "..")
  ) throw new TypeError("Invalid Package file path");
  return parts[0] === "runtime" || parts[0] === "source"
    ? parts.join("/")
    : `runtime/${parts.join("/")}`;
};

/** File-only Work editor for the Form's Tool Package field. */
export function ToolPackageField(props: ToolPackageFieldProps) {
  const [selectedPath, setSelectedPath] = createSignal<string>();
  const [renamePath, setRenamePath] = createSignal("");
  const [error, setError] = createSignal<string>();
  let importMenuRef: HTMLDetailsElement | undefined;
  let addFilesButtonRef: HTMLButtonElement | undefined;
  let addFilesInputRef: HTMLInputElement | undefined;
  const paths = createMemo(() => [...props.files.keys()].sort());
  const selectedFile = createMemo(() => {
    const requested = selectedPath();
    const path = requested && props.files.has(requested)
      ? requested
      : props.entrypoint && props.files.has(props.entrypoint)
      ? props.entrypoint
      : paths()[0];
    if (!path) return undefined;
    const bytes = props.files.get(path);
    if (!bytes) return undefined;
    try {
      return { path, text: decoder.decode(bytes) };
    } catch {
      return { path, text: null };
    }
  });

  createEffect(() => {
    const selected = selectedPath();
    const currentPaths = paths();
    if (selected && !props.files.has(selected)) {
      setSelectedPath(
        props.entrypoint && props.files.has(props.entrypoint)
          ? props.entrypoint
          : currentPaths[0],
      );
    }
  });

  const replaceFiles = (
    next: Map<string, Uint8Array>,
    entrypoint = props.entrypoint,
  ) => {
    props.onChange(next, entrypoint);
    setError(undefined);
  };

  const addFiles = async (input: HTMLInputElement) => {
    const selected = [...(input.files ?? [])];
    if (selected.length === 0) return;
    const next = new Map(props.files);
    let nextEntrypoint = props.entrypoint;
    try {
      for (const file of selected) {
        const path = safeRuntimePath(file.webkitRelativePath || file.name);
        next.set(path, new Uint8Array(await file.arrayBuffer()));
        if (!nextEntrypoint && path.toLowerCase().endsWith(".html")) {
          nextEntrypoint = path;
        }
      }
      replaceFiles(next, nextEntrypoint);
    } catch {
      setError(t("toolPackage.invalidPath"));
    } finally {
      input.value = "";
      addFilesButtonRef?.focus();
    }
  };

  const importFiles = async (
    input: HTMLInputElement,
    zip: boolean,
  ) => {
    const selected = [...(input.files ?? [])];
    if (selected.length === 0) return;
    try {
      let entries: PackageImportFile[];
      if (zip) {
        if (selected[0].size > TOOL_PACKAGE_IMPORT_MAX_BYTES) {
          throw new TypeError("ZIP archive is too large");
        }
        entries = await readToolPackageZip(
          new Uint8Array(await selected[0].arrayBuffer()),
        );
      } else {
        if (
          selected.reduce((total, file) => total + file.size, 0) >
            TOOL_PACKAGE_IMPORT_MAX_BYTES
        ) throw new TypeError("Package folder is too large");
        entries = await Promise.all(selected.map(async (file) => ({
          path: file.webkitRelativePath || file.name,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })));
      }
      const imported = await resolveToolPackageImport(entries);
      props.onChange(imported.files, imported.entrypoint);
      setSelectedPath(imported.entrypoint);
      setRenamePath(imported.entrypoint);
      setError(undefined);
    } catch {
      setError(t("toolPackage.importFailed"));
    } finally {
      input.value = "";
      importMenuRef?.removeAttribute("open");
    }
  };

  const updateText = (value: string) => {
    const file = selectedFile();
    if (!file) return;
    const next = new Map(props.files);
    next.set(file.path, encoder.encode(value));
    replaceFiles(next);
  };

  const renameSelected = () => {
    const file = selectedFile();
    if (!file || !renamePath().trim()) return;
    try {
      const nextPath = safeRuntimePath(renamePath().trim());
      if (props.files.has(nextPath) && nextPath !== file.path) {
        setError(t("toolPackage.duplicatePath"));
        return;
      }
      const next = new Map(props.files);
      const bytes = next.get(file.path)!;
      next.delete(file.path);
      next.set(nextPath, bytes);
      replaceFiles(
        next,
        props.entrypoint === file.path ? nextPath : props.entrypoint,
      );
      setSelectedPath(nextPath);
      setRenamePath("");
    } catch {
      setError(t("toolPackage.invalidPath"));
    }
  };

  const removeSelected = () => {
    const file = selectedFile();
    if (!file) return;
    const next = new Map(props.files);
    next.delete(file.path);
    const nextEntrypoint = props.entrypoint === file.path
      ? ""
      : props.entrypoint;
    replaceFiles(next, nextEntrypoint);
    setSelectedPath(paths().find((path) => path !== file.path));
  };

  return (
    <section class="tool-package-field" aria-label={props.label}>
      <header class="tool-package-field__header">
        <span class="ui-label">{props.label}</span>
        <div class="tool-package-field__import-actions">
          <Show when={props.onPreview}>
            <button
              type="button"
              class="ui-button ui-button-secondary ui-button-sm"
              disabled={props.disabled || props.files.size === 0 ||
                !props.entrypoint}
              onClick={() => props.onPreview?.()}
            >
              <UiIcon name="play" />
              <span>{t("toolPackage.preview")}</span>
            </button>
          </Show>
          <Show when={props.onKonase}>
            <button
              type="button"
              class="ui-button ui-button-secondary ui-button-sm"
              disabled={props.disabled || props.files.size === 0}
              onClick={() => props.onKonase?.()}
            >
              <UiIcon name="agent" />
              <span>{t("toolPackage.konase")}</span>
            </button>
          </Show>
          <details
            class="tool-package-field__import"
            ref={(element) => importMenuRef = element}
          >
            <summary class="ui-button ui-button-secondary ui-button-sm">
              <UiIcon name="download" />
              <span>{t("toolPackage.import")}</span>
            </summary>
            <div class="tool-package-field__import-menu">
              <label class="tool-package-field__import-option">
                <UiIcon name="forms" />
                <span>{t("toolPackage.importFolder")}</span>
                <input
                  type="file"
                  multiple
                  disabled={props.disabled}
                  aria-label={t("toolPackage.importFolder")}
                  ref={(input) => input.setAttribute("webkitdirectory", "")}
                  onChange={(event) =>
                    void importFiles(event.currentTarget, false)}
                />
              </label>
              <label class="tool-package-field__import-option">
                <UiIcon name="download" />
                <span>{t("toolPackage.importZip")}</span>
                <input
                  type="file"
                  accept=".zip,application/zip"
                  disabled={props.disabled}
                  aria-label={t("toolPackage.importZip")}
                  onChange={(event) =>
                    void importFiles(event.currentTarget, true)}
                />
              </label>
            </div>
          </details>
        </div>
        <button
          ref={(element) => addFilesButtonRef = element}
          type="button"
          class="ui-button ui-button-secondary ui-button-sm"
          disabled={props.disabled}
          onClick={() => addFilesInputRef?.click()}
        >
          <UiIcon name="plus" />
          <span>{t("toolPackage.addFiles")}</span>
        </button>
        <input
          ref={(element) => addFilesInputRef = element}
          class="ui-sr-only"
          type="file"
          multiple
          disabled={props.disabled}
          aria-hidden="true"
          tabIndex={-1}
          onChange={(event) => void addFiles(event.currentTarget)}
          onCancel={() => addFilesButtonRef?.focus()}
        />
      </header>
      <div class="tool-package-field__body">
        <nav
          class="tool-package-field__files"
          aria-label={t("toolPackage.files")}
        >
          <For each={paths()}>
            {(path) => (
              <button
                type="button"
                class="tool-package-field__file"
                aria-current={selectedFile()?.path === path
                  ? "true"
                  : undefined}
                onClick={() => {
                  setSelectedPath(path);
                  setRenamePath(path);
                }}
              >
                <UiIcon name={path === props.entrypoint ? "play" : "entry"} />
                <span>{path}</span>
              </button>
            )}
          </For>
        </nav>
        <Show
          when={selectedFile()}
          fallback={<div class="tool-package-field__empty" />}
        >
          {(file) => (
            <div class="tool-package-field__editor">
              <div class="tool-package-field__actions">
                <Show
                  when={file().path.startsWith("runtime/") &&
                    file().path.toLowerCase().endsWith(".html")}
                >
                  <IconButton
                    icon="play"
                    label={t("toolPackage.useAsEntrypoint")}
                    title={t("toolPackage.useAsEntrypoint")}
                    disabled={props.disabled ||
                      props.entrypoint === file().path}
                    onClick={() =>
                      replaceFiles(new Map(props.files), file().path)}
                  />
                </Show>
                <input
                  class="ui-input"
                  aria-label={t("toolPackage.filePath")}
                  value={renamePath() || file().path}
                  disabled={props.disabled}
                  onInput={(event) => setRenamePath(event.currentTarget.value)}
                />
                <IconButton
                  icon="edit"
                  label={t("toolPackage.rename")}
                  title={t("toolPackage.rename")}
                  disabled={props.disabled || renamePath() === file().path}
                  onClick={renameSelected}
                />
                <IconButton
                  icon="trash"
                  label={t("toolPackage.remove")}
                  title={t("toolPackage.remove")}
                  disabled={props.disabled}
                  onClick={removeSelected}
                />
              </div>
              <Show
                when={file().text !== null}
                fallback={<p>{t("toolPackage.binary")}</p>}
              >
                <textarea
                  class="ui-input tool-package-field__text"
                  aria-label={file().path}
                  value={file().text ?? ""}
                  disabled={props.disabled}
                  onInput={(event) => updateText(event.currentTarget.value)}
                />
              </Show>
            </div>
          )}
        </Show>
      </div>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </section>
  );
}
