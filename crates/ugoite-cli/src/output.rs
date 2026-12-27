//! Single CLI output/error contract (E0/E1).
//!
//! - `stdout` carries success data only for ordinary commands; `stderr` carries diagnostics/errors.
//! - `sql export` is the explicit streaming exception: an error after one or more
//!   rows can leave partial NDJSON on stdout, and its error detail reports
//!   `rows_exported`. Use the nonzero exit status to reject that stream.
//! - Piped output or explicit `--format json` is the machine schema (JSON).
//! - TTY output without an explicit format is the human rendering.
//! - Business semantics stay in the shared Rust boundary; the CLI only
//!   projects `AppError` and `ApiProtocolError` into one error shape. The CLI
//!   owns no validation taxonomy.
//!
//! Machine error envelope on `stderr` (exit code mapped; stdout is empty
//! except for already-streamed `sql export` rows):
//!
//! ```json
//! {"error": {"code": "REVISION_CONFLICT", "kind": "conflict",
//!   "message": "Entry revision is stale",
//!   "detail": {"current_revision_id": "…",
//!     "recovery_action": "reload_and_retry"}}}
//! ```

use std::collections::BTreeSet;
use std::io::IsTerminal;

use anyhow::Error;
use clap::ValueEnum;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ugoite_api_client::ApiProtocolError;
use ugoite_core::error::{AppError, ErrorKind};

pub mod style;
pub mod table;

pub use style::{stderr_style, stdout_style, Role, StylePolicy};
pub use table::{print_json_table, print_list_table, render_json_table};

/// Output format for CLI commands.
#[derive(ValueEnum, Clone, Debug, Default, PartialEq)]
pub enum Format {
    /// Pretty-printed JSON (default when piped)
    #[default]
    Json,
    /// Human-readable table (default when stdout is a TTY)
    Table,
    /// One JSON value per line
    Ndjson,
    /// Key: value lines for single objects
    Plain,
}

impl Format {
    pub const fn is_machine(&self) -> bool {
        matches!(self, Self::Json | Self::Ndjson)
    }

    pub const fn is_human(&self) -> bool {
        matches!(self, Self::Table | Self::Plain)
    }
}

/// Return the effective format: use explicit override, or auto-detect TTY.
pub fn effective_format(explicit: Option<Format>) -> Format {
    effective_format_for_stdout(explicit, std::io::stdout().is_terminal())
}

#[doc(hidden)]
pub fn effective_format_for_stdout(explicit: Option<Format>, stdout_is_terminal: bool) -> Format {
    if let Some(format) = explicit {
        return format;
    }
    if stdout_is_terminal {
        Format::Table
    } else {
        Format::Json
    }
}

pub fn print_json<T: Serialize>(value: &T) {
    let rendered = serde_json::to_string_pretty(value).unwrap_or_default();
    println!("{rendered}");
}

/// Machine `stderr` when piped (JSON envelope); human text on TTY.
pub fn is_machine_stderr() -> bool {
    !std::io::stderr().is_terminal()
}

/// Emit success data to `stdout` only.
///
/// JSON is pretty printed; NDJSON emits compact values one per line. Human
/// formats use an explicit rendering when supplied, then a compact generic
/// rendering for lists and objects.
pub fn emit_success<T: Serialize>(data: &T, format: &Format, human: Option<String>) {
    match format {
        Format::Json => print_json(data),
        Format::Ndjson => print_ndjson(data),
        Format::Table | Format::Plain => {
            if let Some(rendered) = human {
                println!("{rendered}");
            } else {
                emit_generic_human(data);
            }
        }
    }
}

fn print_ndjson<T: Serialize>(data: &T) {
    let Ok(value) = serde_json::to_value(data) else {
        return;
    };
    if let Some(rows) = value.as_array() {
        for row in rows {
            if let Ok(line) = serde_json::to_string(row) {
                println!("{line}");
            }
        }
    } else if let Ok(line) = serde_json::to_string(&value) {
        println!("{line}");
    }
}

fn emit_generic_human<T: Serialize>(data: &T) {
    let Ok(value) = serde_json::to_value(data) else {
        return;
    };
    if let Some(rows) = value.as_array() {
        let Some(first) = rows.first() else {
            println!("No results.");
            return;
        };
        if first.is_object() {
            let column_names = generic_table_columns(rows);
            let columns = column_names
                .iter()
                .map(|key| (key.as_str(), key.as_str()))
                .collect::<Vec<_>>();
            print_json_table(rows, &columns);
        } else {
            for row in rows {
                println!("{}", human_value(row));
            }
        }
        return;
    }
    if let Some(object) = value.as_object() {
        for (key, value) in object {
            println!("{key}: {}", human_value(value));
        }
    } else {
        println!("{}", human_value(&value));
    }
}

