//! Short-lived, operator-local host for the fixed Tool Package runner.
//!
//! The browser only talks to this exact loopback origin. This module keeps
//! CLI credentials and remote Tool capabilities on the native side and maps a
//! small allowlist of Ugoite API requests to Core methods or the remote API.

use std::{
    collections::{HashMap, HashSet},
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{connect_info::ConnectInfo, State},
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode},
    response::Response,
    routing::any,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::watch};
use ugoite_core::entry_query::{EntryPage, EntryPageRequest};
use ugoite_domain::{
    id::FormId,
    tool::{ToolAccessScope, ToolFieldValue, ToolRunContext},
    tool_package::{
        BuiltToolPackageV1, ToolPackageDigest, TOOL_PACKAGE_MAX_MANIFEST_BYTES,
        TOOL_PACKAGE_MAX_TOTAL_BYTES,
    },
};
use ugoite_iceberg::service::UgoiteService;
use uuid::Uuid;

use crate::{cli_config::SpaceTarget, http};

const MAX_REQUEST_BYTES: usize = 1_100_000;
const MAX_ACTIVE_RUNS: usize = 16;
const MAX_TRACKED_CHANGES_PER_RUN: usize = 4_096;
const HOST_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const HOST_UNCLAIMED_TIMEOUT: Duration = Duration::from_secs(60);
const SESSION_COOKIE: &str = "ugoite_tool_session";

#[derive(Clone, Debug)]
pub struct LaunchTool {
    pub space_id: String,
    pub entry_id: String,
    pub revision_id: String,
    pub package_reference: PackageReference,
    pub read_only: bool,
    pub draft_preview: bool,
    pub draft_package: Option<Arc<BuiltToolPackageV1>>,
    pub local_read_context: Option<ToolRunContext>,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub struct PackageReference {
    pub package_field_name: String,
    pub root_digest: String,
    pub form_id: String,
    pub form_version: u32,
}

#[derive(Clone)]
struct HostState {
    target: SpaceTarget,
    launch: LaunchTool,
    origin: String,
    token_state: Arc<Mutex<TokenState>>,
    runs: Arc<tokio::sync::Mutex<HashMap<String, ToolRun>>>,
    last_activity: Arc<Mutex<Instant>>,
    started_at: Instant,
    shutdown_tx: watch::Sender<bool>,
}

struct TokenState {
    launch_token: Option<String>,
    session_token: Option<String>,
}

struct ToolRun {
    tool_entry_id: String,
    revision_id: String,
    capability: RunCapability,
    inspected_changes: HashSet<String>,
}

#[derive(Clone)]
enum RunCapability {
    Local(ToolRunContext),
    Remote(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AllowedApi {
    SessionExchange,
    SessionClose,
    RevisionPackageManifest,
    RevisionPackageBlob,
    FormList,
    EntryQuery,
    RunOpen,
    ToolFormList,
    ToolFormGet,
    ToolEntryQuery,
    ToolEntryGet,
    ToolEntryCreate,
    ToolEntryPatch,
    ChangeInspect,
}

pub async fn serve(target: SpaceTarget, launch: LaunchTool) -> Result<()> {
    ToolPackageDigest::parse(launch.package_reference.root_digest.clone())
        .context("Tool Package root digest is invalid")?;
    if launch.draft_preview != launch.draft_package.is_some()
        || (launch.draft_preview && (!launch.read_only || launch.local_read_context.is_some()))
    {
        anyhow::bail!("Draft Tool preview launch state is invalid");
    }
    let launch_token = random_token()?;
    let session_token = random_token()?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .context("bind local Tool host")?;
    let address = listener
        .local_addr()
        .context("read local Tool host address")?;
    let origin = format!("http://127.0.0.1:{}", address.port());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let state = HostState {
        target,
        launch,
        origin: origin.clone(),
        token_state: Arc::new(Mutex::new(TokenState {
            launch_token: Some(launch_token.clone()),
            session_token: Some(session_token),
        })),
        runs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        last_activity: Arc::new(Mutex::new(Instant::now())),
        started_at: Instant::now(),
        shutdown_tx,
    };

    let app = Router::new()
        .fallback(any(api_handler))
        .with_state(state.clone());
    let server = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    );
    let url = format!("{origin}/#token={launch_token}");
    if let Err(error) = open_browser(&url) {
        eprintln!("Could not open the browser automatically: {error}");
        eprintln!("Open this one-time local URL in a browser: {url}");
    } else {
        eprintln!("Opening Tool in the browser. Close the Tool window or press Ctrl-C to stop.");
    }

    tokio::select! {
        result = server.with_graceful_shutdown(wait_for_shutdown(shutdown_rx, state.clone())) => {
            result.context("run local Tool host")?;
        }
        result = tokio::signal::ctrl_c() => {
            result.context("wait for Ctrl-C")?;
        }
    }
    Ok(())
}

async fn wait_for_shutdown(mut shutdown_rx: watch::Receiver<bool>, state: HostState) {
    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() { return; }
            }
            _ = tokio::time::sleep(Duration::from_secs(10)) => {
                let idle = state.last_activity.lock().map(|instant| instant.elapsed()).unwrap_or(HOST_IDLE_TIMEOUT);
                let unclaimed = state.token_state.lock().map(|tokens| tokens.launch_token.is_some()).unwrap_or(true);
                if (unclaimed && state.started_at.elapsed() >= HOST_UNCLAIMED_TIMEOUT)
                    || (!unclaimed && idle >= HOST_IDLE_TIMEOUT)
                {
                    let _ = state.shutdown_tx.send(true);
                    return;
                }
            }
        }
    }
}

