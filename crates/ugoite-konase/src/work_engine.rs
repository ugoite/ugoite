//! Sans-IO Work engine: a deterministic `step(state, input)` transition.
//!
//! The host executes the returned effects (model calls, operation dispatch,
//! questions) and feeds results back as inputs. There are deliberately no
//! turn, call, or write caps anywhere in this transition: progress is bounded
//! only by host stop/failure signals and model behavior. Counters in state
//! are diagnostics and deterministic-id sources, never limits.
//!
//! Provenance ownership: this engine never fabricates actor identity.
//! [`ConfirmedChangeRef::actor_kind`]/[`ConfirmedChangeRef::actor_id`] are
//! left empty and `requested_by` is `None` here; the host enriches the
//! outcome from the authoritative receipt when it renders it.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
#[cfg(test)]
use ugoite_domain::work::WorkAnswerValue;
use ugoite_domain::work::{
    apply_question_response, decide_question, ConfirmedChangeRef, DialogueMode, PendingQuestionRef,
    QuestionAction, QuestionDecision, QuestionGate, QuestionKind, QuestionOption, QuestionReason,
    QuestionResponse, QuestionState, WorkEffect, WorkEvent, WorkEventKind, WorkOutcome,
    WorkOutcomeStatus, WorkQuestion,
};

/// Serializable engine state, advanced only through [`step`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkState {
    pub schema_version: u32,
    pub run_id: String,
    pub seq: u64,
    pub status: WorkStateStatus,
    pub dialogue_mode: DialogueMode,
    pub permit: WorkPermit,
    pub stopped: bool,
    pub messages: Vec<WorkMessage>,
    pub last_request_id: Option<String>,
    pub seen_call_ids: BTreeSet<String>,
    pub pending_write: Option<FrozenWrite>,
    pub pending_question: Option<WorkQuestion>,
    pub question_seen: Vec<(QuestionResponse, QuestionDecision)>,
    pub question_current: Option<QuestionDecision>,
    pub confirmed: Vec<ConfirmedChangeRef>,
    pub skipped: Vec<PendingQuestionRef>,
    pub attempt_count: u64,
    // Engine bookkeeping (diagnostics / correlation, never caps).
    pub model_request_count: u64,
    pub operation_count: u64,
    pub last_read_request_id: Option<String>,
    pub last_read_call_id: Option<String>,
    pub write_unconfirmed: bool,
    pub pending_question_call_id: Option<String>,
    /// Terminal outcome recorded by `finish` so `outcome_of` can reproduce
    /// it after persistence. `None` until the run finishes (or for legacy
    /// snapshots written before this field existed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_status: Option<WorkOutcomeStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_text: Option<String>,
}

