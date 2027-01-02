//! `ugoite work` host: drives the sans-IO Work engine
//! (`ugoite_konase::work_engine`) against a local Core Space or a remote
//! Space, through a Rust implementation of the OpenAI Responses API.
//!
//! The engine owns task state (permits, questions, frozen writes); this host
//! owns only transport: model calls, operation dispatch, terminal dialogue,
//! and the per-run snapshot persisted beside the CLI configuration. Writes
//! are dispatched serially through the same operation boundary the other
//! commands use, carry the Work `run_id` (and the engine's deterministic
//! change id for entry writes) so Changes group under the Run, and are never
//! retried blindly: a transport failure after a write was sent leaves the
//! run `Unconfirmed` for `work resume` to reconcile by Run inspection.
//!
//! Exit codes: succeeded/partial 0, waiting 3, unconfirmed 4, stopped 130,
//! failed 1.

use crate::cli_config::{load_cli_config, resolve_command_target, SpaceTarget};
use crate::config::non_empty_env_value;
use crate::http;
use crate::output::UsageError;
use anyhow::{anyhow, bail, Context, Result};
use async_trait::async_trait;
use clap::{ArgGroup, Args, Subcommand, ValueEnum};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{IsTerminal, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;
use ugoite_api_client::{WORK_MODEL_READ_OPERATIONS, WORK_OPERATION_PROJECTION_JSON};
use ugoite_domain::change::{ChangeCommand, RunId};
use ugoite_domain::work::{
    DialogueMode, ModelSettings, QuestionAction, QuestionKind, QuestionResponse, WorkAnswerValue,
    WorkEffect, WorkEvent, WorkEventKind, WorkOutcome, WorkOutcomeStatus, WorkQuestion,
};
use ugoite_iceberg::service::UgoiteService;
use ugoite_konase::work_engine::{
    outcome_of, step, WorkEffectOut, WorkInput, WorkMessage, WorkModelCall, WorkPermit, WorkState,
    WorkStateStatus,
};
use uuid::Uuid;

const WORK_AUTHOR: &str = "work";
const MAX_ARGUMENT_BYTES: usize = 16 * 1024;
const MAX_READ_TEXT_CHARS: usize = 2000;
const MAX_WORK_RATE_LIMIT_RETRIES: usize = 5;

// ---------------------------------------------------------------------------
// CLI shape
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum WorkFormat {
    /// Human-readable summary lines
    Plain,
    /// One WorkOutcome JSON document
    Json,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum InteractionArg {
    Off,
    Clarify,
    Collaborate,
}

impl From<InteractionArg> for DialogueMode {
    fn from(value: InteractionArg) -> Self {
        match value {
            InteractionArg::Off => DialogueMode::Off,
            InteractionArg::Clarify => DialogueMode::Clarify,
            InteractionArg::Collaborate => DialogueMode::Collaborate,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum AnswerActionArg {
    Later,
    Skip,
}

impl From<AnswerActionArg> for QuestionAction {
    fn from(value: AnswerActionArg) -> Self {
        match value {
            AnswerActionArg::Later => QuestionAction::Later,
            AnswerActionArg::Skip => QuestionAction::Skip,
        }
    }
}

#[derive(Args)]
pub struct WorkCmd {
    /// One-shot Work prompt (no interactive prompt loop; use `ugoite konase`
    /// for that). Omit when using the `resume`/`answer` subcommands.
    #[arg(short = 'p', long = "prompt", value_name = "TEXT")]
    pub prompt: Option<String>,
    /// Named model endpoint profile (CLI config connection name or env
    /// `UGOITE_WORK_ENDPOINT`; default `personal`).
    #[arg(long = "endpoint", value_name = "NAME")]
    pub endpoint: Option<String>,
    /// Model ID (env `UGOITE_MODEL_NAME`; default `gpt-4o-mini`).
    #[arg(long = "model", value_name = "ID")]
    pub model: Option<String>,
    /// Reasoning effort (`default` means: omit, provider default).
    #[arg(long = "effort", value_name = "LEVEL")]
    pub effort: Option<String>,
    /// Maximum output tokens for each model call (only sent when set).
    #[arg(long = "max-output-tokens", value_name = "N")]
    pub max_output_tokens: Option<u32>,
    /// Dialogue policy for model questions.
    #[arg(long = "interaction", value_enum, default_value = "clarify")]
    pub interaction: InteractionArg,
    /// Permit an operation (repeatable, comma-separated allowed). Read
    /// operations from the Work read projection are always permitted.
    #[arg(long = "allow", value_name = "OP")]
    pub allow: Vec<String>,
    /// Output format: `plain` (default on TTY) or `json` (default when piped).
    #[arg(short = 'o', long = "format", value_enum)]
    pub format: Option<WorkFormat>,
    /// Emit one WorkEvent JSON per line instead of the final outcome.
    #[arg(long = "events", value_name = "FORMAT")]
    pub events: Option<String>,
    #[command(subcommand)]
    pub sub: Option<WorkSubCmd>,
}

#[derive(Subcommand)]
pub enum WorkSubCmd {
    /// Continue a previously persisted Work run
    Resume {
        #[arg(value_name = "RUN_ID")]
        run_id: String,
    },
    /// Record an answer to a pending Work question (does not continue the
    /// model loop; follow with `work resume`)
    #[command(group(ArgGroup::new("answer_payload").args(["value_json", "action"]).required(true)))]
    Answer {
        #[arg(value_name = "RUN_ID")]
        run_id: String,
        #[arg(value_name = "QUESTION_ID")]
        question_id: String,
        #[arg(long = "revision", value_name = "N")]
        revision: u64,
        /// Idempotency key for this response (default: a fresh UUID).
        #[arg(long = "response-id", value_name = "ID")]
        response_id: Option<String>,
        /// Answer value as JSON: a string for text/one questions, an array of
        /// strings for many-choice questions.
        #[arg(long = "value-json", value_name = "JSON")]
        value_json: Option<String>,
        /// Defer (`later`) or dismiss (`skip`) the question without a value.
        #[arg(long = "action", value_enum)]
        action: Option<AnswerActionArg>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OutputMode {
    Plain,
    Json,
    EventsJsonl,
}

fn resolve_output_mode(format: Option<WorkFormat>, events: Option<&str>) -> Result<OutputMode> {
    if let Some(events) = events {
        if events != "jsonl" {
            return Err(
                UsageError(format!("--events only supports `jsonl`, got {events:?}")).into(),
            );
        }
        return Ok(OutputMode::EventsJsonl);
    }
    Ok(match format {
        Some(WorkFormat::Json) => OutputMode::Json,
        Some(WorkFormat::Plain) => OutputMode::Plain,
        None if std::io::stdout().is_terminal() => OutputMode::Plain,
        None => OutputMode::Json,
    })
}

/// A Work run scoped to one command's operation (entry create/update `-p`).
pub struct ScopedWorkRequest {
    pub prompt: String,
    pub operations: BTreeSet<String>,
    pub forms: BTreeSet<String>,
    pub target_entry_id: Option<String>,
}

struct StartRequest {
    prompt: String,
    operations: BTreeSet<String>,
    forms: BTreeSet<String>,
    target_entry_id: Option<String>,
    interaction: DialogueMode,
    settings: ModelSettings,
    output: OutputMode,
}

pub async fn run(
    cmd: WorkCmd,
    explicit_config: Option<&Path>,
    context_override: Option<&str>,
) -> Result<i32> {
    let output = resolve_output_mode(cmd.format, cmd.events.as_deref())?;
    match (cmd.prompt, cmd.sub) {
        (Some(prompt), None) => {
            let settings = resolve_model_settings(
                cmd.endpoint.as_deref(),
                cmd.model.as_deref(),
                cmd.effort.as_deref(),
                cmd.max_output_tokens,
            )?;
            let operations = parse_allow(&cmd.allow);
            run_start(
                StartRequest {
                    prompt,
                    operations,
                    forms: BTreeSet::new(),
                    target_entry_id: None,
                    interaction: cmd.interaction.into(),
                    settings,
                    output,
                },
                explicit_config,
                context_override,
            )
            .await
        }
        (None, Some(WorkSubCmd::Resume { run_id })) => {
            run_resume(&run_id, explicit_config, context_override, output).await
        }
        (
            None,
            Some(WorkSubCmd::Answer {
                run_id,
                question_id,
                revision,
                response_id,
                value_json,
                action,
            }),
        ) => {
            run_answer(
                &run_id,
                &question_id,
                revision,
                response_id.as_deref(),
                value_json.as_deref(),
                action,
                explicit_config,
                output,
            )
            .await
        }
        (Some(_), Some(_)) => Err(UsageError(
            "`ugoite work -p/--prompt` cannot be combined with a subcommand".to_string(),
        )
        .into()),
        (None, None) => Err(UsageError(
            "`ugoite work` requires -p/--prompt TEXT, or a `resume`/`answer` subcommand"
                .to_string(),
        )
        .into()),
    }
}

/// Scoped entry point used by `entry create/update -p`.
pub async fn run_scoped(
    request: ScopedWorkRequest,
    explicit_config: Option<&Path>,
    context_override: Option<&str>,
    output: OutputMode,
) -> Result<i32> {
    let settings = resolve_model_settings(None, None, None, None)?;
    run_start(
        StartRequest {
            prompt: request.prompt,
            operations: request.operations,
            forms: request.forms,
            target_entry_id: request.target_entry_id,
            interaction: DialogueMode::Clarify,
            settings,
            output,
        },
        explicit_config,
        context_override,
    )
    .await
}

fn parse_allow(values: &[String]) -> BTreeSet<String> {
    let mut operations = BTreeSet::new();
    for value in values {
        for token in value.split(',') {
            let token = token.trim();
            if !token.is_empty() {
                operations.insert(token.to_string());
            }
        }
    }
    operations
}

// ---------------------------------------------------------------------------
// Model settings + descriptor table
// ---------------------------------------------------------------------------

fn resolve_model_settings(
    endpoint: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
    max_output_tokens: Option<u32>,
) -> Result<ModelSettings> {
    let endpoint_id = endpoint
        .map(str::to_string)
        .or_else(|| non_empty_env_value("UGOITE_WORK_ENDPOINT"))
        .unwrap_or_else(|| "personal".to_string());
    let model_id = model
        .map(str::to_string)
        .or_else(|| non_empty_env_value("UGOITE_MODEL_NAME"))
        .unwrap_or_else(|| "gpt-4o-mini".to_string());
    let effort = match effort {
        None | Some("default") => None,
        Some(other) => Some(other.to_string()),
    };
    let settings = ModelSettings {
        endpoint_id,
        model_id,
        effort,
        max_output_tokens,
    };
    validate_against_descriptor(&settings)?;
    Ok(settings)
}

struct ModelDescriptor {
    efforts: &'static [&'static str],
    max_output_tokens: u32,
}

/// Small built-in capability table. Unknown models are sent explicit values
/// as-is (the provider may reject them); known models are validated before
/// anything is sent.
fn descriptor_for(model_id: &str) -> Option<ModelDescriptor> {
    const GPT_5: &[&str] = &["off", "low", "medium", "high", "xhigh"];
    let base = model_id;
    let known = |name: &str| base == name || base.starts_with(&format!("{name}-"));
    if known("gpt-5.5") || known("gpt-5.4") {
        Some(ModelDescriptor {
            efforts: GPT_5,
            max_output_tokens: 128000,
        })
    } else if known("gpt-4.1") {
        Some(ModelDescriptor {
            efforts: &[],
            max_output_tokens: 32768,
        })
    } else {
        None
    }
}

fn validate_against_descriptor(settings: &ModelSettings) -> Result<()> {
    if let Some(descriptor) = descriptor_for(&settings.model_id) {
        let efforts: Vec<String> = descriptor.efforts.iter().map(|e| e.to_string()).collect();
        settings
            .validate(&efforts, descriptor.max_output_tokens, 16)
            .map_err(|error| UsageError(format!("invalid model settings: {error}")))?;
    }
    Ok(())
}

fn parse_model_timeout() -> Result<Duration> {
    match non_empty_env_value("UGOITE_MODEL_TIMEOUT_SECS") {
        None => Ok(Duration::from_secs(120)),
        Some(value) => {
            let secs: u64 = value
                .parse()
                .map_err(|_| anyhow!("UGOITE_MODEL_TIMEOUT_SECS must be a positive integer"))?;
            if secs == 0 {
                bail!("UGOITE_MODEL_TIMEOUT_SECS must be a positive integer");
            }
            Ok(Duration::from_secs(secs))
        }
    }
}

/// Resolve (base_url, api_key) for the Responses adapter. The endpoint id
/// names a CLI config connection when one matches (its URL is used);
/// otherwise the environment conventions shared with `ugoite konase` apply.
fn model_endpoint_config(
    settings: &ModelSettings,
    explicit_config: Option<&Path>,
) -> Result<(String, String)> {
    let api_key = non_empty_env_value("UGOITE_MODEL_API_KEY")
        .or_else(|| non_empty_env_value("OPENAI_API_KEY"))
        .ok_or_else(|| anyhow!("set UGOITE_MODEL_API_KEY or OPENAI_API_KEY for `ugoite work`"))?;
    if let Some(base_url) = non_empty_env_value("UGOITE_MODEL_BASE_URL") {
        return Ok((base_url, api_key));
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    if let Ok(files) = load_cli_config(explicit_config, &cwd) {
        if let Some(connection) = files.effective.connections.get(&settings.endpoint_id) {
            use crate::cli_config::ConnectionConfig;
            match &connection.value {
                ConnectionConfig::Backend { url } | ConnectionConfig::Api { url } => {
                    return Ok((url.clone(), api_key));
                }
                ConnectionConfig::Core { .. } => {}
            }
        }
    }
    Ok(("https://api.openai.com/v1".to_string(), api_key))
}

// ---------------------------------------------------------------------------
// Snapshot persistence
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TargetHint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    connection: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    space_uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    core_root: Option<String>,
}

impl TargetHint {
    fn from_target(target: &SpaceTarget, context: Option<&str>) -> Self {
        match target {
            SpaceTarget::Core { root, space_id } => Self {
                context: context.map(str::to_string),
                connection: None,
                space_uid: Some(space_id.clone()),
                core_root: Some(root.clone()),
            },
            SpaceTarget::Remote {
                connection,
                space_uid,
                ..
            } => Self {
                context: context.map(str::to_string),
                connection: Some(connection.clone()),
                space_uid: Some(space_uid.clone()),
                core_root: None,
            },
        }
    }

    fn space_id(&self) -> Option<&str> {
        self.space_uid.as_deref()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkSnapshot {
    schema_version: u32,
    run_id: String,
    engine_state: WorkState,
    /// Effects produced by the last engine step that the host has not yet
    /// executed. Persisting them lets `work resume` continue exactly where
    /// the previous invocation stopped (e.g. the `CallModel` produced by a
    /// recorded answer) instead of synthesizing an outcome from state.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_effects: Vec<WorkEffectOut>,
    settings: ModelSettings,
    target_hint: TargetHint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_outcome: Option<WorkOutcome>,
}

fn work_state_dir(explicit_config: Option<&Path>) -> PathBuf {
    if let Some(dir) = std::env::var_os("UGOITE_WORK_STATE_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let config_dir = match load_cli_config(explicit_config, &cwd) {
        Ok(files) => files
            .write_target
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".ugoite")),
        Err(_) => crate::cli_config::runtime::global_config_path()
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".ugoite")),
    };
    config_dir.join("work")
}

fn snapshot_path(dir: &Path, run_id: &str) -> PathBuf {
    dir.join(format!("{run_id}.json"))
}

fn save_snapshot(dir: &Path, snapshot: &WorkSnapshot) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .with_context(|| format!("create work state dir {}", dir.display()))?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)
        .with_context(|| format!("create work state dir {}", dir.display()))?;
    let body = serde_json::to_vec_pretty(snapshot).context("serialize work snapshot")?;
    let tmp_path = dir.join(format!(".{}.{}.tmp", snapshot.run_id, std::process::id()));
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&tmp_path)
            .with_context(|| format!("write work snapshot {}", tmp_path.display()))?;
        file.write_all(&body)
            .with_context(|| format!("write work snapshot {}", tmp_path.display()))?;
    }
    std::fs::rename(&tmp_path, snapshot_path(dir, &snapshot.run_id)).with_context(|| {
        format!(
            "publish work snapshot {}",
            snapshot_path(dir, &snapshot.run_id).display()
        )
    })?;
    Ok(())
}