async fn api_handler(
    State(state): State<HostState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let query = parts.uri.query().map(str::to_owned);
    let headers = parts.headers;
    let method = parts.method;

    if !remote.ip().is_loopback() {
        return error_response(StatusCode::FORBIDDEN, "Loopback connections only");
    }
    if !valid_host(&state, &headers) {
        return error_response(StatusCode::MISDIRECTED_REQUEST, "Invalid local Host");
    }
    if !valid_origin(&state, &method, &headers) {
        return error_response(StatusCode::FORBIDDEN, "Invalid local Origin");
    }
    mark_activity(&state);

    if !path.starts_with("/api/") && path != "/api" {
        return static_response(&path, &method);
    }

    let path = path.strip_prefix("/api").unwrap_or("");
    let segments = path
        .trim_start_matches('/')
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let Some(allowed) = allowed_api(&method, &segments) else {
        return error_response(StatusCode::NOT_FOUND, "Unsupported Tool API route");
    };
    let request_bytes = match to_bytes(body, MAX_REQUEST_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return error_response(StatusCode::PAYLOAD_TOO_LARGE, "Request is too large"),
    };

    if allowed == AllowedApi::SessionExchange {
        return exchange_session(&state, &request_bytes).await;
    }
    if allowed == AllowedApi::SessionClose {
        if !valid_session(&state, &headers) {
            return error_response(StatusCode::UNAUTHORIZED, "Tool host session is closed");
        }
        if !request_bytes.is_empty() {
            return error_response(StatusCode::BAD_REQUEST, "Invalid session close request");
        }
        let _ = state.shutdown_tx.send(true);
        return json_response(StatusCode::OK, json!({ "closed": true }));
    }
    if !valid_session(&state, &headers) {
        return error_response(StatusCode::UNAUTHORIZED, "Tool host session is closed");
    }

    if !matches!(allowed, AllowedApi::ChangeInspect)
        && query.as_deref().is_some_and(|query| !query.is_empty())
    {
        return error_response(StatusCode::BAD_REQUEST, "Unexpected Tool API query");
    }
    if matches!(
        allowed,
        AllowedApi::RevisionPackageManifest | AllowedApi::RevisionPackageBlob
    ) {
        let response = match dispatch_revision_package_bytes(
            &state,
            allowed,
            &segments,
            request_bytes,
        )
        .await
        {
            Ok(bytes) => package_bytes_response(StatusCode::OK, bytes),
            Err(error) => tool_api_error_response(error),
        };
        return refresh_session_cookie(&state, response);
    }
    if state.launch.draft_preview {
        return refresh_session_cookie(
            &state,
            error_response(
                StatusCode::FORBIDDEN,
                "Draft Tool preview has no Knowledge API capability",
            ),
        );
    }
    let result = dispatch_api(&state, allowed, &segments, query.as_deref(), request_bytes).await;
    let response = match result {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => tool_api_error_response(error),
    };
    refresh_session_cookie(&state, response)
}

fn allowed_api(method: &Method, segments: &[&str]) -> Option<AllowedApi> {
    match (method, segments) {
        (&Method::POST, ["session", "exchange"]) => Some(AllowedApi::SessionExchange),
        (&Method::POST, ["session", "close"]) => Some(AllowedApi::SessionClose),
        (&Method::POST, ["spaces", _, "tools", "packages", "revision", "manifest"]) => {
            Some(AllowedApi::RevisionPackageManifest)
        }
        (&Method::POST, ["spaces", _, "tools", "packages", "revision", "blob"]) => {
            Some(AllowedApi::RevisionPackageBlob)
        }
        (&Method::GET, ["spaces", _, "forms"]) => Some(AllowedApi::FormList),
        (&Method::POST, ["spaces", _, "entries", "query"]) => Some(AllowedApi::EntryQuery),
        (&Method::POST, ["spaces", _, "tools", "runs", "open"]) => Some(AllowedApi::RunOpen),
        (&Method::POST, ["spaces", _, "tools", "forms", "list"]) => Some(AllowedApi::ToolFormList),
        (&Method::POST, ["spaces", _, "tools", "forms", "get"]) => Some(AllowedApi::ToolFormGet),
        (&Method::POST, ["spaces", _, "tools", "entries", "query"]) => {
            Some(AllowedApi::ToolEntryQuery)
        }
        (&Method::POST, ["spaces", _, "tools", "entries", "get"]) => Some(AllowedApi::ToolEntryGet),
        (&Method::POST, ["spaces", _, "tools", "entries"]) => Some(AllowedApi::ToolEntryCreate),
        (&Method::POST, ["spaces", _, "tools", "entries", "patch"]) => {
            Some(AllowedApi::ToolEntryPatch)
        }
        (&Method::GET, ["spaces", _, "changes", _, "inspect"]) => Some(AllowedApi::ChangeInspect),
        _ => None,
    }
}

async fn exchange_session(state: &HostState, bytes: &Bytes) -> Response {
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "Invalid session request"),
    };
    if exact_keys(&value, &["token"], &["token"]).is_err() {
        return error_response(StatusCode::BAD_REQUEST, "Invalid session request");
    }
    let Some(token) = value.get("token").and_then(Value::as_str) else {
        return error_response(StatusCode::BAD_REQUEST, "Invalid session request");
    };
    let mut tokens = match state.token_state.lock() {
        Ok(tokens) => tokens,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "Session unavailable"),
    };
    let Some(expected) = tokens.launch_token.as_deref() else {
        return error_response(StatusCode::UNAUTHORIZED, "Launch token was already used");
    };
    if !constant_time_equal(expected.as_bytes(), token.as_bytes()) {
        return error_response(StatusCode::UNAUTHORIZED, "Invalid launch token");
    }
    tokens.launch_token = None;
    let Some(cookie) = tokens.session_token.as_deref() else {
        return error_response(StatusCode::UNAUTHORIZED, "Tool host session is closed");
    };
    let response = json_response(
        StatusCode::OK,
        json!({
            "space_id": state.launch.space_id,
            "entry_id": state.launch.entry_id,
            "revision_id": state.launch.revision_id,
            "package_reference": state.launch.package_reference,
            "read_only": state.launch.read_only,
            "draft_preview": state.launch.draft_preview,
        }),
    );
    with_headers(
        response,
        [(
            header::SET_COOKIE,
            format!(
                "{SESSION_COOKIE}={cookie}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=1800"
            ),
        )],
    )
}