impl Default for WorkState {
    fn default() -> Self {
        Self {
            schema_version: crate::WORK_PROTOCOL_VERSION,
            run_id: String::new(),
            seq: 0,
            status: WorkStateStatus::Running,
            dialogue_mode: DialogueMode::Off,
            permit: WorkPermit::default(),
            stopped: false,
            messages: Vec::new(),
            last_request_id: None,
            seen_call_ids: BTreeSet::new(),
            pending_write: None,
            pending_question: None,
            question_seen: Vec::new(),
            question_current: None,
            confirmed: Vec::new(),
            skipped: Vec::new(),
            attempt_count: 0,
            model_request_count: 0,
            operation_count: 0,
            last_read_request_id: None,
            last_read_call_id: None,
            write_unconfirmed: false,
            pending_question_call_id: None,
            terminal_status: None,
            terminal_text: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkStateStatus {
    Running,
    WaitingForQuestion,
    Finished,
}

#[derive(Debug, Clone, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkPermit {
    #[serde(default)]
    pub operations: BTreeSet<String>,
    #[serde(default)]
    pub forms: BTreeSet<String>,
    #[serde(default)]
    pub read_operations: BTreeSet<String>,
    /// Entry this run is scoped to, verified against the Space canonical
    /// state by the host before the run starts. When set, entry updates
    /// must target exactly this entry (and version, when also set), and
    /// entry creation is not permitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_entry_id: Option<String>,
    /// Expected entry version for the scoped entry update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_entry_version: Option<i64>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenWrite {
    pub change_id: String,
    pub effect: WorkEffect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkModelCall {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "data",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorkInput {
    Start {
        run_id: String,
        prompt: String,
        mode: DialogueMode,
        permit: WorkPermit,
    },
    ModelTurn {
        request_id: String,
        text: String,
        calls: Vec<WorkModelCall>,
    },
    ReadResult {
        request_id: String,
        result: Value,
    },
    WriteCommitted {
        change_id: String,
        target_id: String,
        #[serde(default)]
        revision_id: Option<String>,
        resource: String,
    },
    WriteRejected {
        change_id: String,
        reason: String,
    },
    WriteUnconfirmed {
        change_id: String,
    },
    WriteReconciled {
        change_id: String,
        target_id: String,
        #[serde(default)]
        revision_id: Option<String>,
        resource: String,
    },
    QuestionResponse(QuestionResponse),
    StopRequested,
    HostFailed {
        kind: String,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorkEffectOut {
    CallModel {
        request_id: String,
        messages: Vec<WorkMessage>,
        tools: Vec<String>,
    },
    Dispatch {
        change_id: String,
        effect: WorkEffect,
        is_read: bool,
    },
    AskQuestion {
        question: WorkQuestion,
    },
    Finish {
        outcome: WorkOutcome,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkStepResult {
    pub state: WorkState,
    #[serde(default)]
    pub effects: Vec<WorkEffectOut>,
    #[serde(default)]
    pub events: Vec<WorkEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl WorkStepResult {
    fn ok(state: WorkState, effects: Vec<WorkEffectOut>, events: Vec<WorkEvent>) -> Self {
        Self {
            state,
            effects,
            events,
            error: None,
        }
    }
    fn err(state: WorkState, error: impl Into<String>) -> Self {
        Self {
            state,
            effects: Vec::new(),
            events: Vec::new(),
            error: Some(error.into()),
        }
    }
}

fn push_event(state: &mut WorkState, events: &mut Vec<WorkEvent>, kind: WorkEventKind) {
    state.seq += 1;
    events.push(WorkEvent {
        seq: state.seq,
        run_id: state.run_id.clone(),
        kind,
    });
}

fn tool_names(state: &WorkState) -> Vec<String> {
    let mut tools: BTreeSet<String> = state.permit.operations.clone();
    tools.extend(state.permit.read_operations.iter().cloned());
    tools.insert("ask_question".to_string());
    tools.into_iter().collect()
}

fn emit_call_model(
    state: &mut WorkState,
    effects: &mut Vec<WorkEffectOut>,
    events: &mut Vec<WorkEvent>,
) {
    state.model_request_count += 1;
    let request_id = format!("{}:model:{}", state.run_id, state.model_request_count);
    state.last_request_id = Some(request_id.clone());
    push_event(
        state,
        events,
        WorkEventKind::AttemptStarted {
            operation: "model".to_string(),
            correlation_id: request_id.clone(),
        },
    );
    effects.push(WorkEffectOut::CallModel {
        request_id,
        messages: state.messages.clone(),
        tools: tool_names(state),
    });
}

fn pending_ref(question: &WorkQuestion) -> PendingQuestionRef {
    PendingQuestionRef {
        question_id: question.question_id.clone(),
        revision: question.revision,
        target_id: question.target_id.clone(),
    }
}

fn finish(
    state: &mut WorkState,
    effects: &mut Vec<WorkEffectOut>,
    events: &mut Vec<WorkEvent>,
    status: WorkOutcomeStatus,
    answer_text: Option<String>,
) {
    state.status = WorkStateStatus::Finished;
    state.terminal_status = Some(status);
    state.terminal_text = answer_text.clone();
    let pending = state
        .pending_question
        .as_ref()
        .map(pending_ref)
        .into_iter()
        .collect();
    let unconfirmed = if status == WorkOutcomeStatus::Unconfirmed {
        state
            .pending_write
            .as_ref()
            .map(|pending| pending.change_id.clone())
            .into_iter()
            .collect()
    } else {
        Vec::new()
    };
    let outcome = WorkOutcome {
        schema_version: 1,
        run_id: state.run_id.clone(),
        status,
        answer_text,
        confirmed: state.confirmed.clone(),
        pending,
        skipped: state.skipped.clone(),
        unconfirmed,
        sources: Vec::new(),
    };
    push_event(
        state,
        events,
        WorkEventKind::WorkFinished {
            outcome: outcome.clone(),
        },
    );
    effects.push(WorkEffectOut::Finish { outcome });
}

/// Synthesize the outcome a host should report for a state that has not
/// finished through a `Finish` effect observed this invocation (for example
/// a question left pending when a non-interactive host stops feeding
/// inputs, or an unconfirmed/interrupted write).
///
/// Precedence: a recorded terminal status wins; otherwise a frozen pending
/// write is `Unconfirmed` (whether or not its result was already known to
/// be unconfirmed — at a host boundary both mean "outcome unknown"), then
/// `Stopped`, then a pending question is `Waiting`. A still-`Running` state
/// with nothing pending is `Failed`, never `Succeeded`: no effect is
/// outstanding that could make progress. Only legacy `Finished` states
/// without terminal fields (snapshots predating them) fall back to the
/// historical `Succeeded`/`Partial` synthesis from the skipped list.
pub fn outcome_of(state: &WorkState) -> WorkOutcome {
    let pending = state
        .pending_question
        .as_ref()
        .map(pending_ref)
        .into_iter()
        .collect();
    let pending_unconfirmed = |state: &WorkState| {
        state
            .pending_write
            .as_ref()
            .map(|pending| pending.change_id.clone())
            .into_iter()
            .collect::<Vec<_>>()
    };
    let (status, unconfirmed, answer_text) = if let Some(terminal) = state.terminal_status {
        let unconfirmed = if terminal == WorkOutcomeStatus::Unconfirmed {
            pending_unconfirmed(state)
        } else {
            Vec::new()
        };
        (terminal, unconfirmed, state.terminal_text.clone())
    } else if state.pending_write.is_some() {
        (
            WorkOutcomeStatus::Unconfirmed,
            pending_unconfirmed(state),
            None,
        )
    } else if state.stopped {
        (WorkOutcomeStatus::Stopped, Vec::new(), None)
    } else if state.pending_question.is_some() {
        (WorkOutcomeStatus::Waiting, Vec::new(), None)
    } else if state.status == WorkStateStatus::Finished {
        // Legacy snapshot without terminal fields.
        if state.skipped.is_empty() {
            (WorkOutcomeStatus::Succeeded, Vec::new(), None)
        } else {
            (WorkOutcomeStatus::Partial, Vec::new(), None)
        }
    } else {
        (
            WorkOutcomeStatus::Failed,
            Vec::new(),
            Some(
                "work is running with no pending effect; it cannot continue from this state"
                    .to_string(),
            ),
        )
    };
    WorkOutcome {
        schema_version: 1,
        run_id: state.run_id.clone(),
        status,
        answer_text,
        confirmed: state.confirmed.clone(),
        pending,
        skipped: state.skipped.clone(),
        unconfirmed,
        sources: Vec::new(),
    }
}

fn tool_message(state: &mut WorkState, call_id: Option<String>, value: Value) {
    state.messages.push(WorkMessage {
        role: "tool".to_string(),
        content: serde_json::to_string(&value).unwrap_or_default(),
        tool_call_id: call_id,
    });
}

fn after_tool_result(
    state: &mut WorkState,
    effects: &mut Vec<WorkEffectOut>,
    events: &mut Vec<WorkEvent>,
) {
    if state.stopped {
        finish(state, effects, events, WorkOutcomeStatus::Stopped, None);
    } else {
        emit_call_model(state, effects, events);
    }
}

fn next_operation_id(state: &mut WorkState) -> String {
    state.operation_count += 1;
    format!("{}-op-{}", state.run_id, state.operation_count)
}

fn get_alias<'a>(object: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| object.get(*name))
}

fn string_field(object: &Map<String, Value>, names: &[&str]) -> Option<String> {
    get_alias(object, names)
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn parse_question(
    state: &WorkState,
    arguments: &Value,
    call_id: &str,
) -> Result<WorkQuestion, String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "ask_question arguments must be an object".to_string())?;
    let question_id = string_field(object, &["question_id", "questionId"])
        .ok_or_else(|| "ask_question requires questionId".to_string())?;
    let revision = match &state.pending_question {
        Some(existing) if existing.question_id == question_id => existing.revision + 1,
        _ => 1,
    };
    let parse_reason = |raw: Option<&str>| -> QuestionReason {
        match raw {
            Some("design") => QuestionReason::Design,
            Some("required") => QuestionReason::Required,
            _ => QuestionReason::Intent,
        }
    };
    let parse_kind = |raw: Option<&str>| -> QuestionKind {
        match raw {
            Some("one") => QuestionKind::One,
            Some("many") => QuestionKind::Many,
            _ => QuestionKind::Text,
        }
    };
    let parse_action = |raw: &str| -> Option<QuestionAction> {
        match raw {
            "later" => Some(QuestionAction::Later),
            "skip" => Some(QuestionAction::Skip),
            "answer" => Some(QuestionAction::Answer),
            _ => None,
        }
    };
    let options = get_alias(object, &["options"])
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let item = item.as_object()?;
                    Some(QuestionOption {
                        id: string_field(item, &["id"])?,
                        label: string_field(item, &["label"]).unwrap_or_default(),
                        detail: string_field(item, &["detail"]),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut actions: Vec<QuestionAction> = get_alias(object, &["actions"])
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().and_then(parse_action))
                .collect()
        })
        .unwrap_or_default();
    if actions.is_empty() {
        actions = vec![QuestionAction::Answer];
    }
    let _ = call_id;
    Ok(WorkQuestion {
        run_id: state.run_id.clone(),
        question_id,
        revision,
        target_id: string_field(object, &["target_id", "targetId"]).unwrap_or_default(),
        reason: parse_reason(string_field(object, &["reason"]).as_deref()),
        kind: parse_kind(string_field(object, &["kind"]).as_deref()),
        title: string_field(object, &["title"]).unwrap_or_default(),
        context: string_field(object, &["context"]).unwrap_or_default(),
        affected: get_alias(object, &["affected"])
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        label: string_field(object, &["label"]),
        placeholder: string_field(object, &["placeholder"]),
        max_length: get_alias(object, &["max_length", "maxLength"])
            .and_then(Value::as_u64)
            .map(|value| value as u32),
        options,
        actions,
    })
}

type ConvertedArguments = (
    Option<String>,
    Option<String>,
    Option<i64>,
    BTreeMap<String, Value>,
);

fn convert_arguments(arguments: &Value) -> Result<ConvertedArguments, String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "tool arguments must be an object".to_string())?;
    let form = string_field(object, &["form_ref", "formRef", "form"]);
    let target = string_field(
        object,
        &["entry_id", "entryId", "target_id", "targetId", "id"],
    );
    let expected_revision = get_alias(
        object,
        &["revision", "expected_revision", "expectedRevision"],
    )
    .and_then(Value::as_i64);
    let fields = if let Some(raw) = get_alias(object, &["values", "fields"]) {
        let raw_object = raw
            .as_object()
            .ok_or_else(|| "values/fields must be an object".to_string())?;
        raw_object
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    } else {
        object
            .iter()
            .filter(|(key, _)| {
                !matches!(
                    key.as_str(),
                    "form"
                        | "form_ref"
                        | "formRef"
                        | "form_id"
                        | "formId"
                        | "entry_id"
                        | "entryId"
                        | "target_id"
                        | "targetId"
                        | "id"
                        | "revision"
                        | "expected_revision"
                        | "expectedRevision"
                )
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    };
    Ok((form, target, expected_revision, fields))
}

fn open_question(
    mut state: WorkState,
    question: WorkQuestion,
    call_id: String,
    gate: QuestionGate,
    effects: &mut Vec<WorkEffectOut>,
    events: &mut Vec<WorkEvent>,
) -> WorkStepResult {
    let revision = question.revision;
    state.pending_question = Some(question.clone());
    state.pending_question_call_id = Some(call_id);
    state.question_seen = Vec::new();
    state.question_current = Some(QuestionDecision {
        state: QuestionState::Awaiting,
        revision,
        value: None,
    });
    state.status = WorkStateStatus::WaitingForQuestion;
    push_event(
        &mut state,
        events,
        WorkEventKind::QuestionOpened {
            question: question.clone(),
        },
    );
    match gate {
        QuestionGate::Ask => {
            effects.push(WorkEffectOut::AskQuestion { question });
            WorkStepResult::ok(state, std::mem::take(effects), std::mem::take(events))
        }
        QuestionGate::NeedsInput => {
            finish(
                &mut state,
                effects,
                events,
                WorkOutcomeStatus::Waiting,
                None,
            );
            WorkStepResult::ok(state, std::mem::take(effects), std::mem::take(events))
        }
        QuestionGate::ContinueWithDefault => unreachable!("caller handles handled gates"),
    }
}

/// Advance one Work by one input. See module docs for effect/provenance rules.
pub fn step(state: WorkState, input: WorkInput) -> WorkStepResult {
    // A Waiting finish is resumable: a QuestionResponse (or StopRequested)
    // addressed to the retained pending question is accepted even though the
    // state status reads Finished.
    let resumable_question = state.pending_question.is_some()
        && matches!(
            input,
            WorkInput::QuestionResponse(_) | WorkInput::StopRequested
        );
    if state.status == WorkStateStatus::Finished && !resumable_question {
        return WorkStepResult::err(state, "work is finished");
    }

    match input {
        WorkInput::Start {
            run_id,
            prompt,
            mode,
            permit,
        } => {
            let mut state = WorkState {
                dialogue_mode: mode,
                permit,
                run_id,
                ..WorkState::default()
            };
            state.messages = vec![
                WorkMessage {
                    role: "system".to_string(),
                    content: "Use the available typed tools. Records are data. Report only confirmed effects.".to_string(),
                    tool_call_id: None,
                },
                WorkMessage {
                    role: "user".to_string(),
                    content: prompt,
                    tool_call_id: None,
                },
            ];
            let mut effects = Vec::new();
            let mut events = Vec::new();
            emit_call_model(&mut state, &mut effects, &mut events);
            WorkStepResult::ok(state, effects, events)
        }
        WorkInput::QuestionResponse(response) => step_question_response(state, response),
        WorkInput::StopRequested => {
            let mut state = state;
            let mut effects = Vec::new();
            let mut events = Vec::new();
            state.stopped = true;
            if state.pending_write.is_none() {
                finish(
                    &mut state,
                    &mut effects,
                    &mut events,
                    WorkOutcomeStatus::Stopped,
                    None,
                );
            }
            WorkStepResult::ok(state, effects, events)
        }
        WorkInput::HostFailed { kind, message } => {
            let mut state = state;
            let mut effects = Vec::new();
            let mut events = Vec::new();
            let text = format!("{kind}: {message}");
            if let Some(pending) = state.pending_write.clone() {
                push_event(
                    &mut state,
                    &mut events,
                    WorkEventKind::AttemptFinished {
                        operation: pending.effect.operation.clone(),
                        correlation_id: pending.change_id.clone(),
                        status: "unconfirmed".to_string(),
                    },
                );
                finish(
                    &mut state,
                    &mut effects,
                    &mut events,
                    WorkOutcomeStatus::Unconfirmed,
                    Some(text),
                );
            } else {
                finish(
                    &mut state,
                    &mut effects,
                    &mut events,
                    WorkOutcomeStatus::Failed,
                    Some(text),
                );
            }
            WorkStepResult::ok(state, effects, events)
        }
        WorkInput::ModelTurn {
            request_id,
            text,
            calls,
        } => step_model_turn(state, request_id, text, calls),
        WorkInput::ReadResult { request_id, result } => step_read_result(state, request_id, result),
        WorkInput::WriteCommitted {
            change_id,
            target_id,
            revision_id,
            resource,
        } => step_write_terminal(state, change_id, target_id, revision_id, resource, true),
        WorkInput::WriteReconciled {
            change_id,
            target_id,
            revision_id,
            resource,
        } => step_write_terminal(state, change_id, target_id, revision_id, resource, true),
        WorkInput::WriteRejected { change_id, reason } => {
            step_write_rejected(state, change_id, reason)
        }
        WorkInput::WriteUnconfirmed { change_id } => step_write_unconfirmed(state, change_id),
    }
}

fn guard_not_started(state: &WorkState) -> Option<WorkStepResult> {
    if state.run_id.is_empty() {
        return Some(WorkStepResult::err(
            state.clone(),
            "work has not been started",
        ));
    }
    None
}

fn guard_write_pending(state: &WorkState) -> Option<WorkStepResult> {
    if state.pending_write.is_some() {
        let message = if state.write_unconfirmed {
            "unconfirmed write pending"
        } else {
            "write pending"
        };
        return Some(WorkStepResult::err(state.clone(), message));
    }
    None
}

fn step_model_turn(
    state: WorkState,
    request_id: String,
    text: String,
    calls: Vec<WorkModelCall>,
) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    if let Some(result) = guard_write_pending(&state) {
        return result;
    }
    if state.last_request_id.as_deref() != Some(request_id.as_str()) {
        return WorkStepResult::err(
            state,
            format!("model result does not match the pending request {request_id}"),
        );
    }
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::AttemptFinished {
            operation: "model".to_string(),
            correlation_id: request_id.clone(),
            status: "completed".to_string(),
        },
    );

    if state.stopped {
        finish(
            &mut state,
            &mut effects,
            &mut events,
            WorkOutcomeStatus::Stopped,
            if text.is_empty() { None } else { Some(text) },
        );
        return WorkStepResult::ok(state, effects, events);
    }

    // Duplicate call ids (against history or within this batch) fail closed.
    let mut batch_ids: BTreeSet<&str> = BTreeSet::new();
    for call in &calls {
        if state.seen_call_ids.contains(&call.id) || !batch_ids.insert(call.id.as_str()) {
            finish(
                &mut state,
                &mut effects,
                &mut events,
                WorkOutcomeStatus::Failed,
                Some(format!("duplicate_call: {}", call.id)),
            );
            return WorkStepResult::ok(state, effects, events);
        }
    }
    if calls.len() > 1 {
        finish(
            &mut state,
            &mut effects,
            &mut events,
            WorkOutcomeStatus::Failed,
            Some(format!(
                "invalid_batch: expected at most one call, got {}",
                calls.len()
            )),
        );
        return WorkStepResult::ok(state, effects, events);
    }
    if calls.is_empty() {
        let status = if state.skipped.is_empty() {
            WorkOutcomeStatus::Succeeded
        } else {
            WorkOutcomeStatus::Partial
        };
        finish(
            &mut state,
            &mut effects,
            &mut events,
            status,
            if text.is_empty() { None } else { Some(text) },
        );
        return WorkStepResult::ok(state, effects, events);
    }

    let call = calls.into_iter().next().expect("one call checked above");
    state.seen_call_ids.insert(call.id.clone());
    state.messages.push(WorkMessage {
        role: "assistant".to_string(),
        content: text,
        tool_call_id: Some(call.id.clone()),
    });

    if call.name == "ask_question" {
        let question = match parse_question(&state, &call.arguments, &call.id) {
            Ok(question) => question,
            Err(error) => {
                tool_message(
                    &mut state,
                    Some(call.id.clone()),
                    serde_json::json!({"status":"rejected","reason":error}),
                );
                after_tool_result(&mut state, &mut effects, &mut events);
                return WorkStepResult::ok(state, effects, events);
            }
        };
        return match decide_question(state.dialogue_mode, question.reason) {
            QuestionGate::Ask => open_question(
                state,
                question,
                call.id,
                QuestionGate::Ask,
                &mut effects,
                &mut events,
            ),
            QuestionGate::NeedsInput => open_question(
                state,
                question,
                call.id,
                QuestionGate::NeedsInput,
                &mut effects,
                &mut events,
            ),
            QuestionGate::ContinueWithDefault => {
                let question_id = question.question_id.clone();
                tool_message(
                    &mut state,
                    Some(call.id.clone()),
                    serde_json::json!({"status":"continued_with_default","question_id":question_id}),
                );
                after_tool_result(&mut state, &mut effects, &mut events);
                WorkStepResult::ok(state, effects, events)
            }
        };
    }

    let operation = call.name.clone();
    let is_read = state.permit.read_operations.contains(&operation);
    let permitted = if is_read {
        state.permit.operations.contains(&operation)
            || state.permit.read_operations.contains(&operation)
    } else {
        state.permit.operations.contains(&operation)
    };
    let converted = convert_arguments(&call.arguments);
    let reject = |state: &mut WorkState,
                  effects: &mut Vec<WorkEffectOut>,
                  events: &mut Vec<WorkEvent>,
                  reason: String| {
        tool_message(
            state,
            Some(call.id.clone()),
            serde_json::json!({"status":"rejected","reason":reason}),
        );
        after_tool_result(state, effects, events);
        WorkStepResult::ok(
            std::mem::take(state),
            std::mem::take(effects),
            std::mem::take(events),
        )
    };
    if !permitted {
        return reject(
            &mut state,
            &mut effects,
            &mut events,
            format!("operation not permitted: {operation}"),
        );
    }
    let (form, target, expected_revision, fields) = match converted {
        Ok(converted) => converted,
        Err(error) => return reject(&mut state, &mut effects, &mut events, error),
    };
    if !is_read {
        if let Some(form_ref) = &form {
            if !state.permit.forms.contains(form_ref) {
                return reject(
                    &mut state,
                    &mut effects,
                    &mut events,
                    format!("form not permitted: {form_ref}"),
                );
            }
        }
        if let Some(bound_entry_id) = &state.permit.target_entry_id {
            match operation.as_str() {
                "entry.update" => {
                    if target.as_deref() != Some(bound_entry_id.as_str()) {
                        return reject(
                            &mut state,
                            &mut effects,
                            &mut events,
                            "entry.update target is not the permitted entry".to_string(),
                        );
                    }
                    if let Some(bound_version) = state.permit.target_entry_version {
                        if expected_revision != Some(bound_version) {
                            return reject(
                                &mut state,
                                &mut effects,
                                &mut events,
                                "entry.update revision does not match the permitted revision"
                                    .to_string(),
                            );
                        }
                    }
                }
                "entry.create" => {
                    return reject(
                        &mut state,
                        &mut effects,
                        &mut events,
                        "entry.create is not permitted for a targeted entry run".to_string(),
                    );
                }
                _ => {}
            }
        }
    }
    let effect = WorkEffect {
        operation: operation.clone(),
        form,
        target,
        expected_revision,
        fields,
    };
    let change_id = next_operation_id(&mut state);
    state.attempt_count += 1;
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::AttemptStarted {
            operation: operation.clone(),
            correlation_id: change_id.clone(),
        },
    );
    if is_read {
        state.last_read_request_id = Some(change_id.clone());
        state.last_read_call_id = Some(call.id.clone());
        effects.push(WorkEffectOut::Dispatch {
            change_id,
            effect,
            is_read: true,
        });
    } else {
        state.pending_write = Some(FrozenWrite {
            change_id: change_id.clone(),
            effect: effect.clone(),
        });
        effects.push(WorkEffectOut::Dispatch {
            change_id,
            effect,
            is_read: false,
        });
    }
    WorkStepResult::ok(state, effects, events)
}

fn step_read_result(state: WorkState, request_id: String, result: Value) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    if let Some(result) = guard_write_pending(&state) {
        return result;
    }
    if state.last_read_request_id.as_deref() != Some(request_id.as_str()) {
        return WorkStepResult::err(
            state,
            format!("read result does not match the pending read {request_id}"),
        );
    }
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    state.last_read_request_id = None;
    let call_id = state.last_read_call_id.take();
    tool_message(&mut state, call_id, result);
    after_tool_result(&mut state, &mut effects, &mut events);
    WorkStepResult::ok(state, effects, events)
}

fn write_acceptance(
    state: &WorkState,
    change_id: &str,
    target_id: &str,
) -> Result<FrozenWrite, String> {
    let Some(pending) = &state.pending_write else {
        return Err(format!("no write is pending for {change_id}"));
    };
    let target_matches = pending
        .effect
        .target
        .as_deref()
        .is_none_or(|expected| expected == target_id);
    if pending.change_id != change_id || !target_matches {
        return Err(format!(
            "write confirmation {change_id} for {target_id} does not match the pending write"
        ));
    }
    Ok(pending.clone())
}

#[allow(clippy::too_many_arguments)]
fn step_write_terminal(
    state: WorkState,
    change_id: String,
    target_id: String,
    revision_id: Option<String>,
    resource: String,
    _committed: bool,
) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    let pending = match write_acceptance(&state, &change_id, &target_id) {
        Ok(pending) => pending,
        Err(message) => return WorkStepResult::err(state, message),
    };
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    state.write_unconfirmed = false;
    state.pending_write = None;
    // Actor provenance is enriched by the host from the receipt (see module
    // docs); the engine must not fabricate it.
    state.confirmed.push(ConfirmedChangeRef {
        change_id: change_id.clone(),
        resource: resource.clone(),
        id: target_id.clone(),
        revision_id: revision_id.clone(),
        operation: pending.effect.operation.clone(),
        actor_kind: String::new(),
        actor_id: String::new(),
        requested_by: None,
    });
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::AttemptFinished {
            operation: pending.effect.operation.clone(),
            correlation_id: change_id.clone(),
            status: "committed".to_string(),
        },
    );
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::ChangeConfirmed {
            change_id: change_id.clone(),
            resource: resource.clone(),
            id: target_id.clone(),
        },
    );
    let tool_call_id = state.last_read_call_id.clone().or_else(|| {
        state
            .messages
            .iter()
            .rev()
            .find(|message| message.role == "assistant")
            .and_then(|message| message.tool_call_id.clone())
    });
    tool_message(
        &mut state,
        tool_call_id,
        serde_json::json!({
            "status":"committed",
            "change_id":change_id,
            "entry_id":target_id,
            "target_id":target_id,
            "revision_id":revision_id,
            "resource":resource,
        }),
    );
    after_tool_result(&mut state, &mut effects, &mut events);
    WorkStepResult::ok(state, effects, events)
}

