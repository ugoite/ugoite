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

const pathCollisionKey = (path: string): string =>
  path.toLocaleLowerCase("en-US");

const isRuntimeHtml = (path: string): boolean =>
  path.startsWith("runtime/") && path.toLowerCase().endsWith(".html");

/** File-only Work editor for the Form's Tool Package field. */
export function ToolPackageField(props: ToolPackageFieldProps) {
  const [selectedPath, setSelectedPath] = createSignal<string>();
  const [renamePath, setRenamePath] = createSignal("");
  const [pathError, setPathError] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [pendingAddFiles, setPendingAddFiles] = createSignal<{
    file: File;
    path: string;
  }[]>();
  const [pendingCollisionPaths, setPendingCollisionPaths] = createSignal<
    string[]
  >([]);
  let importMenuRef: HTMLDetailsElement | undefined;
  let addFilesInputRef: HTMLInputElement | undefined;
  let addFilesButtonRef: HTMLButtonElement | undefined;
  let collisionCancelButtonRef: HTMLButtonElement | undefined;
  let filePathInputRef: HTMLInputElement | undefined;
  const paths = createMemo(() => [...props.files.keys()].sort());
  const editingDisabled = () => props.disabled || Boolean(pendingAddFiles());
  const hasValidEntrypoint = () =>
    isRuntimeHtml(props.entrypoint) && props.files.has(props.entrypoint);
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
      return { path, text: decoder.decode(bytes), size: bytes.byteLength };
    } catch {
      return { path, text: null, size: bytes.byteLength };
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

  createEffect(() => {
    if (pendingAddFiles()) {
      queueMicrotask(() => collisionCancelButtonRef?.focus());
    }
  });

  const replaceFiles = (
    next: Map<string, Uint8Array>,
    entrypoint = props.entrypoint,
  ) => {
    props.onChange(next, entrypoint);
    setPathError(undefined);
    setError(undefined);
  };

  const collisionPathsFor = (
    entries: { file: File; path: string }[],
  ): string[] => {
    const existingPaths = new Map(
      [...props.files.keys()].map((path) => [pathCollisionKey(path), path]),
    );
    const incomingPaths = new Map<string, string>();
    const collisions = new Set<string>();
    for (const entry of entries) {
      const key = pathCollisionKey(entry.path);
      const existingPath = existingPaths.get(key);
      const earlierIncomingPath = incomingPaths.get(key);
      if (existingPath) collisions.add(existingPath);
      if (earlierIncomingPath) collisions.add(earlierIncomingPath);
      incomingPaths.set(key, entry.path);
    }
    return [...collisions].sort();
  };

  const applyAddedFiles = async (
    entries: { file: File; path: string }[],
    confirmedCollisionPaths?: readonly string[],
  ) => {
    let keepPending = false;
    try {
      const bytes = await Promise.all(
        entries.map(async (entry) =>
          new Uint8Array(await entry.file.arrayBuffer())
        ),
      );
      const collisions = collisionPathsFor(entries);
      const confirmedPaths = new Set(confirmedCollisionPaths ?? []);
      if (collisions.some((path) => !confirmedPaths.has(path))) {
        setPendingAddFiles([...entries]);
        setPendingCollisionPaths(collisions);
        keepPending = true;
        return;
      }

      const next = new Map(props.files);
      const currentPathsByKey = new Map(
        [...next.keys()].map((path) => [pathCollisionKey(path), path]),
      );
      let nextEntrypoint = props.entrypoint;
      for (const [index, entry] of entries.entries()) {
        const key = pathCollisionKey(entry.path);
        const replacedPath = currentPathsByKey.get(key);
        if (replacedPath && replacedPath !== entry.path) {
          next.delete(replacedPath);
          if (nextEntrypoint === replacedPath) {
            nextEntrypoint = isRuntimeHtml(entry.path) ? entry.path : "";
          }
        }
        next.set(entry.path, bytes[index]);
        currentPathsByKey.set(key, entry.path);
      }
      replaceFiles(next, nextEntrypoint);
      setSelectedPath(entries.at(-1)?.path);
      setRenamePath("");
      setPathError(undefined);
    } catch {
      setError(t("toolPackage.addFailed"));
    } finally {
      if (!keepPending) {
        setPendingAddFiles(undefined);
        setPendingCollisionPaths([]);
        if (addFilesInputRef) addFilesInputRef.value = "";
        addFilesButtonRef?.focus();
      }
    }
  };

  const addFiles = async (input: HTMLInputElement) => {
    const selected = [...(input.files ?? [])];
    if (selected.length === 0) return;
    try {
      const entries = selected.map((file) => ({
        file,
        path: safeRuntimePath(file.webkitRelativePath || file.name),
      }));
      const collisions = collisionPathsFor(entries);
      if (collisions.length > 0) {
        setPendingAddFiles(entries);
        setPendingCollisionPaths(collisions);
      } else {
        void applyAddedFiles(entries);
      }
    } catch {
      setError(t("toolPackage.invalidPath"));
      addFilesButtonRef?.focus();
    } finally {
      input.value = "";
    }
  };

  const cancelAddingFiles = () => {
    setPendingAddFiles(undefined);
    setPendingCollisionPaths([]);
    if (addFilesInputRef) addFilesInputRef.value = "";
    addFilesButtonRef?.focus();
  };

  const replacePendingFiles = () => {
    const entries = pendingAddFiles();
    if (entries) void applyAddedFiles(entries, pendingCollisionPaths());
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
      setPathError(undefined);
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
      const duplicatePath = [...props.files.keys()].find((path) =>
        pathCollisionKey(path) === pathCollisionKey(nextPath) &&
        path !== file.path
      );
      if (duplicatePath) {
        setPathError(t("toolPackage.duplicatePath"));
        queueMicrotask(() => filePathInputRef?.focus());
        return;
      }
      if (nextPath === file.path) {
        setPathError(undefined);
        setRenamePath("");
        return;
      }
      const next = new Map(props.files);
      const bytes = next.get(file.path)!;
      next.delete(file.path);
      next.set(nextPath, bytes);
      replaceFiles(
        next,
        props.entrypoint === file.path && isRuntimeHtml(nextPath)
          ? nextPath
          : props.entrypoint,
      );
      setSelectedPath(nextPath);
      setRenamePath("");
      setPathError(undefined);
    } catch {
      setPathError(t("toolPackage.invalidPath"));
      queueMicrotask(() => filePathInputRef?.focus());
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
              disabled={editingDisabled() || props.files.size === 0 ||
                !hasValidEntrypoint()}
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
              disabled={editingDisabled() || props.files.size === 0}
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
            <summary
              class="ui-button ui-button-secondary ui-button-sm"
              aria-disabled={editingDisabled() || undefined}
              onClick={(event) => {
                if (editingDisabled()) event.preventDefault();
              }}
            >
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
                  disabled={editingDisabled()}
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
                  disabled={editingDisabled()}
                  aria-label={t("toolPackage.importZip")}
                  onChange={(event) =>
                    void importFiles(event.currentTarget, true)}
                />
              </label>
            </div>
          </details>
        </div>
        <button
          ref={addFilesButtonRef}
          type="button"
          class="ui-button ui-button-secondary ui-button-sm"
          disabled={editingDisabled()}
          onClick={() => addFilesInputRef?.click()}
        >
          <UiIcon name="plus" />
          <span>{t("toolPackage.addFiles")}</span>
        </button>
        <input
          class="ui-sr-only"
          type="file"
          multiple
          disabled={editingDisabled()}
          aria-hidden="true"
          tabIndex={-1}
          ref={(input) => addFilesInputRef = input}
          onChange={(event) => void addFiles(event.currentTarget)}
          onCancel={() => addFilesButtonRef?.focus()}
        />
      </header>
      <Show when={pendingAddFiles()}>
        <div
          class="tool-package-field__collision"
          role="group"
          aria-label={t("toolPackage.replaceCollisionTitle")}
          aria-live="polite"
          aria-atomic="true"
        >
          <div class="tool-package-field__collision-copy">
            <UiIcon name="refresh" />
            <span>{t("toolPackage.replaceCollisionTitle")}</span>
          </div>
          <ul>
            <For each={pendingCollisionPaths()}>
              {(path) => <li>{path}</li>}
            </For>
          </ul>
          <div class="tool-package-field__collision-actions">
            <button
              ref={collisionCancelButtonRef}
              type="button"
              class="ui-button ui-button-secondary ui-button-sm"
              onClick={cancelAddingFiles}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              class="ui-button ui-button-primary ui-button-sm"
              disabled={props.disabled}
              onClick={replacePendingFiles}
            >
              {t("toolPackage.replaceFiles")}
            </button>
          </div>
        </div>
      </Show>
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
                disabled={editingDisabled()}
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
                  when={isRuntimeHtml(file().path)}
                >
                  <IconButton
                    icon="play"
                    label={t("toolPackage.useAsEntrypoint")}
                    title={t("toolPackage.useAsEntrypoint")}
                    disabled={editingDisabled() ||
                      props.entrypoint === file().path}
                    onClick={() =>
                      replaceFiles(new Map(props.files), file().path)}
                  />
                </Show>
                <input
                  ref={(input) => filePathInputRef = input}
                  class="ui-input"
                  aria-label={t("toolPackage.filePath")}
                  aria-invalid={pathError() ? "true" : undefined}
                  aria-describedby={pathError()
                    ? "tool-package-path-error"
                    : undefined}
                  value={renamePath() || file().path}
                  disabled={editingDisabled()}
                  onInput={(event) => {
                    setRenamePath(event.currentTarget.value);
                    setPathError(undefined);
                  }}
                />
                <IconButton
                  icon="edit"
                  label={t("toolPackage.rename")}
                  title={t("toolPackage.rename")}
                  disabled={editingDisabled() ||
                    renamePath() === file().path}
                  onClick={renameSelected}
                />
                <IconButton
                  icon="trash"
                  label={t("toolPackage.remove")}
                  title={t("toolPackage.remove")}
                  disabled={editingDisabled()}
                  onClick={removeSelected}
                />
              </div>
              <Show when={pathError()}>
                <p
                  id="tool-package-path-error"
                  class="tool-package-field__path-error"
                  role="alert"
                >
                  {pathError()}
                </p>
              </Show>
              <Show
                when={file().text !== null}
                fallback={
                  <p class="tool-package-field__binary">
                    {t("toolPackage.binarySize", { size: file().size })}
                  </p>
                }
              >
                <textarea
                  class="ui-input tool-package-field__text"
                  aria-label={file().path}
                  value={file().text ?? ""}
                  disabled={editingDisabled()}
                  onInput={(event) => updateText(event.currentTarget.value)}
                />
              </Show>
            </div>
          )}
        </Show>
      </div>
      <Show when={!hasValidEntrypoint()}>
        <div class="tool-package-field__entrypoint-missing" role="status">
          <UiIcon name="warning" />
          <span>{t("toolPackage.missingEntrypoint")}</span>
        </div>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </section>
  );
}