fn load_snapshot(dir: &Path, run_id: &str) -> Result<WorkSnapshot> {
    let path = snapshot_path(dir, run_id);
    let text = std::fs::read_to_string(&path).map_err(|error| {
        anyhow!(
            "no persisted Work run {run_id} at {} ({error}); start one with `ugoite work -p TEXT`",
            path.display()
        )
    })?;
    let snapshot: WorkSnapshot = serde_json::from_str(&text)
        .with_context(|| format!("parse work snapshot {}", path.display()))?;
    if snapshot.run_id != run_id {
        bail!(
            "work snapshot {} belongs to run {} not {run_id}",
            path.display(),
            snapshot.run_id
        );
    }
    if snapshot.schema_version != 1 {
        bail!(
            "work snapshot schema version {} is not supported",
            snapshot.schema_version
        );
    }
    Ok(snapshot)
}

/// Receives every engine step so the host can persist after each transition,
/// together with that step's not-yet-executed effects.
trait SnapshotSink {
    fn save(
        &mut self,
        state: &WorkState,
        pending_effects: &[WorkEffectOut],
        last_outcome: Option<&WorkOutcome>,
    ) -> Result<()>;
}

struct FileSnapshotSink {
    dir: PathBuf,
    snapshot: WorkSnapshot,
}

impl FileSnapshotSink {
    fn new(dir: PathBuf, snapshot: WorkSnapshot) -> Self {
        Self { dir, snapshot }
    }
}

impl SnapshotSink for FileSnapshotSink {
    fn save(
        &mut self,
        state: &WorkState,
        pending_effects: &[WorkEffectOut],
        last_outcome: Option<&WorkOutcome>,
    ) -> Result<()> {
        self.snapshot.engine_state = state.clone();
        self.snapshot.pending_effects = pending_effects.to_vec();
        if last_outcome.is_some() {
            self.snapshot.last_outcome = last_outcome.cloned();
        }
        save_snapshot(&self.dir, &self.snapshot)
    }
}

#[cfg(test)]
struct MemorySnapshotSink {
    saved: Vec<WorkState>,
}

#[cfg(test)]
impl SnapshotSink for MemorySnapshotSink {
    fn save(
        &mut self,
        state: &WorkState,
        _pending_effects: &[WorkEffectOut],
        _last_outcome: Option<&WorkOutcome>,
    ) -> Result<()> {
        self.saved.push(state.clone());
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Host traits (production adapters below; tests inject fakes)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ToolDef {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone)]
pub(crate) struct WorkModelRequest {
    /// Engine request id (correlation); adapters may log it but must not
    /// send it to providers.
    #[allow(dead_code)]
    pub request_id: String,
    pub messages: Vec<WorkMessage>,
    pub tools: Vec<ToolDef>,
}

#[derive(Debug, Clone)]
pub(crate) enum ModelFailure {
    /// Ctrl-C during the model wait.
    StopRequested,
    /// Provider asked us to back off; the host loop retries the same call.
    RateLimited { message: String },
    /// Terminal host failure mapped to a `HostFailed` engine input.
    Failed { kind: String, message: String },
}

#[derive(Debug, Clone)]
pub(crate) struct ModelTurn {
    pub text: String,
    pub calls: Vec<WorkModelCall>,
}

#[async_trait]
trait WorkModelHost {
    async fn call_model(
        &mut self,
        request: &WorkModelRequest,
    ) -> std::result::Result<ModelTurn, ModelFailure>;
}

#[derive(Debug, Clone)]
pub(crate) enum DispatchOutcome {
    /// Read result (errors are already mapped to a rejected JSON value).
    ReadOk(Value),
    Committed {
        target_id: String,
        revision_id: Option<String>,
        resource: String,
    },
    Rejected {
        reason: String,
    },
    Unconfirmed,
}

#[async_trait]
trait WorkDispatch {
    async fn dispatch(
        &mut self,
        change_id: &str,
        effect: &WorkEffect,
        is_read: bool,
    ) -> DispatchOutcome;
    /// Look up an unconfirmed write under the run; `Some` carries
    /// (target_id, revision_id, resource) when the Change is found.
    async fn reconcile(
        &mut self,
        run_id: &str,
        change_id: &str,
        effect: &WorkEffect,
    ) -> Option<(String, Option<String>, String)>;
}

// ---------------------------------------------------------------------------
// Tool catalog: read projections + generated write schemas + ask_question
// ---------------------------------------------------------------------------

struct ToolCatalog {
    defs: BTreeMap<String, ToolDef>,
}

fn read_projection_schemas() -> BTreeMap<String, Value> {
    let mut schemas = BTreeMap::new();
    if let Ok(Value::Object(operations)) =
        serde_json::from_str::<Value>(WORK_OPERATION_PROJECTION_JSON)
    {
        for (operation, entry) in operations {
            if let Some(schema) = entry.get("argumentSchema").cloned() {
                schemas.insert(operation, schema);
            }
        }
    }
    schemas
}

fn ask_question_schema() -> Value {
    let mut properties = Map::new();
    let string = || Value::String("string".to_string());
    properties.insert("question_id".into(), string());
    properties.insert("target_id".into(), string());
    properties.insert(
        "reason".into(),
        serde_json::json!({"type":"string","enum":["intent","required","design"]}),
    );
    properties.insert(
        "kind".into(),
        serde_json::json!({"type":"string","enum":["text","one","many"]}),
    );
    properties.insert("title".into(), string());
    properties.insert("context".into(), string());
    properties.insert(
        "affected".into(),
        serde_json::json!({"type":"array","items":{"type":"string"}}),
    );
    properties.insert("label".into(), string());
    properties.insert("placeholder".into(), string());
    properties.insert("max_length".into(), serde_json::json!({"type":"integer"}));
    properties.insert(
        "options".into(),
        serde_json::json!({
            "type":"array",
            "items":{
                "type":"object",
                "properties":{
                    "id":{"type":"string"},
                    "label":{"type":"string"},
                    "detail":{"type":"string"}
                },
                "required":["id","label","detail"],
                "additionalProperties":false
            }
        }),
    );
    properties.insert(
        "actions".into(),
        serde_json::json!({
            "type":"array",
            "items":{"type":"string","enum":["answer","later","skip"]}
        }),
    );
    let required: Vec<Value> = properties.keys().cloned().map(Value::String).collect();
    Value::Object(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        ("properties".to_string(), Value::Object(properties)),
        ("required".to_string(), Value::Array(required)),
        ("additionalProperties".to_string(), Value::Bool(false)),
    ]))
}

fn json_type_for_field(field_type: &str) -> &'static str {
    match field_type {
        "integer" | "long" => "integer",
        "number" | "float" | "double" | "decimal" => "number",
        "boolean" | "bool" => "boolean",
        _ => "string",
    }
}

fn values_schema_for_form(fields: Option<&[(String, String)]>) -> Value {
    let mut properties = Map::new();
    if let Some(fields) = fields {
        for (name, field_type) in fields {
            properties.insert(
                name.clone(),
                serde_json::json!({"type": json_type_for_field(field_type)}),
            );
        }
    }
    Value::Object(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        ("properties".to_string(), Value::Object(properties)),
        ("additionalProperties".to_string(), Value::Bool(true)),
    ]))
}

fn entry_create_schema(
    forms: &[String],
    form_fields: &BTreeMap<String, Vec<(String, String)>>,
) -> Value {
    let mut properties = Map::new();
    if forms.len() == 1 {
        if let Some(fields) = form_fields.get(&forms[0]) {
            properties.insert(
                "form_ref".into(),
                serde_json::json!({"type":"string","enum":[forms[0].clone()]}),
            );
            properties.insert("form_version".into(), serde_json::json!({"type":"integer"}));
            properties.insert("values".into(), values_schema_for_form(Some(fields)));
            // Every listed property is required under strict schemas; the
            // model can send form_version 0 when it does not pin a version
            // (the host strips it before dispatch).
            let required = vec![
                Value::String("form_ref".to_string()),
                Value::String("form_version".to_string()),
                Value::String("values".to_string()),
            ];
            return Value::Object(Map::from_iter([
                ("type".to_string(), Value::String("object".to_string())),
                ("properties".to_string(), Value::Object(properties)),
                ("required".to_string(), Value::Array(required)),
                ("additionalProperties".to_string(), Value::Bool(false)),
            ]));
        }
    }
    properties.insert("form".into(), serde_json::json!({"type":"string"}));
    properties.insert("form_ref".into(), serde_json::json!({"type":"string"}));
    properties.insert("form_version".into(), serde_json::json!({"type":"integer"}));
    properties.insert("values".into(), values_schema_for_form(None));
    let required = vec![
        Value::String("form".to_string()),
        Value::String("form_ref".to_string()),
        Value::String("form_version".to_string()),
        Value::String("values".to_string()),
    ];
    Value::Object(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        ("properties".to_string(), Value::Object(properties)),
        ("required".to_string(), Value::Array(required)),
        ("additionalProperties".to_string(), Value::Bool(false)),
    ]))
}

fn entry_update_schema(form_fields: &BTreeMap<String, Vec<(String, String)>>) -> Value {
    let mut properties = Map::new();
    properties.insert("entry_id".into(), serde_json::json!({"type":"string"}));
    properties.insert("revision".into(), serde_json::json!({"type":"integer"}));
    properties.insert("form_version".into(), serde_json::json!({"type":"integer"}));
    // A single known form (scoped update) contributes its field names;
    // otherwise values stay free-form and the shared boundary validates.
    let fields = if form_fields.len() == 1 {
        form_fields.values().next()
    } else {
        None
    };
    properties.insert(
        "values".into(),
        values_schema_for_form(fields.map(|v| v.as_slice())),
    );
    let required = vec![
        Value::String("entry_id".to_string()),
        Value::String("revision".to_string()),
        Value::String("form_version".to_string()),
        Value::String("values".to_string()),
    ];
    Value::Object(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        ("properties".to_string(), Value::Object(properties)),
        ("required".to_string(), Value::Array(required)),
        ("additionalProperties".to_string(), Value::Bool(false)),
    ]))
}

fn form_upsert_schema() -> Value {
    Value::Object(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        (
            "properties".to_string(),
            Value::Object(Map::from_iter([
                ("name".to_string(), serde_json::json!({"type":"string"})),
                (
                    "description".to_string(),
                    serde_json::json!({"type":"string"}),
                ),
                (
                    "columns".to_string(),
                    serde_json::json!({
                        "type":"array",
                        "items":{
                            "type":"object",
                            "properties":{
                                "name":{"type":"string"},
                                "type":{"type":"string"},
                                "required":{"type":"boolean"}
                            },
                            "required":["name","type","required"],
                            "additionalProperties":true
                        }
                    }),
                ),
            ])),
        ),
        (
            "required".to_string(),
            Value::Array(vec![
                Value::String("name".to_string()),
                Value::String("description".to_string()),
                Value::String("columns".to_string()),
            ]),
        ),
        ("additionalProperties".to_string(), Value::Bool(true)),
    ]))
}

/// Fetch form definitions (names + field summaries) for schema generation.
/// Failures degrade to generic schemas rather than blocking the run.
async fn fetch_form_summaries(
    target: &SpaceTarget,
    wanted: &BTreeSet<String>,
) -> (Vec<String>, BTreeMap<String, Vec<(String, String)>>) {
    let mut names = Vec::new();
    let mut summaries = BTreeMap::new();
    let forms: Vec<Value> = match target {
        SpaceTarget::Remote { space_uid, .. } => {
            match http::execute_for_target(
                target,
                "form.list",
                serde_json::json!({"space_id": space_uid}),
                None,
            )
            .await
            {
                Ok(Value::Array(forms)) => forms,
                _ => Vec::new(),
            }
        }
        SpaceTarget::Core { root, space_id } => {
            match UgoiteService::new_without_background_refresh(root) {
                Ok(service) => service.list_forms(space_id).await.unwrap_or_default(),
                Err(_) => Vec::new(),
            }
        }
    };
    for form in &forms {
        let Some(name) = form.get("name").and_then(Value::as_str) else {
            continue;
        };
        names.push(name.to_string());
        if wanted.is_empty() || wanted.contains(name) {
            summaries.insert(name.to_string(), form_field_summaries(form));
        }
    }
    // Fetch full definitions for wanted forms not summarized well by list.
    for name in wanted {
        if summaries.get(name).is_some_and(|fields| !fields.is_empty()) {
            continue;
        }
        let definition = match target {
            SpaceTarget::Remote { space_uid, .. } => http::execute_for_target(
                target,
                "form.get",
                serde_json::json!({"space_id": space_uid, "form_name": name}),
                None,
            )
            .await
            .ok(),
            SpaceTarget::Core { root, space_id } => {
                match UgoiteService::new_without_background_refresh(root) {
                    Ok(service) => service.get_form(space_id, name).await.ok(),
                    Err(_) => None,
                }
            }
        };
        if let Some(definition) = definition {
            summaries.insert(name.clone(), form_field_summaries(&definition));
        }
    }
    (names, summaries)
}

