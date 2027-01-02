import { createRoot, createSignal } from "solid-js";
import { initializeLocale, setLocale } from "~/lib/i18n";
import { preferencesApi } from "~/lib/ugoite-client";
import {
  emptyUserPreferences,
  readLocalPreferences,
  writeLocalPreferences,
} from "./preferences-local";
import { initializeColorMode } from "~/lib/color-mode";
import type { UserPreferences, UserPreferencesPatchPayload } from "./types";

const mergePreferences = (
  primary: Partial<UserPreferences> | null | undefined,
  fallback: Partial<UserPreferences> | null | undefined,
): UserPreferences => {
  const preferences = emptyUserPreferences();
  // `null` is a real preference value (the user cleared it). Only an absent
  // field may inherit from the fallback source.
  preferences.selected_space_id = primary?.selected_space_id !== undefined
    ? primary.selected_space_id
    : fallback?.selected_space_id ?? null;
  preferences.locale = primary?.locale !== undefined
    ? primary.locale
    : fallback?.locale ?? null;
  preferences.work_enabled = primary?.work_enabled !== undefined
    ? primary.work_enabled
    : fallback?.work_enabled ?? null;
  preferences.work_profile = primary?.work_profile !== undefined
    ? primary.work_profile
    : fallback?.work_profile ?? null;
  return preferences;
};

const applyPatch = (
  current: UserPreferences,
  patch: UserPreferencesPatchPayload,
): UserPreferences => {
  const preferences = emptyUserPreferences();
  preferences.selected_space_id = patch.selected_space_id !== undefined
    ? patch.selected_space_id
    : current.selected_space_id;
  preferences.locale = patch.locale !== undefined
    ? patch.locale
    : current.locale;
  preferences.work_enabled = patch.work_enabled !== undefined
    ? patch.work_enabled
    : current.work_enabled;
  preferences.work_profile = patch.work_profile !== undefined
    ? patch.work_profile
    : current.work_profile;
  return preferences;
};

const missingPortableFields = (
  portable: Partial<UserPreferences>,
  local: UserPreferences,
): UserPreferencesPatchPayload => {
  const patch: UserPreferencesPatchPayload = {};
  if (
    portable.selected_space_id === undefined && local.selected_space_id !== null
  ) {
    patch.selected_space_id = local.selected_space_id;
  }
  if (portable.locale === undefined && local.locale !== null) {
    patch.locale = local.locale;
  }
  return patch;
};

const hasPatchValues = (patch: UserPreferencesPatchPayload): boolean =>
  Object.values(patch).some((value) => value !== undefined);

const normalizePathname = (pathname: string): string => {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed === "/") {
    return "/";
  }
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
};

const AUTHENTICATED_PORTABLE_PREFERENCES_PREFIXES = [
  "/spaces",
] as const;

const isPublicPortablePreferencesPath = (pathname: string): boolean => {
  const normalized = normalizePathname(pathname);
  return !AUTHENTICATED_PORTABLE_PREFERENCES_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
};

const applyUiPreferences = (preferences: UserPreferences): void => {
  if (preferences.locale) {
    setLocale(preferences.locale);
  } else {
    initializeLocale();
  }
  initializeColorMode();
};

const preferencesStore = createRoot(() => {
  const [portablePreferences, setPortablePreferences] = createSignal<
    UserPreferences
  >(
    emptyUserPreferences(),
  );
  const [initialized, setInitialized] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  let initialization: Promise<UserPreferences> | null = null;

  const syncLocalPreferences = (): UserPreferences => {
    const localPreferences = mergePreferences(
      readLocalPreferences(),
      emptyUserPreferences(),
    );
    return syncPreferences(localPreferences);
  };

  const syncPreferences = (next: UserPreferences): UserPreferences => {
    setPortablePreferences(next);
    writeLocalPreferences(next);
    applyUiPreferences(next);
    return next;
  };

  const resetPortablePreferencesState = () => {
    initialization = null;
    setInitialized(false);
    setLoading(false);
    setPortablePreferences(readLocalPreferences());
  };

  const initializePortablePreferences = async (): Promise<UserPreferences> => {
    if (initialized()) {
      return portablePreferences();
    }
    if (initialization) {
      return initialization;
    }

    const localPreferences = syncLocalPreferences();
    setLoading(true);

    initialization = (async () => {
      try {
        const remoteResponse = await preferencesApi.getMe();
        const effectivePreferences = mergePreferences(
          remoteResponse,
          localPreferences,
        );
        syncPreferences(effectivePreferences);

        const migrationPatch = missingPortableFields(
          remoteResponse,
          localPreferences,
        );
        if (hasPatchValues(migrationPatch)) {
          const migratedPreferences = mergePreferences(
            await preferencesApi.patchMe(migrationPatch),
            effectivePreferences,
          );
          syncPreferences(migratedPreferences);
        }
        return portablePreferences();
      } catch {
        /* v8 ignore start */
        return syncPreferences(localPreferences);
        /* v8 ignore stop */
      } finally {
        setInitialized(true);
        setLoading(false);
        initialization = null;
      }
    })();

    return initialization;
  };

  const initializePortablePreferencesForPath = async (
    pathname: string,
  ): Promise<UserPreferences> => {
    if (initialized() || initialization) {
      return initializePortablePreferences();
    }
    if (isPublicPortablePreferencesPath(pathname)) {
      return syncLocalPreferences();
    }
    return initializePortablePreferences();
  };

  const patchPortablePreferences = async (
    patch: UserPreferencesPatchPayload,
  ): Promise<UserPreferences> => {
    if (!hasPatchValues(patch)) {
      return portablePreferences();
    }

    const nextPreferences = syncPreferences(
      applyPatch(portablePreferences(), patch),
    );
    try {
      return syncPreferences(
        mergePreferences(await preferencesApi.patchMe(patch), nextPreferences),
      );
    } catch {
      /* v8 ignore start */
      return nextPreferences;
      /* v8 ignore stop */
    }
  };

  return {
    portablePreferences,
    initialized,
    loading,
    primePortablePreferencesFromLocal: syncLocalPreferences,
    resetPortablePreferencesState,
    initializePortablePreferences,
    initializePortablePreferencesForPath,
    patchPortablePreferences,
    setSelectedSpacePreference: (selectedSpaceId: string | null) => {
      const patch = {} as UserPreferencesPatchPayload;
      patch.selected_space_id = selectedSpaceId;
      return patchPortablePreferences(patch);
    },
    setLocalePreference: (locale: UserPreferences["locale"]) => {
      const patch = {} as UserPreferencesPatchPayload;
      patch.locale = locale;
      return patchPortablePreferences(patch);
    },
  };
});

export const portablePreferences = preferencesStore.portablePreferences;
export const portablePreferencesInitialized = preferencesStore.initialized;
export const portablePreferencesLoading = preferencesStore.loading;
export const primePortablePreferencesFromLocal =
  preferencesStore.primePortablePreferencesFromLocal;
export const resetPortablePreferencesState =
  preferencesStore.resetPortablePreferencesState;
export const initializePortablePreferences =
  preferencesStore.initializePortablePreferences;
export const initializePortablePreferencesForPath =
  preferencesStore.initializePortablePreferencesForPath;
export const patchPortablePreferences =
  preferencesStore.patchPortablePreferences;
export const setSelectedSpacePreference =
  preferencesStore.setSelectedSpacePreference;
export const setLocalePreference = preferencesStore.setLocalePreference;
export const isPublicPortablePreferencesRoute = isPublicPortablePreferencesPath;