fn generic_table_columns(rows: &[Value]) -> Vec<String> {
    rows.iter()
        .filter_map(Value::as_object)
        .flat_map(|object| object.keys().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn human_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// Emit a mutation receipt to `stdout` (single emitter for all mutation
/// success paths).
///
/// Machine mode (Json|Ndjson) prints the CLI-owned stable receipt JSON.
/// Human mode (Table|Plain) prints the human rendering when one is supplied,
/// otherwise falls back to receipt JSON so no data is lost. Delegates to
/// [`emit_success`] so all stdout sinks stay in one place.
pub fn emit_mutation(receipt: &MutationReceipt, format: &Format, human: Option<String>) {
    emit_success(&receipt.value(), format, human)
}

/// Emit human-oriented text through the shared stdout path.
pub fn emit_text(text: impl AsRef<str>) {
    println!("{}", text.as_ref());
}

/// Emit a human-oriented diagnostic through the shared stderr path.
pub fn emit_diagnostic(text: impl AsRef<str>) {
    eprintln!("{}", text.as_ref());
}

/// Render a mutation receipt for human-facing output without changing its
/// machine representation or canonical plain rendering.
pub fn render_receipt(receipt: &MutationReceipt, style: &StylePolicy) -> String {
    let mut lines = vec![format!(
        "{} {}",
        style.paint(Role::Muted, &receipt.kind),
        style.paint(Role::Primary, &receipt.id)
    )];
    for (label, value) in [
        ("revision:", receipt.revision_id.as_deref()),
        ("change:", receipt.change_id.as_deref()),
        ("run:", receipt.run_id.as_deref()),
    ] {
        if let Some(value) = value {
            lines.push(format!("{} {value}", style.paint(Role::Muted, label)));
        }
    }
    lines.join("\n")
}

/// Render an error for human-facing `stderr` without changing its canonical
/// text or machine envelope.
pub fn render_error(error: &CliError, style: &StylePolicy) -> String {
    let human = error.human();
    let mut lines = human.lines();
    let first = lines.next().unwrap_or_default();
    let mut rendered = Vec::with_capacity(1 + lines.size_hint().0);

    if let Some(message) = first.strip_prefix("Error: ") {
        rendered.push(format!("{} {message}", style.paint(Role::Error, "Error:")));
    } else {
        rendered.push(first.to_string());
    }

    for line in lines {
        if line.starts_with("- reload the entry") {
            rendered.push(style.paint(Role::Muted, line));
        } else if line.starts_with("- ") {
            rendered.push(style.paint(Role::Warning, line));
        } else {
            rendered.push(line.to_string());
        }
    }

    rendered.join("\n")
}

/// Stable CLI exit codes.
///
/// Exact failures are identified by `error.code`, never by the exit code
/// alone. The code only separates broad recovery classes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitCode {
    Success = 0,
    Internal = 1,
    Usage = 2,
    Forbidden = 3,
    NotFound = 4,
    Conflict = 5,
    DependencyUnavailable = 6,
    Unsupported = 7,
}

/// Outcome of a write at the caller boundary. A successful receipt is
/// confirmed; failures preserve whether the write was rejected or may have
/// completed without a trustworthy response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MutationOutcome {
    Confirmed,
    Rejected,
    Unknown,
    ReceiptInvalid,
}

/// Carries a mutation result classification through command layers that have
/// already identified an ambiguous write, such as a Konase MCP receipt.
#[derive(Debug)]
pub struct MutationOutcomeError {
    pub outcome: MutationOutcome,
    pub message: String,
}

impl MutationOutcomeError {
    pub fn new(outcome: MutationOutcome, message: impl Into<String>) -> Self {
        Self {
            outcome,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for MutationOutcomeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for MutationOutcomeError {}

impl MutationOutcome {
    const fn error_code(self) -> Option<&'static str> {
        match self {
            Self::Confirmed => None,
            Self::Rejected => Some("MUTATION_REJECTED"),
            Self::Unknown => Some("MUTATION_OUTCOME_UNKNOWN"),
            Self::ReceiptInvalid => Some("MUTATION_RECEIPT_INVALID"),
        }
    }
}

impl ExitCode {
    pub const fn as_i32(self) -> i32 {
        self as i32
    }
}

pub fn exit_code_for_kind(kind: &str) -> ExitCode {
    match kind {
        "invalid_input" | "invalid_arguments" | "invalid_operation" | "invalid_response" => {
            ExitCode::Usage
        }
        "forbidden" => ExitCode::Forbidden,
        "not_found" => ExitCode::NotFound,
        "conflict" => ExitCode::Conflict,
        "expired" => ExitCode::NotFound,
        "dependency_unavailable" => ExitCode::DependencyUnavailable,
        "unimplemented" | "unsupported" => ExitCode::Unsupported,
        _ => ExitCode::Internal,
    }
}

fn exit_code_for_error_kind(kind: ErrorKind) -> ExitCode {
    match kind {
        ErrorKind::InvalidInput => ExitCode::Usage,
        ErrorKind::Forbidden => ExitCode::Forbidden,
        ErrorKind::NotFound => ExitCode::NotFound,
        ErrorKind::Conflict => ExitCode::Conflict,
        ErrorKind::Expired => ExitCode::NotFound,
        ErrorKind::Unimplemented => ExitCode::Unsupported,
        ErrorKind::DependencyUnavailable => ExitCode::DependencyUnavailable,
        ErrorKind::Internal => ExitCode::Internal,
    }
}

/// Projected CLI error shared by core and remote transports.
///
/// Both `AppError` (core) and `ApiProtocolError` (remote) funnel here so
/// validation warnings never render as raw JSON on one transport (fixes the
/// C4 remote-rendering drift without copying validation into the CLI).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CliError {
    pub code: String,
    pub kind: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Value>,
    #[serde(skip)]
    pub exit: ExitCode,
}

impl CliError {
    pub fn exit_code(&self) -> i32 {
        self.exit.as_i32()
    }

