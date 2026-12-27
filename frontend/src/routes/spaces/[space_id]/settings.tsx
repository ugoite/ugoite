import { useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { ConfirmDestructiveAction } from "~/components/ConfirmDestructiveAction";
import { ButtonSpinner } from "~/components/ButtonSpinner";
import { LocalBusyIndicator } from "~/components/LocalBusyIndicator";
import {
  RowList,
  RowListButton,
  RowListItem,
  RowListLink,
} from "~/components/RowList";
import { UiIcon } from "~/components/UiIcon";
import { SpaceSettings } from "~/components/SpaceSettings";
import { SpaceAuditLogViewer } from "~/components/AuditLogViewer";
import { CredentialSettings } from "~/routes/settings/security";
import { locale, t, type TranslationKey } from "~/lib/i18n";
import { setLocalePreference } from "~/lib/preferences-store";
import { spaceApi } from "~/lib/ugoite-client";
import type {
  Space,
  SpaceMember,
  SpacePatchPayload,
  StorageConnectionConfig,
} from "~/lib/types";
import { createResource } from "~/lib/recoverable-resource";
import {
  type SettingsSectionId,
  settingsSections,
} from "~/lib/settings-sections";
import { formatUserFacingError } from "~/lib/user-facing-error";
import { spaceHistoryPath } from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "settings" });

type Section = SettingsSectionId;
const managedRoles = ["owner", "editor", "viewer"] as const;
type ManagedRole = typeof managedRoles[number];
type MemberConfirmation =
  | {
    kind: "invite";
    spaceId: string;
    label: string;
    role: ManagedRole;
  }
  | {
    kind: "role";
    spaceId: string;
    principalId: string;
    name: string;
    from: ManagedRole;
    to: ManagedRole;
  }
  | {
    kind: "revoke";
    spaceId: string;
    principalId: string;
    name: string;
    role: ManagedRole;
  };
type SpaceLoadResult =
  | { requestedSpaceId: string; status: "loaded"; space: Space }
  | {
    requestedSpaceId: string;
    status: "failed";
    error: unknown;
    previousSpace?: Space;
  };
type MembersLoadResult =
  | { requestedSpaceId: string | null; members: SpaceMember[] }
  | { requestedSpaceId: string | null; error: unknown };
const message = (error: unknown, fallbackKey: TranslationKey) =>
  formatUserFacingError(error, fallbackKey);