fn form_field_summaries(form: &Value) -> Vec<(String, String)> {
    let mut fields = Vec::new();
    match form.get("fields") {
        Some(Value::Array(items)) => {
            for item in items {
                if let Some(name) = item.get("name").and_then(Value::as_str) {
                    let field_type = item.get("type").and_then(Value::as_str).unwrap_or("string");
                    fields.push((name.to_string(), field_type.to_string()));
                }
            }
        }
        Some(Value::Object(map)) => {
            for (name, def) in map {
                let field_type = def.get("type").and_then(Value::as_str).unwrap_or("string");
                fields.push((name.clone(), field_type.to_string()));
            }
        }
        _ => {}
    }
    fields
}

fn build_catalog(
    discovered_forms: Vec<String>,
    form_fields: BTreeMap<String, Vec<(String, String)>>,
    permitted_forms: &BTreeSet<String>,
) -> ToolCatalog {
    let mut defs: BTreeMap<String, ToolDef> = BTreeMap::new();
    for (operation, schema) in read_projection_schemas() {
        defs.insert(
            operation.clone(),
            ToolDef {
                name: operation.clone(),
                description: format!("Read operation {operation}"),
                parameters: schema,
            },
        );
    }
    let effective_forms: Vec<String> = if permitted_forms.is_empty() {
        discovered_forms.clone()
    } else {
        permitted_forms.iter().cloned().collect()
    };
    defs.insert(
        "entry.create".to_string(),
        ToolDef {
            name: "entry.create".to_string(),
            description: "Create an entry in a permitted form".to_string(),
            parameters: entry_create_schema(&effective_forms, &form_fields),
        },
    );
    defs.insert(
        "entry.update".to_string(),
        ToolDef {
            name: "entry.update".to_string(),
            description: "Update fields of an existing entry (patch semantics; host merges)"
                .to_string(),
            parameters: entry_update_schema(&form_fields),
        },
    );
    defs.insert(
        "form.upsert".to_string(),
        ToolDef {
            name: "form.upsert".to_string(),
            description: "Create or evolve a form definition".to_string(),
            parameters: form_upsert_schema(),
        },
    );
    defs.insert(
        "ask_question".to_string(),
        ToolDef {
            name: "ask_question".to_string(),
            description: "Ask the user one question".to_string(),
            parameters: ask_question_schema(),
        },
    );
    let _ = &discovered_forms;
    let _ = &form_fields;
    ToolCatalog { defs }
}

// ---------------------------------------------------------------------------
// Responses API model adapter (one response per turn, no retries here)
// ---------------------------------------------------------------------------

struct ResponsesModelHost {
    client: reqwest::Client,
    base_url: String,
    api_key: String,
    settings: ModelSettings,
    timeout: Duration,
    /// Accumulated provider transcript in wire order: every successful
    /// turn's raw output items are appended verbatim (never replaced), so
    /// with `store:false` turn N+1 still carries turn N's function_call
    /// items alongside the new function_call_output entries. Never
    /// persisted or logged.
    input_items: Vec<Value>,
    /// Number of engine messages already represented in `input_items`.
    sent_messages: usize,
}

/// Map engine messages not yet represented in the transcript to Responses
/// input items. Pure: staging the result locally lets a rate-limit retry
/// rebuild the identical input without double-appending.
fn transcript_items(messages: &[WorkMessage], sent_messages: usize) -> Vec<Value> {
    let mut items = Vec::new();
    for message in messages.iter().skip(sent_messages) {
        match message.role.as_str() {
            "tool" => items.push(serde_json::json!({
                "type": "function_call_output",
                "call_id": message.tool_call_id.clone().unwrap_or_default(),
                "output": message.content,
            })),
            // Assistant messages that made a tool call are represented by
            // the provider's own function_call output items already in the
            // transcript; text-only assistant turns are appended as-is.
            "assistant" if message.tool_call_id.is_some() => {}
            role => items.push(serde_json::json!({
                "role": role,
                "content": message.content,
            })),
        }
    }
    items
}

impl ResponsesModelHost {
    fn new(settings: ModelSettings, base_url: String, api_key: String) -> Result<Self> {
        Ok(Self {
            client: reqwest::Client::new(),
            base_url,
            api_key,
            settings,
            timeout: parse_model_timeout()?,
            input_items: Vec::new(),
            sent_messages: 0,
        })
    }

    fn request_body(&self, request: &WorkModelRequest, input: &[Value]) -> Value {
        let tools: Vec<Value> = request
            .tools
            .iter()
            .map(|tool| {
                serde_json::json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "strict": true,
                    "parameters": tool.parameters,
                })
            })
            .collect();
        let mut body = serde_json::json!({
            "model": self.settings.model_id,
            "input": input,
            "tools": tools,
            "parallel_tool_calls": false,
            "store": false,
        });
        if let Some(max_output_tokens) = self.settings.max_output_tokens {
            body["max_output_tokens"] = serde_json::json!(max_output_tokens);
        }
        if let Some(effort) = &self.settings.effort {
            let effort = if effort == "off" {
                "none"
            } else {
                effort.as_str()
            };
            body["reasoning"] = serde_json::json!({"effort": effort});
        }
        body
    }

    async fn call_once(
        &self,
        request: &WorkModelRequest,
        input: &[Value],
    ) -> std::result::Result<ParsedResponsesTurn, ModelFailure> {
        let body = self.request_body(request, input);
        let send = self
            .client
            .post(format!("{}/responses", self.base_url.trim_end_matches('/')))
            .bearer_auth(&self.api_key)
            .json(&body)
            .send();
        let response = match tokio::time::timeout(self.timeout, send).await {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => {
                return Err(ModelFailure::Failed {
                    kind: "provider_error".to_string(),
                    message: bound_text(&format!("model provider request failed: {error}"), 500),
                })
            }
            Err(_) => {
                return Err(ModelFailure::Failed {
                    kind: "provider_error".to_string(),
                    message: format!("model request timed out after {:?}", self.timeout),
                })
            }
        };
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            return Err(ModelFailure::RateLimited {
                message: bound_text(&format!("model provider returned 429: {text}"), 500),
            });
        }
        if !status.is_success() {
            return Err(ModelFailure::Failed {
                kind: "provider_error".to_string(),
                message: bound_text(&format!("model provider returned {status}: {text}"), 500),
            });
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|error| ModelFailure::Failed {
            kind: "provider_error".to_string(),
            message: format!("invalid model provider response: {error}"),
        })?;
        parse_responses_body(&parsed)
    }
}

struct ParsedResponsesTurn {
    text: String,
    calls: Vec<WorkModelCall>,
    output_items: Vec<Value>,
}

#[async_trait]
impl WorkModelHost for ResponsesModelHost {
    async fn call_model(
        &mut self,
        request: &WorkModelRequest,
    ) -> std::result::Result<ModelTurn, ModelFailure> {
        // Stage this turn's new engine messages locally; commit both the
        // staged items and the provider's raw output items only after a
        // successful response, so a rate-limit retry rebuilds the identical
        // input (the engine's request id is unchanged) without duplicating
        // transcript entries.
        let staged = transcript_items(&request.messages, self.sent_messages);
        let mut input = self.input_items.clone();
        input.extend(staged.iter().cloned());
        let turn = self.call_once(request, &input).await?;
        self.input_items.extend(staged);
        self.input_items.extend(turn.output_items.iter().cloned());
        self.sent_messages = request.messages.len();
        Ok(ModelTurn {
            text: turn.text,
            calls: turn.calls,
        })
    }
}

fn parse_responses_body(body: &Value) -> std::result::Result<ParsedResponsesTurn, ModelFailure> {
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if status == "incomplete" {
        return Err(ModelFailure::Failed {
            kind: "output_limit".to_string(),
            message: "model provider stopped incomplete (output limit)".to_string(),
        });
    }
    if status != "completed" {
        let detail = body
            .get("error")
            .map(|error| error.to_string())
            .unwrap_or_else(|| format!("unexpected provider status {status:?}"));
        return Err(ModelFailure::Failed {
            kind: "provider_error".to_string(),
            message: bound_text(&detail, 500),
        });
    }
    let output = body
        .get("output")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut text = String::new();
    let mut calls = Vec::new();
    let mut seen_ids: BTreeSet<String> = BTreeSet::new();
    for item in &output {
        match item.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(contents) = item.get("content").and_then(Value::as_array) {
                    for content in contents {
                        if let Some(part) = content.get("text").and_then(Value::as_str) {
                            text.push_str(part);
                        }
                    }
                }
            }
            Some("function_call") => {
                let call_id = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .or_else(|| item.get("id").and_then(Value::as_str))
                    .unwrap_or_default()
                    .to_string();
                if !seen_ids.insert(call_id.clone()) {
                    return Err(ModelFailure::Failed {
                        kind: "invalid_tool_calls".to_string(),
                        message: format!("duplicate tool call id {call_id}"),
                    });
                }
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let raw_arguments = item
                    .get("arguments")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if raw_arguments.len() > MAX_ARGUMENT_BYTES {
                    return Err(ModelFailure::Failed {
                        kind: "invalid_tool_calls".to_string(),
                        message: format!(
                            "tool call {call_id} arguments exceed {MAX_ARGUMENT_BYTES} bytes"
                        ),
                    });
                }
                let arguments = parse_arguments_object(raw_arguments).map_err(|error| {
                    ModelFailure::Failed {
                        kind: "invalid_tool_calls".to_string(),
                        message: format!("tool call {call_id} arguments invalid: {error}"),
                    }
                })?;
                calls.push(WorkModelCall {
                    id: call_id,
                    name,
                    arguments: Value::Object(arguments),
                });
            }
            _ => {}
        }
    }
    Ok(ParsedResponsesTurn {
        text,
        calls,
        output_items: output,
    })
}

/// Parse tool-call arguments as a JSON object, rejecting duplicate keys
/// (serde_json's `Map` keeps the last duplicate silently).
fn parse_arguments_object(raw: &str) -> std::result::Result<Map<String, Value>, String> {
    struct StrictObject(Map<String, Value>);

    impl<'de> Deserialize<'de> for StrictObject {
        fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct Visitor;
            impl<'de> serde::de::Visitor<'de> for Visitor {
                type Value = StrictObject;

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a JSON object without duplicate keys")
                }

                fn visit_map<A>(self, mut access: A) -> std::result::Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut map = Map::new();
                    while let Some(key) = access.next_key::<String>()? {
                        if map.contains_key(&key) {
                            return Err(serde::de::Error::custom(format!(
                                "duplicate key {key:?} in tool arguments"
                            )));
                        }
                        let value = access.next_value::<Value>()?;
                        map.insert(key, value);
                    }
                    Ok(StrictObject(map))
                }
            }
            deserializer.deserialize_map(Visitor)
        }
    }

    if raw.trim().is_empty() {
        return Ok(Map::new());
    }
    let parsed: StrictObject = serde_json::from_str(raw).map_err(|error| error.to_string())?;
    Ok(parsed.0)
}

fn bound_text(text: &str, max_chars: usize) -> String {
    let bounded: String = text.chars().take(max_chars).collect();
    if text.chars().count() > max_chars {
        format!("{bounded}...")
    } else {
        bounded
    }
}