    /// Machine envelope written to `stderr` with an empty `stdout`.
    pub fn envelope(&self) -> Value {
        serde_json::json!({
            "error": {
                "code": self.code,
                "kind": self.kind,
                "message": self.message,
                "detail": self.detail.clone().unwrap_or(Value::Null),
            }
        })
    }

    /// Human rendering for TTY `stderr`. The 409 hint explains reload/retry;
    /// machines read `detail.current_revision_id` instead of parsing text.
    pub fn human(&self) -> String {
        let mut rendered = format!("Error: {}", self.message);
        for line in validation_warning_lines(self.detail.as_ref()) {
            rendered.push('\n');
            rendered.push_str("- ");
            rendered.push_str(&line);
        }
        if self.code == "REVISION_CONFLICT" {
            rendered.push_str(
                "\n- reload the entry to get current_revision_id, then retry with --parent-revision-id",
            );
        }
        rendered
    }
}

/// Usage error (invalid flags/arguments) mapping to exit 2.
///
/// Clap parse failures already exit 2; use this for semantic usage errors
/// detected after parsing (mutually exclusive flags, missing required input,
///
/// mode-restricted flags) so shell/CI can separate usage from runtime failures.
#[derive(Debug)]
pub struct UsageError(pub String);

impl std::fmt::Display for UsageError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for UsageError {}

/// Adds the irreversible progress of a streamed SQL export while preserving
/// the underlying application or protocol error classification.
#[derive(Debug)]
pub struct ExportProgressError {
    pub rows_exported: usize,
    pub source: Error,
}

impl std::fmt::Display for ExportProgressError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "{} ({} rows exported)",
            self.source, self.rows_exported
        )
    }
}

impl std::error::Error for ExportProgressError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.source.as_ref())
    }
}

/// Report whether the failure chain carries a broken stdout pipe,
/// regardless of which layer wrapped the OS error. Streaming serialization
/// may surface it as a `serde_json` I/O error instead of a raw I/O error,
/// so both shapes are classified by `ErrorKind`, never by OS wording.
fn broken_stdout_pipe(error: &Error) -> bool {
    error.chain().any(|cause| {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return io.kind() == std::io::ErrorKind::BrokenPipe;
        }
        if let Some(json) = cause.downcast_ref::<serde_json::Error>() {
            return json.io_error_kind() == Some(std::io::ErrorKind::BrokenPipe);
        }
        false
    })
}

/// Project any CLI failure into the shared error shape.
pub fn project_error(error: &Error) -> CliError {
    if let Some(outcome_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<MutationOutcomeError>())
    {
        let outcome = outcome_error.outcome;
        return CliError {
            code: outcome.error_code().unwrap_or("INTERNAL_ERROR").to_string(),
            kind: "internal".to_string(),
            message: outcome_error.message.clone(),
            detail: Some(serde_json::json!({
                "outcome": outcome,
                "recovery_action": mutation_recovery_action(outcome, None),
            })),
            exit: ExitCode::Internal,
        };
    }
    if let Some(progress) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ExportProgressError>())
    {
        let mut projected = project_error(&progress.source);
        let mut detail = projected
            .detail
            .take()
            .unwrap_or_else(|| serde_json::json!({}));
        if !detail.is_object() {
            detail = serde_json::json!({"cause_detail": detail});
        }
        if let Some(object) = detail.as_object_mut() {
            // A closed stdout pipe is an output classification, not an OS
            // sentence: record the stable `ErrorKind` name so diagnostics
            // stay identical across platforms.
            if broken_stdout_pipe(error) {
                object.insert("io_kind".to_string(), Value::from("BrokenPipe"));
            }
            object.insert(
                "rows_exported".to_string(),
                Value::from(progress.rows_exported),
            );
        }
        projected.detail = Some(detail);
        return projected;
    }
    if let Some(usage) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<UsageError>())
    {
        return CliError {
            code: "INVALID_INPUT".to_string(),
            kind: "invalid_input".to_string(),
            message: usage.0.clone(),
            detail: None,
            exit: ExitCode::Usage,
        };
    }
    if let Some(app_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<AppError>())
    {
        return from_app_error(app_error);
    }
    if let Some(protocol_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ApiProtocolError>())
    {
        return from_protocol_error(protocol_error);
    }
    CliError {
        code: "INTERNAL_ERROR".to_string(),
        kind: "internal".to_string(),
        message: format!("{error:#}"),
        detail: None,
        exit: ExitCode::Internal,
    }
}

