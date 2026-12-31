//! Portable Ugoite HTTP protocol client.
//!
//! This crate owns the parts of remote API access that must be identical in
//! native CLI and browser/WASM clients: operation names, HTTP methods, encoded
//! paths and queries, JSON request bodies, authentication intent, and response
//! / error decoding. It intentionally does not perform network I/O.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fmt;
use url::Url;

pub const PROTOCOL_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

impl HttpMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestBodyKind {
    None,
    Json,
    Multipart,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Header {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct PreparedRequest {
    pub operation: String,
    pub method: HttpMethod,
    pub path: String,
    pub headers: Vec<Header>,
    pub body: Option<String>,
    pub body_kind: RequestBodyKind,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ApiResponse {
    pub status: u16,
    #[serde(default)]
    pub status_text: String,
    #[serde(default)]
    pub headers: Vec<Header>,
    #[serde(default)]
    pub body: String,
}

pub const FORM_UPSERT_FORM_ID_HEADER: &str = "X-Ugoite-Form-Id";
pub const FORM_UPSERT_FORM_VERSION_HEADER: &str = "X-Ugoite-Form-Version";
pub const FORM_UPSERT_APPLIED_HEADER: &str = "X-Ugoite-Form-Applied";
pub const FORM_UPSERT_CHANGE_ID_HEADER: &str = "X-Ugoite-Change-Id";

/// Additive receipt metadata for the Form upsert response. `None` from
/// [`parse_form_upsert_metadata`] means the server predates these headers.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FormUpsertResponseMetadata {
    pub form_id: String,
    pub form_version: u32,
    pub applied: bool,
    pub change_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ApiProtocolError {
    pub kind: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<Box<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Box<Value>>,
}

impl ApiProtocolError {
    fn invalid_arguments(operation: &str, message: impl Into<String>) -> Self {
        Self {
            kind: "invalid_arguments".to_string(),
            message: message.into(),
            operation: Some(operation.to_string()),
            status: None,
            detail: None,
            payload: None,
        }
    }

    fn invalid_operation(operation: &str) -> Self {
        Self {
            kind: "invalid_operation".to_string(),
            message: format!("Unknown Ugoite API operation: {operation}"),
            operation: Some(operation.to_string()),
            status: None,
            detail: None,
            payload: None,
        }
    }

    fn unauthenticated(operation: &str, message: impl Into<String>) -> Self {
        Self {
            kind: "unauthenticated".to_string(),
            message: message.into(),
            operation: Some(operation.to_string()),
            status: None,
            detail: None,
            payload: None,
        }
    }

    fn invalid_response(operation: &str, status: u16, message: impl Into<String>) -> Self {
        Self {
            kind: "invalid_response".to_string(),
            message: message.into(),
            operation: Some(operation.to_string()),
            status: Some(status),
            detail: None,
            payload: None,
        }
    }
}

/// Parse the documented Form upsert response headers. A response with no
/// receipt headers is treated as an older server; partial or inconsistent
/// metadata is an invalid response and must not be turned into a receipt.
pub fn parse_form_upsert_metadata(
    headers: &[Header],
    status: u16,
) -> Result<Option<FormUpsertResponseMetadata>, ApiProtocolError> {
    let invalid =
        |message: String| ApiProtocolError::invalid_response("form.upsert", status, message);
    let value = |name: &str| -> Result<Option<String>, ApiProtocolError> {
        let matches = headers
            .iter()
            .filter(|header| header.name.eq_ignore_ascii_case(name))
            .collect::<Vec<_>>();
        if matches.len() > 1 {
            return Err(invalid(format!(
                "Form receipt contains duplicate {name} headers"
            )));
        }
        Ok(matches.first().map(|header| header.value.clone()))
    };
    let form_id = value(FORM_UPSERT_FORM_ID_HEADER)?;
    let form_version = value(FORM_UPSERT_FORM_VERSION_HEADER)?;
    let applied = value(FORM_UPSERT_APPLIED_HEADER)?;
    let change_id = value(FORM_UPSERT_CHANGE_ID_HEADER)?;
    if form_id.is_none() && form_version.is_none() && applied.is_none() && change_id.is_none() {
        return Ok(None);
    }
    let (Some(form_id), Some(form_version), Some(applied)) = (form_id, form_version, applied)
    else {
        return Err(invalid(
            "Form save succeeded but the server returned incomplete receipt metadata".into(),
        ));
    };
    if form_id.trim().is_empty() {
        return Err(invalid("Form receipt has an empty Form ID".into()));
    }
    let form_version = form_version
        .parse::<u32>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| invalid("Form receipt has an invalid Form version".into()))?;
    let applied = match applied.as_str() {
        "true" => true,
        "false" => false,
        _ => return Err(invalid("Form receipt has an invalid applied flag".into())),
    };
    let change_id = match (applied, change_id) {
        (true, Some(value)) if !value.trim().is_empty() => Some(value.to_owned()),
        (true, _) => {
            return Err(invalid(
                "Applied Form receipt is missing its committed Change ID".into(),
            ));
        }
        (false, None) => None,
        (false, Some(_)) => {
            return Err(invalid(
                "No-op Form receipt must not contain a Change ID".into(),
            ));
        }
    };
    Ok(Some(FormUpsertResponseMetadata {
        form_id: form_id.to_owned(),
        form_version,
        applied,
        change_id,
    }))
}

impl fmt::Display for ApiProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ApiProtocolError {}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthIntent {
    /// Reads and token-bearing flows that may proceed without a session
    /// credential. The server remains the authorization authority.
    AllowAnonymous,
    /// Mutations that must fail fast before transport when no credential is
    /// present, instead of sending an anonymous request the server rejects.
    RequireCredential,
}

#[derive(Clone, Copy)]
struct OperationSpec {
    operation: &'static str,
    method: HttpMethod,
    failure_context: &'static str,
    body_kind: RequestBodyKind,
    auth_intent: AuthIntent,
}

/// Authentication intent for one stable operation, read from the operation
/// registry. GET reads and side-effect-free query POSTs may intentionally
/// stay anonymous; every other mutation requires a session credential except
/// the token-bearing auth flows whose request body carries its own
/// authorization (invitation acceptance and owner recovery, which must work
/// while logged out).
pub fn operation_auth_intent(operation: &str) -> Option<AuthIntent> {
    operation_spec(operation).map(|spec| spec.auth_intent)
}

/// Whether `operation` must fail fast before transport when no credential is
/// present. Unknown operations report `false` so [`prepare_request`] keeps
/// reporting them as `invalid_operation`.
pub fn operation_requires_credential(operation: &str) -> bool {
    matches!(
        operation_auth_intent(operation),
        Some(AuthIntent::RequireCredential)
    )
}

/// Fail fast for remote mutations attempted with anonymous credentials.
/// Reads and token-bearing auth flows pass through; unknown operations pass
/// through so [`prepare_request`] reports them as `invalid_operation`.
pub fn require_operation_credential(
    operation: &str,
    has_credential: bool,
) -> Result<(), ApiProtocolError> {
    if has_credential || !operation_requires_credential(operation) {
        return Ok(());
    }
    Err(ApiProtocolError::unauthenticated(
        operation,
        format!(
            "Refusing to send anonymous {operation} request: this mutation requires a credential. \
             Pair one with `ugoite auth login` instead of relying on a server rejection."
        ),
    ))
}

/// Build one transport-neutral request from a stable operation name.
pub fn prepare_request(
    operation: &str,
    arguments: &Value,
    body: Option<&Value>,
) -> Result<PreparedRequest, ApiProtocolError> {
    let args = arguments.as_object().ok_or_else(|| {
        ApiProtocolError::invalid_arguments(operation, "operation arguments must be a JSON object")
    })?;

    let (_, segments, query): ((), Vec<String>, Vec<(String, String)>) = match operation {
        "auth.get_config" => ((), vec!["auth".into(), "config".into()], vec![]),
        "auth.get_session" => ((), vec!["auth".into(), "session".into()], vec![]),
        "auth.audit" => ((), vec!["auth".into(), "audit".into()], vec![]),
        "auth.clear_session" => ((), vec!["auth".into(), "session".into()], vec![]),
        "auth.accept_invitation" => (
            (),
            vec!["auth".into(), "invitations".into(), "accept".into()],
            vec![],
        ),
        "auth.list_sessions" => ((), vec!["auth".into(), "sessions".into()], vec![]),
        "auth.revoke_session" => (
            (),
            vec![
                "auth".into(),
                "sessions".into(),
                required_string(operation, args, "session_id")?,
            ],
            vec![],
        ),
        "auth.step_up.start" => (
            (),
            vec!["auth".into(), "step-up".into(), "start".into()],
            vec![],
        ),
        "auth.step_up.status" => (
            (),
            vec!["auth".into(), "step-up".into(), "status".into()],
            vec![(
                "challenge_id".into(),
                required_string(operation, args, "challenge_id")?,
            )],
        ),
        "auth.step_up.approve" => (
            (),
            vec!["auth".into(), "step-up".into(), "approve".into()],
            vec![],
        ),
        "auth.recovery.owner_start" => (
            (),
            vec![
                "auth".into(),
                "recovery".into(),
                "owner".into(),
                "start".into(),
            ],
            vec![],
        ),
        "auth.recovery.owner_finish" => (
            (),
            vec![
                "auth".into(),
                "recovery".into(),
                "owner".into(),
                "finish".into(),
            ],
            vec![],
        ),

        "preferences.get" => ((), vec!["preferences".into(), "me".into()], vec![]),
        "preferences.patch" => ((), vec!["preferences".into(), "me".into()], vec![]),

        "space.list" => ((), vec!["spaces".into()], vec![]),
        "space.create" => ((), vec!["spaces".into()], vec![]),
        "space.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
            ],
            vec![],
        ),
        "space.audit" => {
            let mut query = Vec::new();
            if let Some(offset) = optional_u64(operation, args, "offset")? {
                query.push(("offset".into(), offset.to_string()));
            }
            if let Some(limit) = optional_u64(operation, args, "limit")? {
                query.push(("limit".into(), limit.to_string()));
            }
            for key in ["action", "actor_principal_id", "outcome"] {
                if let Some(value) = optional_string(operation, args, key)? {
                    if !value.trim().is_empty() {
                        query.push((key.into(), value));
                    }
                }
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "audit".into(),
                ],
                query,
            )
        }
        "space.health" => {
            let mut query = Vec::new();
            if let Some(checkpoints) = args.get("checkpoints").and_then(Value::as_array) {
                for checkpoint in checkpoints {
                    let checkpoint = checkpoint.as_str().ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "checkpoints must be an array of strings",
                        )
                    })?;
                    query.push(("checkpoint".into(), checkpoint.to_string()));
                }
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "health".into(),
                ],
                query,
            )
        }
        "change.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "changes".into(),
            ],
            vec![],
        ),
        "change.page" => {
            let mut query = Vec::new();
            if let Some(limit) = args.get("limit") {
                let limit = limit.as_u64().ok_or_else(|| {
                    ApiProtocolError::invalid_arguments(
                        operation,
                        "limit must be a positive integer",
                    )
                })?;
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(cursor) = args.get("cursor") {
                let cursor = cursor
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "cursor must be a non-empty string",
                        )
                    })?;
                query.push(("cursor".into(), cursor.to_string()));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "changes".into(),
                    "page".into(),
                ],
                query,
            )
        }
        "change.query" => {
            let mut query = Vec::new();
            if let Some(limit) = args.get("limit") {
                let limit = limit.as_u64().ok_or_else(|| {
                    ApiProtocolError::invalid_arguments(
                        operation,
                        "limit must be a positive integer",
                    )
                })?;
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(cursor) = args.get("cursor") {
                let cursor = cursor
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "cursor must be a non-empty string",
                        )
                    })?;
                query.push(("cursor".into(), cursor.to_string()));
            }
            for key in ["actor_principal_id", "run_id", "text"] {
                if let Some(value) = optional_string(operation, args, key)? {
                    query.push((key.into(), value));
                }
            }
            for key in ["created_after_micros", "created_before_micros"] {
                if let Some(value) = args.get(key) {
                    let value = value.as_i64().ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            format!("{key} must be an integer"),
                        )
                    })?;
                    query.push((key.into(), value.to_string()));
                }
            }
            if let Some(sort) = args.get("sort") {
                let sort = sort.as_array().ok_or_else(|| {
                    ApiProtocolError::invalid_arguments(operation, "sort must be an array")
                })?;
                let mut sort_keys = Vec::with_capacity(sort.len());
                for item in sort {
                    let field = item.get("field").and_then(Value::as_str).ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "each sort item must have a string field",
                        )
                    })?;
                    if !["created_at_micros", "actor_principal_id", "run_id"].contains(&field) {
                        return Err(ApiProtocolError::invalid_arguments(
                            operation,
                            "sort field is unsupported",
                        ));
                    }
                    let direction =
                        item.get("direction")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                ApiProtocolError::invalid_arguments(
                                    operation,
                                    "each sort item must have a string direction",
                                )
                            })?;
                    if !["asc", "desc"].contains(&direction) {
                        return Err(ApiProtocolError::invalid_arguments(
                            operation,
                            "sort direction is unsupported",
                        ));
                    }
                    sort_keys.push(format!("{field}:{direction}"));
                }
                if !sort_keys.is_empty() {
                    query.push(("sort".into(), sort_keys.join(",")));
                }
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "changes".into(),
                    "query".into(),
                ],
                query,
            )
        }
        "change.inspect" => {
            let mut query = Vec::new();
            if let Some(limit) = args.get("limit") {
                let limit = limit
                    .as_u64()
                    .filter(|limit| (1..=10).contains(limit))
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "limit must be an integer between 1 and 10",
                        )
                    })?;
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(cursor) = args.get("cursor") {
                let cursor = cursor
                    .as_str()
                    .filter(|cursor| !cursor.is_empty() && cursor.len() <= 16_384)
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "cursor must be a non-empty string no longer than 16384 bytes",
                        )
                    })?;
                query.push(("cursor".into(), cursor.to_string()));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "changes".into(),
                    required_string(operation, args, "change_id")?,
                    "inspect".into(),
                ],
                query,
            )
        }
        "change.affected.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "changes".into(),
                required_string(operation, args, "change_id")?,
                "affected".into(),
                required_string(operation, args, "entry_id")?,
            ],
            vec![],
        ),
        "change.revert.preview" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "changes".into(),
                required_string(operation, args, "change_id")?,
                "revert".into(),
                "preview".into(),
            ],
            vec![],
        ),
        "change.revert" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "changes".into(),
                required_string(operation, args, "change_id")?,
                "revert".into(),
            ],
            vec![],
        ),
        "run.undo.preview" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "runs".into(),
                required_string(operation, args, "run_id")?,
                "undo".into(),
                "preview".into(),
            ],
            vec![],
        ),
        "run.inspect" => {
            let mut query = Vec::new();
            if let Some(limit) = args.get("limit") {
                let limit = limit
                    .as_u64()
                    .filter(|limit| (1..=10).contains(limit))
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "limit must be an integer between 1 and 10",
                        )
                    })?;
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(cursor) = args.get("cursor") {
                let cursor = cursor
                    .as_str()
                    .filter(|cursor| !cursor.is_empty() && cursor.len() <= 16_384)
                    .ok_or_else(|| {
                        ApiProtocolError::invalid_arguments(
                            operation,
                            "cursor must be a non-empty string no longer than 16384 bytes",
                        )
                    })?;
                query.push(("cursor".into(), cursor.to_string()));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "runs".into(),
                    required_string(operation, args, "run_id")?,
                    "inspect".into(),
                ],
                query,
            )
        }
        "run.undo" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "runs".into(),
                required_string(operation, args, "run_id")?,
                "undo".into(),
            ],
            vec![],
        ),
        "ugoite.apply" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "apply".into(),
            ],
            vec![],
        ),
        "pin.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "pins".into(),
            ],
            vec![],
        ),
        "pin.create" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "pins".into(),
            ],
            vec![],
        ),
        "pin.delete" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "pins".into(),
                required_string(operation, args, "pin_name")?,
            ],
            vec![],
        ),
        "space.pin_diff" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "pins".into(),
                "diff".into(),
            ],
            vec![
                ("from".into(), required_string(operation, args, "from")?),
                ("to".into(), required_string(operation, args, "to")?),
            ],
        ),
        "space.patch" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
            ],
            vec![],
        ),
        "space.test_connection" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "test-connection".into(),
            ],
            vec![],
        ),
        "space.members.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "members".into(),
            ],
            vec![],
        ),
        "space.members.invite" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "members".into(),
                "invitations".into(),
            ],
            vec![],
        ),
        "space.members.update_role" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "members".into(),
                required_string(operation, args, "principal_id")?,
                "role".into(),
            ],
            vec![],
        ),
        "space.members.revoke" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "members".into(),
                required_string(operation, args, "principal_id")?,
            ],
            vec![],
        ),
        "space.recovery.force_reset" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "admin".into(),
                "recovery".into(),
                "force-reset".into(),
            ],
            vec![],
        ),
        "form.list_types" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "forms".into(),
                "types".into(),
            ],
            vec![],
        ),
        "form.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "forms".into(),
            ],
            vec![],
        ),
        "form.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "forms".into(),
                required_string(operation, args, "form_name")?,
            ],
            vec![],
        ),
        "form.upsert" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "forms".into(),
            ],
            {
                let mut query = Vec::new();
                if optional_bool(operation, args, "create_only")? == Some(true) {
                    query.push(("create_only".into(), "true".into()));
                }
                query
            },
        ),

        "entry.list" => {
            let mut query = Vec::new();
            if let Some(limit) = optional_u64(operation, args, "limit")? {
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(offset) = optional_u64(operation, args, "offset")? {
                query.push(("offset".into(), offset.to_string()));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "entries".into(),
                ],
                query,
            )
        }
        "entry.query" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
                "query".into(),
            ],
            vec![],
        ),
        "entry.query.count" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
                "query".into(),
                "count".into(),
            ],
            vec![],
        ),
        "tool.forms.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "forms".into(),
                "list".into(),
            ],
            vec![],
        ),
        "tool.runs.open" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "runs".into(),
                "open".into(),
            ],
            vec![],
        ),
        "tool.packages.manifest" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "manifest".into(),
            ],
            vec![],
        ),
        "tool.packages.blob" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "blob".into(),
            ],
            vec![],
        ),
        "tool.packages.revision.manifest" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "revision".into(),
                "manifest".into(),
            ],
            vec![],
        ),
        "tool.packages.revision.blob" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "revision".into(),
                "blob".into(),
            ],
            vec![],
        ),
        "tool.packages.publish.prepare" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "publish".into(),
                "prepare".into(),
            ],
            vec![],
        ),
        "tool.packages.publish.upload" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "publish".into(),
                required_string(operation, args, "attempt_id")?,
                "blobs".into(),
                required_string(operation, args, "digest")?,
            ],
            vec![],
        ),
        "tool.packages.publish.finalize" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "publish".into(),
                "finalize".into(),
            ],
            vec![],
        ),
        "tool.packages.publish.status" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "packages".into(),
                "publish".into(),
                "status".into(),
            ],
            vec![],
        ),
        "tool.forms.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "forms".into(),
                "get".into(),
            ],
            vec![],
        ),
        "tool.entries.query" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "entries".into(),
                "query".into(),
            ],
            vec![],
        ),
        "tool.entries.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "entries".into(),
                "get".into(),
            ],
            vec![],
        ),
        "tool.entries.create" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "entries".into(),
            ],
            vec![],
        ),
        "tool.entries.patch" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "tools".into(),
                "entries".into(),
                "patch".into(),
            ],
            vec![],
        ),
        "entry.get" => {
            let mut query = Vec::new();
            if let Some(pin) = optional_string(operation, args, "pin")? {
                query.push(("pin".into(), pin));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "entries".into(),
                    required_string(operation, args, "entry_id")?,
                ],
                query,
            )
        }
        "entry.create" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
            ],
            vec![],
        ),
        "entry.update" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
                required_string(operation, args, "entry_id")?,
            ],
            vec![],
        ),
        "entry.delete" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
                required_string(operation, args, "entry_id")?,
            ],
            vec![],
        ),
        "entry.history" => {
            let mut query = Vec::new();
            if let Some(pin) = optional_string(operation, args, "pin")? {
                query.push(("pin".into(), pin));
            }
            if let Some(limit) = optional_u64(operation, args, "limit")? {
                query.push(("limit".into(), limit.to_string()));
            }
            if let Some(offset) = optional_u64(operation, args, "offset")? {
                query.push(("offset".into(), offset.to_string()));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "entries".into(),
                    required_string(operation, args, "entry_id")?,
                    "history".into(),
                ],
                query,
            )
        }
        "entry.revision" => {
            let mut query = Vec::new();
            if let Some(pin) = optional_string(operation, args, "pin")? {
                query.push(("pin".into(), pin));
            }
            (
                (),
                vec![
                    "spaces".into(),
                    required_string(operation, args, "space_id")?,
                    "entries".into(),
                    required_string(operation, args, "entry_id")?,
                    "history".into(),
                    required_string(operation, args, "revision_id")?,
                ],
                query,
            )
        }
        "entry.restore" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "entries".into(),
                required_string(operation, args, "entry_id")?,
                "restore".into(),
            ],
            vec![],
        ),

        "sql.lint" => ((), vec!["sql".into(), "lint".into()], vec![]),
        "sql.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
            ],
            vec![],
        ),
        "sql.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                required_string(operation, args, "sql_id")?,
            ],
            vec![],
        ),
        "sql.create" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
            ],
            vec![],
        ),
        "sql.update" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                required_string(operation, args, "sql_id")?,
            ],
            vec![],
        ),
        "sql.delete" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                required_string(operation, args, "sql_id")?,
            ],
            vec![],
        ),
        "sql.query" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                "query".into(),
            ],
            vec![],
        ),
        "sql.query.plan" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                "query".into(),
                "plan".into(),
            ],
            vec![],
        ),
        "sql.query.count" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "sql".into(),
                "query".into(),
                "count".into(),
            ],
            vec![],
        ),

        "agent.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "agents".into(),
            ],
            vec![],
        ),
        "agent.create" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "agents".into(),
            ],
            vec![],
        ),
        "agent.revoke" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "agents".into(),
                required_string(operation, args, "agent_id")?,
            ],
            vec![],
        ),
        "approval.issue" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "approvals".into(),
            ],
            vec![],
        ),
        "access.get" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "policies".into(),
                required_string(operation, args, "kind")?,
                required_string(operation, args, "resource_id")?,
            ],
            vec![],
        ),
        "access.put" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "policies".into(),
                required_string(operation, args, "kind")?,
                required_string(operation, args, "resource_id")?,
            ],
            vec![],
        ),

        "asset.upload" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "assets".into(),
            ],
            vec![],
        ),
        "asset.read" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "assets".into(),
                required_string(operation, args, "asset_id")?,
            ],
            vec![
                ("form".into(), required_string(operation, args, "form")?),
                (
                    "entry_id".into(),
                    required_string(operation, args, "entry_id")?,
                ),
            ],
        ),
        "asset.delete" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "assets".into(),
                required_string(operation, args, "asset_id")?,
            ],
            vec![],
        ),
        "asset.list" => (
            (),
            vec![
                "spaces".into(),
                required_string(operation, args, "space_id")?,
                "assets".into(),
            ],
            vec![],
        ),

        _ => return Err(ApiProtocolError::invalid_operation(operation)),
    };
    let spec =
        operation_spec(operation).ok_or_else(|| ApiProtocolError::invalid_operation(operation))?;

    let path = encoded_path(&segments, &query).map_err(|message| {
        ApiProtocolError::invalid_arguments(operation, format!("failed to build URL: {message}"))
    })?;

    let (mut headers, serialized_body) = match spec.body_kind {
        RequestBodyKind::None => {
            if body.is_some() {
                return Err(ApiProtocolError::invalid_arguments(
                    operation,
                    "operation does not accept a JSON body",
                ));
            }
            (Vec::new(), None)
        }
        RequestBodyKind::Multipart => {
            if body.is_some() {
                return Err(ApiProtocolError::invalid_arguments(
                    operation,
                    "multipart body must be supplied by the runtime transport",
                ));
            }
            (Vec::new(), None)
        }
        RequestBodyKind::Json => {
            let payload = body.ok_or_else(|| {
                ApiProtocolError::invalid_arguments(operation, "operation requires a JSON body")
            })?;
            let serialized = serde_json::to_string(payload).map_err(|error| {
                ApiProtocolError::invalid_arguments(
                    operation,
                    format!("request body is not serializable JSON: {error}"),
                )
            })?;
            (
                vec![Header {
                    name: "content-type".to_string(),
                    value: "application/json".to_string(),
                }],
                Some(serialized),
            )
        }
    };

    if matches!(operation, "pin.create" | "pin.delete") {
        if let Some(value) = args.get("idempotency_key").filter(|value| !value.is_null()) {
            let value = value.as_str().ok_or_else(|| {
                ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `idempotency_key` must be a string when provided",
                )
            })?;
            if value.trim().is_empty() {
                return Err(ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `idempotency_key` must not be empty",
                ));
            }
            headers.push(Header {
                name: "idempotency-key".to_string(),
                value: value.to_string(),
            });
        }
    }

    if matches!(
        operation,
        "entry.delete" | "sql.delete" | "asset.delete" | "access.put" | "ugoite.apply"
    ) {
        if let Some(value) = args.get("human_approval").filter(|value| !value.is_null()) {
            let value = value.as_str().ok_or_else(|| {
                ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `human_approval` must be a string when provided",
                )
            })?;
            if value.is_empty() {
                return Err(ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `human_approval` must not be empty",
                ));
            }
            headers.push(Header {
                name: "x-ugoite-human-approval".to_string(),
                value: value.to_string(),
            });
        }
    }

    // Browser-approved step-up challenges are distinct from human-approval
    // tokens: they prove fresh human presence for one bound Space mutation.
    if matches!(
        operation,
        "space.create"
            | "space.patch"
            | "space.members.invite"
            | "space.members.update_role"
            | "space.members.revoke"
            | "pin.create"
            | "pin.delete"
    ) {
        if let Some(value) = args.get("step_up").filter(|value| !value.is_null()) {
            let value = value.as_str().ok_or_else(|| {
                ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `step_up` must be a string when provided",
                )
            })?;
            if value.trim().is_empty() {
                return Err(ApiProtocolError::invalid_arguments(
                    operation,
                    "argument `step_up` must not be empty",
                ));
            }
            headers.push(Header {
                name: "x-ugoite-step-up".to_string(),
                value: value.to_string(),
            });
        }
    }

    Ok(PreparedRequest {
        operation: operation.to_string(),
        method: spec.method,
        path,
        headers,
        body: serialized_body,
        body_kind: spec.body_kind,
    })
}