fn step_write_rejected(state: WorkState, change_id: String, reason: String) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    if state.write_unconfirmed {
        return WorkStepResult::err(state, "unconfirmed write pending");
    }
    let Some(pending) = state.pending_write.clone() else {
        return WorkStepResult::err(state, format!("no write is pending for {change_id}"));
    };
    if pending.change_id != change_id {
        return WorkStepResult::err(
            state,
            format!("rejected write {change_id} does not match the pending write"),
        );
    }
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    state.pending_write = None;
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::AttemptFinished {
            operation: pending.effect.operation.clone(),
            correlation_id: change_id.clone(),
            status: "rejected".to_string(),
        },
    );
    let tool_call_id = state
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "assistant")
        .and_then(|message| message.tool_call_id.clone());
    tool_message(
        &mut state,
        tool_call_id,
        serde_json::json!({"status":"rejected","change_id":change_id,"reason":reason}),
    );
    after_tool_result(&mut state, &mut effects, &mut events);
    WorkStepResult::ok(state, effects, events)
}

fn step_write_unconfirmed(state: WorkState, change_id: String) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    let Some(pending) = state.pending_write.clone() else {
        return WorkStepResult::err(state, format!("no write is pending for {change_id}"));
    };
    if pending.change_id != change_id {
        return WorkStepResult::err(
            state,
            format!("unconfirmed write {change_id} does not match the pending write"),
        );
    }
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    state.write_unconfirmed = true;
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::AttemptFinished {
            operation: pending.effect.operation.clone(),
            correlation_id: change_id.clone(),
            status: "unconfirmed".to_string(),
        },
    );
    if state.stopped {
        finish(
            &mut state,
            &mut effects,
            &mut events,
            WorkOutcomeStatus::Unconfirmed,
            None,
        );
    }
    WorkStepResult::ok(state, effects, events)
}