/// Project a failure from a command that attempted a write into the shared
/// mutation result vocabulary. Read-only command failures should continue to
/// use [`project_error`] so their established API codes remain unchanged.
pub fn project_mutation_error(error: &Error) -> CliError {
    let mut projected = project_error(error);
    let outcome = classify_mutation_error(error);
    let Some(code) = outcome.error_code() else {
        return projected;
    };
    let original_code = std::mem::replace(&mut projected.code, code.to_string());
    let original_detail = projected.detail.take();
    let recovery_action = original_detail
        .as_ref()
        .and_then(|detail| detail.get("recovery_action"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| mutation_recovery_action(outcome, Some(&original_code)));
    let outcome_message = match outcome {
        MutationOutcome::Confirmed => unreachable!("confirmed errors are not projected"),
        MutationOutcome::Rejected => projected.message.clone(),
        MutationOutcome::Unknown => {
            "Mutation outcome is unknown. Inspect History or the affected resource before retrying."
                .to_string()
        }
        MutationOutcome::ReceiptInvalid => {
            "The server reported success but returned an invalid mutation receipt. Inspect History or the affected resource before retrying.".to_string()
        }
    };
    projected.message = outcome_message;
    projected.detail = Some(serde_json::json!({
        "original_code": original_code,
        "original_message": error.to_string(),
        "original_detail": original_detail,
        "outcome": outcome,
        "recovery_action": recovery_action,
    }));
    if outcome == MutationOutcome::ReceiptInvalid {
        projected.exit = ExitCode::Internal;
    }
    projected
}

fn mutation_recovery_action(outcome: MutationOutcome, original_code: Option<&str>) -> String {
    match outcome {
        MutationOutcome::Rejected if original_code == Some("REVISION_CONFLICT") => {
            "reload_and_retry".to_string()
        }
        MutationOutcome::Rejected => "correct_input_and_retry".to_string(),
        MutationOutcome::Confirmed => "none".to_string(),
        MutationOutcome::Unknown | MutationOutcome::ReceiptInvalid => {
            "inspect_history_before_retry".to_string()
        }
    }
}

fn classify_mutation_error(error: &Error) -> MutationOutcome {
    if let Some(protocol) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<ApiProtocolError>())
    {
        if protocol
            .operation
            .as_deref()
            .is_some_and(|operation| !is_mutation_operation(operation))
        {
            // A read/preflight failure inside a write command proves that the
            // write request was never sent.
            return MutationOutcome::Rejected;
        }
        if protocol.kind == "invalid_response"
            && protocol
                .status
                .is_some_and(|status| (200..300).contains(&status))
        {
            return MutationOutcome::ReceiptInvalid;
        }
        if protocol
            .status
            .is_some_and(|status| (400..500).contains(&status) && !matches!(status, 408 | 425))
            || matches!(
                protocol.kind.as_str(),
                "invalid_arguments" | "invalid_operation" | "invalid_command"
            )
        {
            return MutationOutcome::Rejected;
        }
        return MutationOutcome::Unknown;
    }

    if let Some(outcome_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<MutationOutcomeError>())
    {
        return outcome_error.outcome;
    }

    if let Some(app_error) = error
        .chain()
        .find_map(|cause| cause.downcast_ref::<AppError>())
    {
        return match app_error.kind() {
            ErrorKind::Internal | ErrorKind::DependencyUnavailable => MutationOutcome::Unknown,
            _ => MutationOutcome::Rejected,
        };
    }

    if error
        .chain()
        .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some())
    {
        return MutationOutcome::Unknown;
    }

    let diagnostic = format!("{error:#}").to_ascii_lowercase();
    if diagnostic.contains("receipt") {
        MutationOutcome::ReceiptInvalid
    } else if diagnostic.contains("unconfirmed") {
        MutationOutcome::Unknown
    } else {
        // An untyped error may have happened after the authoritative write.
        // Only typed validation/rejection errors are safe to call rejected.
        MutationOutcome::Unknown
    }
}

fn is_mutation_operation(operation: &str) -> bool {
    matches!(
        operation,
        "entry.create"
            | "entry.update"
            | "entry.delete"
            | "entry.restore"
            | "form.upsert"
            | "asset.upload"
            | "asset.delete"
            | "change.revert"
            | "run.undo"
            | "pin.create"
            | "pin.delete"
            | "sql.create"
            | "sql.update"
            | "sql.delete"
    )
}

fn from_app_error(error: &AppError) -> CliError {
    let kind = error_kind_str(error.kind());
    CliError {
        code: error.code_str().to_string(),
        kind: kind.to_string(),
        message: error.message().to_string(),
        detail: error.detail().cloned(),
        exit: exit_code_for_error_kind(error.kind()),
    }
}

fn from_protocol_error(error: &ApiProtocolError) -> CliError {
    // ApiProtocolError carries the server `{code,message,detail}` body as the
    // full `payload`, with `detail` holding just the nested detail object.
    // Read code/message from the full body (never from the stringified detail
    // in `error.message`, which embeds machine objects for 409 recovery).
    let payload: Option<&Value> = error.payload.as_deref();
    let detail_body: Option<&Value> = error.detail.as_deref();
    let code = payload
        .and_then(|body| body.get("code"))
        .and_then(Value::as_str)
        .or_else(|| {
            detail_body
                .and_then(|body| body.get("code"))
                .and_then(Value::as_str)
        })
        .unwrap_or("INTERNAL_ERROR")
        .to_string();
    let message = payload
        .and_then(|body| body.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| error.message.clone());
    let detail = detail_body
        .cloned()
        .or_else(|| payload.and_then(|body| body.get("detail")).cloned());
    let kind = protocol_kind(&code, error.kind.as_str());
    CliError {
        code,
        kind: kind.to_string(),
        message,
        detail,
        exit: exit_code_for_kind(kind),
    }
}

