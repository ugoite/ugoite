import { createMemo, createRoot, createSignal } from "solid-js";
import { patchPortablePreferences } from "~/lib/preferences-store";
import { preferencesApi } from "~/lib/ugoite-client";
import type { UserPreferencesPatchPayload, WorkProfile } from "~/lib/types";
import {
  acceptProbe,
  availability,
  canDispatch,
  changeEnabled,
  changeProfile,
  type ConnectionAvailability,
  type ConnectionInput,
  type ConnectionLease,
  OPENAI_API_KEYS_URL,
  probeConnection,
  validateBaseUrl,
  WORK_PROFILE_ID,
} from "./connection";

export { OPENAI_API_KEYS_URL };

const newProbeId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Route-shared Work connection state. Settings (enabled flag, saved
 * profile) come from the account preferences; the API key itself lives
 * only in this store's session memory and is never persisted, logged, or
 * placed in a URL.
 */
const connectionStore = createRoot(() => {
  const [sessionOrdinal, setSessionOrdinal] = createSignal(0);
  const accountId = () => `account-${sessionOrdinal()}`;
  const [input, setInput] = createSignal<ConnectionInput>({
    policyLoaded: false,
    policyError: false,
    enabled: null,
    accountId: accountId(),
    credentialPresent: false,
    generation: 0,
  });
  const [profile, setProfile] = createSignal<WorkProfile | null>(null);
  let sessionApiKey: string | undefined;
  let loadingPromise: Promise<void> | null = null;

  const patchInput = (next: ConnectionInput) => {
    setInput({ ...next, accountId: accountId() });
  };

  const mirrorPatch = (patch: UserPreferencesPatchPayload) => {
    void patchPortablePreferences(patch).catch(() => undefined);
  };

  const load = (): Promise<void> => {
    if (loadingPromise) return loadingPromise;
    loadingPromise = (async () => {
      const ordinalAtStart = sessionOrdinal();
      try {
        const preferences = await preferencesApi.getMe();
        if (sessionOrdinal() !== ordinalAtStart) return;
        const savedProfile = preferences.work_profile ?? null;
        setProfile(savedProfile);
        setInput((current) => ({
          ...current,
          policyLoaded: true,
          policyError: false,
          enabled: preferences.work_enabled ?? null,
          accountId: accountId(),
          profileId: savedProfile?.id,
          generation: savedProfile?.generation ?? current.generation,
          // A probe proof survives a reload only with a session key for
          // this same account and the loaded profile generation.
          probe: credentialPresent() && current.probe?.accountId ===
              accountId() &&
              current.probe.generation === savedProfile?.generation
            ? current.probe
            : undefined,
          probeId: credentialPresent() && current.probe?.accountId ===
              accountId() &&
              current.probe.generation === savedProfile?.generation
            ? current.probeId
            : undefined,
        }));
      } catch {
        if (sessionOrdinal() !== ordinalAtStart) return;
        setInput((current) => ({
          ...current,
          policyLoaded: true,
          policyError: true,
          accountId: accountId(),
        }));
      } finally {
        loadingPromise = null;
      }
    })();
    return loadingPromise;
  };

  const credentialPresent = () => sessionApiKey !== undefined;

  const setApiKey = (key: string) => {
    const trimmed = key.trim();
    const next = trimmed ? trimmed : undefined;
    const changed = next !== sessionApiKey;
    sessionApiKey = next;
    // A different key invalidates any earlier probe proof. Re-setting the
    // same key (profile re-save) restores presence without a proof: the
    // caller re-probes before readiness returns.
    setInput((current) => ({
      ...current,
      credentialPresent: next !== undefined,
      probe: changed ? undefined : current.probe,
      probeId: changed ? undefined : current.probeId,
      accountId: accountId(),
    }));
  };

  const apiKey = () => sessionApiKey;

  const clearCredential = () => {
    sessionApiKey = undefined;
    setInput((current) => ({
      ...current,
      credentialPresent: false,
      probe: undefined,
      probeId: undefined,
      accountId: accountId(),
    }));
  };

  const state = createMemo<ConnectionAvailability>(() => availability(input()));

  const lease = createMemo<ConnectionLease | undefined>(() => {
    const current = state();
    return current.kind === "ready"
      ? {
        accountId: accountId(),
        profileId: current.profileId,
        generation: current.generation,
      }
      : undefined;
  });

  const canDispatchLease = (candidate: ConnectionLease): boolean =>
    canDispatch(input(), candidate);

  const probeNow = async (): Promise<boolean> => {
    const saved = profile();
    if (!saved || !sessionApiKey) return false;
    const probeId = newProbeId();
    const generation = input().generation;
    // Stage the probe id first so acceptProbe binds the checking proof.
    setInput({ ...input(), probeId, accountId: accountId() });
    const checking = acceptProbe(input(), {
      accountId: accountId(),
      generation,
      id: probeId,
      kind: "checking",
    });
    setInput({ ...checking, accountId: accountId() });
    const outcome = await probeConnection({
      baseUrl: saved.base_url,
      apiKey: sessionApiKey,
      modelId: saved.model_id,
    });
    const result = acceptProbe(input(), {
      accountId: accountId(),
      generation,
      id: probeId,
      kind: outcome.ok ? "ok" : "error",
      reason: outcome.ok ? undefined : outcome.reason,
    });
    setInput({ ...result, accountId: accountId() });
    return outcome.ok && availability(input()).kind === "ready";
  };

  const saveProfile = async (
    args: {
      baseUrl: string;
      modelId: string;
      effort?: string;
      maxOutputTokens?: number;
    },
    key: string,
  ): Promise<{ ok: boolean; reason?: string }> => {
    const baseUrl = validateBaseUrl(args.baseUrl);
    if (!baseUrl) return { ok: false, reason: "incompatible" };
    const candidate: WorkProfile = {
      id: WORK_PROFILE_ID,
      provider: "openai",
      base_url: baseUrl,
      model_id: args.modelId.trim(),
      effort: args.effort?.trim() ? args.effort.trim() : null,
      max_output_tokens: args.maxOutputTokens ?? null,
      generation: (profile()?.generation ?? input().generation) + 1,
    };
    if (!candidate.model_id) return { ok: false, reason: "incompatible" };
    const patch: UserPreferencesPatchPayload = { work_profile: candidate };
    const saved = await preferencesApi.patchMe(patch);
    const savedProfile = saved.work_profile ?? candidate;
    mirrorPatch(patch);
    setProfile(savedProfile);
    setInput((current) => ({
      ...changeProfile(current, savedProfile.id),
      policyLoaded: true,
      policyError: false,
      enabled: saved.work_enabled ?? current.enabled,
      generation: savedProfile.generation,
      accountId: accountId(),
    }));
    setApiKey(key);
    const ok = await probeNow();
    return ok ? { ok: true } : {
      ok: false,
      reason: availability(input()).kind === "error"
        ? (availability(input()) as { reason: string }).reason
        : "provider",
    };
  };

  const removeProfile = async (): Promise<void> => {
    const patch: UserPreferencesPatchPayload = { work_profile: null };
    await preferencesApi.patchMe(patch);
    mirrorPatch(patch);
    setProfile(null);
    clearCredential();
    setInput((current) => ({
      ...changeProfile(current, undefined),
      accountId: accountId(),
    }));
  };

  const setEnabled = async (enabled: boolean): Promise<void> => {
    const patch: UserPreferencesPatchPayload = { work_enabled: enabled };
    await preferencesApi.patchMe(patch);
    mirrorPatch(patch);
    setInput((current) => ({
      ...changeEnabled(current, enabled),
      accountId: accountId(),
    }));
  };

  /** Test seam: enter the ready state without a network probe. */
  const seedReadyForTests = (profile: WorkProfile, key: string) => {
    sessionApiKey = key;
    setProfile(profile);
    const probeId = newProbeId();
    setInput({
      policyLoaded: true,
      policyError: false,
      enabled: true,
      accountId: accountId(),
      profileId: profile.id,
      credentialPresent: true,
      generation: profile.generation,
      probeId,
      probe: {
        accountId: accountId(),
        generation: profile.generation,
        id: probeId,
        kind: "ok",
      },
    });
  };

  const reset = () => {
    sessionApiKey = undefined;
    loadingPromise = null;
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key?.startsWith("ugoite-work-handoff:")) {
          sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Session storage is best-effort only.
    }
    setSessionOrdinal((ordinal) => ordinal + 1);
    setProfile(null);
    setInput({
      policyLoaded: false,
      policyError: false,
      enabled: null,
      accountId: accountId(),
      credentialPresent: false,
      generation: 0,
    });
  };

  return {
    input,
    profile,
    state,
    lease,
    load,
    setApiKey,
    apiKey,
    clearCredential,
    probeNow,
    saveProfile,
    removeProfile,
    setEnabled,
    canDispatchLease,
    reset,
    seedReadyForTests,
  };
});

export const workConnectionState = connectionStore.state;
export const workConnectionProfile = connectionStore.profile;
export const workConnectionLease = connectionStore.lease;
export const loadWorkConnection = connectionStore.load;
export const setWorkConnectionApiKey = connectionStore.setApiKey;
export const workConnectionApiKey = connectionStore.apiKey;
export const probeWorkConnection = connectionStore.probeNow;
export const saveWorkConnectionProfile = connectionStore.saveProfile;
export const removeWorkConnectionProfile = connectionStore.removeProfile;
export const setWorkConnectionEnabled = connectionStore.setEnabled;
export const canDispatchWork = connectionStore.canDispatchLease;
export const resetWorkConnectionState = connectionStore.reset;
export const seedReadyWorkConnectionForTests =
  connectionStore.seedReadyForTests;
