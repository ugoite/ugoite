import { useBeforeLeave } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  onCleanup,
  Show,
} from "solid-js";
import type { Accessor } from "solid-js";

import { AssetField } from "~/components/AssetField";
import { clonePreservingExactIntegers } from "~/lib/exact-integer";
import { ActionIconBar } from "~/components/ActionIconBar";
import { BackLink } from "~/components/BackLink";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
import {
  ToolDialog,
  type ToolPackageRuntimeInput,
} from "~/components/ToolDialog";
import { ToolPackageField } from "~/components/ToolPackageField";
import { UiIcon } from "~/components/UiIcon";
import { useSpaceShellContext } from "~/components/space-shell-context";
import { entryDisplayLabel } from "~/lib/entry-label";
import {
  createEntryFieldInputId,
  type EntryFieldDescriptor,
  EntryFields,
} from "~/components/EntryFields";
import { FieldInput } from "~/components/fields";
import { FieldValuesView } from "~/components/fields/FieldValue";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import {
  type AssetFieldState,
  createAssetFieldState,
} from "~/lib/asset-field-state";
import { t } from "~/lib/i18n";
import { createResource } from "~/lib/recoverable-resource";
import { authApi } from "~/lib/auth-api";
import { spaceFormEntriesPath, spaceFormsPath } from "~/lib/space-path";
import {
  draftValueToDisplayString,
  toTransportFields,
} from "~/lib/draft-values";
import { entryApi, RevisionConflictError } from "~/lib/ugoite-client";
import { UgoiteApiError } from "~/lib/ugoite-client/protocol";
import {
  isActiveRequiredField,
  validateEntryDraftViaWasm,
} from "~/lib/entry-validation";
import type {
  Entry,
  Form,
  FormField,
  StructuredEntryFields,
} from "~/lib/types";
import { isAssetReferenceListField } from "~/lib/asset-reference";
import { formatUserFacingError } from "~/lib/user-facing-error";
import type { KonaseToolWork } from "~/lib/konase/tool-work";
import { parseToolPackageDocument } from "~/lib/tool-runtime/markup";
import {
  type AuthorizedToolPackage,
  buildToolPackageWork,
  type BuiltToolPackageWork,
  clearToolPackagePublishJournal,
  findToolPackagePublishJournal,
  loadAuthorizedToolPackage,
  publishToolPackage,
  reconcileToolPackagePublish,
  saveToolPackagePublishJournal,
  TOOL_PACKAGE_SEMANTIC_ROLE,
  toolPackageField,
  toolPackagePathForEntrypoint,
  type ToolPackagePublishJournal,
  ToolPackagePublishPendingError,
  ToolPackagePublishRejectedError,
  toolPackageReference,
} from "~/lib/tool-package";
import {
  clearCreateEntryDraftSession,
  createEntryDraftSessionKey,
  type CreateEntryDraftState,
  getCreateEntryDraftSession,
} from "~/lib/create-entry-draft-session";
import type { ToolDraftTransfer } from "~/lib/tool-draft-transfer";

export interface EntryDetailPaneProps {
  spaceId: Accessor<string>;
  entryId?: Accessor<string>;
  forms?: Accessor<Form[]>;
  /** A form turns the pane into the new-entry editor without creating a server record first. */
  createForm?: Accessor<Form | undefined>;
  /** One-shot Tool Work already matched to the exact Form-scoped route. */
  initialToolPackageWork?: ToolDraftTransfer;
  onCreateFormChange?: (formName: string) => void;
  onDeleted: () => void;
  onCreated?: (result: { id: string; revision_id: string }) => void;
  onAfterSave?: () => void;
}

function parseEntryValidationError(error: unknown) {
  if (!(error instanceof UgoiteApiError)) return null;
  const detail = error.detail && typeof error.detail === "object" &&
      !Array.isArray(error.detail)
    ? error.detail as Record<string, unknown>
    : null;
  if (error.code === "UNKNOWN_FORM_FIELDS") {
    const fields = Array.isArray(detail?.fields)
      ? detail.fields.filter((field): field is string =>
        typeof field === "string"
      )
      : [];
    return {
      title: t("entryDetail.unknownFormFields"),
      items: fields.length > 0 ? fields : [t("entryDetail.reviewRequirements")],
      fields,
    };
  }
  if (error.code === "FORM_VALIDATION_FAILED") {
    const warnings = Array.isArray(detail?.warnings) ? detail.warnings : [];
    const fields: string[] = [];
    const items = warnings
      .map((warning) => {
        if (!warning || typeof warning !== "object") return null;
        const item = warning as Record<string, unknown>;
        if (typeof item.field === "string" && item.field) {
          fields.push(item.field);
        }
        return typeof item.message === "string"
          ? item.message
          : typeof item.field === "string"
          ? item.field
          : null;
      })
      .filter((item): item is string => Boolean(item));
    return {
      title: t("entryDetail.validationFailed"),
      items: items.length > 0 ? items : [t("entryDetail.reviewRequirements")],
      fields,
    };
  }
  return null;
}

class EntryLoadTimeoutError extends Error {
  constructor() {
    super("entry load timed out");
    this.name = "EntryLoadTimeoutError";
  }
}

async function fetchWithTimeout<T>(
  promise: Promise<T>,
  ms = 10000,
  error: Error = new EntryLoadTimeoutError(),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    /* v8 ignore start */
    timer = setTimeout(() => reject(error), ms);
    /* v8 ignore stop */
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    /* v8 ignore start */
    if (timer) clearTimeout(timer);
    /* v8 ignore stop */
  }
}