fn protocol_kind(code: &str, fallback: &str) -> &'static str {
    match code {
        "INVALID_IDENTIFIER"
        | "INVALID_INPUT"
        | "FORM_VALIDATION_FAILED"
        | "UNKNOWN_FORM_FIELDS"
        | "SEARCH_QUERY_EMPTY"
        | "READ_ONLY_SQL_REQUIRED"
        | "UNSUPPORTED_SPACE_VERSION"
        | "UNSUPPORTED_SPACE_PATCH_FIELD"
        | "FORM_FIELD_TYPE_CHANGE_NOT_SUPPORTED"
        | "FORM_FIELD_REMOVAL_NOT_SUPPORTED" => "invalid_input",
        "FORBIDDEN" | "LAST_ADMIN_REQUIRED" => "forbidden",
        "SPACE_NOT_FOUND"
        | "FORM_NOT_FOUND"
        | "ENTRY_NOT_FOUND"
        | "REVISION_NOT_FOUND"
        | "ASSET_NOT_FOUND"
        | "MEMBER_NOT_FOUND"
        | "INVITATION_NOT_FOUND" => "not_found",
        "REVISION_CONFLICT"
        | "SPACE_ALREADY_EXISTS"
        | "MEMBER_ALREADY_ACTIVE"
        | "ASSET_REFERENCED"
        | "CHECKPOINT_ALREADY_EXISTS"
        | "INVITATION_NOT_PENDING" => "conflict",
        "INVITATION_EXPIRED" => "expired",
        "STORAGE_CONNECTION_FAILED" | "STORAGE_MUTATION_UNAVAILABLE" | "CHECKPOINT_UNAVAILABLE" => {
            "dependency_unavailable"
        }
        _ => match fallback {
            "invalid_arguments" | "invalid_operation" | "invalid_response" | "invalid_input" => {
                "invalid_input"
            }
            "forbidden" => "forbidden",
            "not_found" => "not_found",
            "conflict" => "conflict",
            "expired" => "expired",
            "dependency_unavailable" => "dependency_unavailable",
            "unimplemented" | "unsupported" => "unimplemented",
            "internal" => "internal",
            _ => "internal",
        },
    }
}

fn error_kind_str(kind: ErrorKind) -> &'static str {
    match kind {
        ErrorKind::InvalidInput => "invalid_input",
        ErrorKind::Forbidden => "forbidden",
        ErrorKind::NotFound => "not_found",
        ErrorKind::Conflict => "conflict",
        ErrorKind::Expired => "expired",
        ErrorKind::Unimplemented => "unimplemented",
        ErrorKind::DependencyUnavailable => "dependency_unavailable",
        ErrorKind::Internal => "internal",
    }
}

fn validation_warning_lines(detail: Option<&Value>) -> Vec<String> {
    let Some(warnings) = detail
        .and_then(|detail| {
            // Both transports: core puts warnings under `detail.warnings`,
            // remote protocol bodies nest under `detail.detail.warnings`.
            detail
                .get("warnings")
                .or_else(|| detail.get("detail").and_then(|inner| inner.get("warnings")))
        })
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    warnings
        .iter()
        .filter_map(format_validation_warning)
        .collect()
}

fn format_validation_warning(warning: &Value) -> Option<String> {
    let object = warning.as_object()?;
    let field = object.get("field").and_then(Value::as_str);
    let expected = object
        .get("expected_format")
        .and_then(Value::as_str)
        .or_else(|| object.get("expected_type").and_then(Value::as_str));
    let reason = object.get("reason").and_then(Value::as_str);
    let fallback = object.get("message").and_then(Value::as_str);
    match (field, expected, reason) {
        (Some(field), Some(expected), Some(reason)) => {
            Some(format!("{field}: expected {expected}; {reason}"))
        }
        _ => fallback.map(str::to_owned),
    }
}

/// Common mutation receipt (E1).
///
/// `change_id`/`run_id` are `None` when the mutation has no durable Change or
/// Run. The CLI never fabricates them; durable Knowledge Change IDs come from
/// the commit boundary.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MutationReceipt {
    pub kind: String,
    pub id: String,
    // A successful receipt is already the confirmed signal. Keep the stable
    // machine receipt unchanged; the outcome enum is used for error mapping.
    #[serde(skip, default = "confirmed_mutation_outcome")]
    pub outcome: MutationOutcome,
    #[serde(default)]
    pub revision_id: Option<String>,
    #[serde(default)]
    pub change_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
}

fn confirmed_mutation_outcome() -> MutationOutcome {
    MutationOutcome::Confirmed
}

/// Upload receipt retains the canonical domain reference so callers can pass
/// `asset_reference` directly to an Entry's typed asset field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AssetUploadReceipt {
    #[serde(flatten)]
    pub mutation: MutationReceipt,
    pub asset_reference: ugoite_domain::entry::AssetReference,
}

/// Form-specific receipt that retains the common mutation identity while
/// exposing the persisted schema identity and whether this call changed it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FormSaveReceipt {
    #[serde(flatten)]
    pub mutation: MutationReceipt,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied: Option<bool>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub identity_unverified: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