export default function SpaceSettingsRoute() {
  const params = useParams<{ space_id: string }>();
  const [search, setSearch] = useSearchParams();
  const spaceId = () => params.space_id;
  const active = createMemo<Section>(() =>
    settingsSections.some((section) => section.id === search.section)
      ? search.section as Section
      : "general"
  );
  const label = (section: typeof settingsSections[number]) => t(section.key);
  const activeLabel = createMemo(() => {
    const current = settingsSections.find(
      (section) => section.id === active(),
    );
    return current ? label(current) : t("settings.title");
  });
  // Mobile settings navigation: the category list hides behind a menu
  // button and opens as a drawer. Selecting a category closes it.
  const [drawerOpen, setDrawerOpen] = createSignal(false);
  let menuButtonRef: HTMLButtonElement | undefined;
  let drawerCloseRef: HTMLButtonElement | undefined;
  const closeDrawer = (refocus = true) => {
    if (!drawerOpen()) return;
    setDrawerOpen(false);
    if (refocus) menuButtonRef?.focus();
  };
  const selectSection = (id: Section) => {
    setSearch({ section: id });
    closeDrawer();
  };
  // Never trap the drawer open across navigation: a deep link already
  // selects its category, so an open drawer would only obscure content.
  createEffect(() => {
    active();
    setDrawerOpen(false);
  });
  createEffect(() => {
    if (drawerOpen()) drawerCloseRef?.focus();
  });
  const [spaceResult, { refetch }] = createResource(
    spaceId,
    async (
      requestedSpaceId,
      { value: previous },
    ): Promise<SpaceLoadResult> => {
      try {
        const value = await spaceApi.get(requestedSpaceId);
        return { requestedSpaceId, status: "loaded", space: value };
      } catch (error) {
        const previousSpace = previous?.requestedSpaceId === requestedSpaceId
          ? previous.status === "loaded"
            ? previous.space
            : previous.previousSpace
          : undefined;
        return {
          requestedSpaceId,
          status: "failed",
          error,
          previousSpace,
        };
      }
    },
  );
  const space = createMemo(() => {
    const result = spaceResult();
    if (result?.requestedSpaceId !== spaceId()) return undefined;
    return result.status === "loaded" ? result.space : result.previousSpace;
  });
  const spaceError = () => {
    const result = spaceResult();
    return result?.requestedSpaceId === spaceId() && result.status === "failed"
      ? result.error
      : undefined;
  };
  const spaceLoading = () => spaceResult.loading || (!space() && !spaceError());
  const [membersResult, { refetch: refetchMembers }] = createResource(
    () => active() === "members" ? spaceId() : null,
    async (requestedSpaceId): Promise<MembersLoadResult> => {
      if (requestedSpaceId === null) {
        return { requestedSpaceId: null, members: [] };
      }
      try {
        return {
          requestedSpaceId,
          members: await spaceApi.listMembers(requestedSpaceId),
        };
      } catch (error) {
        return { requestedSpaceId, error };
      }
    },
  );
  const members = createMemo(() => {
    const result = membersResult();
    return active() === "members" && result?.requestedSpaceId === spaceId()
      ? result
      : undefined;
  });
  const memberList = () => {
    const result = members();
    return result && "members" in result ? result.members : [];
  };
  const membersError = () => {
    const result = members();
    return result && "error" in result ? result.error : undefined;
  };
  const membersLoading = () =>
    active() === "members" && (membersResult.loading || !members());
  const [inviteLabel, setInviteLabel] = createSignal("");
  const [inviteRole, setInviteRole] = createSignal<ManagedRole>("viewer");
  const [invitePending, setInvitePending] = createSignal(false);
  const [inviteResult, setInviteResult] = createSignal<{
    label: string;
    role: ManagedRole;
    url: string;
  }>();
  const [inviteError, setInviteError] = createSignal("");
  const [memberError, setMemberError] = createSignal("");
  const [memberMutationId, setMemberMutationId] = createSignal<string>();
  const [confirmation, setConfirmation] = createSignal<MemberConfirmation>();
  const [confirmationBusy, setConfirmationBusy] = createSignal(false);
  const [confirmationError, setConfirmationError] = createSignal("");
  let invitationVersion = 0;
  let memberMutationVersion = 0;
  let lastSpaceId = spaceId();
  let membersHeadingRef: HTMLHeadingElement | undefined;
  let focusMembersHeadingAfterClose = false;
  let confirmationReturnTarget: HTMLElement | undefined;
  const clearInvitationResult = () => {
    invitationVersion += 1;
    setInviteResult(undefined);
    setInviteError("");
  };
  createEffect(() => {
    const currentSpaceId = spaceId();
    if (currentSpaceId !== lastSpaceId) {
      lastSpaceId = currentSpaceId;
      clearInvitationResult();
      setInvitePending(false);
      setInviteLabel("");
      setInviteRole("viewer");
      memberMutationVersion += 1;
      setMemberMutationId(undefined);
      setMemberError("");
      setConfirmationBusy(false);
      setConfirmationError("");
      setConfirmation(undefined);
      confirmationReturnTarget = undefined;
      focusMembersHeadingAfterClose = false;
    }
    if (
      active() !== "members" &&
      (confirmation() || invitePending() || memberMutationId())
    ) {
      clearInvitationResult();
      setInvitePending(false);
      memberMutationVersion += 1;
      setMemberMutationId(undefined);
      setMemberError("");
      setConfirmationBusy(false);
      setConfirmationError("");
      setConfirmation(undefined);
      confirmationReturnTarget = undefined;
      focusMembersHeadingAfterClose = false;
    }
  });

  const isCurrentMemberMutation = (
    operation: number,
    requestedSpaceId: string,
  ) =>
    operation === memberMutationVersion && requestedSpaceId === spaceId() &&
    active() === "members";
  const refreshMembers = async () => {
    try {
      await refetchMembers();
    } catch {
      // The Members resource owns its own reload error state.
    }
  };

  const saveSpace = (requestedSpaceId: string) =>
  async (
    payload: SpacePatchPayload,
  ) => {
    await spaceApi.patch(requestedSpaceId, payload);
    if (requestedSpaceId === spaceId()) await refetch();
  };
  const testConnection = (requestedSpaceId: string) =>
  (
    config: StorageConnectionConfig,
  ) => spaceApi.testConnection(requestedSpaceId, { storage_config: config });
  const issueInvitation = async (
    label: string,
    role: ManagedRole,
    requestedSpaceId = spaceId(),
  ) => {
    const requestVersion = ++invitationVersion;
    setInviteResult(undefined);
    setInviteError("");
    setInvitePending(true);
    try {
      const result = await spaceApi.inviteMember(requestedSpaceId, {
        label,
        role,
      });
      if (
        requestVersion !== invitationVersion || requestedSpaceId !== spaceId()
      ) return false;
      setInviteResult({ label, role, url: result.invitation_url });
      setInviteLabel("");
      setInviteRole("viewer");
      void refreshMembers();
      return true;
    } catch (error) {
      if (
        requestVersion === invitationVersion && requestedSpaceId === spaceId()
      ) setInviteError(message(error, "settings.failedInvite"));
      return false;
    } finally {
      if (requestVersion === invitationVersion) setInvitePending(false);
    }
  };
  const invite = () => {
    const label = inviteLabel().trim();
    const role = inviteRole();
    clearInvitationResult();
    if (!label) {
      setInviteError(t("settings.invitationLabelRequired"));
      return;
    }
    if (role === "owner") {
      setConfirmation({ kind: "invite", spaceId: spaceId(), label, role });
      setConfirmationError("");
      return;
    }
    void issueInvitation(label, role);
  };
  const displayMemberName = (member: SpaceMember) =>
    member.principal.display_name?.trim() || t("common.untitled");
  const confirmationMemberName = (member: SpaceMember) => {
    const name = displayMemberName(member);
    const matches = memberList().filter((candidate) =>
      displayMemberName(candidate) === name
    );
    if (matches.length < 2) return name;
    const index = matches.findIndex((candidate) =>
      candidate.principal.principal_id === member.principal.principal_id
    );
    return t("settings.duplicateMemberLabel", {
      name,
      number: Math.max(0, index) + 1,
    });
  };
  const updateRole = async (
    member: SpaceMember,
    role: ManagedRole,
    select: HTMLSelectElement,
  ) => {
    const requestedSpaceId = spaceId();
    const operation = ++memberMutationVersion;
    const principalId = member.principal.principal_id;
    setMemberMutationId(principalId);
    setMemberError("");
    try {
      await spaceApi.updateMemberRole(requestedSpaceId, principalId, { role });
      if (!isCurrentMemberMutation(operation, requestedSpaceId)) return;
      void refreshMembers();
    } catch (error) {
      if (!isCurrentMemberMutation(operation, requestedSpaceId)) return;
      select.value = member.role;
      setMemberError(message(error, "settings.failedUpdateRole"));
      await refreshMembers();
    } finally {
      if (isCurrentMemberMutation(operation, requestedSpaceId)) {
        setMemberMutationId(undefined);
      }
    }
  };
  const requestRoleChange = (
    member: SpaceMember,
    role: ManagedRole,
    select: HTMLSelectElement,
  ) => {
    if (member.role === "owner" || role === member.role) return;
    if (role === "owner" || (member.role === "viewer" && role === "editor")) {
      select.value = member.role;
      confirmationReturnTarget = select;
      setConfirmation({
        kind: "role",
        spaceId: spaceId(),
        principalId: member.principal.principal_id,
        name: confirmationMemberName(member),
        from: member.role,
        to: role,
      });
      setConfirmationError("");
      return;
    }
    void updateRole(member, role, select);
  };
  const requestRevoke = (member: SpaceMember, opener: HTMLButtonElement) => {
    confirmationReturnTarget = opener;
    setConfirmation({
      kind: "revoke",
      spaceId: spaceId(),
      principalId: member.principal.principal_id,
      name: confirmationMemberName(member),
      role: member.role,
    });
    setConfirmationError("");
  };
  const closeConfirmation = () => {
    if (confirmationBusy() || invitePending()) return;
    setConfirmation(undefined);
    setConfirmationError("");
  };
  const confirmMemberAction = async () => {
    const action = confirmation();
    if (!action || confirmationBusy()) return;
    const operation = ++memberMutationVersion;
    if (!isCurrentMemberMutation(operation, action.spaceId)) return;
    setConfirmationBusy(true);
    setConfirmationError("");
    try {
      if (action.kind === "invite") {
        const issued = await issueInvitation(
          action.label,
          action.role,
          action.spaceId,
        );
        if (!isCurrentMemberMutation(operation, action.spaceId)) return;
        if (issued) {
          setConfirmation(undefined);
          return;
        }
        if (inviteError()) setConfirmationError(inviteError());
        return;
      }
      if (action.kind === "role") {
        await spaceApi.updateMemberRole(action.spaceId, action.principalId, {
          role: action.to,
        });
        if (!isCurrentMemberMutation(operation, action.spaceId)) return;
        focusMembersHeadingAfterClose = true;
        setConfirmation(undefined);
        void refreshMembers();
        return;
      }
      await spaceApi.revokeMember(action.spaceId, action.principalId);
      if (!isCurrentMemberMutation(operation, action.spaceId)) return;
      focusMembersHeadingAfterClose = true;
      setConfirmation(undefined);
      void refreshMembers();
    } catch (error) {
      if (!isCurrentMemberMutation(operation, action.spaceId)) return;
      setConfirmationError(
        message(
          error,
          action.kind === "revoke"
            ? "settings.failedRevokeMember"
            : "settings.failedUpdateRole",
        ),
      );
    } finally {
      if (isCurrentMemberMutation(operation, action.spaceId)) {
        setConfirmationBusy(false);
      }
    }
  };
  const confirmationTitle = () => {
    const action = confirmation();
    if (!action) return "";
    if (action.kind === "invite") {
      return t("settings.confirmOwnerInviteTitle", { label: action.label });
    }
    if (action.kind === "role") {
      return t("settings.confirmRoleChangeTitle", { name: action.name });
    }
    return t("settings.confirmRevokeTitle", { name: action.name });
  };
  const confirmationBody = () => {
    const action = confirmation();
    if (!action) return "";
    if (action.kind === "invite") return t("settings.confirmOwnerInviteBody");
    if (action.kind === "role") {
      return t("settings.confirmRoleChangeBody", {
        from: t(`settings.role.${action.from}` as TranslationKey),
        to: t(`settings.role.${action.to}` as TranslationKey),
      });
    }
    return t("settings.confirmRevokeBody", {
      role: t(`settings.role.${action.role}` as TranslationKey),
    });
  };
  const confirmationLabel = () => {
    const action = confirmation();
    if (!action) return "";
    if (action.kind === "invite") return t("settings.invite");
    if (action.kind === "role") return t("settings.confirmRoleChangeAction");
    return t("settings.revoke");
  };
  return (
    <>
      <div
        class="settingsLayout settingsWorkspace"
        classList={{ settingsNavOpen: drawerOpen() }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            closeDrawer();
          }
        }}
      >
        <nav
          id="settings-nav"
          class="settingsNavPanel"
          aria-labelledby="settings-page-title"
        >
          <div class="settingsNavHead">
            <button
              ref={drawerCloseRef}
              type="button"
              class="ui-button ui-button-secondary ui-button-sm text-sm settingsNavClose"
              aria-label={t("spaceShell.closeMenu")}
              onClick={() => closeDrawer()}
            >
              <UiIcon name="close" />
            </button>
          </div>
          <RowList
            label={t("settings.title")}
            labelledBy="settings-page-title"
          >
            <For each={settingsSections}>
              {(section) => (
                <RowListItem
                  main={section.id === "history"
                    ? (
                      <RowListLink
                        href={spaceHistoryPath(spaceId())}
                        primary={label(section)}
                        chevron
                      />
                    )
                    : (
                      <RowListButton
                        primary={label(section)}
                        chevron
                        ariaLabel={label(section)}
                        onActivate={() => selectSection(section.id)}
                      />
                    )}
                />
              )}
            </For>
          </RowList>
        </nav>
        <Show when={drawerOpen()}>
          <button
            type="button"
            class="drawerBackdrop"
            aria-label={t("spaceShell.closeMenu")}
            onClick={() => closeDrawer()}
          />
        </Show>
        <main>
          <h1 class="ui-sr-only" id="settings-page-title">
            {t("settings.title")}
          </h1>
          <div class="settingsMenuRow">
            <button
              ref={menuButtonRef}
              type="button"
              class="ui-button ui-button-secondary text-sm settingsMenuButton"
              aria-label={t("settings.menu", { section: activeLabel() })}
              aria-expanded={drawerOpen()}
              aria-controls="settings-nav"
              onClick={() => setDrawerOpen((open) => !open)}
            >
              <UiIcon name="menu" />
              <span>{activeLabel()}</span>
            </button>
          </div>
          {/* Panel-local spinner: settings content stays mounted on refetch. */}
          <Show when={spaceLoading()}>
            <div class="settingsMain surface" aria-busy="true">
              <LocalBusyIndicator label={t("settings.loadingSpace")} />
            </div>
          </Show>
          <Show when={spaceError()}>
            <div class="ui-alert ui-alert-error">
              {t("settings.failedLoadSpace", {
                error: message(spaceError(), "settings.unknownError"),
              })}
            </div>
          </Show>
          <Show when={space()}>
            {(current) => (
              <>
                <Show when={active() === "general"}>
                  <div class="ui-stack">
                    <For each={[spaceId()]}>
                      {(settingsSpaceId) => (
                        <SpaceSettings
                          space={current()}
                          section="general"
                          onSave={saveSpace(settingsSpaceId)}
                          onTestConnection={testConnection(settingsSpaceId)}
                        />
                      )}
                    </For>
                    <section class="settingsMain surface">
                      <h2>{t("settings.language")}</h2>
                      <label>
                        <span class="ui-sr-only">{t("settings.language")}</span>
                        <select
                          value={locale()}
                          aria-label={t("settings.language")}
                          onChange={(event) =>
                            void setLocalePreference(
                              event.currentTarget.value as "en" | "ja",
                            )}
                        >
                          <option value="en">
                            {t("settings.language.english")}
                          </option>
                          <option value="ja">
                            {t("settings.language.japanese")}
                          </option>
                        </select>
                      </label>
                    </section>
                    <Show when={current().space_version}>
                      <p class="ui-muted">
                        <small>{current().space_version}</small>
                      </p>
                    </Show>
                  </div>
                </Show>
                <Show when={active() === "storage"}>
                  <For each={[spaceId()]}>
                    {(settingsSpaceId) => (
                      <SpaceSettings
                        space={current()}
                        section="storage"
                        onSave={saveSpace(settingsSpaceId)}
                        onTestConnection={testConnection(settingsSpaceId)}
                      />
                    )}
                  </For>
                </Show>
              </>
            )}
          </Show>

          <Show when={active() === "members"}>
            <section
              class="settingsMain surface"
              aria-busy={membersLoading() || !!memberMutationId() || undefined}
            >
              <h2 ref={membersHeadingRef} tabindex="-1">
                {t("settings.section.members")}
              </h2>
              <div class="settingsGrid">
                <label>
                  {t("settings.invitationLabel")}
                  <input
                    value={inviteLabel()}
                    disabled={invitePending() || !!confirmation()}
                    onInput={(e) => {
                      clearInvitationResult();
                      setInviteLabel(e.currentTarget.value);
                    }}
                  />
                </label>
                <label>
                  {t("settings.role")}
                  <select
                    value={inviteRole()}
                    disabled={invitePending() || !!confirmation()}
                    onChange={(e) => {
                      clearInvitationResult();
                      setInviteRole(e.currentTarget.value as ManagedRole);
                    }}
                  >
                    <For each={managedRoles}>
                      {(role) => (
                        <option value={role}>
                          {role} —{" "}
                          {t(`settings.role.${role}` as TranslationKey)}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
              </div>
              <button
                class="btn primary"
                type="button"
                disabled={invitePending() || !!confirmation()}
                aria-busy={invitePending() || undefined}
                onClick={invite}
              >
                <Show when={invitePending()}>
                  <ButtonSpinner />
                </Show>
                {t("settings.invite")}
              </button>
              <Show when={inviteResult()}>
                {(result) => (
                  <p class="ui-alert ui-alert-success">
                    <span>
                      {result().label} · {t(
                        `settings.role.${result().role}` as TranslationKey,
                      )}
                    </span>
                    <br />
                    {t("settings.invitationUrl")}: <code>{result().url}</code>
                  </p>
                )}
              </Show>
              <Show when={inviteError() && !confirmation()}>
                <p class="ui-alert ui-alert-error" role="alert">
                  {inviteError()}
                </p>
              </Show>
              <Show when={memberError()}>
                <p class="ui-alert ui-alert-error" role="alert">
                  {memberError()}
                </p>
              </Show>
              <Show when={membersLoading()}>
                <LocalBusyIndicator label={t("settings.loadingMembers")} />
              </Show>
              <Show when={membersError()}>
                <p class="ui-alert ui-alert-error">
                  {t("settings.failedLoadMembers", {
                    error: message(membersError(), "settings.unknownError"),
                  })}
                </p>
              </Show>
              <Show
                when={memberList().length > 0}
                fallback={
                  <Show when={!membersLoading() && !membersError()}>
                    <p class="ui-muted">{t("settings.noMembers")}</p>
                  </Show>
                }
              >
                <div class="ui-table-wrapper overflow-x-auto">
                  <table class="ui-table membersTable">
                    <thead class="ui-table-head">
                      <tr>
                        <th class="ui-table-header-cell" scope="col">
                          {t("settings.member")}
                        </th>
                        <th class="ui-table-header-cell" scope="col">
                          {t("settings.role")}
                        </th>
                        <th class="ui-table-header-cell" scope="col">
                          {t("settings.memberState")}
                        </th>
                        <th class="ui-table-header-cell" scope="col">
                          {t("formTable.actions")}
                        </th>
                      </tr>
                    </thead>
                    <tbody class="ui-table-body">
                      <For each={memberList()}>
                        {(member: SpaceMember) => {
                          const principalId = member.principal.principal_id;
                          const displayName = confirmationMemberName(member);
                          const canManage = member.role !== "owner" &&
                            member.principal.state !== "revoked";
                          return (
                            <tr
                              class="ui-table-row"
                              aria-busy={memberMutationId() === principalId ||
                                undefined}
                            >
                              <td class="ui-table-cell membersNameCell">
                                <span class="membersPrimary">
                                  {displayName}
                                </span>
                              </td>
                              <td class="ui-table-cell">
                                <select
                                  value={member.role}
                                  disabled={!canManage || membersLoading() ||
                                    !!memberMutationId() || !!confirmation()}
                                  aria-label={t("settings.role")}
                                  onChange={(e) =>
                                    requestRoleChange(
                                      member,
                                      e.currentTarget.value as ManagedRole,
                                      e.currentTarget,
                                    )}
                                >
                                  <For each={managedRoles}>
                                    {(role) => (
                                      <option value={role}>
                                        {role} — {t(
                                          `settings.role.${role}` as TranslationKey,
                                        )}
                                      </option>
                                    )}
                                  </For>
                                </select>
                                <Show
                                  when={memberMutationId() === principalId}
                                >
                                  <span class="membersActionProgress">
                                    <ButtonSpinner />
                                  </span>
                                </Show>
                              </td>
                              <td class="ui-table-cell">
                                {member.principal.state}
                              </td>
                              <td class="ui-table-cell">
                                <button
                                  class="btn danger"
                                  type="button"
                                  disabled={!canManage || membersLoading() ||
                                    !!memberMutationId() || !!confirmation()}
                                  onClick={(event) =>
                                    requestRevoke(member, event.currentTarget)}
                                >
                                  {t("settings.revoke")}
                                </button>
                              </td>
                            </tr>
                          );
                        }}
                      </For>
                    </tbody>
                  </table>
                </div>
                <details class="settingsAdvanced">
                  <summary>{t("settings.advancedDetails")}</summary>
                  <dl class="ui-stack-sm">
                    <For each={memberList()}>
                      {(member: SpaceMember) => (
                        <div>
                          <dt class="ui-label">
                            {member.principal.display_name?.trim() ||
                              t("common.untitled")}
                          </dt>
                          <dd class="ui-muted">
                            <span class="ui-sr-only">
                              {t("settings.memberId")}:{" "}
                            </span>
                            <code>{member.principal.principal_id}</code>
                          </dd>
                        </div>
                      )}
                    </For>
                  </dl>
                </details>
              </Show>
            </section>
          </Show>

          <Show when={active() === "credentials"}>
            <section class="settingsMain surface">
              <CredentialSettings />
            </section>
          </Show>
          <Show when={active() === "audit"}>
            <section class="settingsMain surface">
              <h2>{t("settings.section.audit")}</h2>
              <SpaceAuditLogViewer spaceId={spaceId()} />
            </section>
          </Show>
          <Show when={active() === "history"}>
            <section class="settingsMain surface">
              <h2>{t("settings.section.history")}</h2>
              <a
                class="btn primary"
                href={spaceHistoryPath(spaceId())}
              >
                {t("settings.section.history")}
              </a>
            </section>
          </Show>
        </main>
      </div>
      <ConfirmDestructiveAction
        open={!!confirmation()}
        title={confirmationTitle()}
        body={confirmationBody()}
        confirmLabel={confirmationLabel()}
        confirmTone={confirmation()?.kind === "revoke" ? "danger" : "primary"}
        busy={confirmationBusy() || invitePending()}
        error={confirmationError()}
        returnFocus={() => {
          if (focusMembersHeadingAfterClose) {
            focusMembersHeadingAfterClose = false;
            confirmationReturnTarget = undefined;
            return membersHeadingRef;
          }
          const target = confirmationReturnTarget;
          confirmationReturnTarget = undefined;
          return target;
        }}
        onConfirm={() => void confirmMemberAction()}
        onClose={closeConfirmation}
      />
    </>
  );
}