/// Replace terminal-dangerous characters (C0/C1 controls and bidi controls)
/// with spaces before printing model-supplied text.
fn sanitize_terminal(text: &str) -> String {
    text.chars()
        .map(|ch| {
            let code = ch as u32;
            if code < 0x20
                || (0x7f..=0x9f).contains(&code)
                || (0x202a..=0x202e).contains(&code)
                || (0x2066..=0x2069).contains(&code)
            {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Production dispatch against a resolved Space target
// ---------------------------------------------------------------------------

struct TargetDispatch {
    target: SpaceTarget,
    run_id: String,
}

enum WriteClass {
    Rejected(String),
    Unconfirmed,
}

/// Classify a failed write attempt. Definitive client errors (4xx,
/// validation/conflict) reject; anything that could have committed
/// (transport, 5xx, unexpected internal failure) stays unconfirmed so the
/// loop stops instead of retrying blindly.
fn classify_write_error(error: &anyhow::Error) -> WriteClass {
    if let Some(api_error) = error.downcast_ref::<ugoite_api_client::ApiProtocolError>() {
        if let Some(status) = api_error.status {
            if (400..500).contains(&status) {
                return WriteClass::Rejected(bound_text(&api_error.message, 500));
            }
            return WriteClass::Unconfirmed;
        }
        if api_error.kind.contains("invalid") {
            return WriteClass::Rejected(bound_text(&api_error.message, 500));
        }
        return WriteClass::Unconfirmed;
    }
    if let Some(app_error) = error.downcast_ref::<ugoite_core::error::AppError>() {
        use ugoite_core::error::ErrorKind;
        return match app_error.kind() {
            ErrorKind::InvalidInput
            | ErrorKind::NotFound
            | ErrorKind::Conflict
            | ErrorKind::Forbidden => WriteClass::Rejected(bound_text(&app_error.to_string(), 500)),
            _ => WriteClass::Unconfirmed,
        };
    }
    if let Some(usage) = error.downcast_ref::<UsageError>() {
        return WriteClass::Rejected(bound_text(&usage.0, 500));
    }
    WriteClass::Unconfirmed
}

fn rejected_read(error: &anyhow::Error) -> Value {
    serde_json::json!({
        "status": "rejected",
        "error": bound_text(&sanitize_terminal(&format!("{error:#}")), 500),
    })
}

fn truncate_read_value(value: Value) -> Value {
    match value {
        Value::String(text) => {
            if text.chars().count() > MAX_READ_TEXT_CHARS {
                let truncated: String = text.chars().take(MAX_READ_TEXT_CHARS).collect();
                Value::String(format!("{truncated}...[truncated]"))
            } else {
                Value::String(text)
            }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(truncate_read_value).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| (k, truncate_read_value(v)))
                .collect(),
        ),
        other => other,
    }
}

fn fields_object(effect: &WorkEffect) -> Map<String, Value> {
    effect
        .fields
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

fn string_from_fields(effect: &WorkEffect, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| effect.fields.get(*key).and_then(Value::as_str))
        .map(str::to_string)
}

impl TargetDispatch {
    fn space_id(&self) -> &str {
        match &self.target {
            SpaceTarget::Core { space_id, .. } => space_id,
            SpaceTarget::Remote { space_uid, .. } => space_uid,
        }
    }

    fn service(&self) -> Result<UgoiteService> {
        match &self.target {
            SpaceTarget::Core { root, .. } => UgoiteService::new_without_background_refresh(root),
            SpaceTarget::Remote { .. } => {
                bail!("operation does not use the local core transport")
            }
        }
    }

    fn change_command(&self, change_id: &str) -> ChangeCommand {
        ChangeCommand {
            change_id: change_id.to_string(),
            run_id: RunId::new(self.run_id.clone()).ok(),
            actor_principal_id: WORK_AUTHOR.to_string(),
            requested_by_principal_id: None,
            message: None,
            reverts_change_id: None,
            source: None,
            created_at_micros: chrono::Utc::now().timestamp_micros(),
        }
    }

    async fn read_entry(&self, entry_id: &str) -> Result<Value> {
        match &self.target {
            SpaceTarget::Remote { .. } => {
                http::execute_for_target(
                    &self.target,
                    "entry.get",
                    serde_json::json!({"space_id": self.space_id(), "entry_id": entry_id}),
                    None,
                )
                .await
            }
            SpaceTarget::Core { .. } => self.service()?.get_entry(self.space_id(), entry_id).await,
        }
    }

    async fn dispatch_read(&self, effect: &WorkEffect) -> Value {
        let result: Result<Value> = async {
            match effect.operation.as_str() {
                "form.list" => match &self.target {
                    SpaceTarget::Remote { .. } => {
                        http::execute_for_target(
                            &self.target,
                            "form.list",
                            serde_json::json!({"space_id": self.space_id()}),
                            None,
                        )
                        .await
                    }
                    SpaceTarget::Core { .. } => {
                        let forms = self.service()?.list_forms(self.space_id()).await?;
                        Ok(serde_json::json!(forms))
                    }
                },
                "entry.query" => {
                    let query = effect
                        .fields
                        .get("query")
                        .cloned()
                        .unwrap_or_else(|| Value::Object(fields_object(effect)));
                    match &self.target {
                        SpaceTarget::Remote { .. } => {
                            http::execute_for_target(
                                &self.target,
                                "entry.query",
                                serde_json::json!({"space_id": self.space_id()}),
                                Some(query),
                            )
                            .await
                        }
                        SpaceTarget::Core { .. } => {
                            let request: ugoite_core::entry_query::EntryPageRequest =
                                serde_json::from_value(query)
                                    .context("entry.query arguments are invalid")?;
                            let page = self
                                .service()?
                                .query_entry_page(self.space_id(), request)
                                .await?;
                            Ok(serde_json::to_value(page)?)
                        }
                    }
                }
                "sql.lint" => {
                    let sql = string_from_fields(effect, &["sql"])
                        .ok_or_else(|| anyhow!("sql.lint requires `sql`"))?;
                    Ok(serde_json::to_value(ugoite_domain::sql_lint::lint_sql(
                        &sql,
                        ugoite_domain::sql_lint::SqlLintProfile::Standard,
                    ))?)
                }
                "sql.query.plan" => {
                    let body = Value::Object(fields_object(effect));
                    match &self.target {
                        SpaceTarget::Remote { .. } => {
                            http::execute_for_target(
                                &self.target,
                                "sql.query.plan",
                                serde_json::json!({"space_id": self.space_id()}),
                                Some(body),
                            )
                            .await
                        }
                        SpaceTarget::Core { .. } => {
                            let request: ugoite_core::sql_query::SqlQueryPlanRequest =
                                serde_json::from_value(body)
                                    .context("sql.query.plan arguments are invalid")?;
                            let plan = self
                                .service()?
                                .plan_sql(self.space_id(), request)
                                .await?;
                            Ok(serde_json::to_value(plan)?)
                        }
                    }
                }
                "sql.query" => {
                    let body = Value::Object(fields_object(effect));
                    match &self.target {
                        SpaceTarget::Remote { .. } => {
                            http::execute_for_target(
                                &self.target,
                                "sql.query",
                                serde_json::json!({"space_id": self.space_id()}),
                                Some(body),
                            )
                            .await
                        }
                        SpaceTarget::Core { .. } => {
                            let request: ugoite_core::sql_query::SqlQueryRequest =
                                serde_json::from_value(body)
                                    .context("sql.query arguments are invalid")?;
                            let page = self
                                .service()?
                                .query_sql(self.space_id(), request)
                                .await?;
                            Ok(serde_json::to_value(page)?)
                        }
                    }
                }
                "sql.query.count" => {
                    let body = Value::Object(fields_object(effect));
                    match &self.target {
                        SpaceTarget::Remote { .. } => {
                            http::execute_for_target(
                                &self.target,
                                "sql.query.count",
                                serde_json::json!({"space_id": self.space_id()}),
                                Some(body),
                            )
                            .await
                        }
                        SpaceTarget::Core { .. } => {
                            let request: ugoite_core::sql_query::SqlQueryCountRequest =
                                serde_json::from_value(body)
                                    .context("sql.query.count arguments are invalid")?;
                            let count = self
                                .service()?
                                .count_sql(self.space_id(), request)
                                .await?;
                            Ok(serde_json::json!({"count": count}))
                        }
                    }
                }
                "tool.packages.revision.manifest" => match &self.target {
                    // The local core manifest read needs a ToolRunContext
                    // (the pinned tool entry/revision); the Work host does
                    // not hold one, so report a rejected read instead.
                    SpaceTarget::Core { .. } => Ok(serde_json::json!({
                        "status": "rejected",
                        "error": "tool package manifest reads require a remote Space in `ugoite work`",
                    })),
                    SpaceTarget::Remote { .. } => {
                        let bytes = http::execute_bytes_for_target_with_json_body(
                            &self.target,
                            "tool.packages.revision.manifest",
                            serde_json::json!({"space_id": self.space_id()}),
                            Value::Object(fields_object(effect)),
                        )
                        .await?;
                        let text = String::from_utf8_lossy(&bytes).into_owned();
                        Ok(serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text)))
                    }
                },
                other => Err(anyhow!("unsupported read operation {other}")),
            }
        }
        .await;
        match result {
            Ok(value) => truncate_read_value(value),
            Err(error) => rejected_read(&error),
        }
    }

    async fn dispatch_write(&self, change_id: &str, effect: &WorkEffect) -> DispatchOutcome {
        match effect.operation.as_str() {
            "entry.create" => self.write_entry_create(change_id, effect).await,
            "entry.update" => self.write_entry_update(change_id, effect).await,
            "form.upsert" => self.write_form_upsert(change_id, effect).await,
            other => DispatchOutcome::Rejected {
                reason: format!("operation {other} is not supported by the `ugoite work` host yet"),
            },
        }
    }

    fn clean_fields(effect: &WorkEffect) -> BTreeMap<String, Value> {
        // Schema-only metadata the model may include (engine conversion
        // already extracted form/target/revision when nested under
        // `values`; a flat form_version could otherwise leak as a field).
        effect
            .fields
            .iter()
            .filter(|(key, _)| !matches!(key.as_str(), "form_version" | "form_ref" | "form"))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    }

    async fn write_entry_create(&self, change_id: &str, effect: &WorkEffect) -> DispatchOutcome {
        let Some(form) = effect
            .form
            .clone()
            .or_else(|| string_from_fields(effect, &["form", "form_ref", "formRef"]))
        else {
            return DispatchOutcome::Rejected {
                reason: "entry.create requires a form".to_string(),
            };
        };
        let fields = Self::clean_fields(effect);
        let result: Result<Value> = async {
            match &self.target {
                SpaceTarget::Remote { .. } => {
                    let body = serde_json::json!({
                        "form": form,
                        "fields": fields,
                        "run_id": self.run_id,
                        "change_id": change_id,
                    });
                    let mut body = body;
                    if let Some(entry_id) = effect.target.as_deref() {
                        body["id"] = serde_json::json!(entry_id);
                    }
                    http::execute_for_target(
                        &self.target,
                        "entry.create",
                        serde_json::json!({"space_id": self.space_id()}),
                        Some(body),
                    )
                    .await
                }
                SpaceTarget::Core { .. } => {
                    let (meta, _receipt) = self
                        .service()?
                        .create_structured_entry_with_optional_id_and_receipt_and_change(
                            self.space_id(),
                            effect.target.as_deref(),
                            form,
                            Vec::new(),
                            fields,
                            BTreeMap::new(),
                            WORK_AUTHOR,
                            Some(self.change_command(change_id)),
                        )
                        .await?;
                    Ok(meta)
                }
            }
        }
        .await;
        match result {
            Ok(value) => match value.get("id").and_then(Value::as_str) {
                Some(id) if !id.is_empty() => DispatchOutcome::Committed {
                    target_id: id.to_string(),
                    revision_id: value
                        .get("revision_id")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    resource: "entry".to_string(),
                },
                _ => DispatchOutcome::Unconfirmed,
            },
            Err(error) => match classify_write_error(&error) {
                WriteClass::Rejected(reason) => DispatchOutcome::Rejected { reason },
                WriteClass::Unconfirmed => DispatchOutcome::Unconfirmed,
            },
        }
    }

    async fn write_entry_update(&self, change_id: &str, effect: &WorkEffect) -> DispatchOutcome {
        let Some(entry_id) = effect.target.clone() else {
            return DispatchOutcome::Rejected {
                reason: "entry.update requires a target entry".to_string(),
            };
        };
        // Read-modify-write: existing update is complete replacement, so the
        // model's patch fields are merged over the current maps and pinned
        // to the revision just read.
        let current = match self.read_entry(&entry_id).await {
            Ok(current) => current,
            Err(error) => {
                return DispatchOutcome::Rejected {
                    reason: bound_text(&format!("cannot read current entry: {error:#}"), 500),
                }
            }
        };
        let current_revision = current
            .get("revision_id")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(expected) = effect.expected_revision {
            if let Some(version) = current.get("entry_version").and_then(Value::as_i64) {
                if version != expected {
                    return DispatchOutcome::Rejected {
                        reason: format!(
                            "revision conflict: expected entry_version {expected}, current {version}"
                        ),
                    };
                }
            }
        }
        let mut fields: BTreeMap<String, Value> = current
            .get("fields")
            .and_then(Value::as_object)
            .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        let mut extra_attributes: BTreeMap<String, Value> = current
            .get("extra_attributes")
            .and_then(Value::as_object)
            .map(|map| map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default();
        for (key, value) in Self::clean_fields(effect) {
            extra_attributes.remove(&key);
            fields.insert(key, value);
        }
        let form = effect.form.clone().or_else(|| {
            current
                .get("form")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
        let result: Result<Value> = async {
            match &self.target {
                SpaceTarget::Remote { .. } => {
                    let mut body = serde_json::json!({
                        "fields": fields,
                        "extra_attributes": extra_attributes,
                        "run_id": self.run_id,
                        "change_id": change_id,
                    });
                    if let Some(form) = form.as_deref() {
                        body["form"] = serde_json::json!(form);
                    }
                    if let Some(revision) = current_revision.as_deref() {
                        body["parent_revision_id"] = serde_json::json!(revision);
                    }
                    http::execute_for_target(
                        &self.target,
                        "entry.update",
                        serde_json::json!({"space_id": self.space_id(), "entry_id": entry_id}),
                        Some(body),
                    )
                    .await
                }
                SpaceTarget::Core { .. } => {
                    self.service()?
                        .update_structured_entry_with_change(
                            self.space_id(),
                            &entry_id,
                            form,
                            fields,
                            extra_attributes,
                            current_revision.as_deref(),
                            WORK_AUTHOR,
                            Some(self.change_command(change_id)),
                        )
                        .await
                }
            }
        }
        .await;
        match result {
            Ok(value) => DispatchOutcome::Committed {
                target_id: entry_id,
                revision_id: value
                    .get("revision_id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                resource: "entry".to_string(),
            },
            Err(error) => match classify_write_error(&error) {
                WriteClass::Rejected(reason) => DispatchOutcome::Rejected { reason },
                WriteClass::Unconfirmed => DispatchOutcome::Unconfirmed,
            },
        }
    }

    async fn write_form_upsert(&self, change_id: &str, effect: &WorkEffect) -> DispatchOutcome {
        let mut payload = Value::Object(fields_object(effect));
        // Forgiving mapping from the model schema {name, columns} to the
        // stored definition shape {name, fields:[{name,type,required}]}.
        if let Some(object) = payload.as_object_mut() {
            if !object.contains_key("fields") {
                if let Some(columns) = object.remove("columns") {
                    object.insert("fields".to_string(), columns);
                }
            }
            if let Some(fields) = object.get_mut("fields").and_then(Value::as_array_mut) {
                for field in fields.iter_mut() {
                    if let Some(field_object) = field.as_object_mut() {
                        if let Some(field_type) = field_object.remove("field_type") {
                            field_object.entry("type".to_string()).or_insert(field_type);
                        }
                    }
                }
            }
        }
        let Some(name) = payload
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
        else {
            return DispatchOutcome::Rejected {
                reason: "form.upsert requires a form name".to_string(),
            };
        };
        let result: Result<DispatchOutcome> = async {
            match &self.target {
                SpaceTarget::Remote { .. } => {
                    let mut remote_payload = payload.clone();
                    if let Some(object) = remote_payload.as_object_mut() {
                        object.insert("run_id".to_string(), Value::String(self.run_id.clone()));
                    }
                    let (value, metadata) = http::execute_form_upsert_for_target(
                        &self.target,
                        serde_json::json!({"space_id": self.space_id()}),
                        remote_payload,
                    )
                    .await?;
                    let returned_name = value
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(&name)
                        .to_string();
                    let _ = change_id;
                    // Confirmation comes from the server receipt only: a
                    // no-op is not a confirmed change, and a response
                    // without receipt headers cannot be confirmed here.
                    Ok(match metadata {
                        Some(receipt) if receipt.applied => DispatchOutcome::Committed {
                            target_id: returned_name,
                            revision_id: receipt
                                .change_id
                                .or_else(|| Some(receipt.form_version.to_string())),
                            resource: "form".to_string(),
                        },
                        Some(_) => DispatchOutcome::Rejected {
                            reason: "form.upsert no-op: form unchanged".to_string(),
                        },
                        None => DispatchOutcome::Unconfirmed,
                    })
                }
                SpaceTarget::Core { .. } => {
                    let run_id = RunId::new(self.run_id.clone()).ok();
                    let outcome = self
                        .service()?
                        .upsert_form_result_with_actor_and_run_id(
                            self.space_id(),
                            &payload,
                            Some(WORK_AUTHOR),
                            None,
                            run_id,
                        )
                        .await?;
                    Ok(match outcome.change_id.clone() {
                        Some(change_id) => DispatchOutcome::Committed {
                            target_id: outcome.form_name.clone(),
                            revision_id: Some(change_id),
                            resource: "form".to_string(),
                        },
                        None => DispatchOutcome::Rejected {
                            reason: "form.upsert no-op: form unchanged".to_string(),
                        },
                    })
                }
            }
        }
        .await;
        match result {
            Ok(outcome) => outcome,
            Err(error) => match classify_write_error(&error) {
                WriteClass::Rejected(reason) => DispatchOutcome::Rejected { reason },
                WriteClass::Unconfirmed => DispatchOutcome::Unconfirmed,
            },
        }
    }

    async fn inspect_run_changes(&self, run_id: &str) -> Option<Vec<Value>> {
        let value = match &self.target {
            SpaceTarget::Remote { .. } => http::execute_for_target(
                &self.target,
                "run.inspect",
                serde_json::json!({
                    "space_id": self.space_id(),
                    "run_id": run_id,
                    "limit": 100,
                }),
                None,
            )
            .await
            .ok()?,
            SpaceTarget::Core { .. } => self
                .service()
                .ok()?
                .inspect_run(self.space_id(), run_id, Some(100), None)
                .await
                .ok()?,
        };
        value.get("changes").and_then(Value::as_array).cloned()
    }
}

#[async_trait]
impl WorkDispatch for TargetDispatch {
    async fn dispatch(
        &mut self,
        change_id: &str,
        effect: &WorkEffect,
        is_read: bool,
    ) -> DispatchOutcome {
        if is_read {
            DispatchOutcome::ReadOk(self.dispatch_read(effect).await)
        } else {
            self.dispatch_write(change_id, effect).await
        }
    }

    async fn reconcile(
        &mut self,
        run_id: &str,
        change_id: &str,
        effect: &WorkEffect,
    ) -> Option<(String, Option<String>, String)> {
        let changes = self.inspect_run_changes(run_id).await?;
        let resource = if effect.operation == "form.upsert" {
            "form"
        } else {
            "entry"
        };
        // run.inspect pages ChangeInspection records:
        // {change_id, change: ChangeDescriptor, targets: [{entry_id, ...}]}.
        let inspected_target = |change: &Value| -> Option<(String, Option<String>)> {
            let target = change
                .get("targets")
                .and_then(Value::as_array)
                .and_then(|targets| targets.first())?;
            let entry_id = target
                .get("entry_id")
                .or_else(|| target.get("id"))
                .and_then(Value::as_str)?
                .to_string();
            let revision_id = target
                .get("after_revision_id")
                .or_else(|| target.get("revision_id"))
                .and_then(Value::as_str)
                .map(str::to_string);
            Some((entry_id, revision_id))
        };
        for change in &changes {
            let record_change_id = change
                .get("change_id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if record_change_id == change_id {
                if let Some((target_id, revision_id)) = inspected_target(change) {
                    return Some((target_id, revision_id, resource.to_string()));
                }
                if let Some(target_id) = effect.target.clone() {
                    return Some((target_id, None, resource.to_string()));
                }
            }
        }
        // Fall back to a run-scoped target match for servers that minted
        // their own change id (older servers without change_id support).
        if let Some(expected_target) = effect.target.as_deref() {
            for change in &changes {
                let descriptor = change.get("change").unwrap_or(change);
                if descriptor
                    .get("run_id")
                    .and_then(Value::as_str)
                    .is_some_and(|value| value != run_id)
                {
                    continue;
                }
                if let Some((target_id, revision_id)) = inspected_target(change) {
                    if target_id == expected_target {
                        return Some((target_id, revision_id, resource.to_string()));
                    }
                }
            }
        }
        None
    }
}

// ---------------------------------------------------------------------------
// Host loop
// ---------------------------------------------------------------------------

struct HostRunResult {
    outcome: WorkOutcome,
    events: Vec<WorkEvent>,
    state: WorkState,
}

struct LoopContext<'a> {
    output: OutputMode,
    interactive: bool,
    catalog: &'a ToolCatalog,
}

fn print_progress(output: OutputMode, events: &[WorkEvent]) {
    if output != OutputMode::Plain {
        return;
    }
    for event in events {
        match &event.kind {
            WorkEventKind::AttemptStarted { operation, .. } => {
                eprintln!("{}", sanitize_terminal(operation));
            }
            WorkEventKind::AttemptFinished { status, .. } => {
                eprintln!("  {status}");
            }
            WorkEventKind::ChangeConfirmed { resource, id, .. } => {
                eprintln!("saved {resource} {id}");
            }
            WorkEventKind::QuestionOpened { .. } => {}
            WorkEventKind::QuestionRecorded { .. } => {}
            WorkEventKind::WorkFinished { .. } => {}
        }
    }
}

fn effects_vec(effects: &std::collections::VecDeque<WorkEffectOut>) -> Vec<WorkEffectOut> {
    effects.iter().cloned().collect()
}

fn apply_step(
    result: ugoite_konase::work_engine::WorkStepResult,
    events_all: &mut Vec<WorkEvent>,
    output: OutputMode,
) -> (
    WorkState,
    std::collections::VecDeque<WorkEffectOut>,
    Option<WorkOutcome>,
) {
    print_progress(output, &result.events);
    events_all.extend(result.events);
    let outcome = result.effects.iter().find_map(|effect| match effect {
        WorkEffectOut::Finish { outcome } => Some(outcome.clone()),
        _ => None,
    });
    (result.state, result.effects.into_iter().collect(), outcome)
}

fn tools_for(catalog: &ToolCatalog, names: &[String]) -> Vec<ToolDef> {
    names
        .iter()
        .filter_map(|name| {
            catalog.defs.get(name).cloned().or_else(|| {
                Some(ToolDef {
                    name: name.clone(),
                    description: format!("Operation {name}"),
                    parameters: serde_json::json!({
                        "type": "object",
                        "properties": {},
                        "additionalProperties": true,
                    }),
                })
            })
        })
        .collect()
}

async fn call_model_with_backoff<M: WorkModelHost>(
    model: &mut M,
    request: &WorkModelRequest,
) -> std::result::Result<ModelTurn, ModelFailure> {
    let mut retries = 0usize;
    loop {
        let outcome = tokio::select! {
            _ = tokio::signal::ctrl_c() => Err(ModelFailure::StopRequested),
            result = model.call_model(request) => result,
        };
        match outcome {
            Err(ModelFailure::RateLimited { message }) if retries < MAX_WORK_RATE_LIMIT_RETRIES => {
                retries += 1;
                let backoff = Duration::from_secs((1u64 << (retries - 1)).min(30));
                eprintln!(
                    "model provider rate limited ({message}); retrying in {backoff:?} (attempt {retries}/{MAX_WORK_RATE_LIMIT_RETRIES})"
                );
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => return Err(ModelFailure::StopRequested),
                    _ = tokio::time::sleep(backoff) => {}
                }
            }
            other => return other,
        }
    }
}

async fn drive_loop<M: WorkModelHost, D: WorkDispatch, S: SnapshotSink>(
    mut state: WorkState,
    initial_effects: Vec<WorkEffectOut>,
    model: &mut M,
    dispatch: &mut D,
    sink: &mut S,
    context: &LoopContext<'_>,
) -> HostRunResult {
    let mut events_all: Vec<WorkEvent> = Vec::new();
    let mut effects: std::collections::VecDeque<WorkEffectOut> =
        initial_effects.into_iter().collect();
    let mut last_outcome: Option<WorkOutcome> = None;

    loop {
        let Some(effect) = effects.pop_front() else {
            // No pending effect: a persisted pending question (resume)
            // re-enters the dialogue; anything else is terminal for this
            // invocation (waiting synthesized from state, or finished).
            if state.pending_question.is_some()
                && !state.write_unconfirmed
                && state.status != WorkStateStatus::Running
            {
                let question = state.pending_question.clone().expect("checked above");
                match handle_question(&mut state, question, sink, context, &mut events_all).await {
                    QuestionStep::Effects(new_effects) => {
                        effects = new_effects;
                        continue;
                    }
                    QuestionStep::Waiting(outcome) => {
                        return HostRunResult {
                            outcome,
                            events: events_all,
                            state,
                        };
                    }
                    QuestionStep::Finished(outcome) => {
                        return HostRunResult {
                            outcome,
                            events: events_all,
                            state,
                        };
                    }
                }
            }
            // Synthesize only for states that are genuinely terminal for
            // this invocation. A still-Running state with a question
            // answered but no persisted effect (legacy snapshot) must fail
            // loudly instead of reporting a fabricated success.
            let outcome = if let Some(outcome) = last_outcome.take() {
                outcome
            } else if state.status == WorkStateStatus::Finished
                || state.pending_question.is_some()
                || state.pending_write.is_some()
                || state.stopped
            {
                outcome_of(&state)
            } else {
                WorkOutcome {
                    schema_version: 1,
                    run_id: state.run_id.clone(),
                    status: WorkOutcomeStatus::Failed,
                    answer_text: Some(
                        "host_failure: work state is running with no pending effect; \
                         the snapshot predates persisted effects or was interrupted"
                            .to_string(),
                    ),
                    confirmed: state.confirmed.clone(),
                    pending: Vec::new(),
                    skipped: state.skipped.clone(),
                    unconfirmed: Vec::new(),
                    sources: Vec::new(),
                }
            };
            return HostRunResult {
                outcome,
                events: events_all,
                state,
            };
        };

        match effect {
            WorkEffectOut::Finish { outcome } => {
                let _ = sink.save(&state, &effects_vec(&effects), Some(&outcome));
                return HostRunResult {
                    outcome,
                    events: events_all,
                    state,
                };
            }
            WorkEffectOut::CallModel {
                request_id,
                messages,
                tools,
            } => {
                let request = WorkModelRequest {
                    request_id: request_id.clone(),
                    messages,
                    tools: tools_for(context.catalog, &tools),
                };
                let input = match call_model_with_backoff(model, &request).await {
                    Ok(turn) => WorkInput::ModelTurn {
                        request_id,
                        text: turn.text,
                        calls: turn.calls,
                    },
                    Err(ModelFailure::StopRequested) => WorkInput::StopRequested,
                    Err(ModelFailure::RateLimited { message }) => WorkInput::HostFailed {
                        kind: "rate_limited".to_string(),
                        message,
                    },
                    Err(ModelFailure::Failed { kind, message }) => {
                        WorkInput::HostFailed { kind, message }
                    }
                };
                let result = step(state, input);
                let (new_state, new_effects, outcome) =
                    apply_step(result, &mut events_all, context.output);
                state = new_state;
                effects = new_effects;
                if let Some(outcome) = &outcome {
                    last_outcome = Some(outcome.clone());
                }
                let _ = sink.save(&state, &effects_vec(&effects), last_outcome.as_ref());
            }
            WorkEffectOut::Dispatch {
                change_id,
                effect,
                is_read,
            } => {
                let outcome = dispatch.dispatch(&change_id, &effect, is_read).await;
                let (input, unconfirmed) = match outcome {
                    DispatchOutcome::ReadOk(value) => (
                        WorkInput::ReadResult {
                            request_id: change_id.clone(),
                            result: value,
                        },
                        false,
                    ),
                    DispatchOutcome::Committed {
                        target_id,
                        revision_id,
                        resource,
                    } => (
                        WorkInput::WriteCommitted {
                            change_id: change_id.clone(),
                            target_id,
                            revision_id,
                            resource,
                        },
                        false,
                    ),
                    DispatchOutcome::Rejected { reason } => (
                        WorkInput::WriteRejected {
                            change_id: change_id.clone(),
                            reason,
                        },
                        false,
                    ),
                    DispatchOutcome::Unconfirmed => (
                        WorkInput::WriteUnconfirmed {
                            change_id: change_id.clone(),
                        },
                        true,
                    ),
                };
                let result = step(state, input);
                let (new_state, new_effects, outcome) =
                    apply_step(result, &mut events_all, context.output);
                state = new_state;
                effects = new_effects;
                if let Some(outcome) = &outcome {
                    last_outcome = Some(outcome.clone());
                }
                let _ = sink.save(&state, &effects_vec(&effects), last_outcome.as_ref());
                if unconfirmed {
                    // Stop the loop: never retry this write in this
                    // invocation; `work resume` reconciles by run.
                    let outcome = last_outcome.take().unwrap_or_else(|| outcome_of(&state));
                    return HostRunResult {
                        outcome,
                        events: events_all,
                        state,
                    };
                }
            }
            WorkEffectOut::AskQuestion { question } => {
                match handle_question(&mut state, question, sink, context, &mut events_all).await {
                    QuestionStep::Effects(new_effects) => {
                        effects = new_effects;
                    }
                    QuestionStep::Waiting(outcome) => {
                        return HostRunResult {
                            outcome,
                            events: events_all,
                            state,
                        };
                    }
                    QuestionStep::Finished(outcome) => {
                        return HostRunResult {
                            outcome,
                            events: events_all,
                            state,
                        };
                    }
                }
            }
        }
    }
}

enum QuestionStep {
    Effects(std::collections::VecDeque<WorkEffectOut>),
    /// Non-interactive stdin: the question stays pending at its current
    /// revision; synthesize the Waiting outcome from state.
    Waiting(WorkOutcome),
    Finished(WorkOutcome),
}

async fn handle_question<S: SnapshotSink>(
    state: &mut WorkState,
    question: WorkQuestion,
    sink: &mut S,
    context: &LoopContext<'_>,
    events_all: &mut Vec<WorkEvent>,
) -> QuestionStep {
    if !context.interactive {
        let outcome = outcome_of(state);
        let _ = sink.save(state, &[], Some(&outcome));
        return QuestionStep::Waiting(outcome);
    }
    let mut question = question;
    loop {
        let parsed = match prompt_question(&question).await {
            PromptOutcome::Answered(parsed) => parsed,
            // Ctrl-C during the dialogue stops the run.
            PromptOutcome::Interrupted => {
                let result = step(state.clone(), WorkInput::StopRequested);
                let (new_state, effects, outcome) = apply_step(result, events_all, context.output);
                *state = new_state;
                let _ = sink.save(state, &effects_vec(&effects), outcome.as_ref());
                return match outcome {
                    Some(outcome) => QuestionStep::Finished(outcome),
                    None => QuestionStep::Effects(effects),
                };
            }
            // EOF maps to `later` when offered, otherwise stops the run.
            PromptOutcome::Eof => {
                if stdin_eof_for_question(&question) {
                    let response = question_response_for(&question, ParsedAnswer::Later);
                    let result = step(state.clone(), WorkInput::QuestionResponse(response));
                    if result.error.is_none() {
                        let (new_state, effects, outcome) =
                            apply_step(result, events_all, context.output);
                        *state = new_state;
                        let _ = sink.save(state, &effects_vec(&effects), outcome.as_ref());
                        return match outcome {
                            Some(outcome) => QuestionStep::Finished(outcome),
                            None => QuestionStep::Effects(effects),
                        };
                    }
                }
                let result = step(state.clone(), WorkInput::StopRequested);
                let (new_state, effects, outcome) = apply_step(result, events_all, context.output);
                *state = new_state;
                let _ = sink.save(state, &effects_vec(&effects), outcome.as_ref());
                return match outcome {
                    Some(outcome) => QuestionStep::Finished(outcome),
                    None => QuestionStep::Effects(effects),
                };
            }
        };
        let response = question_response_for(&question, parsed);
        let result = step(state.clone(), WorkInput::QuestionResponse(response));
        if let Some(error) = &result.error {
            eprintln!(
                "{} (revision {} — refresh and answer the latest question)",
                sanitize_terminal(error),
                question.revision
            );
            *state = result.state;
            match state.pending_question.clone() {
                Some(latest) => {
                    question = latest;
                    continue;
                }
                None => {
                    return QuestionStep::Waiting(outcome_of(state));
                }
            }
        }
        let (new_state, effects, outcome) = apply_step(result, events_all, context.output);
        *state = new_state;
        let _ = sink.save(state, &effects_vec(&effects), outcome.as_ref());
        return match outcome {
            Some(outcome) => QuestionStep::Finished(outcome),
            None => QuestionStep::Effects(effects),
        };
    }
}

fn stdin_eof_for_question(question: &WorkQuestion) -> bool {
    question.actions.contains(&QuestionAction::Later)
}

fn question_response_for(question: &WorkQuestion, parsed: ParsedAnswer) -> QuestionResponse {
    let (action, value) = match parsed {
        ParsedAnswer::Later => (QuestionAction::Later, None),
        ParsedAnswer::Skip => (QuestionAction::Skip, None),
        ParsedAnswer::Value(value) => (QuestionAction::Answer, Some(value)),
    };
    QuestionResponse {
        run_id: question.run_id.clone(),
        question_id: question.question_id.clone(),
        revision: question.revision,
        response_id: Uuid::new_v4().to_string(),
        action,
        value,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ParsedAnswer {
    Later,
    Skip,
    Value(WorkAnswerValue),
}

/// Parse one terminal answer line. `Err` carries a user-facing re-prompt
/// message. Pure function over the pending question (unit-tested).
pub(crate) fn parse_terminal_answer(
    question: &WorkQuestion,
    raw: &str,
) -> std::result::Result<ParsedAnswer, String> {
    let trimmed = raw.trim();
    if trimmed == ":later" {
        if question.actions.contains(&QuestionAction::Later) {
            return Ok(ParsedAnswer::Later);
        }
        return Err(":later is not offered by this question".to_string());
    }
    if trimmed == ":skip" {
        if question.actions.contains(&QuestionAction::Skip) {
            return Ok(ParsedAnswer::Skip);
        }
        return Err(":skip is not offered by this question".to_string());
    }
    // "\:..." escapes a literal leading colon (e.g. a text answer ":later").
    let text_answer = if let Some(escaped) = trimmed.strip_prefix("\\:") {
        format!(":{escaped}")
    } else {
        trimmed.to_string()
    };
    match question.kind {
        QuestionKind::Text => {
            if text_answer.trim().is_empty() {
                return Err("answer must not be empty".to_string());
            }
            Ok(ParsedAnswer::Value(WorkAnswerValue::Text(text_answer)))
        }
        QuestionKind::One => {
            let index: usize = text_answer
                .parse()
                .map_err(|_| format!("enter a number between 1 and {}", question.options.len()))?;
            let option = question
                .options
                .get(index.wrapping_sub(1))
                .filter(|_| index >= 1)
                .ok_or_else(|| {
                    format!("enter a number between 1 and {}", question.options.len())
                })?;
            Ok(ParsedAnswer::Value(WorkAnswerValue::Text(
                option.id.clone(),
            )))
        }
        QuestionKind::Many => {
            let mut ids = Vec::new();
            let mut seen = BTreeSet::new();
            for part in text_answer.split(',') {
                let part = part.trim();
                if part.is_empty() {
                    return Err("enter comma-separated option numbers".to_string());
                }
                let index: usize = part.parse().map_err(|_| {
                    format!("enter numbers between 1 and {}", question.options.len())
                })?;
                if index == 0 || index > question.options.len() {
                    return Err(format!(
                        "option number {index} is out of range 1..={}",
                        question.options.len()
                    ));
                }
                let id = question.options[index - 1].id.clone();
                if !seen.insert(id.clone()) {
                    return Err("duplicate option numbers are not allowed".to_string());
                }
                ids.push(id);
            }
            if ids.is_empty() {
                return Err("enter at least one option number".to_string());
            }
            Ok(ParsedAnswer::Value(WorkAnswerValue::Many(ids)))
        }
    }
}

fn render_question_prompt(question: &WorkQuestion) -> String {
    let mut out = format!("? {}\n", sanitize_terminal(&question.title));
    if !question.context.is_empty() {
        out.push_str(&format!(" {}\n", sanitize_terminal(&question.context)));
    }
    if !question.affected.is_empty() {
        let affected: Vec<String> = question
            .affected
            .iter()
            .map(|item| sanitize_terminal(item))
            .collect();
        out.push_str(&format!(" 対象 {}\n", affected.join(", ")));
    }
    for (index, option) in question.options.iter().enumerate() {
        out.push_str(&format!(
            " {}) {}",
            index + 1,
            sanitize_terminal(&option.label)
        ));
        if let Some(detail) = &option.detail {
            out.push_str(&format!(" {}", sanitize_terminal(detail)));
        }
        out.push('\n');
    }
    let hint = match question.kind {
        QuestionKind::One => "番号",
        QuestionKind::Many => "番号をカンマ区切りで入力",
        QuestionKind::Text => "回答",
    };
    out.push_str(&format!(" {hint} / :later あとで / :skip 見送る\n> "));
    out
}

enum PromptOutcome {
    Answered(ParsedAnswer),
    Interrupted,
    Eof,
}

/// Prompt until a valid answer line; invalid input re-prompts in place.
async fn prompt_question(question: &WorkQuestion) -> PromptOutcome {
    loop {
        eprint!("{}", render_question_prompt(question));
        let _ = std::io::stderr().flush();
        match read_dialogue_line().await {
            DialogueLine::Interrupted => return PromptOutcome::Interrupted,
            DialogueLine::Eof => return PromptOutcome::Eof,
            DialogueLine::Line(text) => match parse_terminal_answer(question, &text) {
                Ok(parsed) => return PromptOutcome::Answered(parsed),
                Err(error) => {
                    eprintln!("{}", sanitize_terminal(&error));
                }
            },
        }
    }
}

enum DialogueLine {
    Line(String),
    Eof,
    Interrupted,
}

async fn read_dialogue_line() -> DialogueLine {
    // std stdin (shared internal buffer) on a blocking thread; Ctrl-C wins
    // the select and the blocked read is abandoned with the process.
    let read = tokio::task::spawn_blocking(|| {
        let mut line = String::new();
        match std::io::stdin().read_line(&mut line) {
            Ok(0) => DialogueLine::Eof,
            Ok(_) => DialogueLine::Line(line),
            Err(_) => DialogueLine::Eof,
        }
    });
    tokio::select! {
        _ = tokio::signal::ctrl_c() => DialogueLine::Interrupted,
        result = read => match result {
            Ok(line) => line,
            Err(_) => DialogueLine::Eof,
        },
    }
}

// ---------------------------------------------------------------------------
// Start / resume / answer orchestration
// ---------------------------------------------------------------------------

fn exit_code_for(status: WorkOutcomeStatus) -> i32 {
    match status {
        WorkOutcomeStatus::Succeeded | WorkOutcomeStatus::Partial => 0,
        WorkOutcomeStatus::Waiting => 3,
        WorkOutcomeStatus::Unconfirmed => 4,
        WorkOutcomeStatus::Stopped => 130,
        WorkOutcomeStatus::Failed => 1,
    }
}

fn print_outcome(result: &HostRunResult, output: OutputMode) {
    let outcome = &result.outcome;
    match output {
        OutputMode::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(outcome).unwrap_or_default()
            );
        }
        OutputMode::EventsJsonl => {
            for event in &result.events {
                println!("{}", serde_json::to_string(event).unwrap_or_default());
            }
            let has_finished = result
                .events
                .iter()
                .any(|event| matches!(event.kind, WorkEventKind::WorkFinished { .. }));
            if !has_finished {
                let seq = result
                    .events
                    .last()
                    .map(|event| event.seq)
                    .unwrap_or(result.state.seq)
                    + 1;
                let event = WorkEvent {
                    seq,
                    run_id: outcome.run_id.clone(),
                    kind: WorkEventKind::WorkFinished {
                        outcome: outcome.clone(),
                    },
                };
                println!("{}", serde_json::to_string(&event).unwrap_or_default());
            }
        }
        OutputMode::Plain => {
            if let Some(answer) = &outcome.answer_text {
                if !answer.is_empty() {
                    println!("{}", sanitize_terminal(answer));
                }
            }
            println!(
                "Work {} 確定{}件 保留{}件",
                outcome.run_id,
                outcome.confirmed.len(),
                outcome.pending.len()
            );
            for confirmed in &outcome.confirmed {
                println!(
                    "  {} {} {} {}",
                    confirmed.change_id, confirmed.operation, confirmed.resource, confirmed.id
                );
            }
            for change_id in &outcome.unconfirmed {
                println!("  unconfirmed {change_id}");
            }
            println!("run: ugoite run show {}", outcome.run_id);
        }
    }
}

async fn run_start(
    request: StartRequest,
    explicit_config: Option<&Path>,
    context_override: Option<&str>,
) -> Result<i32> {
    validate_against_descriptor(&request.settings)?;
    let target = resolve_command_target(explicit_config, context_override, "work")?;
    let read_operations: BTreeSet<String> = WORK_MODEL_READ_OPERATIONS
        .iter()
        .map(|op| op.to_string())
        .collect();
    let (discovered_forms, form_fields) = fetch_form_summaries(&target, &request.forms).await;
    let mut permit_forms = request.forms.clone();
    if permit_forms.is_empty() {
        // General runs may create in any existing form; the engine rejects
        // form-named writes outside the permit set, so widen from the
        // target's actual forms.
        permit_forms = discovered_forms.iter().cloned().collect();
    }
    let catalog = build_catalog(discovered_forms, form_fields, &permit_forms);
    let run_id = Uuid::new_v4().to_string();
    let mut permit = WorkPermit {
        operations: request.operations.clone(),
        forms: permit_forms,
        read_operations,
        // The scoped entry path binds the permit to its verified target;
        // the prompt text below is context, not the enforcement.
        target_entry_id: request.target_entry_id.clone(),
        target_entry_version: None,
    };
    let prompt = match &request.target_entry_id {
        Some(entry_id) => format!(
            "Work on entry {entry_id} (the target entry; read it first with entry.get if available).\n\n{}",
            request.prompt
        ),
        None => request.prompt.clone(),
    };
    let started = step(
        WorkState::default(),
        WorkInput::Start {
            run_id: run_id.clone(),
            prompt,
            mode: request.interaction,
            permit: std::mem::take(&mut permit),
        },
    );
    if let Some(error) = &started.error {
        bail!("work start failed: {error}");
    }
    let dir = work_state_dir(explicit_config);
    let snapshot = WorkSnapshot {
        schema_version: 1,
        run_id: run_id.clone(),
        engine_state: started.state.clone(),
        pending_effects: started.effects.clone(),
        settings: request.settings.clone(),
        target_hint: TargetHint::from_target(&target, context_override),
        last_outcome: None,
    };
    let mut sink = FileSnapshotSink::new(dir, snapshot);
    sink.save(&started.state, &started.effects, None)?;
    let (base_url, api_key) = model_endpoint_config(&request.settings, explicit_config)?;
    let mut model = ResponsesModelHost::new(request.settings.clone(), base_url, api_key)?;
    let mut dispatch = TargetDispatch {
        target,
        run_id: run_id.clone(),
    };
    let context = LoopContext {
        output: request.output,
        interactive: std::io::stdin().is_terminal(),
        catalog: &catalog,
    };
    let result = drive_loop(
        started.state,
        started.effects,
        &mut model,
        &mut dispatch,
        &mut sink,
        &context,
    )
    .await;
    let code = exit_code_for(result.outcome.status);
    print_outcome(&result, request.output);
    Ok(code)
}

async fn run_resume(
    run_id: &str,
    explicit_config: Option<&Path>,
    context_override: Option<&str>,
    output: OutputMode,
) -> Result<i32> {
    let dir = work_state_dir(explicit_config);
    let snapshot = load_snapshot(&dir, run_id)?;
    let target = resolve_command_target(explicit_config, context_override, "work resume")?;
    check_target_hint(&snapshot.target_hint, &target, context_override)?;
    validate_against_descriptor(&snapshot.settings)?;
    let state = snapshot.engine_state.clone();
    let pending_effects = snapshot.pending_effects.clone();
    let (discovered_forms, form_fields) = fetch_form_summaries(&target, &state.permit.forms).await;
    let catalog = build_catalog(discovered_forms, form_fields, &state.permit.forms);
    let mut sink = FileSnapshotSink::new(dir, snapshot.clone());

    if state.status == WorkStateStatus::Finished && state.pending_question.is_none() {
        let outcome = snapshot
            .last_outcome
            .clone()
            .unwrap_or_else(|| outcome_of(&state));
        let result = HostRunResult {
            outcome,
            events: Vec::new(),
            state,
        };
        let code = exit_code_for(result.outcome.status);
        print_outcome(&result, output);
        return Ok(code);
    }

    let (base_url, api_key) = model_endpoint_config(&snapshot.settings, explicit_config)?;
    let mut model = ResponsesModelHost::new(snapshot.settings.clone(), base_url, api_key)?;
    let mut dispatch = TargetDispatch {
        target,
        run_id: run_id.to_string(),
    };
    let context = LoopContext {
        output,
        interactive: std::io::stdin().is_terminal(),
        catalog: &catalog,
    };

    // An unconfirmed (or crash-interrupted) frozen write reconciles first:
    // query the run's Changes and never redispatch blindly.
    if let Some(pending) = state.pending_write.clone() {
        match dispatch
            .reconcile(run_id, &pending.change_id, &pending.effect)
            .await
        {
            Some((target_id, revision_id, resource)) => {
                let result = step(
                    state,
                    WorkInput::WriteReconciled {
                        change_id: pending.change_id.clone(),
                        target_id,
                        revision_id,
                        resource,
                    },
                );
                if let Some(error) = &result.error {
                    bail!("work reconcile failed: {error}");
                }
                let (new_state, effects, outcome) = (
                    result.state.clone(),
                    result.effects.clone(),
                    result.effects.iter().find_map(|effect| match effect {
                        WorkEffectOut::Finish { outcome } => Some(outcome.clone()),
                        _ => None,
                    }),
                );
                sink.save(&new_state, &effects, outcome.as_ref())?;
                let result = drive_loop(
                    new_state,
                    effects,
                    &mut model,
                    &mut dispatch,
                    &mut sink,
                    &context,
                )
                .await;
                let code = exit_code_for(result.outcome.status);
                print_outcome(&result, output);
                return Ok(code);
            }
            None => {
                let outcome = outcome_of(&state);
                let result = HostRunResult {
                    outcome,
                    events: Vec::new(),
                    state,
                };
                let code = exit_code_for(result.outcome.status);
                print_outcome(&result, output);
                return Ok(code);
            }
        }
    }

    let result = drive_loop(
        state,
        pending_effects,
        &mut model,
        &mut dispatch,
        &mut sink,
        &context,
    )
    .await;
    let code = exit_code_for(result.outcome.status);
    print_outcome(&result, output);
    Ok(code)
}

fn check_target_hint(
    hint: &TargetHint,
    target: &SpaceTarget,
    context_override: Option<&str>,
) -> Result<()> {
    let resolved_space = match target {
        SpaceTarget::Core { space_id, .. } => space_id.as_str(),
        SpaceTarget::Remote { space_uid, .. } => space_uid.as_str(),
    };
    if let (Some(recorded), Some(_)) = (hint.space_uid.as_deref(), hint.space_id()) {
        if recorded != resolved_space {
            bail!(
                "persisted Work run belongs to Space {recorded} but the selected context resolves to {resolved_space}; pass the recorded --context or switch contexts"
            );
        }
    }
    if let (Some(recorded), Some(selected)) = (hint.context.as_deref(), context_override) {
        if recorded != selected {
            bail!(
                "persisted Work run was started under context {recorded:?}; resume it with --context {recorded} (got {selected:?})"
            );
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn run_answer(
    run_id: &str,
    question_id: &str,
    revision: u64,
    response_id: Option<&str>,
    value_json: Option<&str>,
    action: Option<AnswerActionArg>,
    explicit_config: Option<&Path>,
    output: OutputMode,
) -> Result<i32> {
    let dir = work_state_dir(explicit_config);
    apply_answer(
        &dir,
        run_id,
        question_id,
        revision,
        response_id,
        value_json,
        action,
        output,
    )
}

#[allow(clippy::too_many_arguments)]
fn apply_answer(
    dir: &Path,
    run_id: &str,
    question_id: &str,
    revision: u64,
    response_id: Option<&str>,
    value_json: Option<&str>,
    action: Option<AnswerActionArg>,
    output: OutputMode,
) -> Result<i32> {
    let mut snapshot = load_snapshot(dir, run_id)?;
    let state = snapshot.engine_state.clone();
    let Some(question) = state.pending_question.clone() else {
        bail!("run {run_id} has no pending question");
    };
    if question.question_id != question_id {
        bail!(
            "run {run_id} is waiting on question {} (revision {}), not {question_id}",
            question.question_id,
            question.revision
        );
    }
    let (action, value) = match (action, value_json) {
        (Some(action), None) => (QuestionAction::from(action), None),
        (None, Some(raw)) => (
            QuestionAction::Answer,
            Some(parse_value_json(question.kind, raw)?),
        ),
        _ => bail!("exactly one of --value-json or --action is required"),
    };
    let response = QuestionResponse {
        run_id: run_id.to_string(),
        question_id: question_id.to_string(),
        revision,
        response_id: response_id
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string()),
        action,
        value,
    };
    let result = step(state, WorkInput::QuestionResponse(response));
    snapshot.engine_state = result.state.clone();
    if let Some(error) = &result.error {
        save_snapshot(dir, &snapshot)?;
        match output {
            OutputMode::Json => {
                eprintln!("{}", serde_json::json!({"ok": false, "error": error}));
            }
            _ => eprintln!("{error}"),
        }
        return Ok(1);
    }
    let decision = result
        .events
        .iter()
        .find_map(|event| match &event.kind {
            WorkEventKind::QuestionRecorded { decision, .. } => Some(decision.clone()),
            _ => None,
        })
        .or_else(|| result.state.question_current.clone());
    let outcome = result.effects.iter().find_map(|effect| match effect {
        WorkEffectOut::Finish { outcome } => Some(outcome.clone()),
        _ => None,
    });
    snapshot.last_outcome = outcome.clone().or(snapshot.last_outcome.clone());
    // The step's effects (typically the next CallModel carrying the answer
    // tool result) must survive into `work resume`.
    snapshot.pending_effects = result.effects.clone();
    save_snapshot(dir, &snapshot)?;
    match (output, &decision) {
        (OutputMode::Json, Some(decision)) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "questionId": question_id,
                    "revision": decision.revision,
                    "state": serde_json::to_value(decision.state).unwrap_or(Value::Null),
                    "value": decision.value.as_ref().map(|value| serde_json::to_value(value).unwrap_or(Value::Null)),
                }))
                .unwrap_or_default()
            );
        }
        (_, Some(decision)) => {
            let state_name = match decision.state {
                ugoite_domain::work::QuestionState::Answered => "answered",
                ugoite_domain::work::QuestionState::Awaiting => "awaiting",
                ugoite_domain::work::QuestionState::Skipped => "skipped",
            };
            println!(
                "question {question_id} revision {} state {state_name}",
                decision.revision
            );
        }
        _ => {
            println!("question {question_id} recorded");
        }
    }
    // A stopped run that records an answer still reports as stopped; the
    // recorded decision above is informational, not a success.
    Ok(if result.state.stopped { 130 } else { 0 })
}