impl FormSaveReceipt {
    pub fn verified(
        name: String,
        form_id: String,
        form_version: u32,
        applied: bool,
        change_id: Option<String>,
    ) -> Self {
        let mut mutation = MutationReceipt::form(name.clone());
        mutation.change_id = change_id;
        Self {
            mutation,
            name,
            form_id: Some(form_id),
            form_version: Some(form_version),
            applied: Some(applied),
            identity_unverified: false,
        }
    }

    pub fn unverified(name: String) -> Self {
        Self {
            mutation: MutationReceipt::form(name.clone()),
            name,
            form_id: None,
            form_version: None,
            applied: None,
            identity_unverified: true,
        }
    }
}

impl AssetUploadReceipt {
    pub fn new(asset_reference: ugoite_domain::entry::AssetReference) -> Self {
        let mutation = MutationReceipt::asset(asset_reference.asset_id.clone());
        Self {
            mutation,
            asset_reference,
        }
    }
}

impl MutationReceipt {
    pub fn entry(id: String, revision_id: Option<String>, change_id: Option<String>) -> Self {
        Self {
            kind: "entry".to_string(),
            id,
            outcome: MutationOutcome::Confirmed,
            revision_id,
            change_id,
            run_id: None,
        }
    }

    pub fn form(name: String) -> Self {
        Self {
            kind: "form".to_string(),
            id: name,
            outcome: MutationOutcome::Confirmed,
            revision_id: None,
            change_id: None,
            run_id: None,
        }
    }

    pub fn sql(id: String, revision_id: Option<String>, change_id: Option<String>) -> Self {
        Self {
            kind: "sql".to_string(),
            id,
            outcome: MutationOutcome::Confirmed,
            revision_id,
            change_id,
            run_id: None,
        }
    }

    pub fn asset(id: String) -> Self {
        Self {
            kind: "asset".to_string(),
            id,
            outcome: MutationOutcome::Confirmed,
            revision_id: None,
            change_id: None,
            run_id: None,
        }
    }

    pub fn change(change_id: String) -> Self {
        Self {
            kind: "change".to_string(),
            id: change_id.clone(),
            outcome: MutationOutcome::Confirmed,
            revision_id: None,
            change_id: Some(change_id),
            run_id: None,
        }
    }

    pub fn pin(name: String) -> Self {
        Self {
            kind: "pin".to_string(),
            id: name,
            outcome: MutationOutcome::Confirmed,
            revision_id: None,
            change_id: None,
            run_id: None,
        }
    }

    pub fn run(run_id: String) -> Self {
        Self {
            kind: "run".to_string(),
            id: run_id.clone(),
            outcome: MutationOutcome::Confirmed,
            revision_id: None,
            change_id: None,
            run_id: Some(run_id),
        }
    }

    pub fn value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    pub fn human(&self) -> String {
        let mut lines = vec![format!("{} {}", self.kind, self.id)];
        if let Some(revision) = self.revision_id.as_deref() {
            lines.push(format!("revision: {revision}"));
        }
        if let Some(change) = self.change_id.as_deref() {
            lines.push(format!("change: {change}"));
        }
        if let Some(run) = self.run_id.as_deref() {
            lines.push(format!("run: {run}"));
        }
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_envelope_uses_stable_code_and_detail() {
        let error = anyhow::anyhow!(AppError::revision_conflict("rev-9", "rev-8", "rev-9"));
        let projected = project_error(&error);
        assert_eq!(projected.code, "REVISION_CONFLICT");
        assert_eq!(projected.kind, "conflict");
        assert_eq!(projected.exit_code(), 5);
        let envelope = projected.envelope();
        assert_eq!(
            envelope["error"]["detail"]["current_revision_id"],
            serde_json::Value::String("rev-9".to_string())
        );
        assert_eq!(
            envelope["error"]["detail"]["recovery_action"],
            serde_json::Value::String("reload_and_retry".to_string())
        );
        assert!(projected.human().contains("reload"));
    }

    #[test]
    fn export_progress_error_classifies_broken_pipe_without_os_wording() {
        let broken = anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::BrokenPipe));
        let broken = anyhow::Error::from(ExportProgressError {
            rows_exported: 7,
            source: broken,
        });
        let projected = project_error(&broken);
        let detail = projected.detail.as_ref().expect("progress detail");
        assert_eq!(detail["rows_exported"], 7);
        assert_eq!(detail["io_kind"], "BrokenPipe");

        // A serde_json I/O wrapper around the same OS failure classifies too.
        let wrapped = {
            let mut sink = FailingSink;
            let result: Result<(), serde_json::Error> = (|| {
                serde_json::to_writer(&mut sink, &serde_json::json!({"id": "row"}))?;
                Ok(())
            })();
            result.expect_err("wrapped sink must fail")
        };
        assert_eq!(
            wrapped.io_error_kind(),
            Some(std::io::ErrorKind::BrokenPipe)
        );
        let wrapped = anyhow::Error::from(ExportProgressError {
            rows_exported: 1,
            source: anyhow::Error::from(wrapped),
        });
        let projected = project_error(&wrapped);
        assert_eq!(
            projected.detail.as_ref().expect("progress detail")["io_kind"],
            "BrokenPipe"
        );