/// Decode one transport response with the same semantics in CLI and browser.
pub fn decode_response(operation: &str, response: ApiResponse) -> Result<Value, ApiProtocolError> {
    let spec =
        operation_spec(operation).ok_or_else(|| ApiProtocolError::invalid_operation(operation))?;
    let body = response.body.trim();
    let parsed = if body.is_empty() {
        None
    } else {
        match serde_json::from_str::<Value>(body) {
            Ok(value) => Some(value),
            Err(error) => {
                if looks_like_html(&response.headers, body) {
                    return Err(ApiProtocolError::invalid_response(
                        operation,
                        response.status,
                        "API endpoint returned HTML instead of JSON. If this is the single-image app root, configure the client with an API base ending in `/api`.",
                    ));
                }
                if (200..300).contains(&response.status) {
                    return Err(ApiProtocolError::invalid_response(
                        operation,
                        response.status,
                        format!(
                            "{}: response was not valid JSON: {error}",
                            spec.failure_context
                        ),
                    ));
                }
                None
            }
        }
    };

    if (200..300).contains(&response.status) {
        return Ok(parsed.unwrap_or(Value::Null));
    }

    let detail = parsed
        .as_ref()
        .and_then(|payload| payload.get("detail"))
        .cloned()
        .or_else(|| (parsed.is_none() && !body.is_empty()).then(|| Value::String(body.to_string())))
        .map(Box::new);
    let detail_message = detail
        .as_ref()
        .and_then(|detail| {
            parsed
                .is_some()
                .then(|| read_detail_message(detail.as_ref()))
                .flatten()
        })
        .or_else(|| {
            parsed.as_ref().and_then(|payload| {
                payload
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|message| !message.trim().is_empty())
                    .map(str::to_owned)
            })
        })
        .or_else(|| {
            parsed.as_ref().and_then(|payload| match payload {
                Value::String(message) if !message.trim().is_empty() => Some(message.clone()),
                _ => None,
            })
        })
        .or_else(|| (!response.status_text.trim().is_empty()).then(|| response.status_text.clone()))
        .or_else(|| (parsed.is_none() && !body.is_empty()).then(|| body.to_string()))
        .unwrap_or_else(|| format!("HTTP {}", response.status));

    let kind = parsed
        .as_ref()
        .and_then(|payload| payload.get("kind"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| match response.status {
            401 | 403 => "forbidden".to_string(),
            404 => "not_found".to_string(),
            409 => "conflict".to_string(),
            410 => "expired".to_string(),
            422 => "invalid_arguments".to_string(),
            501 => "unimplemented".to_string(),
            502 | 503 => "dependency_unavailable".to_string(),
            _ => "internal".to_string(),
        });

    Err(ApiProtocolError {
        kind,
        message: format!("{}: {detail_message}", spec.failure_context),
        operation: Some(operation.to_string()),
        status: Some(response.status),
        detail,
        payload: parsed.map(Box::new),
    })
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum ProtocolCommand {
    Prepare {
        operation: String,
        #[serde(default = "empty_object")]
        arguments: Value,
        body: Option<Value>,
    },
    Decode {
        operation: String,
        response: ApiResponse,
    },
    Operations,
    Version,
}

#[derive(Debug, Serialize)]
struct ProtocolEnvelope {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ApiProtocolError>,
}

/// JSON command boundary used by the raw WASM adapter.
pub fn invoke_json(input: &str) -> String {
    let envelope = match serde_json::from_str::<ProtocolCommand>(input) {
        Ok(ProtocolCommand::Prepare {
            operation,
            arguments,
            body,
        }) => match prepare_request(&operation, &arguments, body.as_ref()) {
            Ok(request) => success(serde_json::to_value(request).unwrap_or(Value::Null)),
            Err(error) => failure(error),
        },
        Ok(ProtocolCommand::Decode {
            operation,
            response,
        }) => match decode_response(&operation, response) {
            Ok(value) => success(value),
            Err(error) => failure(error),
        },
        Ok(ProtocolCommand::Operations) => success(json!(SUPPORTED_OPERATIONS)),
        Ok(ProtocolCommand::Version) => success(json!({ "protocol_version": PROTOCOL_VERSION })),
        Err(error) => failure(ApiProtocolError {
            kind: "invalid_command".to_string(),
            message: format!("Invalid Ugoite API protocol command: {error}"),
            operation: None,
            status: None,
            detail: None,
            payload: None,
        }),
    };

    serde_json::to_string(&envelope).unwrap_or_else(|error| {
        format!(
            "{{\"ok\":false,\"error\":{{\"kind\":\"serialization\",\"message\":{}}}}}",
            serde_json::to_string(&error.to_string())
                .unwrap_or_else(|_| "\"serialization failure\"".to_string())
        )
    })
}

// Canonical protocol metadata. `prepare_request` separately maps operation
// names to explicit path/query arguments; it does not redefine method, body,
// failure, or authentication behavior.
// One ordered declaration emits both the stable public operation manifest and
// the typed request/response/auth metadata registry.
macro_rules! operation_registry {
    ($(
        $operation:literal => $method:expr, $failure_context:literal,
            $body_kind:expr, $auth_intent:expr;
    )+ $(,)?) => {
        pub const SUPPORTED_OPERATIONS: &[&str] = &[
            $( $operation, )+
        ];

        static OPERATION_SPECS: &[OperationSpec] = &[
            $( OperationSpec {
                operation: $operation,
                method: $method,
                failure_context: $failure_context,
                body_kind: $body_kind,
                auth_intent: $auth_intent,
            }, )+
        ];
    };
}

operation_registry! {
    "auth.get_config" => HttpMethod::Get, "Failed to load auth config", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "auth.get_session" => HttpMethod::Get, "Failed to load auth session", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "auth.audit" => HttpMethod::Get, "Failed to load node audit log", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "auth.clear_session" => HttpMethod::Delete, "Failed to clear auth session", RequestBodyKind::None, AuthIntent::RequireCredential;
    "auth.accept_invitation" => HttpMethod::Post, "Failed to accept invitation", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "auth.list_sessions" => HttpMethod::Get, "Failed to list browser sessions", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "auth.revoke_session" => HttpMethod::Delete, "Failed to revoke browser session", RequestBodyKind::None, AuthIntent::RequireCredential;
    "auth.step_up.start" => HttpMethod::Post, "Failed to start step-up challenge", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "auth.step_up.status" => HttpMethod::Get, "Failed to check step-up challenge", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "auth.step_up.approve" => HttpMethod::Post, "Failed to approve step-up challenge", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "auth.recovery.owner_start" => HttpMethod::Post, "Failed to start owner recovery", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "auth.recovery.owner_finish" => HttpMethod::Post, "Failed to finish owner recovery", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "preferences.get" => HttpMethod::Get, "Failed to load preferences", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "preferences.patch" => HttpMethod::Patch, "Failed to update preferences", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.list" => HttpMethod::Get, "Failed to list spaces", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "space.create" => HttpMethod::Post, "Failed to create space", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.get" => HttpMethod::Get, "Failed to get space", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "space.audit" => HttpMethod::Get, "Failed to load Space audit log", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "space.health" => HttpMethod::Get, "Failed to inspect Space health", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.list" => HttpMethod::Get, "Failed to list Knowledge changes", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.page" => HttpMethod::Get, "Failed to page Knowledge changes", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.query" => HttpMethod::Get, "Failed to query Knowledge changes", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.inspect" => HttpMethod::Get, "Failed to inspect Knowledge change", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.affected.get" => HttpMethod::Get, "Failed to get Change target evidence", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.revert.preview" => HttpMethod::Get, "Failed to preview Knowledge change revert", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "change.revert" => HttpMethod::Post, "Failed to revert Knowledge change", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "run.inspect" => HttpMethod::Get, "Failed to inspect Run", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "run.undo.preview" => HttpMethod::Get, "Failed to preview Run undo", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "run.undo" => HttpMethod::Post, "Failed to undo Run", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "ugoite.apply" => HttpMethod::Post, "Failed to apply Knowledge operations", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "pin.list" => HttpMethod::Get, "Failed to list publication pins", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "pin.create" => HttpMethod::Post, "Failed to create publication pin", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "pin.delete" => HttpMethod::Delete, "Failed to delete publication pin", RequestBodyKind::None, AuthIntent::RequireCredential;
    "space.pin_diff" => HttpMethod::Get, "Failed to diff publication pins", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "space.patch" => HttpMethod::Patch, "Failed to patch space", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.test_connection" => HttpMethod::Post, "Failed to test connection", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.members.list" => HttpMethod::Get, "Failed to list members", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "space.members.invite" => HttpMethod::Post, "Failed to invite member", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.members.update_role" => HttpMethod::Post, "Failed to update role", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "space.members.revoke" => HttpMethod::Delete, "Failed to revoke member", RequestBodyKind::None, AuthIntent::RequireCredential;
    "space.recovery.force_reset" => HttpMethod::Post, "Failed to issue owner recovery approval", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "form.list_types" => HttpMethod::Get, "Failed to list form types", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "form.list" => HttpMethod::Get, "Failed to list forms", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "form.get" => HttpMethod::Get, "Failed to get form", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "form.upsert" => HttpMethod::Post, "Failed to save form", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "entry.list" => HttpMethod::Get, "Failed to list entries", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "entry.query" => HttpMethod::Post, "Failed to query entries", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "entry.query.count" => HttpMethod::Post, "Failed to count entries", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "tool.runs.open" => HttpMethod::Post, "Failed to open Tool run", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.manifest" => HttpMethod::Post, "Failed to read Tool Package manifest", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.blob" => HttpMethod::Post, "Failed to read Tool Package blob", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.revision.manifest" => HttpMethod::Post, "Failed to read Tool Package revision manifest", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.revision.blob" => HttpMethod::Post, "Failed to read Tool Package revision blob", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.publish.prepare" => HttpMethod::Post, "Failed to prepare Tool Package publication", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.publish.upload" => HttpMethod::Post, "Failed to upload Tool Package blob", RequestBodyKind::Multipart, AuthIntent::RequireCredential;
    "tool.packages.publish.finalize" => HttpMethod::Post, "Failed to finalize Tool Package publication", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.packages.publish.status" => HttpMethod::Post, "Failed to inspect Tool Package publication", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.forms.list" => HttpMethod::Post, "Failed to list Forms for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.forms.get" => HttpMethod::Post, "Failed to get Form for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.entries.query" => HttpMethod::Post, "Failed to query Entries for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.entries.get" => HttpMethod::Post, "Failed to get Entry for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.entries.create" => HttpMethod::Post, "Failed to create Entry for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "tool.entries.patch" => HttpMethod::Post, "Failed to update Entry for Tool", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "entry.get" => HttpMethod::Get, "Failed to get entry", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "entry.create" => HttpMethod::Post, "Failed to create entry", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "entry.update" => HttpMethod::Put, "Failed to update entry", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "entry.delete" => HttpMethod::Delete, "Failed to delete entry", RequestBodyKind::None, AuthIntent::RequireCredential;
    "entry.history" => HttpMethod::Get, "Failed to get entry history", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "entry.revision" => HttpMethod::Get, "Failed to get entry revision", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "entry.restore" => HttpMethod::Post, "Failed to restore entry", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "sql.lint" => HttpMethod::Post, "Failed to lint SQL", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "sql.list" => HttpMethod::Get, "Failed to list saved SQL", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "sql.get" => HttpMethod::Get, "Failed to get saved SQL", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "sql.create" => HttpMethod::Post, "Failed to create saved SQL", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "sql.update" => HttpMethod::Put, "Failed to update saved SQL", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "sql.delete" => HttpMethod::Delete, "Failed to delete saved SQL", RequestBodyKind::None, AuthIntent::RequireCredential;
    "sql.query" => HttpMethod::Post, "Failed to query SQL", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "sql.query.plan" => HttpMethod::Post, "Failed to plan SQL query", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "sql.query.count" => HttpMethod::Post, "Failed to count SQL query rows", RequestBodyKind::Json, AuthIntent::AllowAnonymous;
    "agent.list" => HttpMethod::Get, "Failed to list agents", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "agent.create" => HttpMethod::Post, "Failed to create agent", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "agent.revoke" => HttpMethod::Delete, "Failed to revoke agent", RequestBodyKind::None, AuthIntent::RequireCredential;
    "approval.issue" => HttpMethod::Post, "Failed to issue human approval", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "access.get" => HttpMethod::Get, "Failed to load access policy", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "access.put" => HttpMethod::Put, "Failed to update access policy", RequestBodyKind::Json, AuthIntent::RequireCredential;
    "asset.upload" => HttpMethod::Post, "Failed to upload asset", RequestBodyKind::Multipart, AuthIntent::RequireCredential;
    "asset.read" => HttpMethod::Get, "Failed to read asset", RequestBodyKind::None, AuthIntent::AllowAnonymous;
    "asset.delete" => HttpMethod::Delete, "Failed to delete asset", RequestBodyKind::None, AuthIntent::RequireCredential;
    "asset.list" => HttpMethod::Get, "Failed to list assets", RequestBodyKind::None, AuthIntent::AllowAnonymous;
}

/// Work-facing read projection generated by xtask (`work-projection-generate`)
/// from this registry and the server OpenAPI snapshot. Embedded as text so the
/// api-client stays free of new runtime dependencies.
pub const WORK_OPERATION_PROJECTION_JSON: &str = include_str!("work_projection.json");

/// Operations the Work engine may dispatch as reads.
pub const WORK_MODEL_READ_OPERATIONS: &[&str] = &[
    "form.list",
    "entry.query",
    "sql.lint",
    "sql.query.plan",
    "sql.query",
    "sql.query.count",
    "tool.packages.revision.manifest",
];

fn operation_spec(operation: &str) -> Option<OperationSpec> {
    OPERATION_SPECS
        .iter()
        .find(|spec| spec.operation == operation)
        .copied()
}

fn required_string(
    operation: &str,
    args: &Map<String, Value>,
    key: &str,
) -> Result<String, ApiProtocolError> {
    match args.get(key) {
        Some(Value::String(value)) if !value.is_empty() => Ok(value.clone()),
        _ => Err(ApiProtocolError::invalid_arguments(
            operation,
            format!("argument `{key}` must be a non-empty string"),
        )),
    }
}

fn optional_string(
    operation: &str,
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ApiProtocolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(ApiProtocolError::invalid_arguments(
            operation,
            format!("argument `{key}` must be a string when provided"),
        )),
    }
}