async fn dispatch_revision_package_bytes(
    state: &HostState,
    api: AllowedApi,
    segments: &[&str],
    bytes: Bytes,
) -> Result<Vec<u8>, HostApiError> {
    let (space_id, target_space_id) = match &state.target {
        SpaceTarget::Core { space_id, .. } => (space_id.as_str(), space_id.as_str()),
        SpaceTarget::Remote { space_uid, .. } => (space_uid.as_str(), space_uid.as_str()),
    };
    if segments.get(1).copied() != Some(target_space_id) {
        return Err(HostApiError::new(StatusCode::NOT_FOUND, "Space not found"));
    }
    let body: Value = parse_json(bytes)?;
    let expected_keys = if api == AllowedApi::RevisionPackageBlob {
        &["entry_id", "revision_id", "digest"][..]
    } else {
        &["entry_id", "revision_id"][..]
    };
    exact_keys(&body, expected_keys, expected_keys)?;
    let entry_id = required_string(&body, "entry_id")?;
    let revision_id = required_string(&body, "revision_id")?;
    if entry_id != state.launch.entry_id || revision_id != state.launch.revision_id {
        return Err(HostApiError::new(
            StatusCode::FORBIDDEN,
            "Tool Package revision is fixed to this launch",
        ));
    }
    let digest = if api == AllowedApi::RevisionPackageBlob {
        Some(
            ToolPackageDigest::parse(required_string(&body, "digest")?.to_owned())
                .map_err(|error| HostApiError::new(StatusCode::BAD_REQUEST, error.to_string()))?,
        )
    } else {
        None
    };
    let result = if let Some(package) = state.launch.draft_package.as_ref() {
        match digest.as_ref() {
            Some(digest) => package.blobs.get(digest).cloned().ok_or_else(|| {
                HostApiError::new(
                    StatusCode::NOT_FOUND,
                    "Tool Package blob is not in this draft",
                )
            })?,
            None => package.manifest_bytes.clone(),
        }
    } else {
        match (&state.target, state.launch.local_read_context.as_ref()) {
            (SpaceTarget::Core { root, .. }, Some(context)) => {
                let service = UgoiteService::new_without_background_refresh(root)?;
                match digest.as_ref() {
                    Some(digest) => {
                        service
                            .read_tool_package_blob_local(space_id, context, digest)
                            .await?
                    }
                    None => {
                        service
                            .read_tool_package_manifest_local(space_id, context)
                            .await?
                    }
                }
            }
            (SpaceTarget::Core { .. }, None) => {
                return Err(HostApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Local Package read context is unavailable",
                ));
            }
            (SpaceTarget::Remote { .. }, None) => {
                let operation = if digest.is_some() {
                    "tool.packages.revision.blob"
                } else {
                    "tool.packages.revision.manifest"
                };
                http::execute_bytes_for_target_with_json_body(
                    &state.target,
                    operation,
                    json!({ "space_id": space_id }),
                    body,
                )
                .await?
            }
            (SpaceTarget::Remote { .. }, Some(_)) => {
                return Err(HostApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Remote Package read context is invalid",
                ));
            }
        }
    };
    let size_limit = if digest.is_some() {
        TOOL_PACKAGE_MAX_TOTAL_BYTES
    } else {
        TOOL_PACKAGE_MAX_MANIFEST_BYTES
    };
    if result.len() > size_limit {
        return Err(HostApiError::new(
            StatusCode::BAD_GATEWAY,
            "Tool Package response exceeds its size limit",
        ));
    }
    if digest.is_none()
        && ToolPackageDigest::from_bytes(&result).as_str()
            != state.launch.package_reference.root_digest
    {
        return Err(HostApiError::new(
            StatusCode::BAD_GATEWAY,
            "Tool Package manifest does not match the exact Entry Revision",
        ));
    }
    Ok(result)
}