        // Any other output failure keeps progress without the classification.
        let other = anyhow::Error::from(ExportProgressError {
            rows_exported: 2,
            source: anyhow::anyhow!("simulated output write failure"),
        });
        let projected = project_error(&other);
        let detail = projected.detail.as_ref().expect("progress detail");
        assert_eq!(detail["rows_exported"], 2);
        assert!(detail.get("io_kind").is_none());
    }

    struct FailingSink;

    impl std::io::Write for FailingSink {
        fn write(&mut self, _bytes: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe))
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn protocol_conflict_uses_nested_revision_detail() {
        let nested = ApiProtocolError {
            kind: "conflict".to_string(),
            message: "entry.update failed".to_string(),
            operation: Some("entry.update".to_string()),
            status: Some(409),
            detail: Some(Box::new(serde_json::json!({
                "current_revision_id": "rev-nested",
            }))),
            payload: Some(Box::new(serde_json::json!({
                "code": "REVISION_CONFLICT",
                "message": "Revision conflict",
                "detail": {"current_revision_id": "rev-nested"},
            }))),
        };
        let nested = project_error(&anyhow::Error::from(nested));
        assert_eq!(nested.code, "REVISION_CONFLICT");
        assert_eq!(nested.kind, "conflict");
        assert_eq!(
            nested.detail.as_ref().unwrap()["current_revision_id"],
            "rev-nested"
        );
    }

    #[test]
    fn protocol_warnings_render_like_core_warnings() {
        let protocol = ApiProtocolError {
            kind: "invalid_arguments".to_string(),
            message: "Failed to create entry".to_string(),
            operation: Some("entry.create".to_string()),
            status: Some(422),
            detail: Some(Box::new(serde_json::json!({
                "code": "FORM_VALIDATION_FAILED",
                "message": "Entry form validation failed",
                "detail": {"warnings": [
                    {"field": "Count", "expected_format": "a numeric value",
                     "reason": "value does not match", "message": "bad"}
                ]},
            }))),
            payload: None,
        };
        let projected = project_error(&anyhow::Error::from(protocol));
        assert_eq!(projected.code, "FORM_VALIDATION_FAILED");
        assert_eq!(projected.exit_code(), 2);
        assert!(projected.human().contains("Count"));
        assert!(!projected.human().contains('{'));
    }

    #[test]
    fn mutation_errors_distinguish_rejection_unknown_and_invalid_receipt() {
        let rejected = ApiProtocolError {
            kind: "conflict".to_string(),
            message: "revision conflict".to_string(),
            operation: Some("entry.update".to_string()),
            status: Some(409),
            detail: Some(Box::new(serde_json::json!({"current_revision_id":"r2"}))),
            payload: Some(Box::new(serde_json::json!({
                "code":"REVISION_CONFLICT", "message":"revision conflict"
            }))),
        };
        let rejected = project_mutation_error(&anyhow::Error::from(rejected));
        assert_eq!(rejected.code, "MUTATION_REJECTED");
        assert_eq!(rejected.detail.as_ref().unwrap()["outcome"], "rejected");
        assert_eq!(
            rejected.detail.as_ref().unwrap()["original_code"],
            "REVISION_CONFLICT"
        );
        assert_eq!(
            rejected.detail.as_ref().unwrap()["recovery_action"],
            "reload_and_retry"
        );

        let unknown = ApiProtocolError {
            kind: "internal".to_string(),
            message: "gateway timeout".to_string(),
            operation: Some("asset.upload".to_string()),
            status: Some(504),
            detail: None,
            payload: None,
        };
        let unknown = project_mutation_error(&anyhow::Error::from(unknown));
        assert_eq!(unknown.code, "MUTATION_OUTCOME_UNKNOWN");
        assert!(unknown.message.contains("before retrying"));

        let invalid_receipt = ApiProtocolError {
            kind: "invalid_response".to_string(),
            message: "invalid receipt".to_string(),
            operation: Some("form.upsert".to_string()),
            status: Some(200),
            detail: None,
            payload: None,
        };
        let invalid_receipt = project_mutation_error(&anyhow::Error::from(invalid_receipt));
        assert_eq!(invalid_receipt.code, "MUTATION_RECEIPT_INVALID");
        assert_eq!(invalid_receipt.exit_code(), 1);
        assert_eq!(
            invalid_receipt.detail.as_ref().unwrap()["outcome"],
            "receipt_invalid"
        );

        let preflight_failure = ApiProtocolError {
            kind: "invalid_response".to_string(),
            message: "invalid Form list response".to_string(),
            operation: Some("form.list".to_string()),
            status: Some(200),
            detail: None,
            payload: None,
        };
        let preflight_failure = project_mutation_error(&anyhow::Error::from(preflight_failure));
        assert_eq!(preflight_failure.code, "MUTATION_REJECTED");
    }

    #[test]
    fn local_preflight_rejection_does_not_recommend_history_inspection() {
        let error = anyhow::Error::new(MutationOutcomeError::new(
            MutationOutcome::Rejected,
            "cannot read form file",
        ));
        let projected = project_mutation_error(&error);

        assert_eq!(projected.code, "MUTATION_REJECTED");
        assert_eq!(
            projected.detail.as_ref().unwrap()["recovery_action"],
            "correct_input_and_retry"
        );
    }

    #[test]
    fn generic_table_columns_include_fields_from_later_rows() {
        let rows = vec![
            serde_json::json!({"name": "Meeting"}),
            serde_json::json!({"name": "Package", "tool_package_profile": "v1"}),
        ];

        assert_eq!(
            generic_table_columns(&rows),
            vec!["name".to_string(), "tool_package_profile".to_string()]
        );
    }

    #[test]
    fn typed_outcome_errors_keep_their_machine_code() {
        let error = anyhow::Error::new(MutationOutcomeError::new(
            MutationOutcome::ReceiptInvalid,
            "invalid write receipt",
        ));
        let projected = project_error(&error);
        assert_eq!(projected.code, "MUTATION_RECEIPT_INVALID");
        assert_eq!(projected.exit_code(), 1);
        assert_eq!(
            projected.detail.as_ref().unwrap()["outcome"],
            "receipt_invalid"
        );
    }

    #[test]
    fn untyped_mutation_failures_are_unknown_not_rejected() {
        let error = anyhow::anyhow!("catalog commit response was lost");
        let projected = project_mutation_error(&error);
        assert_eq!(projected.code, "MUTATION_OUTCOME_UNKNOWN");
        assert!(projected.message.contains("before retrying"));
    }

    #[test]
    fn receipt_serializes_explicit_nulls_for_v02_default() {
        // The v0.2 machine default is the receipt with explicit nulls (never
        // omitted, never fabricated). In 0.1.x it is TTY display only.
        let receipt = MutationReceipt::entry("note-1".to_string(), Some("rev-1".to_string()), None);
        assert_eq!(
            receipt.value(),
            serde_json::json!({
                "kind": "entry",
                "id": "note-1",
                "revision_id": "rev-1",
                "change_id": null,
                "run_id": null,
            })
        );
        assert!(receipt.human().contains("entry note-1"));
    }

    #[test]
    fn old_server_form_receipt_is_explicitly_unverified_without_invented_ids() {
        let receipt = FormSaveReceipt::unverified("AuditNote".to_string());
        assert_eq!(
            serde_json::to_value(&receipt).expect("serialize fallback receipt"),
            serde_json::json!({
                "kind": "form",
                "id": "AuditNote",
                "revision_id": null,
                "change_id": null,
                "run_id": null,
                "name": "AuditNote",
                "identity_unverified": true
            })
        );
        assert!(receipt.form_id.is_none());
        assert!(receipt.form_version.is_none());
        assert!(receipt.applied.is_none());
    }

    #[test]
    fn styled_receipt_preserves_plain_rendering_and_roles() {
        let receipt = MutationReceipt::entry(
            "note-1".to_string(),
            Some("rev-1".to_string()),
            Some("change-1".to_string()),
        );
        let plain = render_receipt(&receipt, &StylePolicy::new(false));
        let styled = render_receipt(&receipt, &StylePolicy::new(true));

        assert_eq!(plain, receipt.human());
        assert!(styled.contains("\u{1b}[2mentry\u{1b}[0m"));
        assert!(styled.contains("\u{1b}[36mnote-1\u{1b}[0m"));
        assert!(styled.contains("\u{1b}[2mrevision:\u{1b}[0m rev-1"));
        assert!(styled.contains("\u{1b}[2mchange:\u{1b}[0m change-1"));
    }

    #[test]
    fn styled_error_preserves_plain_rendering_and_roles() {
        let error = project_error(&anyhow::anyhow!(AppError::revision_conflict(
            "rev-9", "rev-8", "rev-9"
        )));
        let plain = render_error(&error, &StylePolicy::new(false));
        let styled = render_error(&error, &StylePolicy::new(true));

        assert_eq!(plain, error.human());
        assert_eq!(strip_ansi(&styled), error.human());
        assert!(styled.contains("\u{1b}[1m\u{1b}[31mError:\u{1b}[0m"));
        assert!(styled.contains("Revision conflict: expected rev-8, got rev-9"));
        assert!(styled.contains(
            "\u{1b}[2m- reload the entry to get current_revision_id, then retry with --parent-revision-id\u{1b}[0m"
        ));
    }

    #[test]
    fn validation_warnings_use_warning_role() {
        let protocol = ApiProtocolError {
            kind: "invalid_arguments".to_string(),
            message: "Failed to create entry".to_string(),
            operation: Some("entry.create".to_string()),
            status: Some(422),
            detail: Some(Box::new(serde_json::json!({
                "code": "FORM_VALIDATION_FAILED",
                "message": "Entry form validation failed",
                "detail": {"warnings": [
                    {"field": "Count", "expected_format": "a numeric value",
                     "reason": "value does not match", "message": "bad"}
                ]},
            }))),
            payload: None,
        };
        let error = project_error(&anyhow::Error::from(protocol));
        let styled = render_error(&error, &StylePolicy::new(true));

        assert!(styled.contains(
            "\u{1b}[33m- Count: expected a numeric value; value does not match\u{1b}[0m"
        ));
    }

    fn strip_ansi(text: &str) -> String {
        let mut output = String::new();
        let mut chars = text.chars();
        while let Some(character) = chars.next() {
            if character == '\u{1b}' {
                for character in chars.by_ref() {
                    if character.is_ascii_alphabetic() {
                        break;
                    }
                }
            } else {
                output.push(character);
            }
        }
        output
    }
}
