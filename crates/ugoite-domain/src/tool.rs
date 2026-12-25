//! Portable contracts for running an HTML Tool against Knowledge.
//!
//! A Tool is still a Form-backed Entry. These values describe the capability
//! ceiling selected for one launch; they are not credentials or ACL grants.

use crate::id::{FieldId, FormId, RevisionId, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub const HTML_TOOL_SEMANTIC_ROLE: &str = "ugoite.tool.html";
pub const MAX_TOOL_SCOPE_FORMS: usize = 1_024;
pub const MAX_TOOL_SCOPE_ENTRIES: usize = 10_000;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
pub enum ToolEntryGrant {
    None,
    AllCurrent,
    Only { entry_ids: BTreeSet<String> },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolFormAccess {
    pub read: ToolEntryGrant,
    pub create: bool,
    pub update: ToolEntryGrant,
}

impl ToolFormAccess {
    fn validate(&self) -> Result<(), ToolScopeError> {
        if !entry_grant_is_subset(&self.update, &self.read) {
            return Err(ToolScopeError::UpdateExceedsRead);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
pub enum ToolAccessScope {
    /// Use the caller's current Knowledge permissions for this launch.
    Caller,
    /// Use the caller's current Knowledge permissions for reads only.
    CallerReadOnly,
    /// Intersect the listed stable Form and Entry IDs with current ACLs.
    Restricted {
        forms: BTreeMap<FormId, ToolFormAccess>,
    },
}

impl ToolAccessScope {
    /// Return a launch ceiling that preserves its read grant and removes every
    /// create and update grant.
    pub fn read_only(&self) -> Self {
        match self {
            Self::Caller | Self::CallerReadOnly => Self::CallerReadOnly,
            Self::Restricted { forms } => Self::Restricted {
                forms: forms
                    .iter()
                    .map(|(form_id, access)| {
                        (
                            *form_id,
                            ToolFormAccess {
                                read: access.read.clone(),
                                create: false,
                                update: ToolEntryGrant::None,
                            },
                        )
                    })
                    .collect(),
            },
        }
    }

    pub fn validate(&self) -> Result<(), ToolScopeError> {
        let Self::Restricted { forms } = self else {
            return Ok(());
        };
        if forms.len() > MAX_TOOL_SCOPE_FORMS {
            return Err(ToolScopeError::TooManyForms);
        }
        let entry_count = forms
            .values()
            .map(|access| {
                grant_entry_count(&access.read).saturating_add(grant_entry_count(&access.update))
            })
            .fold(0usize, usize::saturating_add);
        if entry_count > MAX_TOOL_SCOPE_ENTRIES {
            return Err(ToolScopeError::TooManyEntries);
        }
        for access in forms.values() {
            access.validate()?;
            for grant in [&access.read, &access.update] {
                if let ToolEntryGrant::Only { entry_ids } = grant {
                    for entry_id in entry_ids {
                        crate::id::validate_entry_id(entry_id)
                            .map_err(|_| ToolScopeError::InvalidEntryId)?;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn form_access(&self, form_id: FormId) -> Option<&ToolFormAccess> {
        match self {
            Self::Caller | Self::CallerReadOnly => None,
            Self::Restricted { forms } => forms.get(&form_id),
        }
    }

    /// Schema access is needed to render fields for any permitted operation.
    pub fn allows_form_schema(&self, form_id: FormId) -> bool {
        match self {
            Self::Caller | Self::CallerReadOnly => true,
            Self::Restricted { forms } => forms.get(&form_id).is_some_and(|access| {
                access.create || !matches!(&access.read, ToolEntryGrant::None)
            }),
        }
    }

    /// Whether this launch allows an operation against a Form or Entry.
    /// This is a per-launch ceiling; callers must still apply the current ACL.
    pub fn allows(&self, form_id: FormId, entry_id: Option<&str>, action: ToolAction) -> bool {
        if matches!(action, ToolAction::Create) && entry_id.is_some() {
            return false;
        }
        match self {
            Self::Caller => return true,
            Self::CallerReadOnly => return action == ToolAction::Read,
            Self::Restricted { .. } => {}
        }
        let Self::Restricted { forms } = self else {
            return false;
        };
        let Some(access) = forms.get(&form_id) else {
            return false;
        };
        let grant = match action {
            ToolAction::Read => &access.read,
            ToolAction::Create => return access.create && entry_id.is_none(),
            ToolAction::Update => &access.update,
        };
        match grant {
            ToolEntryGrant::None => false,
            ToolEntryGrant::AllCurrent => action != ToolAction::Create,
            ToolEntryGrant::Only { entry_ids } => {
                entry_id.is_some_and(|entry_id| entry_ids.contains(entry_id))
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolAction {
    Read,
    Create,
    Update,
}

fn grant_entry_count(grant: &ToolEntryGrant) -> usize {
    match grant {
        ToolEntryGrant::Only { entry_ids } => entry_ids.len(),
        ToolEntryGrant::None | ToolEntryGrant::AllCurrent => 0,
    }
}

fn entry_grant_is_subset(candidate: &ToolEntryGrant, ceiling: &ToolEntryGrant) -> bool {
    match (candidate, ceiling) {
        (ToolEntryGrant::None, _) => true,
        (ToolEntryGrant::AllCurrent, ToolEntryGrant::AllCurrent) => true,
        (ToolEntryGrant::Only { .. }, ToolEntryGrant::AllCurrent) => true,
        (ToolEntryGrant::Only { entry_ids }, ToolEntryGrant::Only { entry_ids: ceiling }) => {
            entry_ids.is_subset(ceiling)
        }
        (ToolEntryGrant::AllCurrent, ToolEntryGrant::Only { .. })
        | (ToolEntryGrant::AllCurrent, ToolEntryGrant::None)
        | (ToolEntryGrant::Only { .. }, ToolEntryGrant::None) => false,
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolRunContext {
    pub space_id: SpaceId,
    pub tool_entry_id: String,
    pub tool_revision_id: RevisionId,
    pub access: ToolAccessScope,
}

/// Claims signed by Ugoite when a user opens a Tool. The signature makes the
/// launch ceiling immutable to Tool code while the principal binding keeps a
/// capability from being reused by another authenticated user.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolRunCapabilityClaims {
    pub context: ToolRunContext,
    pub principal_id: Uuid,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolFieldValue {
    pub field_id: FieldId,
    pub value: Value,
}

impl ToolRunContext {
    pub fn validate(&self) -> Result<(), ToolScopeError> {
        crate::id::validate_entry_id(&self.tool_entry_id)
            .map_err(|_| ToolScopeError::InvalidToolEntryId)?;
        self.access.validate()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ToolScopeError {
    TooManyForms,
    TooManyEntries,
    UpdateExceedsRead,
    InvalidToolEntryId,
    InvalidEntryId,
}

impl std::fmt::Display for ToolScopeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooManyForms => formatter.write_str("Tool scope contains too many Forms"),
            Self::TooManyEntries => formatter.write_str("Tool scope contains too many Entries"),
            Self::UpdateExceedsRead => {
                formatter.write_str("Tool update scope must be contained in its read scope")
            }
            Self::InvalidToolEntryId => formatter.write_str("Tool Entry ID is invalid"),
            Self::InvalidEntryId => formatter.write_str("Tool scope Entry ID is invalid"),
        }
    }
}

impl std::error::Error for ToolScopeError {}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn restricted_scope_round_trips_stable_ids_and_actions() {
        let form_id = FormId::from_uuid(Uuid::from_u128(1));
        let entry_id = Uuid::from_u128(2).to_string();
        let scope = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ToolFormAccess {
                    read: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([entry_id]),
                    },
                    create: false,
                    update: ToolEntryGrant::None,
                },
            )]),
        };

        let encoded = serde_json::to_value(&scope).expect("scope JSON");
        let decoded: ToolAccessScope = serde_json::from_value(encoded).expect("scope decode");
        assert_eq!(decoded, scope);
        assert_eq!(
            scope.form_access(form_id).map(|access| access.create),
            Some(false)
        );
    }

    #[test]
    fn caller_read_only_scope_preserves_reads_and_denies_mutations() {
        let form_id = FormId::from_uuid(Uuid::from_u128(21));
        let entry_id = Uuid::from_u128(22).to_string();
        let scope = ToolAccessScope::CallerReadOnly;

        assert_eq!(
            serde_json::to_value(&scope).expect("scope JSON"),
            serde_json::json!({ "kind": "caller_read_only" })
        );
        assert!(scope.allows_form_schema(form_id));
        assert!(scope.allows(form_id, Some(&entry_id), ToolAction::Read));
        assert!(!scope.allows(form_id, None, ToolAction::Create));
        assert!(!scope.allows(form_id, Some(&entry_id), ToolAction::Update));
    }

    #[test]
    fn scope_rejects_oversized_entry_allow_lists() {
        let form_id = FormId::from_uuid(Uuid::from_u128(1));
        let entries = (1..=MAX_TOOL_SCOPE_ENTRIES + 1)
            .map(|value| Uuid::from_u128(value as u128).to_string())
            .collect();
        let scope = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ToolFormAccess {
                    read: ToolEntryGrant::Only { entry_ids: entries },
                    create: false,
                    update: ToolEntryGrant::None,
                },
            )]),
        };
        assert_eq!(scope.validate(), Err(ToolScopeError::TooManyEntries));
    }

    #[test]
    fn restricted_scope_allows_only_the_selected_action_and_entry() {
        let form_id = FormId::from_uuid(Uuid::from_u128(1));
        let first = Uuid::from_u128(2).to_string();
        let second = Uuid::from_u128(3).to_string();
        let scope = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ToolFormAccess {
                    read: ToolEntryGrant::AllCurrent,
                    create: true,
                    update: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([first.clone()]),
                    },
                },
            )]),
        };

        assert!(scope.allows(form_id, Some(&second), ToolAction::Read));
        assert!(scope.allows(form_id, None, ToolAction::Create));
        assert!(scope.allows(form_id, Some(&first), ToolAction::Update));
        assert!(!scope.allows(form_id, Some(&second), ToolAction::Update));
        assert!(!scope.allows(
            FormId::from_uuid(Uuid::from_u128(4)),
            None,
            ToolAction::Create
        ));
    }

    #[test]
    fn restricted_scope_requires_update_to_be_inside_read_scope() {
        let form_id = FormId::from_uuid(Uuid::from_u128(11));
        let readable = Uuid::from_u128(12).to_string();
        let writable = Uuid::from_u128(13).to_string();
        let scope = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ToolFormAccess {
                    read: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([readable]),
                    },
                    create: false,
                    update: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([writable]),
                    },
                },
            )]),
        };
        assert_eq!(scope.validate(), Err(ToolScopeError::UpdateExceedsRead));
    }
}