async fn dispatch_api(
    state: &HostState,
    api: AllowedApi,
    segments: &[&str],
    raw_query: Option<&str>,
    bytes: Bytes,
) -> Result<Value, HostApiError> {
    let (space_id, target_space_id) = match &state.target {
        SpaceTarget::Core { space_id, .. } => (space_id.as_str(), space_id.as_str()),
        SpaceTarget::Remote { space_uid, .. } => (space_uid.as_str(), space_uid.as_str()),
    };
    if let Some(request_space) = segments.get(1) {
        if *request_space != target_space_id {
            return Err(HostApiError::new(StatusCode::NOT_FOUND, "Space not found"));
        }
    }
    match api {
        AllowedApi::SessionExchange
        | AllowedApi::SessionClose
        | AllowedApi::RevisionPackageManifest
        | AllowedApi::RevisionPackageBlob => unreachable!(),
        AllowedApi::FormList => {
            let value = remote_or_local(
                &state.target,
                "form.list",
                json!({ "space_id": space_id }),
                None,
                || async move {
                    let SpaceTarget::Core { root, .. } = &state.target else {
                        unreachable!()
                    };
                    Ok(Value::Array(
                        UgoiteService::new_without_background_refresh(root)?
                            .list_forms(space_id)
                            .await?,
                    ))
                },
            )
            .await?;
            Ok(value)
        }
        AllowedApi::EntryQuery => {
            let body: Value = parse_json(bytes)?;
            exact_keys(
                &body,
                &["query", "projection", "limit", "after"],
                &["query", "projection", "limit"],
            )?;
            let mut request: EntryPageRequest = serde_json::from_value(body)?;
            request.tool_access = None;
            let value = remote_or_local(
                &state.target,
                "entry.query",
                json!({ "space_id": space_id }),
                Some(serde_json::to_value(&request)?),
                || async move {
                    let SpaceTarget::Core { root, .. } = &state.target else {
                        unreachable!()
                    };
                    let page: EntryPage = UgoiteService::new_without_background_refresh(root)?
                        .query_entry_page(space_id, request)
                        .await?;
                    Ok(serde_json::to_value(page)?)
                },
            )
            .await?;
            Ok(value)
        }
        AllowedApi::RunOpen => {
            if state.runs.lock().await.len() >= MAX_ACTIVE_RUNS {
                return Err(HostApiError::new(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Tool run limit reached",
                ));
            }
            let mut request: Value = parse_json(bytes)?;
            exact_keys(
                &request,
                &["tool_entry_id", "tool_revision_id", "access"],
                &["tool_entry_id", "tool_revision_id", "access"],
            )?;
            let entry_id = required_string(&request, "tool_entry_id")?.to_owned();
            let revision_id = required_string(&request, "tool_revision_id")?.to_owned();
            if entry_id != state.launch.entry_id || revision_id != state.launch.revision_id {
                return Err(HostApiError::new(
                    StatusCode::FORBIDDEN,
                    "Tool launch is fixed",
                ));
            }
            let access: ToolAccessScope =
                serde_json::from_value(request.get("access").cloned().ok_or_else(|| {
                    HostApiError::new(StatusCode::BAD_REQUEST, "Tool scope is missing")
                })?)
                .map_err(|_| {
                    HostApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "Tool scope is invalid")
                })?;
            access.validate().map_err(|_| {
                HostApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "Tool scope is invalid")
            })?;
            let local_id = random_token().map_err(HostApiError::internal)?;
            let capability = match &state.target {
                SpaceTarget::Core { root, .. } => {
                    let context = UgoiteService::new_without_background_refresh(root)?
                        .open_tool_run_local(space_id, &entry_id, &revision_id, access)
                        .await?;
                    RunCapability::Local(context)
                }
                SpaceTarget::Remote { .. } => {
                    request["access"] = serde_json::to_value(access)?;
                    let response = remote(
                        &state.target,
                        "tool.runs.open",
                        json!({ "space_id": space_id }),
                        Some(request),
                    )
                    .await?;
                    let capability = required_string(&response, "capability")?.to_owned();
                    if capability.len() < 32 {
                        return Err(HostApiError::new(
                            StatusCode::BAD_GATEWAY,
                            "Tool API returned an invalid capability",
                        ));
                    }
                    RunCapability::Remote(capability)
                }
            };
            let mut runs = state.runs.lock().await;
            if runs.len() >= MAX_ACTIVE_RUNS {
                return Err(HostApiError::new(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Tool run limit reached",
                ));
            }
            runs.insert(
                local_id.clone(),
                ToolRun {
                    tool_entry_id: entry_id,
                    revision_id,
                    capability,
                    inspected_changes: HashSet::new(),
                },
            );
            Ok(json!({ "capability": local_id }))
        }
        AllowedApi::ToolFormList
        | AllowedApi::ToolFormGet
        | AllowedApi::ToolEntryQuery
        | AllowedApi::ToolEntryGet
        | AllowedApi::ToolEntryCreate
        | AllowedApi::ToolEntryPatch => {
            let mut body: Value = parse_json(bytes)?;
            let (allowed, required) = match api {
                AllowedApi::ToolFormList => (&["capability"][..], &["capability"][..]),
                AllowedApi::ToolFormGet => (
                    &["capability", "form_id"][..],
                    &["capability", "form_id"][..],
                ),
                AllowedApi::ToolEntryQuery => (
                    &["capability", "request"][..],
                    &["capability", "request"][..],
                ),
                AllowedApi::ToolEntryGet => (
                    &["capability", "form_id", "entry_id"][..],
                    &["capability", "form_id", "entry_id"][..],
                ),
                AllowedApi::ToolEntryCreate => (
                    &[
                        "capability",
                        "form_id",
                        "form_version",
                        "tags",
                        "fields",
                        "change_id",
                    ][..],
                    &["capability", "form_id", "form_version", "change_id"][..],
                ),
                AllowedApi::ToolEntryPatch => (
                    &[
                        "capability",
                        "form_id",
                        "form_version",
                        "entry_id",
                        "base_revision_id",
                        "tags",
                        "fields",
                        "change_id",
                    ][..],
                    &[
                        "capability",
                        "form_id",
                        "form_version",
                        "entry_id",
                        "base_revision_id",
                        "change_id",
                    ][..],
                ),
                _ => unreachable!(),
            };
            exact_keys(&body, allowed, required)?;
            let local_id = required_string(&body, "capability")?.to_owned();
            let mut runs = state.runs.lock().await;
            let run = runs
                .get_mut(&local_id)
                .ok_or_else(|| HostApiError::new(StatusCode::UNAUTHORIZED, "Tool run is closed"))?;
            if run.tool_entry_id != state.launch.entry_id
                || run.revision_id != state.launch.revision_id
            {
                return Err(HostApiError::new(
                    StatusCode::FORBIDDEN,
                    "Tool run does not match this launch",
                ));
            }
            let operation = match api {
                AllowedApi::ToolFormList => "tool.forms.list",
                AllowedApi::ToolFormGet => "tool.forms.get",
                AllowedApi::ToolEntryQuery => "tool.entries.query",
                AllowedApi::ToolEntryGet => "tool.entries.get",
                AllowedApi::ToolEntryCreate => "tool.entries.create",
                AllowedApi::ToolEntryPatch => "tool.entries.patch",
                _ => unreachable!(),
            };
            if matches!(
                api,
                AllowedApi::ToolEntryCreate | AllowedApi::ToolEntryPatch
            ) {
                let change_id = required_change_id(&body)?;
                if run.inspected_changes.len() >= MAX_TRACKED_CHANGES_PER_RUN
                    && !run.inspected_changes.contains(&change_id)
                {
                    return Err(HostApiError::new(
                        StatusCode::TOO_MANY_REQUESTS,
                        "Tool run Change limit reached",
                    ));
                }
                run.inspected_changes.insert(change_id);
            }
            match run.capability.clone() {
                RunCapability::Remote(remote_capability) => {
                    body["capability"] = json!(remote_capability);
                    let result = remote(
                        &state.target,
                        operation,
                        json!({ "space_id": space_id }),
                        Some(body),
                    )
                    .await?;
                    Ok(result)
                }
                RunCapability::Local(context) => {
                    local_tool_operation(state, space_id, api, &context, &body).await
                }
            }
        }
        AllowedApi::ChangeInspect => {
            let change_id = segments[3];
            let parameters = parse_query(raw_query)?;
            let limit = parameters
                .get("limit")
                .map(|value| value.parse::<usize>())
                .transpose()
                .map_err(|_| HostApiError::new(StatusCode::BAD_REQUEST, "Invalid Change limit"))?
                .unwrap_or(10);
            if !(1..=10).contains(&limit) {
                return Err(HostApiError::new(
                    StatusCode::BAD_REQUEST,
                    "Invalid Change limit",
                ));
            }
            let cursor = parameters.get("cursor").map(String::as_str);
            let mut runs = state.runs.lock().await;
            let Some((_, run)) = runs
                .iter_mut()
                .find(|(_, run)| run.inspected_changes.contains(change_id))
            else {
                return Err(HostApiError::new(StatusCode::NOT_FOUND, "Change not found"));
            };
            match &run.capability {
                RunCapability::Remote(_) => {
                    let arguments = change_inspect_arguments(space_id, change_id, limit, cursor);
                    remote(&state.target, "change.inspect", arguments, None).await
                }
                RunCapability::Local(_) => {
                    let SpaceTarget::Core { root, .. } = &state.target else {
                        unreachable!()
                    };
                    Ok(UgoiteService::new_without_background_refresh(root)?
                        .inspect_change(space_id, change_id, Some(limit), cursor)
                        .await?)
                }
            }
        }
    }
}