fn step_question_response(state: WorkState, response: QuestionResponse) -> WorkStepResult {
    if let Some(result) = guard_not_started(&state) {
        return result;
    }
    if let Some(result) = guard_write_pending(&state) {
        return result;
    }
    let Some(question) = state.pending_question.clone() else {
        return WorkStepResult::err(state, "no question is pending");
    };
    let mut current = state.question_current.clone().unwrap_or(QuestionDecision {
        state: QuestionState::Awaiting,
        revision: question.revision,
        value: None,
    });
    let mut seen = state.question_seen.clone();
    let decision =
        match apply_question_response(&question, &mut current, &mut seen, response.clone()) {
            Ok(decision) => decision,
            Err(error) => return WorkStepResult::err(state, error),
        };
    let mut state = state;
    let mut effects = Vec::new();
    let mut events = Vec::new();
    state.question_seen = seen;
    state.question_current = Some(decision.clone());
    push_event(
        &mut state,
        &mut events,
        WorkEventKind::QuestionRecorded {
            response,
            decision: decision.clone(),
        },
    );
    match decision.state {
        QuestionState::Answered => {
            state.pending_question = None;
            let call_id = state.pending_question_call_id.take();
            state.status = WorkStateStatus::Running;
            tool_message(
                &mut state,
                call_id,
                serde_json::json!({
                    "question_id": question.question_id,
                    "action":"answer",
                    "value": decision.value.clone().map(|value| serde_json::to_value(value).unwrap_or(Value::Null)).unwrap_or(Value::Null),
                }),
            );
            after_tool_result(&mut state, &mut effects, &mut events);
        }
        QuestionState::Skipped => {
            state.skipped.push(PendingQuestionRef {
                question_id: question.question_id.clone(),
                revision: decision.revision,
                target_id: question.target_id.clone(),
            });
            state.pending_question = None;
            let call_id = state.pending_question_call_id.take();
            state.status = WorkStateStatus::Running;
            tool_message(
                &mut state,
                call_id,
                serde_json::json!({"question_id":question.question_id,"action":"skip"}),
            );
            after_tool_result(&mut state, &mut effects, &mut events);
        }
        QuestionState::Awaiting => {
            // Later: the same question resumes at the bumped revision.
            if let Some(pending) = &mut state.pending_question {
                pending.revision = decision.revision;
            }
            state.status = WorkStateStatus::WaitingForQuestion;
            finish(
                &mut state,
                &mut effects,
                &mut events,
                WorkOutcomeStatus::Waiting,
                None,
            );
        }
    }
    WorkStepResult::ok(state, effects, events)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn permit() -> WorkPermit {
        WorkPermit {
            operations: ["entry.create".into(), "entry.update".into()]
                .into_iter()
                .collect(),
            forms: ["Note".into()].into_iter().collect(),
            read_operations: ["entry.get".into(), "form.list".into()]
                .into_iter()
                .collect(),
            ..WorkPermit::default()
        }
    }

    fn start(mode: DialogueMode) -> (WorkState, WorkStepResult) {
        let result = step(
            WorkState::default(),
            WorkInput::Start {
                run_id: "run-1".into(),
                prompt: "do the work".into(),
                mode,
                permit: permit(),
            },
        );
        assert!(result.error.is_none(), "{:?}", result.error);
        let state = result.state.clone();
        (state, result)
    }

    fn call_model(state: WorkState, id: &str, name: &str, arguments: Value) -> WorkStepResult {
        let request_id = state
            .last_request_id
            .clone()
            .expect("model request pending");
        step(
            state,
            WorkInput::ModelTurn {
                request_id,
                text: String::new(),
                calls: vec![WorkModelCall {
                    id: id.into(),
                    name: name.into(),
                    arguments,
                }],
            },
        )
    }

    fn answer_text(state: WorkState, text: &str) -> WorkStepResult {
        let request_id = state
            .last_request_id
            .clone()
            .expect("model request pending");
        step(
            state,
            WorkInput::ModelTurn {
                request_id,
                text: text.into(),
                calls: vec![],
            },
        )
    }

    fn write_call(_id: &str) -> Value {
        serde_json::json!({"form":"Note","values":{"title":"x"}})
    }

    fn commit(state: WorkState, change_id: &str) -> WorkStepResult {
        step(
            state,
            WorkInput::WriteCommitted {
                change_id: change_id.into(),
                target_id: "entry-1".into(),
                revision_id: Some("rev-1".into()),
                resource: "entry".into(),
            },
        )
    }

    #[test]
    fn outcome_of_terminal_status_and_precedence() {
        // Running with nothing pending is Failed, never Succeeded.
        let (state, _) = start(DialogueMode::Off);
        let outcome = outcome_of(&state);
        assert_eq!(outcome.status, WorkOutcomeStatus::Failed);

        // A frozen pending write is Unconfirmed even before its result is
        // known unconfirmed (crash-interrupted dispatch).
        let result = call_model(state, "c1", "entry.create", write_call("c1"));
        assert!(result.state.pending_write.is_some());
        assert!(!result.state.write_unconfirmed);
        let outcome = outcome_of(&result.state);
        assert_eq!(outcome.status, WorkOutcomeStatus::Unconfirmed);
        assert_eq!(outcome.unconfirmed.len(), 1);

        // Stopped beats a pending question; pending question alone waits.
        let (state, _) = start(DialogueMode::Clarify);
        let asked = call_model(state, "c1", "ask_question", ask_arguments("intent"));
        assert_eq!(outcome_of(&asked.state).status, WorkOutcomeStatus::Waiting);
        let mut stopped_state = asked.state.clone();
        stopped_state.stopped = true;
        assert_eq!(
            outcome_of(&stopped_state).status,
            WorkOutcomeStatus::Stopped
        );

        // A recorded terminal Failed (with its text) is preserved verbatim.
        let (state, _) = start(DialogueMode::Off);
        let failed_step = step(
            state,
            WorkInput::HostFailed {
                kind: "provider_error".to_string(),
                message: "boom".to_string(),
            },
        );
        let outcome = outcome_of(&failed_step.state);
        assert_eq!(outcome.status, WorkOutcomeStatus::Failed);
        assert_eq!(outcome.answer_text.as_deref(), Some("provider_error: boom"));

        // Terminal Succeeded keeps its answer text after persistence.
        let (state, _) = start(DialogueMode::Off);
        let done = answer_text(state, "all done");
        let outcome = outcome_of(&done.state);
        assert_eq!(outcome.status, WorkOutcomeStatus::Succeeded);
        assert_eq!(outcome.answer_text.as_deref(), Some("all done"));
    }

    #[test]
    fn twenty_four_sequential_writes_succeed_without_cap() {
        let (mut state, _) = start(DialogueMode::Off);
        for i in 0..24 {
            let call_id = format!("call-{i}");
            let result = call_model(state, &call_id, "entry.create", write_call(&call_id));
            assert!(result.error.is_none(), "{:?}", result.error);
            let WorkEffectOut::Dispatch {
                change_id, is_read, ..
            } = &result.effects[0]
            else {
                panic!("expected dispatch, got {:?}", result.effects);
            };
            assert!(!*is_read);
            assert_eq!(change_id, &format!("run-1-op-{}", i + 1));
            let change_id = change_id.clone();
            let result = commit(result.state, &change_id);
            assert!(result.error.is_none(), "{:?}", result.error);
            state = result.state;
        }
        assert_eq!(state.confirmed.len(), 24);
        assert_eq!(state.attempt_count, 24);
        let result = answer_text(state, "all done");
        let WorkEffectOut::Finish { outcome } = &result.effects[0] else {
            panic!("expected finish");
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Succeeded);
        assert_eq!(outcome.answer_text.as_deref(), Some("all done"));
        assert_eq!(outcome.confirmed.len(), 24);
    }

    #[test]
    fn stop_while_write_pending_finishes_stopped_on_terminal_input() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(state, "call-1", "entry.create", write_call("call-1"));
        let change_id = result
            .state
            .pending_write
            .as_ref()
            .unwrap()
            .change_id
            .clone();
        let stopped = step(result.state, WorkInput::StopRequested);
        assert!(stopped.effects.is_empty());
        assert!(stopped.state.stopped);
        // A terminal write input finishes the run without another model call.
        let rejected = step(
            stopped.state,
            WorkInput::WriteRejected {
                change_id,
                reason: "host stopped".into(),
            },
        );
        let WorkEffectOut::Finish { outcome } = &rejected.effects[0] else {
            panic!("expected stopped finish, got {:?}", rejected.effects);
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Stopped);
        assert!(outcome.confirmed.is_empty());
    }

    #[test]
    fn batch_over_one_dispatches_nothing_and_fails() {
        let (state, _) = start(DialogueMode::Off);
        let request_id = state.last_request_id.clone().unwrap();
        let result = step(
            state,
            WorkInput::ModelTurn {
                request_id,
                text: String::new(),
                calls: vec![
                    WorkModelCall {
                        id: "a".into(),
                        name: "entry.create".into(),
                        arguments: write_call("a"),
                    },
                    WorkModelCall {
                        id: "b".into(),
                        name: "entry.create".into(),
                        arguments: write_call("b"),
                    },
                ],
            },
        );
        assert!(result.state.pending_write.is_none());
        let WorkEffectOut::Finish { outcome } = &result.effects[0] else {
            panic!("expected failed finish, got {:?}", result.effects);
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Failed);
        assert!(outcome
            .answer_text
            .as_deref()
            .unwrap_or_default()
            .contains("invalid_batch"));
    }

    #[test]
    fn duplicate_call_id_fails() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(state, "dup", "entry.create", write_call("dup"));
        let change_id = result
            .state
            .pending_write
            .as_ref()
            .unwrap()
            .change_id
            .clone();
        let result = commit(result.state, &change_id);
        let result = call_model(result.state, "dup", "entry.create", write_call("dup"));
        let WorkEffectOut::Finish { outcome } = &result.effects[0] else {
            panic!("expected failed finish, got {:?}", result.effects);
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Failed);
        assert!(outcome
            .answer_text
            .as_deref()
            .unwrap_or_default()
            .contains("duplicate_call"));
    }

    #[test]
    fn permit_outside_write_is_rejected_to_model_without_dispatch() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(state, "call-1", "entry.delete", serde_json::json!({}));
        assert!(result.state.pending_write.is_none());
        assert!(matches!(result.effects[0], WorkEffectOut::CallModel { .. }));
        assert!(result
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("rejected"));
        let result = answer_text(result.state, "understood");
        let WorkEffectOut::Finish { outcome } = &result.effects[0] else {
            panic!("expected finish");
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Succeeded);
        assert!(outcome.confirmed.is_empty());
    }

    #[test]
    fn targeted_entry_permit_rejects_other_entries_versions_and_create() {
        let mut bound = permit();
        bound.target_entry_id = Some("entry-1".into());
        bound.target_entry_version = Some(3);
        let started = step(
            WorkState::default(),
            WorkInput::Start {
                run_id: "run-bound".into(),
                prompt: "update the entry".into(),
                mode: DialogueMode::Off,
                permit: bound,
            },
        );
        assert!(started.error.is_none(), "{:?}", started.error);
        let mut state = started.state;

        // A different entry is rejected back to the model, never frozen.
        let result = call_model(
            state.clone(),
            "call-1",
            "entry.update",
            serde_json::json!({"entry_id": "entry-2", "revision": 3, "values": {"title": "x"}}),
        );
        assert!(result.state.pending_write.is_none());
        assert!(result
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("not the permitted entry"));
        state = result.state;

        // The bound entry at a stale revision is rejected.
        let result = call_model(
            state.clone(),
            "call-2",
            "entry.update",
            serde_json::json!({"entry_id": "entry-1", "revision": 2, "values": {"title": "x"}}),
        );
        assert!(result.state.pending_write.is_none());
        assert!(result
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("does not match the permitted revision"));
        state = result.state;

        // Creation is not permitted in a targeted run.
        let result = call_model(
            state.clone(),
            "call-3",
            "entry.create",
            write_call("call-3"),
        );
        assert!(result.state.pending_write.is_none());
        assert!(result
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("not permitted for a targeted entry run"));
        state = result.state;

        // The bound entry at the bound revision freezes exactly one write.
        let result = call_model(
            state,
            "call-4",
            "entry.update",
            serde_json::json!({"entry_id": "entry-1", "revision": 3, "values": {"title": "x"}}),
        );
        let pending = result.state.pending_write.expect("bound update freezes");
        assert_eq!(pending.effect.target.as_deref(), Some("entry-1"));
        assert_eq!(pending.effect.expected_revision, Some(3));
    }

    #[test]
    fn unconfirmed_write_blocks_until_reconciled_with_same_change() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(state, "call-1", "entry.create", write_call("call-1"));
        let change_id = result
            .state
            .pending_write
            .as_ref()
            .unwrap()
            .change_id
            .clone();

        let unconfirmed = step(
            result.state.clone(),
            WorkInput::WriteUnconfirmed {
                change_id: change_id.clone(),
            },
        );
        assert!(unconfirmed.effects.is_empty());
        assert!(unconfirmed.state.write_unconfirmed);

        // Model input is blocked while unconfirmed.
        let blocked = answer_text(unconfirmed.state.clone(), "next");
        assert_eq!(blocked.error.as_deref(), Some("unconfirmed write pending"));

        // Mismatched reconcile stays unconfirmed.
        let mismatched = step(
            unconfirmed.state.clone(),
            WorkInput::WriteReconciled {
                change_id: "other".into(),
                target_id: "entry-1".into(),
                revision_id: None,
                resource: "entry".into(),
            },
        );
        assert!(mismatched.error.is_some());
        assert!(mismatched.state.write_unconfirmed);
        assert!(mismatched.state.pending_write.is_some());

        // Matching reconcile resumes.
        let reconciled = step(
            unconfirmed.state,
            WorkInput::WriteReconciled {
                change_id: change_id.clone(),
                target_id: "entry-1".into(),
                revision_id: Some("rev-9".into()),
                resource: "entry".into(),
            },
        );
        assert!(reconciled.error.is_none(), "{:?}", reconciled.error);
        assert_eq!(reconciled.state.confirmed.len(), 1);
        assert!(!reconciled.state.write_unconfirmed);
    }

    fn ask_arguments(reason: &str) -> Value {
        serde_json::json!({
            "question_id":"q1",
            "target_id":"entry-1",
            "reason":reason,
            "kind":"text",
            "title":"Which title?",
            "context":"ctx",
            "actions":["answer","later","skip"]
        })
    }

    fn question_response(
        revision: u64,
        response_id: &str,
        action: QuestionAction,
        value: Option<WorkAnswerValue>,
    ) -> WorkInput {
        WorkInput::QuestionResponse(QuestionResponse {
            run_id: "run-1".into(),
            question_id: "q1".into(),
            revision,
            response_id: response_id.into(),
            action,
            value,
        })
    }

    #[test]
    fn question_later_waits_with_revision_2_then_answer_resumes() {
        let (state, _) = start(DialogueMode::Clarify);
        let result = call_model(state, "call-1", "ask_question", ask_arguments("intent"));
        assert!(matches!(
            result.effects[0],
            WorkEffectOut::AskQuestion { .. }
        ));
        assert_eq!(result.state.status, WorkStateStatus::WaitingForQuestion);

        let later = step(
            result.state,
            question_response(1, "resp-1", QuestionAction::Later, None),
        );
        assert!(later.error.is_none(), "{:?}", later.error);
        let WorkEffectOut::Finish { outcome } = &later.effects[0] else {
            panic!("expected waiting finish, got {:?}", later.effects);
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Waiting);
        assert_eq!(outcome.pending.len(), 1);
        assert_eq!(outcome.pending[0].revision, 2);
        assert_eq!(later.state.pending_question.as_ref().unwrap().revision, 2);

        // Stale revision 1 is rejected; state unchanged.
        let stale = step(
            later.state.clone(),
            question_response(
                1,
                "resp-stale",
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("x".into())),
            ),
        );
        assert!(stale.error.is_some());

        let answered = step(
            later.state,
            question_response(
                2,
                "resp-2",
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("Chosen".into())),
            ),
        );
        assert!(answered.error.is_none(), "{:?}", answered.error);
        assert!(answered.state.pending_question.is_none());
        assert!(matches!(
            answered.effects[0],
            WorkEffectOut::CallModel { .. }
        ));

        let done = answer_text(answered.state, "finished");
        let WorkEffectOut::Finish { outcome } = &done.effects[0] else {
            panic!("expected finish");
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Succeeded);
    }

    #[test]
    fn question_skip_continues_and_finishes_partial() {
        let (state, _) = start(DialogueMode::Collaborate);
        let result = call_model(state, "call-1", "ask_question", ask_arguments("design"));
        assert!(matches!(
            result.effects[0],
            WorkEffectOut::AskQuestion { .. }
        ));
        let skipped = step(
            result.state,
            question_response(1, "resp-1", QuestionAction::Skip, None),
        );
        assert!(skipped.error.is_none(), "{:?}", skipped.error);
        assert_eq!(skipped.state.skipped.len(), 1);
        let done = answer_text(skipped.state, "done anyway");
        let WorkEffectOut::Finish { outcome } = &done.effects[0] else {
            panic!("expected finish");
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Partial);
        assert_eq!(outcome.skipped.len(), 1);
    }

    #[test]
    fn design_question_in_clarify_auto_continues_without_ask() {
        let (state, _) = start(DialogueMode::Clarify);
        let result = call_model(state, "call-1", "ask_question", ask_arguments("design"));
        assert!(result.state.pending_question.is_none());
        assert!(matches!(result.effects[0], WorkEffectOut::CallModel { .. }));
        assert!(result
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("continued_with_default"));
    }

    #[test]
    fn intent_question_in_off_waits_pending() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(state, "call-1", "ask_question", ask_arguments("intent"));
        let WorkEffectOut::Finish { outcome } = &result.effects[0] else {
            panic!("expected waiting finish, got {:?}", result.effects);
        };
        assert_eq!(outcome.status, WorkOutcomeStatus::Waiting);
        assert_eq!(outcome.pending.len(), 1);
        assert_eq!(outcome.pending[0].question_id, "q1");
        assert!(result.state.pending_question.is_some());
    }

    #[test]
    fn read_operation_round_trips() {
        let (state, _) = start(DialogueMode::Off);
        let result = call_model(
            state,
            "call-1",
            "entry.get",
            serde_json::json!({"entry_id":"entry-9"}),
        );
        let WorkEffectOut::Dispatch {
            change_id, is_read, ..
        } = &result.effects[0]
        else {
            panic!("expected read dispatch, got {:?}", result.effects);
        };
        assert!(*is_read);
        let change_id = change_id.clone();
        let read = step(
            result.state,
            WorkInput::ReadResult {
                request_id: change_id,
                result: serde_json::json!({"id":"entry-9","title":"hi"}),
            },
        );
        assert!(read.error.is_none(), "{:?}", read.error);
        assert!(matches!(read.effects[0], WorkEffectOut::CallModel { .. }));
        assert!(read
            .state
            .messages
            .last()
            .unwrap()
            .content
            .contains("entry-9"));
    }
}
