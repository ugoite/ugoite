use anyhow::{anyhow, bail, Result};
use opendal::Operator;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use ugoite_core::error::{AppError, ErrorCode};
use ugoite_storage::{
    CasOutcome, CreateOutcome, OpendalPublicationStore, OpendalStorage, PublicationError,
    PublicationStore, SpaceKey, StorageBackend,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalePreference {
    En,
    Ja,
}

/// A saved model connection profile. The API key is never stored here:
/// browsers keep it in session memory and the CLI in its credential store.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkProfile {
    pub id: String,
    pub provider: String,
    pub base_url: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    pub generation: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct UserPreferences {
    pub selected_space_id: Option<String>,
    pub locale: Option<LocalePreference>,
    /// Work request availability for this account. Unset means enabled.
    pub work_enabled: Option<bool>,
    /// Saved model connection profile (metadata only, never the API key).
    pub work_profile: Option<WorkProfile>,
}

const USER_PREFERENCE_FIELDS: &[&str] = &[
    "selected_space_id",
    "locale",
    "work_enabled",
    "work_profile",
];

fn validate_work_profile(profile: &WorkProfile) -> Result<()> {
    let invalid = |message: &str| invalid_patch_error(format!("work_profile: {message}"));
    if profile.id.trim().is_empty() {
        return Err(invalid("id must not be empty"));
    }
    if profile.provider.trim().is_empty() {
        return Err(invalid("provider must not be empty"));
    }
    if profile.model_id.trim().is_empty() {
        return Err(invalid("model_id must not be empty"));
    }
    if profile.generation == 0 {
        return Err(invalid("generation must be at least 1"));
    }
    if profile
        .effort
        .as_deref()
        .is_some_and(|effort| effort.trim().is_empty())
    {
        return Err(invalid("effort must not be empty when set"));
    }
    if profile.max_output_tokens == Some(0) {
        return Err(invalid("max_output_tokens must be positive when set"));
    }
    let url = profile.base_url.trim();
    let (scheme, rest) = url
        .split_once("://")
        .ok_or_else(|| invalid("base_url must be an absolute URL"))?;
    let authority = rest.split('/').next().unwrap_or_default();
    let bare_host = if let Some(end) = authority.strip_prefix('[').and_then(|a| a.find(']')) {
        &authority[1..=end]
    } else {
        authority.split(':').next().unwrap_or_default()
    };
    let is_loopback = bare_host == "localhost"
        || bare_host == "::1"
        || (bare_host.starts_with("127.")
            && bare_host
                .split('.')
                .all(|octet| !octet.is_empty() && octet.bytes().all(|b| b.is_ascii_digit())));
    let well_formed = !authority.is_empty()
        && !rest.contains('@')
        && !rest.contains(['?', '#'])
        && (scheme == "https" || (scheme == "http" && is_loopback));
    if !well_formed {
        return Err(invalid(
            "base_url must be an https URL (http only for loopback) without credentials, query, or fragment",
        ));
    }
    Ok(())
}

fn invalid_patch_error(message: impl std::fmt::Display) -> anyhow::Error {
    AppError::invalid_input(
        ErrorCode::InvalidInput,
        format!("Invalid preferences patch: {message}"),
    )
    .into()
}

fn hashed_user_segment(user_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(user_id.as_bytes());
    hex::encode(hasher.finalize())
}

fn preferences_path_for_hash(user_hash: &str) -> String {
    format!("users/{user_hash}/preferences.json")
}

fn preferences_path(user_id: &str) -> String {
    let user_hash = hashed_user_segment(user_id);
    preferences_path_for_hash(&user_hash)
}

fn validate_patch(patch: &Value) -> Result<&serde_json::Map<String, Value>> {
    let Some(patch_obj) = patch.as_object() else {
        return Err(invalid_patch_error("payload must be a JSON object"));
    };

    for key in patch_obj.keys() {
        if !USER_PREFERENCE_FIELDS.contains(&key.as_str()) {
            return Err(invalid_patch_error(format!(
                "Unknown preference field: {key}"
            )));
        }
    }

    Ok(patch_obj)
}

fn apply_patch(current: UserPreferences, patch: &Value) -> Result<UserPreferences> {
    let patch_obj = validate_patch(patch)?;
    let mut merged = serde_json::to_value(current)?;
    let Some(merged_obj) = merged.as_object_mut() else {
        return Err(anyhow!("preferences payload must serialize to an object"));
    };
    for (key, value) in patch_obj {
        merged_obj.insert(key.clone(), value.clone());
    }
    let preferences: UserPreferences = serde_json::from_value(merged)
        .map_err(|error| invalid_patch_error(format!("invalid field value: {error}")))?;
    if let Some(profile) = &preferences.work_profile {
        validate_work_profile(profile)?;
    }
    Ok(preferences)
}

async fn get_user_preferences_with_storage<S: StorageBackend + ?Sized>(
    storage: &S,
    user_id: &str,
) -> Result<UserPreferences> {
    let path = preferences_path(user_id);
    if !storage.exists(&path).await? {
        return Ok(UserPreferences::default());
    }
    storage.read_json(&path).await
}

pub async fn get_user_preferences(op: &Operator, user_id: &str) -> Result<UserPreferences> {
    let storage = OpendalStorage::from_operator(op);
    get_user_preferences_with_storage(&storage, user_id).await
}

async fn patch_user_preferences_with_publication(
    operator: &Operator,
    user_id: &str,
    patch: &Value,
) -> Result<UserPreferences> {
    let user_hash = hashed_user_segment(user_id);
    let key = SpaceKey::parse(&preferences_path_for_hash(&user_hash))?;
    let publication = OpendalPublicationStore::new(operator.clone());

    // Preferences are an operator-level mutable object rather than a Catalog
    // Head. Keep their merge operation on the same exact-read/CAS contract so
    // concurrent patches cannot silently discard one another.
    const MAX_CAS_ATTEMPTS: usize = 8;
    for _attempt in 0..MAX_CAS_ATTEMPTS {
        let current = publication
            .load(&key)
            .await
            .map_err(|error| anyhow!("load user preferences: {error}"))?;
        let current_preferences = match current.as_ref() {
            Some(object) => serde_json::from_slice::<UserPreferences>(&object.bytes)?,
            None => UserPreferences::default(),
        };
        let preferences = apply_patch(current_preferences, patch)?;
        let bytes = serde_json::to_vec_pretty(&preferences)?;

        let write_result = match current.as_ref() {
            None => publication
                .create(&key, bytes)
                .await
                .map(|outcome| match outcome {
                    CreateOutcome::Created => Ok(()),
                    CreateOutcome::AlreadyExists => Err(()),
                }),
            Some(object) => publication
                .compare_and_swap(&key, &object.revision, bytes)
                .await
                .map(|outcome| match outcome {
                    CasOutcome::Replaced => Ok(()),
                    CasOutcome::RevisionMismatch => Err(()),
                }),
        };

        match write_result {
            Ok(Ok(())) => return Ok(preferences),
            Ok(Err(())) => continue,
            Err(PublicationError::OutcomeUnknown(write_error)) => {
                // A transport error may occur after the backend committed the
                // write. Reconcile by exact read before retrying or reporting
                // failure; this preserves the successful result when known.
                match publication.load(&key).await {
                    Ok(Some(object)) => {
                        let observed: UserPreferences = serde_json::from_slice(&object.bytes)?;
                        if observed == preferences {
                            return Ok(preferences);
                        }
                    }
                    Ok(None) => {}
                    Err(read_error) => {
                        return Err(anyhow!(
                            "preference write outcome is unknown and exact reconciliation failed: {write_error}; {read_error}"
                        ));
                    }
                }
            }
            Err(PublicationError::InvalidKey(error)) => return Err(error.into()),
            Err(PublicationError::Backend(error)) => {
                return Err(anyhow!("write user preferences: {error}"));
            }
        }
    }

    bail!("user preferences changed concurrently; retry the operation")
}

pub async fn patch_user_preferences(
    op: &Operator,
    user_id: &str,
    patch: &Value,
) -> Result<UserPreferences> {
    crate::authorization::Authorizer::new(op.clone()).ensure_authoritative_mutation_contract()?;
    ugoite_storage::verify_publication_mutation_contract(op)
        .await
        .map_err(crate::iceberg_store::storage_mutation_unavailable)?;
    patch_user_preferences_with_publication(op, user_id, patch).await
}

#[cfg(test)]
mod tests {
    use super::{apply_patch, LocalePreference, UserPreferences};
    use serde_json::json;
    use ugoite_core::error::{AppError, ErrorCode, ErrorKind};

    #[test]
    fn invalid_preference_patches_are_client_validation_errors() {
        for patch in [
            json!(["ja"]),
            json!({"unknown_key": "value"}),
            json!({"locale": "fr"}),
            json!({"locale": 42}),
            json!({"selected_space_id": 42}),
        ] {
            let error = apply_patch(UserPreferences::default(), &patch)
                .expect_err("invalid patch should be rejected");
            let app_error = error
                .downcast_ref::<AppError>()
                .expect("validation should preserve its application error");
            assert_eq!(app_error.kind(), ErrorKind::InvalidInput);
            assert_eq!(app_error.code(), ErrorCode::InvalidInput);
        }
    }

    #[test]
    fn valid_preference_patches_merge_without_replacing_other_fields() {
        let current = UserPreferences {
            selected_space_id: Some("space-a".to_string()),
            locale: Some(LocalePreference::En),
            ..UserPreferences::default()
        };
        let updated =
            apply_patch(current, &json!({"locale": "ja"})).expect("valid patch should be accepted");
        assert_eq!(updated.selected_space_id.as_deref(), Some("space-a"));
        assert_eq!(updated.locale, Some(LocalePreference::Ja));
    }

    #[test]
    fn work_profile_patches_merge_and_validate() {
        let profile = json!({
            "id": "personal",
            "provider": "openai",
            "base_url": "https://api.openai.com/v1",
            "model_id": "gpt-5.4-mini",
            "generation": 1
        });
        let updated = apply_patch(
            UserPreferences::default(),
            &json!({"work_profile": profile.clone(), "work_enabled": false}),
        )
        .expect("valid work profile should be accepted");
        assert_eq!(updated.work_enabled, Some(false));
        let saved = updated.work_profile.clone().expect("profile saved");
        assert_eq!(saved.model_id, "gpt-5.4-mini");
        assert_eq!(saved.generation, 1);
        // Loopback http is accepted for local endpoints.
        let local = apply_patch(
            UserPreferences::default(),
            &json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "http://127.0.0.1:11434/v1", "model_id": "local", "generation": 1}}),
        )
        .expect("loopback base_url should be accepted");
        assert_eq!(
            local.work_profile.expect("profile saved").base_url,
            "http://127.0.0.1:11434/v1"
        );
        // Clearing the profile keeps the enabled flag.
        let cleared = apply_patch(updated, &json!({"work_profile": null}))
            .expect("clearing the profile should be accepted");
        assert_eq!(cleared.work_profile, None);
        assert_eq!(cleared.work_enabled, Some(false));
        for patch in [
            json!({"work_enabled": "yes"}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "http://api.openai.com/v1", "model_id": "m", "generation": 1}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://api.openai.com/v1?key=x", "model_id": "m", "generation": 1}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://user:pw@api.openai.com/v1", "model_id": "m", "generation": 1}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://api.openai.com/v1", "model_id": " ", "generation": 1}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://api.openai.com/v1", "model_id": "m", "generation": 1, "api_key": "secret"}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://api.openai.com/v1", "model_id": "m", "generation": 0}}),
            json!({"work_profile": {"id": "personal", "provider": "openai", "base_url": "https://api.openai.com/v1", "model_id": "m", "generation": 1, "effort": " "}}),
        ] {
            let error = apply_patch(UserPreferences::default(), &patch)
                .expect_err("invalid work patch should be rejected");
            let app_error = error
                .downcast_ref::<AppError>()
                .expect("validation should preserve its application error");
            assert_eq!(app_error.kind(), ErrorKind::InvalidInput);
        }
    }
}