fn change_inspect_arguments(
    space_id: &str,
    change_id: &str,
    limit: usize,
    cursor: Option<&str>,
) -> Value {
    let mut arguments = json!({
        "space_id": space_id,
        "change_id": change_id,
        "limit": limit,
    });
    if let Some(cursor) = cursor {
        arguments["cursor"] = json!(cursor);
    }
    arguments
}

async fn local_tool_operation(
    state: &HostState,
    space_id: &str,
    api: AllowedApi,
    context: &ToolRunContext,
    body: &Value,
) -> Result<Value, HostApiError> {
    let SpaceTarget::Core { root, .. } = &state.target else {
        unreachable!()
    };
    let service = UgoiteService::new_without_background_refresh(root)?;
    match api {
        AllowedApi::ToolFormList => Ok(Value::Array(
            service.list_tool_forms_local(space_id, context).await?,
        )),
        AllowedApi::ToolFormGet => {
            let form_id: FormId =
                serde_json::from_value(body.get("form_id").cloned().ok_or_else(|| {
                    HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is missing")
                })?)
                .map_err(|_| HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is invalid"))?;
            Ok(service
                .get_tool_form_local(space_id, context, form_id)
                .await?)
        }
        AllowedApi::ToolEntryQuery => {
            let request: EntryPageRequest =
                serde_json::from_value(body.get("request").cloned().ok_or_else(|| {
                    HostApiError::new(StatusCode::BAD_REQUEST, "Entry query is missing")
                })?)
                .map_err(|_| {
                    HostApiError::new(StatusCode::BAD_REQUEST, "Entry query is invalid")
                })?;
            Ok(serde_json::to_value(
                service
                    .query_tool_entries_local(space_id, context, request)
                    .await?,
            )?)
        }
        AllowedApi::ToolEntryGet => {
            let form_id: FormId =
                serde_json::from_value(body.get("form_id").cloned().ok_or_else(|| {
                    HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is missing")
                })?)
                .map_err(|_| HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is invalid"))?;
            let entry_id = required_string(body, "entry_id")?;
            Ok(service
                .get_tool_entry_local(space_id, context, form_id, entry_id)
                .await?)
        }
        AllowedApi::ToolEntryCreate => {
            let form_id = parse_form_id(body)?;
            let form_version = required_u32(body, "form_version")?;
            let tags = body
                .get("tags")
                .and_then(Value::as_array)
                .map(|tags| {
                    tags.iter()
                        .map(|tag| {
                            tag.as_str().map(str::to_owned).ok_or_else(|| {
                                HostApiError::new(StatusCode::BAD_REQUEST, "Invalid Tool tag")
                            })
                        })
                        .collect()
                })
                .transpose()?
                .unwrap_or_default();
            let fields: Vec<ToolFieldValue> =
                serde_json::from_value(body.get("fields").cloned().unwrap_or_else(|| json!([])))
                    .map_err(|_| {
                        HostApiError::new(StatusCode::BAD_REQUEST, "Tool fields are invalid")
                    })?;
            let change_id = required_change_id(body)?;
            Ok(service
                .create_tool_entry_local(
                    space_id,
                    context,
                    form_id,
                    form_version,
                    tags,
                    fields,
                    change_id,
                    "cli",
                )
                .await?)
        }
        AllowedApi::ToolEntryPatch => {
            let form_id = parse_form_id(body)?;
            let form_version = required_u32(body, "form_version")?;
            let entry_id = required_string(body, "entry_id")?;
            let base_revision_id = required_string(body, "base_revision_id")?;
            let tags = match body.get("tags") {
                None | Some(Value::Null) => None,
                Some(Value::Array(tags)) => Some(
                    tags.iter()
                        .map(|tag| {
                            tag.as_str().map(str::to_owned).ok_or_else(|| {
                                HostApiError::new(StatusCode::BAD_REQUEST, "Invalid Tool tag")
                            })
                        })
                        .collect::<Result<Vec<_>, _>>()?,
                ),
                _ => {
                    return Err(HostApiError::new(
                        StatusCode::BAD_REQUEST,
                        "Tool tags are invalid",
                    ));
                }
            };
            let fields: Vec<ToolFieldValue> =
                serde_json::from_value(body.get("fields").cloned().unwrap_or_else(|| json!([])))
                    .map_err(|_| {
                        HostApiError::new(StatusCode::BAD_REQUEST, "Tool fields are invalid")
                    })?;
            let change_id = required_change_id(body)?;
            Ok(service
                .update_tool_entry_local(
                    space_id,
                    context,
                    entry_id,
                    form_id,
                    form_version,
                    base_revision_id,
                    tags,
                    fields,
                    change_id,
                    "cli",
                )
                .await?)
        }
        _ => Err(HostApiError::new(
            StatusCode::NOT_FOUND,
            "Unsupported Tool API route",
        )),
    }
}

async fn remote_or_local<F, Fut>(
    target: &SpaceTarget,
    operation: &str,
    arguments: Value,
    body: Option<Value>,
    local: F,
) -> Result<Value, HostApiError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    match target {
        SpaceTarget::Core { .. } => local().await.map_err(HostApiError::from_anyhow),
        SpaceTarget::Remote { .. } => remote(target, operation, arguments, body).await,
    }
}

async fn remote(
    target: &SpaceTarget,
    operation: &str,
    arguments: Value,
    body: Option<Value>,
) -> Result<Value, HostApiError> {
    http::execute_for_target(target, operation, arguments, body)
        .await
        .map_err(HostApiError::from_anyhow)
}

fn parse_json<T: serde::de::DeserializeOwned>(bytes: Bytes) -> Result<T, HostApiError> {
    serde_json::from_slice(&bytes)
        .map_err(|_| HostApiError::new(StatusCode::BAD_REQUEST, "Invalid JSON request"))
}

fn exact_keys(value: &Value, allowed: &[&str], required: &[&str]) -> Result<(), HostApiError> {
    let Some(object) = value.as_object() else {
        return Err(HostApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid Tool API request",
        ));
    };
    if object.keys().any(|key| !allowed.contains(&key.as_str()))
        || required.iter().any(|key| !object.contains_key(*key))
    {
        return Err(HostApiError::new(
            StatusCode::BAD_REQUEST,
            "Invalid Tool API request",
        ));
    }
    Ok(())
}

