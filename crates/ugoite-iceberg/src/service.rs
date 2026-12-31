use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use fs2::FileExt;
use futures::TryStreamExt;
use hmac::{Hmac, KeyInit, Mac};
use opendal::options::WriteOptions;
use opendal::{EntryMode, ErrorKind, Operator};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::task::JoinHandle;
use uuid::Uuid;

type HmacSha256 = Hmac<sha2::Sha256>;

const CHANGE_PAGE_DEFAULT_LIMIT: usize = 50;
const CHANGE_PAGE_MAX_LIMIT: usize = 100;
const CHANGE_INSPECT_DEFAULT_TARGET_LIMIT: usize = 10;
const CHANGE_INSPECT_MAX_PUBLICATIONS: usize = 10_000;
const CHANGE_QUERY_MAX_REVISION_READS: usize = crate::MAX_NORMAL_READ_ROWS;
const CHANGE_QUERY_SORT_MAX_PUBLICATIONS: usize = 10_000;
const RUN_INSPECT_DEFAULT_LIMIT: usize = 10;
const RUN_UNDO_PREVIEW_MAX_CHANGES: usize = 100;
const TOOL_RUN_CAPABILITY_MAX_PAYLOAD_BYTES: usize = 1_000_000;
const TOOL_RUN_CAPABILITY_MAX_TOKEN_BYTES: usize = 1_400_000;
const TOOL_PACKAGE_PUBLISH_ATTEMPT_TTL: Duration = Duration::from_secs(10 * 60);
// One accepted Package closure is at most 32 MiB. Staging budgets cap request
// memory at 128 MiB process-wide and 64 MiB per Space; finalization is
// serialized and builds at most one additional 32 MiB closure at a time.
const TOOL_PACKAGE_PUBLISH_MAX_ATTEMPTS: usize = 16;
const TOOL_PACKAGE_PUBLISH_MAX_ATTEMPTS_PER_ACTOR: usize = 2;
const TOOL_PACKAGE_PUBLISH_MAX_RECEIPTS: usize = 512;
const TOOL_PACKAGE_PUBLISH_MAX_REUSE_SOURCES: usize = 256;
const TOOL_PACKAGE_PUBLISH_MAX_DRAFT_BYTES: usize = 1_000_000;
const TOOL_PACKAGE_PUBLISH_MAX_ACTIVE_STAGING_BYTES: u64 = 128 * 1024 * 1024;
const TOOL_PACKAGE_PUBLISH_MAX_SPACE_STAGING_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolPackageRevisionRef {
    pub entry_id: String,
    pub revision_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolPackagePublishPrepareRequest {
    pub form_id: FormId,
    pub form_version: u32,
    #[serde(default)]
    pub entry_id: Option<String>,
    #[serde(default)]
    pub parent_revision_id: Option<String>,
    /// Exact UTF-8 bytes of the canonical OCI Image Manifest.
    pub manifest: String,
    #[serde(default)]
    pub fields: BTreeMap<String, Value>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub extra_attributes: BTreeMap<String, Value>,
    #[serde(default)]
    pub reuse_from: Vec<ToolPackageRevisionRef>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolPackagePublishAttemptRequest {
    pub attempt_id: Uuid,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPackagePublishBlob {
    pub digest: ToolPackageDigest,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPackagePublishPrepareResult {
    pub attempt_id: Uuid,
    pub entry_id: String,
    pub change_id: String,
    pub root_digest: ToolPackageDigest,
    pub required_blobs: Vec<ToolPackagePublishBlob>,
    pub expires_at_micros: i64,
}

#[derive(Clone, Debug)]
struct ToolPackagePublishAttempt {
    attempt_id: Uuid,
    space_id: String,
    actor_principal_id: Uuid,
    subject_principal_id: Uuid,
    form_id: FormId,
    form_version: u32,
    entry_id: String,
    parent_revision_id: Option<String>,
    package_field_name: String,
    fields: BTreeMap<String, Value>,
    tags: Vec<String>,
    extra_attributes: BTreeMap<String, Value>,
    manifest_bytes: Vec<u8>,
    plan: ToolPackageManifestPlanV1,
    declared_blobs: BTreeMap<ToolPackageDigest, u64>,
    reuse_from: Vec<ToolPackageRevisionRef>,
    reusable_digests: BTreeSet<ToolPackageDigest>,
    uploaded_blobs: BTreeMap<ToolPackageDigest, Vec<u8>>,
    uploaded_bytes: u64,
    form_name: String,
    change_id: String,
    expires_at: Instant,
    commit_started: bool,
    finalizing: bool,
    committed: Option<ToolPackagePublishReceipt>,
    failed: bool,
}

#[derive(Clone, Debug)]
struct ToolPackagePublishReceipt {
    entry_id: String,
    revision_id: String,
    change_id: String,
}

#[derive(Debug, Eq, PartialEq, Serialize, Deserialize)]
struct ChangeHistoryPageToken {
    version: u32,
    space_id: String,
    position: crate::ChangeHistoryChainCursor,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    query_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sort_offset: Option<usize>,
}

#[derive(Debug, Eq, PartialEq, Serialize, Deserialize)]
struct ChangeInspectPageToken {
    version: u32,
    space_id: String,
    change_id: String,
    publication: PublicationRef,
    change: crate::ChangeDescriptor,
    scope_fingerprint: String,
    limit: usize,
    offset: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after_target: Option<(FormId, EntryId)>,
}

fn change_history_page_limit(requested: Option<usize>) -> Result<usize> {
    let limit = requested.unwrap_or(CHANGE_PAGE_DEFAULT_LIMIT);
    if !(1..=CHANGE_PAGE_MAX_LIMIT).contains(&limit) {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("limit must be between 1 and {CHANGE_PAGE_MAX_LIMIT}"),
        )
        .into());
    }
    Ok(limit)
}

fn run_inspect_page_limit(requested: Option<usize>) -> Result<usize> {
    let limit = requested.unwrap_or(RUN_INSPECT_DEFAULT_LIMIT);
    if !(1..=RUN_INSPECT_DEFAULT_LIMIT).contains(&limit) {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("limit must be between 1 and {RUN_INSPECT_DEFAULT_LIMIT}"),
        )
        .into());
    }
    Ok(limit)
}

fn validate_run_inspect_cursor(cursor: Option<&str>) -> Result<()> {
    if cursor.is_some_and(|cursor| cursor.is_empty() || cursor.len() > 16_384) {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "cursor must be a non-empty string no longer than 16384 bytes",
        )
        .into());
    }
    Ok(())
}

fn change_inspect_target_page(
    targets: BTreeMap<(FormId, EntryId), ugoite_domain::change_history::ChangeAffectedEntry>,
    offset: usize,
    limit: usize,
) -> Result<(
    Vec<ugoite_domain::change_history::ChangeAffectedEntry>,
    Option<usize>,
)> {
    if !(1..=CHANGE_INSPECT_DEFAULT_TARGET_LIMIT).contains(&limit) {
        bail!("Change inspection target page limit is invalid");
    }
    if offset > targets.len() {
        bail!("Change inspection cursor is beyond the end of the target list");
    }
    let target_count = targets.len();
    let next_offset = offset.saturating_add(limit);
    let next_offset = (target_count > next_offset).then_some(next_offset);
    Ok((
        targets.into_values().skip(offset).take(limit).collect(),
        next_offset,
    ))
}

fn canonical_entry_id(requested_id: Option<&str>) -> String {
    requested_id
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}

use crate::integrity::RealIntegrityProvider;
use crate::{
    asset,
    audit::AuditCheckpointConfig,
    authorization::{
        effective_actions_for_state, AuthorizationLease, AuthorizationState, Authorizer,
        ResourceKind, ResourceRef,
    },
    entry, form, iceberg_store, index, preferences, saved_sql, space,
};
use crate::{
    CheckpointIntegrityError, CheckpointUnavailable, PublicationRef, RevisionView, SpaceCheckpoint,
};
use ugoite_core::entry_query::{
    EntryCount, EntryCountRequest, EntryCursor, EntryFieldRef, EntryPage, EntryPageRequest,
    EntryProjection, EntryQueryError, EntryQueryScope, EntryResult,
};
use ugoite_core::error::{AppError, ErrorCode, ErrorKind as AppErrorKind};
use ugoite_core::query::EntryScope;
use ugoite_core::sql_query::{
    SqlContinuation, SqlQueryCountRequest, SqlQueryError, SqlQueryPage, SqlQueryPlan,
    SqlQueryPlanRequest, SqlQueryRequest,
};
use ugoite_domain::change::{ChangeCommand, ChangeSource, RunId};
use ugoite_domain::change_history::{
    diff_entry_change, summarize_change, ChangeHistoryQuery, ChangeInspection,
    ChangeTargetVisibility, EntryChangeEvidence,
};
use ugoite_domain::form::{sql_relation_name, FormDefinition};
use ugoite_domain::id::{
    validate_asset_id, validate_entry_id, validate_form_name, validate_revision_id,
    validate_space_id, validate_sql_id, EntryId, FormId,
};
use ugoite_domain::identity::{Action, PrincipalKind, PrincipalState, SpaceRole};
use ugoite_domain::tool::{
    ToolAccessScope, ToolAction, ToolEntryGrant, ToolFieldValue, ToolRunCapabilityClaims,
    ToolRunContext,
};
use ugoite_domain::tool_package::{
    inspect_tool_package_manifest_v1, validate_tool_package_v1, BuiltToolPackageV1,
    ToolPackageDigest, ToolPackageManifestPlanV1, TOOL_PACKAGE_MAX_MANIFEST_BYTES,
    TOOL_PACKAGE_MAX_TOTAL_BYTES, TOOL_PACKAGE_PROFILE_V1, TOOL_PACKAGE_SEMANTIC_ROLE,
};
use ugoite_domain::tool_runtime_profile::validate_tool_package_runtime_v1;
use ugoite_storage::{
    is_local_operator, operator_from_uri, operator_from_uri_with_endpoint, OpendalStorage,
    SpaceCatalogStore, StorageBackend, ToolPackageStore,
};

#[path = "service/sql_execution.rs"]
pub(super) mod sql_execution;

pub const MEMBERSHIP_MANAGED_SPACE_SETTING_KEYS: &[&str] = &[
    "admin_user_ids",
    "invitations",
    "member_roles",
    "members",
    "member_invitations",
    "membership_version",
    "owner_user_id",
];

/// Remove server-managed identity and secret material from a Space value
/// before exposing it through a public read surface.
pub fn sanitize_space_response(mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        // Persisted Space 0.1 metadata includes a local ID; public consumers
        // use the immutable identity explicitly named `space_uid`.
        object.remove("id");
        for key in ["hmac_key", "hmac_key_id", "last_rotation"] {
            object.remove(key);
        }
        if let Some(storage_config) = object.get_mut("storage_config") {
            redact_sensitive_storage_config(storage_config);
        }
        if let Some(settings) = object.get_mut("settings").and_then(Value::as_object_mut) {
            for key in MEMBERSHIP_MANAGED_SPACE_SETTING_KEYS {
                settings.remove(*key);
            }
        }
    }
    value
}

fn redact_sensitive_storage_config(value: &mut Value) {
    const REDACTED_KEYS: &[&str] = &[
        "access_key",
        "client_secret",
        "credential",
        "credentials",
        "password",
        "secret",
        "secret_access_key",
        "secret_key",
        "session_token",
        "token",
    ];

    match value {
        Value::Object(object) => {
            for key in REDACTED_KEYS {
                object.remove(*key);
            }
            for nested in object.values_mut() {
                redact_sensitive_storage_config(nested);
            }
        }
        Value::Array(items) => {
            for item in items {
                redact_sensitive_storage_config(item);
            }
        }
        _ => {}
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SpacePermission {
    Read,
    WriteContent,
    ManageSpace,
    ManageMembers,
}

const STORAGE_CONNECTION_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

impl space::StorageConnectionTestConfig {
    /// Parse either the direct request shape or the `{ "storage_config": ... }`
    /// envelope used by the REST and portable protocol adapters.
    pub fn from_payload(payload: &Value) -> Result<Self> {
        let value = payload
            .get("storage_config")
            .cloned()
            .unwrap_or_else(|| payload.clone());
        let object = value.as_object().ok_or_else(|| {
            AppError::invalid_input(ErrorCode::InvalidInput, "storage_config.uri is required")
        })?;
        let uri = object.get("uri").and_then(Value::as_str).ok_or_else(|| {
            AppError::invalid_input(ErrorCode::InvalidInput, "storage_config.uri is required")
        })?;
        let endpoint = match object.get("endpoint") {
            None | Some(Value::Null) => None,
            Some(Value::String(endpoint)) => Some(endpoint.clone()),
            Some(_) => {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "storage_config.endpoint must be a string",
                )
                .into());
            }
        };
        Ok(Self {
            uri: uri.to_string(),
            endpoint,
        })
    }
}

/// Probe a proposed storage binding through the same Rust service boundary
/// used by the server. Adapters provide only the request payload; they do not
/// parse provider-specific configuration or construct OpenDAL operators.
pub async fn probe_storage_connection(
    config: &space::StorageConnectionTestConfig,
) -> Result<Value> {
    let trimmed = config.uri.trim();
    if trimmed.is_empty() {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "storage_config.uri is required",
        )
        .into());
    }
    let mode = storage_connection_mode(trimmed)?;
    let endpoint = validate_storage_endpoint(config.endpoint.as_deref())?;
    if endpoint.is_some() && mode != "s3" {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "storage_config.endpoint is only supported for S3 storage",
        )
        .into());
    }
    let operator = operator_from_uri_with_endpoint(trimmed, endpoint)
        .map_err(map_operator_configuration_error)?;
    validate_required_storage_capabilities(&operator, mode)?;
    probe_storage_backend(&operator, mode, STORAGE_CONNECTION_PROBE_TIMEOUT).await?;
    Ok(json!({"status": "ok", "mode": mode}))
}

fn map_operator_configuration_error(error: anyhow::Error) -> anyhow::Error {
    if let Some(opendal_error) = error.downcast_ref::<opendal::Error>() {
        return map_storage_backend_error(opendal_error);
    }
    if error
        .chain()
        .any(|cause| cause.downcast_ref::<std::io::Error>().is_some())
    {
        return AppError::dependency_unavailable(
            ErrorCode::StorageConnectionFailed,
            format!("storage connection failed: {error}"),
        )
        .into();
    }
    AppError::invalid_input(
        ErrorCode::InvalidInput,
        format!("invalid storage configuration: {error}"),
    )
    .into()
}

fn map_storage_backend_error(error: &opendal::Error) -> anyhow::Error {
    match error.kind() {
        ErrorKind::PermissionDenied => AppError::forbidden("storage authentication failed").into(),
        ErrorKind::ConfigInvalid => AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("invalid storage configuration: {error}"),
        )
        .into(),
        ErrorKind::Unsupported => AppError::new(
            ugoite_core::error::ErrorKind::Unimplemented,
            ErrorCode::StorageMutationUnavailable,
            format!("storage backend does not support the required operation: {error}"),
        )
        .into(),
        _ => AppError::dependency_unavailable(
            ErrorCode::StorageConnectionFailed,
            format!("storage connection failed: {error}"),
        )
        .into(),
    }
}

fn map_storage_contract_error(error: anyhow::Error) -> anyhow::Error {
    if let Some(opendal_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<opendal::Error>())
    {
        return map_storage_backend_error(opendal_error);
    }
    let message = format!("{error:#}");
    if message.contains("timed out") || message.contains("timeout") {
        return AppError::dependency_unavailable(
            ErrorCode::StorageConnectionFailed,
            format!("storage connection failed: {message}"),
        )
        .into();
    }
    AppError::new(
        ugoite_core::error::ErrorKind::Unimplemented,
        ErrorCode::StorageMutationUnavailable,
        format!("storage backend does not satisfy Ugoite's contract: {message}"),
    )
    .into()
}

fn validate_required_storage_capabilities(operator: &Operator, mode: &str) -> Result<()> {
    let capabilities = operator.info().capability();
    let mut missing = Vec::new();
    for (supported, name) in [
        (capabilities.stat, "stat"),
        (capabilities.read, "read"),
        (capabilities.write, "write"),
        (capabilities.delete, "delete"),
        (capabilities.list, "list"),
    ] {
        if !supported {
            missing.push(name);
        }
    }
    if mode == "s3" {
        for (supported, name) in [
            (capabilities.read_with_if_match, "read_with_if_match"),
            (capabilities.write_with_if_match, "write_with_if_match"),
            (
                capabilities.write_with_if_not_exists,
                "write_with_if_not_exists",
            ),
        ] {
            if !supported {
                missing.push(name);
            }
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    Err(AppError::new(
        ugoite_core::error::ErrorKind::Unimplemented,
        ErrorCode::StorageMutationUnavailable,
        format!(
            "storage backend does not satisfy Ugoite's required capabilities: {}",
            missing.join(", ")
        ),
    )
    .into())
}

async fn probe_storage_backend(operator: &Operator, mode: &str, timeout: Duration) -> Result<()> {
    match tokio::time::timeout(timeout, async {
        let mut lister = operator
            .lister("")
            .await
            .map_err(|error| map_storage_backend_error(&error))?;
        lister
            .try_next()
            .await
            .map_err(|error| map_storage_backend_error(&error))?;
        Ok::<(), anyhow::Error>(())
    })
    .await
    {
        Ok(result) => result?,
        Err(_) => {
            return Err(AppError::dependency_unavailable(
                ErrorCode::StorageConnectionFailed,
                format!(
                    "storage connection failed: probe timed out after {}ms",
                    timeout.as_millis()
                ),
            )
            .into());
        }
    }

    // `verify_shared_writes` owns its shorter operation timeout and cleanup
    // phase. Do not wrap it in this same outer timeout: cancelling the inner
    // future at the deadline would skip deletion of its temporary probe
    // object.
    if mode == "s3" && !is_local_operator(operator) {
        SpaceCatalogStore::new(operator.clone(), "_ugoite/connection-probes")
            .map_err(map_storage_contract_error)?
            .verify_shared_writes()
            .await
            .map_err(map_storage_contract_error)?;
    }
    Ok(())
}

fn storage_connection_mode(uri: &str) -> Result<&'static str> {
    if uri.starts_with("memory://") {
        return Ok("memory");
    }
    if uri.starts_with("file://")
        || uri.starts_with("fs://")
        || uri.starts_with('/')
        || uri.starts_with('.')
    {
        return Ok("local");
    }
    if uri.starts_with("s3://") {
        validate_remote_storage_uri(uri)?;
        return Ok("s3");
    }
    Err(AppError::new(
        ugoite_core::error::ErrorKind::Unimplemented,
        ErrorCode::StorageMutationUnavailable,
        format!("unsupported storage backend: {uri}"),
    )
    .into())
}

pub fn validate_storage_endpoint(endpoint: Option<&str>) -> Result<Option<&str>> {
    let Some(endpoint) = endpoint.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let parsed = url::Url::parse(endpoint).map_err(|_| {
        AppError::invalid_input(ErrorCode::InvalidInput, "invalid storage endpoint")
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("unsupported storage endpoint scheme: {}", parsed.scheme()),
        )
        .into());
    }
    let host = parsed.host_str().ok_or_else(|| {
        AppError::invalid_input(ErrorCode::InvalidInput, "storage endpoint host is required")
    })?;
    if is_blocked_storage_host(host) {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("blocked storage endpoint host: {host}"),
        )
        .into());
    }
    Ok(Some(endpoint))
}

fn validate_remote_storage_uri(uri: &str) -> Result<()> {
    let parsed = url::Url::parse(uri)
        .map_err(|_| AppError::invalid_input(ErrorCode::InvalidInput, "invalid storage URI"))?;
    let host = parsed.host_str().ok_or_else(|| {
        AppError::invalid_input(
            ErrorCode::InvalidInput,
            "S3 storage URI must include a bucket",
        )
    })?;
    if host.is_empty() {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "S3 storage URI must include a bucket",
        )
        .into());
    }
    if is_blocked_storage_host(host) {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!("blocked storage endpoint host: {host}"),
        )
        .into());
    }
    Ok(())
}

fn is_blocked_storage_host(host: &str) -> bool {
    let normalized = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized == "localhost" {
        return true;
    }
    normalized
        .parse::<IpAddr>()
        .is_ok_and(is_blocked_storage_address)
}

fn is_blocked_storage_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => is_blocked_ipv4_address(address),
        IpAddr::V6(address) => {
            address.is_loopback()
                || address.is_unspecified()
                || address.is_unique_local()
                || address.is_unicast_link_local()
                || address.to_ipv4().is_some_and(is_blocked_ipv4_address)
        }
    }
}

fn is_blocked_ipv4_address(address: Ipv4Addr) -> bool {
    address.is_loopback()
        || address.is_private()
        || address.is_link_local()
        || address.is_unspecified()
}

/// Durable outcome of an operator-local Space create intent.
///
/// `Created` is the first successful commit; `Existing` is a retry against
/// the same fully-committed operator-local Space identity. The strict
/// [`UgoiteService::create_operator_space`] primitive never returns
/// `Existing`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SpaceCreateOutcome {
    Created(Uuid),
    Existing(Uuid),
}

impl SpaceCreateOutcome {
    pub fn space_id(self) -> Uuid {
        match self {
            Self::Created(id) | Self::Existing(id) => id,
        }
    }

    pub fn created(self) -> bool {
        matches!(self, Self::Created(_))
    }
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ApplyOperation {
    Create {
        id: Option<String>,
        form: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
    },
    Update {
        id: String,
        version_token: String,
        form: Option<String>,
        tags: Option<Vec<String>>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
    },
    Remove {
        id: String,
    },
}

#[derive(Clone)]
pub struct UgoiteService {
    operator: Operator,
    root_uri: String,
    background_refresh: bool,
    audit_checkpoint: Option<AuditCheckpointConfig>,
    tool_package_attempts: Arc<AsyncMutex<BTreeMap<Uuid, ToolPackagePublishAttempt>>>,
    tool_package_finalizer: Arc<AsyncMutex<()>>,
}

struct AssetTextRefreshWorker {
    notify: Notify,
    started: AtomicBool,
    pending: AtomicBool,
}

static ASSET_TEXT_REFRESH_WORKERS: OnceLock<
    StdMutex<BTreeMap<String, Arc<AssetTextRefreshWorker>>>,
> = OnceLock::new();
static SPACE_CREATION_SERIALIZER: OnceLock<Arc<AsyncMutex<()>>> = OnceLock::new();

const SPACE_SLUG_CLAIMS_DIR: &str = "spaces/.ugoite-space-slug-claims/";
const SPACE_SLUG_COMMITTED_SUFFIX: &str = ".committed";
const SPACE_SLUG_CLAIM_LEASE: Duration = Duration::from_secs(60);
const SPACE_SLUG_CLAIM_HEARTBEAT: Duration = Duration::from_secs(10);

const ASSET_TEXT_REFRESH_DEBOUNCE: Duration = Duration::from_millis(250);
const ASSET_TEXT_REFRESH_OPERATION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_BACKGROUND_REFRESH_WORKERS: usize = 1024;
const MAX_BACKGROUND_REFRESH_RETRIES: usize = 8;
const MAX_AUTHORIZED_SCOPE_FORMS: usize = 100_000;
const MAX_AUTHORIZED_SCOPE_FORM_DEFINITION_BYTES: usize = 256 * 1024 * 1024;

fn is_explicit_authorization_denial(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<AppError>()
            .is_some_and(|error| error.kind() == AppErrorKind::Forbidden)
    })
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
struct SpaceSlugClaim {
    slug: String,
    space_name: String,
    space_id: String,
    state: String,
    claim_id: Uuid,
    created_at: String,
    heartbeat_at: String,
    expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_principal_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_display_name: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SpaceOnboardingState {
    ClaimedValid {
        uid: Uuid,
        slug: String,
    },
    PortableUnclaimed {
        uid: Uuid,
        slug: String,
    },
    IncompleteOrPending {
        uid: Option<Uuid>,
        slug: Option<String>,
        reason: String,
    },
    InvalidOrForeign {
        uid: Option<Uuid>,
        slug: Option<String>,
        reason: String,
    },
}

impl SpaceSlugClaim {
    fn is_expired(&self) -> Result<bool> {
        Ok(DateTime::parse_from_rfc3339(&self.expires_at)?.with_timezone(&Utc) <= Utc::now())
    }
}

struct SpaceSlugClaimLease {
    lost: Arc<AtomicBool>,
    heartbeat: Option<JoinHandle<()>>,
}

impl SpaceSlugClaimLease {
    fn ensure_held(&self) -> Result<()> {
        if self.lost.load(Ordering::Acquire) {
            bail!("Space slug claim lease was lost")
        }
        Ok(())
    }

    async fn finish(mut self) -> Result<()> {
        if let Some(heartbeat) = self.heartbeat.take() {
            heartbeat.abort();
            let _ = heartbeat.await;
        }
        self.ensure_held()
    }
}

impl Drop for SpaceSlugClaimLease {
    fn drop(&mut self) {
        if let Some(heartbeat) = self.heartbeat.take() {
            heartbeat.abort();
        }
    }
}

async fn renew_space_slug_claim(operator: &Operator, claim: &SpaceSlugClaim) -> Result<()> {
    let _claim_lock = acquire_local_space_slug_claim_lock(operator, &claim.slug).await?;
    let path = format!("{SPACE_SLUG_CLAIMS_DIR}{}.json", claim.slug);
    let metadata = operator.stat(&path).await?;
    let etag = metadata
        .etag()
        .filter(|etag| !etag.is_empty())
        .map(str::to_owned);
    if etag.is_none() && !matches!(operator.info().scheme(), "memory" | "fs" | "file") {
        bail!("shared Space slug claim renewal requires an exact ETag");
    }
    let current = operator
        .read_options(
            &path,
            opendal::options::ReadOptions {
                if_match: etag.clone(),
                ..Default::default()
            },
        )
        .await?;
    let mut current: SpaceSlugClaim = serde_json::from_slice(&current.to_vec())?;
    if current.claim_id != claim.claim_id || current.state != "pending" {
        bail!("Space slug claim ownership changed")
    }
    let now = Utc::now();
    current.heartbeat_at = now.to_rfc3339();
    current.expires_at = (now + ChronoDuration::from_std(SPACE_SLUG_CLAIM_LEASE)?).to_rfc3339();
    let bytes = serde_json::to_vec(&current)?;
    if let Some(etag) = etag {
        operator
            .write_options(
                &path,
                bytes,
                WriteOptions {
                    if_match: Some(etag.to_string()),
                    ..Default::default()
                },
            )
            .await?;
    } else if matches!(operator.info().scheme(), "memory" | "fs" | "file") {
        operator.write(&path, bytes).await?;
    } else {
        bail!("shared Space slug claim renewal requires an exact ETag")
    }
    Ok(())
}

fn local_space_slug_claim_lock_path(operator: &Operator, slug: &str) -> Option<PathBuf> {
    if !matches!(operator.info().scheme(), "fs" | "file") {
        return None;
    }
    Some(
        Path::new(operator.info().root().as_str())
            .join(SPACE_SLUG_CLAIMS_DIR.trim_end_matches('/'))
            .join(format!("{slug}.lock")),
    )
}

async fn acquire_local_space_slug_claim_lock(
    operator: &Operator,
    slug: &str,
) -> Result<Option<File>> {
    let Some(path) = local_space_slug_claim_lock_path(operator, slug) else {
        return Ok(None);
    };
    let file = tokio::task::spawn_blocking(move || -> Result<File> {
        let parent = path
            .parent()
            .ok_or_else(|| anyhow!("Space slug claim lock has no parent directory"))?;
        std::fs::create_dir_all(parent).with_context(|| {
            format!(
                "create Space slug claim lock directory {}",
                parent.display()
            )
        })?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .with_context(|| format!("open Space slug claim lock {}", path.display()))?;
        file.lock_exclusive()
            .with_context(|| format!("lock Space slug claim {}", path.display()))?;
        Ok(file)
    })
    .await
    .context("join Space slug claim lock task")??;
    Ok(Some(file))
}

/// The admitted write context shared by structured Entry mutations. `scopes`
/// is the authorized form/entry scope map, `integrity`
/// and `workspace` are the mutation context, and the held lease keeps the
/// authorization snapshot pinned across the write.
struct EntryAuthorizedWritePrelude {
    authorization_state: AuthorizationState,
    scopes: BTreeMap<String, EntryScope>,
    integrity: RealIntegrityProvider,
    workspace: String,
    _authorization_lease: AuthorizationLease,
    authorization_fence: crate::authorization::AuthorizationWriteFence,
}

impl UgoiteService {
    pub fn new(root_uri: impl Into<String>) -> Result<Self> {
        Self::new_with_endpoint(root_uri, None)
    }

    pub fn new_with_endpoint(root_uri: impl Into<String>, endpoint: Option<&str>) -> Result<Self> {
        let root_uri = root_uri.into();
        let operator = operator_from_uri_with_endpoint(&root_uri, endpoint)?;
        Ok(Self {
            operator,
            root_uri,
            background_refresh: true,
            audit_checkpoint: None,
            tool_package_attempts: Arc::new(AsyncMutex::new(BTreeMap::new())),
            tool_package_finalizer: Arc::new(AsyncMutex::new(())),
        })
    }

    /// Creates the local CLI service variant. A one-shot CLI process must
    /// return after the authoritative commit; its detached refresh task would
    /// otherwise be dropped at process exit. `ugoite index run` is the
    /// explicit derived-repair command for this mode.
    pub fn new_without_background_refresh(root_uri: impl Into<String>) -> Result<Self> {
        let root_uri = root_uri.into();
        let operator = operator_from_uri(&root_uri)?;
        Ok(Self {
            operator,
            root_uri,
            background_refresh: false,
            audit_checkpoint: None,
            tool_package_attempts: Arc::new(AsyncMutex::new(BTreeMap::new())),
            tool_package_finalizer: Arc::new(AsyncMutex::new(())),
        })
    }

    pub fn from_operator(operator: Operator, root_uri: impl Into<String>) -> Self {
        Self {
            operator,
            root_uri: root_uri.into(),
            background_refresh: true,
            audit_checkpoint: None,
            tool_package_attempts: Arc::new(AsyncMutex::new(BTreeMap::new())),
            tool_package_finalizer: Arc::new(AsyncMutex::new(())),
        }
    }

    /// Enables Node-local authenticated audit verification checkpoints.
    /// Checkpoints are a cache: missing or invalid records always fall back
    /// to full audit-chain verification.
    pub fn with_audit_checkpoint(mut self, config: AuditCheckpointConfig) -> Self {
        self.audit_checkpoint = Some(config);
        self
    }

    pub(crate) fn audit_checkpoint_config(&self) -> Option<&AuditCheckpointConfig> {
        self.audit_checkpoint.as_ref()
    }

    pub fn operator(&self) -> &Operator {
        &self.operator
    }

    pub fn root_uri(&self) -> &str {
        &self.root_uri
    }

    pub fn workspace_path(&self, space_id: &str) -> String {
        format!("spaces/{space_id}")
    }

    async fn sql_query_signing_key(&self, space_id: &str) -> Result<Vec<u8>> {
        let configured = match std::env::var_os("UGOITE_QUERY_CURSOR_SECRET") {
            Some(value) => value.to_string_lossy().as_bytes().to_vec(),
            None => {
                crate::integrity::load_existing_hmac_material(&self.operator, space_id)
                    .await?
                    .1
            }
        };
        if configured.len() < 32 {
            bail!("SQL query continuation secret must be at least 32 bytes");
        }
        let mut digest = Sha256::new();
        digest.update(configured);
        digest.update([0]);
        digest.update(space_id.as_bytes());
        Ok(digest.finalize().to_vec())
    }

    /// Issue an opaque launch capability bound to one Space, Tool revision,
    /// caller, and access ceiling. Tool code can carry this value but cannot
    /// widen its signed claims.
    pub async fn issue_tool_run_capability(
        &self,
        space_id: &str,
        claims: &ToolRunCapabilityClaims,
    ) -> Result<String> {
        if claims.context.space_id.to_string() != space_id {
            bail!("Tool run capability Space does not match its claims");
        }
        claims
            .context
            .validate()
            .map_err(|error| anyhow!("invalid Tool run capability: {error}"))?;
        let payload = serde_json::to_vec(claims)?;
        if payload.len() > TOOL_RUN_CAPABILITY_MAX_PAYLOAD_BYTES {
            bail!("Tool run capability claims are too large");
        }
        let signing_key = self.tool_run_capability_signing_key(space_id).await?;
        let mut mac = HmacSha256::new_from_slice(&signing_key)
            .map_err(|_| anyhow!("invalid Tool run capability signing key"))?;
        mac.update(b"ugoite/tool-run-capability/v1\0");
        mac.update(&payload);
        Ok(format!(
            "tr1.{}.{}",
            URL_SAFE_NO_PAD.encode(&payload),
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        ))
    }

    /// Verify an opaque Tool launch capability and return its immutable claims.
    pub async fn verify_tool_run_capability(
        &self,
        space_id: &str,
        token: &str,
    ) -> Result<ToolRunCapabilityClaims> {
        if token.len() > TOOL_RUN_CAPABILITY_MAX_TOKEN_BYTES {
            bail!("Tool run capability is too large");
        }
        let mut parts = token.split('.');
        let version = parts.next().unwrap_or_default();
        let payload = parts.next().unwrap_or_default();
        let signature = parts.next().unwrap_or_default();
        if version != "tr1" || parts.next().is_some() || payload.is_empty() || signature.is_empty()
        {
            bail!("Tool run capability is malformed or unsupported");
        }
        let payload = URL_SAFE_NO_PAD
            .decode(payload)
            .context("Tool run capability payload is malformed")?;
        let signature = URL_SAFE_NO_PAD
            .decode(signature)
            .context("Tool run capability signature is malformed")?;
        let signing_key = self.tool_run_capability_signing_key(space_id).await?;
        let mut mac = HmacSha256::new_from_slice(&signing_key)
            .map_err(|_| anyhow!("invalid Tool run capability signing key"))?;
        mac.update(b"ugoite/tool-run-capability/v1\0");
        mac.update(&payload);
        mac.verify_slice(&signature)
            .map_err(|_| anyhow!("Tool run capability signature is invalid"))?;
        let claims: ToolRunCapabilityClaims =
            serde_json::from_slice(&payload).context("Tool run capability claims are invalid")?;
        if claims.context.space_id.to_string() != space_id {
            bail!("Tool run capability Space does not match its claims");
        }
        claims
            .context
            .validate()
            .map_err(|error| anyhow!("invalid Tool run capability: {error}"))?;
        Ok(claims)
    }

    async fn tool_run_capability_signing_key(&self, space_id: &str) -> Result<Vec<u8>> {
        let query_key = self.sql_query_signing_key(space_id).await?;
        let mut digest = Sha256::new();
        digest.update(b"ugoite/tool-run-capability/signing-key/v1\0");
        digest.update(query_key);
        Ok(digest.finalize().to_vec())
    }

    fn encode_change_page_cursor(
        token: &ChangeHistoryPageToken,
        signing_key: &[u8],
    ) -> Result<String> {
        let payload = serde_json::to_vec(token)?;
        let mut mac = HmacSha256::new_from_slice(signing_key)
            .map_err(|_| anyhow!("invalid Change history cursor signing key"))?;
        mac.update(&payload);
        Ok(format!(
            "v1.{}.{}",
            URL_SAFE_NO_PAD.encode(payload),
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        ))
    }

    fn decode_change_page_cursor(
        encoded: &str,
        expected_space_id: &str,
        signing_key: &[u8],
    ) -> Result<ChangeHistoryPageToken> {
        if encoded.len() > 16_384 {
            bail!("Change history cursor is too large");
        }
        let mut parts = encoded.split('.');
        if parts.next() != Some("v1") {
            bail!("Change history cursor version is unsupported");
        }
        let payload = URL_SAFE_NO_PAD
            .decode(parts.next().context("Change history cursor is malformed")?)
            .context("Change history cursor payload is malformed")?;
        let signature = URL_SAFE_NO_PAD
            .decode(parts.next().context("Change history cursor is malformed")?)
            .context("Change history cursor signature is malformed")?;
        if parts.next().is_some() {
            bail!("Change history cursor is malformed");
        }
        let mut mac = HmacSha256::new_from_slice(signing_key)
            .map_err(|_| anyhow!("invalid Change history cursor signing key"))?;
        mac.update(&payload);
        mac.verify_slice(&signature)
            .map_err(|_| anyhow!("Change history cursor signature is invalid"))?;
        let token: ChangeHistoryPageToken =
            serde_json::from_slice(&payload).context("Change history cursor payload is invalid")?;
        if token.version != 1 {
            bail!("Change history cursor version is unsupported");
        }
        if token.space_id != expected_space_id {
            bail!("Change history cursor belongs to another Space");
        }
        Ok(token)
    }

    fn encode_change_inspect_cursor(
        token: &ChangeInspectPageToken,
        signing_key: &[u8],
    ) -> Result<String> {
        let payload = serde_json::to_vec(token)?;
        let mut mac = HmacSha256::new_from_slice(signing_key)
            .map_err(|_| anyhow!("invalid Change inspection cursor signing key"))?;
        mac.update(&payload);
        let envelope_version = token.version;
        Ok(format!(
            "v{envelope_version}.{}.{}",
            URL_SAFE_NO_PAD.encode(payload),
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        ))
    }

    fn decode_change_inspect_cursor(
        encoded: &str,
        expected_space_id: &str,
        expected_change_id: &str,
        expected_limit: usize,
        signing_key: &[u8],
    ) -> Result<ChangeInspectPageToken> {
        if encoded.len() > 16_384 {
            bail!("Change inspection cursor is too large");
        }
        let mut parts = encoded.split('.');
        let envelope_version = match parts.next() {
            Some("v1") => 1,
            Some("v2") => 2,
            _ => bail!("Change inspection cursor version is unsupported"),
        };
        let payload = URL_SAFE_NO_PAD
            .decode(
                parts
                    .next()
                    .context("Change inspection cursor is malformed")?,
            )
            .context("Change inspection cursor payload is malformed")?;
        let signature = URL_SAFE_NO_PAD
            .decode(
                parts
                    .next()
                    .context("Change inspection cursor is malformed")?,
            )
            .context("Change inspection cursor signature is malformed")?;
        if parts.next().is_some() {
            bail!("Change inspection cursor is malformed");
        }
        let mut mac = HmacSha256::new_from_slice(signing_key)
            .map_err(|_| anyhow!("invalid Change inspection cursor signing key"))?;
        mac.update(&payload);
        mac.verify_slice(&signature)
            .map_err(|_| anyhow!("Change inspection cursor signature is invalid"))?;
        let token: ChangeInspectPageToken = serde_json::from_slice(&payload)
            .context("Change inspection cursor payload is invalid")?;
        if token.version != envelope_version || !matches!(token.version, 1 | 2) {
            bail!("Change inspection cursor version is unsupported");
        }
        if token.version == 1 && token.after_target.is_some() {
            bail!("Change inspection cursor version is unsupported");
        }
        if token.space_id != expected_space_id {
            bail!("Change inspection cursor belongs to another Space");
        }
        if token.change_id != expected_change_id {
            bail!("Change inspection cursor belongs to another Change");
        }
        if token.limit != expected_limit {
            bail!("Change inspection cursor does not match the requested target limit");
        }
        Ok(token)
    }

    fn change_inspect_scope_fingerprint(scopes: &BTreeMap<String, EntryScope>) -> String {
        let mut digest = Sha256::new();
        digest.update(b"ugoite-change-inspect-scope-v1\0");
        for (form_name, scope) in scopes {
            digest.update((form_name.len() as u64).to_be_bytes());
            digest.update(form_name.as_bytes());
            match scope {
                EntryScope::AllCurrent => digest.update([0]),
                EntryScope::Only(entry_ids) => {
                    digest.update([1]);
                    digest.update((entry_ids.len() as u64).to_be_bytes());
                    for entry_id in entry_ids {
                        digest.update(entry_id.as_uuid().as_bytes());
                    }
                }
                EntryScope::AllExcept(entry_ids) => {
                    digest.update([2]);
                    digest.update((entry_ids.len() as u64).to_be_bytes());
                    for entry_id in entry_ids {
                        digest.update(entry_id.as_uuid().as_bytes());
                    }
                }
            }
        }
        URL_SAFE_NO_PAD.encode(digest.finalize())
    }

    async fn validate_complete_space(&self, space_id: &str) -> Result<()> {
        validate_storage_id(validate_space_id(space_id))?;
        space::validate_complete_bootstrap(&self.operator, space_id).await
    }

    /// Schedules a best-effort derived refresh after an authoritative write.
    ///
    /// The authoritative Catalog Head is the durable commit-coupled refresh
    /// intent: a committed mutation changes its source coordinate, and a
    /// stale/missing Derived Head is rearmed at startup. This keeps marker
    /// storage and the process-local worker entirely out of mutation latency.
    fn schedule_asset_text_refresh(&self, space_id: &str) {
        if !self.background_refresh {
            return;
        }
        self.enqueue_asset_text_refresh(space_id);
    }

    fn enqueue_asset_text_refresh(&self, space_id: &str) {
        let key = self.asset_text_refresh_worker_key(space_id);
        let workers = ASSET_TEXT_REFRESH_WORKERS.get_or_init(|| StdMutex::new(BTreeMap::new()));
        let worker = {
            let mut workers = workers
                .lock()
                .expect("AssetText refresh worker map poisoned");
            if !workers.contains_key(&key) && workers.len() >= MAX_BACKGROUND_REFRESH_WORKERS {
                // Refresh is an optimization and must not create an unbounded
                // process-global registry. The next explicit index run can
                // repair freshness when the registry is busy.
                return;
            }
            let worker = workers
                .entry(key)
                .or_insert_with(|| {
                    Arc::new(AssetTextRefreshWorker {
                        notify: Notify::new(),
                        started: AtomicBool::new(false),
                        pending: AtomicBool::new(false),
                    })
                })
                .clone();
            // Keep lookup, coalescing flag, and notification under the same
            // map lock as idle-worker removal. A caller that already found an
            // old worker cannot enqueue work after that worker has exited.
            worker.pending.store(true, Ordering::Release);
            worker.notify.notify_one();
            worker
        };
        if worker
            .started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            let op = self.operator.clone();
            let ws_path = self.workspace_path(space_id);
            let worker_key = self.asset_text_refresh_worker_key(space_id);
            let worker = worker.clone();
            tokio::spawn(async move {
                let mut refresh_failures = 0usize;
                loop {
                    worker.notify.notified().await;
                    // Let the authoritative request and a short burst of
                    // follow-up mutations/read-backs settle before opening
                    // the derived read snapshot. Refresh remains best effort
                    // and process-local; this only avoids making an immediate
                    // post-mutation read contend with the rebuild.
                    tokio::time::sleep(ASSET_TEXT_REFRESH_DEBOUNCE).await;
                    while worker.pending.swap(false, Ordering::AcqRel) {
                        let shared = !ugoite_storage::is_local_operator(&op);
                        let result =
                            tokio::time::timeout(ASSET_TEXT_REFRESH_OPERATION_TIMEOUT, async {
                                if shared {
                                    crate::derived_relation::rebuild_asset_text_shared(
                                        &op, &ws_path,
                                    )
                                    .await
                                } else {
                                    crate::derived_relation::rebuild_asset_text(&op, &ws_path).await
                                }
                            })
                            .await
                            .map_err(|_| anyhow!("AssetText refresh operation timed out"))
                            .and_then(|result| result);
                        if result.is_err() {
                            refresh_failures = refresh_failures.saturating_add(1);
                            if refresh_failures <= MAX_BACKGROUND_REFRESH_RETRIES {
                                // The authoritative source coordinate remains
                                // a durable refresh intent. Retry transient
                                // failures, but let the worker terminate after
                                // a bounded attempt count so a permanent
                                // backend failure cannot consume a registry
                                // slot forever.
                                worker.pending.store(true, Ordering::Release);
                                worker.notify.notify_one();
                                let delay = Duration::from_secs(1u64 << refresh_failures.min(6));
                                tokio::time::sleep(delay).await;
                            } else {
                                eprintln!(
                                    "AssetText refresh abandoned after {} failures for {}",
                                    refresh_failures, ws_path
                                );
                            }
                        } else {
                            match crate::derived_relation::asset_text_refresh_needed(&op, &ws_path)
                                .await
                            {
                                Ok(true) => {
                                    // A marker created while the build was
                                    // finalizing belongs to a newer
                                    // authoritative mutation. Keep the same
                                    // worker alive and process that request.
                                    worker.pending.store(true, Ordering::Release);
                                    worker.notify.notify_one();
                                    refresh_failures = 0;
                                }
                                Ok(false) => {
                                    refresh_failures = 0;
                                }
                                Err(error) => {
                                    refresh_failures = refresh_failures.saturating_add(1);
                                    if refresh_failures <= MAX_BACKGROUND_REFRESH_RETRIES {
                                        worker.pending.store(true, Ordering::Release);
                                        worker.notify.notify_one();
                                        let delay =
                                            Duration::from_secs(1u64 << refresh_failures.min(6));
                                        tokio::time::sleep(delay).await;
                                    } else {
                                        eprintln!(
                                            "AssetText refresh freshness check abandoned after {} failures for {}: {error:#}",
                                            refresh_failures, ws_path
                                        );
                                    }
                                }
                            }
                        }
                    }
                    let should_exit = if !worker.pending.load(Ordering::Acquire) {
                        let workers = ASSET_TEXT_REFRESH_WORKERS
                            .get_or_init(|| StdMutex::new(BTreeMap::new()));
                        let mut workers = workers
                            .lock()
                            .expect("AssetText refresh worker map poisoned");
                        let is_current = workers
                            .get(&worker_key)
                            .is_some_and(|current| Arc::ptr_eq(current, &worker));
                        if is_current && !worker.pending.load(Ordering::Acquire) {
                            workers.remove(&worker_key);
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if should_exit {
                        worker.started.store(false, Ordering::Release);
                        return;
                    }
                }
            });
        }
    }

    fn asset_text_refresh_worker_key(&self, space_id: &str) -> String {
        format!(
            "{}:{space_id}:operator={:p}",
            self.root_uri,
            Arc::as_ptr(self.operator.service()),
        )
    }

    fn ensure_authoritative_mutation_contract(&self) -> Result<()> {
        Authorizer::new(self.operator.clone()).ensure_authoritative_mutation_contract()
    }

    async fn ensure_mutation_admitted(&self, space_id: &str) -> Result<()> {
        self.ensure_authoritative_mutation_contract()?;
        crate::iceberg_store::ensure_mutation_admitted(
            &self.operator,
            &self.workspace_path(space_id),
        )
        .await
    }

    pub async fn create_space(&self, space_id: &str) -> Result<()> {
        self.ensure_authoritative_mutation_contract()?;
        validate_storage_id(validate_space_id(space_id))?;
        crate::iceberg_store::ensure_mutation_admitted(
            &self.operator,
            &format!("spaces/{space_id}"),
        )
        .await?;
        let creation_lock = SPACE_CREATION_SERIALIZER
            .get_or_init(|| Arc::new(AsyncMutex::new(())))
            .clone();
        let _creation_guard = creation_lock.lock().await;
        if self.recover_claimed_space(space_id).await?.is_some()
            || self.space_id_by_slug(space_id).await?.is_some()
        {
            return Err(AppError::conflict(
                ErrorCode::SpaceAlreadyExists,
                format!("Space slug already exists: {space_id}"),
            )
            .into());
        }
        let claim = self.claim_space_slug(space_id, space_id).await?;
        let lease = self.start_space_slug_claim_heartbeat(&claim);
        space::create_space(&self.operator, space_id, &self.root_uri).await?;
        lease.ensure_held()?;
        self.commit_space_slug_claim(space_id, space_id, claim.claim_id)
            .await?;
        lease.finish().await
    }

    /// Creates an operator-local Space with an immutable UUIDv7 directory and
    /// no application principal. A node must explicitly claim it before remote use.
    ///
    /// This is the strict primitive: an existing slug always fails with
    /// `SPACE_ALREADY_EXISTS`, even if it is the same idempotent retry. Use
    /// [`Self::ensure_operator_space`] for operator-local create-or-return.
    pub async fn create_operator_space(&self, slug: &str) -> Result<Uuid> {
        self.ensure_authoritative_mutation_contract()?;
        validate_storage_id(validate_space_id(slug))?;
        crate::iceberg_store::ensure_mutation_admitted(&self.operator, &format!("spaces/{slug}"))
            .await?;
        let creation_lock = SPACE_CREATION_SERIALIZER
            .get_or_init(|| Arc::new(AsyncMutex::new(())))
            .clone();
        let _creation_guard = creation_lock.lock().await;
        if self.recover_claimed_space(slug).await?.is_some()
            || self.space_id_by_slug(slug).await?.is_some()
        {
            return Err(AppError::conflict(
                ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                format!("Space slug already exists: {slug}"),
            )
            .into());
        }
        self.create_new_operator_space(slug).await
    }

    /// Operator-local idempotent create-or-return.
    ///
    /// The same create intent retried with the same slug converges to the same
    /// durable Space identity: first call returns `Created(id)`, retries
    /// against the same fully-committed operator-local Space return
    /// `Existing(same_id)`.
    ///
    /// Fail-closed: a live pending claim, broken bootstrap, slug/immutable-ID
    /// mismatch, or any account-owned claim never becomes "existing" and
    /// keeps failing with `SPACE_ALREADY_EXISTS` (or the underlying
    /// validation error). No fictitious local account model is introduced;
    /// only the durable outcome is shared with server account-bound retry.
    pub async fn ensure_operator_space(&self, slug: &str) -> Result<SpaceCreateOutcome> {
        self.ensure_operator_space_with_name(slug, slug).await
    }

    /// Operator-local idempotent create-or-return with an independent display
    /// name. The positional slug stays the stable filesystem/lookup key while
    /// `display_name` only seeds `meta.json:name` on first creation; retries
    /// converge to the existing durable identity without renaming.
    pub async fn ensure_operator_space_with_name(
        &self,
        slug: &str,
        display_name: &str,
    ) -> Result<SpaceCreateOutcome> {
        // Independent service-side validation: the shared domain rule trims
        // and rejects empty/whitespace-only names before any write, so direct
        // service callers fail the same way the CLI does.
        let display_name = ugoite_domain::space::normalize_space_display_name(display_name)
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        self.ensure_authoritative_mutation_contract()?;
        validate_storage_id(validate_space_id(slug))?;
        crate::iceberg_store::ensure_mutation_admitted(&self.operator, &format!("spaces/{slug}"))
            .await?;
        let creation_lock = SPACE_CREATION_SERIALIZER
            .get_or_init(|| Arc::new(AsyncMutex::new(())))
            .clone();
        let _creation_guard = creation_lock.lock().await;
        // Fail-closed pre-check before recover can mutate anything: an
        // account-owned claim never becomes operator-local, and a committed
        // claim whose metadata slug disagrees stays a conflict instead of
        // being released + recreated under a new identity.
        if let Some(claim) = self.read_space_slug_claim(slug).await? {
            if claim.owner_principal_id.is_some() {
                return Err(AppError::conflict(
                    ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                    format!("Space slug already exists: {slug}"),
                )
                .into());
            }
            if claim.state == "committed" {
                if let Ok(metadata) = space::get_space_raw(&self.operator, &claim.space_id).await {
                    if metadata.get("slug").and_then(Value::as_str) != Some(slug) {
                        return Err(AppError::conflict(
                            ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                            format!("Space slug already exists: {slug}"),
                        )
                        .into());
                    }
                }
            }
        }
        if let Some(space_id) = self.recover_claimed_space(slug).await? {
            let existing = self
                .existing_operator_space_id(slug, &space_id)
                .await?
                .ok_or_else(|| {
                    AppError::conflict(
                        ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                        format!("Space slug already exists: {slug}"),
                    )
                })?;
            return Ok(SpaceCreateOutcome::Existing(existing));
        }
        if let Some(space_id) = self.space_id_by_slug(slug).await? {
            // No recoverable claim, but metadata already carries this slug.
            // Only a committed owner-less claim for the same identity may
            // converge to Existing; anything else (absent/released/pending
            // claim, owner, or ID mismatch) stays fail-closed so a cleaned
            // or foreign claim can never resurrect as operator-local.
            let claim = self.read_space_slug_claim(slug).await?;
            let committed_match = matches!(&claim,
                Some(claim) if claim.state == "committed"
                    && claim.owner_principal_id.is_none()
                    && claim.space_id == space_id);
            if !committed_match {
                return Err(AppError::conflict(
                    ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                    format!("Space slug already exists: {slug}"),
                )
                .into());
            }
            let existing = self
                .existing_operator_space_id(slug, &space_id)
                .await?
                .ok_or_else(|| {
                    AppError::conflict(
                        ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                        format!("Space slug already exists: {slug}"),
                    )
                })?;
            return Ok(SpaceCreateOutcome::Existing(existing));
        }
        Ok(SpaceCreateOutcome::Created(
            self.create_new_operator_space_with_name(slug, &display_name)
                .await?,
        ))
    }

    /// Validates that `space_id` is the fully-committed operator-local Space
    /// for `slug`. Returns `None` for any state that must stay fail-closed
    /// (non-UUID legacy IDs, slug mismatch, incomplete bootstrap, or
    /// account-owned claims) so callers keep returning a conflict.
    async fn existing_operator_space_id(&self, slug: &str, space_id: &str) -> Result<Option<Uuid>> {
        let Ok(space_uid) = Uuid::parse_str(space_id) else {
            return Ok(None);
        };
        if space_uid.get_version() != Some(uuid::Version::SortRand) {
            return Ok(None);
        }
        if let Some(claim) = self.read_space_slug_claim(slug).await? {
            if claim.owner_principal_id.is_some() {
                return Ok(None);
            }
            if claim.space_id != space_id && claim.state != "released" {
                return Ok(None);
            }
        }
        let metadata = space::get_space_raw(&self.operator, space_id).await?;
        if metadata.get("slug").and_then(Value::as_str) != Some(slug) {
            return Ok(None);
        }
        space::validate_complete_bootstrap(&self.operator, space_id).await?;
        Ok(Some(space_uid))
    }

    async fn create_new_operator_space(&self, slug: &str) -> Result<Uuid> {
        self.create_new_operator_space_with_name(slug, slug).await
    }

    async fn create_new_operator_space_with_name(
        &self,
        slug: &str,
        display_name: &str,
    ) -> Result<Uuid> {
        let space_id = Uuid::now_v7();
        let claim = self
            .claim_space_slug_with_owner_and_name(slug, &space_id.to_string(), None, display_name)
            .await?;
        let lease = self.start_space_slug_claim_heartbeat(&claim);
        space::create_space_with_identity_and_name(
            &self.operator,
            space_id,
            slug,
            display_name,
            &self.root_uri,
        )
        .await?;
        lease.ensure_held()?;
        self.commit_space_slug_claim(slug, &space_id.to_string(), claim.claim_id)
            .await?;
        lease.finish().await?;
        Ok(space_id)
    }

    /// Reserve a mutable slug with a storage-level conditional create before
    /// allocating the UUID directory. The process mutex only optimizes local
    /// callers; the claim is the cross-process/shared-backend uniqueness
    /// boundary. A claim is intentionally left behind if bootstrap crashes so
    /// an explicit creation-recovery path can resume the same immutable Space
    /// instead of reusing an ambiguous slug.
    async fn claim_space_slug(&self, slug: &str, space_id: &str) -> Result<SpaceSlugClaim> {
        self.claim_space_slug_with_owner_and_name(slug, space_id, None, slug)
            .await
    }

    async fn claim_space_slug_with_owner_and_name(
        &self,
        slug: &str,
        space_id: &str,
        owner: Option<(Uuid, String)>,
        space_name: &str,
    ) -> Result<SpaceSlugClaim> {
        self.operator.create_dir(SPACE_SLUG_CLAIMS_DIR).await?;
        let _claim_lock = acquire_local_space_slug_claim_lock(&self.operator, slug).await?;
        let claim_path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json");
        let now = Utc::now();
        let claim_record = SpaceSlugClaim {
            slug: slug.to_string(),
            space_name: space_name.to_string(),
            space_id: space_id.to_string(),
            state: "pending".to_string(),
            claim_id: Uuid::now_v7(),
            created_at: now.to_rfc3339(),
            heartbeat_at: now.to_rfc3339(),
            expires_at: (now + ChronoDuration::from_std(SPACE_SLUG_CLAIM_LEASE)?).to_rfc3339(),
            owner_principal_id: owner.as_ref().map(|(principal_id, _)| *principal_id),
            owner_display_name: owner.map(|(_, display_name)| display_name),
        };
        let claim = serde_json::to_vec(&claim_record)?;
        if let Some((existing, etag)) = self.read_space_slug_claim_exact(slug).await? {
            if existing.state != "released" {
                return Err(AppError::conflict(
                    ErrorCode::SpaceAlreadyExists,
                    format!("Space slug already exists: {slug}"),
                )
                .into());
            }
            self.write_space_slug_claim(&claim_path, claim, etag.as_deref())
                .await?;
        } else {
            OpendalStorage::from_operator(&self.operator)
                .write_if_absent(&claim_path, claim)
                .await
                .map_err(|error| {
                    if error.chain().any(|cause| {
                        cause.downcast_ref::<opendal::Error>().is_some_and(|error| {
                            matches!(
                                error.kind(),
                                opendal::ErrorKind::AlreadyExists
                                    | opendal::ErrorKind::ConditionNotMatch
                            )
                        }) || cause
                            .downcast_ref::<std::io::Error>()
                            .is_some_and(|error| error.kind() == std::io::ErrorKind::AlreadyExists)
                    }) {
                        return AppError::conflict(
                            ErrorCode::SpaceAlreadyExists,
                            format!("Space slug already exists: {slug}"),
                        )
                        .into();
                    }
                    error.context("claim Space slug with conditional storage create")
                })?;
        }
        Ok(claim_record)
    }

    async fn commit_space_slug_claim(
        &self,
        slug: &str,
        space_id: &str,
        claim_id: Uuid,
    ) -> Result<()> {
        let _claim_lock = acquire_local_space_slug_claim_lock(&self.operator, slug).await?;
        let Some((claim, etag)) = self.read_space_slug_claim_exact(slug).await? else {
            bail!("Space slug claim disappeared before bootstrap commit: {slug}");
        };
        if claim.state == "committed" {
            if claim.space_id == space_id && claim.claim_id == claim_id {
                return Ok(());
            }
            bail!("Space slug claim is owned by another Space: {slug}");
        }
        if claim.state != "pending"
            || claim.space_id != space_id
            || claim.claim_id != claim_id
            || claim.is_expired()?
        {
            bail!("Space slug claim is owned by another Space: {slug}");
        }
        let mut committed_claim = claim;
        committed_claim.state = "committed".to_string();
        let committed = serde_json::to_vec(&committed_claim)?;
        self.write_space_slug_claim(
            &format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json"),
            committed.clone(),
            etag.as_deref(),
        )
        .await?;
        // The claim JSON is the version-fenced commit record. The marker is a
        // derived discovery hint and may be rewritten after a released slug
        // is claimed again; it is never used to authorize the transition.
        let committed_path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}{SPACE_SLUG_COMMITTED_SUFFIX}");
        self.operator.write(&committed_path, committed).await?;
        Ok(())
    }

    async fn space_slug_claim_is_committed(
        &self,
        slug: &str,
        claim: &SpaceSlugClaim,
    ) -> Result<bool> {
        if claim.state == "committed" {
            return Ok(true);
        }
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}{SPACE_SLUG_COMMITTED_SUFFIX}");
        let Some(bytes) = crate::read_object_exact_optional(&self.operator, &path).await? else {
            return Ok(false);
        };
        let marker: SpaceSlugClaim = serde_json::from_slice(&bytes)
            .map_err(|error| anyhow!("invalid Space slug commit marker for {slug}: {error}"))?;
        Ok(marker.slug == slug
            && marker.space_id == claim.space_id
            && marker.claim_id == claim.claim_id
            && marker.state == "committed")
    }

    async fn read_space_slug_claim(&self, slug: &str) -> Result<Option<SpaceSlugClaim>> {
        Ok(self
            .read_space_slug_claim_exact(slug)
            .await?
            .map(|(claim, _)| claim))
    }

    async fn read_space_slug_claim_exact(
        &self,
        slug: &str,
    ) -> Result<Option<(SpaceSlugClaim, Option<String>)>> {
        validate_storage_id(validate_space_id(slug))?;
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json");
        let metadata = match self.operator.stat(&path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == opendal::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let etag = metadata
            .etag()
            .filter(|etag| !etag.is_empty())
            .map(str::to_owned);
        let bytes = match etag.as_deref() {
            Some(etag) => {
                self.operator
                    .read_options(
                        &path,
                        opendal::options::ReadOptions {
                            if_match: Some(etag.to_string()),
                            ..Default::default()
                        },
                    )
                    .await?
            }
            None if matches!(self.operator.info().scheme(), "memory" | "fs" | "file") => {
                self.operator.read(&path).await?
            }
            None => bail!("shared Space slug claim read requires an exact ETag"),
        };
        let claim: SpaceSlugClaim = serde_json::from_slice(&bytes.to_vec())
            .map_err(|error| anyhow!("invalid Space slug claim for {slug}: {error}"))?;
        if claim.slug != slug {
            bail!("Space slug claim path and payload disagree for {slug}");
        }
        validate_storage_id(validate_space_id(&claim.space_id))?;
        if !matches!(claim.state.as_str(), "pending" | "committed" | "released") {
            bail!("invalid Space slug claim state for {slug}");
        }
        if claim.space_id != slug {
            if let Ok(space_uid) = Uuid::parse_str(&claim.space_id) {
                if space_uid.get_version() != Some(uuid::Version::SortRand) {
                    bail!("identity Space slug claim must use a UUIDv7: {slug}");
                }
            } else if !space::space_exists(&self.operator, &claim.space_id).await? {
                bail!("legacy Space slug claim points to a missing Space: {slug}");
            }
        }
        Ok(Some((claim, etag)))
    }

    async fn write_space_slug_claim(
        &self,
        path: &str,
        bytes: Vec<u8>,
        expected_etag: Option<&str>,
    ) -> Result<()> {
        if let Some(etag) = expected_etag {
            self.operator
                .write_options(
                    path,
                    bytes,
                    WriteOptions {
                        if_match: Some(etag.to_string()),
                        ..Default::default()
                    },
                )
                .await?;
        } else if matches!(self.operator.info().scheme(), "memory" | "fs" | "file") {
            self.operator.write(path, bytes).await?;
        } else {
            bail!("shared Space slug claim write requires an exact ETag")
        }
        Ok(())
    }

    fn start_space_slug_claim_heartbeat(&self, claim: &SpaceSlugClaim) -> SpaceSlugClaimLease {
        let operator = self.operator.clone();
        let heartbeat_claim = claim.clone();
        let lost = Arc::new(AtomicBool::new(false));
        let heartbeat_lost = lost.clone();
        let heartbeat = tokio::spawn(async move {
            loop {
                tokio::time::sleep(SPACE_SLUG_CLAIM_HEARTBEAT).await;
                if renew_space_slug_claim(&operator, &heartbeat_claim)
                    .await
                    .is_err()
                {
                    heartbeat_lost.store(true, Ordering::Release);
                    return;
                }
            }
        });
        SpaceSlugClaimLease {
            lost,
            heartbeat: Some(heartbeat),
        }
    }

    async fn take_over_expired_space_slug_claim(
        &self,
        claim: &SpaceSlugClaim,
    ) -> Result<Option<SpaceSlugClaim>> {
        if !claim.is_expired()? {
            return Ok(None);
        }
        let _claim_lock = acquire_local_space_slug_claim_lock(&self.operator, &claim.slug).await?;
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}{}.json", claim.slug);
        let metadata = self.operator.stat(&path).await?;
        let etag = metadata
            .etag()
            .filter(|etag| !etag.is_empty())
            .map(str::to_owned);
        if etag.is_none() && !matches!(self.operator.info().scheme(), "memory" | "fs" | "file") {
            bail!("shared expired Space slug claim takeover requires an exact ETag");
        }
        let current = self
            .operator
            .read_options(
                &path,
                opendal::options::ReadOptions {
                    if_match: etag.clone(),
                    ..Default::default()
                },
            )
            .await?;
        let current: SpaceSlugClaim = serde_json::from_slice(&current.to_vec())?;
        if current.state != "pending"
            || current.claim_id != claim.claim_id
            || !current.is_expired()?
        {
            return Ok(None);
        }
        let now = Utc::now();
        let mut replacement = current;
        replacement.claim_id = Uuid::now_v7();
        replacement.created_at = now.to_rfc3339();
        replacement.heartbeat_at = now.to_rfc3339();
        replacement.expires_at =
            (now + ChronoDuration::from_std(SPACE_SLUG_CLAIM_LEASE)?).to_rfc3339();
        if let Some(etag) = etag {
            self.operator
                .write_options(
                    &path,
                    serde_json::to_vec(&replacement)?,
                    WriteOptions {
                        if_match: Some(etag),
                        ..Default::default()
                    },
                )
                .await
                .map_err(anyhow::Error::from)?;
        } else if matches!(self.operator.info().scheme(), "memory" | "fs" | "file") {
            self.operator
                .write(&path, serde_json::to_vec(&replacement)?)
                .await?;
        } else {
            bail!("shared expired Space slug claim takeover requires an exact ETag")
        }
        Ok(Some(replacement))
    }

    async fn release_space_slug_claim(
        &self,
        slug: &str,
        space_id: &str,
        claim_id: Option<Uuid>,
    ) -> Result<()> {
        let _claim_lock = acquire_local_space_slug_claim_lock(&self.operator, slug).await?;
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json");
        let Some((claim, etag)) = self.read_space_slug_claim_exact(slug).await? else {
            return Ok(());
        };
        if claim.space_id == space_id && claim_id.is_none_or(|expected| expected == claim.claim_id)
        {
            let committed_path =
                format!("{SPACE_SLUG_CLAIMS_DIR}{slug}{SPACE_SLUG_COMMITTED_SUFFIX}");
            match self.operator.delete(&committed_path).await {
                Ok(()) => {}
                Err(error) if error.kind() == opendal::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let mut released = claim;
            released.state = "released".to_string();
            if matches!(self.operator.info().scheme(), "memory" | "fs" | "file") {
                // Local claim operations are protected by the inter-process
                // lock above. Removing the local tombstone keeps the
                // filesystem layout compact; shared backends retain the
                // version-fenced released record for the next conditional
                // claimant.
                match self.operator.delete(&path).await {
                    Ok(()) => {}
                    Err(error) if error.kind() == opendal::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            } else {
                self.write_space_slug_claim(&path, serde_json::to_vec(&released)?, etag.as_deref())
                    .await?;
            }
        }
        Ok(())
    }

    #[cfg(test)]
    async fn expire_space_slug_claim_for_test(&self, slug: &str) -> Result<()> {
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json");
        let Some(mut claim) = self.read_space_slug_claim(slug).await? else {
            bail!("test claim does not exist: {slug}");
        };
        claim.expires_at = (Utc::now() - ChronoDuration::seconds(1)).to_rfc3339();
        self.operator
            .write(&path, serde_json::to_vec(&claim)?)
            .await?;
        Ok(())
    }

    async fn claimed_space_metadata_slug(&self, space_id: &str) -> Result<Option<String>> {
        let path = format!("spaces/{space_id}/meta.json");
        let Some(bytes) = crate::read_object_exact_optional(&self.operator, &path).await? else {
            return Ok(None);
        };
        let metadata: Value = serde_json::from_slice(&bytes)
            .with_context(|| format!("decode Space metadata for claim recovery: {space_id}"))?;
        space::validate_current_space_metadata(space_id, &metadata)?;
        metadata
            .get("slug")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .context("Space metadata has no slug")
            .map(Some)
    }

    async fn ensure_claimed_space_owner(&self, claim: &SpaceSlugClaim) -> Result<()> {
        let (Some(principal_id), Some(display_name)) = (
            claim.owner_principal_id,
            claim.owner_display_name.as_deref(),
        ) else {
            return Ok(());
        };
        let space_uid = Uuid::parse_str(&claim.space_id)
            .context("principal-backed Space slug claim does not use a UUID directory")?;
        let authorizer = Authorizer::new(self.operator.clone());
        // Apply the same legacy-layout rejection before either validating or
        // creating authorization state. Recovery must not upgrade an
        // ambiguous pre-current ownership layout merely because the claim is
        // otherwise expired and structurally repairable.
        authorizer
            .validate_current_layout(&claim.space_id, space_uid)
            .await?;
        let state_path = format!("spaces/{}/security/principals.json", claim.space_id);
        if self.operator.exists(&state_path).await? {
            Ok(())
        } else {
            self.ensure_authoritative_mutation_contract()?;
            authorizer
                .initialize_owner(&claim.space_id, space_uid, principal_id, display_name)
                .await
        }
    }

    /// Repairs a claim-backed Space before ordinary slug lookup. A claim is a
    /// durable recovery pointer, not a reason to permanently reserve a slug:
    /// complete metadata with a different current slug releases an interrupted
    /// rename claim, while incomplete bootstrap is resumed under its original
    /// immutable UUID.
    async fn recover_claimed_space(&self, slug: &str) -> Result<Option<String>> {
        let Some(claim) = self.read_space_slug_claim(slug).await? else {
            return Ok(None);
        };
        self.ensure_mutation_admitted(&claim.space_id).await?;
        let committed = self.space_slug_claim_is_committed(slug, &claim).await?;
        if committed {
            // A committed Space becoming incomplete is corruption, not an
            // interrupted create. Never turn backend/validation errors into a
            // repair decision after the durable commit marker exists.
            space::validate_complete_bootstrap(&self.operator, &claim.space_id).await?;
            self.ensure_claimed_space_owner(&claim).await?;
            let metadata = space::get_space_raw(&self.operator, &claim.space_id).await?;
            if metadata.get("slug").and_then(Value::as_str) == Some(slug) {
                return Ok(Some(claim.space_id));
            }
            self.ensure_authoritative_mutation_contract()?;
            self.release_space_slug_claim(slug, &claim.space_id, Some(claim.claim_id))
                .await?;
            return Ok(None);
        }

        // Pending claims are leases.  Never release or repair a live claim:
        // the original writer may still be between its target claim and the
        // authoritative metadata swap.  Takeover is an ETag-guarded state
        // transition after expiry, so a concurrent heartbeat or recovery
        // winner cannot be silently displaced.
        if claim.is_expired()? {
            self.ensure_authoritative_mutation_contract()?;
        }
        let Some(claim) = self.take_over_expired_space_slug_claim(&claim).await? else {
            return Ok(None);
        };
        let lease = self.start_space_slug_claim_heartbeat(&claim);
        let recovered = async {
            if let Some(metadata_slug) = self.claimed_space_metadata_slug(&claim.space_id).await? {
                if metadata_slug != slug {
                    self.release_space_slug_claim(slug, &claim.space_id, Some(claim.claim_id))
                        .await?;
                    return Ok(None);
                }
            }

            if claim.space_id != claim.slug {
                if let Ok(space_uid) = Uuid::parse_str(&claim.space_id) {
                    space::repair_space_with_identity(
                        &self.operator,
                        space_uid,
                        slug,
                        &claim.space_name,
                        &self.root_uri,
                    )
                    .await?;
                } else {
                    space::repair_space(&self.operator, &claim.space_id, slug, &self.root_uri)
                        .await?;
                }
            } else if space::space_exists(&self.operator, &claim.space_id).await? {
                space::repair_space(&self.operator, &claim.space_id, slug, &self.root_uri).await?;
            } else {
                // A legacy create can crash after claiming but before writing
                // meta.json. No authoritative object exists in that case, so
                // the expired claim can be safely released by its new owner.
                self.release_space_slug_claim(slug, &claim.space_id, Some(claim.claim_id))
                    .await?;
                return Ok(None);
            }
            space::validate_complete_bootstrap(&self.operator, &claim.space_id).await?;
            self.ensure_claimed_space_owner(&claim).await?;
            lease.ensure_held()?;
            self.commit_space_slug_claim(slug, &claim.space_id, claim.claim_id)
                .await?;
            Ok(Some(claim.space_id.clone()))
        }
        .await;
        let finish = lease.finish().await;
        match (recovered, finish) {
            (Ok(value), Ok(())) => Ok(value),
            (Err(error), Ok(())) => Err(error),
            (Ok(_), Err(error)) => Err(error),
            (Err(error), Err(finish_error)) => {
                Err(error.context(format!("finish Space slug claim lease: {finish_error:#}")))
            }
        }
    }

    pub async fn create_space_for_principal(
        &self,
        slug: &str,
        principal_id: Uuid,
        display_name: &str,
    ) -> Result<Uuid> {
        self.create_space_for_principal_with_uid(slug, Uuid::now_v7(), principal_id, display_name)
            .await
    }

    pub async fn create_space_for_principal_with_uid(
        &self,
        slug: &str,
        space_uid: Uuid,
        principal_id: Uuid,
        display_name: &str,
    ) -> Result<Uuid> {
        self.create_space_for_principal_with_uid_and_name(
            slug,
            space_uid,
            principal_id,
            display_name,
            slug,
        )
        .await
    }

    pub async fn create_space_for_principal_with_name(
        &self,
        slug: &str,
        principal_id: Uuid,
        owner_display_name: &str,
        space_name: &str,
    ) -> Result<Uuid> {
        self.create_space_for_principal_with_uid_and_name(
            slug,
            Uuid::now_v7(),
            principal_id,
            owner_display_name,
            space_name,
        )
        .await
    }

    async fn create_space_for_principal_with_uid_and_name(
        &self,
        slug: &str,
        space_uid: Uuid,
        principal_id: Uuid,
        owner_display_name: &str,
        space_name: &str,
    ) -> Result<Uuid> {
        let creation_lock = SPACE_CREATION_SERIALIZER
            .get_or_init(|| Arc::new(AsyncMutex::new(())))
            .clone();
        let _creation_guard = creation_lock.lock().await;
        // Space bootstrap spans the Space scaffold, the authorization owner,
        // and the Node binding performed by the server.  There is no atomic
        // multi-object fence for shared backends, so fail before the first
        // write instead of leaving a partially bootstrapped Space that cannot
        // be retried under the same slug.
        Authorizer::new(self.operator.clone()).ensure_authoritative_mutation_contract()?;
        validate_storage_id(validate_space_id(slug))?;
        if space_uid.get_version() != Some(uuid::Version::SortRand) {
            bail!("new Space UID must be a UUIDv7");
        }
        crate::iceberg_store::ensure_mutation_admitted(&self.operator, &format!("spaces/{slug}"))
            .await?;
        if self.recover_claimed_space(slug).await?.is_some()
            || self.space_id_by_slug(slug).await?.is_some()
        {
            return Err(AppError::conflict(
                ugoite_core::error::ErrorCode::SpaceAlreadyExists,
                format!("Space slug already exists: {slug}"),
            )
            .into());
        }
        let space_id = space_uid.to_string();
        let claim = self
            .claim_space_slug_with_owner_and_name(
                slug,
                &space_id,
                Some((principal_id, owner_display_name.to_string())),
                space_name,
            )
            .await?;
        let lease = self.start_space_slug_claim_heartbeat(&claim);
        space::create_space_with_identity_and_name(
            &self.operator,
            space_uid,
            slug,
            space_name,
            &self.root_uri,
        )
        .await?;
        Authorizer::new(self.operator.clone())
            .initialize_owner(&space_id, space_uid, principal_id, owner_display_name)
            .await?;
        lease.ensure_held()?;
        self.commit_space_slug_claim(slug, &space_id, claim.claim_id)
            .await?;
        lease.finish().await?;
        Ok(space_uid)
    }

    pub async fn space_uid(&self, space_id: &str) -> Result<Uuid> {
        let raw = self.get_space(space_id).await?;
        let space_uid = raw
            .get("space_uid")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Space is missing immutable space_uid"))
            .and_then(|value| Uuid::parse_str(value).map_err(anyhow::Error::from))?;
        for candidate_id in self.list_space_ids().await? {
            if candidate_id == space_id {
                continue;
            }
            let candidate = self.get_space(&candidate_id).await?;
            let candidate_uid = candidate
                .get("space_uid")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow!("Space is missing immutable space_uid"))
                .and_then(|value| Uuid::parse_str(value).map_err(anyhow::Error::from))?;
            if candidate_uid == space_uid {
                bail!(
                    "duplicate immutable space_uid {space_uid} is used by Spaces {space_id} and {candidate_id}"
                );
            }
        }
        Ok(space_uid)
    }

    /// Classifies a complete Space for server startup and first-node setup.
    /// This method does not create or repair authorization state. Only an
    /// exact NotFound for the authorization object is treated as unclaimed;
    /// malformed JSON and every other storage error remain errors.
    pub async fn classify_space_for_node_onboarding(
        &self,
        space_id: &str,
    ) -> Result<SpaceOnboardingState> {
        space::validate_complete_bootstrap(&self.operator, space_id)
            .await
            .context("validate complete Space before onboarding classification")?;
        let metadata = self.get_space(space_id).await?;
        let uid = metadata
            .get("space_uid")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Space metadata is missing immutable space_uid"))
            .and_then(|value| Uuid::parse_str(value).map_err(anyhow::Error::from))?;
        let slug = metadata
            .get("slug")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| anyhow!("Space metadata is missing slug"))?
            .to_string();

        let claim = self.read_space_slug_claim(&slug).await?;
        if let Some(claim) = &claim {
            if claim.slug != slug || claim.space_id != space_id {
                return Ok(SpaceOnboardingState::InvalidOrForeign {
                    uid: Some(uid),
                    slug: Some(slug),
                    reason: "slug claim identifies a different Space".to_string(),
                });
            }
            match claim.state.as_str() {
                "pending" => {
                    return Ok(SpaceOnboardingState::IncompleteOrPending {
                        uid: Some(uid),
                        slug: Some(slug),
                        reason: "slug claim recovery is pending".to_string(),
                    });
                }
                "released" => {
                    return Ok(SpaceOnboardingState::InvalidOrForeign {
                        uid: Some(uid),
                        slug: Some(slug),
                        reason: "slug claim has been released".to_string(),
                    });
                }
                "committed" => {}
                _ => unreachable!("slug claim reader validates state"),
            }
        }

        let authorizer = Authorizer::new(self.operator.clone());
        let auth_state = authorizer.state_if_present(space_id, uid).await?;
        // This also rejects legacy authorization markers and membership-
        // managed settings when the current authorization object is absent.
        // Exact absence only establishes a candidate portable Space; it must
        // not bypass the rest of current-layout validation.
        authorizer.validate_current_layout(space_id, uid).await?;
        match auth_state {
            Some(_state) => {
                // The slug claim owner records who first claimed the name.
                // Ownership can later move through the supported authz API,
                // so current authorization state is authoritative here.
                Ok(SpaceOnboardingState::ClaimedValid { uid, slug })
            }
            None => {
                if claim
                    .as_ref()
                    .is_some_and(|claim| claim.owner_principal_id.is_some())
                {
                    return Ok(SpaceOnboardingState::InvalidOrForeign {
                        uid: Some(uid),
                        slug: Some(slug),
                        reason: "owner-backed slug claim has no authorization state".into(),
                    });
                }
                Ok(SpaceOnboardingState::PortableUnclaimed { uid, slug })
            }
        }
    }

    /// Recovers a setup claim only when its slug record and any existing
    /// Space resolve to the UID/principal fixed in Node control state.
    pub async fn recover_initial_space_claim_target(
        &self,
        slug: &str,
        expected_space_uid: Uuid,
        _expected_principal_id: Uuid,
    ) -> Result<Option<String>> {
        if expected_space_uid.get_version() != Some(uuid::Version::SortRand) {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "initial Space claim target must use a UUIDv7",
            )
            .into());
        }
        let expected_space_id = expected_space_uid.to_string();
        if let Some(claim) = self.read_space_slug_claim(slug).await? {
            if claim.state == "released" || claim.space_id != expected_space_id {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "SPACE_ONBOARDING_TARGET_CONFLICT",
                )
                .into());
            }
            if claim.state == "pending" {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "SPACE_ONBOARDING_TARGET_PENDING",
                )
                .into());
            }
            // Committed Knowledge is authoritative and must be inspected
            // without the generic slug recovery path: that path can restore
            // missing authorization state from historical owner metadata.
            // Setup must never reinterpret a missing/corrupt ACL as a fresh
            // portable Space or repair it implicitly.
            return match self
                .classify_space_for_node_onboarding(&expected_space_id)
                .await?
            {
                SpaceOnboardingState::ClaimedValid {
                    uid,
                    slug: current_slug,
                }
                | SpaceOnboardingState::PortableUnclaimed {
                    uid,
                    slug: current_slug,
                } if uid == expected_space_uid && current_slug == slug => {
                    Ok(Some(expected_space_id))
                }
                _ => Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "SPACE_ONBOARDING_TARGET_CONFLICT",
                )
                .into()),
            };
        }
        if let Some(existing_space_id) = self.space_id_by_slug(slug).await? {
            if existing_space_id != expected_space_id {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "SPACE_ONBOARDING_TARGET_CONFLICT",
                )
                .into());
            }
            match self
                .classify_space_for_node_onboarding(&existing_space_id)
                .await?
            {
                SpaceOnboardingState::ClaimedValid {
                    uid,
                    slug: current_slug,
                }
                | SpaceOnboardingState::PortableUnclaimed {
                    uid,
                    slug: current_slug,
                } if uid == expected_space_uid && current_slug == slug => {}
                _ => {
                    return Err(AppError::conflict(
                        ErrorCode::InvalidInput,
                        "SPACE_ONBOARDING_TARGET_CONFLICT",
                    )
                    .into());
                }
            }
            return Ok(Some(existing_space_id));
        }
        Ok(None)
    }

    /// Persist the first setup owner into an existing portable slug claim.
    /// Prefix-only transfers have no outer claim record and remain valid with
    /// no record; a present record must match the exact UID. An existing
    /// owner remains historical metadata after a later supported transfer.
    pub async fn bind_initial_space_slug_claim_owner(
        &self,
        slug: &str,
        expected_space_uid: Uuid,
        expected_principal_id: Uuid,
    ) -> Result<()> {
        let space_id = expected_space_uid.to_string();
        let _claim_lock = acquire_local_space_slug_claim_lock(&self.operator, slug).await?;
        let Some((mut claim, etag)) = self.read_space_slug_claim_exact(slug).await? else {
            return Ok(());
        };
        if claim.state != "committed" || claim.space_id != space_id {
            return Err(AppError::conflict(
                ErrorCode::InvalidInput,
                "SPACE_ONBOARDING_TARGET_CONFLICT",
            )
            .into());
        }
        let metadata = self.get_space(&space_id).await?;
        if metadata.get("space_uid").and_then(Value::as_str) != Some(space_id.as_str())
            || metadata.get("slug").and_then(Value::as_str) != Some(slug)
        {
            return Err(AppError::conflict(
                ErrorCode::InvalidInput,
                "SPACE_ONBOARDING_TARGET_CONFLICT",
            )
            .into());
        }
        let authorization = Authorizer::new(self.operator.clone())
            .state(&space_id)
            .await?;
        let active_owner = authorization
            .memberships
            .values()
            .filter(|membership| matches!(membership.role, SpaceRole::Owner))
            .find_map(|membership| {
                authorization
                    .principals
                    .get(&membership.principal_id)
                    .filter(|principal| {
                        matches!(principal.kind, PrincipalKind::Human)
                            && matches!(principal.state, PrincipalState::Active)
                    })
                    .map(|principal| principal.principal_id)
            });
        if active_owner != Some(expected_principal_id) {
            return Err(AppError::conflict(
                ErrorCode::InvalidInput,
                "SPACE_ONBOARDING_OWNER_CHANGED",
            )
            .into());
        }
        // Preserve the original claimer as historical metadata after an
        // authorized ownership transfer. Only fill an ownerless record.
        if claim.owner_principal_id.is_some() {
            return Ok(());
        }
        claim.owner_principal_id = Some(expected_principal_id);
        self.write_space_slug_claim(
            &format!("{SPACE_SLUG_CLAIMS_DIR}{slug}.json"),
            serde_json::to_vec(&claim)?,
            etag.as_deref(),
        )
        .await
    }

    pub async fn list_space_ids(&self) -> Result<Vec<String>> {
        self.list_space_ids_inner()
            .await
            .map_err(|error| space::space_discovery_failure("<spaces>", "service_listing", error))
    }

    async fn list_space_ids_inner(&self) -> Result<Vec<String>> {
        let live_pending_space_ids = self.live_pending_claim_space_ids().await?;
        let discovered_space_ids = space::list_spaces_discovery(&self.operator).await?;
        let mut space_ids = Vec::with_capacity(discovered_space_ids.len());
        for space_id in discovered_space_ids {
            if live_pending_space_ids.contains(&space_id) {
                continue;
            }
            space::validate_discoverable_space(&self.operator, &space_id).await?;
            space_ids.push(space_id);
        }
        Ok(space_ids)
    }

    /// Lists complete Spaces for already-resolved Node principals. `None`
    /// denotes an explicit identity-level visibility denial; every other
    /// failure remains a typed discovery diagnostic. Keeping this decision in
    /// the application service prevents the HTTP adapter from treating
    /// corruption or storage failures as invisible Spaces.
    ///
    /// The caller supplies a validated inventory from a single
    /// `list_space_ids` call in this operation. This method never re-runs
    /// discovery/validation itself, so one listing operation performs exactly
    /// one full Space-tree scan. No cross-request cache is used: the next
    /// request always reads fresh durable state.
    pub async fn list_spaces_authorized_for_principals(
        &self,
        principal_ids_by_space: &BTreeMap<String, Option<Vec<Uuid>>>,
    ) -> Result<Vec<Value>> {
        let space_ids = self.list_space_ids().await?;
        self.list_spaces_authorized_for_inventory(space_ids, principal_ids_by_space)
            .await
    }

    pub async fn list_spaces_authorized_for_inventory(
        &self,
        space_ids: Vec<String>,
        principal_ids_by_space: &BTreeMap<String, Option<Vec<Uuid>>>,
    ) -> Result<Vec<Value>> {
        let mut spaces = Vec::with_capacity(space_ids.len());
        for space_id in space_ids {
            let principal_ids = principal_ids_by_space.get(&space_id).ok_or_else(|| {
                space::space_discovery_failure(
                    &space_id,
                    "missing_principal_scope",
                    anyhow!("Space listing did not provide a principal scope"),
                )
            })?;
            let Some(principal_ids) = principal_ids else {
                continue;
            };
            if principal_ids.is_empty() {
                return Err(space::space_discovery_failure(
                    &space_id,
                    "empty_principal_scope",
                    anyhow!("Space listing principal scope is empty"),
                ));
            }

            let id_for_read = space_id.clone();
            let principals = principal_ids.clone();
            let result = Authorizer::new(self.operator.clone())
                .with_state_lock(&space_id, |state| async move {
                    for principal_id in &principals {
                        if !effective_actions_for_state(&state, *principal_id, None)?
                            .contains(&Action::Read)
                        {
                            return Err(AppError::forbidden(
                                "principal is not authorized for the requested read",
                            )
                            .into());
                        }
                    }
                    self.get_space(&id_for_read).await
                })
                .await;
            match result {
                Ok(space) => spaces.push(space),
                Err(error) if is_explicit_authorization_denial(&error) => continue,
                Err(error) => {
                    return Err(space::space_discovery_failure(
                        &space_id,
                        "authorized_space_read",
                        error,
                    ));
                }
            }
        }
        Ok(spaces)
    }

    async fn list_space_slug_claims(&self) -> Result<Vec<(String, SpaceSlugClaim)>> {
        let mut lister = match self.operator.lister(SPACE_SLUG_CLAIMS_DIR).await {
            Ok(lister) => lister,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut claims = Vec::new();
        while let Some(entry) = lister.try_next().await? {
            if entry.metadata().mode() != EntryMode::FILE {
                continue;
            }
            let Some(slug) = entry
                .path()
                .strip_prefix(SPACE_SLUG_CLAIMS_DIR)
                .and_then(|name| name.strip_suffix(".json"))
            else {
                continue;
            };
            if let Some(claim) = self.read_space_slug_claim(slug).await? {
                claims.push((slug.to_string(), claim));
            }
        }
        Ok(claims)
    }

    async fn live_pending_claim_space_ids(&self) -> Result<BTreeSet<String>> {
        let mut space_ids = BTreeSet::new();
        for (slug, claim) in self.list_space_slug_claims().await? {
            if claim.state == "pending"
                && !claim.is_expired()?
                && !self.space_slug_claim_is_committed(&slug, &claim).await?
            {
                // Only a claim whose target metadata still names the claim
                // slug may hide a crash-left incomplete bootstrap. A rename
                // claim before metadata publication and a mismatched claim
                // must not suppress an otherwise valid Space or corruption.
                if self
                    .claimed_space_metadata_slug(&claim.space_id)
                    .await?
                    .as_deref()
                    != Some(slug.as_str())
                {
                    continue;
                }
                match space::validate_complete_bootstrap(&self.operator, &claim.space_id).await {
                    Ok(()) => {}
                    Err(error) if error.to_string().contains("incomplete Space bootstrap:") => {
                        space_ids.insert(claim.space_id);
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(space_ids)
    }

    /// Reconcile expired create/rename claims before strict Space enumeration.
    /// A pending claim is the durable recovery pointer for a crash-left
    /// bootstrap; live claims remain untouched, while committed claims are
    /// deliberately left to strict validation so corruption cannot be hidden.
    pub async fn recover_pending_space_claims(&self) -> Result<()> {
        for (slug, claim) in self.list_space_slug_claims().await? {
            if claim.state == "pending" {
                self.ensure_mutation_admitted(&claim.space_id).await?;
                let _ = self.recover_claimed_space(&slug).await?;
            }
        }
        Ok(())
    }

    /// Refuses onboarding while any durable slug claim remains pending,
    /// including live claims omitted from ordinary Space discovery.
    pub async fn validate_no_pending_space_claims(&self) -> Result<()> {
        for (slug, claim) in self.list_space_slug_claims().await? {
            if claim.state == "pending" {
                bail!("Space slug claim recovery remains pending for {slug}");
            }
        }
        Ok(())
    }

    pub async fn space_id_by_slug(&self, slug: &str) -> Result<Option<String>> {
        for space_id in self.list_space_ids().await? {
            let meta = self.get_space(&space_id).await?;
            if meta.get("slug").and_then(Value::as_str) == Some(slug) {
                return Ok(Some(space_id));
            }
        }
        Ok(None)
    }

    /// Explicitly repairs a claim-backed interrupted creation, then performs
    /// the normal complete-Space lookup. Ordinary reads remain side-effect
    /// free and therefore do not silently finish a crash-left bootstrap.
    pub async fn recover_space_id_by_slug(&self, slug: &str) -> Result<Option<String>> {
        if let Some(space_id) = self.recover_claimed_space(slug).await? {
            return Ok(Some(space_id));
        }
        self.space_id_by_slug(slug).await
    }

    pub async fn get_space(&self, space_id: &str) -> Result<Value> {
        validate_storage_id(validate_space_id(space_id))?;
        space::get_space_raw(&self.operator, space_id).await
    }

    pub async fn list_pins(&self, space_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        Ok(serde_json::to_value(workspace.list_pins().await?)?)
    }

    pub async fn list_changes(&self, space_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        Ok(serde_json::to_value(workspace.list_changes().await?)?)
    }

    pub async fn page_changes(
        &self,
        space_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        let limit = change_history_page_limit(requested_limit)?;
        self.validate_complete_space(space_id).await?;
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let position = cursor
            .map(|cursor| {
                Self::decode_change_page_cursor(cursor, space_id, &signing_key).map_err(
                    |error| -> anyhow::Error {
                        AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()).into()
                    },
                )
            })
            .transpose()?
            .map(|token| {
                if token.query_hash.is_some() {
                    bail!("Change query cursor cannot be used for unfiltered paging");
                }
                Ok(token.position)
            })
            .transpose()
            .map_err(|error: anyhow::Error| {
                AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
            })?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let page = workspace.list_changes_page(position, limit).await?;
        let next_cursor = page
            .next
            .map(|position| {
                Self::encode_change_page_cursor(
                    &ChangeHistoryPageToken {
                        version: 1,
                        space_id: space_id.to_string(),
                        position,
                        query_hash: None,
                        sort_offset: None,
                    },
                    &signing_key,
                )
            })
            .transpose()?;
        Ok(json!({ "changes": page.changes, "next_cursor": next_cursor }))
    }

    pub async fn query_changes(
        &self,
        space_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
        query: ChangeHistoryQuery,
    ) -> Result<Value> {
        let limit = change_history_page_limit(requested_limit)?;
        let query = query
            .normalize()
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        let query_hash = Sha256::digest(serde_json::to_vec(&query)?)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        self.validate_complete_space(space_id).await?;
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        if !query.sort.is_empty() {
            let (snapshot, offset, page) = if let Some(cursor) = cursor {
                let token = Self::decode_change_page_cursor(cursor, space_id, &signing_key)
                    .map_err(|error| {
                        AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
                    })?;
                if token.query_hash.as_deref() != Some(query_hash.as_str()) {
                    return Err(AppError::invalid_input(
                        ErrorCode::InvalidInput,
                        "Change query cursor does not match the requested filters or sort",
                    )
                    .into());
                }
                let offset = token.sort_offset.ok_or_else(|| {
                    AppError::invalid_input(
                        ErrorCode::InvalidInput,
                        "Change query cursor does not contain a sorted page position",
                    )
                })?;
                let page = workspace
                    .list_changes_page(
                        Some(token.position.clone()),
                        CHANGE_QUERY_SORT_MAX_PUBLICATIONS + 1,
                    )
                    .await?;
                (token.position, offset, page)
            } else {
                let page = workspace
                    .list_changes_page(None, CHANGE_QUERY_SORT_MAX_PUBLICATIONS + 1)
                    .await?;
                let snapshot = page.start.clone().ok_or_else(|| {
                    AppError::invalid_input(
                        ErrorCode::InvalidInput,
                        "Change history snapshot could not be established",
                    )
                })?;
                (snapshot, 0, page)
            };
            if page.scanned_publications > CHANGE_QUERY_SORT_MAX_PUBLICATIONS || page.next.is_some()
            {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!(
                        "sorted Change queries are limited to {CHANGE_QUERY_SORT_MAX_PUBLICATIONS} publications"
                    ),
                )
                .into());
            }
            let mut changes = page
                .changes
                .into_iter()
                .filter(|change| query.matches(&change.change))
                .collect::<Vec<_>>();
            changes.sort_by(|left, right| {
                query.compare_changes(
                    &left.change,
                    &left.change_id,
                    left.generation,
                    &right.change,
                    &right.change_id,
                    right.generation,
                )
            });
            let page_end = offset.saturating_add(limit).min(changes.len());
            let has_more = page_end < changes.len();
            let changes = changes
                .into_iter()
                .skip(offset)
                .take(limit)
                .collect::<Vec<_>>();
            let next_cursor = if has_more {
                Some(Self::encode_change_page_cursor(
                    &ChangeHistoryPageToken {
                        version: 1,
                        space_id: space_id.to_string(),
                        position: snapshot,
                        query_hash: Some(query_hash),
                        sort_offset: Some(page_end),
                    },
                    &signing_key,
                )?)
            } else {
                None
            };
            return Ok(json!({ "changes": changes, "next_cursor": next_cursor }));
        }
        let position = cursor
            .map(|cursor| {
                Self::decode_change_page_cursor(cursor, space_id, &signing_key)
                    .map_err(|error| -> anyhow::Error {
                        AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()).into()
                    })
                    .and_then(|token| {
                        if token.query_hash.as_deref() != Some(query_hash.as_str())
                            || token.sort_offset.is_some()
                        {
                            bail!("Change query cursor does not match the requested filters");
                        }
                        Ok(token.position)
                    })
            })
            .transpose()
            .map_err(|error: anyhow::Error| {
                AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
            })?;
        let page = workspace.list_changes_page(position, limit).await?;
        let changes = page
            .changes
            .into_iter()
            .filter(|change| query.matches(&change.change))
            .collect::<Vec<_>>();
        let next_cursor = page
            .next
            .map(|position| {
                Self::encode_change_page_cursor(
                    &ChangeHistoryPageToken {
                        version: 1,
                        space_id: space_id.to_string(),
                        position,
                        query_hash: Some(query_hash),
                        sort_offset: None,
                    },
                    &signing_key,
                )
            })
            .transpose()?;
        Ok(json!({ "changes": changes, "next_cursor": next_cursor }))
    }

    /// Query a bounded Change page and attach the same evidence-backed
    /// summary used by `change.inspect`, evaluated with the caller's current
    /// Entry read scope. Each row is inspected against its already-resolved
    /// immutable publication, so a page does not restart Change lookup from
    /// the moving Catalog Head for every row.
    pub async fn query_changes_authorized_for_principals(
        &self,
        space_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
        query: ChangeHistoryQuery,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.query_changes_authorized_for_principals_with_revision_budget(
            space_id,
            requested_limit,
            cursor,
            query,
            principal_ids,
            CHANGE_QUERY_MAX_REVISION_READS,
        )
        .await
    }

    async fn query_changes_authorized_for_principals_with_revision_budget(
        &self,
        space_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
        query: ChangeHistoryQuery,
        principal_ids: &[Uuid],
        revision_read_budget: usize,
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        let mut revision_read_budget = revision_read_budget.min(CHANGE_QUERY_MAX_REVISION_READS);
        let mut page = self
            .query_changes(space_id, requested_limit, cursor, query)
            .await?;
        let Some(changes) = page.get_mut("changes").and_then(Value::as_array_mut) else {
            bail!("Change query page has no changes array");
        };
        if changes.is_empty() {
            return Ok(page);
        }

        let scopes = self
            .authorized_form_entry_scopes_for_principals(space_id, principal_ids)
            .await?;
        let scope_fingerprint = Self::change_inspect_scope_fingerprint(&scopes);
        let signing_key = self.sql_query_signing_key(space_id).await?;
        for row in changes {
            let published_change: crate::PublishedChange =
                serde_json::from_value(row.clone()).context("Change query row is invalid")?;
            let cursor = Self::encode_change_inspect_cursor(
                &ChangeInspectPageToken {
                    version: 2,
                    space_id: space_id.to_string(),
                    change_id: published_change.change_id.clone(),
                    publication: published_change.publication.clone(),
                    change: published_change.change.clone(),
                    scope_fingerprint: scope_fingerprint.clone(),
                    limit: 1,
                    offset: 0,
                    after_target: None,
                },
                &signing_key,
            )?;
            let (inspection, revision_rows) = self
                .inspect_change_inner_with_revision_budget(
                    space_id,
                    &published_change.change_id,
                    Some(1),
                    Some(&cursor),
                    Some(principal_ids),
                    Some(revision_read_budget),
                )
                .await?;
            revision_read_budget = revision_read_budget.saturating_sub(revision_rows);
            row["target_visibility"] = inspection["target_visibility"].clone();
            row["summary"] = inspection.get("summary").cloned().unwrap_or(Value::Null);
        }
        Ok(page)
    }

    /// Inspect a bounded, reverse-publication page of committed Changes for a
    /// Run using the caller's current Entry read scopes. Run is grouping
    /// metadata only; this view is derived exclusively from published Changes.
    pub async fn inspect_run_authorized_for_principals(
        &self,
        space_id: &str,
        run_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        let run_id = RunId::new(run_id)
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        let limit = run_inspect_page_limit(requested_limit)?;
        validate_run_inspect_cursor(cursor)?;
        let query = ChangeHistoryQuery {
            run_id: Some(run_id.to_string()),
            ..ChangeHistoryQuery::default()
        };
        let mut page = self
            .query_changes_authorized_for_principals(
                space_id,
                Some(limit),
                cursor,
                query,
                principal_ids,
            )
            .await?;
        page["run_id"] = json!(run_id);
        Ok(page)
    }

    /// Inspect a bounded, reverse-publication page of committed Changes for a
    /// trusted local core caller. Local callers see the same evidence summary
    /// as a fully authorized remote caller, without a server ACL identity.
    pub async fn inspect_run(
        &self,
        space_id: &str,
        run_id: &str,
        requested_limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        let run_id = RunId::new(run_id)
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        let limit = run_inspect_page_limit(requested_limit)?;
        validate_run_inspect_cursor(cursor)?;
        let query = ChangeHistoryQuery {
            run_id: Some(run_id.to_string()),
            ..ChangeHistoryQuery::default()
        };
        let mut page = self
            .query_changes(space_id, Some(limit), cursor, query)
            .await?;
        let changes = page
            .get_mut("changes")
            .and_then(Value::as_array_mut)
            .ok_or_else(|| anyhow!("Run inspection page has no changes array"))?;
        if !changes.is_empty() {
            self.validate_complete_space(space_id).await?;
            let workspace =
                iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id))
                    .await?;
            let scopes = workspace
                .list_forms_bounded(
                    MAX_AUTHORIZED_SCOPE_FORMS,
                    MAX_AUTHORIZED_SCOPE_FORM_DEFINITION_BYTES,
                )
                .await?
                .into_iter()
                .map(|form| (form.name.to_ascii_lowercase(), EntryScope::AllCurrent))
                .collect::<BTreeMap<_, _>>();
            let scope_fingerprint = Self::change_inspect_scope_fingerprint(&scopes);
            let signing_key = self.sql_query_signing_key(space_id).await?;
            for row in changes {
                let published_change: crate::PublishedChange =
                    serde_json::from_value(row.clone()).context("Run Change row is invalid")?;
                let cursor = Self::encode_change_inspect_cursor(
                    &ChangeInspectPageToken {
                        version: 2,
                        space_id: space_id.to_string(),
                        change_id: published_change.change_id.clone(),
                        publication: published_change.publication.clone(),
                        change: published_change.change.clone(),
                        scope_fingerprint: scope_fingerprint.clone(),
                        limit: 1,
                        offset: 0,
                        after_target: None,
                    },
                    &signing_key,
                )?;
                let inspection = self
                    .inspect_change_inner(
                        space_id,
                        &published_change.change_id,
                        Some(1),
                        Some(&cursor),
                        None,
                    )
                    .await?;
                row["target_visibility"] = inspection["target_visibility"].clone();
                row["summary"] = inspection.get("summary").cloned().unwrap_or(Value::Null);
            }
        }
        page["run_id"] = json!(run_id);
        Ok(page)
    }

    /// Inspect one committed Change using current Entry read scopes. Summary
    /// values are Change-wide only when every current Form is fully readable;
    /// partial access returns authorized target samples without a count or
    /// shared-delta claim.
    pub async fn inspect_change_authorized_for_principals(
        &self,
        space_id: &str,
        change_id: &str,
        requested_target_limit: Option<usize>,
        cursor: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.inspect_change_inner(
            space_id,
            change_id,
            requested_target_limit,
            cursor,
            Some(principal_ids),
        )
        .await
    }

    /// Inspect a committed Change for a trusted local core caller.
    pub async fn inspect_change(
        &self,
        space_id: &str,
        change_id: &str,
        requested_target_limit: Option<usize>,
        cursor: Option<&str>,
    ) -> Result<Value> {
        self.inspect_change_inner(space_id, change_id, requested_target_limit, cursor, None)
            .await
    }

    async fn inspect_change_inner(
        &self,
        space_id: &str,
        change_id: &str,
        requested_target_limit: Option<usize>,
        cursor: Option<&str>,
        principal_ids: Option<&[Uuid]>,
    ) -> Result<Value> {
        self.inspect_change_inner_with_revision_budget(
            space_id,
            change_id,
            requested_target_limit,
            cursor,
            principal_ids,
            None,
        )
        .await
        .map(|(inspection, _)| inspection)
    }

    async fn inspect_change_inner_with_revision_budget(
        &self,
        space_id: &str,
        change_id: &str,
        requested_target_limit: Option<usize>,
        cursor: Option<&str>,
        principal_ids: Option<&[Uuid]>,
        query_revision_read_budget: Option<usize>,
    ) -> Result<(Value, usize)> {
        self.validate_complete_space(space_id).await?;
        if change_id.trim().is_empty() || change_id.len() > 128 {
            return Err(
                AppError::invalid_input(ErrorCode::InvalidInput, "change_id is invalid").into(),
            );
        }
        let target_limit = requested_target_limit.unwrap_or(CHANGE_INSPECT_DEFAULT_TARGET_LIMIT);
        if !(1..=CHANGE_INSPECT_DEFAULT_TARGET_LIMIT).contains(&target_limit) {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                format!("limit must be between 1 and {CHANGE_INSPECT_DEFAULT_TARGET_LIMIT}"),
            )
            .into());
        }
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let cursor_token = cursor
            .map(|cursor| {
                Self::decode_change_inspect_cursor(
                    cursor,
                    space_id,
                    change_id,
                    target_limit,
                    &signing_key,
                )
                .map_err(|error| {
                    AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
                })
            })
            .transpose()?;
        if cursor_token
            .as_ref()
            .is_some_and(|token| token.offset > crate::MAX_NORMAL_READ_ROWS)
        {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Change inspection cursor offset is outside the supported read window",
            )
            .into());
        }

        let authorizer = Authorizer::new(self.operator.clone());
        let inspect = |state: Option<AuthorizationState>| async move {
            let workspace =
                iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id))
                    .await?;
            let scopes = if let Some(principal_ids) = principal_ids {
                let state = state.ok_or_else(|| anyhow!("authorization state is missing"))?;
                self.authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?
            } else {
                workspace
                    .list_forms_bounded(
                        MAX_AUTHORIZED_SCOPE_FORMS,
                        MAX_AUTHORIZED_SCOPE_FORM_DEFINITION_BYTES,
                    )
                    .await?
                    .into_iter()
                    .map(|form| (form.name.to_ascii_lowercase(), EntryScope::AllCurrent))
                    .collect()
            };
            let scope_fingerprint = Self::change_inspect_scope_fingerprint(&scopes);
            if cursor_token
                .as_ref()
                .is_some_and(|token| token.scope_fingerprint != scope_fingerprint)
            {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Change inspection cursor does not match the current read scope",
                )
                .into());
            }
            let published_change = if let Some(token) = &cursor_token {
                // The signed cursor carries the immutable Change metadata
                // found on the first page. Avoid searching from the moving
                // Head again: unrelated later publications must not push
                // this Change out of the bounded lookup window.
                crate::PublishedChange {
                    change_id: token.change_id.clone(),
                    generation: token.publication.generation,
                    change: token.change.clone(),
                    publication: token.publication.clone(),
                }
            } else {
                let mut cursor = None;
                let mut scanned_publications = 0usize;
                loop {
                    let remaining =
                        CHANGE_INSPECT_MAX_PUBLICATIONS.saturating_sub(scanned_publications);
                    if remaining == 0 {
                        return Err(AppError::invalid_input(
                            ErrorCode::InvalidInput,
                            "Change is outside the supported inspection window",
                        )
                        .into());
                    }
                    let page_limit = remaining.min(CHANGE_PAGE_MAX_LIMIT);
                    let page = workspace.list_changes_page(cursor, page_limit).await?;
                    scanned_publications += page_limit;
                    if let Some(found) = page
                        .changes
                        .into_iter()
                        .find(|published| published.change_id == change_id)
                    {
                        break found;
                    }
                    cursor = page.next;
                    if cursor.is_none() {
                        return Err(AppError::not_found(
                            ErrorCode::EntryNotFound,
                            format!("Change not found: {change_id}"),
                        )
                        .into());
                    }
                }
            };
            let publication = published_change.publication.clone();
            if cursor_token
                .as_ref()
                .is_some_and(|token| token.publication != publication)
            {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Change inspection cursor does not match the committed publication",
                )
                .into());
            }
            let offset = cursor_token.as_ref().map_or(0, |token| token.offset);
            // Pin the immutable publication once, then share its checkpoint
            // across every Form read in this inspection. Resolving the same
            // publication for each Form repeats catalog validation and can
            // dominate inspection cost in Spaces with many Forms.
            let checkpoint = workspace.resolve_publication(&publication).await?;
            let mut forms = workspace.forms_at_checkpoint(&checkpoint).await?;
            forms.sort_by_key(|form| form.id);
            let complete_visibility = forms.iter().all(|form| {
                scopes
                    .get(&form.name.to_ascii_lowercase())
                    .is_some_and(|scope| matches!(scope, EntryScope::AllCurrent))
            });
            let mut revision_rows = 0usize;
            let mut revision_budget_exhausted = false;
            let mut targets = BTreeMap::new();
            let mut evidence = Vec::new();
            let mut paged_after_target = None;
            let mut page_has_more = false;

            let use_keyset_page = !complete_visibility
                && query_revision_read_budget.is_none()
                && (offset == 0
                    || cursor_token
                        .as_ref()
                        .is_some_and(|token| token.after_target.is_some()));
            if use_keyset_page {
                let after_target = cursor_token.as_ref().and_then(|token| token.after_target);
                let mut selected = Vec::with_capacity(target_limit.saturating_add(1));
                for form in &forms {
                    let Some(authorized_scope) = scopes.get(&form.name.to_ascii_lowercase()) else {
                        continue;
                    };
                    if after_target.is_some_and(|(after_form_id, _)| form.id < after_form_id) {
                        continue;
                    }
                    let after_entry_id = after_target
                        .filter(|(after_form_id, _)| *after_form_id == form.id)
                        .map(|(_, after_entry_id)| after_entry_id);
                    let remaining = target_limit
                        .saturating_add(1)
                        .saturating_sub(selected.len());
                    if remaining == 0 {
                        break;
                    }
                    let bounded_scope = match authorized_scope {
                        EntryScope::AllCurrent => EntryScope::AllExcept(BTreeSet::new()),
                        scope => scope.clone(),
                    };
                    let page = workspace
                        .read_change_target_revisions_at_checkpoint(
                            &checkpoint,
                            form.id,
                            bounded_scope,
                            change_id,
                            after_entry_id,
                            remaining,
                        )
                        .await?;
                    for revision in page {
                        selected.push((form.id, revision));
                        if selected.len() > target_limit {
                            break;
                        }
                    }
                    if selected.len() > target_limit {
                        break;
                    }
                }
                if selected
                    .windows(2)
                    .any(|pair| pair[0].0 == pair[1].0 && pair[0].1.entry_id == pair[1].1.entry_id)
                {
                    bail!("Change has conflicting target revisions for one Entry");
                }
                page_has_more = selected.len() > target_limit;
                selected.truncate(target_limit);
                let mut revisions_by_form = BTreeMap::<FormId, Vec<_>>::new();
                for (form_id, revision) in &selected {
                    revisions_by_form
                        .entry(*form_id)
                        .or_default()
                        .push(revision.clone());
                }
                for (form_id, target_revisions) in revisions_by_form {
                    let entry_ids = target_revisions
                        .iter()
                        .map(|revision| revision.entry_id)
                        .collect::<BTreeSet<_>>();
                    let revision_ids = target_revisions
                        .iter()
                        .flat_map(|revision| {
                            std::iter::once(revision.revision_id).chain(revision.parent_revision_id)
                        })
                        .collect::<BTreeSet<_>>()
                        .into_iter()
                        .collect::<Vec<_>>();
                    let history = workspace
                        .read_revision_ids_at_checkpoint_with_scope(
                            &checkpoint,
                            form_id,
                            EntryScope::Only(entry_ids),
                            &revision_ids,
                        )
                        .await?;
                    revision_rows = revision_rows.saturating_add(history.len());
                    if revision_rows > crate::MAX_NORMAL_READ_ROWS {
                        return Err(AppError::invalid_input(
                            ErrorCode::InvalidInput,
                            "Change revision history exceeds the inspection read limit",
                        )
                        .into());
                    }
                    let form_history = workspace
                        .form_history_at_checkpoint(&checkpoint, form_id)
                        .await?
                        .into_iter()
                        .map(|form| (form.version.get(), form))
                        .collect::<BTreeMap<_, _>>();
                    for after in target_revisions {
                        let selected_after = history
                            .iter()
                            .find(|revision| revision.revision_id == after.revision_id)
                            .ok_or_else(|| {
                                anyhow!("Change target revision disappeared at checkpoint")
                            })?;
                        let before = selected_after.parent_revision_id.and_then(|parent_id| {
                            history.iter().find(|revision| {
                                revision.entry_id == selected_after.entry_id
                                    && revision.revision_id == parent_id
                            })
                        });
                        if selected_after.parent_revision_id.is_some() && before.is_none() {
                            bail!("Change target is missing its committed parent revision");
                        }
                        let after_form = form_history
                            .get(&selected_after.form_version.get())
                            .ok_or_else(|| {
                                anyhow!("Change target Form version is missing history")
                            })?;
                        let before_form =
                            before
                                .map(|revision| {
                                    form_history.get(&revision.form_version.get()).ok_or_else(
                                        || anyhow!("Change parent Form version is missing history"),
                                    )
                                })
                                .transpose()?;
                        let target =
                            diff_entry_change(before, selected_after, before_form, after_form)
                                .map_err(|error| anyhow!(error.to_string()))?;
                        targets.insert((target.form_id, target.entry_id), target);
                    }
                }
                if page_has_more {
                    paged_after_target = targets.keys().next_back().copied();
                }
            }

            for form in forms {
                if use_keyset_page {
                    continue;
                }
                let Some(authorized_scope) = scopes.get(&form.name.to_ascii_lowercase()) else {
                    continue;
                };
                // Query pages only need a complete Change-wide summary. If
                // visibility is partial, skip revision reads entirely while
                // retaining the accurate visibility state on every row.
                if query_revision_read_budget.is_some() && !complete_visibility {
                    continue;
                }
                if revision_budget_exhausted {
                    continue;
                }
                let per_change_remaining =
                    crate::MAX_NORMAL_READ_ROWS.saturating_sub(revision_rows);
                let query_remaining =
                    query_revision_read_budget.map(|budget| budget.saturating_sub(revision_rows));
                let remaining_rows = query_remaining.map_or_else(
                    || per_change_remaining.max(1),
                    |budget| budget.min(per_change_remaining),
                );
                if remaining_rows == 0 {
                    revision_budget_exhausted = true;
                    continue;
                }
                // Route even an all-entry grant through the scoped
                // reader so the provider applies the read-row limit
                // before revision rows are decoded.
                let bounded_scope = match authorized_scope {
                    EntryScope::AllCurrent => EntryScope::AllExcept(BTreeSet::new()),
                    scope => scope.clone(),
                };
                let revisions = if query_revision_read_budget.is_some() {
                    workspace
                        .read_revision_view_at_checkpoint_with_scope_and_budget(
                            &checkpoint,
                            form.id,
                            bounded_scope,
                            RevisionView::All,
                            remaining_rows,
                        )
                        .await?
                } else {
                    workspace
                        .read_revision_view_at_checkpoint_with_scope_and_limit(
                            &checkpoint,
                            form.id,
                            bounded_scope,
                            RevisionView::All,
                            remaining_rows,
                        )
                        .await?
                };
                revision_rows = revision_rows.saturating_add(revisions.len());
                if query_revision_read_budget.is_some() && revisions.len() == remaining_rows {
                    // The reader did not fetch a lookahead row. A full cap is
                    // conservatively incomplete because the Change summary
                    // cannot prove that all history was examined.
                    revision_budget_exhausted = true;
                    continue;
                }
                if revision_rows > crate::MAX_NORMAL_READ_ROWS {
                    return Err(AppError::invalid_input(
                        ErrorCode::InvalidInput,
                        "Change revision history exceeds the inspection read limit",
                    )
                    .into());
                }

                let form_history = workspace
                    .form_history_at_checkpoint(&checkpoint, form.id)
                    .await?
                    .into_iter()
                    .map(|form| (form.version.get(), form))
                    .collect::<BTreeMap<_, _>>();
                let mut matching_by_entry = BTreeMap::new();
                for after in revisions
                    .iter()
                    .filter(|revision| revision.change_id == change_id)
                {
                    if matching_by_entry.insert(after.entry_id, after).is_some() {
                        bail!("Change has conflicting target revisions for one Entry");
                    }
                }

                for (entry_id, after) in matching_by_entry {
                    let before = after.parent_revision_id.and_then(|parent_id| {
                        revisions.iter().find(|revision| {
                            revision.entry_id == entry_id && revision.revision_id == parent_id
                        })
                    });
                    if after.parent_revision_id.is_some() && before.is_none() {
                        bail!("Change target is missing its committed parent revision");
                    }
                    let after_form = form_history
                        .get(&after.form_version.get())
                        .ok_or_else(|| anyhow!("Change target Form version is missing history"))?;
                    let before_form = before
                        .map(|revision| {
                            form_history
                                .get(&revision.form_version.get())
                                .ok_or_else(|| {
                                    anyhow!("Change parent Form version is missing history")
                                })
                        })
                        .transpose()?;
                    let target = diff_entry_change(before, after, before_form, after_form)
                        .map_err(|error| anyhow!(error.to_string()))?;
                    evidence.push(EntryChangeEvidence {
                        form_id: target.form_id,
                        entry_id: target.entry_id,
                        fields: target.fields.clone(),
                    });
                    targets.insert((target.form_id, target.entry_id), target);
                }
            }

            let summary = if complete_visibility && !revision_budget_exhausted {
                Some(summarize_change(&evidence).map_err(|error| anyhow!(error.to_string()))?)
            } else {
                None
            };
            let (target_page, next_offset) = if use_keyset_page {
                (targets.into_values().collect(), page_has_more.then_some(0))
            } else {
                change_inspect_target_page(targets, offset, target_limit).map_err(|error| {
                    AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
                })?
            };
            let next_cursor = if let Some(next_offset) = next_offset {
                Some(Self::encode_change_inspect_cursor(
                    &ChangeInspectPageToken {
                        version: 2,
                        space_id: space_id.to_string(),
                        change_id: change_id.to_string(),
                        publication: publication.clone(),
                        change: published_change.change.clone(),
                        scope_fingerprint,
                        limit: target_limit,
                        offset: next_offset,
                        after_target: if use_keyset_page {
                            paged_after_target
                        } else {
                            None
                        },
                    },
                    &signing_key,
                )?)
            } else {
                None
            };
            let inspection = ChangeInspection {
                change_id: published_change.change_id,
                change: published_change.change,
                target_visibility: if complete_visibility {
                    ChangeTargetVisibility::Complete
                } else {
                    ChangeTargetVisibility::Partial
                },
                summary,
                targets: target_page,
                next_cursor,
            };
            Ok((serde_json::to_value(inspection)?, revision_rows))
        };
        if principal_ids.is_some() {
            authorizer
                .with_state_lock(space_id, |state| inspect(Some(state)))
                .await
        } else {
            inspect(None).await
        }
    }

    /// Reopen hook: converge commit-coupled audit evidence after a Space is
    /// (re)opened in this process.
    ///
    /// Crash windows between a Knowledge commit and its audit append leave
    /// committed revisions without evidence. The server startup hook covers
    /// restarts; this covers core-mode reopen. Failures propagate
    /// fail-closed instead of hiding as success. Reads
    /// ([`Self::list_space_audit`]) stay light: they report committed
    /// evidence only and never repair.
    pub async fn open_space(&self, space_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let converged = self.reconcile_space_audit(space_id).await?;
        Ok(json!({
            "space_id": space_id,
            "audit_targets_converged": converged,
        }))
    }

    /// Light audit read: reports committed evidence only, never repairs.
    ///
    /// Crash-missing evidence heals via the server startup hook or
    /// [`Self::open_space`], plus the bounded pre-read converge on the
    /// server audit route for same-process commit→delivery gaps.
    pub async fn list_space_audit(
        &self,
        space_id: &str,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        crate::audit::list_audit_events(
            &self.operator,
            space_id,
            crate::audit::AuditListOptions {
                offset,
                limit,
                action: None,
                actor_principal_id: None,
                outcome: None,
            },
        )
        .await
    }

    pub async fn revert_change(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
        run_id: Option<&str>,
        message: Option<&str>,
    ) -> Result<Value> {
        self.revert_change_with_requested_by(
            space_id,
            target_change_id,
            actor_principal_id,
            None,
            run_id,
            message,
        )
        .await
    }

    pub async fn revert_change_with_requested_by(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
        requested_by_principal_id: Option<&str>,
        run_id: Option<&str>,
        message: Option<&str>,
    ) -> Result<Value> {
        if target_change_id.trim().is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "target_change_id must not be blank",
            )
            .into());
        }
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace = iceberg_store::native_mutation_workspace(
            &self.operator,
            &self.workspace_path(space_id),
        )
        .await?;
        let command = ChangeCommand {
            change_id: Uuid::new_v4().to_string(),
            run_id: run_id.map(RunId::new).transpose().map_err(|error| {
                AppError::invalid_input(ErrorCode::InvalidInput, error.to_string())
            })?,
            actor_principal_id: actor_principal_id.to_owned(),
            requested_by_principal_id: requested_by_principal_id.map(str::to_owned),
            message: message.map(str::to_owned),
            reverts_change_id: Some(target_change_id.to_owned()),
            source: None,
            created_at_micros: Utc::now().timestamp_micros(),
        };
        let receipt = workspace
            .revert_change(target_change_id, &command, &integrity)
            .await?;
        Ok(json!({
            "change_id": receipt.command_id,
            "reverts_change_id": target_change_id,
            "catalog_generation": receipt.catalog_generation,
            "revision_ids": receipt.committed_revision_ids,
            "run_id": command.run_id,
        }))
    }

    /// Server-facing Change revert. Every committed target is checked against
    /// the current authorization snapshot before the all-target inverse is
    /// appended, using the same authorization lease as other protected writes.
    pub async fn revert_change_authorized_for_principals(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
        run_id: Option<&str>,
        message: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.revert_change_authorized_for_principals_with_requested_by(
            space_id,
            target_change_id,
            actor_principal_id,
            None,
            run_id,
            message,
            principal_ids,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn revert_change_authorized_for_principals_with_requested_by(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
        requested_by_principal_id: Option<&str>,
        run_id: Option<&str>,
        message: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let (state, authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let targets = workspace.change_target_entries(target_change_id).await?;
        for entry_id in targets {
            self.require_action_for_principals_in_state(
                &state,
                &entry_id,
                ResourceKind::Entry,
                Action::Update,
                principal_ids,
            )?;
        }
        authorization_lease.prepare_mutation().await?;
        let fence = authorization_lease.write_fence();
        crate::authorization::with_authorization_write_fence(
            fence,
            self.revert_change_with_requested_by(
                space_id,
                target_change_id,
                actor_principal_id,
                requested_by_principal_id,
                run_id,
                message,
            ),
        )
        .await
    }

    /// Read-only, all-target validation for a server-facing Change revert.
    pub async fn preview_revert_change_authorized_for_principals(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let targets = workspace.change_target_entries(target_change_id).await?;
        for entry_id in &targets {
            self.require_action_for_principals_in_state(
                &state,
                entry_id,
                ResourceKind::Entry,
                Action::Update,
                principal_ids,
            )?;
        }
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let command = ChangeCommand {
            change_id: Uuid::new_v4().to_string(),
            run_id: None,
            actor_principal_id: actor_principal_id.to_owned(),
            requested_by_principal_id: None,
            message: None,
            reverts_change_id: Some(target_change_id.to_owned()),
            source: None,
            created_at_micros: Utc::now().timestamp_micros(),
        };
        let target_count = workspace
            .preview_revert_change(target_change_id, &command, &integrity)
            .await?;
        Ok(json!({
            "change_id": target_change_id,
            "ready": true,
            "target_entry_count": target_count,
        }))
    }

    /// Read-only, all-target validation for a trusted local core caller.
    pub async fn preview_revert_change(
        &self,
        space_id: &str,
        target_change_id: &str,
        actor_principal_id: &str,
    ) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let command = ChangeCommand {
            change_id: Uuid::new_v4().to_string(),
            run_id: None,
            actor_principal_id: actor_principal_id.to_owned(),
            requested_by_principal_id: None,
            message: None,
            reverts_change_id: Some(target_change_id.to_owned()),
            source: None,
            created_at_micros: Utc::now().timestamp_micros(),
        };
        let target_count = workspace
            .preview_revert_change(target_change_id, &command, &integrity)
            .await?;
        Ok(json!({
            "change_id": target_change_id,
            "ready": true,
            "target_entry_count": target_count,
        }))
    }

    /// Undo every Change correlated to a Run in reverse publication order.
    /// Each inverse is its own append-only Change; the Run itself has no
    /// durable status record and can be resumed by repeating this request.
    pub async fn undo_run(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
    ) -> Result<Value> {
        self.undo_run_inner(space_id, run_id, actor_principal_id, None, None)
            .await
    }

    pub async fn undo_run_with_requested_by(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        requested_by_principal_id: Option<&str>,
    ) -> Result<Value> {
        self.undo_run_inner(
            space_id,
            run_id,
            actor_principal_id,
            requested_by_principal_id,
            None,
        )
        .await
    }

    /// Server-facing Run undo. Each Change is reauthorized against all of its
    /// current Entry targets immediately before its inverse is appended.
    pub async fn undo_run_authorized_for_principals(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.undo_run_authorized_for_principals_with_requested_by(
            space_id,
            run_id,
            actor_principal_id,
            None,
            principal_ids,
        )
        .await
    }

    pub async fn undo_run_authorized_for_principals_with_requested_by(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        requested_by_principal_id: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.undo_run_inner(
            space_id,
            run_id,
            actor_principal_id,
            requested_by_principal_id,
            Some(principal_ids),
        )
        .await
    }

    /// Build a bounded, read-only Run undo summary from committed Changes.
    /// Every returned pending Change is checked against current Entry ACLs,
    /// revisions, and Form schema before it can be marked ready.
    pub async fn preview_undo_run_authorized_for_principals(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.preview_undo_run_inner(space_id, run_id, actor_principal_id, Some(principal_ids))
            .await
    }

    /// Read-only Run undo summary for a trusted local core caller.
    pub async fn preview_undo_run(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
    ) -> Result<Value> {
        self.preview_undo_run_inner(space_id, run_id, actor_principal_id, None)
            .await
    }

    async fn preview_undo_run_inner(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        principal_ids: Option<&[Uuid]>,
    ) -> Result<Value> {
        let run_id = RunId::new(run_id)
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let changes = workspace.list_changes().await?;
        let has_run = changes
            .iter()
            .any(|change| change.change.run_id.as_ref() == Some(&run_id));
        if !has_run {
            return Err(AppError::not_found(
                ErrorCode::RevisionNotFound,
                format!("Run was not found: {run_id}"),
            )
            .into());
        }
        let already_reverted = changes
            .iter()
            .filter_map(|change| change.change.reverts_change_id.clone())
            .collect::<std::collections::HashSet<_>>();
        let mut originals = changes
            .into_iter()
            .filter(|change| {
                change.change.run_id.as_ref() == Some(&run_id)
                    && change.change.reverts_change_id.is_none()
            })
            .collect::<Vec<_>>();
        originals.sort_by_key(|change| std::cmp::Reverse(change.generation));
        let committed_change_count = originals.len();
        let already_reverted_count = originals
            .iter()
            .filter(|change| already_reverted.contains(change.change_id.as_str()))
            .count();
        let pending_change_count = committed_change_count - already_reverted_count;
        let complete = committed_change_count <= RUN_UNDO_PREVIEW_MAX_CHANGES;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let mut preview_changes =
            Vec::with_capacity(committed_change_count.min(RUN_UNDO_PREVIEW_MAX_CHANGES));
        let mut all_pending_ready = true;
        let mut stopped_after_conflict = false;
        let mut projected_heads = BTreeMap::new();
        for change in originals.iter().take(RUN_UNDO_PREVIEW_MAX_CHANGES) {
            let reverted = already_reverted.contains(change.change_id.as_str());
            let target_entries = workspace.change_target_entries(&change.change_id).await?;
            if let Some(principal_ids) = principal_ids {
                for entry_id in &target_entries {
                    self.require_action_for_principals_in_state(
                        &state,
                        entry_id,
                        ResourceKind::Entry,
                        Action::Update,
                        principal_ids,
                    )?;
                }
            }
            if reverted {
                preview_changes.push(json!({
                    "change_id": change.change_id,
                    "generation": change.generation,
                    "state": "already_reverted",
                    "target_entry_count": target_entries.len(),
                }));
                continue;
            }
            if stopped_after_conflict {
                preview_changes.push(json!({
                    "change_id": change.change_id,
                    "generation": change.generation,
                    "state": "not_reached",
                    "target_entry_count": target_entries.len(),
                }));
                continue;
            }
            let command = ChangeCommand {
                change_id: Uuid::new_v4().to_string(),
                run_id: Some(run_id.clone()),
                actor_principal_id: actor_principal_id.to_owned(),
                requested_by_principal_id: None,
                message: Some("Undo Run".into()),
                reverts_change_id: Some(change.change_id.clone()),
                source: None,
                created_at_micros: Utc::now().timestamp_micros(),
            };
            match workspace
                .preview_revert_change_after_heads(
                    &change.change_id,
                    &command,
                    &integrity,
                    &projected_heads,
                )
                .await
            {
                Ok(inverse_revisions) => {
                    for inverse in &inverse_revisions {
                        projected_heads.insert(inverse.entry_id, inverse.clone());
                    }
                    preview_changes.push(json!({
                        "change_id": change.change_id,
                        "generation": change.generation,
                        "state": "ready",
                        "target_entry_count": inverse_revisions.len(),
                    }));
                }
                Err(error)
                    if error
                        .downcast_ref::<AppError>()
                        .is_some_and(|error| error.code() == ErrorCode::RevisionConflict) =>
                {
                    all_pending_ready = false;
                    stopped_after_conflict = true;
                    preview_changes.push(json!({
                        "change_id": change.change_id,
                        "generation": change.generation,
                        "state": "blocked",
                        "target_entry_count": target_entries.len(),
                        "reason": "REVISION_CONFLICT",
                    }));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(json!({
            "run_id": run_id,
            "ready": complete && pending_change_count > 0 && all_pending_ready,
            "complete": complete,
            "change_limit": RUN_UNDO_PREVIEW_MAX_CHANGES,
            "committed_change_count": committed_change_count,
            "pending_change_count": pending_change_count,
            "already_reverted_count": already_reverted_count,
            "changes": preview_changes,
        }))
    }

    async fn undo_run_inner(
        &self,
        space_id: &str,
        run_id: &str,
        actor_principal_id: &str,
        requested_by_principal_id: Option<&str>,
        principal_ids: Option<&[Uuid]>,
    ) -> Result<Value> {
        let run_id = RunId::new(run_id)
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let changes = workspace.list_changes().await?;
        let already_reverted = changes
            .iter()
            .filter_map(|change| change.change.reverts_change_id.clone())
            .collect::<std::collections::HashSet<_>>();
        let mut changes = changes
            .into_iter()
            .filter(|change| {
                change.change.run_id.as_ref() == Some(&run_id)
                    && change.change.reverts_change_id.is_none()
                    && !already_reverted.contains(change.change_id.as_str())
            })
            .collect::<Vec<_>>();
        changes.sort_by_key(|change| std::cmp::Reverse(change.generation));
        let mut inverses = Vec::with_capacity(changes.len());
        for change in &changes {
            let inverse = if let Some(principal_ids) = principal_ids {
                self.revert_change_authorized_for_principals_with_requested_by(
                    space_id,
                    &change.change_id,
                    actor_principal_id,
                    requested_by_principal_id,
                    Some(run_id.as_str()),
                    Some("Undo Run"),
                    principal_ids,
                )
                .await
            } else {
                self.revert_change_with_requested_by(
                    space_id,
                    &change.change_id,
                    actor_principal_id,
                    requested_by_principal_id,
                    Some(run_id.as_str()),
                    Some("Undo Run"),
                )
                .await
            };
            match inverse {
                Ok(inverse) => inverses.push(inverse),
                Err(error) => {
                    let committed = workspace.list_changes().await?;
                    let reverted = committed
                        .iter()
                        .filter_map(|change| change.change.reverts_change_id.as_deref())
                        .collect::<std::collections::HashSet<_>>();
                    let remaining_change_ids = changes
                        .iter()
                        .filter(|pending| !reverted.contains(pending.change_id.as_str()))
                        .map(|pending| pending.change_id.clone())
                        .collect::<Vec<_>>();
                    let outcome_unknown = remaining_change_ids
                        .iter()
                        .any(|remaining| remaining == &change.change_id)
                        && format!("{error:#}")
                            .to_ascii_lowercase()
                            .contains("unknown");
                    let committed_inverse_change_ids =
                        committed
                            .iter()
                            .filter(|candidate| {
                                candidate.change.reverts_change_id.as_deref().is_some_and(
                                    |target| {
                                        changes.iter().any(|change| change.change_id == target)
                                    },
                                )
                            })
                            .map(|candidate| candidate.change_id.clone())
                            .collect::<Vec<_>>();
                    let reverted_change_count = changes.len() - remaining_change_ids.len();
                    if reverted_change_count == 0 && !outcome_unknown {
                        return Err(error);
                    }
                    return Ok(json!({
                        "run_id": run_id,
                        "state": "partially_saved",
                        "reverted_change_count": reverted_change_count,
                        "inverses": inverses,
                        "committed_inverse_change_ids": committed_inverse_change_ids,
                        "remaining_change_count": remaining_change_ids.len(),
                        "remaining_change_ids": remaining_change_ids,
                        "outcome_unknown_change_id": outcome_unknown.then(|| change.change_id.clone()),
                    }));
                }
            }
        }
        Ok(json!({
            "run_id": run_id,
            "reverted_change_count": inverses.len(),
            "inverses": inverses,
        }))
    }

    /// Apply a portable batch using the same entry mutation use cases as the
    /// individual REST operations. Each operation remains an append-only
    /// Change; cross-Form atomicity is deliberately not promised in v1.
    ///
    /// Batch safety: `operations` is fully pre-validated (non-empty, entry
    /// IDs, version tokens, destructive-mix) before the first write, so a
    /// rejected batch leaves no partial mutation. Semantic failures
    /// mid-batch (stale version token, missing target) still leave the
    /// committed prefix by design: there is no cross-operation rollback.
    ///
    /// Authorization: Create/Update arms run through the authorized
    /// principal-gated use cases, so `principal_ids` must be non-empty.
    /// The Remove arm threads the same `principal_ids` to audit delivery
    /// but performs no service-level authorization itself: a batch Remove
    /// always arrives adapter-authorized (the dangerous-action approval
    /// bound to the exact Entry, or the resource-scoped Delete wrapper),
    /// and it may execute under an already-held human-approval lease that
    /// must not be re-acquired (the process lease is not reentrant).
    /// There is intentionally no operator-local (core CLI) batch path: a
    /// thin core batch cannot reuse this shared op without inventing a
    /// parallel mutation implementation, which the architecture forbids.
    /// `run_id` is grouping metadata only, not an idempotency key:
    /// repeating a batch appends new Changes under the same Run, and the
    /// idempotent path for a repeated Run is [`Self::undo_run`], which
    /// resumes (second call reverts zero Changes).
    pub async fn apply_operations(
        &self,
        space_id: &str,
        operations: Vec<ApplyOperation>,
        actor_principal_id: &str,
        principal_ids: &[Uuid],
        run_id: Option<&str>,
        _message: Option<&str>,
    ) -> Result<Value> {
        if operations.is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "operations must not be empty",
            )
            .into());
        }
        // Mirror the server destructive-mix guard pre-persistence: a Remove
        // must be submitted alone so its human approval stays bound to the
        // exact Entry. Rejecting here (like the server 422 INVALID_INPUT)
        // leaves no partial mutation.
        if operations.len() > 1
            && operations
                .iter()
                .any(|operation| matches!(operation, ApplyOperation::Remove { .. }))
        {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "apply remove must be submitted as one operation so its human approval is bound to the exact Entry",
            )
            .into());
        }
        // Pre-validate every operation's identifiers before the first write.
        for operation in &operations {
            match operation {
                ApplyOperation::Create { id, .. } => {
                    if let Some(id) = id {
                        validate_storage_id(validate_entry_id(id))?;
                    }
                }
                ApplyOperation::Update {
                    id, version_token, ..
                } => {
                    validate_storage_id(validate_entry_id(id))?;
                    validate_storage_id(validate_revision_id(version_token))?;
                }
                ApplyOperation::Remove { id } => {
                    validate_storage_id(validate_entry_id(id))?;
                }
            }
        }
        let run_id = run_id
            .map(RunId::new)
            .transpose()
            .map_err(|error| AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()))?;
        // Keep the minimal public approval response stable. Batch callers
        // that provide run metadata receive the durable mutation receipt
        // fields; the approval-only form remains the historical `{kind,id}`
        // response used to bind and confirm the exact public intent.
        let include_receipt = run_id.is_some() || _message.is_some();
        let mut results = Vec::with_capacity(operations.len());
        for operation in operations {
            match operation {
                ApplyOperation::Create {
                    id,
                    form,
                    tags,
                    fields,
                    extra_attributes,
                } => {
                    let entry_id = id.unwrap_or_else(|| Uuid::new_v4().to_string());
                    let change = ChangeCommand {
                        change_id: Uuid::new_v4().to_string(),
                        run_id: run_id.clone(),
                        actor_principal_id: actor_principal_id.to_owned(),
                        requested_by_principal_id: None,
                        message: _message.map(str::to_owned),
                        reverts_change_id: None,
                        source: None,
                        created_at_micros: Utc::now().timestamp_micros(),
                    };
                    let value = self
                        .create_structured_entry_authorized_for_principals_with_change(
                            space_id,
                            &entry_id,
                            form,
                            tags,
                            fields,
                            extra_attributes,
                            actor_principal_id,
                            principal_ids,
                            Some(change),
                        )
                        .await?;
                    results.push(json!({
                        "kind": "create",
                        "id": entry_id,
                        "revision_id": value["revision_id"],
                        "change_id": value["change_id"],
                    }));
                }
                ApplyOperation::Update {
                    id,
                    version_token,
                    form,
                    tags,
                    fields,
                    extra_attributes,
                } => {
                    let change = ChangeCommand {
                        change_id: Uuid::new_v4().to_string(),
                        run_id: run_id.clone(),
                        actor_principal_id: actor_principal_id.to_owned(),
                        requested_by_principal_id: None,
                        message: _message.map(str::to_owned),
                        reverts_change_id: None,
                        source: None,
                        created_at_micros: Utc::now().timestamp_micros(),
                    };
                    let value = self
                        .update_structured_entry_authorized_for_principals_with_change(
                            space_id,
                            &id,
                            form,
                            tags,
                            fields,
                            extra_attributes,
                            Some(version_token.as_str()),
                            actor_principal_id,
                            principal_ids,
                            Some(change),
                        )
                        .await?;
                    results.push(json!({
                        "kind": "update",
                        "id": id,
                        "revision_id": value["revision_id"],
                        "change_id": value["change_id"],
                    }));
                }
                ApplyOperation::Remove { id } => {
                    let change = ChangeCommand {
                        change_id: Uuid::new_v4().to_string(),
                        run_id: run_id.clone(),
                        actor_principal_id: actor_principal_id.to_owned(),
                        requested_by_principal_id: None,
                        message: _message.map(str::to_owned),
                        reverts_change_id: None,
                        source: None,
                        created_at_micros: Utc::now().timestamp_micros(),
                    };
                    // Adapter-authorized Remove: Delete on the exact Entry
                    // was established by the request adapter (dangerous-action
                    // approval or resource-scoped wrapper), which may hold the
                    // authorization lease across this call. Audit attribution
                    // comes from the committed row, not live principals.
                    let value = self
                        .delete_entry_with_change_receipt_for_principals(
                            space_id,
                            &id,
                            actor_principal_id,
                            Some(change),
                        )
                        .await?;
                    let mut result = json!({"kind": "remove", "id": id});
                    if include_receipt {
                        if let Some(revision_id) = value.get("revision_id") {
                            result["revision_id"] = revision_id.clone();
                        }
                        if let Some(change_id) = value.get("change_id") {
                            result["change_id"] = change_id.clone();
                        }
                    }
                    results.push(result);
                }
            }
        }
        Ok(json!({
            "run_id": run_id,
            "operations": results,
        }))
    }

    pub async fn create_pin(
        &self,
        space_id: &str,
        name: &str,
        created_by_principal_id: &str,
        command_id: &str,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let workspace = iceberg_store::native_mutation_workspace(
            &self.operator,
            &self.workspace_path(space_id),
        )
        .await?;
        Ok(serde_json::to_value(
            workspace
                .create_pin(
                    name,
                    created_by_principal_id,
                    Utc::now().timestamp_micros(),
                    command_id,
                )
                .await?,
        )?)
    }

    pub async fn delete_pin(&self, space_id: &str, name: &str, command_id: &str) -> Result<()> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let workspace = iceberg_store::native_mutation_workspace(
            &self.operator,
            &self.workspace_path(space_id),
        )
        .await?;
        workspace.delete_pin(name, command_id).await
    }

    /// Returns read-only Catalog Head and Iceberg metadata evidence for one
    /// Space. Checkpoint names are caller-supplied because listing storage is
    /// not a source of Catalog or orphan authority.
    pub async fn space_health(&self, space_id: &str, checkpoint_names: &[String]) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        Ok(serde_json::to_value(
            workspace.health_report(checkpoint_names).await?,
        )?)
    }

    pub async fn patch_space(&self, space_id: &str, patch: &Value) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_public_space_patch(patch)?;
        let current = space::get_space_raw(&self.operator, space_id).await?;
        let current_slug = current
            .get("slug")
            .and_then(Value::as_str)
            .context("Space metadata has no slug")?;
        let next_slug = patch.get("slug").and_then(Value::as_str);
        if let Some(next_slug) = next_slug {
            validate_storage_id(validate_space_id(next_slug))?;
            if next_slug != current_slug {
                if self.recover_space_id_by_slug(next_slug).await?.is_some() {
                    return Err(AppError::conflict(
                        ErrorCode::SpaceAlreadyExists,
                        format!("Space slug already exists: {next_slug}"),
                    )
                    .into());
                }
                let claim = self.claim_space_slug(next_slug, space_id).await?;
                let lease = self.start_space_slug_claim_heartbeat(&claim);
                lease.ensure_held()?;
                let result =
                    space::patch_space_if_slug(&self.operator, space_id, patch, current_slug)
                        .await?;
                lease.ensure_held()?;
                self.commit_space_slug_claim(next_slug, space_id, claim.claim_id)
                    .await?;
                lease.finish().await?;
                // A failed process between metadata publication and this
                // cleanup is repaired by recover_claimed_space on the old
                // slug; releasing it here keeps normal rename semantics.
                self.release_space_slug_claim(current_slug, space_id, None)
                    .await?;
                return Ok(result);
            }
        }
        space::patch_space_if_slug(&self.operator, space_id, patch, current_slug).await
    }

    pub async fn ensure_space(&self, space_id: &str) -> Result<()> {
        self.validate_complete_space(space_id).await
    }

    pub async fn list_forms(&self, space_id: &str) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        form::list_forms(&self.operator, &self.workspace_path(space_id)).await
    }

    pub async fn list_forms_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let readable_forms = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                Ok(
                    form::list_forms(&self.operator, &self.workspace_path(space_id))
                        .await?
                        .into_iter()
                        .filter(|value| {
                            value
                                .get("name")
                                .and_then(Value::as_str)
                                .is_some_and(|name| {
                                    readable_forms.contains_key(&name.to_ascii_lowercase())
                                })
                        })
                        .collect(),
                )
            })
            .await
    }

    pub async fn get_form(&self, space_id: &str, form_name: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_form_name(form_name))?;
        form::get_form(&self.operator, &self.workspace_path(space_id), form_name).await
    }

    pub async fn get_form_authorized_for_principals(
        &self,
        space_id: &str,
        form_name: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_form_name(form_name))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                for principal_id in principal_ids {
                    let actions = effective_actions_for_state(
                        &state,
                        *principal_id,
                        Some(&ResourceRef {
                            kind: ResourceKind::Form,
                            id: form_name.to_string(),
                            parent: None,
                        }),
                    )?;
                    if !actions.contains(&Action::Read) {
                        return Err(AppError::not_found(
                            ErrorCode::FormNotFound,
                            format!("Form not found: {form_name}"),
                        )
                        .into());
                    }
                }
                form::get_form(&self.operator, &self.workspace_path(space_id), form_name).await
            })
            .await
    }

    pub async fn upsert_form(&self, space_id: &str, form_def: &Value) -> Result<()> {
        self.upsert_form_result(space_id, form_def)
            .await
            .map(|_| ())
    }

    pub async fn upsert_form_result(
        &self,
        space_id: &str,
        form_def: &Value,
    ) -> Result<form::FormUpsertOutcome> {
        self.upsert_form_result_with_actor(space_id, form_def, None, None)
            .await
    }

    /// User-initiated Form upsert recording the acting principal (and the
    /// requesting subject when delegated) instead of internal `system`
    /// provenance on the resulting Change.
    pub async fn upsert_form_result_with_actor(
        &self,
        space_id: &str,
        form_def: &Value,
        actor_principal_id: Option<&str>,
        requested_by_principal_id: Option<&str>,
    ) -> Result<form::FormUpsertOutcome> {
        self.upsert_form_result_with_actor_and_run_id(
            space_id,
            form_def,
            actor_principal_id,
            requested_by_principal_id,
            None,
        )
        .await
    }

    /// [`Self::upsert_form_result_with_actor`] additionally correlating a
    /// committed Form Change to a caller-supplied Run.
    pub async fn upsert_form_result_with_actor_and_run_id(
        &self,
        space_id: &str,
        form_def: &Value,
        actor_principal_id: Option<&str>,
        requested_by_principal_id: Option<&str>,
        run_id: Option<RunId>,
    ) -> Result<form::FormUpsertOutcome> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let outcome = form::upsert_form_result_with_run_id(
            &self.operator,
            &self.workspace_path(space_id),
            form_def,
            actor_principal_id,
            requested_by_principal_id,
            run_id,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        Ok(outcome)
    }

    /// Shared admission/auth prelude for structured Entry writes.
    ///
    async fn entry_authorized_write_prelude(
        &self,
        space_id: &str,
        entry_id: &str,
        action: Action,
        parent_revision_id: Option<&str>,
        principal_ids: &[Uuid],
    ) -> Result<EntryAuthorizedWritePrelude> {
        // (1) Space/request admission.
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        // (2) Entry identity normalization.
        validate_storage_id(validate_entry_id(entry_id))?;
        // (3) Common parent revision checks (updates only; creates pass None).
        if let Some(parent_revision_id) = parent_revision_id {
            validate_storage_id(validate_revision_id(parent_revision_id))?;
        }
        // (4) Principal/scope authorization under one held lease.
        let (state, authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        self.require_action_for_principals_in_state(
            &state,
            entry_id,
            ResourceKind::Entry,
            action,
            principal_ids,
        )?;
        let scopes = self
            .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
            .await?;
        // (5) Common mutation context creation.
        authorization_lease.prepare_mutation().await?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace = self.workspace_path(space_id);
        let authorization_fence = authorization_lease.write_fence();
        Ok(EntryAuthorizedWritePrelude {
            authorization_state: state,
            scopes,
            integrity,
            workspace,
            _authorization_lease: authorization_lease,
            authorization_fence,
        })
    }

    /// Create a Form-backed Entry without regenerating Markdown.
    ///
    /// Structured create converges on the shared draft path. `fields`
    /// is the complete initial field map; there is no metadata-only patch
    /// variant. Unknown keys are preserved as extra attributes only when
    /// the Form allows them, otherwise `UnknownFormFields` rejects
    /// pre-persistence. A key in both `fields` and `extra_attributes` is
    /// an `InvalidInput` diagnostic, never a silent precedence.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.create_structured_entry_authorized_for_principals_with_optional_id(
            space_id,
            Some(entry_id),
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
            principal_ids,
        )
        .await
    }

    /// Canonical Form-backed Entry create use case. The application boundary
    /// owns identity generation so adapters can submit the same create intent
    /// with or without an advanced caller-supplied ID.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_authorized_for_principals_with_optional_id(
        &self,
        space_id: &str,
        entry_id: Option<&str>,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        let entry_id = canonical_entry_id(entry_id);
        self.create_structured_entry_authorized_for_principals_with_change(
            space_id,
            &entry_id,
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
            principal_ids,
            None,
        )
        .await
    }

    /// [`Self::create_structured_entry_authorized_for_principals_with_optional_id`]
    /// carrying an existing mutation/Change context (Run grouping).
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_authorized_for_principals_with_optional_id_and_change(
        &self,
        space_id: &str,
        entry_id: Option<&str>,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        principal_ids: &[Uuid],
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        let entry_id = canonical_entry_id(entry_id);
        self.create_structured_entry_authorized_for_principals_with_change(
            space_id,
            &entry_id,
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
            principal_ids,
            change,
        )
        .await
    }

    /// Create a Form-backed Entry carrying an existing mutation/Change
    /// context (Change ID propagation and Run grouping). This is the
    /// structured counterpart to
    /// the authorized mutation path:
    /// admission, authorization, and audit are identical, and the `change`
    /// is forwarded to the same shared entry boundary.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_authorized_for_principals_with_change(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        principal_ids: &[Uuid],
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        let prelude = self
            .entry_authorized_write_prelude(space_id, entry_id, Action::Create, None, principal_ids)
            .await?;
        self.reject_generic_tool_package_create(
            space_id,
            &form_name,
            &prelude.authorization_state,
            principal_ids,
        )
        .await?;
        let (_, receipt) = crate::authorization::with_authorization_write_fence(
            prelude.authorization_fence.clone(),
            entry::create_structured_entry_with_scopes_and_change_with_receipt(
                &self.operator,
                &prelude.workspace,
                entry_id,
                form_name,
                tags,
                fields,
                extra_attributes,
                author,
                &prelude.integrity,
                Some(&prelude.scopes),
                change,
            ),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        let mut result = entry::get_entry(&self.operator, &prelude.workspace, entry_id).await?;
        result["change_id"] = json!(receipt.command_id);
        self.record_committed_entry_revision(
            space_id,
            entry_id,
            crate::mutation_audit::ENTRY_CREATED_ACTION,
        )
        .await;
        Ok(result)
    }

    /// Tool create is a single Form publication with an exact Form coordinate
    /// and authenticated source provenance. It follows the ordinary Entry
    /// authorization and commit path; the run scope only narrows the call.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_tool_entry_authorized_for_principals(
        &self,
        space_id: &str,
        form_id: FormId,
        form_version: u32,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        principal_ids: &[Uuid],
        change: ChangeCommand,
    ) -> Result<Value> {
        let entry_id = canonical_entry_id(None);
        let prelude = self
            .entry_authorized_write_prelude(
                space_id,
                &entry_id,
                Action::Create,
                None,
                principal_ids,
            )
            .await?;
        self.reject_generic_tool_package_create(
            space_id,
            &form_name,
            &prelude.authorization_state,
            principal_ids,
        )
        .await?;
        let request = entry::EntryDraftRequest {
            entry_id: entry_id.clone(),
            draft: ugoite_core::entry::structured_fields_to_draft(
                Some(form_name),
                tags,
                fields,
                extra_attributes,
            ),
            expected_form: Some(entry::ExpectedFormCoordinate {
                form_id,
                form_version,
            }),
        };
        let (_, receipts) = crate::authorization::with_authorization_write_fence(
            prelude.authorization_fence.clone(),
            entry::create_draft_entries_with_scopes_and_change_with_receipts(
                &self.operator,
                &prelude.workspace,
                vec![request],
                author,
                &prelude.integrity,
                Some(&prelude.scopes),
                Some(change),
            ),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        let mut result = entry::get_entry(&self.operator, &prelude.workspace, &entry_id).await?;
        if let Some(receipt) = receipts.first() {
            result["change_id"] = json!(receipt.command_id);
        }
        self.record_committed_entry_revision(
            space_id,
            &entry_id,
            crate::mutation_audit::ENTRY_CREATED_ACTION,
        )
        .await;
        Ok(result)
    }

    /// Create a Form-backed Entry in core (local filesystem) mode and return
    /// the durable commit receipt alongside the existing Entry
    /// representation. No CLI-side coercion happens here; the shared
    /// core normalization owns field semantics for both core and remote
    /// paths.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_with_receipt(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
    ) -> Result<(Value, crate::CommitReceipt)> {
        self.create_structured_entry_with_optional_id_and_receipt(
            space_id,
            Some(entry_id),
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
        )
        .await
    }

    /// Local counterpart of the authorized canonical create use case. The
    /// returned Entry contains the authoritative generated or supplied ID.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_with_optional_id_and_receipt(
        &self,
        space_id: &str,
        entry_id: Option<&str>,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
    ) -> Result<(Value, crate::CommitReceipt)> {
        self.create_structured_entry_with_optional_id_and_receipt_and_change(
            space_id,
            entry_id,
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
            None,
        )
        .await
    }

    /// [`Self::create_structured_entry_with_optional_id_and_receipt`] carrying
    /// an existing mutation/Change context (Run grouping).
    #[allow(clippy::too_many_arguments)]
    pub async fn create_structured_entry_with_optional_id_and_receipt_and_change(
        &self,
        space_id: &str,
        entry_id: Option<&str>,
        form_name: String,
        tags: Vec<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        author: &str,
        change: Option<ChangeCommand>,
    ) -> Result<(Value, crate::CommitReceipt)> {
        let entry_id = canonical_entry_id(entry_id);
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(&entry_id))?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace = self.workspace_path(space_id);
        let (_, receipt) = entry::create_structured_entry_with_scopes_and_change_with_receipt(
            &self.operator,
            &workspace,
            &entry_id,
            form_name,
            tags,
            fields,
            extra_attributes,
            author,
            &integrity,
            None,
            change,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        let mut result = entry::get_entry(&self.operator, &workspace, &entry_id).await?;
        result["change_id"] = json!(receipt.command_id);
        self.record_committed_entry_revision(
            space_id,
            &entry_id,
            crate::mutation_audit::ENTRY_CREATED_ACTION,
        )
        .await;
        Ok((result, receipt))
    }

    pub async fn list_entries(&self, space_id: &str) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        entry::list_entries(&self.operator, &self.workspace_path(space_id)).await
    }

    pub async fn list_entries_page(
        &self,
        space_id: &str,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        entry::list_entries(&self.operator, &self.workspace_path(space_id))
            .await
            .map(|entries| entries.into_iter().skip(offset).take(limit).collect())
    }

    pub async fn get_entry(&self, space_id: &str, entry_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        entry::get_entry(&self.operator, &self.workspace_path(space_id), entry_id).await
    }

    pub async fn get_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let scopes = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                entry::get_entry_authorized(
                    &self.operator,
                    &self.workspace_path(space_id),
                    entry_id,
                    &scopes,
                )
                .await
            })
            .await
    }

    /// Update a Form-backed Entry in core (local filesystem) mode without
    /// regenerating Markdown. `fields` is the complete post-update field map;
    /// omitted fields are intentionally cleared. Callers do read → modify →
    /// full update; there is no metadata-only patch variant. `extra_attributes` is
    /// carried through unchanged because the CLI has no extra-attribute
    /// editing surface (an explicit field value replaces a preserved extra
    /// with the same key before calling). Form identity is immutable;
    /// mismatches surface the canonical InvalidInput error from the shared
    /// boundary. A key in both `fields` and `extra_attributes` is an
    /// `InvalidInput` diagnostic, never a silent precedence.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_structured_entry(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: Option<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        parent_revision_id: Option<&str>,
        author: &str,
    ) -> Result<Value> {
        self.update_structured_entry_with_change(
            space_id,
            entry_id,
            form_name,
            fields,
            extra_attributes,
            parent_revision_id,
            author,
            None,
        )
        .await
    }

    /// [`Self::update_structured_entry`] carrying an existing
    /// mutation/Change context (Run grouping).
    #[allow(clippy::too_many_arguments)]
    pub async fn update_structured_entry_with_change(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: Option<String>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        parent_revision_id: Option<&str>,
        author: &str,
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        if let Some(parent_revision_id) = parent_revision_id {
            validate_storage_id(validate_revision_id(parent_revision_id))?;
        }
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let result = entry::update_structured_entry_authorized_with_change(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            form_name,
            None,
            fields,
            extra_attributes,
            parent_revision_id,
            author,
            &integrity,
            None,
            change,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            entry_id,
            crate::mutation_audit::ENTRY_UPDATED_ACTION,
        )
        .await;
        Ok(result)
    }

    /// Update a Form-backed Entry without regenerating Markdown. `fields`
    /// is the complete post-update field map (full replacement: omitted
    /// fields clear, never patch); tags fall back to stored values when
    /// `None`. Form identity is immutable. A key in both `fields` and
    /// `extra_attributes` is an `InvalidInput` diagnostic, never a silent
    /// precedence.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_structured_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: Option<String>,
        tags: Option<Vec<String>>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        parent_revision_id: Option<&str>,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.update_structured_entry_authorized_for_principals_with_change(
            space_id,
            entry_id,
            form_name,
            tags,
            fields,
            extra_attributes,
            parent_revision_id,
            author,
            principal_ids,
            None,
        )
        .await
    }

    /// Update a Form-backed Entry carrying an existing mutation/Change
    /// context (Change ID propagation, revision parentage, Run grouping).
    /// Admission, authorization, and audit are identical to ordinary
    /// structured updates, and the `change` is forwarded to the same shared
    /// entry boundary.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_structured_entry_authorized_for_principals_with_change(
        &self,
        space_id: &str,
        entry_id: &str,
        form_name: Option<String>,
        tags: Option<Vec<String>>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        parent_revision_id: Option<&str>,
        author: &str,
        principal_ids: &[Uuid],
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        let prelude = self
            .entry_authorized_write_prelude(
                space_id,
                entry_id,
                Action::Update,
                parent_revision_id,
                principal_ids,
            )
            .await?;
        let current = entry::get_entry(&self.operator, &prelude.workspace, entry_id).await?;
        self.reject_generic_tool_package_root_change(
            space_id,
            current
                .get("form")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            &fields,
            current.get("fields"),
            &prelude.authorization_state,
            principal_ids,
        )
        .await?;
        let result = crate::authorization::with_authorization_write_fence(
            prelude.authorization_fence.clone(),
            entry::update_structured_entry_authorized_with_change(
                &self.operator,
                &prelude.workspace,
                entry_id,
                form_name,
                tags,
                fields,
                extra_attributes,
                parent_revision_id,
                author,
                &prelude.integrity,
                Some(&prelude.scopes),
                change,
            ),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            entry_id,
            crate::mutation_audit::ENTRY_UPDATED_ACTION,
        )
        .await;
        Ok(result)
    }

    /// Tool update is an exact, user-confirmed partial update. The current
    /// revision is checked by the shared Entry adapter, while Form ID/version
    /// and the Change source are checked in the same publication path.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_tool_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        form_id: FormId,
        form_version: u32,
        form_name: Option<String>,
        tags: Option<Vec<String>>,
        fields: std::collections::BTreeMap<String, Value>,
        extra_attributes: std::collections::BTreeMap<String, Value>,
        parent_revision_id: Option<&str>,
        author: &str,
        principal_ids: &[Uuid],
        change: ChangeCommand,
    ) -> Result<Value> {
        let prelude = self
            .entry_authorized_write_prelude(
                space_id,
                entry_id,
                Action::Update,
                parent_revision_id,
                principal_ids,
            )
            .await?;
        let current = entry::get_entry(&self.operator, &prelude.workspace, entry_id).await?;
        self.reject_generic_tool_package_root_change(
            space_id,
            current
                .get("form")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            &fields,
            current.get("fields"),
            &prelude.authorization_state,
            principal_ids,
        )
        .await?;
        let result = crate::authorization::with_authorization_write_fence(
            prelude.authorization_fence.clone(),
            entry::update_structured_entry_authorized_with_expected_form_and_change(
                &self.operator,
                &prelude.workspace,
                entry_id,
                form_name,
                tags,
                fields,
                extra_attributes,
                parent_revision_id,
                author,
                &prelude.integrity,
                Some(&prelude.scopes),
                Some(entry::ExpectedFormCoordinate {
                    form_id,
                    form_version,
                }),
                Some(change),
            ),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            entry_id,
            crate::mutation_audit::ENTRY_UPDATED_ACTION,
        )
        .await;
        Ok(result)
    }

    /// Package roots are executable content references. Ordinary Entry and
    /// Tool API mutations may retain a Tool's current root, but may not
    /// introduce another root by digest alone. New roots must go through the
    /// authenticated Prepare/Upload/Finalize publication contract, which
    /// proves the bytes came from an authorized source or this upload.
    async fn reject_generic_tool_package_create(
        &self,
        space_id: &str,
        form_name: &str,
        state: &AuthorizationState,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        for principal_id in principal_ids {
            let actions = effective_actions_for_state(
                state,
                *principal_id,
                Some(&ResourceRef {
                    kind: ResourceKind::Form,
                    id: form_name.to_string(),
                    parent: None,
                }),
            )?;
            if !actions.contains(&Action::Read) {
                return Err(AppError::not_found(
                    ErrorCode::FormNotFound,
                    format!("Form not found: {form_name}"),
                )
                .into());
            }
        }
        let form =
            form::get_form(&self.operator, &self.workspace_path(space_id), form_name).await?;
        let Some(field_name) = tool_package_field_name(&form)? else {
            return Ok(());
        };
        Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!(
                "Tool Package field {field_name} must be created through Tool Package publication"
            ),
        )
        .into())
    }

    /// Keep the existing exact root during an ordinary metadata/data update.
    /// A changed root is accepted only by the Package publication use case.
    async fn reject_generic_tool_package_root_change(
        &self,
        space_id: &str,
        form_name: &str,
        fields: &BTreeMap<String, Value>,
        current_fields: Option<&Value>,
        state: &AuthorizationState,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        for principal_id in principal_ids {
            let actions = effective_actions_for_state(
                state,
                *principal_id,
                Some(&ResourceRef {
                    kind: ResourceKind::Form,
                    id: form_name.to_string(),
                    parent: None,
                }),
            )?;
            if !actions.contains(&Action::Read) {
                return Err(AppError::not_found(
                    ErrorCode::FormNotFound,
                    format!("Form not found: {form_name}"),
                )
                .into());
            }
        }
        let form =
            form::get_form(&self.operator, &self.workspace_path(space_id), form_name).await?;
        let Some(field_name) = tool_package_field_name(&form)? else {
            return Ok(());
        };
        let Some(next_root) = fields.get(&field_name) else {
            return Ok(());
        };
        let current_root = current_fields
            .and_then(Value::as_object)
            .and_then(|values| values.get(&field_name));
        if current_root == Some(next_root) {
            return Ok(());
        }
        Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            format!(
                "Tool Package field {field_name} can only be changed through Tool Package publication"
            ),
        )
        .into())
    }

    async fn read_committed_tool_package_publish_receipt(
        &self,
        space_id: &str,
        attempt: &ToolPackagePublishAttempt,
        receipt: &ToolPackagePublishReceipt,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        if receipt.entry_id != attempt.entry_id {
            bail!("Tool Package publish receipt target changed");
        }
        let mut revision = self
            .entry_revision_authorized_for_principals(
                space_id,
                &receipt.entry_id,
                &receipt.revision_id,
                principal_ids,
            )
            .await?;
        if revision.get("revision_id").and_then(Value::as_str) != Some(receipt.revision_id.as_str())
            || validate_tool_package_revision(&revision)? != attempt.plan.root_digest
            || revision
                .get("fields")
                .and_then(|fields| fields.get(&attempt.package_field_name))
                .and_then(Value::as_str)
                != Some(attempt.plan.root_digest.as_str())
        {
            bail!("Tool Package publish receipt no longer matches its exact revision");
        }
        revision["id"] = json!(receipt.entry_id);
        revision["change_id"] = json!(receipt.change_id);
        Ok(revision)
    }

    /// Prepare one immutable Tool Package publication against an ordinary
    /// Form-backed Entry. The returned descriptor list contains only blobs
    /// that were not proven reusable from one of the explicitly authorized
    /// source revisions.
    pub async fn prepare_tool_package_publish_authorized_for_principals(
        &self,
        space_id: &str,
        actor_principal_id: Uuid,
        subject_principal_id: Uuid,
        request: ToolPackagePublishPrepareRequest,
        principal_ids: &[Uuid],
    ) -> Result<ToolPackagePublishPrepareResult> {
        require_tool_package_publish_actor(actor_principal_id, principal_ids)?;
        if request.reuse_from.len() > TOOL_PACKAGE_PUBLISH_MAX_REUSE_SOURCES {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                format!(
                    "Tool Package publication may reuse at most {TOOL_PACKAGE_PUBLISH_MAX_REUSE_SOURCES} source revisions"
                ),
            )
            .into());
        }
        let manifest_bytes = request.manifest.as_bytes().to_vec();
        if manifest_bytes.len() > TOOL_PACKAGE_MAX_MANIFEST_BYTES {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Tool Package manifest exceeds its size limit",
            )
            .into());
        }
        let draft_bytes =
            serde_json::to_vec(&(&request.fields, &request.tags, &request.extra_attributes))?;
        if draft_bytes.len() > TOOL_PACKAGE_PUBLISH_MAX_DRAFT_BYTES {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Tool Package Entry draft exceeds its size limit",
            )
            .into());
        }
        let plan = inspect_tool_package_manifest_v1(&manifest_bytes).map_err(|error| {
            AppError::invalid_input(
                ErrorCode::InvalidInput,
                format!("Tool Package manifest is invalid: {error:#}"),
            )
        })?;
        let mut declared_blobs = BTreeMap::new();
        declared_blobs.insert(plan.config_digest.clone(), plan.config_size);
        for descriptor in &plan.descriptors {
            if declared_blobs
                .insert(descriptor.digest.clone(), descriptor.size)
                .is_some_and(|previous_size| previous_size != descriptor.size)
            {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Tool Package declares one digest with conflicting sizes",
                )
                .into());
            }
        }
        let declared_size = declared_blobs
            .values()
            .try_fold(0u64, |total, size| total.checked_add(*size))
            .context("Tool Package declared size overflow")?;
        if declared_size > TOOL_PACKAGE_MAX_TOTAL_BYTES as u64 {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Tool Package declared blobs exceed the total size limit",
            )
            .into());
        }

        let (form_name, package_field_name) = self
            .authorized_tool_package_form(
                space_id,
                request.form_id,
                request.form_version,
                principal_ids,
            )
            .await?;
        let entry_id = canonical_entry_id(request.entry_id.as_deref());
        let update = request.entry_id.is_some();
        if update != request.parent_revision_id.is_some() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "updating a Tool Entry requires its exact parent revision",
            )
            .into());
        }
        validate_storage_id(validate_entry_id(&entry_id))?;
        if let Some(parent_revision_id) = request.parent_revision_id.as_deref() {
            validate_storage_id(validate_revision_id(parent_revision_id))?;
            let current = self
                .get_entry_authorized_for_principals(space_id, &entry_id, principal_ids)
                .await?;
            let current_revision = current
                .get("revision_id")
                .and_then(Value::as_str)
                .context("Entry response is missing revision_id")?;
            if current_revision != parent_revision_id
                || current.get("form").and_then(Value::as_str) != Some(form_name.as_str())
            {
                return Err(AppError::conflict(
                    ErrorCode::RevisionConflict,
                    "Tool Entry changed or its Form no longer matches the publish request",
                )
                .into());
            }
        }
        let action = if update {
            Action::Update
        } else {
            Action::Create
        };
        self.entry_authorized_write_prelude(
            space_id,
            &entry_id,
            action,
            request.parent_revision_id.as_deref(),
            principal_ids,
        )
        .await?;

        let reusable_digests = self
            .authorized_tool_package_reuse_digests(
                space_id,
                &request.reuse_from,
                &declared_blobs,
                principal_ids,
            )
            .await?;
        let required_blobs = declared_blobs
            .iter()
            .filter(|(digest, _)| !reusable_digests.contains(*digest))
            .map(|(digest, size)| ToolPackagePublishBlob {
                digest: digest.clone(),
                size: *size,
            })
            .collect::<Vec<_>>();

        let attempt_id = Uuid::new_v4();
        let change_id = Uuid::new_v4().to_string();
        let expires_at = Instant::now() + TOOL_PACKAGE_PUBLISH_ATTEMPT_TTL;
        let expires_at_micros = Utc::now()
            .timestamp_micros()
            .saturating_add(TOOL_PACKAGE_PUBLISH_ATTEMPT_TTL.as_micros() as i64);
        let attempt = ToolPackagePublishAttempt {
            attempt_id,
            space_id: space_id.to_owned(),
            actor_principal_id,
            subject_principal_id,
            form_id: request.form_id,
            form_version: request.form_version,
            entry_id: entry_id.clone(),
            parent_revision_id: request.parent_revision_id,
            package_field_name,
            fields: request.fields,
            tags: request.tags,
            extra_attributes: request.extra_attributes,
            manifest_bytes,
            plan: plan.clone(),
            declared_blobs,
            reuse_from: request.reuse_from,
            reusable_digests,
            uploaded_blobs: BTreeMap::new(),
            uploaded_bytes: 0,
            form_name,
            change_id: change_id.clone(),
            expires_at,
            commit_started: false,
            finalizing: false,
            committed: None,
            failed: false,
        };
        {
            let now = Instant::now();
            let mut attempts = self.tool_package_attempts.lock().await;
            attempts.retain(|_, existing| existing.expires_at > now);
            let active_count = attempts
                .values()
                .filter(|existing| existing.committed.is_none() && !existing.failed)
                .count();
            let actor_active_count = attempts
                .values()
                .filter(|existing| {
                    existing.committed.is_none()
                        && !existing.failed
                        && existing.actor_principal_id == actor_principal_id
                })
                .count();
            if active_count >= TOOL_PACKAGE_PUBLISH_MAX_ATTEMPTS
                || actor_active_count >= TOOL_PACKAGE_PUBLISH_MAX_ATTEMPTS_PER_ACTOR
            {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "Tool Package publish attempt capacity is temporarily full",
                )
                .into());
            }
            let mut committed = attempts
                .iter()
                .filter(|(_, existing)| existing.committed.is_some() || existing.failed)
                .map(|(id, existing)| (*id, existing.expires_at))
                .collect::<Vec<_>>();
            committed.sort_by_key(|(_, expires_at)| *expires_at);
            let receipts_to_remove = committed
                .len()
                .saturating_add(1)
                .saturating_sub(TOOL_PACKAGE_PUBLISH_MAX_RECEIPTS);
            for (receipt_id, _) in committed.into_iter().take(receipts_to_remove) {
                attempts.remove(&receipt_id);
            }
            attempts.insert(attempt_id, attempt);
        }
        Ok(ToolPackagePublishPrepareResult {
            attempt_id,
            entry_id,
            change_id,
            root_digest: plan.root_digest,
            required_blobs,
            expires_at_micros,
        })
    }

    /// Upload one bounded raw blob declared by a frozen Prepare request.
    /// Digest membership and size are checked before storage is touched.
    pub async fn upload_tool_package_publish_blob_authorized_for_principals(
        &self,
        space_id: &str,
        actor_principal_id: Uuid,
        attempt_id: Uuid,
        digest: &ToolPackageDigest,
        bytes: &[u8],
        principal_ids: &[Uuid],
    ) -> Result<()> {
        require_tool_package_publish_actor(actor_principal_id, principal_ids)?;
        let mut attempts = self.tool_package_attempts.lock().await;
        {
            let attempt = attempts
                .get(&attempt_id)
                .ok_or_else(expired_tool_package_attempt)?;
            validate_tool_package_attempt_owner(attempt, space_id, actor_principal_id)?;
            if attempt.expires_at <= Instant::now() {
                return Err(expired_tool_package_attempt());
            }
            if attempt.finalizing || attempt.commit_started {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "Tool Package publish attempt is already finalizing",
                )
                .into());
            }
            let expected_size = *attempt
                .declared_blobs
                .get(digest)
                .context("Tool Package upload digest was not declared by Prepare")?;
            if attempt.reusable_digests.contains(digest) {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Tool Package blob was declared reusable and must not be uploaded",
                )
                .into());
            }
            if bytes.len() as u64 != expected_size
                || ToolPackageDigest::from_bytes(bytes) != *digest
            {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Tool Package upload does not match its declared digest and size",
                )
                .into());
            }
            if attempt.uploaded_blobs.contains_key(digest) {
                return Ok(());
            }
            let next_uploaded_bytes = attempt.uploaded_bytes.saturating_add(bytes.len() as u64);
            if next_uploaded_bytes > TOOL_PACKAGE_MAX_TOTAL_BYTES as u64 {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Tool Package uploads exceed the total size limit",
                )
                .into());
            }
            let process_staged_bytes = attempts
                .values()
                .filter(|existing| existing.committed.is_none() && !existing.failed)
                .fold(0u64, |total, existing| {
                    total.saturating_add(existing.uploaded_bytes)
                });
            let space_staged_bytes = attempts
                .values()
                .filter(|existing| {
                    existing.committed.is_none()
                        && !existing.failed
                        && existing.space_id == space_id
                })
                .fold(0u64, |total, existing| {
                    total.saturating_add(existing.uploaded_bytes)
                });
            if process_staged_bytes.saturating_add(bytes.len() as u64)
                > TOOL_PACKAGE_PUBLISH_MAX_ACTIVE_STAGING_BYTES
                || space_staged_bytes.saturating_add(bytes.len() as u64)
                    > TOOL_PACKAGE_PUBLISH_MAX_SPACE_STAGING_BYTES
            {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "Tool Package upload staging capacity is temporarily full",
                )
                .into());
            }
            let attempt = attempts
                .get_mut(&attempt_id)
                .ok_or_else(expired_tool_package_attempt)?;
            attempt
                .uploaded_blobs
                .insert(digest.clone(), bytes.to_vec());
            attempt.uploaded_bytes = next_uploaded_bytes;
        }
        Ok(())
    }

    /// Finalize one frozen Package and publish its root in the same ordinary
    /// Entry Change as the submitted Form fields, tags and extra attributes.
    pub async fn finalize_tool_package_publish_authorized_for_principals(
        &self,
        space_id: &str,
        actor_principal_id: Uuid,
        attempt_id: Uuid,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_tool_package_publish_actor(actor_principal_id, principal_ids)?;
        let _finalizer = self.tool_package_finalizer.lock().await;
        let (attempt, reconcile_only, cached_receipt) = {
            let mut attempts = self.tool_package_attempts.lock().await;
            let attempt = attempts
                .get_mut(&attempt_id)
                .ok_or_else(expired_tool_package_attempt)?;
            validate_tool_package_attempt_owner(attempt, space_id, actor_principal_id)?;
            if attempt.expires_at <= Instant::now() {
                return Err(expired_tool_package_attempt());
            }
            if attempt.failed {
                return Err(AppError::conflict(
                    ErrorCode::InvalidInput,
                    "Tool Package publish attempt was rejected; prepare a new attempt",
                )
                .into());
            }
            if attempt.committed.is_some() {
                (attempt.clone(), true, attempt.committed.clone())
            } else {
                if attempt.finalizing && !attempt.commit_started {
                    // The process-wide finalizer mutex is held for the live
                    // request. If this request now owns that mutex, a stale
                    // flag means its previous owner was cancelled before the
                    // durable Change started; the same frozen attempt is safe
                    // to retry.
                    attempt.finalizing = false;
                }
                attempt.finalizing = true;
                (attempt.clone(), attempt.commit_started, None)
            }
        };

        if let Some(receipt) = cached_receipt {
            return self
                .read_committed_tool_package_publish_receipt(
                    space_id,
                    &attempt,
                    &receipt,
                    principal_ids,
                )
                .await;
        }

        if reconcile_only {
            let result = self
                .reconcile_tool_package_publish_change(space_id, &attempt, principal_ids)
                .await;
            let mut attempts = self.tool_package_attempts.lock().await;
            if let Some(current) = attempts.get_mut(&attempt_id) {
                current.finalizing = false;
            }
            drop(attempts);
            match result? {
                Some(committed) => {
                    let mut attempts = self.tool_package_attempts.lock().await;
                    if let Some(current) = attempts.get_mut(&attempt_id) {
                        current.committed = Some(tool_package_publish_receipt(&committed)?);
                        clear_tool_package_publish_staging(current);
                    }
                    return Ok(committed);
                }
                None => {
                    return Err(AppError::conflict(
                        ErrorCode::InvalidInput,
                        "Tool Package publish result is not yet visible; inspect status before retrying",
                    )
                    .into());
                }
            }
        }

        let result = self
            .finalize_tool_package_publish_attempt(space_id, &attempt, principal_ids)
            .await;
        match result {
            Ok(committed) => {
                let mut attempts = self.tool_package_attempts.lock().await;
                if let Some(current) = attempts.get_mut(&attempt_id) {
                    current.finalizing = false;
                    current.commit_started = true;
                    current.committed = Some(tool_package_publish_receipt(&committed)?);
                    clear_tool_package_publish_staging(current);
                }
                Ok(committed)
            }
            Err(error) => {
                let mut attempts = self.tool_package_attempts.lock().await;
                if let Some(current) = attempts.get_mut(&attempt_id) {
                    current.finalizing = false;
                    if !current.commit_started
                        && tool_package_publish_error_is_definitive_no_commit(&error)
                    {
                        current.failed = true;
                        clear_tool_package_publish_staging(current);
                    }
                }
                Err(error)
            }
        }
    }

    /// Reconcile one publish attempt by its exact Change ID and target Entry.
    /// It never substitutes the Entry's moving latest Head for the committed
    /// revision.
    pub async fn tool_package_publish_status_authorized_for_principals(
        &self,
        space_id: &str,
        actor_principal_id: Uuid,
        attempt_id: Uuid,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_tool_package_publish_actor(actor_principal_id, principal_ids)?;
        let attempt = {
            let attempts = self.tool_package_attempts.lock().await;
            let attempt = attempts
                .get(&attempt_id)
                .ok_or_else(expired_tool_package_attempt)?;
            validate_tool_package_attempt_owner(attempt, space_id, actor_principal_id)?;
            if attempt.expires_at <= Instant::now() {
                return Err(expired_tool_package_attempt());
            }
            attempt.clone()
        };
        if let Some(receipt) = &attempt.committed {
            let committed = self
                .read_committed_tool_package_publish_receipt(
                    space_id,
                    &attempt,
                    receipt,
                    principal_ids,
                )
                .await?;
            return Ok(json!({ "state": "committed", "entry": committed }));
        }
        if attempt.failed {
            return Ok(json!({
                "state": "rejected",
                "attempt_id": attempt.attempt_id,
                "entry_id": attempt.entry_id.as_str(),
                "change_id": attempt.change_id.as_str(),
                "root_digest": attempt.plan.root_digest.to_string(),
            }));
        }
        if !attempt.commit_started {
            return Ok(json!({
                "state": if attempt.finalizing { "finalizing" } else { "prepared" },
                "attempt_id": attempt.attempt_id,
                "entry_id": attempt.entry_id.as_str(),
                "change_id": attempt.change_id.as_str(),
                "root_digest": attempt.plan.root_digest.to_string(),
            }));
        }
        match self
            .reconcile_tool_package_publish_change(space_id, &attempt, principal_ids)
            .await?
        {
            Some(committed) => {
                let mut attempts = self.tool_package_attempts.lock().await;
                if let Some(current) = attempts.get_mut(&attempt_id) {
                    current.finalizing = false;
                    current.committed = Some(tool_package_publish_receipt(&committed)?);
                    clear_tool_package_publish_staging(current);
                }
                Ok(json!({ "state": "committed", "entry": committed }))
            }
            None => Ok(json!({
                "state": if attempt.finalizing { "finalizing" } else { "unknown" },
                "attempt_id": attempt.attempt_id,
                "entry_id": attempt.entry_id.as_str(),
                "change_id": attempt.change_id.as_str(),
                "root_digest": attempt.plan.root_digest.to_string(),
            })),
        }
    }

    async fn finalize_tool_package_publish_attempt(
        &self,
        space_id: &str,
        attempt: &ToolPackagePublishAttempt,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.authorized_tool_package_form(
            space_id,
            attempt.form_id,
            attempt.form_version,
            principal_ids,
        )
        .await
        .and_then(|(form_name, package_field_name)| {
            if form_name != attempt.form_name || package_field_name != attempt.package_field_name {
                return Err(AppError::conflict(
                    ErrorCode::FormVersionConflict,
                    "Tool Form changed after Package publication was prepared",
                )
                .into());
            }
            Ok((form_name, package_field_name))
        })?;
        self.ensure_tool_package_publish_parent(space_id, attempt, principal_ids)
            .await?;
        let reusable_now = self
            .authorized_tool_package_reuse_digests(
                space_id,
                &attempt.reuse_from,
                &attempt.declared_blobs,
                principal_ids,
            )
            .await?;
        if reusable_now != attempt.reusable_digests {
            return Err(AppError::conflict(
                ErrorCode::InvalidInput,
                "Tool Package reuse authorization changed after Prepare; prepare again",
            )
            .into());
        }
        let missing = attempt
            .declared_blobs
            .keys()
            .filter(|digest| {
                !attempt.reusable_digests.contains(*digest)
                    && !attempt.uploaded_blobs.contains_key(*digest)
            })
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                format!(
                    "Tool Package upload is incomplete: {} declared blobs are missing",
                    missing.len()
                ),
            )
            .into());
        }
        let store = self.tool_package_store(space_id)?;
        let mut blobs = BTreeMap::new();
        for (digest, size) in &attempt.declared_blobs {
            let bytes = match attempt.uploaded_blobs.get(digest) {
                Some(bytes) => bytes.clone(),
                None => store.get_blob(digest, *size).await?,
            };
            blobs.insert(digest.clone(), bytes);
        }
        let config_bytes = blobs
            .get(&attempt.plan.config_digest)
            .context("Tool Package config blob is missing")?
            .clone();
        let package = BuiltToolPackageV1 {
            root_digest: attempt.plan.root_digest.clone(),
            manifest_bytes: attempt.manifest_bytes.clone(),
            config_bytes,
            descriptors: attempt.plan.descriptors.clone(),
            blobs,
        };
        let validated =
            validate_tool_package_v1(&package.manifest_bytes, &package.blobs).map_err(|error| {
                AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!("Tool Package closure is invalid: {error:#}"),
                )
            })?;
        if validated.root_digest != package.root_digest {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Tool Package root does not match its manifest",
            )
            .into());
        }
        validate_tool_package_runtime_v1(&validated, &package.blobs).map_err(|error| {
            AppError::invalid_input(
                ErrorCode::InvalidInput,
                format!("Tool Package Runtime Profile is invalid: {error:#}"),
            )
        })?;
        store
            .put_package(&package)
            .await
            .context("store Tool Package after admission")?;

        let form_fields = self
            .authorized_tool_package_form(
                space_id,
                attempt.form_id,
                attempt.form_version,
                principal_ids,
            )
            .await?;
        if form_fields.0 != attempt.form_name || form_fields.1 != attempt.package_field_name {
            return Err(AppError::conflict(
                ErrorCode::FormVersionConflict,
                "Tool Form changed while Package blobs were being verified",
            )
            .into());
        }
        self.ensure_tool_package_publish_parent(space_id, attempt, principal_ids)
            .await?;

        let mut fields = attempt.fields.clone();
        fields.insert(
            attempt.package_field_name.clone(),
            Value::String(attempt.plan.root_digest.to_string()),
        );
        let action = if attempt.parent_revision_id.is_some() {
            Action::Update
        } else {
            Action::Create
        };
        let prelude = self
            .entry_authorized_write_prelude(
                space_id,
                &attempt.entry_id,
                action,
                attempt.parent_revision_id.as_deref(),
                principal_ids,
            )
            .await?;
        let reusable_now = self
            .authorized_tool_package_reuse_digests_in_state(
                space_id,
                &attempt.reuse_from,
                &attempt.declared_blobs,
                principal_ids,
                &prelude.authorization_state,
            )
            .await?;
        if reusable_now != attempt.reusable_digests {
            return Err(AppError::conflict(
                ErrorCode::InvalidInput,
                "Tool Package reuse authorization changed before the Entry Change; prepare again",
            )
            .into());
        }
        // The Form coordinate is checked again inside the Entry adapter under
        // the same authorization write fence that commits this Change.
        let change = ChangeCommand {
            change_id: attempt.change_id.clone(),
            run_id: None,
            actor_principal_id: attempt.actor_principal_id.to_string(),
            requested_by_principal_id: (attempt.subject_principal_id != attempt.actor_principal_id)
                .then(|| attempt.subject_principal_id.to_string()),
            message: None,
            reverts_change_id: None,
            source: None,
            created_at_micros: Utc::now().timestamp_micros(),
        };
        {
            let mut attempts = self.tool_package_attempts.lock().await;
            let current = attempts
                .get_mut(&attempt.attempt_id)
                .ok_or_else(expired_tool_package_attempt)?;
            if current.expires_at <= Instant::now() {
                current.finalizing = false;
                return Err(expired_tool_package_attempt());
            }
            current.commit_started = true;
        }
        let author = attempt.actor_principal_id.to_string();
        let commit = if let Some(parent_revision_id) = attempt.parent_revision_id.as_deref() {
            crate::authorization::with_authorization_write_fence(
                prelude.authorization_fence.clone(),
                entry::update_structured_entry_authorized_with_expected_form_and_change(
                    &self.operator,
                    &prelude.workspace,
                    &attempt.entry_id,
                    Some(attempt.form_name.clone()),
                    Some(attempt.tags.clone()),
                    fields,
                    attempt.extra_attributes.clone(),
                    Some(parent_revision_id),
                    &author,
                    &prelude.integrity,
                    Some(&prelude.scopes),
                    Some(entry::ExpectedFormCoordinate {
                        form_id: attempt.form_id,
                        form_version: attempt.form_version,
                    }),
                    Some(change),
                ),
            )
            .await
            .map(|_| ())
        } else {
            let request = entry::EntryDraftRequest {
                entry_id: attempt.entry_id.clone(),
                draft: ugoite_core::entry::structured_fields_to_draft(
                    Some(attempt.form_name.clone()),
                    attempt.tags.clone(),
                    fields,
                    attempt.extra_attributes.clone(),
                ),
                expected_form: Some(entry::ExpectedFormCoordinate {
                    form_id: attempt.form_id,
                    form_version: attempt.form_version,
                }),
            };
            crate::authorization::with_authorization_write_fence(
                prelude.authorization_fence.clone(),
                entry::create_draft_entries_with_scopes_and_change_with_receipts(
                    &self.operator,
                    &prelude.workspace,
                    vec![request],
                    &author,
                    &prelude.integrity,
                    Some(&prelude.scopes),
                    Some(change),
                ),
            )
            .await
            .and_then(|(_, receipts)| {
                if receipts.is_empty() {
                    Err(anyhow!(
                        "Tool Package Entry create returned no Change receipt"
                    ))
                } else {
                    Ok(())
                }
            })
        };
        // Release the authorization lease before reconciling by Change ID;
        // reconciliation acquires its own authorization read fence.
        drop(prelude);
        if let Err(error) = commit {
            if let Some(committed) = self
                .reconcile_tool_package_publish_change(space_id, attempt, principal_ids)
                .await?
            {
                self.schedule_asset_text_refresh(space_id);
                self.record_committed_entry_revision(
                    space_id,
                    &attempt.entry_id,
                    if attempt.parent_revision_id.is_some() {
                        crate::mutation_audit::ENTRY_UPDATED_ACTION
                    } else {
                        crate::mutation_audit::ENTRY_CREATED_ACTION
                    },
                )
                .await;
                return Ok(committed);
            }
            if tool_package_publish_error_is_definitive_no_commit(&error) {
                // The Entry adapter returned a typed rejection and exact
                // Change reconciliation found no publication. Reset the
                // pre-write marker so the outer attempt records a terminal
                // rejection instead of leaving this frozen request unknown.
                let mut attempts = self.tool_package_attempts.lock().await;
                if let Some(current) = attempts.get_mut(&attempt.attempt_id) {
                    current.commit_started = false;
                }
            }
            return Err(error);
        }
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            &attempt.entry_id,
            if attempt.parent_revision_id.is_some() {
                crate::mutation_audit::ENTRY_UPDATED_ACTION
            } else {
                crate::mutation_audit::ENTRY_CREATED_ACTION
            },
        )
        .await;
        self.reconcile_tool_package_publish_change(space_id, attempt, principal_ids)
            .await?
            .context("committed Tool Package Change could not be read by its exact Change ID")
    }

    async fn reconcile_tool_package_publish_change(
        &self,
        space_id: &str,
        attempt: &ToolPackagePublishAttempt,
        principal_ids: &[Uuid],
    ) -> Result<Option<Value>> {
        let inspection = match self
            .inspect_change_authorized_for_principals(
                space_id,
                &attempt.change_id,
                Some(10),
                None,
                principal_ids,
            )
            .await
        {
            Ok(inspection) => inspection,
            Err(error) if error_has_code(&error, ErrorCode::EntryNotFound) => return Ok(None),
            Err(error) => return Err(error),
        };
        let expected_actor_principal_id = attempt.actor_principal_id.to_string();
        if inspection
            .get("change")
            .and_then(|change| change.get("actor_principal_id"))
            .and_then(Value::as_str)
            != Some(expected_actor_principal_id.as_str())
        {
            return Ok(None);
        }
        let Some(targets) = inspection.get("targets").and_then(Value::as_array) else {
            return Ok(None);
        };
        if targets.len() != 1 {
            return Ok(None);
        }
        let target = &targets[0];
        if target.get("entry_id").and_then(Value::as_str) != Some(attempt.entry_id.as_str())
            || target
                .get("form_id")
                .and_then(Value::as_str)
                .and_then(|id| Uuid::parse_str(id).ok())
                .map(FormId::from_uuid)
                != Some(attempt.form_id)
            || target.get("before_revision_id").and_then(Value::as_str)
                != attempt.parent_revision_id.as_deref()
        {
            return Ok(None);
        }
        let Some(revision_id) = target.get("after_revision_id").and_then(Value::as_str) else {
            return Ok(None);
        };
        let mut revision = self
            .entry_revision_authorized_for_principals(
                space_id,
                &attempt.entry_id,
                revision_id,
                principal_ids,
            )
            .await?;
        if revision.get("revision_id").and_then(Value::as_str) != Some(revision_id)
            || revision
                .get("fields")
                .and_then(|fields| fields.get(&attempt.package_field_name))
                .and_then(Value::as_str)
                != Some(attempt.plan.root_digest.as_str())
        {
            return Ok(None);
        }
        revision["id"] = json!(attempt.entry_id.as_str());
        revision["change_id"] = json!(attempt.change_id.as_str());
        Ok(Some(revision))
    }

    async fn ensure_tool_package_publish_parent(
        &self,
        space_id: &str,
        attempt: &ToolPackagePublishAttempt,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        match attempt.parent_revision_id.as_deref() {
            Some(parent_revision_id) => {
                let current = self
                    .get_entry_authorized_for_principals(space_id, &attempt.entry_id, principal_ids)
                    .await?;
                if current.get("revision_id").and_then(Value::as_str) != Some(parent_revision_id)
                    || current.get("form").and_then(Value::as_str)
                        != Some(attempt.form_name.as_str())
                {
                    return Err(AppError::conflict(
                        ErrorCode::RevisionConflict,
                        "Tool Entry changed after Package publication was prepared",
                    )
                    .into());
                }
                Ok(())
            }
            None => {
                self.entry_authorized_write_prelude(
                    space_id,
                    &attempt.entry_id,
                    Action::Create,
                    None,
                    principal_ids,
                )
                .await?;
                Ok(())
            }
        }
    }

    async fn authorized_tool_package_reuse_digests(
        &self,
        space_id: &str,
        reuse_from: &[ToolPackageRevisionRef],
        declared_blobs: &BTreeMap<ToolPackageDigest, u64>,
        principal_ids: &[Uuid],
    ) -> Result<BTreeSet<ToolPackageDigest>> {
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                self.authorized_tool_package_reuse_digests_in_state(
                    space_id,
                    reuse_from,
                    declared_blobs,
                    principal_ids,
                    &state,
                )
                .await
            })
            .await
    }

    async fn authorized_tool_package_reuse_digests_in_state(
        &self,
        space_id: &str,
        reuse_from: &[ToolPackageRevisionRef],
        declared_blobs: &BTreeMap<ToolPackageDigest, u64>,
        principal_ids: &[Uuid],
        state: &AuthorizationState,
    ) -> Result<BTreeSet<ToolPackageDigest>> {
        let mut seen = BTreeSet::new();
        let mut reusable = BTreeSet::new();
        let store = self.tool_package_store(space_id)?;
        for source in reuse_from {
            validate_storage_id(validate_entry_id(&source.entry_id))?;
            validate_storage_id(validate_revision_id(&source.revision_id))?;
            if !seen.insert((source.entry_id.clone(), source.revision_id.clone())) {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Tool Package reuse sources must be unique",
                )
                .into());
            }
            let revision = self
                .entry_revision_authorized_in_state(
                    space_id,
                    &source.entry_id,
                    &source.revision_id,
                    principal_ids,
                    state,
                )
                .await?;
            let root = validate_tool_package_revision(&revision)?;
            let manifest = store.get_manifest(&root).await.context(
                "authorized Tool Package reuse source manifest is incomplete or corrupt",
            )?;
            let plan = inspect_tool_package_manifest_v1(&manifest)
                .context("authorized Tool Package reuse source manifest is invalid")?;
            if plan.root_digest != root {
                bail!("authorized Tool Package reuse source root does not match its manifest");
            }
            let source_blobs = std::iter::once((&plan.config_digest, plan.config_size)).chain(
                plan.descriptors
                    .iter()
                    .map(|descriptor| (&descriptor.digest, descriptor.size)),
            );
            for (digest, size) in source_blobs {
                if declared_blobs.get(digest) == Some(&size) {
                    reusable.insert(digest.clone());
                }
            }
        }
        Ok(reusable)
    }

    async fn authorized_tool_package_form(
        &self,
        space_id: &str,
        form_id: FormId,
        form_version: u32,
        principal_ids: &[Uuid],
    ) -> Result<(String, String)> {
        let forms = self
            .list_forms_authorized_for_principals(space_id, principal_ids)
            .await?;
        let form_name = forms
            .iter()
            .find(|form| form_id_from_value(form) == Some(form_id))
            .and_then(|form| form.get("name"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| AppError::not_found(ErrorCode::FormNotFound, "Tool Form not found"))?;
        let form = self
            .get_form_authorized_for_principals(space_id, &form_name, principal_ids)
            .await?;
        if form_id_from_value(&form) != Some(form_id) {
            return Err(AppError::conflict(
                ErrorCode::FormVersionConflict,
                "Tool Form identity changed after it was selected",
            )
            .into());
        }
        let current_version = form
            .get("version")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .context("Tool Form version is invalid")?;
        if current_version != form_version {
            return Err(AppError::conflict(
                ErrorCode::FormVersionConflict,
                "Tool Form changed after Package publication was prepared",
            )
            .into());
        }
        if form.get("tool_package_profile").and_then(Value::as_u64)
            != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
        {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Form does not activate Tool Package Profile v1",
            )
            .into());
        }
        let fields = form
            .get("fields")
            .and_then(Value::as_object)
            .context("Tool Form fields are invalid")?;
        let package_fields = fields
            .iter()
            .filter(|(_, definition)| {
                definition.get("semantic_role").and_then(Value::as_str)
                    == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
            })
            .collect::<Vec<_>>();
        let [(field_name, definition)] = package_fields.as_slice() else {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Form must contain exactly one Tool Package field",
            )
            .into());
        };
        if definition.get("type").and_then(Value::as_str) != Some("string")
            || definition.get("required").and_then(Value::as_bool) != Some(true)
        {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Tool Package field must be a required string field",
            )
            .into());
        }
        Ok((form_name, (*field_name).clone()))
    }

    async fn local_tool_run_access(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        require_current_revision: bool,
    ) -> Result<ToolAccessScope> {
        context.validate().map_err(|error| anyhow!(error))?;
        if self.space_uid(space_id).await? != context.space_id.as_uuid() {
            return Err(AppError::not_found(ErrorCode::EntryNotFound, "Tool not found").into());
        }
        let current = self.get_entry(space_id, &context.tool_entry_id).await?;
        let current_revision = current
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Tool Entry response is missing revision_id")?;
        let tool_revision_id = context.tool_revision_id.to_string();
        let revision = self
            .entry_revision(space_id, &context.tool_entry_id, &tool_revision_id)
            .await?;
        validate_tool_package_revision(&revision)?;
        let is_current_revision = current_revision == tool_revision_id;
        if require_current_revision && !is_current_revision {
            return Err(AppError::conflict(
                ErrorCode::RevisionConflict,
                "Tool changed after this run started; open its current revision before saving",
            )
            .into());
        }
        Ok(if is_current_revision {
            context.access.clone()
        } else {
            context.access.read_only()
        })
    }

    /// Publish a Package from the trusted local CLI against the ordinary
    /// Entry boundary. Remote callers use the Prepare/Upload/Finalize API;
    /// local Core mode already owns the selected Space and writes its CAS
    /// blobs before committing one Entry Change that contains the root.
    #[allow(clippy::too_many_arguments)]
    pub async fn publish_tool_package_local(
        &self,
        space_id: &str,
        form_id: FormId,
        form_version: u32,
        package: &BuiltToolPackageV1,
        entry_id: Option<&str>,
        parent_revision_id: Option<&str>,
        fields: BTreeMap<String, Value>,
        tags: Option<Vec<String>>,
        extra_attributes: BTreeMap<String, Value>,
        author: &str,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        if entry_id.is_some() != parent_revision_id.is_some() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "updating a Tool Entry requires its exact parent revision",
            )
            .into());
        }

        let forms = self.list_forms(space_id).await?;
        let form_name = forms
            .iter()
            .find(|form| form_id_from_value(form) == Some(form_id))
            .and_then(|form| form.get("name"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| AppError::not_found(ErrorCode::FormNotFound, "Tool Form not found"))?;
        let form = self.get_form(space_id, &form_name).await?;
        if form.get("tool_package_profile").and_then(Value::as_u64)
            != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
        {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Form does not activate Tool Package Profile v1",
            )
            .into());
        }
        let current_version = form
            .get("version")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .context("Tool Form version is invalid")?;
        let fields_definition = form
            .get("fields")
            .and_then(Value::as_object)
            .context("Tool Form fields are invalid")?;
        let package_fields = fields_definition
            .iter()
            .filter(|(_, definition)| {
                definition.get("semantic_role").and_then(Value::as_str)
                    == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
            })
            .collect::<Vec<_>>();
        let [(package_field_name, definition)] = package_fields.as_slice() else {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "Form must contain exactly one Tool Package field",
            )
            .into());
        };
        if current_version != form_version
            || definition.get("type").and_then(Value::as_str) != Some("string")
            || definition.get("required").and_then(Value::as_bool) != Some(true)
        {
            return Err(AppError::conflict(
                ErrorCode::FormVersionConflict,
                "Tool Form changed after Package publication was prepared",
            )
            .into());
        }
        let package_field_name = (*package_field_name).clone();
        let entry_id = canonical_entry_id(entry_id);
        validate_storage_id(validate_entry_id(&entry_id))?;
        if let Some(parent_revision_id) = parent_revision_id {
            validate_storage_id(validate_revision_id(parent_revision_id))?;
            let current = self.get_entry(space_id, &entry_id).await?;
            if current.get("revision_id").and_then(Value::as_str) != Some(parent_revision_id)
                || current.get("form").and_then(Value::as_str) != Some(form_name.as_str())
            {
                return Err(AppError::conflict(
                    ErrorCode::RevisionConflict,
                    "Tool Entry changed or its Form no longer matches the publish request",
                )
                .into());
            }
        }

        self.tool_package_store(space_id)?
            .put_package(package)
            .await
            .context("Tool Package is incomplete or invalid")?;

        let change_id = Uuid::now_v7().to_string();
        let change = ChangeCommand {
            change_id: change_id.clone(),
            run_id: None,
            actor_principal_id: author.to_owned(),
            requested_by_principal_id: None,
            message: None,
            reverts_change_id: None,
            source: None,
            created_at_micros: Utc::now().timestamp_micros(),
        };
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace = self.workspace_path(space_id);
        let mut result = if let Some(parent_revision_id) = parent_revision_id {
            let current = self.get_entry(space_id, &entry_id).await?;
            let mut merged_fields = current
                .get("fields")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (name, value) in fields {
                merged_fields.insert(name, value);
            }
            merged_fields.insert(
                package_field_name.clone(),
                Value::String(package.root_digest.to_string()),
            );
            let mut merged_extra_attributes = current
                .get("extra_attributes")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (name, value) in extra_attributes {
                merged_extra_attributes.insert(name, value);
            }
            let tags = tags.unwrap_or_else(|| {
                current
                    .get("tags")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            });
            let mut result =
                entry::update_structured_entry_authorized_with_expected_form_and_change(
                    &self.operator,
                    &workspace,
                    &entry_id,
                    Some(form_name.clone()),
                    Some(tags),
                    merged_fields.into_iter().collect(),
                    merged_extra_attributes.into_iter().collect(),
                    Some(parent_revision_id),
                    author,
                    &integrity,
                    None,
                    Some(entry::ExpectedFormCoordinate {
                        form_id,
                        form_version,
                    }),
                    Some(change),
                )
                .await?;
            result["change_id"] = json!(change_id);
            result
        } else {
            let mut fields = fields;
            fields.insert(
                package_field_name,
                Value::String(package.root_digest.to_string()),
            );
            let request = entry::EntryDraftRequest {
                entry_id: entry_id.clone(),
                draft: ugoite_core::entry::structured_fields_to_draft(
                    Some(form_name),
                    tags.unwrap_or_default(),
                    fields,
                    extra_attributes,
                ),
                expected_form: Some(entry::ExpectedFormCoordinate {
                    form_id,
                    form_version,
                }),
            };
            let (_, receipts) = entry::create_draft_entries_with_scopes_and_change_with_receipts(
                &self.operator,
                &workspace,
                vec![request],
                author,
                &integrity,
                None,
                Some(change),
            )
            .await?;
            let mut result = entry::get_entry(&self.operator, &workspace, &entry_id).await?;
            let receipt = receipts
                .first()
                .context("Tool Package Entry create returned no Change receipt")?;
            result["change_id"] = json!(receipt.command_id);
            result
        };
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            &entry_id,
            if parent_revision_id.is_some() {
                crate::mutation_audit::ENTRY_UPDATED_ACTION
            } else {
                crate::mutation_audit::ENTRY_CREATED_ACTION
            },
        )
        .await;
        if result.get("change_id").and_then(Value::as_str).is_none() {
            result["change_id"] = json!(change_id);
        }
        Ok(result)
    }

    /// Open one exact Tool revision for the trusted operator-local host.
    /// The returned context is process state, not a persisted capability.
    /// A historical revision is automatically narrowed to read-only.
    pub async fn open_tool_run_local(
        &self,
        space_id: &str,
        tool_entry_id: &str,
        tool_revision_id: &str,
        access: ToolAccessScope,
    ) -> Result<ToolRunContext> {
        validate_storage_id(validate_entry_id(tool_entry_id))?;
        let revision_uuid =
            Uuid::parse_str(tool_revision_id).context("Tool revision ID must be a UUID")?;
        let current = self.get_entry(space_id, tool_entry_id).await?;
        let current_revision = current
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Tool Entry response is missing revision_id")?;
        let revision = self
            .entry_revision(space_id, tool_entry_id, tool_revision_id)
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        self.tool_package_store(space_id)?
            .get_package(&root)
            .await
            .context("Tool Package is incomplete or corrupt")?;
        let mut context = ToolRunContext {
            space_id: self.space_uid(space_id).await?.into(),
            tool_entry_id: tool_entry_id.to_owned(),
            tool_revision_id: revision_uuid.into(),
            access,
        };
        context.validate().map_err(|error| anyhow!(error))?;
        if current_revision != tool_revision_id {
            context.access = context.access.read_only();
        }
        Ok(context)
    }

    fn tool_package_store(&self, space_id: &str) -> Result<ToolPackageStore> {
        ToolPackageStore::new(
            OpendalStorage::new(self.operator.clone()),
            self.workspace_path(space_id),
        )
    }

    /// Read the exact manifest selected by one authenticated Tool run.
    pub async fn read_tool_package_manifest_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
    ) -> Result<Vec<u8>> {
        self.local_tool_run_access(space_id, context, false).await?;
        let revision = self
            .entry_revision(
                space_id,
                &context.tool_entry_id,
                &context.tool_revision_id.to_string(),
            )
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        self.tool_package_store(space_id)?.get_manifest(&root).await
    }

    /// Read one blob only when it belongs to the exact Package selected by the
    /// run's Entry revision. Knowing a digest never grants storage access.
    pub async fn read_tool_package_blob_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        digest: &ToolPackageDigest,
    ) -> Result<Vec<u8>> {
        self.local_tool_run_access(space_id, context, false).await?;
        let revision = self
            .entry_revision(
                space_id,
                &context.tool_entry_id,
                &context.tool_revision_id.to_string(),
            )
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        let store = self.tool_package_store(space_id)?;
        let manifest = store.get_manifest(&root).await?;
        let plan = inspect_tool_package_manifest_v1(&manifest)?;
        let size = if plan.config_digest == *digest {
            Some(plan.config_size)
        } else {
            plan.descriptors
                .iter()
                .find(|descriptor| descriptor.digest == *digest)
                .map(|descriptor| descriptor.size)
        }
        .context("Tool Package blob is outside this revision")?;
        store.get_blob(digest, size).await
    }

    /// Read a Package manifest through an exact Entry revision authorized for
    /// the current caller. The root digest alone never grants CAS access.
    pub async fn read_tool_package_manifest_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Vec<u8>> {
        let revision = self
            .entry_revision_authorized_for_principals(
                space_id,
                entry_id,
                revision_id,
                principal_ids,
            )
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        self.tool_package_store(space_id)?.get_manifest(&root).await
    }

    /// Read one Package blob only when it belongs to the exact authorized
    /// Entry revision's manifest closure.
    pub async fn read_tool_package_blob_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        digest: &ToolPackageDigest,
        principal_ids: &[Uuid],
    ) -> Result<Vec<u8>> {
        let revision = self
            .entry_revision_authorized_for_principals(
                space_id,
                entry_id,
                revision_id,
                principal_ids,
            )
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        let store = self.tool_package_store(space_id)?;
        let manifest = store.get_manifest(&root).await?;
        let plan = inspect_tool_package_manifest_v1(&manifest)?;
        let size = if plan.config_digest == *digest {
            Some(plan.config_size)
        } else {
            plan.descriptors
                .iter()
                .find(|descriptor| descriptor.digest == *digest)
                .map(|descriptor| descriptor.size)
        }
        .context("Tool Package blob is outside this revision")?;
        store.get_blob(digest, size).await
    }

    /// Validate the complete Package closure for one exact, authorized Tool
    /// revision. Call this when a run opens; RPC reads then prove manifest
    /// membership without repeating the full closure walk.
    pub async fn validate_tool_package_revision_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        let revision = self
            .entry_revision_authorized_for_principals(
                space_id,
                entry_id,
                revision_id,
                principal_ids,
            )
            .await?;
        let root = validate_tool_package_revision(&revision)?;
        self.tool_package_store(space_id)?
            .get_package(&root)
            .await
            .context("Tool Package is incomplete or corrupt")?;
        Ok(())
    }

    /// List the Forms visible to a local Tool run's launch ceiling.
    pub async fn list_tool_forms_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
    ) -> Result<Vec<Value>> {
        let access = self.local_tool_run_access(space_id, context, false).await?;
        Ok(self
            .list_forms(space_id)
            .await?
            .into_iter()
            .filter(|form| {
                form_id_from_value(form).is_some_and(|form_id| access.allows_form_schema(form_id))
            })
            .collect())
    }

    /// Read one Form definition through a local Tool run's launch ceiling.
    pub async fn get_tool_form_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        form_id: FormId,
    ) -> Result<Value> {
        let access = self.local_tool_run_access(space_id, context, false).await?;
        if !access.allows_form_schema(form_id) {
            return Err(AppError::not_found(ErrorCode::FormNotFound, "Form not found").into());
        }
        self.list_forms(space_id)
            .await?
            .into_iter()
            .find(|form| form_id_from_value(form) == Some(form_id))
            .ok_or_else(|| AppError::not_found(ErrorCode::FormNotFound, "Form not found").into())
    }

    /// Run a canonical EntryQuery after replacing any caller-supplied Tool
    /// scope with the immutable scope stored by the local host.
    pub async fn query_tool_entries_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        mut request: EntryPageRequest,
    ) -> Result<EntryPage> {
        request.tool_access = Some(self.local_tool_run_access(space_id, context, false).await?);
        self.query_entry_page(space_id, request).await
    }

    /// Read the current revision of an Entry through the Tool run's launch
    /// ceiling. The returned shape matches the remote Tool API.
    pub async fn get_tool_entry_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        form_id: FormId,
        entry_id: &str,
    ) -> Result<Value> {
        let access = self.local_tool_run_access(space_id, context, false).await?;
        if !access.allows(form_id, Some(entry_id), ToolAction::Read) {
            return Err(AppError::not_found(ErrorCode::EntryNotFound, "Entry not found").into());
        }
        let current = self.get_entry(space_id, entry_id).await?;
        let revision_id = current
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Entry response is missing revision_id")?;
        let revision = self.entry_revision(space_id, entry_id, revision_id).await?;
        if entry_form_id_from_value(&revision) != Some(form_id) {
            return Err(AppError::not_found(ErrorCode::EntryNotFound, "Entry not found").into());
        }
        Ok(tool_entry_content_response(entry_id, &revision))
    }

    /// Publish one local Tool create with an exact Form coordinate and Tool
    /// provenance. The caller must have completed host-side write review.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_tool_entry_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        form_id: FormId,
        form_version: u32,
        tags: Vec<String>,
        values: Vec<ToolFieldValue>,
        change_id: String,
        author: &str,
    ) -> Result<Value> {
        let access = self.local_tool_run_access(space_id, context, true).await?;
        if !access.allows(form_id, None, ToolAction::Create) {
            return Err(AppError::forbidden("Tool scope does not allow create").into());
        }
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let form = self.get_tool_form_local(space_id, context, form_id).await?;
        let current_version = form
            .get("version")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .context("Form version is invalid")?;
        if current_version != form_version {
            return Err(AppError::conflict(
                ErrorCode::RevisionConflict,
                "Form changed after the Tool prepared this Entry",
            )
            .into());
        }
        let form_name = form
            .get("name")
            .and_then(Value::as_str)
            .context("Form name is invalid")?
            .to_owned();
        let fields = tool_values_by_name(&form, &values)?;
        let entry_id = canonical_entry_id(None);
        let request = entry::EntryDraftRequest {
            entry_id: entry_id.clone(),
            draft: ugoite_core::entry::structured_fields_to_draft(
                Some(form_name),
                tags,
                fields,
                BTreeMap::new(),
            ),
            expected_form: Some(entry::ExpectedFormCoordinate {
                form_id,
                form_version,
            }),
        };
        let change = local_tool_change(context, change_id, author)?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let (_, receipts) = entry::create_draft_entries_with_scopes_and_change_with_receipts(
            &self.operator,
            &self.workspace_path(space_id),
            vec![request],
            author,
            &integrity,
            None,
            Some(change),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        let result =
            entry::get_entry(&self.operator, &self.workspace_path(space_id), &entry_id).await?;
        self.record_committed_entry_revision(
            space_id,
            &entry_id,
            crate::mutation_audit::ENTRY_CREATED_ACTION,
        )
        .await;
        Ok(json!({
            "id": result["id"],
            "revision_id": result["revision_id"],
            "change_id": receipts.first().map(|receipt| receipt.command_id.clone()),
        }))
    }

    /// Publish one local Tool partial update with an exact Entry revision and
    /// Form coordinate. Existing values follow stable Field IDs across Form
    /// versions, matching the remote Tool API.
    #[allow(clippy::too_many_arguments)]
    pub async fn update_tool_entry_local(
        &self,
        space_id: &str,
        context: &ToolRunContext,
        entry_id: &str,
        form_id: FormId,
        form_version: u32,
        base_revision_id: &str,
        tags: Option<Vec<String>>,
        values: Vec<ToolFieldValue>,
        change_id: String,
        author: &str,
    ) -> Result<Value> {
        let access = self.local_tool_run_access(space_id, context, true).await?;
        if !access.allows(form_id, Some(entry_id), ToolAction::Read)
            || !access.allows(form_id, Some(entry_id), ToolAction::Update)
        {
            return Err(AppError::not_found(ErrorCode::EntryNotFound, "Entry not found").into());
        }
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let current = self.get_entry(space_id, entry_id).await?;
        let current_revision = current
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Entry revision is missing")?;
        if current_revision != base_revision_id {
            return Err(AppError::conflict(
                ErrorCode::RevisionConflict,
                "Entry changed after the Tool prepared this update",
            )
            .into());
        }
        let current_content = self
            .entry_revision(space_id, entry_id, current_revision)
            .await?;
        if entry_form_id_from_value(&current_content) != Some(form_id) {
            return Err(AppError::not_found(ErrorCode::EntryNotFound, "Entry not found").into());
        }
        let form = self.get_tool_form_local(space_id, context, form_id).await?;
        let current_version = form
            .get("version")
            .and_then(Value::as_u64)
            .and_then(|version| u32::try_from(version).ok())
            .context("Form version is invalid")?;
        if current_version != form_version {
            return Err(AppError::conflict(
                ErrorCode::RevisionConflict,
                "Form changed after the Tool prepared this update",
            )
            .into());
        }
        let old_names = tool_form_field_names(
            current_content
                .get("form_definition")
                .context("Entry Form is invalid")?,
        )?;
        let new_names = tool_form_field_names(&form)?;
        let current_values = current_content
            .get("fields")
            .and_then(Value::as_object)
            .context("Entry fields are invalid")?;
        let mut fields = BTreeMap::new();
        for (field_id, old_name) in old_names {
            if let (Some(new_name), Some(value)) =
                (new_names.get(&field_id), current_values.get(&old_name))
            {
                fields.insert(new_name.clone(), value.clone());
            }
        }
        for (name, value) in tool_values_by_name(&form, &values)? {
            fields.insert(name, value);
        }
        let extra_attributes = current_content
            .get("extra_attributes")
            .and_then(Value::as_object)
            .map(|values| {
                values
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let form_name = form
            .get("name")
            .and_then(Value::as_str)
            .context("Form name is invalid")?
            .to_owned();
        let response_change_id = change_id.clone();
        let change = local_tool_change(context, change_id, author)?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let result = entry::update_structured_entry_authorized_with_expected_form_and_change(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            Some(form_name),
            tags,
            fields,
            extra_attributes,
            Some(base_revision_id),
            author,
            &integrity,
            None,
            Some(entry::ExpectedFormCoordinate {
                form_id,
                form_version,
            }),
            Some(change),
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_revision(
            space_id,
            entry_id,
            crate::mutation_audit::ENTRY_UPDATED_ACTION,
        )
        .await;
        Ok(json!({
            "id": result["id"],
            "revision_id": result["revision_id"],
            "change_id": response_change_id,
        }))
    }

    pub async fn delete_entry(&self, space_id: &str, entry_id: &str, actor: &str) -> Result<()> {
        self.delete_entry_with_receipt(space_id, entry_id, actor)
            .await
            .map(|_| ())
    }

    pub async fn delete_entry_with_receipt(
        &self,
        space_id: &str,
        entry_id: &str,
        actor: &str,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let receipt = entry::delete_entry_with_change_receipt(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            actor,
            None,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_delete(space_id, entry_id).await;
        let mut result = json!({"deleted": true});
        if let Some(receipt) = receipt {
            result["change_id"] = json!(receipt.command_id);
            if let Some(revision_id) = receipt.committed_revision_ids.first() {
                result["revision_id"] = json!(revision_id.to_string());
            }
        }
        Ok(result)
    }

    pub async fn delete_entry_with_change(
        &self,
        space_id: &str,
        entry_id: &str,
        actor: &str,
        change: Option<ChangeCommand>,
    ) -> Result<()> {
        self.delete_entry_with_change_receipt(space_id, entry_id, actor, change)
            .await
            .map(|_| ())
    }

    pub async fn delete_entry_with_change_receipt(
        &self,
        space_id: &str,
        entry_id: &str,
        actor: &str,
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let receipt = entry::delete_entry_with_change_receipt(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            actor,
            change,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_delete(space_id, entry_id).await;
        let mut result = json!({"deleted": true});
        if let Some(receipt) = receipt {
            result["change_id"] = json!(receipt.command_id);
            if let Some(revision_id) = receipt.committed_revision_ids.first() {
                result["revision_id"] = json!(revision_id.to_string());
            }
        }
        Ok(result)
    }

    /// Operator-local authorized delete is intentionally absent: deletes
    /// with caller identity go through the principal-gated variants below,
    /// like creates and updates. The operator-local path above keeps `&[]`
    /// delivery attribution with the author fallback; the variants below
    /// deliver with the caller principals.
    pub async fn delete_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.delete_entry_authorized_for_principals_with_change(
            space_id,
            entry_id,
            author,
            principal_ids,
            None,
        )
        .await
    }

    /// Delete an Entry carrying an existing mutation/Change context (Change
    /// ID propagation and Run grouping). This is the delete counterpart to
    /// [`Self::create_entry_authorized_for_principals_with_change`]:
    /// admission, authorization (`Delete` on the Entry resource), and audit
    /// are identical, and the `change` is forwarded to the same shared
    /// entry boundary the operator-local path uses (no separate mutation
    /// implementation).
    ///
    /// Deletes always append a tombstone revision: history is append-only, so
    /// a delete never removes evidence and reconcile still converges
    /// `entry.deleted`.
    pub async fn delete_entry_authorized_for_principals_with_change(
        &self,
        space_id: &str,
        entry_id: &str,
        author: &str,
        principal_ids: &[Uuid],
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        self.delete_entry_authorized_for_principals_with_change_receipt(
            space_id,
            entry_id,
            author,
            principal_ids,
            change,
        )
        .await
    }

    pub async fn delete_entry_authorized_for_principals_with_change_receipt(
        &self,
        space_id: &str,
        entry_id: &str,
        author: &str,
        principal_ids: &[Uuid],
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let authorization_lease = {
            let (state, lease) = Authorizer::new(self.operator.clone())
                .acquire_state_lease(space_id)
                .await?;
            self.require_action_for_principals_in_state(
                &state,
                entry_id,
                ResourceKind::Entry,
                Action::Delete,
                principal_ids,
            )?;
            lease
        };
        authorization_lease.prepare_mutation().await?;
        crate::authorization::with_authorization_write_fence(
            authorization_lease.write_fence(),
            self.delete_entry_with_change_receipt_for_principals(
                space_id, entry_id, author, change,
            ),
        )
        .await
    }

    /// Principal-threaded delete for adapter-authorized callers only.
    ///
    /// Performs admission, identifier validation, the shared entry delete,
    /// and audit delivery attributed to `principal_ids` — but no
    /// authorization check and no lease acquisition. The batch Remove arm
    /// uses this because Delete on the exact Entry was already established
    /// by the request adapter, which may hold the (non-reentrant)
    /// authorization lease across the call. Direct callers must use
    /// [`Self::delete_entry_authorized_for_principals_with_change_receipt`].
    ///
    /// Crate-internal: every direct caller is inside this service module, so
    /// the boundary stays `pub(crate)` instead of growing a public
    /// authorization-bypassing surface.
    pub(crate) async fn delete_entry_with_change_receipt_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        author: &str,
        change: Option<ChangeCommand>,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let receipt = entry::delete_entry_with_change_receipt(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            author,
            change,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        self.record_committed_entry_delete(space_id, entry_id).await;
        let mut result = json!({"deleted": true});
        if let Some(receipt) = receipt {
            result["change_id"] = json!(receipt.command_id);
            if let Some(revision_id) = receipt.committed_revision_ids.first() {
                result["revision_id"] = json!(revision_id.to_string());
            }
        }
        Ok(result)
    }

    pub async fn entry_history(&self, space_id: &str, entry_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        entry::get_entry_history(&self.operator, &self.workspace_path(space_id), entry_id).await
    }

    pub async fn entry_history_page(
        &self,
        space_id: &str,
        entry_id: &str,
        limit: usize,
        offset: usize,
    ) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        entry::get_entry_history_paged(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            limit,
            offset,
        )
        .await
    }

    pub async fn entry_history_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.entry_history_authorized_for_principals_page(
            space_id,
            entry_id,
            principal_ids,
            usize::MAX,
            0,
        )
        .await
    }

    pub async fn entry_history_authorized_for_principals_page(
        &self,
        space_id: &str,
        entry_id: &str,
        principal_ids: &[Uuid],
        limit: usize,
        offset: usize,
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let scopes = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                let mut history = entry::get_entry_history_authorized_paged(
                    &self.operator,
                    &self.workspace_path(space_id),
                    entry_id,
                    &scopes,
                    limit,
                    offset,
                )
                .await?;
                history["access_policy_history"] = serde_json::to_value(
                    state
                        .policy_history
                        .get(
                            &ResourceRef {
                                kind: ResourceKind::Entry,
                                id: entry_id.to_string(),
                                parent: None,
                            }
                            .key(),
                        )
                        .cloned()
                        .unwrap_or_default(),
                )?;
                Ok(history)
            })
            .await
    }

    // Save preflight holds the authorization lease across publication; keep that large future off adapter and test worker stacks.

    pub async fn entry_history_at_pin(
        &self,
        space_id: &str,
        entry_id: &str,
        pin_name: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        self.entry_history_at_pin_page(space_id, entry_id, pin_name, principal_ids, usize::MAX, 0)
            .await
    }

    pub async fn entry_history_at_pin_page(
        &self,
        space_id: &str,
        entry_id: &str,
        pin_name: &str,
        principal_ids: &[Uuid],
        limit: usize,
        offset: usize,
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let publication = self.load_named_pin(space_id, pin_name).await?;
                let scopes = self
                    .checkpoint_form_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                let mut history = entry::get_entry_history_at_publication_paged(
                    &self.operator,
                    &self.workspace_path(space_id),
                    entry_id,
                    &publication,
                    scopes.as_ref(),
                    limit,
                    offset,
                )
                .await
                .map_err(map_checkpoint_error)?;
                history["access_policy_history"] = serde_json::to_value(
                    state
                        .policy_history
                        .get(
                            &ResourceRef {
                                kind: ResourceKind::Entry,
                                id: entry_id.to_string(),
                                parent: None,
                            }
                            .key(),
                        )
                        .cloned()
                        .unwrap_or_default(),
                )?;
                Ok(history)
            })
            .await
    }

    pub async fn entry_revision(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
    ) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        Ok(serde_json::to_value(
            entry::get_entry_revision_content(
                &self.operator,
                &self.workspace_path(space_id),
                entry_id,
                revision_id,
            )
            .await?,
        )?)
    }

    /// Read the typed before/after evidence for one Entry revision belonging
    /// to a committed Change. The requested identity is intersected with the
    /// current provider-side Entry ACL before historical rows are decoded.
    pub async fn change_affected_entry_authorized_for_principals(
        &self,
        space_id: &str,
        change_id: &str,
        entry_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.change_affected_entry_inner(space_id, change_id, entry_id, Some(principal_ids))
            .await
    }

    /// Get one affected Entry's typed before/after evidence for a trusted
    /// local core caller.
    pub async fn change_affected_entry(
        &self,
        space_id: &str,
        change_id: &str,
        entry_id: &str,
    ) -> Result<Value> {
        self.change_affected_entry_inner(space_id, change_id, entry_id, None)
            .await
    }

    async fn change_affected_entry_inner(
        &self,
        space_id: &str,
        change_id: &str,
        entry_id: &str,
        principal_ids: Option<&[Uuid]>,
    ) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        if change_id.trim().is_empty() || change_id.len() > 128 {
            return Err(
                AppError::invalid_input(ErrorCode::InvalidInput, "change_id is invalid").into(),
            );
        }
        let entry_uuid = Uuid::parse_str(entry_id)
            .map(EntryId::from_uuid)
            .map_err(|_| {
                AppError::invalid_input(ErrorCode::InvalidInput, "entry_id must be a UUID")
            })?;
        let authorizer = Authorizer::new(self.operator.clone());
        let read_target = |state: Option<AuthorizationState>| async move {
            let workspace =
                iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id))
                    .await?;
            let scopes = if let Some(principal_ids) = principal_ids {
                let state = state.ok_or_else(|| anyhow!("authorization state is missing"))?;
                self.authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?
            } else {
                workspace
                    .list_forms_bounded(
                        MAX_AUTHORIZED_SCOPE_FORMS,
                        MAX_AUTHORIZED_SCOPE_FORM_DEFINITION_BYTES,
                    )
                    .await?
                    .into_iter()
                    .map(|form| (form.name.to_ascii_lowercase(), EntryScope::AllCurrent))
                    .collect()
            };
            let publication = workspace.current_publication().await?;
            let forms = workspace.forms_at_publication(&publication).await?;
            let target_scope = EntryScope::Only(BTreeSet::from([entry_uuid]));

            for form in forms {
                let Some(authorized_scope) = scopes.get(&form.name.to_ascii_lowercase()) else {
                    continue;
                };
                let entry_is_readable = match authorized_scope {
                    EntryScope::AllCurrent => true,
                    EntryScope::Only(entry_ids) => entry_ids.contains(&entry_uuid),
                    EntryScope::AllExcept(entry_ids) => !entry_ids.contains(&entry_uuid),
                };
                if !entry_is_readable {
                    continue;
                }
                let revisions = workspace
                    .read_revision_view_at_publication_with_scope(
                        &publication,
                        form.id,
                        target_scope.clone(),
                        RevisionView::All,
                    )
                    .await?;
                let matching = revisions
                    .iter()
                    .filter(|revision| revision.change_id == change_id)
                    .collect::<Vec<_>>();
                if matching.is_empty() {
                    continue;
                }
                if matching.len() != 1 {
                    bail!("Change has conflicting target revisions for one Entry");
                }
                let after = matching[0];
                let before = after.parent_revision_id.and_then(|parent_id| {
                    revisions
                        .iter()
                        .find(|revision| revision.revision_id == parent_id)
                });
                if after.parent_revision_id.is_some() && before.is_none() {
                    bail!("Change target is missing its committed parent revision");
                }
                let form_history = workspace
                    .form_history_at_publication(&publication, form.id)
                    .await?
                    .into_iter()
                    .map(|form| (form.version.get(), form))
                    .collect::<BTreeMap<_, _>>();
                let after_form = form_history
                    .get(&after.form_version.get())
                    .ok_or_else(|| anyhow!("Change target Form version is missing from history"))?;
                let before_form = before
                    .map(|revision| {
                        form_history
                            .get(&revision.form_version.get())
                            .ok_or_else(|| {
                                anyhow!("Change parent Form version is missing from history")
                            })
                    })
                    .transpose()?;
                let evidence = diff_entry_change(before, after, before_form, after_form)
                    .map_err(|error| anyhow!(error.to_string()))?;
                return Ok(json!({ "change_id": change_id, "target": evidence }));
            }

            Err(AppError::not_found(
                ErrorCode::EntryNotFound,
                format!("Entry not found: {entry_id}"),
            )
            .into())
        };
        if principal_ids.is_some() {
            authorizer
                .with_state_lock(space_id, |state| read_target(Some(state)))
                .await
        } else {
            read_target(None).await
        }
    }

    pub async fn entry_revision_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                self.entry_revision_authorized_in_state(
                    space_id,
                    entry_id,
                    revision_id,
                    principal_ids,
                    &state,
                )
                .await
            })
            .await
    }

    async fn entry_revision_authorized_in_state(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        principal_ids: &[Uuid],
        state: &AuthorizationState,
    ) -> Result<Value> {
        let scopes = self
            .authorized_form_entry_scopes_for_state(space_id, state, principal_ids)
            .await?;
        let mut visible = false;
        for form_name in
            entry::list_form_names(&self.operator, &self.workspace_path(space_id)).await?
        {
            let Some(scope) = scopes.get(&form_name.to_ascii_lowercase()) else {
                continue;
            };
            if entry::read_entry_row_authorized(
                &self.operator,
                &self.workspace_path(space_id),
                &form_name,
                entry_id,
                scope,
            )
            .await
            .is_ok()
            {
                visible = true;
                break;
            }
        }
        if !visible {
            return Err(AppError::not_found(
                ErrorCode::EntryNotFound,
                format!("Entry not found: {entry_id}"),
            )
            .into());
        }
        let mut revision = serde_json::to_value(
            entry::get_entry_revision_content(
                &self.operator,
                &self.workspace_path(space_id),
                entry_id,
                revision_id,
            )
            .await?,
        )?;
        revision["access_policy_history"] = serde_json::to_value(
            state
                .policy_history
                .get(
                    &ResourceRef {
                        kind: ResourceKind::Entry,
                        id: entry_id.to_string(),
                        parent: None,
                    }
                    .key(),
                )
                .cloned()
                .unwrap_or_default(),
        )?;
        Ok(revision)
    }

    pub async fn entry_revision_at_pin(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        pin_name: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let publication = self.load_named_pin(space_id, pin_name).await?;
                let scopes = self
                    .checkpoint_form_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                let mut revision = entry::get_entry_revision_at_publication(
                    &self.operator,
                    &self.workspace_path(space_id),
                    entry_id,
                    revision_id,
                    &publication,
                    scopes.as_ref(),
                )
                .await
                .map_err(map_checkpoint_error)?;
                revision["access_policy_history"] = serde_json::to_value(
                    state
                        .policy_history
                        .get(
                            &ResourceRef {
                                kind: ResourceKind::Entry,
                                id: entry_id.to_string(),
                                parent: None,
                            }
                            .key(),
                        )
                        .cloned()
                        .unwrap_or_default(),
                )?;
                Ok(revision)
            })
            .await
    }

    pub async fn restore_entry(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        author: &str,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let result = entry::restore_entry(
            &self.operator,
            &self.workspace_path(space_id),
            entry_id,
            revision_id,
            author,
            &integrity,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        Ok(result)
    }

    pub async fn restore_entry_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        let (state, authorization_lease) = if principal_ids.is_empty() {
            (None, None)
        } else {
            let (state, lease) = Authorizer::new(self.operator.clone())
                .acquire_state_lease(space_id)
                .await?;
            self.require_action_for_principals_in_state(
                &state,
                entry_id,
                ResourceKind::Entry,
                Action::Update,
                principal_ids,
            )?;
            (Some(state), Some(lease))
        };
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let workspace = self.workspace_path(space_id);
        let scopes = if principal_ids.is_empty() {
            None
        } else {
            Some(
                self.authorized_form_entry_scopes_for_state(
                    space_id,
                    state.as_ref().expect("authorized state is present"),
                    principal_ids,
                )
                .await?,
            )
        };
        let restore = entry::restore_entry_authorized(
            &self.operator,
            &workspace,
            entry_id,
            revision_id,
            author,
            &integrity,
            scopes.as_ref(),
        );
        let result = if let Some(lease) = authorization_lease.as_ref() {
            lease.prepare_mutation().await?;
            crate::authorization::with_authorization_write_fence(lease.write_fence(), restore)
                .await?
        } else {
            restore.await?
        };
        self.schedule_asset_text_refresh(space_id);
        Ok(result)
    }

    pub async fn restore_entry_from_pin_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        revision_id: &str,
        pin_name: &str,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_revision_id(revision_id))?;
        let (state, authorization_lease) = {
            let (state, lease) = Authorizer::new(self.operator.clone())
                .acquire_state_lease(space_id)
                .await?;
            self.require_action_for_principals_in_state(
                &state,
                entry_id,
                ResourceKind::Entry,
                Action::Update,
                principal_ids,
            )?;
            (state, lease)
        };
        let publication = self.load_named_pin(space_id, pin_name).await?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let scopes = self
            .checkpoint_form_scopes_for_state(space_id, &state, principal_ids)
            .await?;
        authorization_lease.prepare_mutation().await?;
        let result = crate::authorization::with_authorization_write_fence(
            authorization_lease.write_fence(),
            entry::restore_entry_from_publication_authorized(
                &self.operator,
                &self.workspace_path(space_id),
                entry_id,
                revision_id,
                &publication,
                author,
                &integrity,
                scopes.as_ref(),
            ),
        )
        .await
        .map_err(map_checkpoint_error)?;
        self.schedule_asset_text_refresh(space_id);
        Ok(result)
    }

    pub async fn entry_at_pin_authorized_for_principals(
        &self,
        space_id: &str,
        entry_id: &str,
        pin_name: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_entry_id(entry_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let publication = self.load_named_pin(space_id, pin_name).await?;
                let scopes = self
                    .checkpoint_form_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                entry::get_entry_at_publication(
                    &self.operator,
                    &self.workspace_path(space_id),
                    entry_id,
                    &publication,
                    scopes.as_ref(),
                )
                .await
                .map_err(map_checkpoint_error)
            })
            .await
    }

    pub async fn diff_pins_authorized_for_principals(
        &self,
        space_id: &str,
        from_name: &str,
        to_name: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        let mut diff = authorizer
            .with_state_lock(space_id, |state| async move {
                let from = self.load_named_pin(space_id, from_name).await?;
                let to = self.load_named_pin(space_id, to_name).await?;
                let scopes = self
                    .checkpoint_form_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                let workspace =
                    iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id))
                        .await?;
                let diff = workspace
                    .diff_publications_with_scopes(&from, &to, scopes.as_ref())
                    .await
                    .map_err(map_checkpoint_error)?;
                Ok::<Value, anyhow::Error>(serde_json::to_value(diff)?)
            })
            .await?;
        project_pin_diff_entry_ids(&mut diff);
        Ok(diff)
    }

    /// Compares two named Pins as the local operator with full visibility.
    ///
    /// Both Pins are named explicitly: no implicit latest/current revision is
    /// ever selected. Read-only; Entry history is untouched.
    pub async fn diff_pins(&self, space_id: &str, from_name: &str, to_name: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let from = self.load_named_pin(space_id, from_name).await?;
        let to = self.load_named_pin(space_id, to_name).await?;
        let mut diff = serde_json::to_value(
            workspace
                .diff_publications(&from, &to)
                .await
                .map_err(map_checkpoint_error)?,
        )?;
        project_pin_diff_entry_ids(&mut diff);
        Ok(diff)
    }

    async fn load_named_pin(&self, space_id: &str, pin_name: &str) -> Result<PublicationRef> {
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        workspace
            .resolve_pin(pin_name)
            .await
            .map_err(map_checkpoint_error)
    }

    async fn checkpoint_form_scopes_for_state(
        &self,
        space_id: &str,
        state: &AuthorizationState,
        principal_ids: &[Uuid],
    ) -> Result<Option<BTreeMap<FormId, EntryScope>>> {
        require_nonempty_authorized_principals(principal_ids)?;
        let scopes = self
            .authorized_form_entry_scopes_for_state(space_id, state, principal_ids)
            .await?;
        let saved_sql_scope = Self::saved_sql_entry_scope_for_state(state, principal_ids)?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let form_scopes = workspace
            .list_forms()
            .await?
            .into_iter()
            .filter_map(|form| {
                let scope = if form.name.eq_ignore_ascii_case("SQL") {
                    saved_sql_scope.clone()
                } else {
                    scopes.get(&form.name.to_ascii_lowercase()).cloned()?
                };
                scopes
                    .get(&form.name.to_ascii_lowercase())
                    .map(|_| (form.id, scope))
            })
            .collect();
        Ok(Some(form_scopes))
    }

    fn require_action_for_principals_in_state(
        &self,
        state: &AuthorizationState,
        entry_id: &str,
        resource_kind: ResourceKind,
        action: Action,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        require_nonempty_authorized_principals(principal_ids)?;
        let resource = ResourceRef {
            kind: resource_kind,
            id: entry_id.to_string(),
            parent: None,
        };
        for principal_id in principal_ids {
            if !effective_actions_for_state(state, *principal_id, Some(&resource))?
                .contains(&action)
            {
                return Err(
                    AppError::forbidden("resource is not authorized for this action").into(),
                );
            }
        }
        Ok(())
    }

    pub async fn require_resource_action(
        &self,
        space_id: &str,
        principal_id: Uuid,
        action: Action,
        kind: ResourceKind,
        resource_id: &str,
        parent: Option<ResourceRef>,
    ) -> Result<()> {
        Authorizer::new(self.operator.clone())
            .require(
                space_id,
                principal_id,
                action,
                Some(&ResourceRef {
                    kind,
                    id: resource_id.to_string(),
                    parent: parent.map(Box::new),
                }),
            )
            .await
    }

    pub async fn get_access_policy_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        resource: ResourceRef,
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                for principal_id in principal_ids {
                    if !effective_actions_for_state(&state, *principal_id, Some(&resource))?
                        .contains(&Action::Read)
                    {
                        return Err(AppError::forbidden("resource is not authorized").into());
                    }
                }
                serde_json::to_value(state.policies.get(&resource.key())).map_err(Into::into)
            })
            .await
    }

    /// The only scope accepted by reference/existence checks. It is derived
    /// from the caller's authorization state before a closed DataFusion
    /// context is built; an omitted Form is not an all-rows fallback.
    pub async fn authorized_form_entry_scopes(
        &self,
        space_id: &str,
        principal_id: Uuid,
    ) -> Result<BTreeMap<String, EntryScope>> {
        self.authorized_form_entry_scopes_for_principals(space_id, &[principal_id])
            .await
    }

    /// Derives the provider-side Entry scope from one authorization snapshot.
    /// Entry policies are sparse: Space read is inherited by every current
    /// Entry unless a policy removes it, so the closed query context can use
    /// `AllExcept` without listing or scanning Entry rows in Rust.
    pub async fn authorized_form_entry_scopes_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<BTreeMap<String, EntryScope>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        Authorizer::new(self.operator.clone())
            .with_state_lock(space_id, |state| async move {
                self.authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await
            })
            .await
    }

    async fn authorized_form_entry_scopes_for_state(
        &self,
        space_id: &str,
        state: &AuthorizationState,
        principal_ids: &[Uuid],
    ) -> Result<BTreeMap<String, EntryScope>> {
        require_nonempty_authorized_principals(principal_ids)?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(state, *principal_id, None)?.contains(&Action::Read) {
                return Ok(BTreeMap::new());
            }
        }
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let readable_forms = workspace
            .list_forms_bounded(
                MAX_AUTHORIZED_SCOPE_FORMS,
                MAX_AUTHORIZED_SCOPE_FORM_DEFINITION_BYTES,
            )
            .await?
            .into_iter()
            .collect::<Vec<_>>();
        Self::authorized_form_entry_scopes_for_forms(state, principal_ids, readable_forms)
    }

    fn authorized_form_entry_scopes_for_forms(
        state: &AuthorizationState,
        principal_ids: &[Uuid],
        forms: Vec<FormDefinition>,
    ) -> Result<BTreeMap<String, EntryScope>> {
        let readable_forms = forms
            .into_iter()
            .filter(|form| {
                let resource = ResourceRef {
                    kind: ResourceKind::Form,
                    id: form.name.clone(),
                    parent: None,
                };
                principal_ids.iter().all(|principal_id| {
                    effective_actions_for_state(state, *principal_id, Some(&resource))
                        .map(|actions| actions.contains(&Action::Read))
                        .unwrap_or(false)
                })
            })
            .collect::<Vec<_>>();
        let mut denied_entry_ids = BTreeSet::new();
        for resource_key in state.policies.keys() {
            let Some(entry_id) = resource_key.strip_prefix("entry:") else {
                continue;
            };
            let resource = ResourceRef {
                kind: ResourceKind::Entry,
                id: entry_id.to_string(),
                parent: None,
            };
            let mut readable_by_every_principal = true;
            for principal_id in principal_ids {
                if !effective_actions_for_state(state, *principal_id, Some(&resource))?
                    .contains(&Action::Read)
                {
                    readable_by_every_principal = false;
                    break;
                }
            }
            if !readable_by_every_principal {
                denied_entry_ids.insert(
                    Uuid::parse_str(entry_id)
                        .unwrap_or_else(|_| Uuid::new_v5(&Uuid::NAMESPACE_URL, entry_id.as_bytes()))
                        .into(),
                );
            }
        }
        let entry_scope = if denied_entry_ids.is_empty() {
            EntryScope::AllCurrent
        } else {
            EntryScope::AllExcept(denied_entry_ids)
        };
        Ok(readable_forms
            .into_iter()
            .map(|form| (form.name.to_ascii_lowercase(), entry_scope.clone()))
            .collect())
    }

    /// Derives the Saved SQL resource ACL as a provider-side Entry scope from
    /// one loaded authorization snapshot.
    pub async fn authorized_saved_sql_entry_scope_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<EntryScope> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        Authorizer::new(self.operator.clone())
            .with_state_lock(space_id, |state| async move {
                Self::saved_sql_entry_scope_for_state(&state, principal_ids)
            })
            .await
    }

    pub(crate) fn saved_sql_entry_scope_for_state(
        state: &AuthorizationState,
        principal_ids: &[Uuid],
    ) -> Result<EntryScope> {
        require_nonempty_authorized_principals(principal_ids)?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(state, *principal_id, None)?.contains(&Action::Read) {
                return Ok(EntryScope::Only(BTreeSet::new()));
            }
        }
        let mut denied_entry_ids = BTreeSet::new();
        for resource_key in state.policies.keys() {
            let Some(sql_id) = resource_key.strip_prefix("saved_sql:") else {
                continue;
            };
            let resource = ResourceRef {
                kind: ResourceKind::SavedSql,
                id: sql_id.to_string(),
                parent: None,
            };
            let readable_by_every_principal = principal_ids.iter().all(|principal_id| {
                effective_actions_for_state(state, *principal_id, Some(&resource))
                    .map(|actions| actions.contains(&Action::Read))
                    .unwrap_or(false)
            });
            if !readable_by_every_principal {
                denied_entry_ids.insert(
                    Uuid::parse_str(sql_id)
                        .unwrap_or_else(|_| Uuid::new_v5(&Uuid::NAMESPACE_URL, sql_id.as_bytes()))
                        .into(),
                );
            }
        }
        Ok(EntryScope::AllExcept(denied_entry_ids))
    }

    pub async fn list_entries_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        limit: usize,
        offset: usize,
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let scopes = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                entry::list_entries_with_scopes(
                    &self.operator,
                    &self.workspace_path(space_id),
                    &scopes,
                    limit,
                    offset,
                )
                .await
            })
            .await
    }

    pub async fn list_entries_authorized(
        &self,
        space_id: &str,
        principal_id: Uuid,
    ) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let scopes = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, &[principal_id])
                    .await?;
                entry::list_entries_with_scopes(
                    &self.operator,
                    &self.workspace_path(space_id),
                    &scopes,
                    crate::MAX_NORMAL_READ_ROWS,
                    0,
                )
                .await
            })
            .await
    }

    pub async fn filter_json_resources_authorized(
        &self,
        space_id: &str,
        principal_id: Uuid,
        kind: ResourceKind,
        id_field: &str,
        values: Vec<Value>,
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(&[principal_id])?;
        self.validate_complete_space(space_id).await?;
        Authorizer::new(self.operator.clone())
            .with_state_lock(space_id, |state| async move {
                Self::filter_json_resources_for_state(&state, principal_id, kind, id_field, values)
            })
            .await
    }

    fn filter_json_resources_for_state(
        state: &AuthorizationState,
        principal_id: Uuid,
        kind: ResourceKind,
        id_field: &str,
        values: Vec<Value>,
    ) -> Result<Vec<Value>> {
        let mut resources = Vec::new();
        for value in &values {
            let Some(id) = value.get(id_field).and_then(Value::as_str) else {
                continue;
            };
            resources.push(ResourceRef {
                kind: kind.clone(),
                id: id.to_string(),
                parent: None,
            });
        }
        let mut allowed = BTreeSet::new();
        for resource in resources {
            if effective_actions_for_state(state, principal_id, Some(&resource))?
                .contains(&Action::Read)
            {
                allowed.insert(resource.id);
            }
        }
        Ok(values
            .into_iter()
            .filter(|value| {
                value
                    .get(id_field)
                    .and_then(Value::as_str)
                    .is_some_and(|id| allowed.contains(id))
            })
            .collect())
    }

    pub async fn filter_json_resources_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        kind: ResourceKind,
        id_field: &str,
        values: Vec<Value>,
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        Authorizer::new(self.operator.clone())
            .with_state_lock(space_id, |state| async move {
                let mut filtered = values;
                for principal_id in principal_ids {
                    filtered = Self::filter_json_resources_for_state(
                        &state,
                        *principal_id,
                        kind.clone(),
                        id_field,
                        filtered,
                    )?;
                }
                Ok(filtered)
            })
            .await
    }

    /// Executes the canonical EntryQuery for an operator-local Space.
    ///
    /// Operator-local Spaces intentionally have no application principal. The
    /// local CLI is the trusted operator boundary, but it still uses the same
    /// immutable-publication, DataFusion, projection, and signed keyset
    /// execution path as the authorized server query. No query state or read
    /// metadata is written to the Space.
    pub async fn query_entry_page(
        &self,
        space_id: &str,
        request: EntryPageRequest,
    ) -> Result<EntryPage> {
        const LOCAL_AUTHORIZATION_FINGERPRINT: &str = "local-operator";

        request.validate().map_err(entry_query_contract_error)?;
        self.validate_complete_space(space_id).await?;
        let query_fingerprint = request
            .query
            .fingerprint()
            .map_err(entry_query_contract_error)?;
        let authorization_fingerprint = tool_scope_authorization_fingerprint(
            LOCAL_AUTHORIZATION_FINGERPRINT.to_owned(),
            request.tool_access.as_ref(),
        )?;
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let cursor = request
            .after
            .as_deref()
            .map(|token| {
                EntryCursor::decode(token, &signing_key).map_err(entry_cursor_contract_error)
            })
            .transpose()?;
        let space_uid = self.space_uid(space_id).await?;
        if let Some(cursor) = &cursor {
            if cursor.space_id.as_uuid() != space_uid {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Entry cursor belongs to another Space",
                )
                .into());
            }
            if cursor.query_fingerprint != query_fingerprint {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Entry query does not match the continuation",
                )
                .into());
            }
            if cursor.authorization_fingerprint != authorization_fingerprint {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Entry cursor belongs to another authorization boundary",
                )
                .into());
            }
        }

        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = cursor
            .as_ref()
            .map(|cursor| cursor.publication.clone())
            .unwrap_or(workspace.current_publication().await?);
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes = forms
            .iter()
            .map(|form| {
                let scope = apply_tool_read_scope(
                    Some(&EntryScope::AllCurrent),
                    request.tool_access.as_ref(),
                    form.id,
                );
                (sql_relation_name(form.id), scope)
            })
            .collect::<BTreeMap<_, _>>();
        self.execute_entry_page_at_checkpoint(
            space_id,
            &request,
            checkpoint,
            &forms,
            &relation_scopes,
            cursor.as_ref(),
            space_uid,
            publication,
            query_fingerprint,
            authorization_fingerprint,
            &signing_key,
        )
        .await
    }

    /// Executes one canonical EntryQuery page against a fixed publication.
    /// The continuation is client-held and signed; no query state is written
    /// to the Space. Authorization is rebuilt for every request, including
    /// continuation requests.
    pub async fn query_entry_page_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: EntryPageRequest,
    ) -> Result<EntryPage> {
        request.validate().map_err(entry_query_contract_error)?;
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let query_fingerprint = request
            .query
            .fingerprint()
            .map_err(entry_query_contract_error)?;
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let cursor = request
            .after
            .as_deref()
            .map(|token| {
                EntryCursor::decode(token, &signing_key).map_err(entry_cursor_contract_error)
            })
            .transpose()?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Read) {
                return Err(
                    AppError::forbidden("principal is not authorized to read this Space").into(),
                );
            }
        }
        let authorization_fingerprint = tool_scope_authorization_fingerprint(
            sql_query_authorization_fingerprint(&state, principal_ids)?,
            request.tool_access.as_ref(),
        )?;
        let space_uid = state.space_uid;
        if let Some(cursor) = &cursor {
            if cursor.space_id.as_uuid() != space_uid {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Entry cursor belongs to another Space",
                )
                .into());
            }
            if cursor.query_fingerprint != query_fingerprint {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    "Entry query does not match the continuation",
                )
                .into());
            }
            cursor
                .authorize(&authorization_fingerprint)
                .map_err(entry_cursor_contract_error)?;
        }
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = cursor
            .as_ref()
            .map(|cursor| cursor.publication.clone())
            .unwrap_or(workspace.current_publication().await?);
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let named_scopes =
            Self::authorized_form_entry_scopes_for_forms(&state, principal_ids, forms.clone())?;
        let relation_scopes = forms
            .iter()
            .map(|form| {
                let acl_scope = named_scopes.get(&form.name.to_ascii_lowercase());
                let scope = apply_tool_read_scope(acl_scope, request.tool_access.as_ref(), form.id);
                (sql_relation_name(form.id), scope)
            })
            .collect::<BTreeMap<_, _>>();
        self.execute_entry_page_at_checkpoint(
            space_id,
            &request,
            checkpoint,
            &forms,
            &relation_scopes,
            cursor.as_ref(),
            space_uid,
            publication,
            query_fingerprint,
            authorization_fingerprint,
            &signing_key,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_entry_page_at_checkpoint(
        &self,
        space_id: &str,
        request: &EntryPageRequest,
        checkpoint: SpaceCheckpoint,
        forms: &[FormDefinition],
        relation_scopes: &BTreeMap<String, EntryScope>,
        cursor: Option<&EntryCursor>,
        space_uid: Uuid,
        publication: PublicationRef,
        query_fingerprint: String,
        authorization_fingerprint: String,
        signing_key: &[u8],
    ) -> Result<EntryPage> {
        let (rows, has_more) = index::query_entry_page_at_checkpoint(
            &self.operator,
            &self.workspace_path(space_id),
            checkpoint,
            forms,
            relation_scopes,
            &request.query,
            &request.projection,
            cursor,
            request.limit,
        )
        .await?;
        let results = rows
            .iter()
            .map(|row| canonical_entry_result(row, &request.projection, forms))
            .collect::<Result<Vec<_>>>()?;
        let next = if has_more {
            let last = rows
                .last()
                .context("Entry query reported more rows without a page row")?;
            let cursor = EntryCursor::new(
                space_uid.into(),
                publication,
                query_fingerprint,
                authorization_fingerprint,
                last.candidate.sort_values.clone(),
                matches!(&request.query.scope, EntryQueryScope::All)
                    .then_some(last.candidate.form_id),
                parse_entry_id(&last.candidate.stable_id)?,
            )
            .map_err(entry_cursor_contract_error)?;
            Some(
                cursor
                    .encode(signing_key)
                    .map_err(entry_cursor_contract_error)?,
            )
        } else {
            None
        };
        Ok(EntryPage {
            rows: results,
            has_more,
            next,
        })
    }

    /// Counts the current authorized Entry set independently from page
    /// execution. Count requests always start from a fresh publication.
    pub async fn count_entries_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: EntryCountRequest,
    ) -> Result<EntryCount> {
        request.validate().map_err(entry_query_contract_error)?;
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Read) {
                return Err(
                    AppError::forbidden("principal is not authorized to read this Space").into(),
                );
            }
        }
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let named_scopes =
            Self::authorized_form_entry_scopes_for_forms(&state, principal_ids, forms.clone())?;
        let relation_scopes = forms
            .iter()
            .filter_map(|form| {
                named_scopes
                    .get(&form.name.to_ascii_lowercase())
                    .cloned()
                    .map(|scope| (sql_relation_name(form.id), scope))
            })
            .collect::<BTreeMap<_, _>>();
        let count = index::count_entries_at_checkpoint(
            &self.operator,
            &self.workspace_path(space_id),
            checkpoint,
            &forms,
            &relation_scopes,
            &request.query,
        )
        .await?;
        Ok(EntryCount { count })
    }

    /// Plans one stateless, read-only SQL request for the trusted local
    /// operator boundary without materializing result rows.
    pub async fn plan_sql(
        &self,
        space_id: &str,
        request: SqlQueryPlanRequest,
    ) -> Result<SqlQueryPlan> {
        request.validate().map_err(sql_query_contract_error)?;
        let query_request = SqlQueryRequest {
            sql: request.sql,
            parameters: request.parameters,
            parameter_types: request.parameter_types,
            include_exact_integer_values: false,
            limit: 1,
            continuation: None,
            saved_sql: request.saved_sql,
            binding_base: request.binding_base,
            form_binding_guards: request.form_binding_guards,
        };
        let prepared =
            sql_execution::prepare_sql_request(self, space_id, &query_request, None).await?;

        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes = sql_execution::all_current_relation_scopes(&forms);
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        let result_schema = index::plan_sql_query_authorized_by_form_at_checkpoint_stateless(
            &self.operator,
            &self.workspace_path(space_id),
            &execution_sql,
            &relation_scopes,
            prepared.parameters,
            forms,
            checkpoint,
        )
        .await?;

        Ok(SqlQueryPlan { result_schema })
    }

    /// Executes one stateless, read-only SQL page for the trusted local
    /// operator boundary. The publication is fixed by the first request and
    /// carried by an opaque continuation; no query state is written.
    pub async fn query_sql(
        &self,
        space_id: &str,
        request: SqlQueryRequest,
    ) -> Result<SqlQueryPage> {
        const LOCAL_AUTHORIZATION_FINGERPRINT: &str = "local-operator";

        request.validate().map_err(sql_query_contract_error)?;
        let mut prepared =
            sql_execution::prepare_sql_request(self, space_id, &request, None).await?;
        self.validate_complete_space(space_id).await?;
        let signing_key = self.sql_query_signing_key(space_id).await?;
        let continuation = request
            .continuation
            .as_deref()
            .map(|value| {
                SqlContinuation::decode(value, &signing_key).map_err(sql_query_contract_error)
            })
            .transpose()?;
        let (sql_fingerprint, parameter_fingerprint) =
            sql_execution::page_continuation_fingerprints(&request, &prepared)?;
        let space_uid = self.space_uid(space_id).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let (publication, offset) = match continuation {
            Some(cursor) => {
                sql_execution::validate_page_continuation_identity(
                    &cursor,
                    space_uid,
                    &request,
                    &prepared,
                    &sql_fingerprint,
                    &parameter_fingerprint,
                )?;
                cursor
                    .authorize(LOCAL_AUTHORIZATION_FINGERPRINT)
                    .map_err(sql_query_contract_error)?;
                let publication = cursor.publication.clone();
                workspace.resolve_publication(&publication).await?;
                (publication, cursor.offset)
            }
            None => (workspace.current_publication().await?, 0),
        };
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes = sql_execution::all_current_relation_scopes(&forms);
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        let fetch_limit = request
            .limit
            .checked_add(1)
            .ok_or_else(|| anyhow!("SQL query page limit overflows"))?;
        let parameters = std::mem::take(&mut prepared.parameters);
        let (columns, result_schema, rows, exact_integer_rows, has_order) =
            index::execute_sql_query_authorized_by_form_page_at_checkpoint_stateless(
                &self.operator,
                &self.workspace_path(space_id),
                &execution_sql,
                &relation_scopes,
                parameters,
                request.include_exact_integer_values,
                offset,
                fetch_limit,
                forms,
                checkpoint,
            )
            .await?;
        let page = sql_execution::finish_sql_page(
            rows,
            exact_integer_rows,
            request.limit,
            offset,
            has_order,
        )?;
        let next = if page.has_more {
            Some(sql_execution::encode_page_continuation(
                sql_execution::SqlPageContinuationContext {
                    space_uid: space_uid.into(),
                    publication,
                    sql_fingerprint,
                    parameter_fingerprint,
                    authorization_fingerprint: LOCAL_AUTHORIZATION_FINGERPRINT.to_string(),
                    next_offset: page.next_offset,
                    request: &request,
                    prepared: &prepared,
                    signing_key: &signing_key,
                },
            )?)
        } else {
            None
        };
        Ok(SqlQueryPage {
            columns,
            rows: page.rows,
            has_more: page.has_more,
            next,
            result_schema: Some(result_schema),
            exact_integer_rows: page.exact_integer_rows,
        })
    }

    async fn read_saved_sql_query_revision(
        &self,
        space_id: &str,
        source: Option<&ugoite_core::sql_query::SavedSqlRevisionRef>,
    ) -> Result<Option<saved_sql::ResolvedSavedSqlRevision>> {
        let Some(source) = source else {
            return Ok(None);
        };
        validate_storage_id(validate_sql_id(&source.id))?;
        validate_storage_id(validate_revision_id(&source.revision_id))?;
        self.validate_complete_space(space_id).await?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        saved_sql::read_sql_revision(
            &self.operator,
            &self.workspace_path(space_id),
            &source.id,
            &source.revision_id,
            &integrity,
        )
        .await
        .map(Some)
    }

    /// Counts a read-only SQL query for the trusted local operator boundary.
    /// Counting is explicit and never creates query or session state.
    pub async fn count_sql(&self, space_id: &str, request: SqlQueryCountRequest) -> Result<u64> {
        request.validate().map_err(sql_query_contract_error)?;
        let query_request = sql_execution::count_query_request(&request);
        let prepared =
            sql_execution::prepare_sql_count_request(self, space_id, &query_request, None).await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes = forms
            .iter()
            .map(|form| (sql_relation_name(form.id), EntryScope::AllCurrent))
            .collect::<BTreeMap<_, _>>();
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        index::execute_sql_query_authorized_by_form_count_at_checkpoint_stateless(
            &self.operator,
            &self.workspace_path(space_id),
            &execution_sql,
            &relation_scopes,
            prepared.parameters,
            forms,
            checkpoint,
        )
        .await
    }

    /// Executes one stateless, read-only SQL page. The publication is fixed
    /// by the first request and carried by an opaque continuation; every
    /// request still rebuilds authorization from the current state.
    pub async fn query_sql_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: SqlQueryRequest,
    ) -> Result<SqlQueryPage> {
        self.query_sql_authorized_with_context(space_id, principal_ids, request)
            .await
    }

    /// Plans one SQL request against the current authorized publication and
    /// returns its output contract without materializing query rows.
    pub async fn plan_sql_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: SqlQueryPlanRequest,
    ) -> Result<SqlQueryPlan> {
        request.validate().map_err(sql_query_contract_error)?;
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Read) {
                return Err(
                    AppError::forbidden("principal is not authorized to read this Space").into(),
                );
            }
        }

        let query_request = SqlQueryRequest {
            sql: request.sql,
            parameters: request.parameters,
            parameter_types: request.parameter_types,
            include_exact_integer_values: false,
            limit: 1,
            continuation: None,
            saved_sql: request.saved_sql,
            binding_base: request.binding_base,
            form_binding_guards: request.form_binding_guards,
        };
        let prepared = sql_execution::prepare_sql_request(
            self,
            space_id,
            &query_request,
            Some(sql_execution::SqlSourceAuthorization {
                state: &state,
                principal_ids,
            }),
        )
        .await?;

        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes =
            sql_execution::authorized_relation_scopes(&state, principal_ids, &forms)?;
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        let result_schema = index::plan_sql_query_authorized_by_form_at_checkpoint_stateless(
            &self.operator,
            &self.workspace_path(space_id),
            &execution_sql,
            &relation_scopes,
            prepared.parameters,
            forms,
            checkpoint,
        )
        .await?;

        Ok(SqlQueryPlan { result_schema })
    }

    async fn query_sql_authorized_with_context(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: SqlQueryRequest,
    ) -> Result<SqlQueryPage> {
        request.validate().map_err(sql_query_contract_error)?;
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Read) {
                return Err(
                    AppError::forbidden("principal is not authorized to read this Space").into(),
                );
            }
        }
        let mut prepared = sql_execution::prepare_sql_request(
            self,
            space_id,
            &request,
            Some(sql_execution::SqlSourceAuthorization {
                state: &state,
                principal_ids,
            }),
        )
        .await?;
        self.validate_complete_space(space_id).await?;

        let signing_key = self.sql_query_signing_key(space_id).await?;
        let continuation = request
            .continuation
            .as_deref()
            .map(|value| {
                SqlContinuation::decode(value, &signing_key).map_err(sql_query_contract_error)
            })
            .transpose()?;
        let (sql_fingerprint, parameter_fingerprint) =
            sql_execution::page_continuation_fingerprints(&request, &prepared)?;
        let authorization_fingerprint = sql_query_authorization_fingerprint(&state, principal_ids)?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let (publication, offset) = match continuation {
            Some(cursor) => {
                sql_execution::validate_page_continuation_identity(
                    &cursor,
                    state.space_uid,
                    &request,
                    &prepared,
                    &sql_fingerprint,
                    &parameter_fingerprint,
                )?;
                cursor
                    .authorize(&authorization_fingerprint)
                    .map_err(sql_query_contract_error)?;
                let publication = cursor.publication.clone();
                workspace.resolve_publication(&publication).await?;
                (publication, cursor.offset)
            }
            None => (workspace.current_publication().await?, 0),
        };
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let relation_scopes =
            sql_execution::authorized_relation_scopes(&state, principal_ids, &forms)?;
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        let fetch_limit = request
            .limit
            .checked_add(1)
            .ok_or_else(|| anyhow!("SQL query page limit overflows"))?;
        let parameters = std::mem::take(&mut prepared.parameters);
        let (columns, result_schema, rows, exact_integer_rows, has_order) =
            index::execute_sql_query_authorized_by_form_page_at_checkpoint_stateless(
                &self.operator,
                &self.workspace_path(space_id),
                &execution_sql,
                &relation_scopes,
                parameters,
                request.include_exact_integer_values,
                offset,
                fetch_limit,
                forms.clone(),
                checkpoint,
            )
            .await?;
        let page = sql_execution::finish_sql_page(
            rows,
            exact_integer_rows,
            request.limit,
            offset,
            has_order,
        )?;
        let next = if page.has_more {
            Some(sql_execution::encode_page_continuation(
                sql_execution::SqlPageContinuationContext {
                    space_uid: state.space_uid.into(),
                    publication: publication.clone(),
                    sql_fingerprint: sql_fingerprint.clone(),
                    parameter_fingerprint: parameter_fingerprint.clone(),
                    authorization_fingerprint: authorization_fingerprint.clone(),
                    next_offset: page.next_offset,
                    request: &request,
                    prepared: &prepared,
                    signing_key: &signing_key,
                },
            )?)
        } else {
            None
        };
        Ok(SqlQueryPage {
            columns,
            rows: page.rows,
            has_more: page.has_more,
            next,
            result_schema: Some(result_schema),
            exact_integer_rows: page.exact_integer_rows,
        })
    }

    /// Explicit SQL count operation. It starts a fresh checkpoint and never
    /// creates or updates execution state in the Space.
    pub async fn count_sql_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
        request: SqlQueryCountRequest,
    ) -> Result<u64> {
        request.validate().map_err(sql_query_contract_error)?;
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let (state, _authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Read) {
                return Err(
                    AppError::forbidden("principal is not authorized to read this Space").into(),
                );
            }
        }
        let query_request = sql_execution::count_query_request(&request);
        let prepared = sql_execution::prepare_sql_count_request(
            self,
            space_id,
            &query_request,
            Some(sql_execution::SqlSourceAuthorization {
                state: &state,
                principal_ids,
            }),
        )
        .await?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let named_scopes =
            Self::authorized_form_entry_scopes_for_forms(&state, principal_ids, forms.clone())?;
        let relation_scopes = forms
            .iter()
            .filter_map(|form| {
                named_scopes
                    .get(&form.name.to_ascii_lowercase())
                    .cloned()
                    .map(|scope| (sql_relation_name(form.id), scope))
            })
            .collect::<BTreeMap<_, _>>();
        let execution_sql = sql_execution::bind_sql_to_forms(&prepared, &forms, &relation_scopes)?;
        index::execute_sql_query_authorized_by_form_count_at_checkpoint_stateless(
            &self.operator,
            &self.workspace_path(space_id),
            &execution_sql,
            &relation_scopes,
            prepared.parameters,
            forms,
            checkpoint,
        )
        .await
    }

    pub async fn reindex(&self, space_id: &str) -> Result<()> {
        self.validate_complete_space(space_id).await?;
        index::reindex_all(&self.operator, &self.workspace_path(space_id)).await
    }

    /// Performs the synchronous cleanup pass used by explicit local index
    /// maintenance. Server workers can keep the delayed grace-period task
    /// alive; `ugoite index run` invokes this pass before it exits.
    pub async fn garbage_collect_asset_text_builds(&self, space_id: &str) -> Result<Vec<String>> {
        self.validate_complete_space(space_id).await?;
        crate::derived_relation::garbage_collect_asset_text(
            &self.operator,
            &self.workspace_path(space_id),
        )
        .await
    }

    /// Rehydrates derived GC after a server restart. Derived cleanup is
    /// best-effort and never blocks authoritative startup recovery.
    pub async fn rearm_asset_text_gc(&self, space_id: &str) -> Result<()> {
        self.validate_complete_space(space_id).await?;
        crate::derived_relation::rearm_asset_text_gc(&self.operator, &self.workspace_path(space_id))
            .await
    }

    /// Rehydrates and executes one bounded AssetText refresh from the durable
    /// authoritative source coordinate. Startup maintenance owns its permit
    /// across this call, so the actual rebuild—not only enqueueing detached
    /// work—is included in the node-wide concurrency bound. Authoritative
    /// mutation paths continue to use the process-local best-effort worker and
    /// never await this method.
    pub async fn rearm_asset_text_refresh(&self, space_id: &str) -> Result<()> {
        self.validate_complete_space(space_id).await?;
        let ws_path = self.workspace_path(space_id);
        if crate::derived_relation::asset_text_refresh_needed(&self.operator, &ws_path).await? {
            let shared = !ugoite_storage::is_local_operator(&self.operator);
            if shared {
                crate::derived_relation::rebuild_asset_text_shared(&self.operator, &ws_path)
                    .await?;
            } else {
                crate::derived_relation::rebuild_asset_text(&self.operator, &ws_path).await?;
            }
        }
        Ok(())
    }

    pub async fn space_stats(&self, space_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        index::get_space_stats(&self.operator, &self.workspace_path(space_id)).await
    }

    pub async fn save_asset(
        &self,
        space_id: &str,
        filename: &str,
        content: &[u8],
    ) -> Result<ugoite_domain::entry::AssetReference> {
        self.save_asset_with_media_type(space_id, filename, content, "application/octet-stream")
            .await
    }

    pub async fn save_asset_with_media_type(
        &self,
        space_id: &str,
        filename: &str,
        content: &[u8],
        media_type: &str,
    ) -> Result<ugoite_domain::entry::AssetReference> {
        // This is the canonical service boundary used by REST multipart upload.
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        asset::save_asset_with_media_type(
            &self.operator,
            &self.workspace_path(space_id),
            filename,
            content,
            media_type,
        )
        .await
    }

    pub async fn read_asset(&self, space_id: &str, asset_id: &str) -> Result<asset::AssetContent> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_asset_id(asset_id))?;
        asset::read_asset(&self.operator, &self.workspace_path(space_id), asset_id).await
    }

    pub async fn read_asset_authorized_for_principals(
        &self,
        space_id: &str,
        form_name: &str,
        entry_id: &str,
        asset_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<asset::AssetContent> {
        // The service enforces both the containing Entry and the Asset edge.
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_form_name(form_name))?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_asset_id(asset_id))?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let entry_resource = ResourceRef {
                    kind: ResourceKind::Entry,
                    id: entry_id.to_string(),
                    parent: None,
                };
                let asset_resource = ResourceRef {
                    kind: ResourceKind::Asset,
                    id: asset_id.to_string(),
                    parent: Some(Box::new(entry_resource.clone())),
                };
                for principal_id in principal_ids {
                    if !effective_actions_for_state(&state, *principal_id, Some(&entry_resource))?
                        .contains(&Action::Read)
                        || !effective_actions_for_state(
                            &state,
                            *principal_id,
                            Some(&asset_resource),
                        )?
                        .contains(&Action::Read)
                    {
                        return Err(AppError::not_found(
                            ErrorCode::AssetNotFound,
                            format!("Asset {asset_id} not found"),
                        )
                        .into());
                    }
                }
                let scopes = self
                    .authorized_form_entry_scopes_for_state(space_id, &state, principal_ids)
                    .await?;
                let Some(form_scope) = scopes.get(&form_name.to_ascii_lowercase()) else {
                    return Err(AppError::not_found(
                        ErrorCode::AssetNotFound,
                        format!("Asset {asset_id} not found"),
                    )
                    .into());
                };
                entry::read_entry_row_authorized(
                    &self.operator,
                    &self.workspace_path(space_id),
                    form_name,
                    entry_id,
                    form_scope,
                )
                .await
                .map_err(|_| {
                    anyhow::Error::from(AppError::not_found(
                        ErrorCode::AssetNotFound,
                        format!("Asset {asset_id} not found"),
                    ))
                })?;
                let entry_uuid = Uuid::parse_str(entry_id)
                    .unwrap_or_else(|_| Uuid::new_v5(&Uuid::NAMESPACE_URL, entry_id.as_bytes()));
                let references = BTreeMap::from([(
                    form_name.to_ascii_lowercase(),
                    EntryScope::Only(BTreeSet::from([entry_uuid.into()])),
                )]);
                if !asset::current_asset_reference_exists_in_workspace(
                    &iceberg_store::native_workspace(
                        &self.operator,
                        &self.workspace_path(space_id),
                    )
                    .await?,
                    asset_id,
                    &references,
                )
                .await?
                {
                    return Err(AppError::not_found(
                        ErrorCode::AssetNotFound,
                        format!("Asset {asset_id} not found"),
                    )
                    .into());
                }
                asset::read_asset(&self.operator, &self.workspace_path(space_id), asset_id).await
            })
            .await
    }

    /// Lists Form-owned Asset reference metadata visible in a Space.
    ///
    /// Metadata only, never bytes: names, media types, and sizes belong to
    /// the referencing Entry fields. Tombstoned entries are excluded because
    /// their references are no longer visible Knowledge.
    pub async fn list_assets(&self, space_id: &str) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        let entries =
            crate::entry::list_entries(self.operator(), &self.workspace_path(space_id)).await?;
        Ok(crate::asset::collect_asset_references(&entries))
    }

    /// Lists Form-owned Asset references through per-Entry authorization.
    ///
    /// Only entries the principals may read contribute references; anything
    /// else is excluded rather than reported. Same projection as
    /// [`Self::list_assets`].
    pub async fn list_assets_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let mut entries = Vec::new();
        let mut offset = 0;
        loop {
            let page = self
                .list_entries_authorized_for_principals(space_id, principal_ids, 1000, offset)
                .await?;
            let page_len = page.len();
            entries.extend(page);
            if page_len < 1000 {
                break;
            }
            offset += page_len;
        }
        Ok(crate::asset::collect_asset_references(&entries))
    }

    pub async fn ensure_asset_reference_is_readable(
        &self,
        space_id: &str,
        form_name: &str,
        entry_id: &str,
        asset_id: &str,
    ) -> Result<()> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_form_name(form_name))?;
        validate_storage_id(validate_entry_id(entry_id))?;
        validate_storage_id(validate_asset_id(asset_id))?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let form = workspace
            .list_forms()
            .await?
            .into_iter()
            .find(|form| form.name == form_name)
            .ok_or_else(|| {
                AppError::not_found(
                    ErrorCode::AssetNotFound,
                    format!("Asset {asset_id} not found"),
                )
            })?;
        let entry_uuid = Uuid::parse_str(entry_id)
            .unwrap_or_else(|_| Uuid::new_v5(&Uuid::NAMESPACE_URL, entry_id.as_bytes()));
        if !asset::current_asset_reference_exists_in_workspace(
            &workspace,
            asset_id,
            &BTreeMap::from([(
                form.name.to_ascii_lowercase(),
                EntryScope::Only(BTreeSet::from([entry_uuid.into()])),
            )]),
        )
        .await?
        {
            return Err(AppError::not_found(
                ErrorCode::AssetNotFound,
                format!("Asset {asset_id} not found"),
            )
            .into());
        }
        Ok(())
    }

    pub async fn delete_asset(&self, space_id: &str, asset_id: &str) -> Result<()> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_asset_id(asset_id))?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let scopes = workspace
            .list_forms()
            .await?
            .into_iter()
            .map(|form| (form.name.to_ascii_lowercase(), EntryScope::AllCurrent))
            .collect();
        asset::delete_asset(
            &self.operator,
            &self.workspace_path(space_id),
            asset_id,
            &scopes,
        )
        .await?;
        self.schedule_asset_text_refresh(space_id);
        Ok(())
    }

    pub async fn delete_asset_with_principal(
        &self,
        space_id: &str,
        asset_id: &str,
        principal_id: Option<Uuid>,
    ) -> Result<()> {
        match principal_id {
            Some(principal_id) => {
                self.delete_asset_with_principals(space_id, asset_id, &[principal_id])
                    .await
            }
            None => self.delete_asset(space_id, asset_id).await,
        }
    }

    pub async fn delete_asset_with_principals(
        &self,
        space_id: &str,
        asset_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<()> {
        // Deletion remains a Catalog Head publication after authorization scopes are fixed.
        require_nonempty_authorized_principals(principal_ids)?;
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_asset_id(asset_id))?;
        let (state, authorization_lease) = if principal_ids.is_empty() {
            (None, None)
        } else {
            let (state, lease) = Authorizer::new(self.operator.clone())
                .acquire_state_lease(space_id)
                .await?;
            self.require_action_for_principals_in_state(
                &state,
                asset_id,
                ResourceKind::Asset,
                Action::Delete,
                principal_ids,
            )?;
            (Some(state), Some(lease))
        };
        let scopes = if principal_ids.is_empty() {
            let workspace =
                iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id))
                    .await?;
            workspace
                .list_forms()
                .await?
                .into_iter()
                .map(|form| (form.name.to_ascii_lowercase(), EntryScope::AllCurrent))
                .collect()
        } else {
            self.authorized_form_entry_scopes_for_state(
                space_id,
                state.as_ref().expect("authorized state is present"),
                principal_ids,
            )
            .await?
        };
        let workspace = self.workspace_path(space_id);
        let deletion = asset::delete_asset(&self.operator, &workspace, asset_id, &scopes);
        if let Some(lease) = authorization_lease.as_ref() {
            lease.prepare_mutation().await?;
            crate::authorization::with_authorization_write_fence(lease.write_fence(), deletion)
                .await?;
        } else {
            deletion.await?;
        }
        self.schedule_asset_text_refresh(space_id);
        Ok(())
    }

    pub async fn get_user_preferences(
        &self,
        user_id: &str,
    ) -> Result<preferences::UserPreferences> {
        preferences::get_user_preferences(&self.operator, user_id).await
    }

    pub async fn patch_user_preferences(
        &self,
        user_id: &str,
        patch: &Value,
    ) -> Result<preferences::UserPreferences> {
        ugoite_storage::verify_publication_mutation_contract(&self.operator)
            .await
            .map_err(crate::iceberg_store::storage_mutation_unavailable)?;
        preferences::patch_user_preferences(&self.operator, user_id, patch).await
    }

    /// Lists Saved SQL without resource filtering for operator-local/admin
    /// tooling. Server-backed user requests use the authorized variant below.
    pub async fn list_saved_sql_operator_unscoped(&self, space_id: &str) -> Result<Vec<Value>> {
        self.validate_complete_space(space_id).await?;
        saved_sql::list_sql(
            &self.operator,
            &self.workspace_path(space_id),
            EntryScope::AllCurrent,
        )
        .await
    }

    pub async fn list_saved_sql_authorized_for_principals(
        &self,
        space_id: &str,
        principal_ids: &[Uuid],
    ) -> Result<Vec<Value>> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let authorizer = Authorizer::new(self.operator.clone());
        authorizer
            .with_state_lock(space_id, |state| async move {
                let entry_scope = Self::saved_sql_entry_scope_for_state(&state, principal_ids)?;
                saved_sql::list_sql(&self.operator, &self.workspace_path(space_id), entry_scope)
                    .await
            })
            .await
    }

    /// Reads only the declared parameter metadata from one exact Saved SQL
    /// revision after rechecking current Space and Saved SQL read permissions.
    /// SQL text, descriptions, and Form bindings never cross this boundary.
    pub async fn get_saved_sql_revision_descriptor_authorized_for_principals(
        &self,
        space_id: &str,
        source: &ugoite_core::sql_query::SavedSqlRevisionRef,
        principal_ids: &[Uuid],
    ) -> Result<saved_sql::SavedSqlRevisionDescriptor> {
        require_nonempty_authorized_principals(principal_ids)?;
        validate_storage_id(validate_sql_id(&source.id))?;
        validate_storage_id(validate_revision_id(&source.revision_id))?;
        self.validate_complete_space(space_id).await?;
        Authorizer::new(self.operator.clone())
            .with_state_lock(space_id, |state| async move {
                let not_found = || {
                    AppError::not_found(ErrorCode::EntryNotFound, "Saved SQL revision not found")
                };
                for principal_id in principal_ids {
                    if !effective_actions_for_state(&state, *principal_id, None)?
                        .contains(&Action::Read)
                    {
                        return Err(not_found().into());
                    }
                }
                let resource = ResourceRef {
                    kind: ResourceKind::SavedSql,
                    id: source.id.clone(),
                    parent: None,
                };
                for principal_id in principal_ids {
                    if !effective_actions_for_state(&state, *principal_id, Some(&resource))?
                        .contains(&Action::Read)
                    {
                        return Err(not_found().into());
                    }
                }

                let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
                let revision = match saved_sql::read_sql_revision(
                    &self.operator,
                    &self.workspace_path(space_id),
                    &source.id,
                    &source.revision_id,
                    &integrity,
                )
                .await
                {
                    Ok(revision) => revision,
                    Err(error)
                        if error.chain().any(|cause| {
                            cause
                                .downcast_ref::<AppError>()
                                .is_some_and(|app| app.code() == ErrorCode::EntryNotFound)
                        }) =>
                    {
                        return Err(not_found().into());
                    }
                    Err(error) => return Err(error),
                };
                let mut variables = BTreeMap::new();
                for variable in revision.variables.as_array().into_iter().flatten() {
                    let name = variable
                        .get("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow!("Saved SQL variable name is missing"))?;
                    let var_type = variable
                        .get("type")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow!("Saved SQL variable type is missing"))?;
                    variables.insert(
                        name.to_owned(),
                        saved_sql::SavedSqlVariableDescriptor {
                            var_type: var_type.to_owned(),
                        },
                    );
                }
                Ok(saved_sql::SavedSqlRevisionDescriptor {
                    id: source.id.clone(),
                    revision_id: source.revision_id.clone(),
                    variables,
                })
            })
            .await
    }

    pub async fn create_saved_sql(
        &self,
        space_id: &str,
        requested_sql_id: Option<&str>,
        payload: &saved_sql::SqlPayload,
        author: &str,
    ) -> Result<Value> {
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let authorized_forms = workspace
            .forms_at_checkpoint(&checkpoint)
            .await?
            .into_iter()
            .map(|form| (form.name, form.id))
            .collect::<BTreeMap<_, _>>();
        self.create_saved_sql_with_forms(
            space_id,
            requested_sql_id,
            payload,
            author,
            &authorized_forms,
        )
        .await
    }

    pub async fn create_saved_sql_authorized_for_principals(
        &self,
        space_id: &str,
        requested_sql_id: Option<&str>,
        payload: &saved_sql::SqlPayload,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let space_id_owned = space_id.to_owned();
        let principal_ids = principal_ids.to_vec();
        let requested_sql_id = requested_sql_id.map(str::to_owned);
        let payload = payload.clone();
        let author = author.to_owned();
        let (state, authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        for principal_id in &principal_ids {
            if !effective_actions_for_state(&state, *principal_id, None)?.contains(&Action::Create)
            {
                return Err(
                    AppError::forbidden("principal is not authorized to create Saved SQL").into(),
                );
            }
        }
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(&space_id_owned))
                .await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let mut authorized_forms = BTreeMap::new();
        for form in forms {
            let resource = ResourceRef {
                kind: ResourceKind::Form,
                id: form.name.clone(),
                parent: None,
            };
            let mut allowed = true;
            for principal_id in &principal_ids {
                if !effective_actions_for_state(&state, *principal_id, Some(&resource))?
                    .contains(&Action::Read)
                {
                    allowed = false;
                    break;
                }
            }
            if allowed {
                authorized_forms.insert(form.name, form.id);
            }
        }
        authorization_lease.prepare_mutation().await?;
        crate::authorization::with_authorization_write_fence(
            authorization_lease.write_fence(),
            self.create_saved_sql_with_forms(
                &space_id_owned,
                requested_sql_id.as_deref(),
                &payload,
                &author,
                &authorized_forms,
            ),
        )
        .await
    }

    async fn create_saved_sql_with_forms(
        &self,
        space_id: &str,
        requested_sql_id: Option<&str>,
        payload: &saved_sql::SqlPayload,
        author: &str,
        authorized_forms: &BTreeMap<String, FormId>,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        let sql_id = requested_sql_id
            .map(str::to_owned)
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        validate_storage_id(validate_sql_id(&sql_id))?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let created = saved_sql::create_sql_with_bindings(
            &self.operator,
            &self.workspace_path(space_id),
            &sql_id,
            payload,
            authorized_forms,
            author,
            &integrity,
        )
        .await?;
        if let Some(revision_id) = created
            .get("revision_id")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            self.record_saved_sql_audit(
                space_id,
                crate::mutation_audit::SAVED_SQL_CREATED_ACTION,
                &sql_id,
                &revision_id,
                author,
            )
            .await;
        }
        Ok(created)
    }

    pub async fn get_saved_sql(&self, space_id: &str, sql_id: &str) -> Result<Value> {
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_sql_id(sql_id))?;
        saved_sql::get_sql(&self.operator, &self.workspace_path(space_id), sql_id).await
    }

    pub async fn update_saved_sql(
        &self,
        space_id: &str,
        sql_id: &str,
        payload: &saved_sql::SqlPayload,
        parent_revision_id: &str,
        author: &str,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_sql_id(sql_id))?;
        if parent_revision_id.trim().is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "parent_revision_id must not be blank",
            )
            .into());
        }
        validate_storage_id(validate_revision_id(parent_revision_id))?;
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(space_id)).await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let authorized_forms = workspace
            .forms_at_checkpoint(&checkpoint)
            .await?
            .into_iter()
            .map(|form| (form.name, form.id))
            .collect::<BTreeMap<_, _>>();
        self.update_saved_sql_with_forms(
            space_id,
            sql_id,
            payload,
            parent_revision_id,
            author,
            &authorized_forms,
        )
        .await
    }

    pub async fn update_saved_sql_authorized_for_principals(
        &self,
        space_id: &str,
        sql_id: &str,
        payload: &saved_sql::SqlPayload,
        parent_revision_id: &str,
        author: &str,
        principal_ids: &[Uuid],
    ) -> Result<Value> {
        require_nonempty_authorized_principals(principal_ids)?;
        self.validate_complete_space(space_id).await?;
        let space_id_owned = space_id.to_owned();
        let sql_id = sql_id.to_owned();
        let payload = payload.clone();
        let parent_revision_id = parent_revision_id.to_owned();
        let principal_ids = principal_ids.to_vec();
        let author = author.to_owned();
        let (state, authorization_lease) = Authorizer::new(self.operator.clone())
            .acquire_state_lease(space_id)
            .await?;
        let saved_sql_resource = ResourceRef {
            kind: ResourceKind::SavedSql,
            id: sql_id.clone(),
            parent: None,
        };
        for principal_id in &principal_ids {
            if !effective_actions_for_state(&state, *principal_id, Some(&saved_sql_resource))?
                .contains(&Action::Update)
            {
                return Err(AppError::forbidden(
                    "principal is not authorized to update this Saved SQL",
                )
                .into());
            }
        }
        let workspace =
            iceberg_store::native_workspace(&self.operator, &self.workspace_path(&space_id_owned))
                .await?;
        let publication = workspace.current_publication().await?;
        let checkpoint = workspace.resolve_publication(&publication).await?;
        let forms = workspace.forms_at_checkpoint(&checkpoint).await?;
        let mut authorized_forms = BTreeMap::new();
        for form in forms {
            let resource = ResourceRef {
                kind: ResourceKind::Form,
                id: form.name.clone(),
                parent: None,
            };
            let mut allowed = true;
            for principal_id in &principal_ids {
                if !effective_actions_for_state(&state, *principal_id, Some(&resource))?
                    .contains(&Action::Read)
                {
                    allowed = false;
                    break;
                }
            }
            if allowed {
                authorized_forms.insert(form.name, form.id);
            }
        }
        authorization_lease.prepare_mutation().await?;
        crate::authorization::with_authorization_write_fence(
            authorization_lease.write_fence(),
            self.update_saved_sql_with_forms(
                &space_id_owned,
                &sql_id,
                &payload,
                &parent_revision_id,
                &author,
                &authorized_forms,
            ),
        )
        .await
    }

    async fn update_saved_sql_with_forms(
        &self,
        space_id: &str,
        sql_id: &str,
        payload: &saved_sql::SqlPayload,
        parent_revision_id: &str,
        author: &str,
        authorized_forms: &BTreeMap<String, FormId>,
    ) -> Result<Value> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_sql_id(sql_id))?;
        if parent_revision_id.trim().is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "parent_revision_id must not be blank",
            )
            .into());
        }
        validate_storage_id(validate_revision_id(parent_revision_id))?;
        let integrity = RealIntegrityProvider::from_space(&self.operator, space_id).await?;
        let updated = saved_sql::update_sql_with_bindings(
            &self.operator,
            &self.workspace_path(space_id),
            sql_id,
            payload,
            saved_sql::SqlUpdateContext {
                authorized_forms,
                parent_revision_id,
                author,
                integrity: &integrity,
            },
        )
        .await?;
        if let Some(revision_id) = updated
            .get("revision_id")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            self.record_saved_sql_audit(
                space_id,
                crate::mutation_audit::SAVED_SQL_UPDATED_ACTION,
                sql_id,
                &revision_id,
                author,
            )
            .await;
        }
        Ok(updated)
    }

    pub async fn delete_saved_sql(&self, space_id: &str, sql_id: &str, actor: &str) -> Result<()> {
        self.ensure_mutation_admitted(space_id).await?;
        self.validate_complete_space(space_id).await?;
        validate_storage_id(validate_sql_id(sql_id))?;
        saved_sql::delete_sql(
            &self.operator,
            &self.workspace_path(space_id),
            sql_id,
            actor,
        )
        .await?;
        // Evidence uses the committed tombstone revision only: a pre-commit
        // snapshot would name the wrong revision and never converge with
        // reconcile. An unreadable tombstone means storage itself failed, in
        // which case delivery would fail too; reconcile closes the gap.
        if let Some((revision_id, _, _, _)) = saved_sql::read_sql_row_for_audit(
            &self.operator,
            &self.workspace_path(space_id),
            sql_id,
        )
        .await
        .ok()
        .flatten()
        {
            self.record_saved_sql_audit(
                space_id,
                crate::mutation_audit::SAVED_SQL_DELETED_ACTION,
                sql_id,
                &revision_id,
                actor,
            )
            .await;
        }
        Ok(())
    }

    pub async fn test_storage_connection(
        &self,
        config: &space::StorageConnectionTestConfig,
    ) -> Result<Value> {
        probe_storage_connection(config).await
    }

    pub async fn test_storage_connection_payload(&self, payload: &Value) -> Result<Value> {
        let config = space::StorageConnectionTestConfig::from_payload(payload)?;
        self.test_storage_connection(&config).await
    }
}

fn sql_query_authorization_fingerprint(
    state: &AuthorizationState,
    principal_ids: &[Uuid],
) -> Result<String> {
    require_nonempty_authorized_principals(principal_ids)?;
    let principal_ids = principal_ids
        .iter()
        .map(Uuid::to_string)
        .collect::<BTreeSet<_>>();
    // AuthorizationState::revision is the durable monotonic revision for all
    // ACL and membership changes. Rechecking the current state on every page
    // remains mandatory; this fingerprint only detects that a continuation
    // must be restarted rather than acting as an authorization credential.
    let canonical = serde_json::to_vec(&json!({
        "space_uid": state.space_uid,
        "authorization_revision": state.revision,
        "principal_ids": principal_ids,
    }))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(canonical))))
}

fn tool_scope_authorization_fingerprint(
    authorization_fingerprint: String,
    tool_scope: Option<&ToolAccessScope>,
) -> Result<String> {
    let Some(tool_scope) = tool_scope else {
        return Ok(authorization_fingerprint);
    };
    let canonical = serde_json::to_vec(&(authorization_fingerprint, tool_scope))?;
    Ok(format!("sha256:{}", hex::encode(Sha256::digest(canonical))))
}

fn apply_tool_read_scope(
    acl_scope: Option<&EntryScope>,
    tool_scope: Option<&ToolAccessScope>,
    form_id: FormId,
) -> EntryScope {
    let Some(acl_scope) = acl_scope else {
        return EntryScope::Only(BTreeSet::new());
    };
    let Some(ToolAccessScope::Restricted { forms }) = tool_scope else {
        return acl_scope.clone();
    };
    let Some(access) = forms.get(&form_id) else {
        return EntryScope::Only(BTreeSet::new());
    };
    match &access.read {
        ToolEntryGrant::None => EntryScope::Only(BTreeSet::new()),
        ToolEntryGrant::AllCurrent => acl_scope.clone(),
        ToolEntryGrant::Only { entry_ids } => {
            let allowed = entry_ids
                .iter()
                .map(|entry_id| {
                    EntryId::from_uuid(Uuid::parse_str(entry_id).unwrap_or_else(|_| {
                        Uuid::new_v5(&Uuid::NAMESPACE_URL, entry_id.as_bytes())
                    }))
                })
                .collect::<BTreeSet<_>>();
            let allowed = match acl_scope {
                EntryScope::AllCurrent => allowed,
                EntryScope::Only(acl_allowed) => {
                    allowed.intersection(acl_allowed).copied().collect()
                }
                EntryScope::AllExcept(acl_denied) => {
                    allowed.difference(acl_denied).copied().collect()
                }
            };
            EntryScope::Only(allowed)
        }
    }
}

fn form_id_from_value(form: &Value) -> Option<FormId> {
    form.get("id")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
        .map(FormId::from_uuid)
}

fn entry_form_id_from_value(entry: &Value) -> Option<FormId> {
    entry
        .get("form_id")
        .and_then(Value::as_str)
        .and_then(|id| Uuid::parse_str(id).ok())
        .map(FormId::from_uuid)
}

fn tool_form_field_names(form: &Value) -> Result<BTreeMap<ugoite_domain::id::FieldId, String>> {
    let definitions = form
        .get("fields")
        .and_then(Value::as_object)
        .context("Form fields are invalid")?;
    let mut fields = BTreeMap::new();
    for (name, definition) in definitions {
        let id = definition
            .get("id")
            .and_then(Value::as_i64)
            .and_then(|value| i32::try_from(value).ok())
            .and_then(|value| ugoite_domain::id::FieldId::new(value).ok())
            .context("Form field ID is invalid")?;
        if fields.insert(id, name.clone()).is_some() {
            bail!("Form field IDs are duplicated");
        }
    }
    Ok(fields)
}

fn tool_values_by_name(form: &Value, values: &[ToolFieldValue]) -> Result<BTreeMap<String, Value>> {
    let field_names = tool_form_field_names(form)?;
    let mut named_values = BTreeMap::new();
    for field in values {
        let Some(name) = field_names.get(&field.field_id) else {
            bail!("Tool operation contains a field outside the Form revision");
        };
        if named_values
            .insert(name.clone(), field.value.clone())
            .is_some()
        {
            bail!("Tool operation contains a duplicate field ID");
        }
    }
    Ok(named_values)
}

fn tool_package_publish_receipt(value: &Value) -> Result<ToolPackagePublishReceipt> {
    Ok(ToolPackagePublishReceipt {
        entry_id: value
            .get("id")
            .and_then(Value::as_str)
            .context("Tool Package publication Entry ID is missing")?
            .to_owned(),
        revision_id: value
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Tool Package publication Revision ID is missing")?
            .to_owned(),
        change_id: value
            .get("change_id")
            .and_then(Value::as_str)
            .context("Tool Package publication Change ID is missing")?
            .to_owned(),
    })
}

fn tool_package_publish_error_is_definitive_no_commit(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause.downcast_ref::<AppError>().is_some_and(|app_error| {
            matches!(
                app_error.kind(),
                AppErrorKind::InvalidInput
                    | AppErrorKind::Forbidden
                    | AppErrorKind::NotFound
                    | AppErrorKind::Conflict
                    | AppErrorKind::Expired
                    | AppErrorKind::Unimplemented
            )
        })
    })
}

fn clear_tool_package_publish_staging(attempt: &mut ToolPackagePublishAttempt) {
    attempt.fields.clear();
    attempt.tags.clear();
    attempt.extra_attributes.clear();
    attempt.manifest_bytes.clear();
    attempt.declared_blobs.clear();
    attempt.reuse_from.clear();
    attempt.reusable_digests.clear();
    attempt.uploaded_blobs.clear();
    attempt.uploaded_bytes = 0;
    attempt.plan.descriptors.clear();
}

fn tool_package_field_name(form: &Value) -> Result<Option<String>> {
    if form.get("tool_package_profile").and_then(Value::as_u64)
        != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
    {
        return Ok(None);
    }
    let Some(fields) = form.get("fields").and_then(Value::as_object) else {
        bail!("Form fields are invalid");
    };
    let package_fields = fields
        .iter()
        .filter(|(_, definition)| {
            definition.get("semantic_role").and_then(Value::as_str)
                == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
        })
        .collect::<Vec<_>>();
    if package_fields.is_empty() {
        return Ok(None);
    }
    let [(field_name, definition)] = package_fields.as_slice() else {
        bail!("Form must contain exactly one Tool Package field");
    };
    if definition.get("type").and_then(Value::as_str) != Some("string")
        || definition.get("required").and_then(Value::as_bool) != Some(true)
    {
        bail!("Tool Package field must be a required string field");
    }
    Ok(Some((*field_name).clone()))
}

fn validate_tool_package_revision(revision: &Value) -> Result<ToolPackageDigest> {
    if revision
        .get("form_definition")
        .and_then(|form| form.get("tool_package_profile"))
        .and_then(Value::as_u64)
        != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
    {
        bail!("Tool revision has no Tool Package Profile v1");
    }
    let definitions = revision
        .get("form_definition")
        .and_then(|form| form.get("fields"))
        .and_then(Value::as_object)
        .context("Tool Form definition is invalid")?;
    let package_fields = definitions
        .iter()
        .filter(|(_, definition)| {
            definition.get("semantic_role").and_then(Value::as_str)
                == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
        })
        .collect::<Vec<_>>();
    let [(field_name, definition)] = package_fields.as_slice() else {
        bail!("Tool revision must contain exactly one Tool Package field");
    };
    if definition.get("type").and_then(Value::as_str) != Some("string")
        || definition.get("required").and_then(Value::as_bool) != Some(true)
        || revision
            .get("fields")
            .and_then(|fields| fields.get(*field_name))
            .and_then(Value::as_str)
            .is_none()
    {
        bail!("Tool Package field is invalid in this revision");
    }
    let root = revision
        .get("fields")
        .and_then(|fields| fields.get(*field_name))
        .and_then(Value::as_str)
        .context("Tool Package root is missing")?;
    ToolPackageDigest::parse(root.to_string())
}

fn require_tool_package_publish_actor(
    actor_principal_id: Uuid,
    principal_ids: &[Uuid],
) -> Result<()> {
    require_nonempty_authorized_principals(principal_ids)?;
    if !principal_ids.contains(&actor_principal_id) {
        return Err(AppError::forbidden(
            "authenticated actor is not in the authorized principal set",
        )
        .into());
    }
    Ok(())
}

fn validate_tool_package_attempt_owner(
    attempt: &ToolPackagePublishAttempt,
    space_id: &str,
    actor_principal_id: Uuid,
) -> Result<()> {
    if attempt.space_id != space_id || attempt.actor_principal_id != actor_principal_id {
        return Err(AppError::not_found(
            ErrorCode::EntryNotFound,
            "Tool Package publish attempt not found",
        )
        .into());
    }
    Ok(())
}

fn expired_tool_package_attempt() -> anyhow::Error {
    AppError::expired(
        ErrorCode::InvalidInput,
        "Tool Package publish attempt is missing or expired; prepare again",
    )
    .into()
}

fn error_has_code(error: &anyhow::Error, code: ErrorCode) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<AppError>()
            .is_some_and(|app_error| app_error.code() == code)
    })
}

fn tool_entry_content_response(entry_id: &str, content: &Value) -> Value {
    json!({
        "id": entry_id,
        "revision_id": content["revision_id"],
        "parent_revision_id": content["parent_revision_id"],
        "form": content["form"],
        "form_id": content["form_id"],
        "form_version": content["form_version"],
        "form_definition": content["form_definition"],
        "tags": content["tags"],
        "operation": content["operation"],
        "restored_from": content["restored_from"],
        "markdown": content["markdown"],
        "fields": content["fields"],
        "extra_attributes": content["extra_attributes"],
    })
}

fn local_tool_change(
    context: &ToolRunContext,
    change_id: String,
    actor: &str,
) -> Result<ChangeCommand> {
    let command = ChangeCommand {
        change_id,
        run_id: None,
        actor_principal_id: actor.to_owned(),
        requested_by_principal_id: None,
        message: Some("Ugoite Tool operation".to_owned()),
        reverts_change_id: None,
        source: Some(ChangeSource::Tool {
            entry_id: context.tool_entry_id.clone(),
            revision_id: context.tool_revision_id,
        }),
        created_at_micros: Utc::now().timestamp_micros(),
    };
    command.validate().map_err(|error| anyhow!(error))?;
    Ok(command)
}

fn saved_sql_binding_fingerprint(revision: &saved_sql::ResolvedSavedSqlRevision) -> Result<String> {
    let bytes = serde_json::to_vec(&(revision.binding_version, &revision.bindings))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn ensure_saved_sql_access(
    state: &AuthorizationState,
    principal_ids: &[Uuid],
    source: &ugoite_core::sql_query::SavedSqlRevisionRef,
) -> Result<()> {
    let resource = ResourceRef {
        kind: ResourceKind::SavedSql,
        id: source.id.clone(),
        parent: None,
    };
    for principal_id in principal_ids {
        if !effective_actions_for_state(state, *principal_id, Some(&resource))?
            .contains(&Action::Read)
        {
            return Err(
                AppError::forbidden("principal is not authorized to read this Saved SQL").into(),
            );
        }
    }
    Ok(())
}

fn bound_sql_for_revision(
    revision: &saved_sql::ResolvedSavedSqlRevision,
    forms: &[FormDefinition],
    relation_scopes: &BTreeMap<String, EntryScope>,
    sql: &str,
) -> Result<String> {
    if revision.binding_version.is_none() {
        if !index::quoted_form_name_references(sql)?.is_empty() {
            return Err(AppError::invalid_input(
                ErrorCode::InvalidInput,
                "LEGACY_SQL_BINDING_UNAVAILABLE: this pre-binding Saved SQL revision cannot resolve quoted Form names without a saved Form ID. Inspect or export the stored SQL, then explicitly edit and save a new revision to bind its Forms.",
            )
            .into());
        }
        return Ok(sql.to_owned());
    }
    let mut aliases = BTreeMap::new();
    for binding in &revision.bindings {
        let id =
            Uuid::parse_str(&binding.form_id).context("Saved SQL Form binding ID is invalid")?;
        let form = forms
            .iter()
            .find(|form| form.id.as_uuid() == id)
            .ok_or_else(|| {
                AppError::forbidden(format!(
                    "Saved SQL Form binding is unavailable: {}",
                    binding.name
                ))
            })?;
        let relation = sql_relation_name(form.id);
        if !relation_scopes.contains_key(&relation) {
            return Err(AppError::forbidden(format!(
                "Saved SQL Form binding is not authorized: {}",
                binding.name
            ))
            .into());
        }
        aliases.insert(binding.name.clone(), relation);
    }
    let (resolved_sql, used) = index::resolve_saved_sql_bindings(sql, &aliases)?;
    let expected = revision
        .bindings
        .iter()
        .map(|binding| binding.name.clone())
        .collect::<BTreeSet<_>>();
    if used != expected {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "Saved SQL Form bindings do not match its SQL text",
        )
        .into());
    }
    Ok(resolved_sql)
}

fn entry_query_contract_error(error: EntryQueryError) -> anyhow::Error {
    AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()).into()
}

fn sql_query_contract_error(error: SqlQueryError) -> anyhow::Error {
    AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()).into()
}

fn validate_saved_sql_client_sql(
    has_saved_source: bool,
    client_sql: &str,
    stored_sql: &str,
) -> Result<()> {
    if has_saved_source
        && !client_sql.trim().is_empty()
        && index::normalize_sql_template(client_sql)? != stored_sql
    {
        return Err(AppError::invalid_input(
            ErrorCode::InvalidInput,
            "SQL text does not match the selected Saved SQL revision",
        )
        .into());
    }
    Ok(())
}

fn saved_sql_parameter_types(
    revision: Option<&saved_sql::ResolvedSavedSqlRevision>,
    requested: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>> {
    let Some(revision) = revision else {
        return Ok(requested.clone());
    };
    let mut stored = BTreeMap::new();
    for variable in revision.variables.as_array().into_iter().flatten() {
        let name = variable
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Saved SQL variable name is missing"))?;
        let var_type = variable
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Saved SQL variable type is missing"))?;
        stored.insert(name.to_owned(), var_type.to_owned());
    }
    for (name, requested_type) in requested {
        match stored.get(name) {
            Some(stored_type) if stored_type == requested_type => {}
            Some(_) => {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!("SQL parameter type for {name} does not match its Saved SQL revision"),
                )
                .into());
            }
            None => {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!("SQL parameter {name} is not declared by the Saved SQL revision"),
                )
                .into());
            }
        }
    }
    Ok(stored)
}

fn effective_sql_parameter_types(
    values: &serde_json::Map<String, Value>,
    declared: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>> {
    let mut types = declared.clone();
    for (name, value) in values {
        if types.contains_key(name) {
            continue;
        }
        let inferred = match value {
            Value::String(_) => "string",
            Value::Bool(_) => "boolean",
            Value::Number(number) if number.is_i64() || number.is_u64() => "long",
            Value::Number(_) => "double",
            Value::Null => {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!("SQL null parameter {name} requires a declared parameter type"),
                )
                .into());
            }
            Value::Array(_) | Value::Object(_) => {
                return Err(AppError::invalid_input(
                    ErrorCode::InvalidInput,
                    format!("SQL parameter {name} has an unsupported JSON type"),
                )
                .into());
            }
        };
        types.insert(name.clone(), inferred.to_string());
    }
    Ok(types)
}

fn require_nonempty_authorized_principals(principal_ids: &[Uuid]) -> Result<()> {
    if principal_ids.is_empty() {
        return Err(
            AppError::forbidden("authorized operation requires at least one principal").into(),
        );
    }
    Ok(())
}

fn entry_cursor_contract_error(error: impl std::fmt::Display) -> anyhow::Error {
    AppError::invalid_input(ErrorCode::InvalidInput, error.to_string()).into()
}

fn parse_entry_id(value: &str) -> Result<ugoite_domain::id::EntryId> {
    Ok(ugoite_domain::id::EntryId::from(
        Uuid::parse_str(value)
            .unwrap_or_else(|_| Uuid::new_v5(&Uuid::NAMESPACE_URL, value.as_bytes())),
    ))
}

fn parse_revision_id(value: &str) -> Result<ugoite_domain::id::RevisionId> {
    Uuid::parse_str(value)
        .map(ugoite_domain::id::RevisionId::from)
        .map_err(|error| anyhow!("Entry query returned an invalid revision ID: {error}"))
}

fn micros_from_seconds(value: f64, label: &str) -> Result<i64> {
    if !value.is_finite() {
        return Err(anyhow!("Entry query returned a non-finite {label}"));
    }
    let micros = value * 1_000_000.0;
    if !micros.is_finite() || micros < i64::MIN as f64 || micros > i64::MAX as f64 {
        return Err(anyhow!("Entry query returned an out-of-range {label}"));
    }
    Ok(micros.round() as i64)
}

fn canonical_entry_result(
    row: &index::CanonicalEntryRow,
    projection: &EntryProjection,
    forms: &[FormDefinition],
) -> Result<EntryResult> {
    let form = forms
        .iter()
        .find(|form| form.id == row.candidate.form_id)
        .with_context(|| {
            format!(
                "Entry query result references unknown Form {}",
                row.candidate.form_id.as_uuid()
            )
        })?;
    let (properties, preview) = match projection {
        EntryProjection::Fields { fields } => {
            (Some(project_entry_fields(&row.row, form, fields)?), None)
        }
        EntryProjection::Preview => (None, Some(entry_preview(&row.row, form))),
    };
    Ok(EntryResult {
        id: row.candidate.stable_id.clone(),
        form_id: row.candidate.form_id,
        revision_id: parse_revision_id(&row.row.revision_id)?,
        created_at_micros: micros_from_seconds(row.row.created_at, "created_at")?,
        updated_at_micros: micros_from_seconds(row.row.updated_at, "updated_at")?,
        properties,
        preview,
    })
}

fn project_entry_fields(
    row: &entry::EntryRow,
    form: &FormDefinition,
    fields: &[EntryFieldRef],
) -> Result<Value> {
    let source = row.fields.as_object().cloned().unwrap_or_default();
    let mut projected = serde_json::Map::new();
    for field in fields {
        match field {
            EntryFieldRef::Property { field_id } => {
                let definition = form
                    .fields
                    .iter()
                    .find(|definition| definition.id == *field_id)
                    .with_context(|| {
                        format!("Form {} does not define field {field_id:?}", form.name)
                    })?;
                projected.insert(
                    definition.name.clone(),
                    source.get(&definition.name).cloned().unwrap_or(Value::Null),
                );
            }
            EntryFieldRef::Form | EntryFieldRef::CreatedAt | EntryFieldRef::UpdatedAt => {
                // System identity and timestamps are returned in dedicated
                // top-level fields on EntryResult. Keeping them out of
                // `properties` leaves Form property names unambiguous.
            }
        }
    }
    Ok(Value::Object(projected))
}

fn entry_preview(row: &entry::EntryRow, form: &FormDefinition) -> String {
    const MAX_PREVIEW_CHARS: usize = 512;
    let values = row.fields.as_object();
    let mut parts = Vec::new();
    if let Some(values) = values {
        for field in &form.fields {
            let Some(value) = values.get(&field.name) else {
                continue;
            };
            if value.is_null() {
                continue;
            }
            let rendered = displayable_entry_value(value);
            if rendered.is_empty() {
                continue;
            }
            parts.push(format!(
                "{}: {rendered}",
                field.label.as_deref().unwrap_or(&field.name)
            ));
        }
    }
    let preview = parts.join(" · ");
    preview.chars().take(MAX_PREVIEW_CHARS).collect()
}

fn displayable_entry_value(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::Array(_) | Value::Object(_) => serde_json::to_string(value).unwrap_or_default(),
        Value::Null => String::new(),
    }
}

fn validate_storage_id(
    result: std::result::Result<(), ugoite_domain::id::IdentifierError>,
) -> Result<()> {
    result.map_err(|error| AppError::invalid_identifier(error.to_string()).into())
}

fn map_checkpoint_error(error: anyhow::Error) -> anyhow::Error {
    if error
        .chain()
        .any(|cause| cause.to_string().contains("entry revision conflict"))
    {
        return AppError::conflict(
            ErrorCode::RevisionConflict,
            "Entry changed while the checkpoint restore was being published",
        )
        .into();
    }
    if error.chain().any(|cause| {
        cause.downcast_ref::<opendal::Error>().is_some_and(|error| {
            matches!(
                error.kind(),
                opendal::ErrorKind::AlreadyExists | opendal::ErrorKind::ConditionNotMatch
            )
        })
    }) {
        return AppError::conflict(
            ErrorCode::CheckpointAlreadyExists,
            "A checkpoint with this name already exists",
        )
        .into();
    }
    if error
        .chain()
        .any(|cause| cause.downcast_ref::<CheckpointUnavailable>().is_some())
    {
        return AppError::not_found(
            ErrorCode::CheckpointUnavailable,
            "Requested checkpoint is unavailable",
        )
        .into();
    }
    if error
        .chain()
        .any(|cause| cause.downcast_ref::<CheckpointIntegrityError>().is_some())
    {
        return AppError::invalid_input(
            ErrorCode::CheckpointIntegrity,
            "Requested checkpoint failed integrity validation",
        )
        .into();
    }
    error
}

/// Projects stable entry identities onto pin diff changes.
///
/// Checkpoint revisions carry internal coordinates; automation needs the
/// portable Entry ID, taken from either diff side without preferring one.
fn project_pin_diff_entry_ids(diff: &mut Value) {
    if let Some(changes) = diff.get_mut("changes").and_then(Value::as_array_mut) {
        for change in changes {
            let external_id = ["to", "from"].into_iter().find_map(|side| {
                change
                    .get(side)
                    .and_then(|revision| revision.get("entry"))
                    .and_then(|entry| entry.get("external_id"))
                    .and_then(Value::as_str)
                    .filter(|external_id| !external_id.is_empty())
            });
            if let Some(external_id) = external_id {
                change["entry_id"] = Value::String(external_id.to_string());
            }
        }
    }
}

/// Top-level fields accepted by the public Space patch contract. This allow-list
/// is part of the shared validation error contract: unknown fields must be
/// reported as a typed 4xx error, never as an internal error.
pub const ALLOWED_PUBLIC_SPACE_PATCH_FIELDS: &[&str] =
    &["name", "slug", "storage_config", "settings"];

fn invalid_space_patch(code: ErrorCode, message: impl Into<String>) -> anyhow::Error {
    AppError::invalid_input(code, message).into()
}

fn unsupported_space_patch_field_error(unsupported: &[String]) -> anyhow::Error {
    AppError::invalid_input_with_detail(
        ErrorCode::UnsupportedSpacePatchField,
        format!(
            "space patch contains unsupported field(s): {}. Allowed fields: {}",
            unsupported.join(", "),
            ALLOWED_PUBLIC_SPACE_PATCH_FIELDS.join(", ")
        ),
        serde_json::json!({
            "unsupported_fields": unsupported,
            "allowed_fields": ALLOWED_PUBLIC_SPACE_PATCH_FIELDS,
        }),
    )
    .into()
}

pub fn validate_public_space_patch(patch: &Value) -> Result<()> {
    let Some(object) = patch.as_object() else {
        return Err(invalid_space_patch(
            ErrorCode::InvalidInput,
            "space patch must be a JSON object",
        ));
    };
    let mut unsupported: Vec<String> = object
        .keys()
        .filter(|key| !ALLOWED_PUBLIC_SPACE_PATCH_FIELDS.contains(&key.as_str()))
        .cloned()
        .collect();
    unsupported.sort();
    if !unsupported.is_empty() {
        return Err(unsupported_space_patch_field_error(&unsupported));
    }
    if let Some(name) = object.get("name") {
        if name.as_str().is_none_or(|value| value.trim().is_empty()) {
            return Err(invalid_space_patch(
                ErrorCode::InvalidInput,
                "space patch name must be a non-empty string",
            ));
        }
    }
    if let Some(slug) = object.get("slug") {
        let Some(slug) = slug.as_str().filter(|value| !value.trim().is_empty()) else {
            return Err(invalid_space_patch(
                ErrorCode::InvalidInput,
                "space patch slug must be a non-empty string",
            ));
        };
        validate_storage_id(validate_space_id(slug))?;
    }
    if let Some(storage_config) = object.get("storage_config") {
        if !storage_config.is_object() {
            return Err(invalid_space_patch(
                ErrorCode::InvalidInput,
                "space patch storage_config must be an object",
            ));
        }
        if let Some(uri) = storage_config.get("uri") {
            if uri.as_str().is_none_or(|value| value.trim().is_empty()) {
                return Err(invalid_space_patch(
                    ErrorCode::InvalidInput,
                    "space patch storage_config.uri must be a non-empty string",
                ));
            }
        }
    }
    if let Some(settings) = object.get("settings") {
        if !settings.is_object() {
            return Err(invalid_space_patch(
                ErrorCode::InvalidInput,
                "space patch settings must be an object",
            ));
        }
    }
    let reserved_keys: Vec<&str> = patch
        .as_object()
        .map(|object| {
            object
                .keys()
                .map(String::as_str)
                .filter(|key| MEMBERSHIP_MANAGED_SPACE_SETTING_KEYS.contains(key))
                .collect()
        })
        .unwrap_or_default();

    let mut reserved_keys = reserved_keys;
    if let Some(settings_obj) = patch.get("settings").and_then(Value::as_object) {
        for key in settings_obj.keys().map(String::as_str) {
            if MEMBERSHIP_MANAGED_SPACE_SETTING_KEYS.contains(&key) {
                reserved_keys.push(key);
            }
        }
    }
    reserved_keys.sort_unstable();
    reserved_keys.dedup();
    if reserved_keys.is_empty() {
        return Ok(());
    }

    Err(invalid_space_patch(
        ErrorCode::InvalidInput,
        format!(
            "space patch does not allow membership-managed settings keys: {}. Use the dedicated member commands instead.",
            reserved_keys.join(", ")
        ),
    ))
}

#[cfg(test)]
mod public_space_patch_validation_tests {
    use super::{validate_public_space_patch, ALLOWED_PUBLIC_SPACE_PATCH_FIELDS};
    use ugoite_core::error::{ErrorCode, ErrorKind};

    fn typed_error(patch: serde_json::Value) -> ugoite_core::error::AppError {
        let error = validate_public_space_patch(&patch).expect_err("patch must be rejected");
        error
            .downcast::<ugoite_core::error::AppError>()
            .expect("space patch validation must be a typed AppError")
    }

    #[test]
    fn unknown_top_level_field_is_typed_unsupported_field() {
        let error = typed_error(serde_json::json!({"unknown_field": "x"}));
        assert_eq!(error.kind(), ErrorKind::InvalidInput);
        assert_eq!(error.code(), ErrorCode::UnsupportedSpacePatchField);
        let detail = error.detail().expect("detail must be present");
        assert_eq!(
            detail["unsupported_fields"],
            serde_json::json!(["unknown_field"])
        );
        assert_eq!(
            detail["allowed_fields"],
            serde_json::json!(ALLOWED_PUBLIC_SPACE_PATCH_FIELDS)
        );
    }

    #[test]
    fn non_object_and_bad_shapes_are_typed_invalid_input() {
        for patch in [
            serde_json::json!("not-an-object"),
            serde_json::json!({"name": "   "}),
            serde_json::json!({"storage_config": "not-an-object"}),
            serde_json::json!({"settings": []}),
        ] {
            let error = typed_error(patch);
            assert_eq!(error.kind(), ErrorKind::InvalidInput);
            assert_eq!(error.code(), ErrorCode::InvalidInput);
        }
    }

    #[test]
    fn valid_patch_is_accepted() {
        assert!(validate_public_space_patch(&serde_json::json!({"name": "New name"})).is_ok());
    }
}

#[cfg(test)]
mod saved_sql_binding_execution_tests {
    use super::*;

    #[test]
    fn saved_sql_binding_tracks_form_id_across_rename_and_rejects_replacement() {
        let original_id = Uuid::parse_str("01900000-0000-7000-8000-000000000001").unwrap();
        let replacement_id = Uuid::parse_str("01900000-0000-7000-8000-000000000002").unwrap();
        let renamed: FormDefinition = serde_json::from_value(json!({
            "id": original_id.to_string(),
            "version": 1,
            "name": "RenamedTask",
            "fields": [],
            "allow_extra_attributes": true
        }))
        .unwrap();
        let revision = saved_sql::ResolvedSavedSqlRevision {
            sql: "SELECT * FROM \"Task\"".into(),
            variables: json!([]),
            binding_version: Some(1),
            bindings: vec![saved_sql::SqlFormBinding {
                name: "Task".into(),
                form_id: original_id.to_string(),
            }],
        };
        let relation = sql_relation_name(renamed.id);
        let sql = bound_sql_for_revision(
            &revision,
            std::slice::from_ref(&renamed),
            &BTreeMap::from([(relation.clone(), EntryScope::AllCurrent)]),
            &revision.sql,
        )
        .unwrap();
        assert!(
            sql.contains(&relation),
            "the stored alias follows the immutable Form ID"
        );

        let replacement: FormDefinition = serde_json::from_value(json!({
            "id": replacement_id.to_string(),
            "version": 1,
            "name": "Task",
            "fields": [],
            "allow_extra_attributes": true
        }))
        .unwrap();
        let replacement_relation = sql_relation_name(replacement.id);
        let result = bound_sql_for_revision(
            &revision,
            std::slice::from_ref(&replacement),
            &BTreeMap::from([(replacement_relation, EntryScope::AllCurrent)]),
            &revision.sql,
        );
        assert!(
            result.is_err(),
            "same-name replacement cannot satisfy a missing Form ID binding"
        );
    }

    #[test]
    fn prebinding_saved_sql_with_quoted_form_name_has_explicit_diagnostic() {
        let revision = saved_sql::ResolvedSavedSqlRevision {
            sql: "SELECT * FROM \"Expense\"".into(),
            variables: json!([]),
            binding_version: None,
            bindings: Vec::new(),
        };
        let error = bound_sql_for_revision(&revision, &[], &BTreeMap::new(), &revision.sql)
            .expect_err("an old Form name cannot be guessed from the current Space");
        let app_error = error
            .downcast_ref::<AppError>()
            .expect("the compatibility boundary should be a typed input error");
        assert_eq!(app_error.code(), ErrorCode::InvalidInput);
        assert!(app_error
            .message()
            .contains("LEGACY_SQL_BINDING_UNAVAILABLE"));
        assert!(app_error.message().contains("edit and save a new revision"));
    }
}

#[cfg(test)]
mod storage_connection_tests {
    use super::*;

    #[tokio::test]
    async fn probe_accepts_memory_and_local_backends() -> Result<()> {
        let memory = probe_storage_connection(&space::StorageConnectionTestConfig {
            uri: "memory://service-probe".to_string(),
            endpoint: None,
        })
        .await?;
        assert_eq!(memory, json!({"status": "ok", "mode": "memory"}));

        let directory = tempfile::tempdir()?;
        let local = probe_storage_connection(&space::StorageConnectionTestConfig {
            uri: format!("file://{}", directory.path().display()),
            endpoint: None,
        })
        .await?;
        assert_eq!(local, json!({"status": "ok", "mode": "local"}));
        Ok(())
    }

    #[test]
    fn payload_parser_accepts_direct_and_nested_shapes() -> Result<()> {
        let direct = space::StorageConnectionTestConfig::from_payload(&json!({
            "uri": "memory://direct"
        }))?;
        assert_eq!(direct.uri, "memory://direct");

        let nested = space::StorageConnectionTestConfig::from_payload(&json!({
            "storage_config": {
                "uri": "memory://nested",
                "endpoint": null
            }
        }))?;
        assert_eq!(nested.uri, "memory://nested");
        Ok(())
    }

    #[tokio::test]
    async fn invalid_and_unsupported_configuration_is_typed() {
        let missing = space::StorageConnectionTestConfig::from_payload(&json!({}))
            .expect_err("missing URI must be rejected");
        let missing = missing
            .downcast_ref::<AppError>()
            .expect("missing URI must be an AppError");
        assert_eq!(missing.kind(), ugoite_core::error::ErrorKind::InvalidInput);
        assert_eq!(missing.code(), ErrorCode::InvalidInput);

        let unsupported = probe_storage_connection(&space::StorageConnectionTestConfig {
            uri: "ftp://example.test/data".to_string(),
            endpoint: None,
        })
        .await
        .expect_err("unsupported backend must be rejected");
        let unsupported = unsupported
            .downcast_ref::<AppError>()
            .expect("unsupported backend must be an AppError");
        assert_eq!(
            unsupported.kind(),
            ugoite_core::error::ErrorKind::Unimplemented
        );
        assert_eq!(unsupported.code(), ErrorCode::StorageMutationUnavailable);
    }

    #[tokio::test]
    async fn probe_unreachable_endpoint_maps_to_storage_connection_failure() -> Result<()> {
        let operator = Operator::new(
            opendal::services::S3::default()
                .bucket("bucket")
                .root("/")
                .region("us-east-1")
                .endpoint("http://192.0.2.1:9")
                .skip_signature(),
        )?;
        let error = probe_storage_backend(&operator, "s3", Duration::from_millis(50))
            .await
            .expect_err("the unreachable endpoint should fail");

        let app_error = error
            .downcast_ref::<AppError>()
            .expect("probe failure should preserve the storage connection app error");
        assert_eq!(app_error.code(), ErrorCode::StorageConnectionFailed);
        assert!(app_error.message().contains("storage connection failed"));
        Ok(())
    }

    #[test]
    fn endpoint_validation_rejects_blocked_hosts() {
        for endpoint in [
            "http://127.0.0.1:9000",
            "http://172.16.0.1:9000",
            "http://10.0.0.1:9000",
            "http://192.168.1.1:9000",
            "http://169.254.1.1:9000",
            "http://[::]:9000",
            "http://[::1]:9000",
            "http://[fc00::1]:9000",
            "http://[fd12:3456:789a::1]:9000",
            "http://[fe80::1]:9000",
            "http://[::ffff:127.0.0.1]:9000",
            "http://[::ffff:10.0.0.1]:9000",
            "http://[::ffff:169.254.1.1]:9000",
        ] {
            assert!(
                validate_storage_endpoint(Some(endpoint)).is_err(),
                "storage endpoint must be blocked: {endpoint}"
            );
        }
    }

    #[test]
    fn endpoint_validation_allows_public_ip_forms() -> Result<()> {
        for endpoint in [
            "http://192.0.2.1:9000",
            "http://[2001:db8::1]:9000",
            "https://s3.example.test",
        ] {
            assert_eq!(validate_storage_endpoint(Some(endpoint))?, Some(endpoint));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{IcebergWorkspace, PublicationContext, WriteConfig};
    use ugoite_domain::identity::{
        AccessPolicy, Membership, PrincipalKind, PrincipalState, SpacePrincipal, SpaceRole,
    };
    use ugoite_storage::SpaceCatalogStore;

    #[test]
    fn sanitized_space_response_removes_operator_and_storage_secrets() {
        let value = sanitize_space_response(serde_json::json!({
            "id": "local-id",
            "space_uid": "remote-id",
            "slug": "demo",
            "hmac_key": "hmac-secret",
            "hmac_key_id": "key-id",
            "last_rotation": "internal-time",
            "storage_config": {
                "type": "s3",
                "access_key": "access-secret",
                "nested": [{"token": "nested-secret", "region": "test"}]
            },
            "settings": {
                "admin_user_ids": ["internal-user"],
                "theme": "plain"
            }
        }));

        assert_eq!(value["space_uid"], "remote-id");
        assert_eq!(value["slug"], "demo");
        assert_eq!(value["storage_config"]["type"], "s3");
        assert_eq!(value["storage_config"]["nested"][0]["region"], "test");
        assert_eq!(value["settings"]["theme"], "plain");
        for key in ["id", "hmac_key", "hmac_key_id", "last_rotation"] {
            assert!(value.get(key).is_none(), "{key} must be removed");
        }
        assert!(value["storage_config"].get("access_key").is_none());
        assert!(value["storage_config"]["nested"][0].get("token").is_none());
        assert!(value["settings"].get("admin_user_ids").is_none());
    }

    #[test]
    fn change_inspect_target_pages_are_stable_and_gap_free() -> Result<()> {
        let form_id = FormId::from_uuid(Uuid::from_u128(900));
        let targets = (1..=11)
            .map(|index| {
                let entry_id = EntryId::from_uuid(Uuid::from_u128(1000 + index));
                (
                    (form_id, entry_id),
                    ugoite_domain::change_history::ChangeAffectedEntry {
                        form_id,
                        entry_id,
                        before_revision_id: None,
                        after_revision_id: ugoite_domain::id::RevisionId::from_uuid(
                            Uuid::from_u128(2000 + index),
                        ),
                        operation: ugoite_domain::entry::EntryOperation::Upsert,
                        fields: Vec::new(),
                    },
                )
            })
            .collect::<BTreeMap<_, _>>();

        let (first, next_offset) = change_inspect_target_page(targets.clone(), 0, 4)?;
        assert_eq!(next_offset, Some(4));
        let (second, next_offset) =
            change_inspect_target_page(targets.clone(), next_offset.unwrap(), 4)?;
        assert_eq!(next_offset, Some(8));
        let (third, next_offset) =
            change_inspect_target_page(targets.clone(), next_offset.unwrap(), 4)?;
        assert_eq!(next_offset, None);

        let paged_ids = first
            .into_iter()
            .chain(second)
            .chain(third)
            .map(|target| target.entry_id)
            .collect::<Vec<_>>();
        let expected_ids = targets
            .keys()
            .map(|(_, entry_id)| *entry_id)
            .collect::<Vec<_>>();
        assert_eq!(paged_ids, expected_ids);
        assert_eq!(paged_ids.iter().copied().collect::<BTreeSet<_>>().len(), 11);
        Ok(())
    }

    #[tokio::test]
    async fn change_inspect_cursor_rejects_a_changed_read_scope() -> Result<()> {
        let service =
            UgoiteService::new(format!("memory://change-inspect-cursor-{}", Uuid::now_v7()))?;
        let principal_id = Uuid::now_v7();
        let viewer_id = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("change-inspect-cursor", principal_id, "Owner")
            .await?
            .to_string();
        Authorizer::new(service.operator.clone())
            .add_human_member(
                &space_id,
                principal_id,
                SpacePrincipal {
                    principal_id: viewer_id,
                    kind: PrincipalKind::Human,
                    display_name: "History viewer".into(),
                    state: PrincipalState::Active,
                    created_at: Utc::now().to_rfc3339(),
                },
                SpaceRole::Viewer,
            )
            .await?;
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Entry",
                    "fields": {"Body": {"type": "markdown"}},
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        let entry_id = Uuid::now_v7().to_string();
        let created = service
            .create_structured_entry_authorized_for_principals(
                &space_id,
                &entry_id,
                "Entry".into(),
                Vec::new(),
                BTreeMap::from([("Body".into(), json!("body"))]),
                BTreeMap::new(),
                &principal_id.to_string(),
                &[principal_id],
            )
            .await?;
        let change_id = created["change_id"].as_str().unwrap().to_owned();
        let workspace =
            iceberg_store::native_workspace(&service.operator, &service.workspace_path(&space_id))
                .await?;
        let published_change = workspace
            .list_changes()
            .await?
            .into_iter()
            .find(|change| change.change_id == change_id)
            .expect("created Change is published");
        let scopes = service
            .authorized_form_entry_scopes_for_principals(&space_id, &[viewer_id])
            .await?;
        let signing_key = service.sql_query_signing_key(&space_id).await?;
        let cursor = UgoiteService::encode_change_inspect_cursor(
            &ChangeInspectPageToken {
                version: 1,
                space_id: space_id.clone(),
                change_id: change_id.clone(),
                publication: published_change.publication.clone(),
                change: published_change.change.clone(),
                scope_fingerprint: UgoiteService::change_inspect_scope_fingerprint(&scopes),
                limit: 10,
                offset: 0,
                after_target: None,
            },
            &signing_key,
        )?;
        assert!(cursor.starts_with("v1."));
        assert!(UgoiteService::decode_change_inspect_cursor(
            &cursor,
            "another-space",
            &change_id,
            10,
            &signing_key,
        )
        .is_err());
        assert!(UgoiteService::decode_change_inspect_cursor(
            &cursor,
            &space_id,
            "another-change",
            10,
            &signing_key,
        )
        .is_err());
        assert!(UgoiteService::decode_change_inspect_cursor(
            &format!("{cursor}x"),
            &space_id,
            &change_id,
            10,
            &signing_key,
        )
        .is_err());
        assert!(UgoiteService::decode_change_inspect_cursor(
            &cursor,
            &space_id,
            &change_id,
            5,
            &signing_key,
        )
        .is_err());
        let first_page = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(10),
                Some(&cursor),
                &[viewer_id],
            )
            .await?;
        assert_eq!(first_page["targets"].as_array().map(Vec::len), Some(1));

        let v2_cursor = UgoiteService::encode_change_inspect_cursor(
            &ChangeInspectPageToken {
                version: 2,
                space_id: space_id.clone(),
                change_id: change_id.clone(),
                publication: published_change.publication.clone(),
                change: published_change.change.clone(),
                scope_fingerprint: UgoiteService::change_inspect_scope_fingerprint(&scopes),
                limit: 10,
                offset: 0,
                after_target: Some((
                    FormId::from_uuid(Uuid::now_v7()),
                    EntryId::from_uuid(Uuid::now_v7()),
                )),
            },
            &signing_key,
        )?;
        assert!(v2_cursor.starts_with("v2."));
        assert_eq!(v2_cursor.split('.').next(), Some("v2"));
        assert!(UgoiteService::decode_change_inspect_cursor(
            &v2_cursor,
            &space_id,
            &change_id,
            10,
            &signing_key,
        )
        .is_ok());

        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                principal_id,
                &ResourceRef {
                    kind: ResourceKind::Entry,
                    id: entry_id,
                    parent: None,
                },
                AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;
        let error = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(10),
                Some(&cursor),
                &[viewer_id],
            )
            .await
            .expect_err("cursor from an old read scope must be rejected");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed invalid cursor")
                .code(),
            ErrorCode::InvalidInput
        );
        Ok(())
    }

    #[tokio::test]
    async fn change_inspect_traverses_a_multi_entry_change_without_gaps() -> Result<()> {
        let service =
            UgoiteService::new(format!("memory://change-inspect-pages-{}", Uuid::now_v7()))?;
        let principal_id = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("change-inspect-pages", principal_id, "Owner")
            .await?
            .to_string();
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Entry",
                    "fields": {"Body": {"type": "markdown"}},
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Other",
                    "fields": {"Title": {"type": "string"}},
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        let form_version = service.get_form(&space_id, "Entry").await?["version"]
            .as_u64()
            .expect("Form version is numeric") as u32;
        let change_id = Uuid::now_v7().to_string();
        let rows = (1..=11)
            .map(|index| crate::entry::RevisionRow {
                revision_id: Uuid::now_v7().to_string(),
                change_id: change_id.clone(),
                entry_id: Uuid::from_u128(10_000 + index).to_string(),
                parent_revision_id: None,
                timestamp: Utc::now().timestamp_micros() as f64 / 1_000_000.0,
                author: principal_id.to_string(),
                updated_by: principal_id.to_string(),
                deleted_by: None,
                fields: json!({"Body": format!("target-{index}")}),
                extra_attributes: json!({}),
                markdown_checksum: String::new(),
                integrity: crate::entry::IntegrityPayload::default(),
                restored_from: None,
                form_version,
                state: None,
                entry_version: 1,
                operation: "upsert".into(),
                source_kind: "api".into(),
                source_id: None,
                extension_metadata: json!({}),
            })
            .collect::<Vec<_>>();
        let expected_ids = rows
            .iter()
            .map(|row| row.entry_id.clone())
            .collect::<BTreeSet<_>>();
        crate::entry::append_revision_batch_for_form(
            service.operator(),
            &service.workspace_path(&space_id),
            "Entry",
            &rows,
        )
        .await?;

        let first = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(10),
                None,
                &[principal_id],
            )
            .await?;
        assert_eq!(first["summary"]["affected_entry_count"], 11);
        assert_eq!(first["targets"].as_array().map(Vec::len), Some(10));
        let cursor = first["next_cursor"]
            .as_str()
            .expect("first page has a continuation cursor");
        service
            .create_structured_entry_authorized_for_principals(
                &space_id,
                &Uuid::now_v7().to_string(),
                "Entry".into(),
                Vec::new(),
                BTreeMap::from([("Body".into(), json!("unrelated later Change"))]),
                BTreeMap::new(),
                &principal_id.to_string(),
                &[principal_id],
            )
            .await?;
        let second = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(10),
                Some(cursor),
                &[principal_id],
            )
            .await?;
        assert_eq!(second["summary"]["affected_entry_count"], 11);
        assert_eq!(second["targets"].as_array().map(Vec::len), Some(1));
        assert!(second.get("next_cursor").is_none());
        let returned_ids = first["targets"]
            .as_array()
            .unwrap()
            .iter()
            .chain(second["targets"].as_array().unwrap())
            .map(|target| target["entry_id"].as_str().unwrap().to_string())
            .collect::<BTreeSet<_>>();
        assert_eq!(returned_ids, expected_ids);
        Ok(())
    }

    #[tokio::test]
    async fn partial_change_inspection_pages_only_visible_targets_across_forms() -> Result<()> {
        let service = UgoiteService::new(format!(
            "memory://change-inspect-partial-{}",
            Uuid::now_v7()
        ))?;
        let owner_id = Uuid::now_v7();
        let viewer_id = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("change-inspect-partial", owner_id, "Owner")
            .await?
            .to_string();
        Authorizer::new(service.operator.clone())
            .add_human_member(
                &space_id,
                owner_id,
                SpacePrincipal {
                    principal_id: viewer_id,
                    kind: PrincipalKind::Human,
                    display_name: "History viewer".into(),
                    state: PrincipalState::Active,
                    created_at: Utc::now().to_rfc3339(),
                },
                SpaceRole::Viewer,
            )
            .await?;
        for (name, field) in [("Visible", "Body"), ("Hidden", "Secret")] {
            service
                .upsert_form(
                    &space_id,
                    &json!({
                        "name": name,
                        "fields": {(field): {"type": "string"}},
                        "allow_extra_attributes": "deny"
                    }),
                )
                .await?;
        }
        let change_id = Uuid::now_v7().to_string();
        let hidden_change_id = Uuid::now_v7().to_string();
        let append_targets = |form_name: &'static str,
                              field_name: &'static str,
                              form_version: u32,
                              change_id: &str,
                              ids: Vec<Uuid>| {
            let rows = ids
                .into_iter()
                .enumerate()
                .map(|(index, entry_id)| crate::entry::RevisionRow {
                    revision_id: Uuid::now_v7().to_string(),
                    change_id: change_id.to_owned(),
                    entry_id: entry_id.to_string(),
                    parent_revision_id: None,
                    timestamp: Utc::now().timestamp_micros() as f64 / 1_000_000.0,
                    author: owner_id.to_string(),
                    updated_by: owner_id.to_string(),
                    deleted_by: None,
                    fields: json!({(field_name): format!("{form_name}-{index}")}),
                    extra_attributes: json!({}),
                    markdown_checksum: String::new(),
                    integrity: crate::entry::IntegrityPayload::default(),
                    restored_from: None,
                    form_version,
                    state: None,
                    entry_version: 1,
                    operation: "upsert".into(),
                    source_kind: "api".into(),
                    source_id: None,
                    extension_metadata: json!({}),
                })
                .collect::<Vec<_>>();
            (form_name, rows)
        };
        let visible_version = service.get_form(&space_id, "Visible").await?["version"]
            .as_u64()
            .unwrap() as u32;
        let hidden_version = service.get_form(&space_id, "Hidden").await?["version"]
            .as_u64()
            .unwrap() as u32;
        let visible_ids = [
            Uuid::from_u128(40_001),
            Uuid::from_u128(40_002),
            Uuid::from_u128(40_003),
        ];
        let mut visible_rows = append_targets(
            "Visible",
            "Body",
            visible_version,
            &change_id,
            visible_ids.to_vec(),
        )
        .1;
        let before_revision_id = Uuid::now_v7();
        let updated_target = visible_rows
            .iter_mut()
            .find(|row| row.entry_id == visible_ids[0].to_string())
            .expect("first visible target is present");
        updated_target.parent_revision_id = Some(before_revision_id.to_string());
        updated_target.entry_version = 2;
        let mut before_revision = updated_target.clone();
        before_revision.revision_id = before_revision_id.to_string();
        before_revision.change_id = Uuid::now_v7().to_string();
        before_revision.parent_revision_id = None;
        before_revision.entry_version = 1;
        before_revision.fields = json!({"Body": "before"});
        before_revision.timestamp -= 1.0;
        let hidden_id = Uuid::from_u128(50_001);
        crate::entry::append_revision_batch_for_form(
            service.operator(),
            &service.workspace_path(&space_id),
            "Visible",
            &[before_revision],
        )
        .await?;
        for (form_name, rows) in [
            ("Visible", visible_rows),
            append_targets(
                "Hidden",
                "Secret",
                hidden_version,
                &hidden_change_id,
                vec![hidden_id],
            ),
        ] {
            crate::entry::append_revision_batch_for_form(
                service.operator(),
                &service.workspace_path(&space_id),
                form_name,
                &rows,
            )
            .await?;
        }
        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                owner_id,
                &ResourceRef {
                    kind: ResourceKind::Form,
                    id: "Hidden".into(),
                    parent: None,
                },
                ugoite_domain::identity::AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;
        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                owner_id,
                &ResourceRef {
                    kind: ResourceKind::Entry,
                    id: visible_ids[1].to_string(),
                    parent: None,
                },
                ugoite_domain::identity::AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;

        let first = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(1),
                None,
                &[viewer_id],
            )
            .await?;
        assert_eq!(first["target_visibility"], "partial");
        assert!(first.get("summary").is_none());
        assert_eq!(first["targets"].as_array().map(Vec::len), Some(1));
        assert_ne!(first["targets"][0]["entry_id"], hidden_id.to_string());
        assert_eq!(
            first["targets"][0]["before_revision_id"],
            before_revision_id.to_string()
        );
        let cursor = first["next_cursor"]
            .as_str()
            .expect("visible target continues");
        service
            .create_structured_entry_authorized_for_principals(
                &space_id,
                &Uuid::now_v7().to_string(),
                "Visible".into(),
                Vec::new(),
                BTreeMap::from([("Body".into(), json!("later unrelated Change"))]),
                BTreeMap::new(),
                &owner_id.to_string(),
                &[owner_id],
            )
            .await?;
        let second = service
            .inspect_change_authorized_for_principals(
                &space_id,
                &change_id,
                Some(1),
                Some(cursor),
                &[viewer_id],
            )
            .await?;
        assert_eq!(second["targets"].as_array().map(Vec::len), Some(1));
        assert!(second.get("next_cursor").is_none());
        let returned = first["targets"]
            .as_array()
            .unwrap()
            .iter()
            .chain(second["targets"].as_array().unwrap())
            .map(|target| target["entry_id"].as_str().unwrap().to_owned())
            .collect::<BTreeSet<_>>();
        assert_eq!(
            returned,
            [visible_ids[0], visible_ids[2]]
                .iter()
                .map(ToString::to_string)
                .collect()
        );
        let serialized_pages = serde_json::to_string(&[first, second])?;
        assert!(!serialized_pages.contains("Hidden"));
        assert!(!serialized_pages.contains(&visible_ids[1].to_string()));
        Ok(())
    }

    #[tokio::test]
    async fn change_query_revision_budget_bounds_full_and_partial_summaries() -> Result<()> {
        let service =
            UgoiteService::new(format!("memory://change-query-budget-{}", Uuid::now_v7()))?;
        let principal_id = Uuid::now_v7();
        let viewer_id = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("change-query-budget", principal_id, "Owner")
            .await?
            .to_string();
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Entry",
                    "fields": {"Body": {"type": "markdown"}},
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        for index in 0..2 {
            service
                .create_structured_entry_authorized_for_principals(
                    &space_id,
                    &Uuid::from_u128(50_000 + index).to_string(),
                    "Entry".into(),
                    Vec::new(),
                    BTreeMap::from([("Body".into(), json!(format!("entry-{index}")))]),
                    BTreeMap::new(),
                    &principal_id.to_string(),
                    &[principal_id],
                )
                .await?;
        }

        // The newest publication contains two revision rows, so its summary
        // fits. The older Change uses the final row of the page-wide budget;
        // reaching that cap makes its summary explicitly unavailable.
        let complete_page = service
            .query_changes_authorized_for_principals_with_revision_budget(
                &space_id,
                Some(2),
                None,
                ChangeHistoryQuery::default(),
                &[principal_id],
                3,
            )
            .await?;
        let complete_changes = complete_page["changes"].as_array().unwrap();
        assert_eq!(complete_changes.len(), 2);
        assert_eq!(complete_changes[0]["target_visibility"], "complete");
        assert_eq!(complete_changes[0]["summary"]["affected_entry_count"], 1);
        assert_eq!(complete_changes[1]["target_visibility"], "complete");
        assert!(complete_changes[1]["summary"].is_null());
        assert!(complete_changes
            .iter()
            .all(|change| change.get("targets").is_none()));

        Authorizer::new(service.operator.clone())
            .add_human_member(
                &space_id,
                principal_id,
                SpacePrincipal {
                    principal_id: viewer_id,
                    kind: PrincipalKind::Human,
                    display_name: "History viewer".into(),
                    state: PrincipalState::Active,
                    created_at: Utc::now().to_rfc3339(),
                },
                SpaceRole::Viewer,
            )
            .await?;
        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                principal_id,
                &ResourceRef {
                    kind: ResourceKind::Entry,
                    id: Uuid::from_u128(50_000).to_string(),
                    parent: None,
                },
                AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;
        let partial_page = service
            .query_changes_authorized_for_principals_with_revision_budget(
                &space_id,
                Some(2),
                None,
                ChangeHistoryQuery::default(),
                &[viewer_id],
                0,
            )
            .await?;
        let partial_changes = partial_page["changes"].as_array().unwrap();
        assert_eq!(partial_changes.len(), 2);
        assert!(partial_changes.iter().all(|change| {
            change["target_visibility"] == "partial"
                && change["summary"].is_null()
                && change.get("targets").is_none()
                && change.get("target_ids").is_none()
                && change.get("form_ids").is_none()
        }));
        Ok(())
    }

    #[tokio::test]
    async fn onboarding_rejects_pending_slug_claims_omitted_from_discovery() -> Result<()> {
        let service =
            UgoiteService::new(format!("memory://onboarding-pending-{}", Uuid::now_v7()))?;
        let slug = format!("pending-{}", Uuid::now_v7());
        service
            .claim_space_slug(&slug, &Uuid::now_v7().to_string())
            .await?;
        let error = service
            .validate_no_pending_space_claims()
            .await
            .expect_err("live pending claim must not disappear from setup inventory");
        assert!(error.to_string().contains(&slug));
        assert!(service.list_space_ids().await?.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn onboarding_accepts_historical_slug_owner_after_supported_transfer() -> Result<()> {
        let service = UgoiteService::new(format!("memory://onboarding-owner-{}", Uuid::now_v7()))?;
        let slug = format!("owner-{}", Uuid::now_v7());
        let principal_id = Uuid::now_v7();
        let space_uid = service
            .create_space_for_principal(&slug, principal_id, "Owner")
            .await?;
        let transferred_owner = Uuid::now_v7();
        let authorizer = Authorizer::new(service.operator.clone());
        authorizer
            .add_human_member(
                &space_uid.to_string(),
                principal_id,
                SpacePrincipal {
                    principal_id: transferred_owner,
                    kind: PrincipalKind::Human,
                    display_name: "Transferred owner".to_string(),
                    state: PrincipalState::Active,
                    created_at: "2026-09-27T00:00:00Z".to_string(),
                },
                SpaceRole::Viewer,
            )
            .await?;
        authorizer
            .change_role(
                &space_uid.to_string(),
                principal_id,
                transferred_owner,
                SpaceRole::Owner,
            )
            .await?;
        authorizer
            .change_role(
                &space_uid.to_string(),
                principal_id,
                principal_id,
                SpaceRole::Editor,
            )
            .await?;
        assert_eq!(
            service
                .recover_initial_space_claim_target(&slug, space_uid, transferred_owner)
                .await?,
            Some(space_uid.to_string()),
            "a fresh Node must trust the validated active owner, not the historical claimer"
        );
        service
            .bind_initial_space_slug_claim_owner(&slug, space_uid, transferred_owner)
            .await?;
        assert_eq!(
            service
                .read_space_slug_claim(&slug)
                .await?
                .and_then(|claim| claim.owner_principal_id),
            Some(principal_id),
            "ownership transfer must not rewrite historical claim metadata"
        );
        assert_eq!(
            service
                .classify_space_for_node_onboarding(&space_uid.to_string())
                .await?,
            SpaceOnboardingState::ClaimedValid {
                uid: space_uid,
                slug
            }
        );
        Ok(())
    }

    #[tokio::test]
    async fn onboarding_rejects_legacy_layout_when_current_acl_is_absent() -> Result<()> {
        for (suffix, legacy_path, bytes) in [
            ("legacy-marker", "authorization.json", br#"{}"#.as_slice()),
            (
                "membership-setting",
                "settings.json",
                br#"{"default_form":"Entry","members":[]}"#.as_slice(),
            ),
        ] {
            let service = UgoiteService::new(format!(
                "memory://onboarding-absent-acl-{suffix}-{}",
                Uuid::now_v7()
            ))?;
            let slug = format!("legacy-{suffix}-{}", Uuid::now_v7());
            let space_uid = match service.ensure_operator_space(&slug).await? {
                SpaceCreateOutcome::Created(uid) | SpaceCreateOutcome::Existing(uid) => uid,
            };
            let acl_path = format!("spaces/{space_uid}/security/principals.json");
            assert!(matches!(
                service.operator.read(&acl_path).await,
                Err(error) if error.kind() == opendal::ErrorKind::NotFound
            ));
            service
                .operator
                .write(&format!("spaces/{space_uid}/{legacy_path}"), bytes.to_vec())
                .await?;
            let error = service
                .classify_space_for_node_onboarding(&space_uid.to_string())
                .await
                .expect_err("legacy layout must not be classified as portable-unclaimed");
            assert!(
                format!("{error:#}").contains("unsupported Space layout"),
                "{error:#}"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn setup_recovery_rejects_a_slug_bound_to_a_different_fixed_uid() -> Result<()> {
        let service = UgoiteService::new(format!(
            "memory://onboarding-fixed-target-{}",
            Uuid::now_v7()
        ))?;
        let slug = format!("fixed-target-{}", Uuid::now_v7());
        let principal_id = Uuid::now_v7();
        let original_uid = service
            .create_space_for_principal(&slug, principal_id, "Original Owner")
            .await?;
        let expected_uid = Uuid::now_v7();
        let error = service
            .recover_initial_space_claim_target(&slug, expected_uid, principal_id)
            .await
            .expect_err("a retry must not adopt another UID under the intended slug");
        assert!(format!("{error:#}").contains("SPACE_ONBOARDING_TARGET_CONFLICT"));
        assert_eq!(
            service.space_id_by_slug(&slug).await?,
            Some(original_uid.to_string())
        );
        let claim = service
            .read_space_slug_claim(&slug)
            .await?
            .expect("existing claim remains intact");
        assert_eq!(claim.space_id, original_uid.to_string());
        assert_eq!(claim.owner_principal_id, Some(principal_id));
        Ok(())
    }

    #[tokio::test]
    async fn setup_preflight_rejects_released_default_claim() -> Result<()> {
        let service = UgoiteService::new(format!(
            "memory://onboarding-released-default-{}",
            Uuid::now_v7()
        ))?;
        let expected_uid = match service.ensure_operator_space("default").await? {
            SpaceCreateOutcome::Created(uid) | SpaceCreateOutcome::Existing(uid) => uid,
        };
        let principal_id = Uuid::now_v7();
        let path = format!("{SPACE_SLUG_CLAIMS_DIR}default.json");
        let mut claim = service
            .read_space_slug_claim("default")
            .await?
            .expect("operator Space claim");
        claim.state = "released".to_string();
        service
            .operator
            .write(&path, serde_json::to_vec(&claim)?)
            .await?;
        let error = service
            .recover_initial_space_claim_target("default", expected_uid, principal_id)
            .await
            .expect_err("released default claim must fail before setup secret consumption");
        assert!(format!("{error:#}").contains("SPACE_ONBOARDING_TARGET_CONFLICT"));
        assert_eq!(
            service.space_id_by_slug("default").await?,
            Some(expected_uid.to_string())
        );
        Ok(())
    }

    #[tokio::test]
    async fn setup_claim_persists_owner_into_existing_slug_record() -> Result<()> {
        let service = UgoiteService::new(format!(
            "memory://onboarding-bind-slug-owner-{}",
            Uuid::now_v7()
        ))?;
        let slug = format!("bind-owner-{}", Uuid::now_v7());
        let space_uid = match service.ensure_operator_space(&slug).await? {
            SpaceCreateOutcome::Created(uid) | SpaceCreateOutcome::Existing(uid) => uid,
        };
        let principal_id = Uuid::now_v7();
        Authorizer::new(service.operator.clone())
            .initialize_owner(&space_uid.to_string(), space_uid, principal_id, "Owner")
            .await?;
        service
            .bind_initial_space_slug_claim_owner(&slug, space_uid, principal_id)
            .await?;
        let claim = service
            .read_space_slug_claim(&slug)
            .await?
            .expect("portable Space retains its slug claim");
        assert_eq!(claim.owner_principal_id, Some(principal_id));
        assert_eq!(
            service
                .classify_space_for_node_onboarding(&space_uid.to_string())
                .await?,
            SpaceOnboardingState::ClaimedValid {
                uid: space_uid,
                slug
            }
        );
        Ok(())
    }

    #[tokio::test]
    async fn portable_space_claim_creates_missing_local_claim_lock_directory() -> Result<()> {
        let root = tempfile::tempdir()?;
        let service = UgoiteService::new(format!("file://{}", root.path().display()))?;
        let slug = format!("portable-{}", Uuid::now_v7());

        service
            .bind_initial_space_slug_claim_owner(&slug, Uuid::now_v7(), Uuid::now_v7())
            .await?;

        let lock_path = root
            .path()
            .join(SPACE_SLUG_CLAIMS_DIR)
            .join(format!("{slug}.lock"));
        assert!(lock_path.is_file());
        Ok(())
    }

    #[test]
    fn saved_sql_scope_accepts_more_than_normal_read_rows_of_denials() -> Result<()> {
        let principal_id = Uuid::now_v7();
        let mut state = AuthorizationState {
            schema_version: 1,
            space_uid: Uuid::now_v7(),
            principals: [(
                principal_id,
                SpacePrincipal {
                    principal_id,
                    kind: PrincipalKind::Human,
                    display_name: "Owner".to_string(),
                    state: PrincipalState::Active,
                    created_at: "2026-01-01T00:00:00Z".to_string(),
                },
            )]
            .into_iter()
            .collect(),
            memberships: [(
                principal_id,
                Membership {
                    principal_id,
                    role: SpaceRole::Viewer,
                    created_at: "2026-01-01T00:00:00Z".to_string(),
                },
            )]
            .into_iter()
            .collect(),
            policies: BTreeMap::new(),
            policy_history: BTreeMap::new(),
            agents: BTreeMap::new(),
            agent_grants: BTreeMap::new(),
            principal_lifecycle_epochs: [(principal_id, 1)].into_iter().collect(),
            recovery_fences: BTreeMap::new(),
            human_approvals: BTreeMap::new(),
            human_approval_audit_outbox: BTreeMap::new(),
            revision: 1,
        };
        for index in 0..=crate::MAX_NORMAL_READ_ROWS {
            state.policies.insert(
                format!("saved_sql:{index}"),
                ugoite_domain::identity::AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            );
        }
        let scope = UgoiteService::saved_sql_entry_scope_for_state(&state, &[principal_id])?;
        match scope {
            EntryScope::AllExcept(ids) => assert_eq!(ids.len(), crate::MAX_NORMAL_READ_ROWS + 1),
            other => panic!("expected a provider-side exclusion scope, got {other:?}"),
        }
        let error = UgoiteService::saved_sql_entry_scope_for_state(&state, &[])
            .expect_err("an empty authorized principal set must fail closed");
        assert!(error.to_string().contains("at least one principal"));
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_principal_space_creation_preserves_slug_uniqueness() -> Result<()> {
        let first_service = UgoiteService::new("memory://service-space-create-race")?;
        let second_service = UgoiteService::new("memory://service-space-create-race")?;
        let first =
            first_service.create_space_for_principal("race-space", Uuid::now_v7(), "First owner");
        let second =
            second_service.create_space_for_principal("race-space", Uuid::now_v7(), "Second owner");
        let (first_result, second_result) = tokio::join!(first, second);
        assert!(first_result.is_ok() ^ second_result.is_ok());
        let mut matching_spaces = 0;
        for space_id in first_service.list_space_ids().await? {
            if first_service.get_space(&space_id).await?["slug"] == "race-space" {
                matching_spaces += 1;
            }
        }
        assert_eq!(matching_spaces, 1);
        Ok(())
    }

    #[tokio::test]
    async fn non_local_space_mutations_fail_closed_before_storage_writes() -> Result<()> {
        let operator = Operator::new(
            opendal::services::S3::default()
                .bucket("ugoite-test-bucket")
                .region("us-east-1")
                .endpoint("http://127.0.0.1:1"),
        )?;
        let service = UgoiteService::from_operator(operator, "s3://ugoite-test-bucket/space");
        let assert_unavailable = |error: anyhow::Error| {
            let message = error.to_string();
            let app_error = error
                .chain()
                .find_map(|cause| cause.downcast_ref::<ugoite_core::error::AppError>())
                .unwrap_or_else(|| {
                    panic!("non-local mutation returned an untyped error: {message}")
                });
            assert_eq!(
                app_error.code(),
                ugoite_core::error::ErrorCode::StorageMutationUnavailable
            );
            assert!(app_error.message().contains("authoritative"));
        };

        assert_unavailable(
            service
                .create_space("remote-space")
                .await
                .expect_err("create_space must fail before any remote write"),
        );
        assert_unavailable(
            service
                .create_operator_space("remote-space")
                .await
                .expect_err("create_operator_space must fail before any remote write"),
        );
        assert_unavailable(
            service
                .create_space_for_principal("remote-space", Uuid::now_v7(), "Owner")
                .await
                .expect_err("principal Space creation must fail before any remote write"),
        );
        assert_unavailable(
            service
                .patch_space("remote-space", &serde_json::json!({"name": "patched"}))
                .await
                .expect_err("patch_space must fail before any remote write"),
        );
        assert_unavailable(
            service
                .upsert_form("remote-space", &serde_json::json!({"name": "Entry"}))
                .await
                .expect_err("Form mutation must fail before any remote write"),
        );
        assert_unavailable(
            service
                .save_asset("remote-space", "asset.txt", b"asset")
                .await
                .expect_err("Asset mutation must fail before any remote write"),
        );
        assert_unavailable(
            service
                .create_structured_entry_with_receipt(
                    "remote-space",
                    "entry-1",
                    "Entry".into(),
                    Vec::new(),
                    std::collections::BTreeMap::new(),
                    std::collections::BTreeMap::new(),
                    "author",
                )
                .await
                .expect_err("Entry mutation must fail before any remote write"),
        );
        assert_unavailable(
            crate::entry::append_revision_batch_for_form(
                service.operator(),
                "spaces/remote-space",
                "Entry",
                &[],
            )
            .await
            .expect_err("low-level Entry writer must fail before any remote write"),
        );
        assert_unavailable(
            crate::form::upsert_form(
                service.operator(),
                "spaces/remote-space",
                &serde_json::json!({"name": "Entry"}),
            )
            .await
            .expect_err("low-level Form writer must fail before any remote write"),
        );
        assert_unavailable(
            crate::asset::save_asset(
                service.operator(),
                "spaces/remote-space",
                "asset.txt",
                b"asset",
            )
            .await
            .expect_err("low-level Asset writer must fail before any remote write"),
        );
        assert_unavailable(
            crate::audit::append_audit_event(
                service.operator(),
                "remote-space",
                &serde_json::json!({
                    "action": "test",
                    "subject_principal_id": Uuid::now_v7().to_string(),
                }),
                None,
            )
            .await
            .expect_err("low-level audit writer must fail before any remote write"),
        );
        assert_unavailable(
            crate::preferences::patch_user_preferences(
                service.operator(),
                "remote-user",
                &serde_json::json!({"locale": "ja"}),
            )
            .await
            .expect_err("low-level preferences writer must fail before any remote write"),
        );
        assert_unavailable(
            crate::integrity::load_hmac_material(service.operator(), "remote-space")
                .await
                .expect_err("HMAC initialization must fail before any remote write"),
        );
        let integrity_result =
            crate::integrity::RealIntegrityProvider::from_space(service.operator(), "remote-space")
                .await;
        assert_unavailable(
            integrity_result
                .err()
                .expect("integrity initialization must fail before any remote write"),
        );
        let sample_options = crate::sample_data::SampleDataOptions {
            space_id: "remote-space".to_string(),
            scenario: crate::sample_data::DEFAULT_SCENARIO.to_string(),
            entry_count: 1,
            seed: Some(1),
            owner_display_name: None,
        };
        assert_unavailable(
            crate::sample_data::create_sample_space_job(
                service.operator(),
                service.root_uri(),
                &sample_options,
            )
            .await
            .expect_err("sample-job creation must fail before any remote write"),
        );
        let workspace = IcebergWorkspace::open_space(
            SpaceCatalogStore::new(service.operator().clone(), "spaces/remote-space")?,
            ugoite_domain::id::SpaceId::from(Uuid::now_v7()),
            WriteConfig::default(),
        )
        .await?;
        assert_unavailable(
            workspace
                .commit(PublicationContext::with_command_digest(
                    "remote-command",
                    "test.remote",
                    "remote-digest",
                ))
                .expect_err("coordinator creation must fail before any remote write"),
        );
        Ok(())
    }

    #[tokio::test]
    async fn slug_claim_recovery_reuses_uuid_after_bootstrap_interruption() -> Result<()> {
        let service = UgoiteService::new("memory://slug-claim-recovery")?;
        let space_uid = Uuid::now_v7();
        service
            .claim_space_slug("recoverable", &space_uid.to_string())
            .await?;
        service
            .expire_space_slug_claim_for_test("recoverable")
            .await?;

        let recovered = service
            .recover_space_id_by_slug("recoverable")
            .await?
            .context("claim-backed Space should be recoverable")?;
        assert_eq!(recovered, space_uid.to_string());
        assert_eq!(service.get_space(&recovered).await?["slug"], "recoverable");
        assert!(
            service
                .operator
                .exists("spaces/.ugoite-space-slug-claims/recoverable.committed")
                .await?
        );
        Ok(())
    }

    #[tokio::test]
    async fn principal_space_claim_recovery_restores_owner_after_scaffold_crash() -> Result<()> {
        let service = UgoiteService::new("memory://principal-slug-claim-recovery")?;
        let space_uid = Uuid::now_v7();
        let principal_id = Uuid::now_v7();
        let space_name = "復旧ノート 📝";
        service
            .claim_space_slug_with_owner_and_name(
                "principal-recovery",
                &space_uid.to_string(),
                Some((principal_id, "Recovered owner".to_string())),
                space_name,
            )
            .await?;
        space::create_space_with_identity_and_name(
            service.operator(),
            space_uid,
            "principal-recovery",
            space_name,
            service.root_uri(),
        )
        .await?;
        service
            .operator
            .delete(&format!("spaces/{space_uid}/meta.json"))
            .await?;
        service
            .expire_space_slug_claim_for_test("principal-recovery")
            .await?;

        assert_eq!(
            service
                .recover_space_id_by_slug("principal-recovery")
                .await?,
            Some(space_uid.to_string())
        );
        assert_eq!(
            service.get_space(&space_uid.to_string()).await?["name"],
            space_name
        );
        let state = Authorizer::new(service.operator().clone())
            .state(&space_uid.to_string())
            .await?;
        assert!(state.principals.contains_key(&principal_id));
        assert_eq!(
            state
                .memberships
                .get(&principal_id)
                .map(|membership| membership.role.clone()),
            Some(SpaceRole::Owner)
        );
        Ok(())
    }

    #[tokio::test]
    async fn live_space_slug_claim_is_not_recovered_or_released() -> Result<()> {
        let service = UgoiteService::new("memory://live-space-slug-claim")?;
        service.claim_space_slug("live-claim", "live-claim").await?;

        let incomplete_uid = Uuid::now_v7();
        service
            .claim_space_slug("live-incomplete", &incomplete_uid.to_string())
            .await?;
        space::create_space_with_identity(
            service.operator(),
            incomplete_uid,
            "live-incomplete",
            service.root_uri(),
        )
        .await?;
        service
            .operator
            .delete(&format!("spaces/{incomplete_uid}/settings.json"))
            .await?;

        service.recover_pending_space_claims().await?;
        assert_eq!(service.recover_space_id_by_slug("live-claim").await?, None);
        assert!(service.list_space_ids().await?.is_empty());
        assert!(
            service
                .operator
                .exists("spaces/.ugoite-space-slug-claims/live-claim.json")
                .await?
        );
        Ok(())
    }

    #[tokio::test]
    async fn startup_claim_recovery_precedes_strict_space_listing() -> Result<()> {
        let service = UgoiteService::new("memory://startup-space-claim-recovery")?;
        let space_uid = Uuid::now_v7();
        service
            .claim_space_slug("startup-recover", &space_uid.to_string())
            .await?;
        space::create_space_with_identity(
            service.operator(),
            space_uid,
            "startup-recover",
            service.root_uri(),
        )
        .await?;
        service
            .operator
            .delete(&format!("spaces/{space_uid}/settings.json"))
            .await?;
        service
            .expire_space_slug_claim_for_test("startup-recover")
            .await?;

        service.recover_pending_space_claims().await?;
        let space_ids = service.list_space_ids().await?;
        assert_eq!(space_ids, vec![space_uid.to_string()]);
        Ok(())
    }

    #[tokio::test]
    async fn live_mismatched_claim_does_not_hide_complete_space() -> Result<()> {
        let service = UgoiteService::new("memory://live-mismatched-space-claim")?;
        let space_uid = service.create_operator_space("actual-slug").await?;
        service
            .claim_space_slug("different-slug", &space_uid.to_string())
            .await?;

        assert_eq!(service.list_space_ids().await?, vec![space_uid.to_string()]);
        Ok(())
    }

    #[tokio::test]
    async fn unclaimed_incomplete_space_is_not_hidden_by_claim_recovery() -> Result<()> {
        let service = UgoiteService::new("memory://unclaimed-incomplete-space")?;
        let space_uid = Uuid::now_v7();
        space::create_space_with_identity(
            service.operator(),
            space_uid,
            "unclaimed-corrupt",
            service.root_uri(),
        )
        .await?;
        service
            .operator
            .delete(&format!("spaces/{space_uid}/settings.json"))
            .await?;

        service.recover_pending_space_claims().await?;
        let error = service
            .list_space_ids()
            .await
            .expect_err("unclaimed incomplete Space must remain visible as corruption");
        assert!(error.to_string().contains("incomplete Space bootstrap"));
        Ok(())
    }

    #[tokio::test]
    async fn non_v7_identity_claim_is_rejected_before_recovery() -> Result<()> {
        let service = UgoiteService::new("memory://slug-claim-v4")?;
        let space_id = Uuid::new_v4().to_string();
        service
            .claim_space_slug("invalid-identity", &space_id)
            .await?;

        let error = service
            .recover_space_id_by_slug("invalid-identity")
            .await
            .expect_err("UUIDv4 identity claims must fail closed");
        assert!(error.to_string().contains("must use a UUIDv7"));
        Ok(())
    }

    #[tokio::test]
    async fn space_slug_rename_claims_new_slug_and_releases_old_slug() -> Result<()> {
        let service = UgoiteService::new("memory://slug-rename")?;
        let space_uid = service.create_operator_space("before-rename").await?;
        let space_id = space_uid.to_string();

        service
            .patch_space(&space_id, &json!({"slug": "after-rename"}))
            .await?;

        assert_eq!(
            service.space_id_by_slug("after-rename").await?,
            Some(space_id.clone())
        );
        assert_eq!(service.space_id_by_slug("before-rename").await?, None);
        assert!(
            !service
                .operator
                .exists("spaces/.ugoite-space-slug-claims/before-rename.json")
                .await?
        );
        Ok(())
    }

    #[tokio::test]
    async fn pending_rename_claim_before_metadata_swap_is_released() -> Result<()> {
        let service = UgoiteService::new("memory://slug-rename-recovery-window")?;
        let space_uid = service.create_operator_space("rename-before").await?;
        service
            .claim_space_slug("rename-after", &space_uid.to_string())
            .await?;
        service
            .expire_space_slug_claim_for_test("rename-after")
            .await?;

        assert_eq!(
            service.recover_space_id_by_slug("rename-after").await?,
            None
        );
        assert_eq!(
            service.space_id_by_slug("rename-before").await?,
            Some(space_uid.to_string())
        );
        assert!(
            !service
                .operator
                .exists("spaces/.ugoite-space-slug-claims/rename-after.json")
                .await?
        );
        Ok(())
    }

    #[tokio::test]
    async fn legacy_slug_space_rename_keeps_legacy_directory_identity() -> Result<()> {
        let service = UgoiteService::new("memory://legacy-slug-rename")?;
        service.create_space("legacy-before").await?;

        service
            .patch_space("legacy-before", &json!({"slug": "legacy-after"}))
            .await?;

        assert_eq!(
            service.space_id_by_slug("legacy-after").await?,
            Some("legacy-before".to_string())
        );
        assert_eq!(service.space_id_by_slug("legacy-before").await?, None);
        Ok(())
    }

    #[tokio::test]
    async fn concurrent_space_renames_have_one_metadata_winner() -> Result<()> {
        let first_service = UgoiteService::new("memory://service-space-rename-race")?;
        let second_service = UgoiteService::new("memory://service-space-rename-race")?;
        let space_id = first_service.create_operator_space("rename-source").await?;
        let space_id = space_id.to_string();

        let left_patch = json!({"slug": "rename-left"});
        let right_patch = json!({"slug": "rename-right"});
        let first = space::patch_space_if_slug(
            first_service.operator(),
            &space_id,
            &left_patch,
            "rename-source",
        );
        let second = space::patch_space_if_slug(
            second_service.operator(),
            &space_id,
            &right_patch,
            "rename-source",
        );
        let (first_result, second_result) = tokio::join!(first, second);
        assert!(first_result.is_ok() ^ second_result.is_ok());

        let final_slug = first_service.get_space(&space_id).await?["slug"]
            .as_str()
            .context("winning Space slug")?
            .to_string();
        assert!(matches!(
            final_slug.as_str(),
            "rename-left" | "rename-right"
        ));
        Ok(())
    }

    #[tokio::test]
    async fn duplicate_space_uids_are_rejected_during_slug_scan() -> Result<()> {
        let operator = operator_from_uri("memory://service-duplicate-space-uid")?;
        space::create_space(&operator, "first-space", "/tmp").await?;
        space::create_space(&operator, "second-space", "/tmp").await?;
        let first_meta: Value = serde_json::from_slice(
            &operator
                .read("spaces/first-space/meta.json")
                .await?
                .to_vec(),
        )?;
        let mut second_meta: Value = serde_json::from_slice(
            &operator
                .read("spaces/second-space/meta.json")
                .await?
                .to_vec(),
        )?;
        second_meta["space_uid"] = first_meta["space_uid"].clone();
        operator
            .write(
                "spaces/second-space/meta.json",
                serde_json::to_vec(&second_meta)?,
            )
            .await?;
        let service =
            UgoiteService::from_operator(operator, "memory://service-duplicate-space-uid");
        let error = service
            .space_id_by_slug("does-not-exist")
            .await
            .expect_err("duplicate immutable Space UIDs must fail closed");
        assert!(error.to_string().contains("duplicate immutable space_uid"));
        Ok(())
    }

    #[tokio::test]
    async fn ensure_operator_space_is_idempotent_for_same_slug() -> Result<()> {
        let service = UgoiteService::new("memory://ensure-operator-space")?;
        let first = service.ensure_operator_space("retry-space").await?;
        assert!(first.created());
        let first_id = first.space_id();
        let second = service.ensure_operator_space("retry-space").await?;
        assert!(!second.created());
        assert_eq!(second.space_id(), first_id);
        // Strict primitive stays fail-closed on retry.
        let error = service
            .create_operator_space("retry-space")
            .await
            .expect_err("strict create must still conflict");
        assert_eq!(
            error
                .downcast_ref::<ugoite_core::error::AppError>()
                .expect("typed conflict")
                .code_str(),
            "SPACE_ALREADY_EXISTS"
        );
        Ok(())
    }

    #[tokio::test]
    async fn ensure_operator_space_stays_fail_closed() -> Result<()> {
        // Live pending claim: another writer may still be bootstrapping.
        let service = UgoiteService::new("memory://ensure-fail-closed-pending")?;
        service
            .claim_space_slug("pending-space", &Uuid::now_v7().to_string())
            .await?;
        let error = service
            .ensure_operator_space("pending-space")
            .await
            .expect_err("live pending claim must conflict");
        assert_eq!(
            error
                .downcast_ref::<ugoite_core::error::AppError>()
                .expect("typed conflict")
                .code_str(),
            "SPACE_ALREADY_EXISTS"
        );

        // Account-owned claim is never operator-local.
        let service = UgoiteService::new("memory://ensure-fail-closed-owner")?;
        service
            .claim_space_slug_with_owner_and_name(
                "owned-space",
                &Uuid::now_v7().to_string(),
                Some((Uuid::now_v7(), "Owner".to_string())),
                "owned-space",
            )
            .await?;
        let error = service
            .ensure_operator_space("owned-space")
            .await
            .expect_err("account-owned claim must conflict without mutating state");
        assert_eq!(
            error
                .downcast_ref::<ugoite_core::error::AppError>()
                .expect("typed conflict")
                .code_str(),
            "SPACE_ALREADY_EXISTS"
        );

        // Slug/immutable-ID mismatch stays a conflict.
        let service = UgoiteService::new("memory://ensure-fail-closed-mismatch")?;
        let space_uid = service.create_operator_space("actual-slug").await?;
        service
            .claim_space_slug("different-slug", &space_uid.to_string())
            .await?;
        let error = service
            .ensure_operator_space("different-slug")
            .await
            .expect_err("mismatched claim must conflict");
        assert_eq!(
            error
                .downcast_ref::<ugoite_core::error::AppError>()
                .expect("typed conflict")
                .code_str(),
            "SPACE_ALREADY_EXISTS"
        );

        // Broken bootstrap surfaces the validation error, never Existing.
        let service = UgoiteService::new("memory://ensure-fail-closed-broken")?;
        let space_uid = service
            .ensure_operator_space("broken-space")
            .await?
            .space_id();
        service
            .operator
            .delete(&format!("spaces/{space_uid}/settings.json"))
            .await?;
        service
            .ensure_operator_space("broken-space")
            .await
            .expect_err("broken bootstrap must not converge to Existing");

        // Legacy non-UUID directories are not operator idempotency targets.
        let service = UgoiteService::new("memory://ensure-fail-closed-legacy")?;
        space::create_space(service.operator(), "legacy-space", service.root_uri()).await?;
        let error = service
            .ensure_operator_space("legacy-space")
            .await
            .expect_err("legacy ID must conflict");
        assert_eq!(
            error
                .downcast_ref::<ugoite_core::error::AppError>()
                .expect("typed conflict")
                .code_str(),
            "SPACE_ALREADY_EXISTS"
        );
        Ok(())
    }

    fn batch_create(entry_id: &str) -> ApplyOperation {
        ApplyOperation::Create {
            id: Some(entry_id.to_string()),
            form: "Entry".to_string(),
            tags: Vec::new(),
            fields: [("Body".to_string(), Value::String("content".to_string()))]
                .into_iter()
                .collect(),
            extra_attributes: Default::default(),
        }
    }

    async fn batch_test_space(slug_suffix: &str) -> anyhow::Result<(UgoiteService, String, Uuid)> {
        let service = UgoiteService::new(format!("memory://batch-safety-{slug_suffix}"))?;
        let principal = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal(&format!("batch-{slug_suffix}"), principal, "Owner")
            .await?
            .to_string();
        Ok((service, space_id, principal))
    }

    /// Append one manual multi-Entry Change through the workspace commit path,
    /// mirroring how a single Change can touch several Entries of one Form.
    async fn append_manual_entry_updates(
        service: &UgoiteService,
        space_id: &str,
        principal: Uuid,
        change_id: &str,
        updates: &[(&str, &str)],
    ) -> anyhow::Result<()> {
        let workspace =
            iceberg_store::native_workspace(&service.operator, &service.workspace_path(space_id))
                .await?;
        let form = workspace
            .list_forms()
            .await?
            .into_iter()
            .find(|form| form.name == "Entry")
            .expect("Entry form exists");
        let body_field = form
            .fields
            .iter()
            .find(|field| field.name == "Body")
            .expect("Body field exists")
            .id;
        let provider =
            crate::integrity::RealIntegrityProvider::from_space(&service.operator, space_id)
                .await?;
        let current = workspace.read_revisions(form.id).await?;
        let change = ugoite_domain::change::ChangeCommand {
            change_id: change_id.to_string(),
            run_id: None,
            actor_principal_id: principal.to_string(),
            requested_by_principal_id: None,
            message: Some(format!("manual update {updates:?}")),
            reverts_change_id: None,
            source: None,
            created_at_micros: chrono::Utc::now().timestamp_micros(),
        };
        let mut changed = Vec::new();
        for (id, body) in updates {
            let previous = current
                .iter()
                .filter(|revision| revision.entry.external_id == *id)
                .max_by_key(|revision| revision.entry_version)
                .expect("current Entry revision exists");
            let mut revision = previous.clone();
            let committed_at_micros = chrono::Utc::now().timestamp_micros();
            revision.revision_id = ugoite_domain::id::RevisionId::from_uuid(Uuid::now_v7());
            revision.parent_revision_id = Some(previous.revision_id);
            revision.entry_version = previous.entry_version + 1;
            revision.change_id = change.change_id.clone();
            revision.expected_version = Some(previous.entry_version);
            revision.operation = ugoite_domain::entry::EntryOperation::Upsert;
            revision.committed_at_micros = committed_at_micros;
            revision.author_id = principal.to_string();
            revision.entry.updated_at_micros = committed_at_micros;
            revision.entry.updated_by = principal.to_string();
            revision.values.insert(
                body_field,
                ugoite_domain::entry::FieldValue::String((*body).to_string()),
            );
            revision.entry.integrity =
                crate::entry::integrity_for_domain_revision(&form, &revision, &provider)?;
            changed.push(revision);
        }
        let context = crate::publication_context_for_change(
            &change,
            "entry.update",
            &serde_json::json!({"test": "manual-entry-updates"}),
        )?;
        workspace
            .commit(context)?
            .append_revisions(form.id, changed)
            .await?;
        Ok(())
    }

    #[tokio::test]
    async fn run_inspection_is_bounded_and_follows_reverse_publication_order() -> anyhow::Result<()>
    {
        let (service, space_id, principal) = batch_test_space("run-inspect").await?;
        for entry_id in ["run-inspect-first", "run-inspect-second"] {
            service
                .apply_operations(
                    &space_id,
                    vec![batch_create(entry_id)],
                    &principal.to_string(),
                    &[principal],
                    Some("run-inspect-run"),
                    None,
                )
                .await?;
        }

        let first = service
            .inspect_run(&space_id, "run-inspect-run", Some(1), None)
            .await?;
        assert_eq!(first["run_id"], "run-inspect-run");
        assert_eq!(first["changes"].as_array().map(Vec::len), Some(1));
        assert_eq!(first["changes"][0]["change"]["run_id"], "run-inspect-run");
        let cursor = first["next_cursor"]
            .as_str()
            .expect("first page has a cursor");

        let mut inspected = first["changes"]
            .as_array()
            .expect("first page has changes")
            .clone();
        let mut next_cursor = Some(cursor.to_string());
        let mut pages = 1;
        while let Some(cursor) = next_cursor {
            let page = service
                .inspect_run(&space_id, "run-inspect-run", Some(1), Some(&cursor))
                .await?;
            let changes = page["changes"].as_array().expect("page has changes");
            assert!(changes.len() <= 1);
            inspected.extend(changes.iter().cloned());
            next_cursor = page["next_cursor"].as_str().map(str::to_string);
            pages += 1;
            assert!(pages <= 16, "Run inspection cursor did not terminate");
        }
        assert_eq!(inspected.len(), 2);
        assert_ne!(inspected[0]["change_id"], inspected[1]["change_id"]);
        assert!(
            inspected[0]["generation"]
                .as_u64()
                .expect("generation is numeric")
                > inspected[1]["generation"]
                    .as_u64()
                    .expect("generation is numeric")
        );

        let authorized = service
            .inspect_run_authorized_for_principals(
                &space_id,
                "run-inspect-run",
                Some(10),
                None,
                &[principal],
            )
            .await?;
        assert_eq!(authorized["changes"].as_array().map(Vec::len), Some(2));
        assert!(authorized["changes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| { row.get("target_visibility").is_some() && row.get("summary").is_some() }));
        let oversized_cursor = "x".repeat(16_385);
        let error = service
            .inspect_run(
                &space_id,
                "run-inspect-run",
                Some(1),
                Some(&oversized_cursor),
            )
            .await
            .expect_err("oversized Run cursor is rejected before decode");
        assert!(error.to_string().contains("16384 bytes"));
        Ok(())
    }

    #[tokio::test]
    async fn batch_rejects_mixed_remove_before_first_write() -> anyhow::Result<()> {
        let (service, space_id, principal) = batch_test_space("mixed-remove").await?;
        // A Remove mixed with any other operation is rejected pre-persistence
        // (mirrors the server 422 INVALID_INPUT), so no partial mutation.
        let error = service
            .apply_operations(
                &space_id,
                vec![
                    batch_create("batch-entry-1"),
                    ApplyOperation::Remove {
                        id: "batch-entry-1".to_string(),
                    },
                ],
                &principal.to_string(),
                &[principal],
                Some("run-mixed-remove"),
                None,
            )
            .await
            .expect_err("mixed remove must be rejected pre-persistence");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed reject")
                .code(),
            ErrorCode::InvalidInput
        );
        let missing = service
            .entry_history(&space_id, "batch-entry-1")
            .await
            .expect_err("rejected batch must leave no partial mutation");
        assert_eq!(
            missing
                .downcast_ref::<AppError>()
                .expect("typed missing")
                .code(),
            ErrorCode::EntryNotFound
        );
        Ok(())
    }

    #[tokio::test]
    async fn batch_rejects_empty_and_bad_version_token_pre_write() -> anyhow::Result<()> {
        let (service, space_id, principal) = batch_test_space("pre-validate").await?;
        let error = service
            .apply_operations(
                &space_id,
                vec![],
                &principal.to_string(),
                &[principal],
                Some("run-empty"),
                None,
            )
            .await
            .expect_err("empty batch must be rejected");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed reject")
                .code(),
            ErrorCode::InvalidInput
        );
        // A blank version token fails identifier pre-validation before the
        // leading Create writes, so the batch leaves nothing behind.
        let error = service
            .apply_operations(
                &space_id,
                vec![
                    batch_create("batch-entry-2"),
                    ApplyOperation::Update {
                        id: "batch-entry-2".to_string(),
                        version_token: String::new(),
                        form: Some("Entry".to_string()),
                        tags: Some(Vec::new()),
                        fields: [("Body".to_string(), Value::String("content".to_string()))]
                            .into_iter()
                            .collect(),
                        extra_attributes: Default::default(),
                    },
                ],
                &principal.to_string(),
                &[principal],
                Some("run-bad-token"),
                None,
            )
            .await
            .expect_err("bad version token must be rejected pre-persistence");
        assert!(
            error.downcast_ref::<AppError>().is_some(),
            "reject stays typed: {error:#}"
        );
        let missing = service
            .entry_history(&space_id, "batch-entry-2")
            .await
            .expect_err("rejected batch must leave no partial mutation");
        assert_eq!(
            missing
                .downcast_ref::<AppError>()
                .expect("typed missing")
                .code(),
            ErrorCode::EntryNotFound
        );
        Ok(())
    }

    #[tokio::test]
    async fn batch_run_id_groups_and_undo_run_resumes_idempotently() -> anyhow::Result<()> {
        // run_id is grouping metadata, not an idempotency key: repeating a
        // batch appends new Changes under the same Run. The idempotent path
        // for a repeated Run is undo_run, which resumes (second call reverts
        // zero Changes).
        let (service, space_id, principal) = batch_test_space("run-group").await?;
        for entry_id in ["batch-a", "batch-b"] {
            service
                .apply_operations(
                    &space_id,
                    vec![batch_create(entry_id)],
                    &principal.to_string(),
                    &[principal],
                    Some("run-batch-undo"),
                    Some("batch message"),
                )
                .await?;
        }
        let before_preview = service.list_changes(&space_id).await?;
        let preview = service
            .preview_undo_run_authorized_for_principals(
                &space_id,
                "run-batch-undo",
                &principal.to_string(),
                &[principal],
            )
            .await?;
        assert_eq!(preview["ready"], true);
        assert_eq!(preview["complete"], true);
        assert_eq!(preview["committed_change_count"], 2);
        assert_eq!(preview["pending_change_count"], 2);
        assert_eq!(preview["already_reverted_count"], 0);
        let preview_changes = preview["changes"].as_array().unwrap();
        assert_eq!(preview_changes.len(), 2);
        assert_eq!(preview_changes[0]["state"], "ready");
        assert_eq!(preview_changes[1]["state"], "ready");
        assert!(
            preview_changes[0]["generation"].as_u64().unwrap()
                > preview_changes[1]["generation"].as_u64().unwrap()
        );
        assert_eq!(service.list_changes(&space_id).await?, before_preview);
        let undone = service
            .undo_run(&space_id, "run-batch-undo", &principal.to_string())
            .await?;
        assert_eq!(
            undone.get("reverted_change_count").and_then(Value::as_u64),
            Some(2)
        );
        let resumed = service
            .undo_run(&space_id, "run-batch-undo", &principal.to_string())
            .await?;
        assert_eq!(
            resumed.get("reverted_change_count").and_then(Value::as_u64),
            Some(0)
        );
        let completed_preview = service
            .preview_undo_run_authorized_for_principals(
                &space_id,
                "run-batch-undo",
                &principal.to_string(),
                &[principal],
            )
            .await?;
        assert_eq!(completed_preview["ready"], false);
        assert_eq!(completed_preview["pending_change_count"], 0);
        assert_eq!(completed_preview["already_reverted_count"], 2);
        assert!(completed_preview["changes"]
            .as_array()
            .unwrap()
            .iter()
            .all(|change| change["state"] == "already_reverted"));
        Ok(())
    }

    #[tokio::test]
    async fn run_undo_preview_stops_after_a_conflict_without_writes() -> anyhow::Result<()> {
        let (service, space_id, principal) = batch_test_space("run-preview-conflict").await?;
        let run_id = "run-preview-conflict";
        let created = service
            .apply_operations(
                &space_id,
                vec![batch_create("preview-entry")],
                &principal.to_string(),
                &[principal],
                Some(run_id),
                Some("create in Run"),
            )
            .await?;
        let create_revision = created["operations"][0]["revision_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let update = |version_token: String, body: &str| ApplyOperation::Update {
            id: "preview-entry".into(),
            version_token,
            form: Some("Entry".into()),
            tags: Some(Vec::new()),
            fields: [("Body".into(), Value::String(body.into()))]
                .into_iter()
                .collect(),
            extra_attributes: Default::default(),
        };
        let updated = service
            .apply_operations(
                &space_id,
                vec![update(create_revision, "Run update")],
                &principal.to_string(),
                &[principal],
                Some(run_id),
                Some("update in Run"),
            )
            .await?;
        let update_revision = updated["operations"][0]["revision_id"]
            .as_str()
            .unwrap()
            .to_owned();
        service
            .apply_operations(
                &space_id,
                vec![update(update_revision, "external update")],
                &principal.to_string(),
                &[principal],
                Some("run-outside-preview"),
                Some("conflicting later update"),
            )
            .await?;

        let before_preview = service.list_changes(&space_id).await?;
        let preview = service
            .preview_undo_run_authorized_for_principals(
                &space_id,
                run_id,
                &principal.to_string(),
                &[principal],
            )
            .await?;
        assert_eq!(preview["ready"], false);
        assert_eq!(preview["complete"], true);
        assert_eq!(preview["pending_change_count"], 2);
        let planned = preview["changes"].as_array().unwrap();
        assert_eq!(planned.len(), 2);
        assert_eq!(planned[0]["state"], "blocked");
        assert_eq!(planned[1]["state"], "not_reached");
        assert_eq!(service.list_changes(&space_id).await?, before_preview);
        Ok(())
    }

    #[tokio::test]
    async fn change_revert_rechecks_resource_update_authorization() -> anyhow::Result<()> {
        let (service, space_id, owner) = batch_test_space("revert-resource-authorization").await?;
        let editor = Uuid::now_v7();
        Authorizer::new(service.operator.clone())
            .add_human_member(
                &space_id,
                owner,
                SpacePrincipal {
                    principal_id: editor,
                    kind: PrincipalKind::Human,
                    display_name: "Editor".into(),
                    state: PrincipalState::Active,
                    created_at: Utc::now().to_rfc3339(),
                },
                SpaceRole::Editor,
            )
            .await?;
        let entry_id = "revert-auth-entry";
        let created = service
            .apply_operations(
                &space_id,
                vec![batch_create(entry_id)],
                &editor.to_string(),
                &[editor],
                Some("run-revert-auth"),
                Some("create for authorization test"),
            )
            .await?;
        let change_id = created["operations"][0]["change_id"]
            .as_str()
            .expect("create returns canonical Change identity")
            .to_owned();
        service
            .undo_run(&space_id, "run-revert-auth", &editor.to_string())
            .await?;
        let changes_before_revocation = service.list_changes(&space_id).await?;
        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                owner,
                &ResourceRef {
                    kind: ResourceKind::Entry,
                    id: entry_id.into(),
                    parent: None,
                },
                AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;

        let preview_error = service
            .preview_revert_change_authorized_for_principals(
                &space_id,
                &change_id,
                &editor.to_string(),
                &[editor],
            )
            .await
            .expect_err("resource-level Update revocation blocks preview");
        assert_eq!(
            preview_error
                .downcast_ref::<AppError>()
                .expect("typed preview authorization error")
                .code(),
            ErrorCode::Forbidden
        );
        let error = service
            .revert_change_authorized_for_principals(
                &space_id,
                &change_id,
                &editor.to_string(),
                None,
                None,
                &[editor],
            )
            .await
            .expect_err("resource-level Update revocation blocks Change revert");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed authorization error")
                .code(),
            ErrorCode::Forbidden
        );
        let run_preview_error = service
            .preview_undo_run_authorized_for_principals(
                &space_id,
                "run-revert-auth",
                &editor.to_string(),
                &[editor],
            )
            .await
            .expect_err("resource-level Update revocation blocks already-reverted preview rows");
        assert_eq!(
            run_preview_error
                .downcast_ref::<AppError>()
                .expect("typed Run preview authorization error")
                .code(),
            ErrorCode::Forbidden
        );
        assert_eq!(
            service.list_changes(&space_id).await?,
            changes_before_revocation
        );
        Ok(())
    }

    #[tokio::test]
    async fn multi_entry_change_revert_publishes_no_partial_inverse_when_one_target_is_denied(
    ) -> anyhow::Result<()> {
        let service = UgoiteService::new("memory://multi-target-revert-auth")?;
        let owner = Uuid::now_v7();
        let editor = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("multi-target-revert", owner, "Owner")
            .await?
            .to_string();
        let (_, lease) = Authorizer::new(service.operator.clone())
            .acquire_state_lease(&space_id)
            .await?;
        lease.prepare_mutation().await?;
        crate::authorization::with_authorization_write_fence(
            lease.write_fence(),
            service.upsert_form(
                &space_id,
                &serde_json::json!({
                    "name": "MultiTargetNote",
                    "fields": {"Body": {"type": "markdown", "required": true}}
                }),
            ),
        )
        .await?;
        drop(lease);
        for id in ["multi-target-a", "multi-target-z"] {
            service
                .create_structured_entry_authorized_for_principals(
                    &space_id,
                    id,
                    "MultiTargetNote".to_string(),
                    Vec::new(),
                    [("Body".to_string(), Value::String("before".to_string()))]
                        .into_iter()
                        .collect(),
                    BTreeMap::new(),
                    &owner.to_string(),
                    &[owner],
                )
                .await?;
        }
        Authorizer::new(service.operator.clone())
            .add_human_member(
                &space_id,
                owner,
                ugoite_domain::identity::SpacePrincipal {
                    principal_id: editor,
                    kind: ugoite_domain::identity::PrincipalKind::Human,
                    display_name: "Editor".to_string(),
                    state: ugoite_domain::identity::PrincipalState::Active,
                    created_at: chrono::Utc::now().to_rfc3339(),
                },
                ugoite_domain::identity::SpaceRole::Editor,
            )
            .await?;

        let workspace =
            iceberg_store::native_workspace(&service.operator, &service.workspace_path(&space_id))
                .await?;
        let form = workspace
            .list_forms()
            .await?
            .into_iter()
            .find(|form| form.name == "MultiTargetNote")
            .expect("test Form exists");
        let body_field = form
            .fields
            .iter()
            .find(|field| field.name == "Body")
            .expect("Body field exists")
            .id;
        let current = workspace.read_revisions(form.id).await?;
        let provider =
            crate::integrity::RealIntegrityProvider::from_space(&service.operator, &space_id)
                .await?;
        let change = ugoite_domain::change::ChangeCommand {
            change_id: "multi-target-change".to_string(),
            run_id: None,
            actor_principal_id: owner.to_string(),
            requested_by_principal_id: None,
            message: Some("one Change touches both Entries".to_string()),
            reverts_change_id: None,
            source: None,
            created_at_micros: chrono::Utc::now().timestamp_micros(),
        };
        let mut changed_revisions = Vec::new();
        for id in ["multi-target-a", "multi-target-z"] {
            let previous = current
                .iter()
                .filter(|revision| revision.entry.external_id == id)
                .max_by_key(|revision| revision.entry_version)
                .expect("current Entry revision exists");
            let mut revision = previous.clone();
            let committed_at_micros = chrono::Utc::now().timestamp_micros();
            revision.revision_id = ugoite_domain::id::RevisionId::from_uuid(Uuid::now_v7());
            revision.parent_revision_id = Some(previous.revision_id);
            revision.entry_version = previous.entry_version + 1;
            revision.change_id = change.change_id.clone();
            revision.expected_version = Some(previous.entry_version);
            revision.operation = ugoite_domain::entry::EntryOperation::Upsert;
            revision.committed_at_micros = committed_at_micros;
            revision.author_id = owner.to_string();
            revision.entry.updated_at_micros = committed_at_micros;
            revision.entry.updated_by = owner.to_string();
            revision.values.insert(
                body_field,
                ugoite_domain::entry::FieldValue::String("changed".to_string()),
            );
            revision.entry.integrity =
                crate::entry::integrity_for_domain_revision(&form, &revision, &provider)?;
            changed_revisions.push(revision);
        }
        let context = crate::publication_context_for_change(
            &change,
            "entry.update",
            &serde_json::json!({"entries": ["multi-target-a", "multi-target-z"]}),
        )?;
        workspace
            .commit(context)?
            .append_revisions(form.id, changed_revisions)
            .await?;

        Authorizer::new(service.operator.clone())
            .set_policy(
                &space_id,
                owner,
                &ResourceRef {
                    kind: ResourceKind::Entry,
                    id: "multi-target-z".to_string(),
                    parent: None,
                },
                AccessPolicy {
                    policy_id: Uuid::now_v7(),
                    inherit_space_role: false,
                    grants: Vec::new(),
                },
            )
            .await?;
        let before = service.list_changes(&space_id).await?;
        let error = service
            .revert_change_authorized_for_principals(
                &space_id,
                &change.change_id,
                &editor.to_string(),
                None,
                Some("must not partially revert"),
                &[editor],
            )
            .await
            .expect_err("one denied target must block the entire inverse Change");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed authorization error")
                .code(),
            ErrorCode::Forbidden
        );
        assert_eq!(service.list_changes(&space_id).await?, before);
        assert_eq!(
            service.get_entry(&space_id, "multi-target-a").await?["fields"]["Body"],
            "changed"
        );
        assert_eq!(
            service.get_entry(&space_id, "multi-target-z").await?["fields"]["Body"],
            "changed"
        );
        Ok(())
    }

    #[tokio::test]
    async fn run_undo_appends_integrity_verified_inverse_revisions() -> anyhow::Result<()> {
        // Every Run undo inverse must carry the checksum and HMAC signature
        // that the revision reader reconstructs from stored rows and Space
        // key material.
        let (service, space_id, principal) = batch_test_space("undo-integrity").await?;
        let run_id = "run-undo-integrity";
        let created = service
            .apply_operations(
                &space_id,
                vec![batch_create("undo-entry")],
                &principal.to_string(),
                &[principal],
                Some(run_id),
                Some("create in Run"),
            )
            .await?;
        let create_revision = created["operations"][0]["revision_id"]
            .as_str()
            .expect("create revision token")
            .to_owned();
        service
            .apply_operations(
                &space_id,
                vec![ApplyOperation::Update {
                    id: "undo-entry".into(),
                    version_token: create_revision,
                    form: Some("Entry".into()),
                    tags: Some(Vec::new()),
                    fields: [("Body".into(), Value::String("updated".into()))]
                        .into_iter()
                        .collect(),
                    extra_attributes: Default::default(),
                }],
                &principal.to_string(),
                &[principal],
                Some(run_id),
                Some("update in Run"),
            )
            .await?;
        let undone = service
            .undo_run(&space_id, run_id, &principal.to_string())
            .await?;
        assert_eq!(
            undone.get("reverted_change_count").and_then(Value::as_u64),
            Some(2)
        );
        let inverses = undone["inverses"]
            .as_array()
            .expect("undo reports inverse Changes");
        assert_eq!(inverses.len(), 2);
        for inverse in inverses {
            assert!(
                inverse["change_id"].is_string(),
                "inverse Change carries an identity"
            );
            assert!(
                inverse["reverts_change_id"].is_string(),
                "inverse Change links its target"
            );
            assert!(!inverse["revision_ids"]
                .as_array()
                .expect("inverse lists revisions")
                .is_empty());
        }

        let workspace =
            iceberg_store::native_workspace(&service.operator, &service.workspace_path(&space_id))
                .await?;
        let form = workspace
            .list_forms()
            .await?
            .into_iter()
            .find(|form| form.name == "Entry")
            .expect("Entry form exists");
        let provider =
            crate::integrity::RealIntegrityProvider::from_space(&service.operator, &space_id)
                .await?;
        let revisions = workspace.read_revisions(form.id).await?;
        assert_eq!(revisions.len(), 4);
        for inverse in inverses {
            let inverse_change_id = inverse["change_id"].as_str().expect("inverse change id");
            let stored = revisions
                .iter()
                .find(|revision| revision.change_id == inverse_change_id)
                .expect("inverse revision is stored");
            let expected = crate::entry::integrity_for_domain_revision(&form, stored, &provider)?;
            assert_eq!(
                expected.checksum, stored.entry.integrity.checksum,
                "stored checksum matches the revision-reader reconstruction"
            );
            assert_eq!(
                expected.signature, stored.entry.integrity.signature,
                "stored HMAC matches the revision-reader reconstruction"
            );
            assert!(!stored.entry.integrity.checksum.is_empty());
            assert!(!stored.entry.integrity.signature.is_empty());
            assert!(
                stored.parent_revision_id.is_some(),
                "inverse revision links its parent"
            );
        }
        // The read-only history verifier reconstructs the same checksum and
        // HMAC for every stored revision, including both inverses.
        let (entry_count, revision_count, _, _) = crate::entry::verify_history_integrity(
            &service.operator,
            &service.workspace_path(&space_id),
        )
        .await?;
        assert_eq!(entry_count, 1);
        assert_eq!(revision_count, 4);
        Ok(())
    }

    #[tokio::test]
    async fn multi_entry_change_revert_prepares_all_inverses_before_any_append(
    ) -> anyhow::Result<()> {
        // A multi-Entry revert that fails while preparing any inverse must
        // append no partial Change: preparation completes for every target
        // before the single inverse Change is committed.
        let (service, space_id, principal) = batch_test_space("revert-no-partial").await?;
        for id in ["no-partial-a", "no-partial-b"] {
            service
                .apply_operations(
                    &space_id,
                    vec![batch_create(id)],
                    &principal.to_string(),
                    &[principal],
                    None,
                    Some("seed entry"),
                )
                .await?;
        }
        append_manual_entry_updates(
            &service,
            &space_id,
            principal,
            "no-partial-change",
            &[("no-partial-a", "changed"), ("no-partial-b", "changed")],
        )
        .await?;
        // A later update moves one target forward, so preparing its inverse
        // must conflict after the other inverse was already prepared.
        append_manual_entry_updates(
            &service,
            &space_id,
            principal,
            "no-partial-later",
            &[("no-partial-b", "external")],
        )
        .await?;

        let before = service.list_changes(&space_id).await?;
        let error = service
            .revert_change(
                &space_id,
                "no-partial-change",
                &principal.to_string(),
                None,
                Some("revert both Entries"),
            )
            .await
            .expect_err("conflicted second target must fail the revert");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed revert conflict")
                .code(),
            ErrorCode::RevisionConflict
        );
        assert_eq!(
            service.list_changes(&space_id).await?,
            before,
            "failed preparation appends no partial Change"
        );
        assert_eq!(
            service.get_entry(&space_id, "no-partial-a").await?["fields"]["Body"],
            "changed"
        );
        assert_eq!(
            service.get_entry(&space_id, "no-partial-b").await?["fields"]["Body"],
            "external"
        );
        Ok(())
    }

    #[tokio::test]
    async fn revert_after_compatible_form_rename_renders_under_current_schema() -> anyhow::Result<()>
    {
        // Compatible evolutions keep stable FieldIds: renaming the Form and
        // adding an optional field must not break reverts, and the inverse
        // renders under the current schema. A dedicated Form is used so the
        // starter Entry Form keeps its bootstrap name.
        let (service, space_id, principal) = batch_test_space("revert-rename").await?;
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Note",
                    "fields": {"Body": {"type": "markdown"}},
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        let note_fields = |body: &str| {
            [("Body".to_string(), Value::String(body.to_string()))]
                .into_iter()
                .collect()
        };
        let created = service
            .apply_operations(
                &space_id,
                vec![ApplyOperation::Create {
                    id: Some("rename-entry".to_string()),
                    form: "Note".to_string(),
                    tags: Vec::new(),
                    fields: note_fields("content"),
                    extra_attributes: Default::default(),
                }],
                &principal.to_string(),
                &[principal],
                None,
                Some("create entry"),
            )
            .await?;
        let create_revision = created["operations"][0]["revision_id"]
            .as_str()
            .expect("create revision token")
            .to_owned();
        let updated = service
            .apply_operations(
                &space_id,
                vec![ApplyOperation::Update {
                    id: "rename-entry".into(),
                    version_token: create_revision,
                    form: Some("Note".into()),
                    tags: Some(Vec::new()),
                    fields: note_fields("target update"),
                    extra_attributes: Default::default(),
                }],
                &principal.to_string(),
                &[principal],
                None,
                Some("target update"),
            )
            .await?;
        let target_change_id = updated["operations"][0]["change_id"]
            .as_str()
            .expect("update change id")
            .to_owned();

        let workspace = iceberg_store::native_mutation_workspace(
            &service.operator,
            &service.workspace_path(&space_id),
        )
        .await?;
        let form = workspace
            .list_forms()
            .await?
            .into_iter()
            .find(|form| form.name == "Note")
            .expect("Note form exists");
        let body_field = form
            .fields
            .iter()
            .find(|field| field.name == "Body")
            .expect("Body field exists")
            .id;
        let notes_field = ugoite_domain::id::FieldId::new(
            form.fields
                .iter()
                .map(|field| field.id.get())
                .max()
                .unwrap_or(100)
                + 1,
        )
        .expect("valid test field id");
        let evolution = ugoite_domain::form::FormChangeSet {
            form_id: form.id,
            expected_version: Some(form.version),
            changes: vec![
                ugoite_domain::form::FormChange::RenameForm {
                    name: "Journal".to_string(),
                },
                ugoite_domain::form::FormChange::AddField(ugoite_domain::form::FormField {
                    id: notes_field,
                    name: "Notes".to_string(),
                    field_type: ugoite_domain::form::FieldType::String,
                    required: false,
                    label: None,
                    description: None,
                    semantic_role: None,
                    reference_form: None,
                    list_item: None,
                    validation: None,
                    enum_values: Vec::new(),
                    deprecated: false,
                }),
            ],
        };
        let evolution_context = crate::system_publication_context(
            format!("form-evolve:{}:{}", form.id, form.version.get()),
            "form.evolve",
            &evolution.changes,
        )?;
        let (evolved, _) = workspace
            .commit(evolution_context)?
            .evolve_form_with_receipt(&evolution)
            .await?;
        assert_eq!(evolved.name, "Journal");
        assert!(
            evolved
                .fields
                .iter()
                .find(|field| field.name == "Body")
                .is_some_and(|field| field.id == body_field),
            "compatible evolution keeps the stable FieldId"
        );

        // History renders under the current schema with the renamed Form.
        let current_entry = service.get_entry(&space_id, "rename-entry").await?;
        assert_eq!(current_entry["form"], "Journal");
        assert_eq!(current_entry["fields"]["Body"], "target update");

        let changes_before = service.list_changes(&space_id).await?;
        let reverted = service
            .revert_change(
                &space_id,
                &target_change_id,
                &principal.to_string(),
                None,
                Some("revert after rename"),
            )
            .await?;
        let inverse_change_id = reverted["change_id"]
            .as_str()
            .expect("inverse change id")
            .to_owned();
        assert_eq!(reverted["reverts_change_id"], target_change_id);
        assert_eq!(
            service
                .list_changes(&space_id)
                .await?
                .as_array()
                .map(Vec::len),
            changes_before.as_array().map(Vec::len).map(|len| len + 1)
        );
        let restored = service.get_entry(&space_id, "rename-entry").await?;
        assert_eq!(restored["form"], "Journal");
        assert_eq!(restored["fields"]["Body"], "content");
        let revisions =
            iceberg_store::native_workspace(&service.operator, &service.workspace_path(&space_id))
                .await?
                .read_revisions(form.id)
                .await?;
        let inverse = revisions
            .iter()
            .find(|revision| revision.change_id == inverse_change_id)
            .expect("inverse revision is stored");
        assert_eq!(inverse.form_version, evolved.version);
        assert_eq!(
            inverse.values.get(&body_field),
            Some(&ugoite_domain::entry::FieldValue::String(
                "content".to_string()
            )),
            "inverse keeps the value under the stable FieldId"
        );
        Ok(())
    }

    #[tokio::test]
    async fn revert_against_incompatible_evolved_schema_fails_without_mutation(
    ) -> anyhow::Result<()> {
        // History that no longer validates under the current Form (a new
        // required field the old revisions lack) fails with
        // REVISION_CONFLICT and does not mutate history.
        let (service, space_id, principal) = batch_test_space("revert-evolved").await?;
        let created = service
            .apply_operations(
                &space_id,
                vec![batch_create("evolved-entry")],
                &principal.to_string(),
                &[principal],
                None,
                Some("create entry"),
            )
            .await?;
        let create_revision = created["operations"][0]["revision_id"]
            .as_str()
            .expect("create revision token")
            .to_owned();
        let updated = service
            .apply_operations(
                &space_id,
                vec![ApplyOperation::Update {
                    id: "evolved-entry".into(),
                    version_token: create_revision,
                    form: Some("Entry".into()),
                    tags: Some(Vec::new()),
                    fields: [("Body".into(), Value::String("target update".into()))]
                        .into_iter()
                        .collect(),
                    extra_attributes: Default::default(),
                }],
                &principal.to_string(),
                &[principal],
                None,
                Some("target update"),
            )
            .await?;
        let target_change_id = updated["operations"][0]["change_id"]
            .as_str()
            .expect("update change id")
            .to_owned();

        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Entry",
                    "fields": {
                        "Body": {"type": "markdown"},
                        "Title": {"type": "string", "required": true}
                    },
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;

        let before = service.list_changes(&space_id).await?;
        let preview_error = service
            .preview_revert_change(&space_id, &target_change_id, &principal.to_string())
            .await
            .expect_err("incompatible history must fail preview");
        assert_eq!(
            preview_error
                .downcast_ref::<AppError>()
                .expect("typed preview conflict")
                .code(),
            ErrorCode::RevisionConflict
        );
        let error = service
            .revert_change(
                &space_id,
                &target_change_id,
                &principal.to_string(),
                None,
                Some("revert against evolved schema"),
            )
            .await
            .expect_err("incompatible history must fail with REVISION_CONFLICT");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .expect("typed revert conflict")
                .code(),
            ErrorCode::RevisionConflict
        );
        assert_eq!(
            service.list_changes(&space_id).await?,
            before,
            "failed revert mutates no history"
        );
        assert_eq!(
            service.get_entry(&space_id, "evolved-entry").await?["fields"]["Body"],
            "target update"
        );
        Ok(())
    }

    #[test]
    fn change_page_cursor_is_signed_and_space_bound() -> anyhow::Result<()> {
        use ugoite_domain::space_key::{SpaceKey, SpaceUri};

        let space_uid = Uuid::now_v7();
        let signing_key = Uuid::now_v7();
        let boundary = PublicationRef::new(
            4,
            SpaceUri::new(
                space_uid,
                SpaceKey::parse("_ugoite/catalog/publications/4-616263.json")?,
            )?,
            "a".repeat(64),
        )?;
        let token = ChangeHistoryPageToken {
            version: 1,
            space_id: space_uid.to_string(),
            position: crate::ChangeHistoryChainCursor {
                boundary,
                generation: 3,
                publication_path: "spaces/test/_ugoite/catalog/publications/3-646566.json".into(),
                expected_next_head_checksum: "b".repeat(64),
                start: false,
            },
            query_hash: None,
            sort_offset: None,
        };
        let encoded = UgoiteService::encode_change_page_cursor(&token, signing_key.as_bytes())?;
        assert_eq!(
            UgoiteService::decode_change_page_cursor(
                &encoded,
                &token.space_id,
                signing_key.as_bytes()
            )?,
            token
        );
        assert!(UgoiteService::decode_change_page_cursor(
            &encoded,
            "another-space",
            signing_key.as_bytes()
        )
        .is_err());

        let mut parts: Vec<_> = encoded.split('.').map(str::to_string).collect();
        let first_payload_byte = parts[1].remove(0);
        parts[1].insert(0, if first_payload_byte == 'A' { 'B' } else { 'A' });
        let tampered = parts.join(".");
        assert!(UgoiteService::decode_change_page_cursor(
            &tampered,
            &token.space_id,
            signing_key.as_bytes()
        )
        .is_err());
        Ok(())
    }

    #[test]
    fn change_page_limit_has_a_hard_cap() {
        assert_eq!(change_history_page_limit(None).unwrap(), 50);
        assert_eq!(change_history_page_limit(Some(1)).unwrap(), 1);
        assert_eq!(change_history_page_limit(Some(100)).unwrap(), 100);
        assert!(change_history_page_limit(Some(0)).is_err());
        assert!(change_history_page_limit(Some(101)).is_err());
    }

    #[test]
    fn tool_read_scope_intersects_acl_before_query_execution() {
        let form_id = FormId::from_uuid(Uuid::from_u128(1));
        let allowed = EntryId::from_uuid(Uuid::from_u128(2));
        let acl_denied = EntryId::from_uuid(Uuid::from_u128(3));
        let tool_only = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ugoite_domain::tool::ToolFormAccess {
                    read: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([allowed.to_string(), acl_denied.to_string()]),
                    },
                    create: false,
                    update: ToolEntryGrant::None,
                },
            )]),
        };

        assert_eq!(
            apply_tool_read_scope(Some(&EntryScope::AllCurrent), Some(&tool_only), form_id),
            EntryScope::Only(BTreeSet::from([allowed, acl_denied]))
        );
        assert_eq!(
            apply_tool_read_scope(
                Some(&EntryScope::AllExcept(BTreeSet::from([acl_denied]))),
                Some(&tool_only),
                form_id,
            ),
            EntryScope::Only(BTreeSet::from([allowed]))
        );
        assert_eq!(
            apply_tool_read_scope(None, Some(&tool_only), form_id),
            EntryScope::Only(BTreeSet::new())
        );

        let same_acl_different_launch = ToolAccessScope::Restricted {
            forms: BTreeMap::from([(
                form_id,
                ugoite_domain::tool::ToolFormAccess {
                    read: ToolEntryGrant::Only {
                        entry_ids: BTreeSet::from([allowed.to_string()]),
                    },
                    create: false,
                    update: ToolEntryGrant::None,
                },
            )]),
        };
        assert_ne!(
            tool_scope_authorization_fingerprint("acl".into(), Some(&tool_only)).unwrap(),
            tool_scope_authorization_fingerprint("acl".into(), Some(&same_acl_different_launch))
                .unwrap(),
            "a cursor is bound to its launch ceiling"
        );
    }

    #[tokio::test]
    async fn tool_package_publish_is_one_authorized_change_and_status_is_exact() -> Result<()> {
        let service =
            UgoiteService::new(format!("memory://tool-package-publish-{}", Uuid::now_v7()))?;
        let actor = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("tool-package-publish", actor, "Owner")
            .await?
            .to_string();
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Tools",
                    "tool_package_profile": TOOL_PACKAGE_PROFILE_V1,
                    "fields": {
                        "Name": {"type": "string", "required": true},
                        "Package": {
                            "type": "string",
                            "required": true,
                            "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE
                        }
                    },
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        let form = service.get_form(&space_id, "Tools").await?;
        let form_id = form_id_from_value(&form).context("Tools Form ID missing")?;
        let form_version = form["version"]
            .as_u64()
            .and_then(|version| u32::try_from(version).ok())
            .context("Tools Form version missing")?;
        let package = ugoite_domain::tool_package::build_tool_package_v1(
            vec![ugoite_domain::tool_package::ToolPackageInputFile {
                path: "runtime/index.html".to_string(),
                bytes:
                    b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><title>Tool</title>"
                        .to_vec(),
            }],
            "index.html",
        )?;
        let manifest = String::from_utf8(package.manifest_bytes.clone())?;
        let prepared = service
            .prepare_tool_package_publish_authorized_for_principals(
                &space_id,
                actor,
                actor,
                ToolPackagePublishPrepareRequest {
                    form_id,
                    form_version,
                    entry_id: None,
                    parent_revision_id: None,
                    manifest,
                    fields: BTreeMap::from([("Name".to_string(), json!("Example"))]),
                    tags: vec!["tools".to_string()],
                    extra_attributes: BTreeMap::new(),
                    reuse_from: Vec::new(),
                },
                &[actor],
            )
            .await?;
        assert_eq!(prepared.required_blobs.len(), package.blobs.len());
        assert!(service
            .upload_tool_package_publish_blob_authorized_for_principals(
                &space_id,
                actor,
                prepared.attempt_id,
                &package.root_digest,
                &package.manifest_bytes,
                &[actor],
            )
            .await
            .is_err());
        let first_required = prepared
            .required_blobs
            .first()
            .context("Tool Package should declare its config blob")?;
        assert!(service
            .upload_tool_package_publish_blob_authorized_for_principals(
                &space_id,
                actor,
                prepared.attempt_id,
                &first_required.digest,
                &[],
                &[actor],
            )
            .await
            .is_err());
        for required in &prepared.required_blobs {
            let bytes = package
                .blobs
                .get(&required.digest)
                .context("required Tool Package blob missing from builder output")?;
            service
                .upload_tool_package_publish_blob_authorized_for_principals(
                    &space_id,
                    actor,
                    prepared.attempt_id,
                    &required.digest,
                    bytes,
                    &[actor],
                )
                .await?;
        }
        let committed = service
            .finalize_tool_package_publish_authorized_for_principals(
                &space_id,
                actor,
                prepared.attempt_id,
                &[actor],
            )
            .await?;
        assert_eq!(
            committed["fields"]["Package"].as_str(),
            Some(package.root_digest.as_str())
        );
        assert_eq!(committed["id"].as_str(), Some(prepared.entry_id.as_str()));
        assert_eq!(
            committed["change_id"].as_str(),
            Some(prepared.change_id.as_str())
        );
        let revision_id = committed["revision_id"]
            .as_str()
            .context("committed Tool revision ID missing")?;
        assert_eq!(
            service
                .read_tool_package_manifest_authorized_for_principals(
                    &space_id,
                    &prepared.entry_id,
                    revision_id,
                    &[actor],
                )
                .await?,
            package.manifest_bytes
        );
        let first_file = package
            .descriptors
            .first()
            .context("Tool Package file descriptor missing")?;
        assert_eq!(
            service
                .read_tool_package_blob_authorized_for_principals(
                    &space_id,
                    &prepared.entry_id,
                    revision_id,
                    &first_file.digest,
                    &[actor],
                )
                .await?,
            package.blobs[&first_file.digest]
        );
        assert!(service
            .read_tool_package_blob_authorized_for_principals(
                &space_id,
                &prepared.entry_id,
                revision_id,
                &package.root_digest,
                &[actor],
            )
            .await
            .is_err());
        assert!(service
            .read_tool_package_manifest_authorized_for_principals(
                &space_id,
                &prepared.entry_id,
                revision_id,
                &[Uuid::now_v7()],
            )
            .await
            .is_err());
        let status = service
            .tool_package_publish_status_authorized_for_principals(
                &space_id,
                actor,
                prepared.attempt_id,
                &[actor],
            )
            .await?;
        assert_eq!(status["state"], "committed");
        assert_eq!(status["entry"]["revision_id"], committed["revision_id"]);
        assert_eq!(status["entry"]["change_id"], prepared.change_id);

        let expired = service
            .prepare_tool_package_publish_authorized_for_principals(
                &space_id,
                actor,
                actor,
                ToolPackagePublishPrepareRequest {
                    form_id,
                    form_version,
                    entry_id: Some(prepared.entry_id),
                    parent_revision_id: committed["revision_id"].as_str().map(str::to_owned),
                    manifest: String::from_utf8(package.manifest_bytes)?,
                    fields: BTreeMap::from([("Name".to_string(), json!("Example"))]),
                    tags: vec!["tools".to_string()],
                    extra_attributes: BTreeMap::new(),
                    reuse_from: Vec::new(),
                },
                &[actor],
            )
            .await?;
        if let Some(attempt) = service
            .tool_package_attempts
            .lock()
            .await
            .get_mut(&expired.attempt_id)
        {
            attempt.expires_at = Instant::now() - Duration::from_secs(1);
        }
        assert!(service
            .tool_package_publish_status_authorized_for_principals(
                &space_id,
                actor,
                expired.attempt_id,
                &[actor],
            )
            .await
            .is_err());
        Ok(())
    }

    #[tokio::test]
    async fn generic_entry_mutations_cannot_introduce_tool_package_roots() -> Result<()> {
        let service = UgoiteService::new(format!(
            "memory://tool-package-root-guard-{}",
            Uuid::now_v7()
        ))?;
        let actor = Uuid::now_v7();
        let space_id = service
            .create_space_for_principal("tool-package-root-guard", actor, "Owner")
            .await?
            .to_string();
        service
            .upsert_form(
                &space_id,
                &json!({
                    "name": "Tools",
                    "tool_package_profile": TOOL_PACKAGE_PROFILE_V1,
                    "fields": {
                        "Name": {"type": "string", "required": true},
                        "Package": {
                            "type": "string",
                            "required": true,
                            "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE
                        }
                    },
                    "allow_extra_attributes": "deny"
                }),
            )
            .await?;
        let form = service.get_form(&space_id, "Tools").await?;
        let form_id = form_id_from_value(&form).context("Tools Form ID missing")?;
        let form_version = form["version"]
            .as_u64()
            .and_then(|version| u32::try_from(version).ok())
            .context("Tools Form version missing")?;
        let base_package = ugoite_domain::tool_package::build_tool_package_v1(
            vec![ugoite_domain::tool_package::ToolPackageInputFile {
                path: "runtime/index.html".to_owned(),
                bytes: b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><p>base</p>"
                    .to_vec(),
            }],
            "index.html",
        )?;
        let unreferenced_package = ugoite_domain::tool_package::build_tool_package_v1(
            vec![ugoite_domain::tool_package::ToolPackageInputFile {
                path: "runtime/index.html".to_owned(),
                bytes: b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><p>other</p>"
                    .to_vec(),
            }],
            "index.html",
        )?;
        service
            .tool_package_store(&space_id)?
            .put_package(&unreferenced_package)
            .await?;
        let created = service
            .publish_tool_package_local(
                &space_id,
                form_id,
                form_version,
                &base_package,
                None,
                None,
                BTreeMap::from([("Name".to_owned(), json!("Base Tool"))]),
                None,
                BTreeMap::new(),
                &actor.to_string(),
            )
            .await?;
        let entry_id = created["id"].as_str().context("Tool Entry ID missing")?;
        let revision_id = created["revision_id"]
            .as_str()
            .context("Tool revision ID missing")?;

        let generic_create = service
            .create_structured_entry_authorized_for_principals(
                &space_id,
                "generic-tool-create",
                "Tools".to_owned(),
                Vec::new(),
                BTreeMap::from([
                    ("Name".to_owned(), json!("Injected Tool")),
                    (
                        "Package".to_owned(),
                        json!(unreferenced_package.root_digest.as_str()),
                    ),
                ]),
                BTreeMap::new(),
                &actor.to_string(),
                &[actor],
            )
            .await;
        assert!(
            generic_create.is_err(),
            "generic create must not publish a root"
        );

        let generic_update = service
            .update_structured_entry_authorized_for_principals(
                &space_id,
                entry_id,
                None,
                None,
                BTreeMap::from([
                    ("Name".to_owned(), json!("Base Tool")),
                    (
                        "Package".to_owned(),
                        json!(unreferenced_package.root_digest.as_str()),
                    ),
                ]),
                BTreeMap::new(),
                Some(revision_id),
                &actor.to_string(),
                &[actor],
            )
            .await;
        assert!(
            generic_update.is_err(),
            "generic update must not replace a root"
        );
        assert_eq!(
            service.get_entry(&space_id, entry_id).await?["fields"]["Package"],
            base_package.root_digest.as_str(),
            "the rejected update must leave the published root unchanged"
        );
        Ok(())
    }
}