fn optional_u64(
    operation: &str,
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<u64>, ApiProtocolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_u64().map(Some).ok_or_else(|| {
            ApiProtocolError::invalid_arguments(
                operation,
                format!("argument `{key}` must be a non-negative integer when provided"),
            )
        }),
    }
}

fn optional_bool(
    operation: &str,
    args: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, ApiProtocolError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        _ => Err(ApiProtocolError::invalid_arguments(
            operation,
            format!("argument `{key}` must be a boolean when provided"),
        )),
    }
}

fn encoded_path(segments: &[String], query: &[(String, String)]) -> Result<String, String> {
    let mut url = Url::parse("https://ugoite.invalid").map_err(|error| error.to_string())?;
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|_| "base URL cannot contain path segments".to_string())?;
        path.clear();
        for segment in segments {
            path.push(segment);
        }
    }
    if !query.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (key, value) in query {
            pairs.append_pair(key, value);
        }
    }
    let mut result = url.path().to_string();
    if let Some(query) = url.query() {
        result.push('?');
        result.push_str(query);
    }
    Ok(result)
}

fn read_detail_message(value: &Value) -> Option<String> {
    match value {
        Value::String(message) if !message.trim().is_empty() => Some(message.clone()),
        Value::Array(items) => {
            let messages: Vec<String> = items.iter().filter_map(read_detail_message).collect();
            (!messages.is_empty()).then(|| messages.join("\n"))
        }
        Value::Object(object) => {
            if let Some(Value::String(message)) = object.get("msg") {
                if !message.trim().is_empty() {
                    return Some(message.clone());
                }
            }
            if let Some(Value::String(message)) = object.get("message") {
                if !message.trim().is_empty() {
                    return Some(message.clone());
                }
            }
            serde_json::to_string(value).ok()
        }
        Value::Number(_) | Value::Bool(_) => None,
        _ => None,
    }
}