fn parse_value_json(kind: QuestionKind, raw: &str) -> Result<WorkAnswerValue> {
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|error| UsageError(format!("--value-json is not valid JSON: {error}")))?;
    match (kind, parsed) {
        (QuestionKind::Text, Value::String(text)) => Ok(WorkAnswerValue::Text(text)),
        (QuestionKind::One, Value::String(id)) => Ok(WorkAnswerValue::Text(id)),
        (QuestionKind::Many, Value::Array(items)) => {
            let mut ids = Vec::new();
            for item in items {
                match item {
                    Value::String(id) => ids.push(id),
                    _ => {
                        return Err(UsageError(
                            "--value-json for a many-choice question must be an array of strings"
                                .to_string(),
                        )
                        .into())
                    }
                }
            }
            Ok(WorkAnswerValue::Many(ids))
        }
        (QuestionKind::Many, _) => Err(UsageError(
            "--value-json for a many-choice question must be an array of strings".to_string(),
        )
        .into()),
        (_, _) => Err(UsageError(format!(
            "--value-json does not match the {kind:?} question kind"
        ))
        .into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use ugoite_domain::work::QuestionState;

    struct FakeModel {
        turns: VecDeque<std::result::Result<ModelTurn, ModelFailure>>,
        calls: usize,
        requests: Vec<WorkModelRequest>,
    }

    #[async_trait]
    impl WorkModelHost for FakeModel {
        async fn call_model(
            &mut self,
            request: &WorkModelRequest,
        ) -> std::result::Result<ModelTurn, ModelFailure> {
            self.calls += 1;
            self.requests.push(request.clone());
            self.turns.pop_front().expect("scripted model turn")
        }
    }

    struct FakeDispatch {
        outcomes: VecDeque<DispatchOutcome>,
        reconciled: Option<(String, Option<String>, String)>,
    }

    #[async_trait]
    impl WorkDispatch for FakeDispatch {
        async fn dispatch(
            &mut self,
            _change_id: &str,
            _effect: &WorkEffect,
            _is_read: bool,
        ) -> DispatchOutcome {
            self.outcomes
                .pop_front()
                .expect("scripted dispatch outcome")
        }

        async fn reconcile(
            &mut self,
            _run_id: &str,
            _change_id: &str,
            _effect: &WorkEffect,
        ) -> Option<(String, Option<String>, String)> {
            self.reconciled.clone()
        }
    }

    fn start(dialogue: DialogueMode) -> (WorkState, Vec<WorkEffectOut>) {
        let permit = WorkPermit {
            operations: ["entry.create".to_string()].into_iter().collect(),
            forms: ["Note".to_string()].into_iter().collect(),
            read_operations: WORK_MODEL_READ_OPERATIONS
                .iter()
                .map(|op| op.to_string())
                .collect(),
            ..WorkPermit::default()
        };
        let result = step(
            WorkState::default(),
            WorkInput::Start {
                run_id: "run-test".to_string(),
                prompt: "make a note".to_string(),
                mode: dialogue,
                permit,
            },
        );
        assert!(result.error.is_none(), "{:?}", result.error);
        (result.state, result.effects)
    }

    fn call(id: &str, name: &str, arguments: Value) -> WorkModelCall {
        WorkModelCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments,
        }
    }

    fn catalog() -> ToolCatalog {
        build_catalog(
            vec!["Note".to_string()],
            BTreeMap::from([(
                "Note".to_string(),
                vec![("title".to_string(), "string".to_string())],
            )]),
            &["Note".to_string()].into_iter().collect(),
        )
    }

    fn question() -> WorkQuestion {
        WorkQuestion {
            run_id: "run-test".to_string(),
            question_id: "q1".to_string(),
            revision: 1,
            target_id: "entry-1".to_string(),
            reason: ugoite_domain::work::QuestionReason::Intent,
            kind: QuestionKind::Text,
            title: "Which title?".to_string(),
            context: "ctx".to_string(),
            affected: vec![],
            label: None,
            placeholder: None,
            max_length: None,
            options: vec![],
            actions: vec![
                QuestionAction::Answer,
                QuestionAction::Later,
                QuestionAction::Skip,
            ],
        }
    }

    #[tokio::test]
    async fn non_interactive_question_waits_with_revision_unchanged() {
        let (state, effects) = start(DialogueMode::Clarify);
        let catalog = catalog();
        let context = LoopContext {
            output: OutputMode::Json,
            interactive: false,
            catalog: &catalog,
        };
        let mut model = FakeModel {
            turns: VecDeque::from([
                Ok(ModelTurn {
                    text: String::new(),
                    calls: vec![call(
                        "c1",
                        "entry.create",
                        serde_json::json!({"form": "Note", "values": {"title": "x"}}),
                    )],
                }),
                Ok(ModelTurn {
                    text: String::new(),
                    calls: vec![call(
                        "c2",
                        "ask_question",
                        serde_json::json!({
                            "questionId": "q1",
                            "targetId": "entry-1",
                            "reason": "intent",
                            "kind": "text",
                            "title": "Which title?",
                            "actions": ["answer", "later", "skip"]
                        }),
                    )],
                }),
                Ok(ModelTurn {
                    text: "should not be called".to_string(),
                    calls: vec![],
                }),
            ]),
            calls: 0,
            requests: Vec::new(),
        };
        let mut dispatch = FakeDispatch {
            outcomes: VecDeque::from([DispatchOutcome::Committed {
                target_id: "entry-1".to_string(),
                revision_id: Some("rev-1".to_string()),
                resource: "entry".to_string(),
            }]),
            reconciled: None,
        };
        let mut sink = MemorySnapshotSink { saved: Vec::new() };
        let result = drive_loop(
            state,
            effects,
            &mut model,
            &mut dispatch,
            &mut sink,
            &context,
        )
        .await;
        assert_eq!(result.outcome.status, WorkOutcomeStatus::Waiting);
        assert_eq!(exit_code_for(result.outcome.status), 3);
        assert_eq!(result.outcome.confirmed.len(), 1);
        assert_eq!(result.outcome.pending.len(), 1);
        assert_eq!(result.outcome.pending[0].revision, 1);
        assert_eq!(result.state.pending_question.as_ref().unwrap().revision, 1);
        assert_eq!(model.calls, 2, "loop must stop at the question");
    }

    #[tokio::test]
    async fn later_then_answer_resumes_and_finishes() {
        let (state, effects) = start(DialogueMode::Clarify);
        let catalog = catalog();
        let context = LoopContext {
            output: OutputMode::Json,
            interactive: false,
            catalog: &catalog,
        };
        // Drive to the pending question.
        let mut model = FakeModel {
            turns: VecDeque::from([Ok(ModelTurn {
                text: String::new(),
                calls: vec![call(
                    "c1",
                    "ask_question",
                    serde_json::json!({
                        "questionId": "q1",
                        "kind": "text",
                        "title": "Which title?",
                        "actions": ["answer", "later", "skip"]
                    }),
                )],
            })]),
            calls: 0,
            requests: Vec::new(),
        };
        let mut dispatch = FakeDispatch {
            outcomes: VecDeque::new(),
            reconciled: None,
        };
        let mut sink = MemorySnapshotSink { saved: Vec::new() };
        let result = drive_loop(
            state,
            effects,
            &mut model,
            &mut dispatch,
            &mut sink,
            &context,
        )
        .await;
        assert_eq!(result.outcome.status, WorkOutcomeStatus::Waiting);

        // Persist the waiting run exactly as the host loop would, then go
        // through the real `work answer` persistence path (twice: later,
        // then answer) and a fresh-host resume seeded from the snapshot's
        // pending effects — the regression this guards.
        let dir = std::env::temp_dir().join(format!(
            "ugoite-work-answer-test-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        let snapshot = WorkSnapshot {
            schema_version: 1,
            run_id: "run-test".to_string(),
            engine_state: result.state.clone(),
            pending_effects: Vec::new(),
            settings: ModelSettings {
                endpoint_id: "personal".to_string(),
                model_id: "gpt-4o-mini".to_string(),
                effort: None,
                max_output_tokens: None,
            },
            target_hint: TargetHint {
                context: None,
                connection: None,
                space_uid: Some("space-1".to_string()),
                core_root: None,
            },
            last_outcome: Some(result.outcome.clone()),
        };
        save_snapshot(&dir, &snapshot).unwrap();

        // `:later` at revision 1 bumps to revision 2 and waits again.
        let code = apply_answer(
            &dir,
            "run-test",
            "q1",
            1,
            Some("r1"),
            None,
            Some(AnswerActionArg::Later),
            OutputMode::Json,
        )
        .unwrap();
        assert_eq!(code, 0);
        let mut loaded = load_snapshot(&dir, "run-test").unwrap();
        assert_eq!(
            loaded
                .engine_state
                .pending_question
                .as_ref()
                .unwrap()
                .revision,
            2
        );

        // Resume on the later-waiting state (empty effects) stays waiting
        // at revision 2 rather than fabricating success.
        let resumed = drive_loop(
            loaded.engine_state.clone(),
            loaded.pending_effects.clone(),
            &mut model,
            &mut dispatch,
            &mut sink,
            &context,
        )
        .await;
        assert_eq!(resumed.outcome.status, WorkOutcomeStatus::Waiting);
        assert_eq!(resumed.outcome.pending[0].revision, 2);

        // Answer at the latest revision through the CLI path; the snapshot
        // must now carry the unconsumed CallModel effect whose messages
        // contain the answer tool result.
        let code = apply_answer(
            &dir,
            "run-test",
            "q1",
            2,
            Some("r2"),
            Some("\"Chosen\""),
            None,
            OutputMode::Json,
        )
        .unwrap();
        assert_eq!(code, 0);
        loaded = load_snapshot(&dir, "run-test").unwrap();
        assert!(loaded.engine_state.pending_question.is_none());
        assert_eq!(loaded.pending_effects.len(), 1);
        let WorkEffectOut::CallModel { messages, .. } = &loaded.pending_effects[0] else {
            panic!(
                "expected persisted CallModel effect, got {:?}",
                loaded.pending_effects
            );
        };
        assert!(
            messages
                .iter()
                .any(|m| m.role == "tool" && m.content.contains("Chosen")),
            "persisted CallModel must carry the answer tool result: {messages:?}"
        );

        // Fresh host resume: seed from persisted pending effects; the model
        // must actually be called with the answer and finish the run.
        let mut model = FakeModel {
            turns: VecDeque::from([Ok(ModelTurn {
                text: "done".to_string(),
                calls: vec![],
            })]),
            calls: 0,
            requests: Vec::new(),
        };
        let finished = drive_loop(
            loaded.engine_state.clone(),
            loaded.pending_effects.clone(),
            &mut model,
            &mut dispatch,
            &mut sink,
            &context,
        )
        .await;
        assert_eq!(finished.outcome.status, WorkOutcomeStatus::Succeeded);
        assert_eq!(finished.outcome.answer_text.as_deref(), Some("done"));
        assert_eq!(model.calls, 1, "resume must call the model with the answer");
        assert!(
            model.requests[0]
                .messages
                .iter()
                .any(|m| m.role == "tool" && m.content.contains("Chosen")),
            "model request must include the answer tool result"
        );
        assert_eq!(
            finished.state.question_current.as_ref().unwrap().state,
            QuestionState::Answered
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unconfirmed_write_stops_loop_without_retry() {
        let (state, effects) = start(DialogueMode::Off);
        let catalog = catalog();
        let context = LoopContext {
            output: OutputMode::Json,
            interactive: false,
            catalog: &catalog,
        };
        let mut model = FakeModel {
            turns: VecDeque::from([
                Ok(ModelTurn {
                    text: String::new(),
                    calls: vec![call(
                        "c1",
                        "entry.create",
                        serde_json::json!({"form": "Note", "values": {"title": "x"}}),
                    )],
                }),
                Ok(ModelTurn {
                    text: "must not be asked".to_string(),
                    calls: vec![],
                }),
            ]),
            calls: 0,
            requests: Vec::new(),
        };
        let mut dispatch = FakeDispatch {
            outcomes: VecDeque::from([DispatchOutcome::Unconfirmed]),
            reconciled: None,
        };
        let mut sink = MemorySnapshotSink { saved: Vec::new() };
        let result = drive_loop(
            state,
            effects,
            &mut model,
            &mut dispatch,
            &mut sink,
            &context,
        )
        .await;
        assert_eq!(result.outcome.status, WorkOutcomeStatus::Unconfirmed);
        assert_eq!(exit_code_for(result.outcome.status), 4);
        assert_eq!(result.outcome.unconfirmed.len(), 1);
        assert_eq!(model.calls, 1, "no further model call after unconfirmed");
        assert!(result.state.write_unconfirmed);
    }

    #[test]
    fn terminal_sanitize_replaces_controls_and_bidi() {
        assert_eq!(
            sanitize_terminal("a\u{0}b\u{1f}c\u{7f}d\u{85}e\u{202e}f\u{2066}g"),
            "a b c d e f g"
        );
        assert_eq!(sanitize_terminal("plain text"), "plain text");
    }

    #[test]
    fn terminal_parse_handles_numbers_actions_and_escapes() {
        let mut q = question();
        q.kind = QuestionKind::One;
        q.options = vec![
            ugoite_domain::work::QuestionOption {
                id: "a".to_string(),
                label: "A".to_string(),
                detail: None,
            },
            ugoite_domain::work::QuestionOption {
                id: "b".to_string(),
                label: "B".to_string(),
                detail: None,
            },
        ];
        assert_eq!(
            parse_terminal_answer(&q, "2").unwrap(),
            ParsedAnswer::Value(WorkAnswerValue::Text("b".to_string()))
        );
        assert!(parse_terminal_answer(&q, "3").is_err());
        assert!(parse_terminal_answer(&q, "0").is_err());
        assert_eq!(
            parse_terminal_answer(&q, ":later").unwrap(),
            ParsedAnswer::Later
        );
        assert_eq!(
            parse_terminal_answer(&q, ":skip").unwrap(),
            ParsedAnswer::Skip
        );

        q.kind = QuestionKind::Many;
        assert_eq!(
            parse_terminal_answer(&q, "1, 2").unwrap(),
            ParsedAnswer::Value(WorkAnswerValue::Many(vec![
                "a".to_string(),
                "b".to_string()
            ]))
        );
        assert!(
            parse_terminal_answer(&q, "1,1").is_err(),
            "duplicates rejected"
        );

        let text_q = question();
        assert_eq!(
            parse_terminal_answer(&text_q, "\\:later").unwrap(),
            ParsedAnswer::Value(WorkAnswerValue::Text(":later".to_string()))
        );
        assert_eq!(
            parse_terminal_answer(&text_q, "hello").unwrap(),
            ParsedAnswer::Value(WorkAnswerValue::Text("hello".to_string()))
        );
    }

    #[test]
    fn value_json_matches_question_kind() {
        assert_eq!(
            parse_value_json(QuestionKind::Text, "\"hi\"").unwrap(),
            WorkAnswerValue::Text("hi".to_string())
        );
        assert_eq!(
            parse_value_json(QuestionKind::One, "\"b\"").unwrap(),
            WorkAnswerValue::Text("b".to_string())
        );
        assert_eq!(
            parse_value_json(QuestionKind::Many, "[\"a\",\"b\"]").unwrap(),
            WorkAnswerValue::Many(vec!["a".to_string(), "b".to_string()])
        );
        assert!(parse_value_json(QuestionKind::Text, "[\"a\"]").is_err());
        assert!(parse_value_json(QuestionKind::Many, "\"a\"").is_err());
    }

    #[test]
    fn arguments_object_rejects_duplicate_keys() {
        assert!(parse_arguments_object(r#"{"a":1,"a":2}"#).is_err());
        assert!(parse_arguments_object(r#"{"a":1}"#).is_ok());
        assert!(parse_arguments_object("[1,2]").is_err());
        assert!(parse_arguments_object("").is_ok());
    }

    #[test]
    fn descriptor_validation_rejects_unsupported_effort_before_send() {
        let settings = ModelSettings {
            endpoint_id: "personal".to_string(),
            model_id: "gpt-4.1".to_string(),
            effort: Some("high".to_string()),
            max_output_tokens: None,
        };
        assert!(validate_against_descriptor(&settings).is_err());
        let ok = ModelSettings {
            model_id: "gpt-5.5".to_string(),
            effort: Some("off".to_string()),
            max_output_tokens: Some(128000),
            ..settings.clone()
        };
        assert!(validate_against_descriptor(&ok).is_ok());
        let too_big = ModelSettings {
            max_output_tokens: Some(999999),
            ..ok
        };
        assert!(validate_against_descriptor(&too_big).is_err());
    }

    #[test]
    fn snapshot_roundtrips_in_tempdir() {
        let dir = std::env::temp_dir().join(format!(
            "ugoite-work-test-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        let (state, _) = start(DialogueMode::Clarify);
        let snapshot = WorkSnapshot {
            schema_version: 1,
            run_id: state.run_id.clone(),
            engine_state: state,
            pending_effects: Vec::new(),
            settings: ModelSettings {
                endpoint_id: "personal".to_string(),
                model_id: "gpt-4o-mini".to_string(),
                effort: None,
                max_output_tokens: None,
            },
            target_hint: TargetHint {
                context: Some("work".to_string()),
                connection: None,
                space_uid: Some("space-1".to_string()),
                core_root: None,
            },
            last_outcome: None,
        };
        save_snapshot(&dir, &snapshot).unwrap();
        let loaded = load_snapshot(&dir, "run-test").unwrap();
        assert_eq!(loaded.run_id, snapshot.run_id);
        assert_eq!(loaded.engine_state, snapshot.engine_state);
        assert_eq!(loaded.settings, snapshot.settings);
        assert_eq!(loaded.target_hint, snapshot.target_hint);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(snapshot_path(&dir, "run-test"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn transcript_accumulates_provider_items_across_turns() {
        fn msg(role: &str, content: &str, tool_call_id: Option<&str>) -> WorkMessage {
            WorkMessage {
                role: role.to_string(),
                content: content.to_string(),
                tool_call_id: tool_call_id.map(str::to_string),
            }
        }
        fn fc(call_id: &str) -> Value {
            serde_json::json!({
                "type": "function_call",
                "call_id": call_id,
                "name": "entry.create",
                "arguments": "{}",
            })
        }
        // Simulate the adapter's commit protocol: stage new engine messages,
        // send, then append staged items + raw provider output verbatim.
        let mut items: Vec<Value> = Vec::new();
        let mut sent = 0usize;
        let mut commit = |messages: &[WorkMessage], output: Vec<Value>| {
            let staged = transcript_items(messages, sent);
            // A rate-limit retry with the same sent count restages identically.
            assert_eq!(staged, transcript_items(messages, sent));
            items.extend(staged);
            items.extend(output);
            sent = messages.len();
        };

        let m1 = vec![msg("system", "sys", None), msg("user", "go", None)];
        commit(&m1, vec![fc("c1")]);

        let mut m2 = m1.clone();
        m2.push(msg("assistant", "", Some("c1")));
        m2.push(msg("tool", "{\"status\":\"committed\"}", Some("c1")));
        commit(&m2, vec![fc("c2")]);

        let mut m3 = m2.clone();
        m3.push(msg("assistant", "", Some("c2")));
        m3.push(msg("tool", "{\"status\":\"committed\"}", Some("c2")));
        commit(&m3, vec![]);

        let sequence: Vec<String> = items
            .iter()
            .map(|item| {
                item.get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        item.get("role")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string()
                    })
            })
            .collect();
        assert_eq!(
            sequence,
            vec![
                "system",
                "user",
                "function_call",
                "function_call_output",
                "function_call",
                "function_call_output",
            ],
            "earlier function_call items must survive into later turns: {items:?}"
        );
        assert_eq!(items[2]["call_id"], "c1");
        assert_eq!(items[4]["call_id"], "c2");

        // Text-only assistant messages (no tool call) are appended as-is.
        let mut m4 = m3.clone();
        m4.push(msg("assistant", "working on it", None));
        assert_eq!(
            transcript_items(&m4, sent),
            vec![serde_json::json!({"role": "assistant", "content": "working on it"})]
        );
    }

    #[test]
    fn work_state_dir_honors_env_override() {
        let dir = std::env::temp_dir().join(format!("ugoite-work-state-env-{}", Uuid::new_v4()));
        std::env::set_var("UGOITE_WORK_STATE_DIR", &dir);
        assert_eq!(work_state_dir(None), dir);
        std::env::remove_var("UGOITE_WORK_STATE_DIR");
    }
}