export function EntryDetailPane(props: EntryDetailPaneProps) {
  const spaceShell = useSpaceShellContext();
  // Structured draft is the only mutation authority in this pane.
  const [draftFields, setDraftFields] = createSignal<StructuredEntryFields>({});
  const [draftTags, setDraftTags] = createSignal<string[]>([]);
  const [tagInput, setTagInput] = createSignal("");
  const [isDirty, setIsDirty] = createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  // Transient save confirmation for the detail view: the permanent
  // saved chip is gone; success surfaces once as a toast announcement and
  // then clears. The create flow keeps its inline save area instead.
  const [saveNotice, setSaveNotice] = createSignal<string | null>(null);
  let saveNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  const clearSaveNotice = () => {
    if (saveNoticeTimer) {
      clearTimeout(saveNoticeTimer);
      saveNoticeTimer = undefined;
    }
    setSaveNotice(null);
  };
  const flashSaveNotice = (message: string) => {
    clearSaveNotice();
    setSaveNotice(message);
    if (typeof window !== "undefined") {
      saveNoticeTimer = setTimeout(() => {
        saveNoticeTimer = undefined;
        setSaveNotice(null);
      }, 4000);
    }
  };
  const [conflictMessage, setConflictMessage] = createSignal<string | null>(
    null,
  );
  // 409 recovery state: the user draft is never touched on conflict. The
  // server revision id stays internal to the explicit adopt action; it is not
  // included in the visible conflict alert. The latest saved version can be
  // fetched for side-by-side review, and the next save runs against the
  // adopted base. No auto-merge.
  const [serverRevisionId, setServerRevisionId] = createSignal<string | null>(
    null,
  );
  const [latestEntry, setLatestEntry] = createSignal<Entry | null>(null);
  const [showLatest, setShowLatest] = createSignal(false);
  const [latestLoading, setLatestLoading] = createSignal(false);
  // Destructive delete runs behind the shared confirmation dialog: the
  // failure stays inside the dialog and the draft stays intact.
  const [deleteConfirmOpen, setDeleteConfirmOpen] = createSignal(false);
  const [isDeleting, setIsDeleting] = createSignal(false);
  const [deleteError, setDeleteError] = createSignal<string | null>(null);
  // Unsaved-work navigation guard: the pending router retry runs only after
  // explicit confirmation in the shared dialog (no window.confirm).
  const [leaveConfirmOpen, setLeaveConfirmOpen] = createSignal(false);
  let pendingLeaveRetry: (() => void) | null = null;
  const [validationError, setValidationError] = createSignal<
    {
      title: string;
      items: string[];
    } | null
  >(null);
  // Canonical invalid fields from the shared Rust boundary (WASM pre-check
  // or server mutation). Presentation hints never write here; Rust wins.
  const [invalidFields, setInvalidFields] = createSignal<string[]>([]);
  const [currentRevisionId, setCurrentRevisionId] = createSignal<string | null>(
    null,
  );
  const [lastLoadedEntryId, setLastLoadedEntryId] = createSignal<string | null>(
    null,
  );
  const [lastLoadedFormName, setLastLoadedFormName] = createSignal<
    string | null
  >(null);
  const [lastLoadedResourceRevisionId, setLastLoadedResourceRevisionId] =
    createSignal<string | null>(null);
  const [entryError, setEntryError] = createSignal<string | null>(null);
  const [assetEditorGeneration, setAssetEditorGeneration] = createSignal(0);
  const [hasUserEdited, setHasUserEdited] = createSignal(false);
  const [createdEntry, setCreatedEntry] = createSignal<
    {
      id: string;
      revision_id: string;
    } | null
  >(null);
  const [draftSessionFinished, setDraftSessionFinished] = createSignal(false);
  const [pendingToolPublish, setPendingToolPublish] = createSignal<
    ToolPackagePublishJournal | undefined
  >();
  const [pendingToolWorkGeneration, setPendingToolWorkGeneration] =
    createSignal<
      number | undefined
    >();

  const draftSessionKey = createMemo(() =>
    createEntryDraftSessionKey(props.spaceId())
  );
  const draftSession = getCreateEntryDraftSession(draftSessionKey());

  // Asset upload/read state belongs to this Entry draft. Keeping this map
  // here preserves provisional Files and read state across field remounts.
  const assetFieldStates = new Map<string, AssetFieldState>();

  const [remoteEntry, { refetch: refetchEntry }] = createResource(
    () => {
      const wsId = props.spaceId();
      const entryId = props.entryId?.() ?? "";
      /* v8 ignore start */
      return wsId && entryId ? { wsId, entryId } : null;
      /* v8 ignore stop */
    },
    async (parameters) => {
      /* v8 ignore start */
      if (!parameters) return null;
      /* v8 ignore stop */
      try {
        setEntryError(null);
        return await fetchWithTimeout(
          entryApi.get(parameters.wsId, parameters.entryId),
          45_000,
          new EntryLoadTimeoutError(),
        );
      } catch (error) {
        /* v8 ignore start */
        setEntryError(
          error instanceof EntryLoadTimeoutError
            ? t("entryDetail.loadTimedOut")
            : formatUserFacingError(
              error,
              "entryDetail.loadFailed",
              "entry.get",
            ),
        );
        /* v8 ignore stop */
        return null;
      }
    },
  );
  const [toolRevision] = createResource(
    () => {
      const entryId = createdEntry()?.id ?? props.entryId?.() ?? "";
      const savedEntry = createdEntry() ?? remoteEntry();
      return savedEntry && entryId && savedEntry.id === entryId
        ? {
          spaceId: props.spaceId(),
          entryId,
          revisionId: currentRevisionId() || savedEntry.revision_id,
        }
        : null;
    },
    async (coordinates) =>
      await entryApi.getRevision(
        coordinates.spaceId,
        coordinates.entryId,
        coordinates.revisionId,
      ),
  );
  const savedToolPackage = createMemo(() =>
    toolRevision() ? toolPackageReference(toolRevision()!) : null
  );
  const [toolPackageFiles, setToolPackageFiles] = createSignal<
    Map<string, Uint8Array>
  >(new Map());
  const [toolPackageEntrypoint, setToolPackageEntrypoint] = createSignal("");
  const [toolPackageLoadedRevision, setToolPackageLoadedRevision] =
    createSignal<string | null>(null);
  const [toolPackageLoadError, setToolPackageLoadError] = createSignal(false);
  const [toolPackageGeneration, setToolPackageGeneration] = createSignal(0);
  const [toolPackageWorkDirty, setToolPackageWorkDirty] = createSignal(false);
  const [savedPackageSnapshot, setSavedPackageSnapshot] = createSignal<
    AuthorizedToolPackage | undefined
  >();
  const [workPreviewInput, setWorkPreviewInput] = createSignal<
    ToolPackageRuntimeInput | undefined
  >();
  const [workPreviewOpen, setWorkPreviewOpen] = createSignal(false);
  const toolPackageDrafts = new Map<
    string,
    { files: Map<string, Uint8Array>; entrypoint: string; dirty: boolean }
  >();
  const [activeToolPackageDraftKey, setActiveToolPackageDraftKey] =
    createSignal<string | undefined>();
  let activeToolWorkBinding: KonaseToolWork | undefined;
  let activeToolWorkIdentity: string | undefined;
  let installedInitialToolWorkIdentity: string | undefined;
  createEffect(() => {
    const revision = toolRevision();
    const reference = savedToolPackage();
    const spaceId = props.spaceId();
    const entryId = props.entryId?.() ?? "";
    if (!revision || !reference || !entryId) return;
    const revisionId = revision.revision_id;
    if (toolPackageLoadedRevision() === revisionId) return;
    let cancelled = false;
    setToolPackageLoadError(false);
    void loadAuthorizedToolPackage(
      spaceId,
      entryId,
      revisionId,
      reference,
      { includeSource: true },
    )
      .then((work) => {
        const activeDraftKey = activeToolPackageDraftKey();
        if (cancelled || !activeDraftKey) return;
        const activeCoordinates = JSON.parse(
          activeDraftKey,
        ) as unknown[];
        if (
          activeCoordinates[0] !== spaceId || activeCoordinates[1] !== entryId
        ) return;
        setSavedPackageSnapshot(work);
        if (!toolPackageWorkDirty()) {
          setToolPackageFiles(work.files);
          setToolPackageEntrypoint(`runtime/${work.config.entrypoint}`);
        }
        if (activeDraftKey) {
          toolPackageDrafts.set(activeDraftKey, {
            files: new Map(
              toolPackageWorkDirty() ? toolPackageFiles() : work.files,
            ),
            entrypoint: toolPackageWorkDirty()
              ? toolPackageEntrypoint()
              : `runtime/${work.config.entrypoint}`,
            dirty: toolPackageWorkDirty(),
          });
        }
        setToolPackageLoadedRevision(revisionId);
      })
      .catch(() => {
        if (!cancelled) {
          setToolPackageLoadError(true);
          setToolPackageLoadedRevision(revisionId);
        }
      });
    onCleanup(() => cancelled = true);
  });
  const [toolDialogOpen, setToolDialogOpen] = createSignal(false);

  const isCreateMode = createMemo(() =>
    !createdEntry() && Boolean(props.createForm?.())
  );
  const hasValidToolPackageEntrypoint = () => {
    const entrypoint = toolPackageEntrypoint();
    return entrypoint.startsWith("runtime/") &&
      entrypoint.toLowerCase().endsWith(".html") &&
      toolPackageFiles().has(entrypoint);
  };
  // Save is strong only when there is dirty work and nothing blocks it;
  // a clean editor shows a weak disabled tool instead of a saved chip.
  const saveReady = () =>
    (isDirty() || Boolean(pendingToolPublish())) && !isSaving() &&
    (!toolPackageWorkDirty() || hasValidToolPackageEntrypoint() ||
      Boolean(pendingToolPublish()));
  const isAuthoringSession = createMemo(() =>
    !draftSessionFinished() &&
    (Boolean(props.createForm?.()) || Boolean(createdEntry()))
  );
  const shouldProtectUnsavedWork = () =>
    isAuthoringSession() || Boolean(props.entryId?.());
  const hasUnsavedEditorWork = () =>
    isAuthoringSession()
      ? draftSession.hasDirtyWork() || tagInput().length > 0
      : Boolean(props.entryId?.()) &&
        (isDirty() || Boolean(pendingToolPublish()) || tagInput().length > 0);
  const draftEntry = createMemo<Entry | null>(() => {
    const created = createdEntry();
    if (created) {
      return {
        id: created.id,
        form: props.createForm?.()?.name,
        fields: {},
        revision_id: created.revision_id,
        created_at: "",
        updated_at: "",
      };
    }
    const form = props.createForm?.();
    if (!form) return null;
    return {
      id: "__new__",
      form: form.name,
      fields: {},
      revision_id: `draft:${form.name}`,
      created_at: "",
      updated_at: "",
    };
  });
  const entry = createMemo(() =>
    createdEntry() || isCreateMode() ? draftEntry() : remoteEntry()
  );
  const entryLoading = createMemo(() =>
    isCreateMode() ? false : remoteEntry.loading
  );

  const currentForm = createMemo(() => {
    const formName = entry()?.form?.trim();
    if (!formName) return null;
    const availableForms = props.forms?.() ?? [];
    return (
      availableForms.find((candidate) => candidate.name === formName) ?? null
    );
  });

  createEffect(() => {
    const spaceId = props.spaceId();
    const form = currentForm() ?? props.createForm?.();
    const originEntryId = props.entryId?.() ?? null;
    if (!spaceId || !form?.id) return;
    let cancelled = false;
    void authApi.getSession().then((session) => {
      if (cancelled || !session.account?.account_id) return;
      const journal = findToolPackagePublishJournal(
        session.account.account_id,
        spaceId,
        originEntryId,
      );
      if (cancelled || !journal) return;
      setPendingToolPublish(journal);
    }).catch(() => undefined);
    onCleanup(() => cancelled = true);
  });

  const currentPackageDraftKey = createMemo(() => {
    const form = currentForm() ?? props.createForm?.();
    if (
      !form ||
      !toolPackageField(form)
    ) return undefined;
    return JSON.stringify([
      props.spaceId(),
      createdEntry()?.id ?? props.entryId?.() ?? "__new__",
      form.id ?? form.name,
      form.version,
    ]);
  });

  createEffect(() => {
    const nextKey = currentPackageDraftKey();
    const previousKey = activeToolPackageDraftKey();
    const form = currentForm() ?? props.createForm?.();
    if (!nextKey) {
      if (previousKey) {
        toolPackageDrafts.set(previousKey, {
          files: new Map(toolPackageFiles()),
          entrypoint: toolPackageEntrypoint(),
          dirty: toolPackageWorkDirty(),
        });
        setActiveToolPackageDraftKey(undefined);
        setToolPackageGeneration((version) => version + 1);
      }
      return;
    }
    const initialTransfer = props.initialToolPackageWork;
    const initialTransferIdentity = initialTransfer
      ? JSON.stringify([
        initialTransfer.spaceId,
        initialTransfer.form.id,
        initialTransfer.form.name,
        initialTransfer.form.version,
      ])
      : undefined;
    const matchesInitialTransfer = !!initialTransfer && !!form &&
      initialTransfer.spaceId === props.spaceId() &&
      initialTransfer.form.id === form.id &&
      initialTransfer.form.name === form.name &&
      initialTransfer.form.version === form.version;
    if (
      isCreateMode() && initialTransfer &&
      matchesInitialTransfer &&
      initialTransferIdentity !== installedInitialToolWorkIdentity
    ) {
      if (previousKey && previousKey !== nextKey) {
        toolPackageDrafts.set(previousKey, {
          files: new Map(toolPackageFiles()),
          entrypoint: toolPackageEntrypoint(),
          dirty: toolPackageWorkDirty(),
        });
      }
      if (previousKey !== nextKey) setActiveToolPackageDraftKey(nextKey);
      const files = new Map(
        [...initialTransfer.files].map(([path, bytes]) => [
          path,
          bytes.slice(),
        ]),
      );
      const entrypoint = initialTransfer.entrypoint;
      installedInitialToolWorkIdentity = initialTransferIdentity;
      setToolPackageFiles(files);
      setToolPackageEntrypoint(entrypoint);
      setToolPackageWorkDirty(true);
      setHasUserEdited(true);
      setIsDirty(true);
      toolPackageDrafts.set(nextKey, { files, entrypoint, dirty: true });
      setToolPackageGeneration((version) => version + 1);
      persistCreateDraft();
      return;
    }
    if (nextKey === previousKey) return;
    if (previousKey) {
      toolPackageDrafts.set(previousKey, {
        files: new Map(toolPackageFiles()),
        entrypoint: toolPackageEntrypoint(),
        dirty: toolPackageWorkDirty(),
      });
    }
    setActiveToolPackageDraftKey(nextKey);
    let existing = toolPackageDrafts.get(nextKey);
    if (!existing && previousKey) {
      const previous = JSON.parse(previousKey) as unknown[];
      const next = JSON.parse(nextKey) as unknown[];
      if (
        previous[0] === next[0] && previous[1] === "__new__" &&
        previous[2] === next[2] && previous[3] === next[3] &&
        typeof next[1] === "string" && next[1] !== "__new__"
      ) {
        existing = toolPackageDrafts.get(previousKey);
        if (existing) toolPackageDrafts.set(nextKey, existing);
      }
    }
    if (existing) {
      setToolPackageFiles(new Map(existing.files));
      setToolPackageEntrypoint(existing.entrypoint);
      setToolPackageWorkDirty(existing.dirty);
    } else if (isCreateMode()) {
      const files = new Map([
        [
          "runtime/index.html",
          new TextEncoder().encode('<meta name="ugoite-api" content="1">'),
        ],
      ]);
      setToolPackageFiles(files);
      setToolPackageEntrypoint("runtime/index.html");
      setToolPackageWorkDirty(false);
      toolPackageDrafts.set(nextKey, {
        files,
        entrypoint: "runtime/index.html",
        dirty: false,
      });
    } else {
      setToolPackageFiles(new Map());
      setToolPackageEntrypoint("");
      setToolPackageWorkDirty(false);
    }
    setToolPackageGeneration((version) => version + 1);
  });

  const saveToolPackageDraftState = (
    files: ReadonlyMap<string, Uint8Array>,
    entrypoint: string,
    dirty = toolPackageWorkDirty(),
  ) => {
    const activeDraftKey = activeToolPackageDraftKey();
    if (!activeDraftKey) return;
    toolPackageDrafts.set(activeDraftKey, {
      files: new Map(files),
      entrypoint,
      dirty,
    });
  };

  const toolWorkBindingKey = createMemo(() => {
    const form = currentForm() ?? props.createForm?.();
    if (!spaceShell || !form) return undefined;
    const packageDraftKey = currentPackageDraftKey();
    if (!packageDraftKey || activeToolPackageDraftKey() !== packageDraftKey) {
      return undefined;
    }
    const packageField = toolPackageField(form);
    if (!packageField) return undefined;
    const baseRevisionId = currentRevisionId() || remoteEntry()?.revision_id ||
      "";
    if (
      !isCreateMode() &&
      (!baseRevisionId || !remoteEntry() ||
        remoteEntry()!.id !== (props.entryId?.() ?? "") ||
        lastLoadedEntryId() !== (props.entryId?.() ?? "") ||
        lastLoadedResourceRevisionId() !== remoteEntry()!.revision_id ||
        toolRevision()?.revision_id !== baseRevisionId ||
        (!toolPackageWorkDirty() &&
          (toolPackageLoadedRevision() !== baseRevisionId ||
            toolPackageLoadError())))
    ) return undefined;
    return JSON.stringify({
      spaceId: props.spaceId(),
      entryId: createdEntry()?.id ?? props.entryId?.() ?? "__new__",
      baseRevisionId,
      formId: form.id ?? form.name,
      formVersion: form.version,
      packageFieldName: packageField[0],
    });
  });

  createEffect(() => {
    const identity = toolWorkBindingKey();
    if (!identity || !spaceShell) return;
    const coordinates = JSON.parse(identity) as {
      spaceId: string;
      entryId: string;
      baseRevisionId: string;
      formId: string;
      formVersion: number;
      packageFieldName: string;
    };
    let attached = true;
    const binding: KonaseToolWork = {
      spaceId: coordinates.spaceId,
      snapshot: () => {
        if (
          !attached || activeToolWorkBinding !== binding ||
          activeToolWorkIdentity !== identity ||
          toolWorkBindingKey() !== identity
        ) return undefined;
        return {
          version: toolPackageGeneration(),
          files: new Map(toolPackageFiles()),
        };
      },
      replaceFiles: (expectedVersion, files) => {
        if (
          !attached || activeToolWorkBinding !== binding ||
          activeToolWorkIdentity !== identity ||
          toolWorkBindingKey() !== identity ||
          toolPackageGeneration() !== expectedVersion || isSaving()
        ) return false;
        const nextFiles = new Map(files);
        setToolPackageFiles(nextFiles);
        setToolPackageWorkDirty(true);
        const currentEntrypoint = toolPackageEntrypoint();
        const nextEntrypoint = nextFiles.has(currentEntrypoint)
          ? currentEntrypoint
          : nextFiles.has("runtime/index.html")
          ? "runtime/index.html"
          : [...nextFiles.keys()].filter((path) =>
            path.startsWith("runtime/") && path.toLowerCase().endsWith(".html")
          ).sort()[0] ?? "";
        setToolPackageEntrypoint(nextEntrypoint);
        saveToolPackageDraftState(nextFiles, nextEntrypoint, true);
        setToolPackageGeneration((version) => version + 1);
        setHasUserEdited(true);
        setIsDirty(true);
        setConflictMessage(null);
        setValidationError(null);
        setInvalidFields([]);
        clearSaveNotice();
        persistCreateDraft();
        return true;
      },
    };
    activeToolWorkBinding = binding;
    activeToolWorkIdentity = identity;
    const detach = spaceShell.bindToolWork(binding);
    onCleanup(() => {
      attached = false;
      if (activeToolWorkBinding === binding) {
        activeToolWorkBinding = undefined;
        activeToolWorkIdentity = undefined;
      }
      detach();
    });
  });

  createEffect(() => {
    const generation = assetEditorGeneration();
    for (const state of assetFieldStates.values()) {
      state.resetForGeneration(generation);
    }
  });

  onCleanup(() => {
    clearSaveNotice();
    persistCreateDraft();
    for (const state of assetFieldStates.values()) state.dispose();
  });

  const currentDraftState = (): CreateEntryDraftState | null => {
    const formName = currentForm()?.name ?? props.createForm?.()?.name ?? "";
    if (!formName) return null;
    return {
      fields: draftFields(),
      tags: draftTags(),
      pendingTag: tagInput(),
      assetFields: Object.fromEntries(
        Object.entries(draftFields()).filter(([name]) => name.startsWith("__")),
      ),
      dirty: (isDirty() && hasUserEdited()) || tagInput().length > 0,
    };
  };

  function persistCreateDraft(): void {
    if (!isAuthoringSession()) return;
    const formName = props.createForm?.()?.name ?? "";
    const state = currentDraftState();
    if (formName && state) draftSession.save(formName, state);
  }

  const clearCreateDraft = () => {
    clearCreateEntryDraftSession(draftSessionKey());
  };
  // Signal the router guard synchronously for the confirmed create redirect.
  // Reactive state settles at the same time as navigation, so this one-shot
  // guard lets the internal transition through even before the draft signals
  // have flushed.
  let allowConfirmedCreateNavigation = false;
  const navigateAfterConfirmedCreate = (
    result: { id: string; revision_id: string },
  ) => {
    if (!props.onCreated) return;
    allowConfirmedCreateNavigation = true;
    try {
      props.onCreated(result);
    } finally {
      allowConfirmedCreateNavigation = false;
    }
  };

  // The router guard covers SPA navigation. The browser event covers closing,
  // reload, and navigation to a non-SPA destination.
  useBeforeLeave?.((event) => {
    if (allowConfirmedCreateNavigation) return;
    persistCreateDraft();
    if (!shouldProtectUnsavedWork()) return;
    if (event.defaultPrevented) return;
    if (isSaving()) {
      event.preventDefault();
      return;
    }
    if (!hasUnsavedEditorWork()) return;
    event.preventDefault();
    if (leaveConfirmOpen()) return;
    pendingLeaveRetry = () => event.retry(true);
    setLeaveConfirmOpen(true);
  });

  const confirmLeave = () => {
    if (isAuthoringSession()) clearCreateDraft();
    setLeaveConfirmOpen(false);
    const retry = pendingLeaveRetry;
    pendingLeaveRetry = null;
    retry?.();
  };

  const cancelLeave = () => {
    pendingLeaveRetry = null;
    setLeaveConfirmOpen(false);
  };

  createEffect(() => {
    if (typeof window === "undefined" || !shouldProtectUnsavedWork()) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      persistCreateDraft();
      if (!hasUnsavedEditorWork() && !isSaving()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    onCleanup(() =>
      window.removeEventListener("beforeunload", handleBeforeUnload)
    );
  });
  const formWorkspaceHref = createMemo(() => {
    const formName = entry()?.form?.trim();
    return formName
      ? spaceFormEntriesPath(props.spaceId(), formName)
      : spaceFormsPath(props.spaceId());
  });

  const requiredFieldErrorId = (fieldId: string) => `${fieldId}-required`;

  const focusFirstMissingRequiredField = () => {
    if (typeof document === "undefined") return;
    // Rust diagnostics drive aria-invalid; focus the first invalid field.
    document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  };

  const showRustValidationFailure = (
    title: string,
    items: string[],
    fields: string[],
  ) => {
    setConflictMessage(null);
    setServerRevisionId(null);
    setLatestEntry(null);
    setShowLatest(false);
    setInvalidFields(fields);
    setValidationError({ title, items });
    if (fields.length > 0) {
      focusFirstMissingRequiredField();
    } else if (typeof document !== "undefined") {
      // No field to focus (e.g. pending uploads): focus the summary alert.
      queueMicrotask(() => {
        document.querySelector<HTMLElement>("#entry-detail-validation")
          ?.focus();
      });
    }
  };

  const fieldValue = (fieldName: string): string =>
    draftValueToDisplayString(draftFields()[fieldName]);

  const persistedFieldValue = (fieldName: string) =>
    entry()?.fields?.[fieldName] ?? "";

  // Shared EntryFields descriptors: all Form fields share one
  // spacing contract. Structure only, memoized per form so row identities
  // stay stable across keystrokes (values flow through live bindings, never
  // snapshots); a new form still rebuilds rows for its own fields.
  const entryFieldDescriptors = createMemo((): EntryFieldDescriptor[] => {
    const form = currentForm() ?? props.createForm?.();
    if (!form) return [];
    const packageFieldName = toolPackageField(form)?.[0];
    return Object.entries(form.fields || {}).filter(([fieldName]) =>
      fieldName !== packageFieldName
    ).map(
      ([fieldName, fieldDef], index) => ({
        name: fieldName,
        type: fieldDef.type,
        targetForm: fieldDef.target_form,
        required: isActiveRequiredField(fieldDef),
        fieldId: createEntryFieldInputId(fieldName, index),
      }),
    );
  });

  const toolPackageFieldDefinition = createMemo(() => {
    const form = currentForm() ?? props.createForm?.();
    return form ? toolPackageField(form) : null;
  });

  createEffect(() => {
    const loadedEntry = entry();
    if (!loadedEntry) return;
    // A create that completed while the author kept typing is already bound
    // to the durable identity. Hydrating the synthetic entry here would make
    // the unsaved post-request Work look saved.
    if (createdEntry()) return;
    if (
      loadedEntry.id === lastLoadedEntryId() &&
      loadedEntry.revision_id === lastLoadedResourceRevisionId()
    ) {
      return;
    }
    const entryId = loadedEntry.id;
    const revisionId = loadedEntry.revision_id;
    const saved = isCreateMode()
      ? draftSession.restore(loadedEntry.form ?? "")
      : undefined;
    const draft = saved ? { fields: saved.fields } : {
      fields: loadedEntry.fields ?? {},
    };
    const tags = saved?.tags ?? loadedEntry.tags ?? [];
    if (
      loadedEntry.id !== lastLoadedEntryId() ||
      loadedEntry.form !== lastLoadedFormName()
    ) setTagInput(saved?.pendingTag ?? "");
    setLastLoadedEntryId(entryId);
    setLastLoadedFormName(loadedEntry.form ?? null);
    setLastLoadedResourceRevisionId(revisionId);
    setCurrentRevisionId(
      createdEntry()?.revision_id ?? (isCreateMode() ? null : revisionId),
    );
    setAssetEditorGeneration((generation) => generation + 1);
    setDraftFields(draft.fields);
    setDraftTags(tags);
    setHasUserEdited(saved?.dirty ?? false);
    setIsDirty(isCreateMode() ? true : false);
    setConflictMessage(null);
    setServerRevisionId(null);
    setLatestEntry(null);
    setShowLatest(false);
    setValidationError(null);
    setInvalidFields([]);
  });

  const handleFieldChange = (fieldName: string, value: unknown) => {
    setHasUserEdited(true);
    const next = { ...draftFields(), [fieldName]: value };
    setDraftFields(next);
    setIsDirty(true);
    setConflictMessage(null);
    setValidationError(null);
    setInvalidFields([]);
    clearSaveNotice();
    persistCreateDraft();
  };

  const handleTagsChange = (nextTags: string[]) => {
    setDraftTags(nextTags);
    setHasUserEdited(true);
    setIsDirty(true);
    setConflictMessage(null);
    setValidationError(null);
    setInvalidFields([]);
    clearSaveNotice();
    persistCreateDraft();
  };

  let tagInputRef: HTMLInputElement | undefined;
  const addTag = () => {
    const value = tagInput();
    if (value.length === 0) return;
    handleTagsChange([...draftTags(), value]);
    setTagInput("");
    queueMicrotask(() => tagInputRef?.focus());
  };

  let tagListRef: HTMLDivElement | undefined;
  const removeTag = (index: number) => {
    handleTagsChange(draftTags().filter((_, tagIndex) => tagIndex !== index));
    queueMicrotask(() => {
      const nextIndex = Math.min(index, draftTags().length - 1);
      if (nextIndex >= 0) {
        tagListRef?.querySelectorAll<HTMLButtonElement>(
          ".ui-entry-tag__remove",
        )[nextIndex]?.focus();
      } else {
        tagInputRef?.focus();
      }
    });
  };

  const assetFieldState = (fieldName: string, multiple: boolean) => {
    const formName = currentForm()?.name ?? props.createForm?.()?.name ?? "";
    const key = `${formName}\u0000${fieldName}`;
    let state = assetFieldStates.get(key);
    if (!state) {
      state = createAssetFieldState();
      assetFieldStates.set(key, state);
    }
    // The binding belongs to the Entry draft, not either conditionally
    // mounted AssetField view. Upload completion therefore always resolves
    // against the latest Markdown draft.
    state.bindDraft({
      multiple,
      getValue: () => draftFields()[fieldName],
      setValue: (value) => handleFieldChange(fieldName, value),
    });
    return state;
  };

  const validateAssetFields = async (): Promise<string[]> => {
    // Asset type/coercion/duplicate/required decisions belong to the shared
    // Rust boundary (`entry.validate_draft` + server mutation). TypeScript
    // only blocks on upload state, which Rust cannot observe.
    const hasPendingUpload = Array.from(assetFieldStates.values()).some(
      (state) => state.pendingUploads().length > 0,
    );
    if (hasPendingUpload) {
      return [t("entryDetail.validation.assetUploadPending")];
    }
    return [];
  };

  type SaveContext =
    | {
      ok: true;
      wsId: string;
      create: boolean;
      entryId?: string;
      revisionId?: string;
    }
    | { ok: false; reason: string };

  const resolveSaveContext = (): SaveContext => {
    const wsId = props.spaceId();
    const entryId = createdEntry()?.id ?? props.entryId?.() ?? "";
    if (isCreateMode()) {
      if (!wsId) {
        return { ok: false, reason: t("entryDetail.savePrerequisite") };
      }
      return { ok: true, wsId, create: true };
    }
    /* v8 ignore start */
    const revisionId = currentRevisionId() || createdEntry()?.revision_id ||
      entry()?.revision_id;
    if (!wsId || !entryId || !revisionId) {
      return {
        ok: false,
        reason: t("entryDetail.savePrerequisite"),
      };
    }
    /* v8 ignore stop */
    return { ok: true, wsId, entryId, revisionId, create: false };
  };

  const handleSaveError = (error: unknown) => {
    if (error instanceof ToolPackagePublishPendingError) {
      setPendingToolPublish(error.journal);
      setConflictMessage(t("toolPackage.publishPending"));
      return;
    }
    if (error instanceof ToolPackagePublishRejectedError) {
      try {
        clearToolPackagePublishJournal(error.journal);
      } catch {
        // A stale journal still points to a terminal rejected attempt.
      }
      setPendingToolPublish(undefined);
      setPendingToolWorkGeneration(undefined);
      setConflictMessage(t("toolPackage.publishRejected"));
      return;
    }
    const parsed = parseEntryValidationError(error);
    if (parsed) {
      showRustValidationFailure(parsed.title, parsed.items, parsed.fields);
      return;
    } else if (error instanceof RevisionConflictError) {
      // The user draft stays exactly as typed: only the recovery state is
      // recorded. Re-save runs explicitly after the author reviews.
      setServerRevisionId(
        typeof error.currentRevisionId === "string" &&
          error.currentRevisionId.trim()
          ? error.currentRevisionId
          : null,
      );
      setLatestEntry(null);
      setShowLatest(false);
      // The API conflict detail can contain the stable server revision ID.
      // Keep this primary alert human-readable and leave the identifier in
      // state only for the explicit adopt action.
      setConflictMessage(t("errors.code.revisionConflict"));
    } else {
      setConflictMessage(
        formatUserFacingError(error, "entryDetail.saveFailed", "entry.update"),
      );
    }
  };

  const handleSave = async () => {
    if (isSaving()) return;
    const context = resolveSaveContext();
    /* v8 ignore start */
    if (!context.ok) {
      setConflictMessage(context.reason);
      return;
    }
    /* v8 ignore stop */

    // Freeze the request before validation/WASM/hash awaits. Tool files are
    // copied too, so later edits cannot mutate the bytes being published.
    const formDef = currentForm() ?? props.createForm?.();
    const formName = formDef?.name;
    const requestDraftFields = clonePreservingExactIntegers(draftFields());
    const requestTags = [...draftTags()];
    const requestToolFiles = new Map(
      [...toolPackageFiles()].map(([path, bytes]) => [path, bytes.slice()]),
    );
    const requestToolEntrypoint = toolPackageEntrypoint();
    const requestToolWorkGeneration = toolPackageGeneration();
    const requestToolWorkDirty = toolPackageWorkDirty();
    const requestSavedPackage = savedPackageSnapshot();
    const requestSavedToolRoot = savedToolPackage()?.rootDigest;
    const pendingWorkGeneration = pendingToolWorkGeneration();
    const requestExtraAttributes = {
      ...(toolRevision()?.extra_attributes ?? remoteEntry()?.extra_attributes ??
        {}),
    };
    const routeIdentity = () =>
      JSON.stringify([
        props.spaceId(),
        props.entryId?.() ?? null,
        createdEntry()?.id ?? null,
      ]);
    const saveIdentity = () =>
      JSON.stringify([
        ...JSON.parse(routeIdentity()),
        (currentForm() ?? props.createForm?.())?.id ?? null,
        (currentForm() ?? props.createForm?.())?.version ?? null,
      ]);
    const capturedRouteIdentity = routeIdentity();
    const capturedSaveIdentity = saveIdentity();

    // Lock before asynchronous reconciliation so repeated clicks cannot start
    // a second Change while the earlier exact receipt is still unresolved.
    setIsSaving(true);
    clearSaveNotice();
    const packageFields = formDef?.tool_package_profile === 1
      ? Object.entries(formDef.fields).filter(([, field]) =>
        field.semantic_role === TOOL_PACKAGE_SEMANTIC_ROLE
      )
      : [];
    let accountId: string | undefined;
    let publishJournal = pendingToolPublish();
    if (publishJournal || packageFields.length > 0) {
      try {
        const session = await authApi.getSession();
        accountId = session.account?.account_id;
        if (!accountId) throw new Error(t("toolPackage.publishSessionMissing"));
        if (publishJournal?.accountId !== accountId) publishJournal = undefined;
        publishJournal ??= findToolPackagePublishJournal(
          accountId,
          context.wsId,
          props.entryId?.() ?? null,
        );
        if (publishJournal) {
          setPendingToolPublish(publishJournal);
          try {
            const result = await reconcileToolPackagePublish(publishJournal);
            if (routeIdentity() !== capturedRouteIdentity) {
              setIsSaving(false);
              return;
            }
            const liveForm = currentForm() ?? props.createForm?.();
            const field = liveForm?.fields[publishJournal.packageFieldName];
            const samePackageForm = liveForm?.tool_package_profile === 1 &&
              liveForm.id === publishJournal.formId &&
              liveForm.version === publishJournal.formVersion &&
              field?.semantic_role === TOOL_PACKAGE_SEMANTIC_ROLE;
            const noEditsDuringReconcile = JSON.stringify(draftFields()) ===
                JSON.stringify(requestDraftFields) &&
              JSON.stringify(draftTags()) === JSON.stringify(requestTags) &&
              toolPackageGeneration() === requestToolWorkGeneration;
            const recoveredCleanDraft = samePackageForm &&
              noEditsDuringReconcile && pendingWorkGeneration === undefined &&
              !hasUserEdited() && !toolPackageWorkDirty();
            if (recoveredCleanDraft) {
              setDraftFields(result.fields ?? requestDraftFields);
              setDraftTags(result.tags ?? requestTags);
              setHasUserEdited(false);
            } else if (
              samePackageForm && pendingWorkGeneration !== undefined &&
              toolPackageGeneration() === pendingWorkGeneration
            ) {
              setDraftFields((current) => ({
                ...current,
                [publishJournal!.packageFieldName]: publishJournal!.rootDigest,
              }));
            }
            if (context.create) setCreatedEntry(result);
            setCurrentRevisionId(result.revision_id);
            setServerRevisionId(null);
            setLatestEntry(null);
            setShowLatest(false);
            const packageWorkUnchanged = samePackageForm &&
              (recoveredCleanDraft || (
                pendingWorkGeneration !== undefined &&
                toolPackageGeneration() === pendingWorkGeneration
              ));
            if (packageWorkUnchanged) {
              setToolPackageWorkDirty(false);
              saveToolPackageDraftState(
                toolPackageFiles(),
                toolPackageEntrypoint(),
                false,
              );
            }
            const liveFields = liveForm
              ? toTransportFields(liveForm, draftFields())
              : draftFields();
            const unchanged = samePackageForm &&
              JSON.stringify(liveFields) ===
                JSON.stringify(result.fields ?? {}) &&
              JSON.stringify(draftTags()) ===
                JSON.stringify(result.tags ?? requestTags) &&
              packageWorkUnchanged;
            setIsDirty(!unchanged);
            clearToolPackagePublishJournal(publishJournal);
            if (pendingToolPublish()?.attemptId === publishJournal.attemptId) {
              setPendingToolPublish(undefined);
              setPendingToolWorkGeneration(undefined);
            }
            if (context.create && !unchanged) {
              setHasUserEdited(true);
              persistCreateDraft();
            }
            if (unchanged) {
              flashSaveNotice(t("entryDetail.saved"));
              if (context.create) {
                setDraftSessionFinished(true);
                clearCreateDraft();
                // The route transition is part of the confirmed create. Release
                // the save guard before invoking it so useBeforeLeave does not
                // mistake this internal redirect for a user leaving mid-save.
                setIsSaving(false);
                navigateAfterConfirmedCreate(result);
              }
            }
            props.onAfterSave?.();
          } catch (error) {
            if (
              routeIdentity() === capturedRouteIdentity &&
              saveIdentity() === capturedSaveIdentity
            ) {
              handleSaveError(error);
            }
          }
          setIsSaving(false);
          return;
        } else if (pendingToolPublish()) {
          setPendingToolPublish(undefined);
          setPendingToolWorkGeneration(undefined);
        }
      } catch (error) {
        if (publishJournal || pendingToolPublish()) {
          if (
            routeIdentity() === capturedRouteIdentity &&
            saveIdentity() === capturedSaveIdentity
          ) {
            handleSaveError(error);
          }
          setIsSaving(false);
          return;
        }
        if (packageFields.length > 0) {
          if (
            routeIdentity() === capturedRouteIdentity &&
            saveIdentity() === capturedSaveIdentity
          ) {
            setConflictMessage(formatUserFacingError(
              error,
              "entryDetail.saveFailed",
              "tool.packages.publish.status",
            ));
          }
          setIsSaving(false);
          return;
        }
      }
    }
    const assetIssues = await validateAssetFields();
    if (
      routeIdentity() !== capturedRouteIdentity ||
      saveIdentity() !== capturedSaveIdentity
    ) {
      setIsSaving(false);
      return;
    }
    if (assetIssues.length > 0) {
      setIsSaving(false);
      showRustValidationFailure(
        t("entryDetail.validation.title"),
        assetIssues,
        [],
      );
      return;
    }
    if (!formDef || !formName) {
      setIsSaving(false);
      setConflictMessage(t("entryDetail.savePrerequisite"));
      return;
    }
    if (saveIdentity() !== capturedSaveIdentity) {
      setIsSaving(false);
      return;
    }
    const fields: Record<string, unknown> = toTransportFields(
      formDef,
      requestDraftFields,
    );

    let packageWork: BuiltToolPackageWork | undefined;
    let packageFieldName: string | undefined;
    if (packageFields.length > 0) {
      if (packageFields.length !== 1 || !formDef.id) {
        setIsSaving(false);
        setConflictMessage(t("entryDetail.savePrerequisite"));
        return;
      }
      if (
        !isCreateMode() && requestSavedToolRoot && !requestToolWorkDirty &&
        (toolPackageLoadError() ||
          toolPackageLoadedRevision() !== toolRevision()?.revision_id)
      ) {
        setIsSaving(false);
        setConflictMessage(t("entryDetail.loadFailed"));
        return;
      }
      packageFieldName = packageFields[0][0];
      try {
        const exactSavedWork = requestSavedPackage?.packageWork;
        packageWork = !requestToolWorkDirty && exactSavedWork &&
            exactSavedWork.rootDigest === requestSavedToolRoot
          ? exactSavedWork
          : await buildToolPackageWork(
            requestToolFiles,
            requestToolEntrypoint.replace(/^runtime\//, ""),
          );
        fields[packageFieldName] = packageWork.rootDigest;
      } catch (error) {
        setIsSaving(false);
        if (
          routeIdentity() === capturedRouteIdentity &&
          saveIdentity() === capturedSaveIdentity
        ) {
          setConflictMessage(formatUserFacingError(
            error,
            "entryDetail.saveFailed",
            "entry.update",
          ));
        }
        return;
      }
    }

    if (saveIdentity() !== capturedSaveIdentity) {
      setIsSaving(false);
      return;
    }
    if (packageWork && toolPackageGeneration() !== requestToolWorkGeneration) {
      setIsSaving(false);
      setConflictMessage(t("toolPackage.previewStale"));
      return;
    }

    // Pre-save Rust validation: same classification as the server mutation.
    // On conflict the Rust result wins over any TypeScript hint. Bridge
    // failures must never leave the save lock stuck.
    let precheck;
    try {
      precheck = await validateEntryDraftViaWasm(formDef, {
        tags: requestTags,
        fields,
      }, props.forms?.() ?? []);
    } catch (error) {
      setIsSaving(false);
      if (
        routeIdentity() === capturedRouteIdentity &&
        saveIdentity() === capturedSaveIdentity
      ) {
        showRustValidationFailure(
          t("entryDetail.saveFailed"),
          [formatUserFacingError(
            error,
            "entryDetail.saveFailed",
            "entry.create",
          )],
          [],
        );
      }
      return;
    }
    if (
      routeIdentity() !== capturedRouteIdentity ||
      saveIdentity() !== capturedSaveIdentity
    ) {
      setIsSaving(false);
      return;
    }
    if (!precheck.ok) {
      setIsSaving(false);
      const parsed = parseEntryValidationError(precheck.error);
      if (parsed) {
        showRustValidationFailure(parsed.title, parsed.items, parsed.fields);
      } else {
        showRustValidationFailure(
          t("entryDetail.validationFailed"),
          [precheck.message],
          precheck.invalidFields,
        );
      }
      return;
    }

    if (saveIdentity() !== capturedSaveIdentity) {
      setIsSaving(false);
      return;
    }

    setConflictMessage(null);
    setValidationError(null);
    setInvalidFields([]);
    // This is the exact request-start snapshot. Any edits after this point
    // remain Work and must not trigger a route transition on create.
    const requestSnapshot = {
      fields: JSON.stringify(fields),
      tags: JSON.stringify(requestTags),
    };
    const currentSnapshot = () => ({
      fields: JSON.stringify(
        formDef ? toTransportFields(formDef, draftFields()) : fields,
      ),
      tags: JSON.stringify(draftTags()),
    });
    let newlyPreparedJournal: ToolPackagePublishJournal | undefined;
    let mutationConfirmed = false;
    try {
      const result = packageWork && packageFieldName
        ? await publishToolPackage({
          spaceId: context.wsId,
          formId: formDef.id!,
          formVersion: formDef.version,
          packageFieldName,
          ...(context.create ? {} : {
            entryId: context.entryId!,
            parentRevisionId: context.revisionId!,
            reuseFrom: [{
              entryId: context.entryId!,
              revisionId: context.revisionId!,
            }],
          }),
          fields,
          tags: requestTags,
          extraAttributes: requestExtraAttributes,
          packageWork,
        }, {
          accountId: accountId!,
          originEntryId: props.entryId?.() ?? null,
          beforeFinalize: (journal) => {
            saveToolPackagePublishJournal(journal);
            newlyPreparedJournal = journal;
            setPendingToolPublish(journal);
            setPendingToolWorkGeneration(requestToolWorkGeneration);
          },
        })
        : context.create
        ? await entryApi.create(context.wsId, {
          form: formName,
          tags: requestTags,
          fields,
        })
        : await entryApi.update(context.wsId, context.entryId!, {
          form: formName,
          tags: requestTags,
          fields,
          parent_revision_id: context.revisionId!,
        });
      mutationConfirmed = true;
      if (
        routeIdentity() !== capturedRouteIdentity ||
        saveIdentity() !== capturedSaveIdentity
      ) return;
      const committedFields = fields;
      const committedJournal = newlyPreparedJournal;
      const committedPackageRoot = packageFieldName &&
          typeof committedFields[packageFieldName] === "string"
        ? committedFields[packageFieldName] as string
        : committedJournal?.rootDigest ?? packageWork?.rootDigest;
      const packageWorkUnchanged = !packageFieldName ||
        (packageWork
          ? toolPackageGeneration() === requestToolWorkGeneration
          : pendingWorkGeneration !== undefined &&
            toolPackageGeneration() === pendingWorkGeneration);
      if (committedPackageRoot && packageFieldName) {
        if (committedPackageRoot !== savedToolPackage()?.rootDigest) {
          setSavedPackageSnapshot(undefined);
        }
        setDraftFields((current) => ({
          ...current,
          [packageFieldName]: committedPackageRoot,
        }));
        if (packageWorkUnchanged) {
          setToolPackageWorkDirty(false);
          saveToolPackageDraftState(
            toolPackageFiles(),
            toolPackageEntrypoint(),
            false,
          );
        }
      }
      setCurrentRevisionId(result.revision_id);
      setServerRevisionId(null);
      setLatestEntry(null);
      setShowLatest(false);
      const unchanged = JSON.stringify(currentSnapshot()) ===
          JSON.stringify(requestSnapshot) &&
        packageWorkUnchanged;
      setIsDirty(!unchanged);
      if (committedJournal) {
        try {
          clearToolPackagePublishJournal(committedJournal);
        } catch {
          // Keeping the receipt journal is safe; the next editor can reconcile
          // the exact Change again without creating another Entry.
        }
        setPendingToolPublish(undefined);
        setPendingToolWorkGeneration(undefined);
      }
      if (!context.create && unchanged) {
        // Transient confirmation only: neither view keeps a permanent
        // saved chip. The create flow announces through the same toast.
        flashSaveNotice(t("entryDetail.saved"));
      }
      if (
        context.create &&
        (!unchanged || tagInput().length > 0)
      ) {
        // Bind the durable identity without replacing the active draft. The
        // next save is an optimistic update against this revision.
        setCreatedEntry(result);
        setHasUserEdited(!unchanged);
        persistCreateDraft();
      }
      if (!context.create && createdEntry() && unchanged) {
        clearCreateDraft();
        setDraftSessionFinished(true);
        navigateAfterConfirmedCreate(result);
      }
      props.onAfterSave?.();
      if (
        context.create && unchanged && tagInput().length === 0
      ) {
        setDraftSessionFinished(true);
        clearCreateDraft();
        // The route transition is part of the confirmed create. Release the
        // save guard before invoking it so useBeforeLeave allows the redirect.
        setIsSaving(false);
        navigateAfterConfirmedCreate(result);
      }
    } catch (error) {
      if (mutationConfirmed) {
        // Refresh/navigation callbacks happen after the server confirmed the
        // write. Their failure must not turn a saved result into "unknown".
        flashSaveNotice(t("entryDetail.saved"));
      } else {
        handleSaveError(error);
      }
    } finally {
      setIsSaving(false);
    }
  };

  const previewToolWork = async () => {
    const generation = toolPackageGeneration();
    const files = new Map(toolPackageFiles());
    try {
      const packageWork = await buildToolPackageWork(
        files,
        toolPackageEntrypoint().replace(/^runtime\//, ""),
      );
      if (generation !== toolPackageGeneration()) {
        throw new Error(t("toolPackage.previewStale"));
      }
      const entrypointPath = toolPackagePathForEntrypoint(packageWork.config);
      const entrypointBytes = files.get(entrypointPath);
      if (!entrypointBytes) throw new TypeError("Tool entrypoint is missing");
      const runtimeFiles = new Map(
        [...files].filter(([path]) => path.startsWith("runtime/")),
      );
      const preview: ToolPackageRuntimeInput = {
        entrypointPath,
        entrypointHtml: new TextDecoder("utf-8", { fatal: true }).decode(
          entrypointBytes,
        ),
        runtimeFiles,
      };
      parseToolPackageDocument(
        preview.entrypointPath,
        preview.entrypointHtml,
        preview.runtimeFiles,
      );
      setWorkPreviewInput(preview);
      setWorkPreviewOpen(true);
    } catch (error) {
      setConflictMessage(formatUserFacingError(
        error,
        "toolPackage.previewFailed",
      ));
    }
  };

  let entryEditorRoot: HTMLDivElement | undefined;
  const handleSaveShortcut = (event: KeyboardEvent) => {
    const matchesSaveShortcut = (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "s";
    if (!matchesSaveShortcut || event.defaultPrevented) return;

    if (
      event.target instanceof Element &&
      event.target.closest('[role="dialog"][aria-modal="true"]')
    ) {
      event.preventDefault();
      return;
    }
    if (
      !(event.target instanceof Node) ||
      !entryEditorRoot?.contains(event.target)
    ) return;

    event.preventDefault();
    if (saveReady()) void handleSave();
  };

  if (typeof document !== "undefined") {
    document.addEventListener("keydown", handleSaveShortcut);
    onCleanup(() =>
      document.removeEventListener("keydown", handleSaveShortcut)
    );
  }

  const openDeleteConfirm = () => {
    if (isDeleting()) return;
    setDeleteError(null);
    setDeleteConfirmOpen(true);
  };

  const closeDeleteConfirm = () => {
    if (isDeleting()) return;
    setDeleteConfirmOpen(false);
  };

  const handleDelete = async () => {
    const wsId = props.spaceId();
    const entryId = props.entryId?.() ?? "";
    /* v8 ignore start */
    if (!wsId || !entryId || isDeleting()) return;
    /* v8 ignore stop */

    setIsDeleting(true);
    setDeleteError(null);
    try {
      await entryApi.delete(wsId, entryId);
      setDeleteConfirmOpen(false);
      props.onDeleted();
    } catch (error) {
      // The failure stays inside the dialog; the draft stays intact and the
      // dialog stays open for retry or safe dismiss.
      setDeleteError(
        formatUserFacingError(
          error,
          "entryDetail.deleteFailed",
          "entry.delete",
        ),
      );
    } finally {
      setIsDeleting(false);
    }
  };

  // 409 recovery: fetch the latest saved version for side-by-side review.
  // The local draft is never overwritten; adopting the base only re-points
  // the next save.
  const loadLatestForConflict = async () => {
    const wsId = props.spaceId();
    const entryId = createdEntry()?.id ?? props.entryId?.() ?? "";
    if (!wsId || !entryId || latestLoading()) return;
    setLatestLoading(true);
    try {
      setLatestEntry(await entryApi.get(wsId, entryId));
      setShowLatest(true);
    } catch (error) {
      setConflictMessage(
        formatUserFacingError(error, "entryDetail.saveFailed", "entry.get"),
      );
    } finally {
      setLatestLoading(false);
    }
  };

  const adoptLatestRevisionBase = () => {
    const serverRevision = serverRevisionId();
    if (!serverRevision) return;
    // Keep every keystroke; only the optimistic base moves forward so the
    // next explicit save records the draft on top of the latest revision.
    setCurrentRevisionId(serverRevision);
  };

  const handleCreateFormChange = (formName: string) => {
    // Capture before the parent changes the Form accessor. The next load
    // effect restores the state belonging to the selected Form.
    persistCreateDraft();
    setTagInput("");
    props.onCreateFormChange?.(formName);
  };

  const renderFieldControl = (
    fieldName: string,
    fieldDef: FormField,
    fieldId: string,
    invalid: () => boolean,
    describedBy: () => string | undefined,
  ) => {
    if (
      fieldDef.type === "asset_reference" || isAssetReferenceListField(fieldDef)
    ) {
      return (
        <AssetField
          fieldId={fieldId}
          fieldName={fieldName}
          value={draftFields()[fieldName]}
          persistedValue={persistedFieldValue(fieldName)}
          multiple={isAssetReferenceListField(fieldDef)}
          spaceId={props.spaceId()}
          state={assetFieldState(
            fieldName,
            isAssetReferenceListField(fieldDef),
          )}
          invalid={invalid()}
          describedBy={invalid() ? describedBy() : undefined}
          formName={entry()?.form ?? currentForm()?.name}
          entryId={isCreateMode() ? undefined : entry()?.id}
          generation={assetEditorGeneration()}
          onChange={(nextValue) => handleFieldChange(fieldName, nextValue)}
        />
      );
    }

    // One component family shared with the create dialog: string/markdown,
    // number, boolean, date, list, object_list, row_reference, and
    // list<row_reference> render through FieldInput. Frontend owns
    // display/interaction only; validity authority stays in Rust. Asset kinds
    // stay a call-site override above (AssetField); this call never filters
    // values alone.
    const resolveTargetFormName = (target: string | undefined) => {
      const trimmed = target?.trim() ?? "";
      if (!trimmed) return target;
      // The options lookup filters by Form name while stored targets may be
      // opaque Form ids; resolve through the loaded catalog. Unresolvable
      // values pass through untouched for the Rust boundary to diagnose.
      return props.forms?.().find((form) => form.id === trimmed)?.name ??
        target;
    };
    const resolvedField: FormField = {
      ...fieldDef,
      target_form: resolveTargetFormName(fieldDef.target_form),
      items: fieldDef.items
        ? {
          ...fieldDef.items,
          target_form: resolveTargetFormName(fieldDef.items.target_form),
        }
        : fieldDef.items,
    };
    return (
      <FieldInput
        field={resolvedField}
        value={draftFields()[fieldName]}
        onChange={(nextValue) => handleFieldChange(fieldName, nextValue)}
        fieldId={fieldId}
        fieldName={fieldName}
        spaceId={props.spaceId()}
        forms={props.forms?.()}
        multiline={fieldDef.type === "markdown"}
        invalid={invalid()}
        describedBy={invalid() ? describedBy() : undefined}
      />
    );
  };

  /* v8 ignore start */
  return (
    <div
      ref={(element) => {
        entryEditorRoot = element;
      }}
      class="ui-entry-page"
      aria-busy={entryLoading() || undefined}
    >
      {
        /* Panel-local spinner only: fields stay mounted and visible during
          refetch. No full-screen overlay, no visible loading text. */
      }
      <Show when={entryLoading() && !entry()}>
        <div class="ui-entry-loading">
          <LocalBusyIndicator label={t("entryDetail.loading")} />
        </div>
      </Show>

      <Show
        when={entry()}
        fallback={
          <div class="ui-entry-empty-state">
            <Show
              when={entryError()}
              fallback={
                <Show when={!entryLoading()} fallback={<div />}>
                  <p class="ui-muted">{t("entryDetail.notFound")}</p>
                </Show>
              }
            >
              <div class="text-center space-y-3">
                <p class="ui-alert ui-alert-error text-sm">{entryError()}</p>
                <div class="flex justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => refetchEntry()}
                    class="ui-button ui-button-secondary text-sm"
                  >
                    {t("entryDetail.retry")}
                  </button>
                  <button
                    type="button"
                    class="ui-button ui-button-secondary text-sm"
                    onClick={props.onDeleted}
                  >
                    {t("entryDetail.back")}
                  </button>
                </div>
              </div>
            </Show>
          </div>
        }
      >
        {(currentEntry) => (
          <>
            <header class="ui-entry-header">
              <div class="min-w-0">
                <BackLink
                  href={formWorkspaceHref()}
                  label={t("entryDetail.back")}
                />
                <div class="mt-2 flex flex-wrap items-center gap-2">
                  <h1 class="ui-page-title truncate">
                    {isCreateMode() ? t("entryPage.new") : entryDisplayLabel({
                      id: currentEntry().id,
                      properties: currentEntry().fields ?? {},
                    })}
                  </h1>
                  <Show
                    when={!isCreateMode() && currentEntry().form &&
                      currentEntry().form !== "Entry"}
                  >
                    <span class="ui-pill">{currentEntry().form}</span>
                  </Show>
                  <Show
                    when={isCreateMode() && props.forms &&
                      props.onCreateFormChange}
                  >
                    <label class="sr-only" for="entry-form-selector">
                      {t("common.form")}
                    </label>
                    <select
                      id="entry-form-selector"
                      class="ui-input ui-input-sm"
                      value={currentEntry().form || ""}
                      disabled={isSaving()}
                      onChange={(event) =>
                        handleCreateFormChange(event.currentTarget.value)}
                    >
                      <For each={props.forms?.() ?? []}>
                        {(form) => (
                          <option value={form.name}>{form.name}</option>
                        )}
                      </For>
                    </select>
                  </Show>
                </div>
                <Show when={toolPackageFieldDefinition()}>
                  <a class="ui-entry-work-anchor" href="#entry-tool-work">
                    <UiIcon name="tool" />
                    <span>{t("entryDetail.jumpToToolWork")}</span>
                  </a>
                </Show>
              </div>
            </header>

            <Show when={!isCreateMode()}>
              {
                /*
                A single action bar: save rides with
                history/info/delete instead of a separate header save area.
                Save is filled/strong only when dirty and unblocked, weak and
                disabled when clean. The permanent saved chip is gone; success
                announces once through the transient toast below.
              */
              }
              <ActionIconBar
                label={t("entryDetail.actionBarLabel")}
                presentation="icon-label"
                class="ui-entry-action-bar"
                actions={[
                  {
                    label: t("entryDetail.save"),
                    accessibleName: t("entryDetail.save"),
                    icon: "save",
                    class: saveReady()
                      ? "ui-entry-tool ui-entry-tool-primary"
                      : "ui-entry-tool",
                    disabled: !saveReady(),
                    busy: isSaving(),
                    onClick: () => {
                      void handleSave();
                    },
                  },
                  {
                    label: t("entryDetail.action.toolShort"),
                    accessibleName: t("entryDetail.openTool"),
                    icon: "play",
                    class: "ui-entry-tool",
                    hidden: !savedToolPackage(),
                    disabled: !savedToolPackage() || isDirty() || isSaving(),
                    onClick: () => setToolDialogOpen(true),
                  },
                  {
                    label: t("entryDetail.action.historyShort"),
                    accessibleName: t("entryDetail.history"),
                    icon: "history",
                    presentation: "icon-only",
                    class: "ui-entry-tool",
                    href: `/spaces/${
                      encodeURIComponent(props.spaceId())
                    }/entries/${
                      encodeURIComponent(props.entryId?.() ?? "")
                    }/history`,
                  },
                  {
                    label: t("entryDetail.action.infoShort"),
                    accessibleName: t("entryDetail.info"),
                    icon: "info",
                    presentation: "icon-only",
                    class: "ui-entry-tool",
                    href: `/spaces/${
                      encodeURIComponent(props.spaceId())
                    }/entries/${
                      encodeURIComponent(props.entryId?.() ?? "")
                    }/info`,
                  },
                  {
                    label: t("entryDetail.action.deleteShort"),
                    accessibleName: t("entryDetail.delete"),
                    icon: "trash",
                    danger: true,
                    class: "ui-entry-tool ui-entry-tool-danger",
                    onClick: openDeleteConfirm,
                  },
                ]}
              />
              <Show when={isSaving() || saveNotice()}>
                <p class="ui-save-toast" role="status">
                  {isSaving() ? t("entryDetail.saving") : saveNotice()}
                </p>
              </Show>
            </Show>
            <Show when={isCreateMode()}>
              {
                /*
                Same interaction pattern as the detail view: the header
                carries Back navigation, this bar carries Save. Save is
                strong only for valid unsaved changes; no separate
                unsaved-changes badge. Saving state shows on the Save
                action itself (creation navigates away on success, so no
                success toast is needed here).
              */
              }
              <ActionIconBar
                label={t("entryDetail.actionBarLabel")}
                class="ui-entry-action-bar"
                actions={[
                  {
                    label: t("entryDetail.save"),
                    accessibleName: t("entryDetail.save"),
                    icon: "save",
                    class: saveReady()
                      ? "ui-entry-tool ui-entry-tool-primary"
                      : "ui-entry-tool",
                    disabled: !saveReady(),
                    busy: isSaving(),
                    onClick: () => {
                      void handleSave();
                    },
                  },
                ]}
              />
              <Show when={isSaving() || saveNotice()}>
                <p class="ui-save-toast" role="status">
                  {isSaving() ? t("entryDetail.saving") : saveNotice()}
                </p>
              </Show>
            </Show>

            <Show when={validationError()}>
              {(error) => (
                <div
                  id="entry-detail-validation"
                  class="ui-alert ui-alert-warning text-sm"
                  role="alert"
                  tabindex="-1"
                >
                  <p class="font-medium">{error().title}</p>
                  <ul class="mt-2 list-disc pl-5 space-y-1">
                    <For each={error().items}>{(item) => <li>{item}</li>}</For>
                  </ul>
                </div>
              )}
            </Show>

            <Show when={conflictMessage()}>
              <div
                class="ui-alert ui-alert-error text-sm ui-entry-conflict"
                role="alert"
              >
                <Show when={serverRevisionId()} fallback={conflictMessage()}>
                  {(_revision) => (
                    <div class="ui-stack-sm">
                      <p class="font-medium">
                        {t("entryDetail.conflictHeading")}
                      </p>
                      <p>{t("entryDetail.conflictBody")}</p>
                      <p class="ui-muted">{conflictMessage()}</p>
                      <div class="flex flex-wrap gap-2">
                        <button
                          type="button"
                          class="ui-button ui-button-secondary ui-button-sm text-sm"
                          disabled={latestLoading()}
                          onClick={() => void loadLatestForConflict()}
                          aria-expanded={showLatest()}
                        >
                          {showLatest()
                            ? t("entryDetail.conflictHideLatest")
                            : t("entryDetail.conflictShowLatest")}
                        </button>
                        <button
                          type="button"
                          class="ui-button ui-button-secondary ui-button-sm text-sm"
                          onClick={adoptLatestRevisionBase}
                        >
                          {t("entryDetail.conflictAdoptBase")}
                        </button>
                      </div>
                      <Show when={latestLoading()}>
                        <LocalBusyIndicator
                          size="sm"
                          label={t("entryDetail.loading")}
                        />
                      </Show>
                      <Show when={showLatest() && latestEntry()}>
                        {(latest) => (
                          <div class="ui-entry-conflict-compare">
                            <section
                              aria-label={t(
                                "entryDetail.conflictLocalHeading",
                              )}
                            >
                              <h3 class="text-sm font-medium">
                                {t("entryDetail.conflictLocalHeading")}
                              </h3>
                              <Show
                                when={currentForm()}
                                fallback={
                                  <p class="text-sm whitespace-pre-wrap">
                                    {Object.entries(draftFields()).map((
                                      [name, value],
                                    ) =>
                                      `${name}: ${
                                        draftValueToDisplayString(value)
                                      }`
                                    ).join("\n")}
                                  </p>
                                }
                              >
                                {(entryForm) => (
                                  <FieldValuesView
                                    fields={Object.keys(
                                      entryForm().fields || {},
                                    ).map((name) => ({ name }))}
                                    getValue={(name) =>
                                      draftValueToDisplayString(
                                        draftFields()[name],
                                      )}
                                  />
                                )}
                              </Show>
                            </section>
                            <section
                              aria-label={t(
                                "entryDetail.conflictLatestHeading",
                              )}
                            >
                              <h3 class="text-sm font-medium">
                                {t("entryDetail.conflictLatestHeading")}
                              </h3>
                              <FieldValuesView
                                fields={Object.keys(
                                  latest()?.fields ?? {},
                                ).map((name) => ({ name }))}
                                getValue={(name) =>
                                  draftValueToDisplayString(
                                    latest()?.fields?.[name],
                                  )}
                              />
                            </section>
                          </div>
                        )}
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </Show>

            <div
              class="ui-entry-workspace"
              classList={{
                "ui-entry-workspace--tool": Boolean(
                  toolPackageFieldDefinition(),
                ),
              }}
            >
              <main class="ui-entry-main">
                <Show
                  when={currentForm()}
                  fallback={
                    <div class="ui-card">
                      <p class="text-sm ui-muted">
                        {t("entryDetail.noFields")}
                      </p>
                    </div>
                  }
                >
                  {(entryForm) => (
                    <div
                      id="entry-fields-panel"
                      class="ui-entry-form-body"
                    >
                      <EntryFields
                        fields={entryFieldDescriptors()}
                        getValue={fieldValue}
                        isInvalid={(fieldName) =>
                          invalidFields().includes(fieldName)}
                        describedBy={requiredFieldErrorId}
                        renderControl={(field, getHelpers) => {
                          const fieldDef =
                            (entryForm().fields || {})[field.name];
                          // Descriptors always derive from this form, so this
                          // guard is dead code for type narrowing only.
                          if (!fieldDef) return null;
                          // Helpers stay lazy accessors: reading them here
                          // would subscribe this field expression to
                          // validation state and re-create the control on
                          // every keystroke.
                          return renderFieldControl(
                            field.name,
                            fieldDef,
                            field.fieldId,
                            () => getHelpers().invalid,
                            () => getHelpers().describedBy ??
                              requiredFieldErrorId(field.fieldId),
                          );
                        }}
                        belowField={(below) => (
                          <Show when={invalidFields().includes(below.name)}>
                            <p class="text-sm ui-text-danger" role="alert">
                              {validationError()?.items.find((item) =>
                                item.startsWith(`${below.name}:`) ||
                                item.includes(below.name)
                              ) ?? t("entryDetail.requiredMessage")}
                            </p>
                          </Show>
                        )}
                      />

                      <Show
                        when={entryFieldDescriptors().length === 0}
                      >
                        <div class="ui-entry-no-fields">
                          <p class="font-medium">
                            {t("entryDetail.noFields")}
                          </p>
                        </div>
                      </Show>
                    </div>
                  )}
                </Show>
                <Show when={toolPackageFieldDefinition()}>
                  <section
                    class="ui-entry-tags"
                    aria-labelledby="entry-tags-heading"
                  >
                    <div class="ui-entry-section-heading">
                      <UiIcon name="entry" />
                      <h2 id="entry-tags-heading">{t("entryDetail.tags")}</h2>
                    </div>
                    <div
                      ref={(element) => tagListRef = element}
                      class="ui-entry-tags__items"
                      role="list"
                    >
                      <Index each={draftTags()}>
                        {(tag, index) => (
                          <span class="ui-entry-tag" role="listitem">
                            <span class="ui-entry-tag__value">{tag()}</span>
                            <button
                              type="button"
                              class="ui-entry-tag__remove"
                              aria-label={t("entryDetail.removeTag", {
                                tag: tag(),
                              })}
                              disabled={isSaving()}
                              onClick={() =>
                                removeTag(index)}
                            >
                              <UiIcon name="close" />
                            </button>
                          </span>
                        )}
                      </Index>
                    </div>
                    <div class="ui-entry-tag-add">
                      <input
                        ref={(element) => tagInputRef = element}
                        class="ui-input ui-input-sm"
                        aria-label={t("entryDetail.newTag")}
                        value={tagInput()}
                        disabled={isSaving()}
                        placeholder={t("entryDetail.newTag")}
                        onInput={(event) => {
                          setTagInput(event.currentTarget.value);
                          persistCreateDraft();
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && !event.isComposing) {
                            event.preventDefault();
                            addTag();
                          }
                        }}
                      />
                      <button
                        type="button"
                        class="ui-button ui-button-secondary ui-button-sm ui-entry-tag-add__button"
                        aria-label={t("entryDetail.addTag")}
                        disabled={isSaving() || tagInput().length === 0}
                        onClick={addTag}
                      >
                        <UiIcon name="plus" />
                      </button>
                    </div>
                  </section>
                </Show>
              </main>
              <Show when={toolPackageFieldDefinition()}>
                {(packageField) => {
                  const revisionId = () => toolRevision()?.revision_id;
                  const packageReady = () => isCreateMode() ||
                    toolPackageWorkDirty() || !revisionId() ||
                    (toolPackageLoadedRevision() === revisionId() &&
                      !toolPackageLoadError());
                  return (
                    <aside
                      id="entry-tool-work"
                      class="ui-entry-work"
                      aria-labelledby="entry-tool-work-heading"
                    >
                      <div class="ui-entry-section-heading">
                        <UiIcon name="tool" />
                        <h2 id="entry-tool-work-heading">
                          {t("entryDetail.toolWork")}
                        </h2>
                      </div>
                      <Show
                        when={packageReady()}
                        fallback={
                          <p class="ui-alert ui-alert-error" role="alert">
                            {t("entryDetail.loadFailed")}
                          </p>
                        }
                      >
                        <ToolPackageField
                          label={packageField()[1].label || packageField()[0]}
                          files={toolPackageFiles()}
                          entrypoint={toolPackageEntrypoint()}
                          disabled={isSaving()}
                          onPreview={() => void previewToolWork()}
                          onKonase={spaceShell
                            ? () => spaceShell.openKonase()
                            : undefined}
                          onChange={(files, entrypoint) => {
                            setToolPackageFiles(files);
                            setToolPackageEntrypoint(entrypoint);
                            setToolPackageWorkDirty(true);
                            saveToolPackageDraftState(
                              files,
                              entrypoint,
                              true,
                            );
                            setToolPackageGeneration((generation) =>
                              generation + 1
                            );
                            setHasUserEdited(true);
                            setIsDirty(true);
                            clearSaveNotice();
                          }}
                        />
                      </Show>
                    </aside>
                  );
                }}
              </Show>
            </div>
          </>
        )}
      </Show>

      <ConfirmDestructiveAction
        open={deleteConfirmOpen()}
        title={t("entryDetail.deleteTitle")}
        body={t("entryDetail.confirmDelete")}
        confirmLabel={t("entryDetail.delete")}
        busy={isDeleting()}
        error={deleteError()}
        onConfirm={() => void handleDelete()}
        onClose={closeDeleteConfirm}
      />
      <ConfirmDestructiveAction
        open={leaveConfirmOpen()}
        title={t("entryDetail.leaveTitle")}
        body={t("entryDetail.confirmLeave")}
        confirmLabel={t("entryDetail.discard")}
        onConfirm={confirmLeave}
        onClose={cancelLeave}
      />
      <Show when={toolDialogOpen() && savedToolPackage() && toolRevision()}>
        <ToolDialog
          open={toolDialogOpen()}
          spaceId={props.spaceId()}
          entryId={props.entryId?.() ?? ""}
          revisionId={toolRevision()!.revision_id}
          toolName={currentForm()?.name ?? entry()?.form}
          packageReference={savedToolPackage()!}
          onClose={() => setToolDialogOpen(false)}
        />
      </Show>
      <Show when={workPreviewOpen() && workPreviewInput()}>
        <ToolDialog
          open={workPreviewOpen()}
          spaceId={props.spaceId()}
          entryId={createdEntry()?.id ?? props.entryId?.() ?? "draft-entry"}
          revisionId={currentRevisionId() ?? "draft-revision"}
          toolName={currentForm()?.name ?? entry()?.form}
          workPreview={workPreviewInput()!}
          readOnly
          onClose={() => {
            setWorkPreviewOpen(false);
            setWorkPreviewInput(undefined);
          }}
        />
      </Show>
    </div>
  );
  /* v8 ignore stop */
}
