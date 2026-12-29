import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Show,
} from "solid-js";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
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
  workIdentity: string;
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

const isRuntimeHtmlPath = (path: string) =>
  path.startsWith("runtime/") && path.toLowerCase().endsWith(".html");

const normalizedPathKey = (path: string) => path.toLocaleLowerCase("en-US");

const findPathCollision = (
  path: string,
  existingPaths: Iterable<string>,
  excludePath?: string,
) => {
  const key = normalizedPathKey(path);
  for (const existingPath of existingPaths) {
    if (
      existingPath !== excludePath && normalizedPathKey(existingPath) === key
    ) return existingPath;
  }
  return undefined;
};

interface StagedFileAdd {
  workIdentity: string;
  sourceFiles: ReadonlyMap<string, Uint8Array>;
  entrypoint: string;
  writes: Array<{ targetPath: string; bytes: Uint8Array }>;
  collisionPaths: string[];
}

/** File-only Work editor for the Form's Tool Package field. */
export function ToolPackageField(props: ToolPackageFieldProps) {
  const renameErrorId = `tool-package-path-error-${createUniqueId()}`;
  const [selectedPath, setSelectedPath] = createSignal<string>();
  const [renamePath, setRenamePath] = createSignal("");
  const [renameError, setRenameError] = createSignal<string>();
  const [error, setError] = createSignal<string>();
  const [pendingFileAdd, setPendingFileAdd] = createSignal<StagedFileAdd>();
  let addFilesButton: HTMLButtonElement | undefined;
  let addFilesInput: HTMLInputElement | undefined;
  let importMenuRef: HTMLDetailsElement | undefined;
  const paths = createMemo(() => [...props.files.keys()].sort());
  const hasValidEntrypoint = createMemo(() =>
    isRuntimeHtmlPath(props.entrypoint) && props.files.has(props.entrypoint)
  );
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
    if (bytes.some((byte) => byte === 0)) return { path, bytes, text: null };
    try {
      return { path, bytes, text: decoder.decode(bytes) };
    } catch {
      return { path, bytes, text: null };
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
    const staged = pendingFileAdd();
    if (
      staged &&
      (props.workIdentity !== staged.workIdentity ||
        props.files !== staged.sourceFiles ||
        props.entrypoint !== staged.entrypoint)
    ) {
      setPendingFileAdd(undefined);
      setError(t("toolPackage.workChanged"));
    }
  });

  const replaceFiles = (
    next: Map<string, Uint8Array>,
    entrypoint = props.entrypoint,
  ) => {
    props.onChange(next, entrypoint);
    setError(undefined);
    setRenameError(undefined);
  };

  const applyFileAdd = (staged: StagedFileAdd) => {
    if (
      props.workIdentity !== staged.workIdentity ||
      props.files !== staged.sourceFiles ||
      props.entrypoint !== staged.entrypoint
    ) {
      setPendingFileAdd(undefined);
      setError(t("toolPackage.workChanged"));
      return;
    }
    const next = new Map(props.files);
    for (const write of staged.writes) {
      next.set(write.targetPath, write.bytes);
    }
    replaceFiles(next, staged.entrypoint);
    setPendingFileAdd(undefined);
  };

  const addFiles = async (input: HTMLInputElement) => {
    const selected = [...(input.files ?? [])];
    if (selected.length === 0) return;
    try {
      const sourceFiles = props.files;
      const workIdentity = props.workIdentity;
      const entrypoint = props.entrypoint;
      const baseFiles = new Map(sourceFiles);
      const writes: StagedFileAdd["writes"] = [];
      const batchKeys = new Set<string>();
      const collisionPaths = new Set<string>();
      for (const file of selected) {
        const path = safeRuntimePath(file.webkitRelativePath || file.name);
        const key = normalizedPathKey(path);
        if (batchKeys.has(key)) {
          setError(t("toolPackage.duplicatePath"));
          return;
        }
        batchKeys.add(key);
        const collision = findPathCollision(path, baseFiles.keys());
        if (collision) collisionPaths.add(collision);
        writes.push({
          targetPath: collision ?? path,
          bytes: new Uint8Array(await file.arrayBuffer()),
        });
      }
      const staged: StagedFileAdd = {
        workIdentity,
        sourceFiles,
        entrypoint,
        writes,
        collisionPaths: [...collisionPaths].sort(),
      };
      setError(undefined);
      if (staged.collisionPaths.length > 0) {
        setPendingFileAdd(staged);
      } else {
        applyFileAdd(staged);
      }
    } catch {
      setError(t("toolPackage.invalidPath"));
    } finally {
      input.value = "";
    }
  };

  const confirmFileAdd = () => {
    const staged = pendingFileAdd();
    if (staged) applyFileAdd(staged);
  };

  const cancelFileAdd = () => {
    setPendingFileAdd(undefined);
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
      setRenameError(undefined);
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
      if (findPathCollision(nextPath, props.files.keys(), file.path)) {
        setRenameError(t("toolPackage.duplicatePath"));
        return;
      }
      const next = new Map(props.files);
      const bytes = next.get(file.path)!;
      next.delete(file.path);
      next.set(nextPath, bytes);
      replaceFiles(
        next,
        props.entrypoint === file.path
          ? isRuntimeHtmlPath(nextPath) ? nextPath : ""
          : props.entrypoint,
      );
      setSelectedPath(nextPath);
      setRenamePath(nextPath);
      setRenameError(undefined);
    } catch {
      setRenameError(t("toolPackage.invalidPath"));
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
              disabled={props.disabled || !hasValidEntrypoint()}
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
          ref={(element) => addFilesButton = element}
          type="button"
          class="ui-button ui-button-secondary ui-button-sm"
          disabled={props.disabled}
          onClick={() => addFilesInput?.click()}
        >
          <UiIcon name="plus" />
          <span>{t("toolPackage.addFiles")}</span>
        </button>
        <input
          type="file"
          multiple
          disabled={props.disabled}
          aria-label={t("toolPackage.addFiles")}
          ref={(input) => addFilesInput = input}
          onChange={(event) => void addFiles(event.currentTarget)}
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
                  setRenameError(undefined);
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
          fallback={
            <div class="tool-package-field__empty">
              <Show when={!hasValidEntrypoint()}>
                <div
                  class="tool-package-field__entrypoint-missing"
                  role="status"
                >
                  <UiIcon name="info" />
                  <span>{t("toolPackage.missingEntrypoint")}</span>
                </div>
              </Show>
            </div>
          }
        >
          {(file) => (
            <div class="tool-package-field__editor">
              <Show when={!hasValidEntrypoint()}>
                <div
                  class="tool-package-field__entrypoint-missing"
                  role="status"
                >
                  <UiIcon name="info" />
                  <span>{t("toolPackage.missingEntrypoint")}</span>
                </div>
              </Show>
              <div class="tool-package-field__actions">
                <Show
                  when={isRuntimeHtmlPath(file().path)}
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
                <div class="tool-package-field__path-control">
                  <input
                    class="ui-input"
                    aria-label={t("toolPackage.filePath")}
                    aria-describedby={renameError() ? renameErrorId : undefined}
                    aria-invalid={renameError() ? "true" : undefined}
                    value={renamePath() || file().path}
                    disabled={props.disabled}
                    onInput={(event) => {
                      setRenamePath(event.currentTarget.value);
                      setRenameError(undefined);
                    }}
                  />
                  <Show when={renameError()}>
                    <span
                      id={renameErrorId}
                      class="tool-package-field__rename-error"
                      role="alert"
                    >
                      {renameError()}
                    </span>
                  </Show>
                </div>
                <IconButton
                  icon="edit"
                  label={t("toolPackage.rename")}
                  title={t("toolPackage.rename")}
                  disabled={props.disabled ||
                    (renamePath() || file().path) === file().path}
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
                fallback={
                  <div class="tool-package-field__binary-info" role="status">
                    <UiIcon name="entry" />
                    <span class="tool-package-field__binary-path">
                      {file().path}
                    </span>
                    <span class="tool-package-field__binary-size">
                      {t("toolPackage.fileSize", {
                        count: file().bytes.byteLength,
                      })}
                    </span>
                  </div>
                }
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
      <ConfirmDestructiveAction
        open={pendingFileAdd() !== undefined}
        title={t("toolPackage.replaceFilesTitle")}
        body={t("toolPackage.replaceFilesBody")}
        confirmTone="primary"
        confirmLabel={t("toolPackage.replaceFiles")}
        cancelLabel={t("common.cancel")}
        dialogClass="tool-package-field__replace-dialog"
        returnFocus={() => addFilesButton}
        onConfirm={confirmFileAdd}
        onClose={cancelFileAdd}
      >
        <ul
          class="tool-package-field__replace-paths"
          aria-label={t("toolPackage.replaceFilesBody")}
        >
          <For each={pendingFileAdd()?.collisionPaths ?? []}>
            {(path) => (
              <li>
                <code>{path}</code>
              </li>
            )}
          </For>
        </ul>
      </ConfirmDestructiveAction>
    </section>
  );
}