fn looks_like_html(headers: &[Header], body: &str) -> bool {
    let content_type_is_html = headers.iter().any(|header| {
        header.name.eq_ignore_ascii_case("content-type")
            && header.value.to_ascii_lowercase().contains("text/html")
    });
    let lower = body.trim_start().to_ascii_lowercase();
    content_type_is_html || lower.starts_with("<!doctype html") || lower.starts_with("<html")
}

fn empty_object() -> Value {
    Value::Object(Map::new())
}

fn success(value: Value) -> ProtocolEnvelope {
    ProtocolEnvelope {
        ok: true,
        value: Some(value),
        error: None,
    }
}

fn failure(error: ApiProtocolError) -> ProtocolEnvelope {
    ProtocolEnvelope {
        ok: false,
        value: None,
        error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_operation_is_rejected_by_the_protocol() {
        let operation = "unknown.operation";
        let error = prepare_request(operation, &json!({}), None)
            .expect_err("unknown operation must be rejected");
        assert_eq!(error.kind, "invalid_operation");
        assert_eq!(error.operation.as_deref(), Some(operation));
    }

    fn form_header(name: &str, value: &str) -> Header {
        Header {
            name: name.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn parses_form_upsert_receipt_and_older_server_response() {
        let headers = vec![
            form_header(
                FORM_UPSERT_FORM_ID_HEADER,
                "0199c2b2-7c00-7000-8000-000000000001",
            ),
            form_header(FORM_UPSERT_FORM_VERSION_HEADER, "2"),
            form_header(FORM_UPSERT_APPLIED_HEADER, "true"),
            form_header(FORM_UPSERT_CHANGE_ID_HEADER, "form-evolve:form-1:1"),
        ];
        assert_eq!(
            parse_form_upsert_metadata(&headers, 201).expect("valid receipt"),
            Some(FormUpsertResponseMetadata {
                form_id: "0199c2b2-7c00-7000-8000-000000000001".into(),
                form_version: 2,
                applied: true,
                change_id: Some("form-evolve:form-1:1".into()),
            })
        );
        assert_eq!(
            parse_form_upsert_metadata(&[], 201).expect("old server"),
            None
        );
        assert_eq!(
            parse_form_upsert_metadata(
                &[
                    form_header(
                        FORM_UPSERT_FORM_ID_HEADER,
                        "0199c2b2-7c00-7000-8000-000000000001",
                    ),
                    form_header(FORM_UPSERT_FORM_VERSION_HEADER, "2"),
                    form_header(FORM_UPSERT_APPLIED_HEADER, "false"),
                ],
                201,
            )
            .expect("valid no-op receipt"),
            Some(FormUpsertResponseMetadata {
                form_id: "0199c2b2-7c00-7000-8000-000000000001".into(),
                form_version: 2,
                applied: false,
                change_id: None,
            })
        );
    }

    #[test]
    fn rejects_partial_or_inconsistent_form_upsert_receipt() {
        for headers in [
            vec![form_header(FORM_UPSERT_FORM_ID_HEADER, "form-id")],
            vec![
                form_header(FORM_UPSERT_FORM_ID_HEADER, "form-id"),
                form_header(FORM_UPSERT_FORM_VERSION_HEADER, "1"),
                form_header(FORM_UPSERT_APPLIED_HEADER, "true"),
            ],
            vec![
                form_header(FORM_UPSERT_FORM_ID_HEADER, "form-id"),
                form_header(FORM_UPSERT_FORM_VERSION_HEADER, "1"),
                form_header(FORM_UPSERT_APPLIED_HEADER, "false"),
                form_header(FORM_UPSERT_CHANGE_ID_HEADER, "unexpected"),
            ],
            vec![
                form_header(FORM_UPSERT_FORM_ID_HEADER, "form-id"),
                form_header(FORM_UPSERT_FORM_ID_HEADER, "other-form-id"),
                form_header(FORM_UPSERT_FORM_VERSION_HEADER, "1"),
                form_header(FORM_UPSERT_APPLIED_HEADER, "false"),
            ],
        ] {
            assert_eq!(
                parse_form_upsert_metadata(&headers, 201)
                    .expect_err("invalid receipt metadata")
                    .kind,
                "invalid_response"
            );
        }
    }

    #[test]
    fn test_api_req_api_001_encodes_path_segments_and_query_values() {
        let request = prepare_request(
            "entry.get",
            &json!({"space_id": "team/東京", "entry_id": "entry-1"}),
            None,
        )
        .expect("request");

        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.path,
            "/spaces/team%2F%E6%9D%B1%E4%BA%AC/entries/entry-1"
        );
    }

    #[test]
    fn entry_list_encodes_an_optional_limit() {
        let request = prepare_request(
            "entry.list",
            &json!({"space_id": "demo", "limit": 10_000}),
            None,
        )
        .expect("request");

        assert_eq!(request.path, "/spaces/demo/entries?limit=10000");
    }

    #[test]
    fn entry_query_uses_the_canonical_post_route() {
        let body = json!({
            "query": {"scope": {"kind": "all"}},
            "projection": {"kind": "preview"},
            "limit": 50
        });
        let request = prepare_request("entry.query", &json!({"space_id": "demo"}), Some(&body))
            .expect("request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/spaces/demo/entries/query");
        assert_eq!(
            request.body.expect("body"),
            serde_json::to_string(&body).expect("encode")
        );
    }

    #[test]
    fn tool_operations_use_only_the_scoped_post_routes() {
        for (operation, path) in [
            ("tool.runs.open", "/spaces/demo/tools/runs/open"),
            (
                "tool.packages.manifest",
                "/spaces/demo/tools/packages/manifest",
            ),
            ("tool.packages.blob", "/spaces/demo/tools/packages/blob"),
            (
                "tool.packages.revision.manifest",
                "/spaces/demo/tools/packages/revision/manifest",
            ),
            (
                "tool.packages.revision.blob",
                "/spaces/demo/tools/packages/revision/blob",
            ),
            (
                "tool.packages.publish.prepare",
                "/spaces/demo/tools/packages/publish/prepare",
            ),
            (
                "tool.packages.publish.finalize",
                "/spaces/demo/tools/packages/publish/finalize",
            ),
            (
                "tool.packages.publish.status",
                "/spaces/demo/tools/packages/publish/status",
            ),
            ("tool.forms.list", "/spaces/demo/tools/forms/list"),
            ("tool.forms.get", "/spaces/demo/tools/forms/get"),
            ("tool.entries.query", "/spaces/demo/tools/entries/query"),
            ("tool.entries.get", "/spaces/demo/tools/entries/get"),
            ("tool.entries.create", "/spaces/demo/tools/entries"),
            ("tool.entries.patch", "/spaces/demo/tools/entries/patch"),
        ] {
            let body = json!({"capability": "signed-tool-run"});
            let request = prepare_request(operation, &json!({"space_id": "demo"}), Some(&body))
                .expect("Tool operation is registered");
            assert_eq!(request.method, HttpMethod::Post);
            assert_eq!(request.path, path);
            assert_eq!(
                operation_spec(operation)
                    .expect("operation spec")
                    .auth_intent,
                AuthIntent::RequireCredential
            );
        }
    }

    #[test]
    fn tool_package_reads_require_authenticated_json_requests() {
        for (operation, body) in [
            (
                "tool.packages.manifest",
                json!({"capability": "run-capability"}),
            ),
            (
                "tool.packages.blob",
                json!({"capability": "run-capability", "digest": "sha256:abc"}),
            ),
            (
                "tool.packages.revision.manifest",
                json!({"entry_id": "tool-entry", "revision_id": "tool-revision"}),
            ),
            (
                "tool.packages.revision.blob",
                json!({
                    "entry_id": "tool-entry",
                    "revision_id": "tool-revision",
                    "digest": "sha256:abc"
                }),
            ),
        ] {
            let request = prepare_request(operation, &json!({"space_id": "demo"}), Some(&body))
                .expect("Tool Package read request prepares");
            let encoded_body = serde_json::to_string(&body).expect("body serializes");
            assert_eq!(request.method, HttpMethod::Post);
            assert_eq!(request.body_kind, RequestBodyKind::Json);
            assert_eq!(request.body.as_deref(), Some(encoded_body.as_str()));
            assert_eq!(
                operation_spec(operation)
                    .expect("operation spec")
                    .auth_intent,
                AuthIntent::RequireCredential
            );
        }
    }

    #[test]
    fn tool_package_upload_uses_attempt_and_digest_path_with_multipart_body() {
        let request = prepare_request(
            "tool.packages.publish.upload",
            &json!({
                "space_id": "demo",
                "attempt_id": "attempt-1",
                "digest": "sha256:abc"
            }),
            None,
        )
        .expect("Tool Package upload request prepares");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(
            request.path,
            "/spaces/demo/tools/packages/publish/attempt-1/blobs/sha256:abc"
        );
        assert_eq!(request.body_kind, RequestBodyKind::Multipart);
        assert!(request.body.is_none());
        assert_eq!(
            operation_spec("tool.packages.publish.upload")
                .expect("operation spec")
                .auth_intent,
            AuthIntent::RequireCredential
        );
    }

    #[test]
    fn entry_query_count_uses_a_separate_canonical_route() {
        let request = prepare_request(
            "entry.query.count",
            &json!({"space_id": "demo"}),
            Some(&json!({"query": {"scope": {"kind": "all"}}})),
        )
        .expect("request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/spaces/demo/entries/query/count");
    }

    #[test]
    fn sql_query_uses_the_stateless_post_route() {
        let body = json!({
            "sql": "SELECT * FROM form_tasks ORDER BY _ugoite_id",
            "parameters": {},
            "limit": 100
        });
        let request = prepare_request("sql.query", &json!({"space_id": "demo"}), Some(&body))
            .expect("request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/spaces/demo/sql/query");
    }

    #[test]
    fn sql_query_count_uses_a_separate_stateless_route() {
        let request = prepare_request(
            "sql.query.count",
            &json!({"space_id": "demo"}),
            Some(&json!({"sql": "SELECT * FROM form_tasks"})),
        )
        .expect("request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/spaces/demo/sql/query/count");
    }

    #[test]
    fn sql_query_plan_uses_the_stateless_plan_route() {
        let body = json!({
            "sql": "SELECT * FROM \"Expense\"",
            "parameters": {},
            "parameter_types": {},
            "form_binding_guards": [{"name": "Expense", "form_id": "form-1"}]
        });
        let request = prepare_request("sql.query.plan", &json!({"space_id": "demo"}), Some(&body))
            .expect("SQL plan request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/spaces/demo/sql/query/plan");
        assert_eq!(
            request.body.expect("body"),
            serde_json::to_string(&body).expect("encode")
        );
    }

    #[test]
    fn sql_lint_uses_a_global_offline_route() {
        let body = json!({"sql": "SELECT * FROM \"Expense\"", "profile": "standard"});
        let request =
            prepare_request("sql.lint", &json!({}), Some(&body)).expect("SQL lint request");
        assert_eq!(request.method, HttpMethod::Post);
        assert_eq!(request.path, "/sql/lint");
        assert_eq!(request.body_kind, RequestBodyKind::Json);
        assert_eq!(
            request.body.expect("body"),
            serde_json::to_string(&body).expect("encode")
        );
        assert_eq!(
            operation_auth_intent("sql.lint"),
            Some(AuthIntent::AllowAnonymous)
        );
    }

    #[test]
    fn sql_query_accepts_an_exact_saved_revision_selector_without_sql_text() {
        let body = json!({
            "saved_sql": {"id": "saved-1", "revision_id": "revision-2"},
            "parameters": {},
            "limit": 100
        });
        let request = prepare_request("sql.query", &json!({"space_id": "demo"}), Some(&body))
            .expect("saved SQL query request");
        assert_eq!(request.path, "/spaces/demo/sql/query");
        assert_eq!(
            request.body.expect("body"),
            serde_json::to_string(&body).unwrap()
        );
    }

    #[test]
    fn sql_count_accepts_an_exact_saved_revision_selector_without_sql_text() {
        let body = json!({
            "saved_sql": {"id": "saved-1", "revision_id": "revision-2"},
            "parameters": {}
        });
        let request = prepare_request("sql.query.count", &json!({"space_id": "demo"}), Some(&body))
            .expect("saved SQL count request");
        assert_eq!(request.path, "/spaces/demo/sql/query/count");
    }

    #[test]
    fn entry_list_encodes_an_optional_offset_for_paging() {
        let request = prepare_request(
            "entry.list",
            &json!({"space_id": "demo", "limit": 1000, "offset": 2000}),
            None,
        )
        .expect("request");

        assert_eq!(request.path, "/spaces/demo/entries?limit=1000&offset=2000");
    }

    #[test]
    fn change_page_encodes_limit_and_cursor() {
        let request = prepare_request(
            "change.page",
            &json!({"space_id": "demo", "limit": 20, "cursor": "a.b+/="}),
            None,
        )
        .expect("change page request");
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.path,
            "/spaces/demo/changes/page?limit=20&cursor=a.b%2B%2F%3D"
        );
    }

    #[test]
    fn change_query_encodes_filters_and_rejects_invalid_timestamp_types() {
        let request = prepare_request(
            "change.query",
            &json!({
                "space_id": "demo",
                "limit": 20,
                "cursor": "opaque+token",
                "actor_principal_id": "actor 1",
                "run_id": "run-1",
                "text": "Travel",
                "created_after_micros": -10,
                "created_before_micros": 100,
                "sort": [
                    {"field": "actor_principal_id", "direction": "asc"},
                    {"field": "created_at_micros", "direction": "desc"}
                ],
            }),
            None,
        )
        .expect("change query request");
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.path,
            "/spaces/demo/changes/query?limit=20&cursor=opaque%2Btoken&actor_principal_id=actor+1&run_id=run-1&text=Travel&created_after_micros=-10&created_before_micros=100&sort=actor_principal_id%3Aasc%2Ccreated_at_micros%3Adesc"
        );

        let error = prepare_request(
            "change.query",
            &json!({"space_id": "demo", "created_after_micros": "yesterday"}),
            None,
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("created_after_micros must be an integer"));
    }

    #[test]
    fn change_inspect_uses_a_bounded_read_only_route() {
        let request = prepare_request(
            "change.inspect",
            &json!({"space_id": "demo", "change_id": "change-1", "limit": 10}),
            None,
        )
        .expect("change inspect request");
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(request.body_kind, RequestBodyKind::None);
        assert_eq!(
            request.path,
            "/spaces/demo/changes/change-1/inspect?limit=10"
        );

        let next_page = prepare_request(
            "change.inspect",
            &json!({
                "space_id": "demo",
                "change_id": "change-1",
                "cursor": "v1.eyJvZmZzZXQiOjEwfQ.sig"
            }),
            None,
        )
        .expect("change inspect continuation request");
        assert_eq!(
            next_page.path,
            "/spaces/demo/changes/change-1/inspect?cursor=v1.eyJvZmZzZXQiOjEwfQ.sig"
        );

        let error = prepare_request(
            "change.inspect",
            &json!({"space_id": "demo", "change_id": "change-1", "limit": 11}),
            None,
        )
        .unwrap_err();
        assert!(error.to_string().contains("between 1 and 10"));

        let error = prepare_request(
            "change.inspect",
            &json!({"space_id": "demo", "change_id": "change-1", "cursor": ""}),
            None,
        )
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("cursor must be a non-empty string"));
    }

    #[test]
    fn run_inspect_rejects_unbounded_pages_and_blank_cursors() {
        for limit in [0, 11] {
            let error = prepare_request(
                "run.inspect",
                &json!({"space_id": "demo", "run_id": "run-1", "limit": limit}),
                None,
            )
            .expect_err("Run inspection page limits are bounded");
            assert!(error.to_string().contains("between 1 and 10"));
        }

        let error = prepare_request(
            "run.inspect",
            &json!({"space_id": "demo", "run_id": "run-1", "cursor": ""}),
            None,
        )
        .expect_err("Run inspection cursor is non-empty");
        assert!(error
            .to_string()
            .contains("cursor must be a non-empty string"));
    }

    #[test]
    fn change_affected_get_uses_a_read_only_target_route() {
        let request = prepare_request(
            "change.affected.get",
            &json!({
                "space_id": "demo",
                "change_id": "change-1",
                "entry_id": "00000000-0000-0000-0000-000000000001",
            }),
            None,
        )
        .expect("Change target request");
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.path,
            "/spaces/demo/changes/change-1/affected/00000000-0000-0000-0000-000000000001"
        );
    }

    #[test]
    fn entry_history_encodes_optional_paging_arguments() {
        let request = prepare_request(
            "entry.history",
            &json!({"space_id": "demo", "entry_id": "entry-1", "limit": 51, "offset": 50}),
            None,
        )
        .expect("request");

        assert_eq!(
            request.path,
            "/spaces/demo/entries/entry-1/history?limit=51&offset=50"
        );
    }

    #[test]
    fn change_and_pin_operations_use_the_portable_publication_routes() {
        let changes = prepare_request("change.list", &json!({"space_id": "team/東京"}), None)
            .expect("change list request");
        assert_eq!(changes.path, "/spaces/team%2F%E6%9D%B1%E4%BA%AC/changes");

        let pin = prepare_request(
            "pin.create",
            &json!({"space_id": "demo", "idempotency_key": "pin-attempt-1"}),
            Some(&json!({"name": "release-current"})),
        )
        .expect("pin create request");
        assert_eq!(pin.method, HttpMethod::Post);
        assert_eq!(pin.path, "/spaces/demo/pins");
        assert_eq!(
            pin.headers,
            vec![
                Header {
                    name: "content-type".into(),
                    value: "application/json".into(),
                },
                Header {
                    name: "idempotency-key".into(),
                    value: "pin-attempt-1".into(),
                }
            ]
        );

        let delete = prepare_request(
            "pin.delete",
            &json!({
                "space_id": "demo",
                "pin_name": "release-current",
                "idempotency_key": "pin-attempt-1"
            }),
            None,
        )
        .expect("pin delete request");
        assert_eq!(delete.path, "/spaces/demo/pins/release-current");
        assert_eq!(
            delete.headers,
            vec![Header {
                name: "idempotency-key".into(),
                value: "pin-attempt-1".into(),
            }]
        );

        let diff = prepare_request(
            "space.pin_diff",
            &json!({
                "space_id": "demo",
                "from": "release-before",
                "to": "release-current"
            }),
            None,
        )
        .expect("pin diff request");
        assert_eq!(diff.method, HttpMethod::Get);
        assert_eq!(
            diff.path,
            "/spaces/demo/pins/diff?from=release-before&to=release-current"
        );

        let entry = prepare_request(
            "entry.get",
            &json!({
                "space_id": "demo",
                "entry_id": "entry-1",
                "pin": "release-before"
            }),
            None,
        )
        .expect("pinned entry request");
        assert_eq!(
            entry.path,
            "/spaces/demo/entries/entry-1?pin=release-before"
        );

        let revert = prepare_request(
            "change.revert",
            &json!({"space_id": "demo", "change_id": "change-1"}),
            Some(&json!({})),
        )
        .expect("change revert request");
        assert_eq!(revert.path, "/spaces/demo/changes/change-1/revert");

        let revert_preview = prepare_request(
            "change.revert.preview",
            &json!({"space_id": "demo", "change_id": "change-1"}),
            None,
        )
        .expect("change revert preview request");
        assert_eq!(revert_preview.method, HttpMethod::Get);
        assert_eq!(
            revert_preview.path,
            "/spaces/demo/changes/change-1/revert/preview"
        );

        let undo = prepare_request(
            "run.undo",
            &json!({"space_id": "demo", "run_id": "run-1"}),
            Some(&json!({})),
        )
        .expect("run undo request");
        assert_eq!(undo.body_kind, RequestBodyKind::Json);
        assert_eq!(undo.path, "/spaces/demo/runs/run-1/undo");

        let undo_preview = prepare_request(
            "run.undo.preview",
            &json!({"space_id": "demo", "run_id": "run-1"}),
            None,
        )
        .expect("Run undo preview request");
        assert_eq!(undo_preview.method, HttpMethod::Get);
        assert_eq!(undo_preview.path, "/spaces/demo/runs/run-1/undo/preview");

        let run_inspect = prepare_request(
            "run.inspect",
            &json!({
                "space_id": "demo space",
                "run_id": "run/one",
                "limit": 2,
                "cursor": "opaque cursor",
            }),
            None,
        )
        .expect("Run inspection request");
        assert_eq!(run_inspect.method, HttpMethod::Get);
        assert_eq!(
            run_inspect.path,
            "/spaces/demo%20space/runs/run%2Fone/inspect?limit=2&cursor=opaque+cursor"
        );
    }

    #[test]
    fn dangerous_operations_put_human_approval_in_a_header_only() {
        let request = prepare_request(
            "entry.delete",
            &json!({
                "space_id": "demo",
                "entry_id": "entry-1",
                "human_approval": "a".repeat(43)
            }),
            None,
        )
        .expect("approval-bound delete request");
        assert_eq!(request.path, "/spaces/demo/entries/entry-1");
        assert_eq!(
            request.headers,
            vec![Header {
                name: "x-ugoite-human-approval".into(),
                value: "a".repeat(43)
            }]
        );
        assert!(request.body.is_none());

        let apply = prepare_request(
            "ugoite.apply",
            &json!({
                "space_id": "demo",
                "human_approval": "a".repeat(43)
            }),
            Some(&json!({
                "operations": [{"kind": "remove", "id": "entry-1"}]
            })),
        )
        .expect("approval-bound apply request");
        assert_eq!(
            apply.headers,
            vec![
                Header {
                    name: "content-type".into(),
                    value: "application/json".into()
                },
                Header {
                    name: "x-ugoite-human-approval".into(),
                    value: "a".repeat(43)
                }
            ]
        );
    }

    #[test]
    fn step_up_operations_encode_challenge_lifecycle() {
        let start = prepare_request(
            "auth.step_up.start",
            &json!({}),
            Some(&json!({"operation": "space.create"})),
        )
        .expect("step-up start request");
        assert_eq!(start.path, "/auth/step-up/start");
        assert_eq!(start.body_kind, RequestBodyKind::Json);

        let status = prepare_request(
            "auth.step_up.status",
            &json!({"challenge_id": "01900000-0000-7000-8000-000000000003"}),
            None,
        )
        .expect("step-up status request");
        assert_eq!(
            status.path,
            "/auth/step-up/status?challenge_id=01900000-0000-7000-8000-000000000003"
        );

        let approve = prepare_request(
            "auth.step_up.approve",
            &json!({}),
            Some(&json!({"challenge_id": "01900000-0000-7000-8000-000000000003"})),
        )
        .expect("step-up approve request");
        assert_eq!(approve.path, "/auth/step-up/approve");
    }

    #[test]
    fn space_mutations_put_step_up_challenge_in_a_header_only() {
        let request = prepare_request(
            "space.patch",
            &json!({"space_id": "demo", "step_up": "challenge-1"}),
            Some(&json!({"name": "renamed"})),
        )
        .expect("step-up-bound patch request");
        assert_eq!(request.path, "/spaces/demo");
        assert!(request
            .headers
            .iter()
            .any(|header| { header.name == "x-ugoite-step-up" && header.value == "challenge-1" }));
        assert!(!request
            .headers
            .iter()
            .any(|header| { header.name == "x-ugoite-human-approval" }));
    }

    #[test]
    fn step_up_errors_preserve_stable_codes_in_payload() {
        // Unknown, expired, consumed, and mismatched challenges all fail
        // closed with one code (403 STEP_UP_INVALID, no 404 branch).
        let error = decode_response(
            "space.create",
            ApiResponse {
                status: 403,
                status_text: "Forbidden".into(),
                headers: vec![],
                body: json!({
                    "code": "STEP_UP_INVALID",
                    "message": "unknown step-up challenge"
                })
                .to_string(),
            },
        )
        .expect_err("must fail");
        assert_eq!(
            error.payload.as_deref(),
            Some(&json!({
                "code": "STEP_UP_INVALID",
                "message": "unknown step-up challenge"
            })),
            "stable step-up codes must survive decode"
        );
    }

    #[test]
    fn space_audit_encodes_viewer_filters_and_paging() {
        let request = prepare_request(
            "space.audit",
            &json!({
                "space_id": "team/東京",
                "offset": 25,
                "limit": 25,
                "action": "authorization.denied",
                "actor_principal_id": "actor-1",
                "outcome": "deny"
            }),
            None,
        )
        .expect("request");

        assert_eq!(
            request.path,
            "/spaces/team%2F%E6%9D%B1%E4%BA%AC/audit?offset=25&limit=25&action=authorization.denied&actor_principal_id=actor-1&outcome=deny"
        );
    }

    #[test]
    fn test_api_req_api_002_builds_json_body_once() {
        let request = prepare_request(
            "entry.create",
            &json!({"space_id": "demo"}),
            Some(&json!({
                "id": "entry-1",
                "form": "Note",
                "fields": {"Body": "Hello"}
            })),
        )
        .expect("request");

        assert_eq!(request.body_kind, RequestBodyKind::Json);
        assert_eq!(request.headers[0].value, "application/json");
        assert_eq!(
            serde_json::from_str::<Value>(request.body.as_deref().expect("body")).unwrap(),
            json!({
                "id": "entry-1",
                "form": "Note",
                "fields": {"Body": "Hello"}
            })
        );
    }

    #[test]
    fn structured_entry_payloads_use_the_same_portable_operations() {
        // Transport-neutral authority: structured bodies ride the existing
        // `entry.create` / `entry.update` operations without new endpoints.
        let create = prepare_request(
            "entry.create",
            &json!({"space_id": "demo"}),
            Some(&json!({
                "id": "entry-1",
                "form": "Note",
                "tags": ["inbox"],
                "fields": {"Body": "Hello"},
            })),
        )
        .expect("structured create");
        assert_eq!(create.method, HttpMethod::Post);
        assert_eq!(create.path, "/spaces/demo/entries");
        assert_eq!(
            serde_json::from_str::<Value>(create.body.as_deref().expect("body")).unwrap(),
            json!({
                "id": "entry-1",
                "form": "Note",
                "tags": ["inbox"],
                "fields": {"Body": "Hello"},
            })
        );

        let update = prepare_request(
            "entry.update",
            &json!({"space_id": "demo", "entry_id": "entry-1"}),
            Some(&json!({
                "form": "Note",
                "fields": {"Body": "Edited"},
            })),
        )
        .expect("structured update");
        assert_eq!(update.method, HttpMethod::Put);
        assert_eq!(update.path, "/spaces/demo/entries/entry-1");
    }

    #[test]
    fn test_req_sec_012_owner_recovery_operation_has_no_account_credential_api() {
        let force_reset = prepare_request(
            "space.recovery.force_reset",
            &json!({"space_id": "team"}),
            Some(&json!({"principal_id": "01900000-0000-7000-8000-000000000001"})),
        )
        .expect("owner force-reset request");
        assert_eq!(force_reset.path, "/spaces/team/admin/recovery/force-reset");
        assert_eq!(
            force_reset.headers,
            vec![Header {
                name: "content-type".into(),
                value: "application/json".into()
            }]
        );

        for operation in [
            "space.recovery.force_reset",
            "auth.recovery.owner_start",
            "auth.recovery.owner_finish",
        ] {
            assert!(SUPPORTED_OPERATIONS.contains(&operation));
        }
    }

    #[test]
    fn test_api_req_api_001_decodes_validation_detail_without_object_placeholders() {
        let error = decode_response(
            "space.create",
            ApiResponse {
                status: 422,
                status_text: "Unprocessable Entity".into(),
                headers: vec![Header {
                    name: "content-type".into(),
                    value: "application/json".into(),
                }],
                body: json!({"detail": [{"msg": "Input should be at least 1 character"}]})
                    .to_string(),
            },
        )
        .expect_err("must fail");

        assert!(error
            .message
            .contains("Input should be at least 1 character"));
        assert!(!error.message.contains("[object Object]"));
    }

    #[test]
    fn test_api_req_api_001_decodes_top_level_error_messages() {
        let error = decode_response(
            "space.create",
            ApiResponse {
                status: 403,
                status_text: "Forbidden".into(),
                headers: vec![],
                body: json!({
                    "code": "RECENT_PASSKEY_REQUIRED",
                    "message": "repeat Passkey authentication within five minutes"
                })
                .to_string(),
            },
        )
        .expect_err("must fail");

        assert_eq!(
            error.message,
            "Failed to create space: repeat Passkey authentication within five minutes"
        );
    }

    #[test]
    fn decodes_plain_text_errors_with_status_derived_kind() {
        let error = decode_response(
            "auth.audit",
            ApiResponse {
                status: 403,
                status_text: "Forbidden".into(),
                headers: vec![],
                body: "node admin role is required".into(),
            },
        )
        .expect_err("plain-text error responses must fail");

        assert_eq!(error.kind, "forbidden");
        assert_eq!(error.status, Some(403));
        assert_eq!(
            error.detail.as_deref().and_then(Value::as_str),
            Some("node admin role is required")
        );
        assert_eq!(error.message, "Failed to load node audit log: Forbidden");
    }

    #[test]
    fn derives_protocol_error_kind_from_http_status() {
        for (status, expected_kind) in [
            (401, "forbidden"),
            (404, "not_found"),
            (409, "conflict"),
            (410, "expired"),
            (422, "invalid_arguments"),
            (501, "unimplemented"),
            (502, "dependency_unavailable"),
            (503, "dependency_unavailable"),
            (500, "internal"),
        ] {
            let error = decode_response(
                "auth.audit",
                ApiResponse {
                    status,
                    status_text: String::new(),
                    headers: vec![],
                    body: String::new(),
                },
            )
            .expect_err("non-success responses must fail");

            assert_eq!(error.kind, expected_kind, "status {status}");
        }
    }

    #[test]
    fn test_api_req_api_001_preserves_unsupported_form_type_change_details() {
        let error = decode_response(
            "form.upsert",
            ApiResponse {
                status: 422,
                status_text: "Unprocessable Entity".into(),
                headers: vec![],
                body: json!({
                    "code": "FORM_FIELD_TYPE_CHANGE_NOT_SUPPORTED",
                    "message": "Changing the type of existing Form field 'time' from 'timestamp' to 'date' is not supported; create a new field instead"
                })
                .to_string(),
            },
        )
        .expect_err("unsupported Form type changes must fail");

        assert_eq!(
            error.message,
            "Failed to save form: Changing the type of existing Form field 'time' from 'timestamp' to 'date' is not supported; create a new field instead"
        );
        assert_eq!(
            error
                .payload
                .as_deref()
                .and_then(|payload| payload.get("code"))
                .and_then(Value::as_str),
            Some("FORM_FIELD_TYPE_CHANGE_NOT_SUPPORTED")
        );
    }

    #[test]
    fn asset_read_without_context_preserves_machine_code() {
        // Additive contract (#2824): the 403 for an Asset read without
        // Form/Entry context keeps its status and message, and the new
        // ASSET_CONTEXT_REQUIRED code rides in the payload so browsers and
        // the CLI read the same machine code.
        let error = decode_response(
            "asset.read",
            ApiResponse {
                status: 403,
                status_text: "Forbidden".into(),
                headers: vec![],
                body: json!({
                    "code": "ASSET_CONTEXT_REQUIRED",
                    "message": "asset reads require a containing Form and Entry context"
                })
                .to_string(),
            },
        )
        .expect_err("context-free asset reads must fail");

        assert_eq!(error.kind, "forbidden");
        assert_eq!(error.status, Some(403));
        assert_eq!(
            error
                .payload
                .as_deref()
                .and_then(|payload| payload.get("code"))
                .and_then(Value::as_str),
            Some("ASSET_CONTEXT_REQUIRED")
        );
        assert!(error.message.contains("Failed to read asset"));
    }

    #[test]
    fn test_api_req_api_001_uses_status_text_for_non_message_detail_values() {
        let error = decode_response(
            "auth.get_config",
            ApiResponse {
                status: 409,
                status_text: "Conflict".into(),
                headers: vec![Header {
                    name: "content-type".into(),
                    value: "application/json".into(),
                }],
                body: json!({"detail": 123}).to_string(),
            },
        )
        .expect_err("must fail");

        assert_eq!(error.message, "Failed to load auth config: Conflict");
    }

    #[test]
    fn test_api_req_api_001_rejects_html_api_base_response() {
        let error = decode_response(
            "space.list",
            ApiResponse {
                status: 200,
                status_text: "OK".into(),
                headers: vec![Header {
                    name: "content-type".into(),
                    value: "text/html".into(),
                }],
                body: "<!doctype html><title>Ugoite</title>".into(),
            },
        )
        .expect_err("must fail");

        assert_eq!(error.kind, "invalid_response");
        assert!(error.message.contains("ending in `/api`"));
    }

    #[test]
    fn test_api_req_api_002_accepts_empty_success_response() {
        let value = decode_response(
            "entry.delete",
            ApiResponse {
                status: 204,
                status_text: "No Content".into(),
                headers: vec![],
                body: String::new(),
            },
        )
        .expect("success");
        assert_eq!(value, Value::Null);
    }

    #[test]
    fn test_api_req_api_001_json_boundary_round_trips_prepare_and_decode() {
        let prepared = invoke_json(
            r#"{"action":"prepare","operation":"form.get","arguments":{"space_id":"demo","form_name":"Meeting Notes"}}"#,
        );
        let prepared: Value = serde_json::from_str(&prepared).unwrap();
        assert_eq!(prepared["ok"], true);
        assert_eq!(
            prepared["value"]["path"],
            "/spaces/demo/forms/Meeting%20Notes"
        );

        let decoded = invoke_json(
            r#"{"action":"decode","operation":"form.get","response":{"status":200,"status_text":"OK","headers":[],"body":"{\"name\":\"Meeting Notes\"}"}}"#,
        );
        let decoded: Value = serde_json::from_str(&decoded).unwrap();
        assert_eq!(decoded["value"]["name"], "Meeting Notes");
    }

    #[test]
    fn form_upsert_supports_an_additive_create_only_query() {
        let body = json!({"name": "Tools"});
        let create_only = prepare_request(
            "form.upsert",
            &json!({"space_id": "demo", "create_only": true}),
            Some(&body),
        )
        .expect("create-only Form request");
        assert_eq!(create_only.path, "/spaces/demo/forms?create_only=true");

        let normal = prepare_request(
            "form.upsert",
            &json!({"space_id": "demo", "create_only": false}),
            Some(&body),
        )
        .expect("normal Form upsert request");
        assert_eq!(normal.path, "/spaces/demo/forms");

        let invalid = prepare_request(
            "form.upsert",
            &json!({"space_id": "demo", "create_only": "true"}),
            Some(&body),
        )
        .expect_err("create_only must be a boolean");
        assert_eq!(invalid.kind, "invalid_arguments");
    }

    #[test]
    fn space_health_encodes_only_requested_checkpoint_names() {
        let request = prepare_request(
            "space.health",
            &json!({"space_id": "demo", "checkpoints": ["before-upgrade", "nightly"]}),
            None,
        )
        .expect("health request");
        assert_eq!(request.method, HttpMethod::Get);
        assert_eq!(
            request.path,
            "/spaces/demo/health?checkpoint=before-upgrade&checkpoint=nightly"
        );
    }

    #[test]
    fn test_api_req_api_001_supported_operation_registry_prepares_and_decodes() {
        let mut operations = std::collections::BTreeSet::new();
        for operation in SUPPORTED_OPERATIONS {
            assert!(
                operations.insert(operation),
                "duplicate operation: {operation}"
            );
            let spec = operation_spec(operation)
                .unwrap_or_else(|| panic!("missing decoder metadata for {operation}"));
            let arguments = sample_arguments(operation);
            let body = (spec.body_kind == RequestBodyKind::Json).then(|| json!({}));
            let request =
                prepare_request(operation, &arguments, body.as_ref()).unwrap_or_else(|error| {
                    panic!("missing prepare definition for {operation}: {error}")
                });
            assert_eq!(request.operation.as_str(), *operation);
            assert_eq!(request.method, spec.method, "method drift for {operation}");
            assert_eq!(
                request.body_kind, spec.body_kind,
                "body kind drift for {operation}"
            );
        }

        let response = invoke_json(r#"{"action":"operations"}"#);
        let response: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(response["value"], json!(SUPPORTED_OPERATIONS));
    }

    fn sample_arguments(operation: &str) -> Value {
        let mut arguments = Map::new();
        let needs_space_id = operation.starts_with("space.")
            || operation.starts_with("change.")
            || operation.starts_with("pin.")
            || matches!(operation, "run.inspect" | "run.undo" | "run.undo.preview")
            || operation == "ugoite.apply"
            || operation.starts_with("form.")
            || operation.starts_with("entry.")
            || operation.starts_with("search.")
            || (operation.starts_with("sql.") && operation != "sql.lint")
            || operation.starts_with("agent.")
            || operation.starts_with("approval.")
            || operation.starts_with("access.")
            || operation.starts_with("asset.")
            || operation.starts_with("tool.");
        if needs_space_id && !matches!(operation, "space.list" | "space.create") {
            arguments.insert("space_id".into(), json!("demo"));
        }
        if matches!(
            operation,
            "space.members.update_role" | "space.members.revoke" | "space.recovery.force_reset"
        ) {
            arguments.insert(
                "principal_id".into(),
                json!("01900000-0000-7000-8000-000000000001"),
            );
        }
        if operation == "auth.revoke_session" {
            arguments.insert(
                "session_id".into(),
                json!("01900000-0000-7000-8000-000000000002"),
            );
        }
        if operation == "auth.step_up.status" {
            arguments.insert(
                "challenge_id".into(),
                json!("01900000-0000-7000-8000-000000000003"),
            );
        }
        if operation == "form.get" {
            arguments.insert("form_name".into(), json!("Meeting Notes"));
        }
        if matches!(
            operation,
            "entry.get"
                | "entry.update"
                | "entry.delete"
                | "entry.history"
                | "entry.revision"
                | "entry.restore"
        ) {
            arguments.insert("entry_id".into(), json!("entry-1"));
        }
        if matches!(operation, "entry.get" | "entry.history" | "entry.revision") {
            arguments.insert("pin".into(), json!("release-current"));
        }
        if operation == "entry.revision" {
            arguments.insert("revision_id".into(), json!("revision-1"));
        }
        if operation == "space.pin_diff" {
            arguments.insert("from".into(), json!("release-before"));
            arguments.insert("to".into(), json!("release-current"));
        }
        if matches!(operation, "sql.get" | "sql.update" | "sql.delete") {
            arguments.insert("sql_id".into(), json!("saved-1"));
        }
        if operation == "asset.delete" {
            arguments.insert("asset_id".into(), json!("asset-1"));
        }
        if operation == "asset.read" {
            arguments.insert("asset_id".into(), json!("asset-1"));
            arguments.insert("form".into(), json!("Meeting"));
            arguments.insert("entry_id".into(), json!("entry-1"));
        }
        if operation == "tool.packages.publish.upload" {
            arguments.insert("attempt_id".into(), json!("attempt-1"));
            arguments.insert("digest".into(), json!("sha256:abc"));
        }
        if operation == "pin.delete" {
            arguments.insert("pin_name".into(), json!("release-current"));
        }
        if matches!(operation, "change.revert" | "change.revert.preview") {
            arguments.insert("change_id".into(), json!("change-1"));
        }
        if operation == "change.affected.get" {
            arguments.insert("change_id".into(), json!("change-1"));
            arguments.insert(
                "entry_id".into(),
                json!("01900000-0000-7000-8000-000000000004"),
            );
        }
        if operation == "change.inspect" {
            arguments.insert("change_id".into(), json!("change-1"));
            arguments.insert("limit".into(), json!(10));
            arguments.insert("cursor".into(), json!("v1.page.sig"));
        }
        if matches!(operation, "run.undo" | "run.undo.preview") {
            arguments.insert("run_id".into(), json!("run-1"));
        }
        if operation == "run.inspect" {
            arguments.insert("run_id".into(), json!("run-1"));
            arguments.insert("limit".into(), json!(10));
            arguments.insert("cursor".into(), json!("v1.page.sig"));
        }
        if operation == "ugoite.apply" {
            arguments.insert("operations".into(), json!([]));
        }
        if operation == "agent.revoke" {
            arguments.insert(
                "agent_id".into(),
                json!("01900000-0000-7000-8000-000000000003"),
            );
        }
        if operation.starts_with("access.") {
            arguments.insert("kind".into(), json!("entry"));
            arguments.insert("resource_id".into(), json!("entry-1"));
        }
        Value::Object(arguments)
    }

    #[test]
    fn anonymous_mutations_fail_fast_from_registry_intent() {
        // Every registered operation declares an auth intent.
        for operation in SUPPORTED_OPERATIONS {
            assert!(
                operation_auth_intent(operation).is_some(),
                "missing auth intent for {operation}"
            );
        }
        // Reads may intentionally stay anonymous, including side-effect-free
        // query POSTs.
        for operation in [
            "space.list",
            "space.get",
            "entry.list",
            "entry.query",
            "entry.query.count",
            "sql.query",
            "sql.query.plan",
            "sql.query.count",
            "form.list",
            "auth.get_session",
        ] {
            assert_eq!(
                operation_auth_intent(operation),
                Some(AuthIntent::AllowAnonymous),
                "{operation}"
            );
            assert!(!operation_requires_credential(operation));
            require_operation_credential(operation, false).expect("reads pass through");
        }
        // Token-bearing auth flows carry their own authorization.
        for operation in [
            "auth.accept_invitation",
            "auth.recovery.owner_start",
            "auth.recovery.owner_finish",
        ] {
            assert_eq!(
                operation_auth_intent(operation),
                Some(AuthIntent::AllowAnonymous),
                "{operation}"
            );
            require_operation_credential(operation, false).expect("token flow passes");
        }
        // Mutations require a credential and fail fast without one.
        for operation in [
            "space.create",
            "space.patch",
            "entry.create",
            "entry.update",
            "entry.delete",
            "form.upsert",
            "sql.create",
            "asset.upload",
            "auth.revoke_session",
            "pin.create",
        ] {
            assert_eq!(
                operation_auth_intent(operation),
                Some(AuthIntent::RequireCredential),
                "{operation}"
            );
            assert!(operation_requires_credential(operation));
            require_operation_credential(operation, true).expect("credentialed passes");
            let error = require_operation_credential(operation, false).expect_err("must fail fast");
            assert_eq!(error.kind, "unauthenticated");
            assert_eq!(error.operation.as_deref(), Some(operation));
            assert!(!error.message.contains("401"), "no transport involved");
        }
        // Unknown operations defer to prepare_request's invalid_operation.
        assert_eq!(operation_auth_intent("nope.missing"), None);
        assert!(!operation_requires_credential("nope.missing"));
        require_operation_credential("nope.missing", false).expect("unknown passes through");
    }
}