fn parse_form_id(body: &Value) -> Result<FormId, HostApiError> {
    serde_json::from_value(
        body.get("form_id")
            .cloned()
            .ok_or_else(|| HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is missing"))?,
    )
    .map_err(|_| HostApiError::new(StatusCode::BAD_REQUEST, "Form ID is invalid"))
}

fn required_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, HostApiError> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            HostApiError::new(
                StatusCode::BAD_REQUEST,
                "Required field is missing or invalid",
            )
        })
}

fn required_u32(value: &Value, key: &str) -> Result<u32, HostApiError> {
    value
        .get(key)
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or_else(|| {
            HostApiError::new(
                StatusCode::BAD_REQUEST,
                "Required field is missing or invalid",
            )
        })
}

fn required_change_id(value: &Value) -> Result<String, HostApiError> {
    let change_id = required_string(value, "change_id")?;
    if change_id.len() > 64 || Uuid::parse_str(change_id).is_err() {
        return Err(HostApiError::new(
            StatusCode::BAD_REQUEST,
            "Change ID is invalid",
        ));
    }
    Ok(change_id.to_owned())
}

fn parse_query(query: Option<&str>) -> Result<HashMap<String, String>, HostApiError> {
    let mut values = HashMap::new();
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
        if !matches!(key.as_ref(), "limit" | "cursor")
            || (key == "cursor" && value.len() > 16_384)
            || values
                .insert(key.into_owned(), value.into_owned())
                .is_some()
        {
            return Err(HostApiError::new(
                StatusCode::BAD_REQUEST,
                "Invalid Tool API query",
            ));
        }
    }
    Ok(values)
}

fn valid_host(state: &HostState, headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|host| host == state.origin.trim_start_matches("http://"))
}

fn valid_origin(state: &HostState, method: &Method, headers: &HeaderMap) -> bool {
    if let Some(origin) = headers.get(header::ORIGIN) {
        return origin.to_str().ok() == Some(state.origin.as_str());
    }
    if method != Method::GET && method != Method::HEAD {
        return false;
    }
    !headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|site| site != "same-origin" && site != "none")
}

fn valid_session(state: &HostState, headers: &HeaderMap) -> bool {
    let Some(cookie_header) = headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let provided = cookie_header
        .split(';')
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(name, value)| (name == SESSION_COOKIE).then_some(value));
    let Ok(tokens) = state.token_state.lock() else {
        return false;
    };
    match (provided, tokens.session_token.as_deref()) {
        (Some(provided), Some(expected)) => {
            constant_time_equal(provided.as_bytes(), expected.as_bytes())
        }
        _ => false,
    }
}

fn refresh_session_cookie(state: &HostState, response: Response) -> Response {
    let Ok(tokens) = state.token_state.lock() else {
        return response;
    };
    let Some(cookie) = tokens.session_token.as_deref() else {
        return response;
    };
    with_headers(
        response,
        [(
            header::SET_COOKIE,
            format!(
                "{SESSION_COOKIE}={cookie}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=1800"
            ),
        )],
    )
}

fn mark_activity(state: &HostState) {
    if let Ok(mut last) = state.last_activity.lock() {
        *last = Instant::now();
    }
}

fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    let mut difference = left.len() ^ right.len();
    let width = left.len().max(right.len());
    for index in 0..width {
        difference |= usize::from(
            left.get(index).copied().unwrap_or_default()
                ^ right.get(index).copied().unwrap_or_default(),
        );
    }
    difference == 0
}

fn random_token() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).context("generate one-time Tool host token")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn open_browser(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(url);
        command
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", "", url]);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    };
    command
        .spawn()
        .context("open the Tool in the system browser")?;
    Ok(())
}

fn static_response(path: &str, method: &Method) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "Static Tool assets are read-only",
        );
    }
    let (bytes, content_type, extra_headers): (
        &'static [u8],
        &'static str,
        &[(&'static str, &'static str)],
    ) = match path {
        "/" | "/tool-host.html" => (
            include_bytes!("../assets/tool-host/tool-host.html"),
            "text/html; charset=utf-8",
            &[(
                "content-security-policy",
                "default-src 'none'; base-uri 'none'; object-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self'; frame-src 'self'; worker-src blob:; img-src 'self' data:; font-src 'self'; form-action 'none'; frame-ancestors 'none'",
            )],
        ),
        "/tool-host.js" => (
            include_bytes!("../assets/tool-host/tool-host.js"),
            "text/javascript; charset=utf-8",
            &[],
        ),
        "/tool-host.css" => (
            include_bytes!("../assets/tool-host/tool-host.css"),
            "text/css; charset=utf-8",
            &[],
        ),
        "/tool-host.wasm" => (
            include_bytes!("../assets/tool-host/tool-host.wasm.gz"),
            "application/wasm",
            &[("content-encoding", "gzip")],
        ),
        "/_ugoite/tool-runner" => (
            include_bytes!("../assets/tool-host/tool-runner.html"),
            "text/html; charset=utf-8",
            &[
                (
                    "content-security-policy",
                    include_str!("../assets/tool-host/tool-runner-csp.txt"),
                ),
                ("x-frame-options", "SAMEORIGIN"),
            ],
        ),
        _ => return error_response(StatusCode::NOT_FOUND, "Tool asset not found"),
    };
    let mut response = Response::new(if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    *response.status_mut() = StatusCode::OK;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    for (name, value) in extra_headers {
        let Ok(name) = header::HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        let Ok(value) = HeaderValue::from_str(value.trim()) else {
            continue;
        };
        response.headers_mut().insert(name, value);
    }
    add_common_headers(response)
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"null".to_vec());
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    add_common_headers(response)
}

fn package_bytes_response(status: StatusCode, bytes: Vec<u8>) -> Response {
    let mut response = Response::new(Body::from(bytes));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    add_common_headers(response)
}

fn error_response(status: StatusCode, message: &str) -> Response {
    json_response(
        status,
        json!({ "detail": { "code": "TOOL_HOST_ERROR", "message": message } }),
    )
}

fn tool_api_error_response(error: HostApiError) -> Response {
    json_response(
        error.status,
        json!({ "detail": { "code": error.code, "message": error.message } }),
    )
}

fn with_headers(mut response: Response, headers: [(header::HeaderName, String); 1]) -> Response {
    for (name, value) in headers {
        if let Ok(value) = HeaderValue::from_str(&value) {
            response.headers_mut().insert(name, value);
        }
    }
    response
}

fn add_common_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    response
}

#[derive(Debug)]
struct HostApiError {
    status: StatusCode,
    code: String,
    message: String,
}

impl HostApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            code: "TOOL_API_ERROR".into(),
            message: message.into(),
        }
    }

    fn internal(error: impl std::fmt::Display) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Tool host error: {error}"),
        )
    }

    fn from_anyhow(error: anyhow::Error) -> Self {
        if let Some(protocol) = error
            .chain()
            .find_map(|cause| cause.downcast_ref::<ugoite_api_client::ApiProtocolError>())
        {
            let status = protocol
                .status
                .and_then(|status| StatusCode::from_u16(status).ok())
                .unwrap_or(StatusCode::BAD_GATEWAY);
            return Self {
                status,
                code: protocol.kind.to_ascii_uppercase(),
                message: protocol.message.clone(),
            };
        }
        if let Some(app) = error
            .chain()
            .find_map(|cause| cause.downcast_ref::<ugoite_core::error::AppError>())
        {
            let status = match app.kind() {
                ugoite_core::error::ErrorKind::InvalidInput => StatusCode::UNPROCESSABLE_ENTITY,
                ugoite_core::error::ErrorKind::Forbidden => StatusCode::FORBIDDEN,
                ugoite_core::error::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                ugoite_core::error::ErrorKind::Conflict => StatusCode::CONFLICT,
                ugoite_core::error::ErrorKind::Expired => StatusCode::GONE,
                ugoite_core::error::ErrorKind::Unimplemented => StatusCode::NOT_IMPLEMENTED,
                ugoite_core::error::ErrorKind::DependencyUnavailable => StatusCode::BAD_GATEWAY,
                ugoite_core::error::ErrorKind::Internal => StatusCode::INTERNAL_SERVER_ERROR,
            };
            return Self {
                status,
                code: app.code_str().into(),
                message: app.message().into(),
            };
        }
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "TOOL_API_UNAVAILABLE".into(),
            message: "Tool API request failed".into(),
        }
    }
}

impl From<anyhow::Error> for HostApiError {
    fn from(error: anyhow::Error) -> Self {
        Self::from_anyhow(error)
    }
}

impl From<serde_json::Error> for HostApiError {
    fn from(_: serde_json::Error) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "Tool API request is invalid")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state() -> HostState {
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        HostState {
            target: SpaceTarget::Core {
                root: "unused".into(),
                space_id: "space".into(),
            },
            launch: LaunchTool {
                space_id: "space".into(),
                entry_id: "tool-entry".into(),
                revision_id: "revision".into(),
                package_reference: PackageReference {
                    package_field_name: "package".into(),
                    root_digest: format!("sha256:{}", "a".repeat(64)),
                    form_id: "00000000-0000-0000-0000-000000000123".into(),
                    form_version: 1,
                },
                read_only: false,
                draft_preview: false,
                draft_package: None,
                local_read_context: None,
            },
            origin: "http://127.0.0.1:43123".into(),
            token_state: Arc::new(Mutex::new(TokenState {
                launch_token: Some("one-time-token".into()),
                session_token: Some("session-cookie".into()),
            })),
            runs: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            last_activity: Arc::new(Mutex::new(Instant::now())),
            started_at: Instant::now(),
            shutdown_tx,
        }
    }

    #[test]
    fn local_api_allowlist_rejects_other_routes_and_methods() {
        assert_eq!(
            allowed_api(&Method::POST, &["session", "exchange"]),
            Some(AllowedApi::SessionExchange)
        );
        assert_eq!(
            allowed_api(&Method::POST, &["spaces", "s", "tools", "entries", "patch"]),
            Some(AllowedApi::ToolEntryPatch)
        );
        assert_eq!(
            allowed_api(
                &Method::POST,
                &["spaces", "s", "tools", "packages", "revision", "manifest"]
            ),
            Some(AllowedApi::RevisionPackageManifest)
        );
        assert_eq!(
            allowed_api(
                &Method::POST,
                &["spaces", "s", "tools", "packages", "revision", "blob"]
            ),
            Some(AllowedApi::RevisionPackageBlob)
        );
        assert_eq!(
            allowed_api(&Method::POST, &["spaces", "s", "entries", "delete"]),
            None
        );
        assert_eq!(
            allowed_api(&Method::GET, &["spaces", "s", "tools", "runs", "open"]),
            None
        );
        assert_eq!(
            allowed_api(&Method::POST, &["spaces", "s", "assets", "asset-id"]),
            None
        );
    }

    #[tokio::test]
    async fn loopback_package_reads_are_fixed_to_the_launch_revision() {
        let state = test_state();
        let request = Bytes::from(
            json!({
                "entry_id": "another-entry",
                "revision_id": "revision"
            })
            .to_string(),
        );
        let error = dispatch_revision_package_bytes(
            &state,
            AllowedApi::RevisionPackageManifest,
            &[
                "spaces", "space", "tools", "packages", "revision", "manifest",
            ],
            request,
        )
        .await
        .expect_err("Package reads cannot select another Entry");
        assert_eq!(error.status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn draft_package_routes_serve_only_the_bounded_in_memory_closure() {
        let mut state = test_state();
        let package = ugoite_domain::tool_package::build_tool_package_v1(
            vec![ugoite_domain::tool_package::ToolPackageInputFile {
                path: "runtime/index.html".into(),
                bytes: b"<meta name=\"ugoite-api\" content=\"1\"><form></form>".to_vec(),
            }],
            "index.html",
        )
        .expect("draft Package is valid");
        state.launch.package_reference.root_digest = package.root_digest.to_string();
        state.launch.read_only = true;
        state.launch.draft_preview = true;
        state.launch.draft_package = Some(Arc::new(package.clone()));

        let manifest = dispatch_revision_package_bytes(
            &state,
            AllowedApi::RevisionPackageManifest,
            &[
                "spaces", "space", "tools", "packages", "revision", "manifest",
            ],
            Bytes::from(json!({ "entry_id": "tool-entry", "revision_id": "revision" }).to_string()),
        )
        .await
        .expect("draft manifest is served");
        assert_eq!(manifest, package.manifest_bytes);

        let descriptor = package.descriptors.first().expect("draft file descriptor");
        let bytes = dispatch_revision_package_bytes(
            &state,
            AllowedApi::RevisionPackageBlob,
            &["spaces", "space", "tools", "packages", "revision", "blob"],
            Bytes::from(
                json!({
                    "entry_id": "tool-entry",
                    "revision_id": "revision",
                    "digest": descriptor.digest,
                })
                .to_string(),
            ),
        )
        .await
        .expect("declared draft blob is served");
        assert_eq!(
            bytes,
            b"<meta name=\"ugoite-api\" content=\"1\"><form></form>"
        );

        let missing = dispatch_revision_package_bytes(
            &state,
            AllowedApi::RevisionPackageBlob,
            &["spaces", "space", "tools", "packages", "revision", "blob"],
            Bytes::from(
                json!({
                    "entry_id": "tool-entry",
                    "revision_id": "revision",
                    "digest": format!("sha256:{}", "b".repeat(64)),
                })
                .to_string(),
            ),
        )
        .await
        .expect_err("unknown digest is outside the draft closure");
        assert_eq!(missing.status, StatusCode::NOT_FOUND);
    }

    #[test]
    fn one_time_token_comparison_checks_full_length_and_contents() {
        assert!(constant_time_equal(b"same-token", b"same-token"));
        assert!(!constant_time_equal(b"same-token", b"same-tokeN"));
        assert!(!constant_time_equal(b"same-token", b"same-token-long"));
    }

    #[test]
    fn launch_tokens_are_unpadded_url_safe_and_have_256_bits() -> Result<()> {
        let token = random_token()?;
        assert_eq!(URL_SAFE_NO_PAD.decode(&token)?.len(), 32);
        assert!(!token.contains('='));
        Ok(())
    }

    #[tokio::test]
    async fn launch_token_exchanges_once_for_an_http_only_local_session() {
        let state = test_state();
        let request = Bytes::from(r#"{"token":"one-time-token"}"#);
        let response = exchange_session(&state, &request).await;
        assert_eq!(response.status(), StatusCode::OK);
        let cookie = response
            .headers()
            .get(header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(cookie.contains("HttpOnly"));
        assert!(cookie.contains("SameSite=Strict"));
        assert!(cookie.contains("Path=/api"));
        let body = to_bytes(response.into_body(), MAX_REQUEST_BYTES)
            .await
            .expect("session exchange response is bounded");
        let launch: Value = serde_json::from_slice(&body).expect("launch response is JSON");
        assert_eq!(launch["package_reference"]["package_field_name"], "package");
        assert!(launch.get("source").is_none());

        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("ugoite_tool_session=session-cookie"),
        );
        assert!(valid_session(&state, &headers));
        assert_eq!(
            exchange_session(&state, &request).await.status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[test]
    fn exact_loopback_host_and_origin_are_required() {
        let state = test_state();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:43123"));
        assert!(valid_host(&state, &headers));
        headers.insert(header::HOST, HeaderValue::from_static("attacker.test"));
        assert!(!valid_host(&state, &headers));

        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:43123"),
        );
        assert!(valid_origin(&state, &Method::POST, &headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://attacker.test"),
        );
        assert!(!valid_origin(&state, &Method::POST, &headers));
    }

    #[test]
    fn change_inspection_omits_an_absent_cursor() {
        let arguments = change_inspect_arguments("space", "change", 10, None);
        assert_eq!(
            arguments,
            json!({ "space_id": "space", "change_id": "change", "limit": 10 })
        );
        let next_page = change_inspect_arguments("space", "change", 10, Some("next"));
        assert_eq!(next_page["cursor"], "next");
    }
}
