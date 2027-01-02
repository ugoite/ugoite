//! Pure Work types: questions, outcomes, effects, model settings, subagent
//! scopes, and tool-report binding. No I/O, storage, or host state lives here.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DialogueMode {
    Off,
    Clarify,
    Collaborate,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionReason {
    Intent,
    Required,
    Design,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionKind {
    Text,
    One,
    Many,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionAction {
    Answer,
    Later,
    Skip,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkQuestion {
    pub run_id: String,
    pub question_id: String,
    pub revision: u64,
    pub target_id: String,
    pub reason: QuestionReason,
    pub kind: QuestionKind,
    pub title: String,
    pub context: String,
    #[serde(default)]
    pub affected: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_length: Option<u32>,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    pub actions: Vec<QuestionAction>,
}

/// An answer value on the wire is a JSON string (a free-text answer, or the
/// single selected option id) or an array of strings (many-choice option
/// ids). The pending question's kind — not the value's shape alone — decides
/// how a string is validated; see `normalize_answer`.
#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WorkAnswerValue {
    Text(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionResponse {
    pub run_id: String,
    pub question_id: String,
    pub revision: u64,
    pub response_id: String,
    pub action: QuestionAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<WorkAnswerValue>,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionState {
    Answered,
    Awaiting,
    Skipped,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionDecision {
    pub state: QuestionState,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<WorkAnswerValue>,
}

/// Portable question inbox. `apply` is the single transition implementing
/// idempotency (same responseId + identical response), stale-revision
/// rejection, action gating, and value normalization.
#[derive(Debug, Clone, PartialEq)]
pub struct QuestionInbox {
    question: WorkQuestion,
    current: QuestionDecision,
    seen: HashMap<String, (QuestionResponse, QuestionDecision)>,
}

impl QuestionInbox {
    pub fn new(question: WorkQuestion) -> Self {
        let current = QuestionDecision {
            state: QuestionState::Awaiting,
            revision: question.revision,
            value: None,
        };
        Self {
            question,
            current,
            seen: HashMap::new(),
        }
    }

    pub fn restore(
        question: WorkQuestion,
        current: QuestionDecision,
        seen: Vec<(QuestionResponse, QuestionDecision)>,
    ) -> Self {
        Self {
            question,
            current,
            seen: seen
                .into_iter()
                .map(|(response, decision)| (response.response_id.clone(), (response, decision)))
                .collect(),
        }
    }

    pub fn question(&self) -> &WorkQuestion {
        &self.question
    }

    pub fn current(&self) -> &QuestionDecision {
        &self.current
    }

    pub fn seen(&self) -> Vec<(QuestionResponse, QuestionDecision)> {
        let mut seen: Vec<_> = self.seen.values().cloned().collect();
        seen.sort_by(|a, b| a.0.response_id.cmp(&b.0.response_id));
        seen
    }

    pub fn apply(&mut self, response: QuestionResponse) -> Result<QuestionDecision, String> {
        let mut seen_vec: Vec<(QuestionResponse, QuestionDecision)> =
            self.seen.values().cloned().collect();
        let decision =
            apply_question_response(&self.question, &mut self.current, &mut seen_vec, response)?;
        self.seen = seen_vec
            .into_iter()
            .map(|(response, decision)| (response.response_id.clone(), (response, decision)))
            .collect();
        self.question.revision = self.current.revision;
        Ok(decision)
    }
}

/// Free-function form of [`QuestionInbox::apply`] for hosts that persist the
/// seen list and current decision separately (e.g. the Konase work engine).
pub fn apply_question_response(
    question: &WorkQuestion,
    current: &mut QuestionDecision,
    seen: &mut Vec<(QuestionResponse, QuestionDecision)>,
    response: QuestionResponse,
) -> Result<QuestionDecision, String> {
    if response.response_id.trim().is_empty() {
        return Err("responseId must not be empty".to_string());
    }
    if let Some((stored_response, stored_decision)) = seen
        .iter()
        .find(|(stored, _)| stored.response_id == response.response_id)
    {
        if *stored_response == response {
            return Ok(stored_decision.clone());
        }
        return Err(format!(
            "responseId {} was already used with different content",
            response.response_id
        ));
    }
    if response.run_id != question.run_id {
        return Err(format!(
            "unknown run {} for question {}",
            response.run_id, question.question_id
        ));
    }
    if response.question_id != question.question_id {
        return Err(format!(
            "unknown question {} for run {}",
            response.question_id, question.run_id
        ));
    }
    if current.state != QuestionState::Awaiting {
        return Err("question is not awaiting an answer".to_string());
    }
    if response.revision != current.revision {
        return Err("question has changed; refresh before answering".to_string());
    }
    if !question.actions.contains(&response.action) {
        return Err(format!(
            "action {:?} is not offered by question {}",
            response.action, question.question_id
        ));
    }
    let value = normalize_answer(question, response.action, &response.value)?;
    let decision = QuestionDecision {
        state: match response.action {
            QuestionAction::Answer => QuestionState::Answered,
            QuestionAction::Later => QuestionState::Awaiting,
            QuestionAction::Skip => QuestionState::Skipped,
        },
        revision: current.revision + 1,
        value,
    };
    *current = decision.clone();
    seen.push((response, decision.clone()));
    Ok(decision)
}

fn normalize_answer(
    question: &WorkQuestion,
    action: QuestionAction,
    value: &Option<WorkAnswerValue>,
) -> Result<Option<WorkAnswerValue>, String> {
    match action {
        QuestionAction::Later | QuestionAction::Skip => {
            if value.is_some() {
                let name = if action == QuestionAction::Later {
                    "later"
                } else {
                    "skip"
                };
                return Err(format!("{name} responses must not carry a value"));
            }
            Ok(None)
        }
        QuestionAction::Answer => {
            let value = value
                .as_ref()
                .ok_or_else(|| "answer responses must carry a value".to_string())?;
            match (&question.kind, value) {
                (QuestionKind::Text, WorkAnswerValue::Text(text)) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        return Err("text answer must not be empty".to_string());
                    }
                    if let Some(max) = question.max_length {
                        if trimmed.chars().count() > max as usize {
                            return Err(format!("text answer exceeds maxLength {max}"));
                        }
                    }
                    Ok(Some(WorkAnswerValue::Text(trimmed.to_string())))
                }
                (QuestionKind::Text, _) => {
                    Err("text question requires a text answer value".to_string())
                }
                (QuestionKind::One, WorkAnswerValue::Text(id)) => {
                    if !question.options.iter().any(|option| &option.id == id) {
                        return Err(format!("option {id} is not offered by this question"));
                    }
                    Ok(Some(WorkAnswerValue::Text(id.clone())))
                }
                (QuestionKind::One, _) => {
                    Err("single-choice question requires a one answer value".to_string())
                }
                (QuestionKind::Many, WorkAnswerValue::Many(ids)) => {
                    if ids.is_empty() {
                        return Err("many answer must not be empty".to_string());
                    }
                    let distinct: BTreeSet<&String> = ids.iter().collect();
                    if distinct.len() != ids.len() {
                        return Err("many answer contains duplicate values".to_string());
                    }
                    for id in ids {
                        if !question.options.iter().any(|option| &option.id == id) {
                            return Err(format!("option {id} is not offered by this question"));
                        }
                    }
                    let ordered = question
                        .options
                        .iter()
                        .filter(|option| distinct.contains(&option.id))
                        .map(|option| option.id.clone())
                        .collect();
                    Ok(Some(WorkAnswerValue::Many(ordered)))
                }
                (QuestionKind::Many, _) => {
                    Err("multi-choice question requires a many answer value".to_string())
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionGate {
    Ask,
    ContinueWithDefault,
    NeedsInput,
}

/// Dialogue policy: collaborate always asks; design questions continue with
/// defaults outside collaborate; clarify asks only intent/required reasons;
/// off records intent/required questions as pending input.
pub fn decide_question(mode: DialogueMode, reason: QuestionReason) -> QuestionGate {
    match mode {
        DialogueMode::Collaborate => QuestionGate::Ask,
        DialogueMode::Clarify => match reason {
            QuestionReason::Design => QuestionGate::ContinueWithDefault,
            QuestionReason::Intent | QuestionReason::Required => QuestionGate::Ask,
        },
        DialogueMode::Off => match reason {
            QuestionReason::Design => QuestionGate::ContinueWithDefault,
            QuestionReason::Intent | QuestionReason::Required => QuestionGate::NeedsInput,
        },
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkOutcomeStatus {
    Succeeded,
    Partial,
    Waiting,
    Stopped,
    Unconfirmed,
    Failed,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmedChangeRef {
    pub change_id: String,
    pub resource: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_id: Option<String>,
    pub operation: String,
    pub actor_kind: String,
    pub actor_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_by: Option<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingQuestionRef {
    pub question_id: String,
    pub revision: u64,
    pub target_id: String,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSourceRef {
    pub entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkOutcome {
    pub schema_version: u32,
    pub run_id: String,
    pub status: WorkOutcomeStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer_text: Option<String>,
    pub confirmed: Vec<ConfirmedChangeRef>,
    pub pending: Vec<PendingQuestionRef>,
    pub skipped: Vec<PendingQuestionRef>,
    pub unconfirmed: Vec<String>,
    pub sources: Vec<WorkSourceRef>,
}

/// A typed operation proposal. It carries no Space, credential, actor, URL,
/// or Change identifier; the host binds those when executing it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkEffect {
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<i64>,
    #[serde(default)]
    pub fields: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSettings {
    pub endpoint_id: String,
    pub model_id: String,
    /// `None` means the provider default and must not be sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
}

impl ModelSettings {
    pub fn validate(
        &self,
        supported_efforts: &[String],
        model_max_output_tokens: u32,
        provider_min_output_tokens: u32,
    ) -> Result<(), String> {
        if let Some(effort) = &self.effort {
            if !supported_efforts
                .iter()
                .any(|supported| supported == effort)
            {
                return Err(format!("unsupported effort {effort}"));
            }
        }
        if let Some(tokens) = self.max_output_tokens {
            if tokens < provider_min_output_tokens || tokens > model_max_output_tokens {
                return Err(format!(
                    "maxOutputTokens {tokens} is outside the supported range {provider_min_output_tokens}..={model_max_output_tokens}"
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkerKind {
    Entry,
    Form,
    Tool,
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkScope {
    pub space: String,
    pub operations: BTreeSet<String>,
    pub may_commit: bool,
}

pub fn worker_scope(parent: &WorkScope, kind: WorkerKind) -> WorkScope {
    let mut reads: BTreeSet<String> = ["form.list", "form.get", "entry.query", "entry.get"]
        .into_iter()
        .map(str::to_string)
        .collect();
    if kind == WorkerKind::Tool {
        reads.insert("tool.packages.revision.manifest".to_string());
    }
    WorkScope {
        space: parent.space.clone(),
        operations: parent.operations.intersection(&reads).cloned().collect(),
        may_commit: false,
    }
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub check: String,
    pub passed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolReport {
    pub package_id: String,
    pub checks: Vec<Diagnostic>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<Vec<u8>>,
}

pub const TOOL_REPORT_MAX_IMAGE_BYTES: usize = 200_000;

/// Bind a tool report to a package identity. Publishable requires distinct
/// check names covering package/render/interaction, all passing; a usable
/// image additionally requires a present image within the size bound.
pub fn check_tool_report(package_id: &str, report: &ToolReport) -> (bool, bool) {
    if report.package_id != package_id {
        return (false, false);
    }
    let names: BTreeSet<&str> = report.checks.iter().map(|d| d.check.as_str()).collect();
    let distinct = names.len() == report.checks.len();
    let required: BTreeSet<&str> = ["package", "render", "interaction"].into_iter().collect();
    let publishable =
        distinct && required.is_subset(&names) && report.checks.iter().all(|d| d.passed);
    let image_usable = report
        .image
        .as_ref()
        .is_some_and(|image| image.len() <= TOOL_REPORT_MAX_IMAGE_BYTES);
    (publishable, image_usable)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkEvent {
    pub seq: u64,
    pub run_id: String,
    pub kind: WorkEventKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum WorkEventKind {
    AttemptStarted {
        operation: String,
        correlation_id: String,
    },
    AttemptFinished {
        operation: String,
        correlation_id: String,
        status: String,
    },
    QuestionOpened {
        question: WorkQuestion,
    },
    QuestionRecorded {
        response: QuestionResponse,
        decision: QuestionDecision,
    },
    ChangeConfirmed {
        change_id: String,
        resource: String,
        id: String,
    },
    WorkFinished {
        outcome: WorkOutcome,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_question() -> WorkQuestion {
        WorkQuestion {
            run_id: "run-1".into(),
            question_id: "q1".into(),
            revision: 1,
            target_id: "entry-1".into(),
            reason: QuestionReason::Intent,
            kind: QuestionKind::Text,
            title: "Title?".into(),
            context: "ctx".into(),
            affected: vec![],
            label: None,
            placeholder: None,
            max_length: Some(10),
            options: vec![],
            actions: vec![
                QuestionAction::Answer,
                QuestionAction::Later,
                QuestionAction::Skip,
            ],
        }
    }

    fn many_question() -> WorkQuestion {
        let mut q = text_question();
        q.kind = QuestionKind::Many;
        q.max_length = None;
        q.options = vec![
            QuestionOption {
                id: "a".into(),
                label: "A".into(),
                detail: None,
            },
            QuestionOption {
                id: "b".into(),
                label: "B".into(),
                detail: None,
            },
            QuestionOption {
                id: "c".into(),
                label: "C".into(),
                detail: None,
            },
        ];
        q
    }

    fn response(
        question: &WorkQuestion,
        action: QuestionAction,
        value: Option<WorkAnswerValue>,
    ) -> QuestionResponse {
        QuestionResponse {
            run_id: question.run_id.clone(),
            question_id: question.question_id.clone(),
            revision: question.revision,
            response_id: "resp-1".into(),
            action,
            value,
        }
    }

    #[test]
    fn later_bumps_revision_and_delayed_answer_uses_latest() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        let later = inbox
            .apply(response(&q, QuestionAction::Later, None))
            .unwrap();
        assert_eq!(later.state, QuestionState::Awaiting);
        assert_eq!(later.revision, 2);
        assert_eq!(inbox.question().revision, 2);

        // Stale revision 1 is rejected with the refresh message.
        let mut stale = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        stale.response_id = "resp-stale".into();
        let err = inbox.apply(stale).unwrap_err();
        assert!(
            err.contains("question has changed; refresh before answering"),
            "{err}"
        );

        // Answer at the latest revision succeeds and stores trimmed text.
        let mut delayed = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("  hi  ".into())),
        );
        delayed.revision = 2;
        delayed.response_id = "resp-2".into();
        let decision = inbox.apply(delayed).unwrap();
        assert_eq!(decision.state, QuestionState::Answered);
        assert_eq!(decision.revision, 3);
        assert_eq!(decision.value, Some(WorkAnswerValue::Text("hi".into())));
    }

    #[test]
    fn duplicate_response_id_same_content_returns_stored_decision() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        let first = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        let d1 = inbox.apply(first.clone()).unwrap();
        let d2 = inbox.apply(first).unwrap();
        assert_eq!(d1, d2);
        assert_eq!(d2.revision, 2);
    }

    #[test]
    fn duplicate_response_id_different_content_is_rejected() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("hi".into())),
            ))
            .unwrap();
        let mut different = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("bye".into())),
        );
        different.revision = 2;
        assert!(inbox.apply(different).is_err());
    }

    #[test]
    fn stale_revision_is_rejected() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        let mut stale = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        stale.revision = 99;
        let err = inbox.apply(stale).unwrap_err();
        assert!(err.contains("question has changed; refresh before answering"));
    }

    #[test]
    fn empty_response_id_and_unknown_question_are_rejected() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        let mut empty = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        empty.response_id = "  ".into();
        assert!(inbox.apply(empty).is_err());
        let mut unknown = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        unknown.question_id = "nope".into();
        assert!(inbox.apply(unknown).is_err());
        let mut unknown_run = response(
            &q,
            QuestionAction::Answer,
            Some(WorkAnswerValue::Text("hi".into())),
        );
        unknown_run.run_id = "other".into();
        assert!(inbox.apply(unknown_run).is_err());
    }

    #[test]
    fn many_answer_is_reordered_to_option_order_and_duplicates_rejected() {
        let q = many_question();
        let mut inbox = QuestionInbox::new(q.clone());
        let decision = inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Many(vec!["c".into(), "a".into()])),
            ))
            .unwrap();
        assert_eq!(
            decision.value,
            Some(WorkAnswerValue::Many(vec!["a".into(), "c".into()]))
        );

        let mut inbox2 = QuestionInbox::new(q.clone());
        assert!(inbox2
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Many(vec!["a".into(), "a".into()])),
            ))
            .is_err());
        let mut inbox3 = QuestionInbox::new(q.clone());
        assert!(inbox3
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Many(vec!["zzz".into()])),
            ))
            .is_err());
        let mut inbox4 = QuestionInbox::new(q.clone());
        assert!(inbox4
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Many(vec![])),
            ))
            .is_err());
    }

    #[test]
    fn text_answer_validation_and_action_gating() {
        let q = text_question();
        let mut inbox = QuestionInbox::new(q.clone());
        // Later must not carry a value.
        assert!(inbox
            .apply(response(
                &q,
                QuestionAction::Later,
                Some(WorkAnswerValue::Text("x".into()))
            ))
            .is_err());
        let mut inbox = QuestionInbox::new(q.clone());
        // Blank text rejected.
        assert!(inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("  ".into()))
            ))
            .is_err());
        let mut inbox = QuestionInbox::new(q.clone());
        // Over max_length rejected.
        assert!(inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("0123456789x".into()))
            ))
            .is_err());
        // Action not offered.
        let mut limited = text_question();
        limited.actions = vec![QuestionAction::Answer];
        let mut inbox = QuestionInbox::new(limited.clone());
        assert!(inbox
            .apply(response(&limited, QuestionAction::Skip, None))
            .is_err());
    }

    #[test]
    fn one_answer_must_be_an_option_id() {
        let mut q = many_question();
        q.kind = QuestionKind::One;
        let mut inbox = QuestionInbox::new(q.clone());
        assert!(inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("nope".into()))
            ))
            .is_err());
        let mut inbox = QuestionInbox::new(q.clone());
        let decision = inbox
            .apply(response(
                &q,
                QuestionAction::Answer,
                Some(WorkAnswerValue::Text("b".into())),
            ))
            .unwrap();
        assert_eq!(decision.value, Some(WorkAnswerValue::Text("b".into())));
    }

    #[test]
    fn json_string_answer_validates_against_pending_question_kind() {
        // The Wasm/JSON boundary carries a bare string for both text and
        // single-choice answers; it must validate against the pending
        // question's kind (and offered options), not be misread as text.
        let mut q = many_question();
        q.kind = QuestionKind::One;
        let later = serde_json::from_value::<QuestionResponse>(serde_json::json!({
            "runId": q.run_id, "questionId": q.question_id, "revision": q.revision,
            "responseId": "r-later", "action": "later"
        }))
        .unwrap();
        let mut inbox = QuestionInbox::new(q.clone());
        inbox.apply(later).unwrap();
        let latest_revision = inbox.current().revision;
        assert_eq!(latest_revision, q.revision + 1);
        let answer = serde_json::from_value::<QuestionResponse>(serde_json::json!({
            "runId": q.run_id, "questionId": q.question_id, "revision": latest_revision,
            "responseId": "r-one", "action": "answer", "value": "b"
        }))
        .unwrap();
        let decision = inbox.apply(answer).unwrap();
        assert_eq!(decision.state, QuestionState::Answered);
        assert_eq!(decision.value, Some(WorkAnswerValue::Text("b".into())));
        // A stale revision is rejected with the freshness wording, and an
        // array answer to a one-choice question is a format error.
        let mut stale_q = many_question();
        stale_q.kind = QuestionKind::One;
        let mut stale_inbox = QuestionInbox::new(stale_q.clone());
        let stale = serde_json::from_value::<QuestionResponse>(serde_json::json!({
            "runId": stale_q.run_id, "questionId": stale_q.question_id, "revision": 99,
            "responseId": "r-stale", "action": "answer", "value": "b"
        }))
        .unwrap();
        let stale_error = stale_inbox.apply(stale).unwrap_err();
        assert!(stale_error.contains("refresh"), "{stale_error}");
        let mut fmt_q = many_question();
        fmt_q.kind = QuestionKind::One;
        let mut fmt_inbox = QuestionInbox::new(fmt_q.clone());
        let bad_shape = serde_json::from_value::<QuestionResponse>(serde_json::json!({
            "runId": fmt_q.run_id, "questionId": fmt_q.question_id, "revision": fmt_q.revision,
            "responseId": "r-shape", "action": "answer", "value": ["a"]
        }))
        .unwrap();
        let shape_error = fmt_inbox.apply(bad_shape).unwrap_err();
        assert!(shape_error.contains("one answer value"), "{shape_error}");
    }

    #[test]
    fn decide_question_matrix() {
        use DialogueMode::*;
        use QuestionGate::*;
        use QuestionReason::*;
        for reason in [Intent, Required, Design] {
            assert_eq!(decide_question(Collaborate, reason), Ask);
        }
        assert_eq!(decide_question(Clarify, Intent), Ask);
        assert_eq!(decide_question(Clarify, Required), Ask);
        assert_eq!(decide_question(Clarify, Design), ContinueWithDefault);
        assert_eq!(decide_question(Off, Intent), NeedsInput);
        assert_eq!(decide_question(Off, Required), NeedsInput);
        assert_eq!(decide_question(Off, Design), ContinueWithDefault);
    }

    #[test]
    fn worker_scope_narrows_to_reads_and_never_commits() {
        let parent = WorkScope {
            space: "space-1".into(),
            operations: ["entry.create", "entry.get", "form.list", "sql.query"]
                .into_iter()
                .map(str::to_string)
                .collect(),
            may_commit: true,
        };
        let entry_child = worker_scope(&parent, WorkerKind::Entry);
        assert_eq!(entry_child.space, "space-1");
        assert!(!entry_child.may_commit);
        assert_eq!(
            entry_child.operations,
            ["entry.get", "form.list"]
                .into_iter()
                .map(str::to_string)
                .collect::<BTreeSet<_>>()
        );
        let tool_child = worker_scope(&parent, WorkerKind::Tool);
        assert!(!tool_child.may_commit);
        assert!(!tool_child.operations.contains("entry.create"));
        let mut with_manifest = parent.clone();
        with_manifest
            .operations
            .insert("tool.packages.revision.manifest".into());
        let tool_child = worker_scope(&with_manifest, WorkerKind::Tool);
        assert!(tool_child
            .operations
            .contains("tool.packages.revision.manifest"));
        let entry_child = worker_scope(&with_manifest, WorkerKind::Entry);
        assert!(!entry_child
            .operations
            .contains("tool.packages.revision.manifest"));
    }

    fn report(package_id: &str) -> ToolReport {
        ToolReport {
            package_id: package_id.into(),
            checks: [("package", true), ("render", true), ("interaction", true)]
                .into_iter()
                .map(|(check, passed)| Diagnostic {
                    check: check.into(),
                    passed,
                    detail: "ok".into(),
                })
                .collect(),
            image: Some(vec![1, 2, 3]),
        }
    }

    #[test]
    fn check_tool_report_binding() {
        assert_eq!(check_tool_report("pkg-1", &report("pkg-1")), (true, true));
        // Mismatched id.
        assert_eq!(check_tool_report("pkg-1", &report("pkg-2")), (false, false));
        // Failed check.
        let mut failed = report("pkg-1");
        failed.checks[1].passed = false;
        assert_eq!(check_tool_report("pkg-1", &failed), (false, true));
        // Duplicate check names.
        let mut dup = report("pkg-1");
        dup.checks.push(dup.checks[0].clone());
        assert!(!check_tool_report("pkg-1", &dup).0);
        // Missing required check.
        let mut missing = report("pkg-1");
        missing.checks.retain(|d| d.check != "interaction");
        assert!(!check_tool_report("pkg-1", &missing).0);
        // Oversized image is not usable but report stays publishable.
        let mut big = report("pkg-1");
        big.image = Some(vec![0; TOOL_REPORT_MAX_IMAGE_BYTES + 1]);
        assert_eq!(check_tool_report("pkg-1", &big), (true, false));
        // Missing image.
        let mut no_image = report("pkg-1");
        no_image.image = None;
        assert_eq!(check_tool_report("pkg-1", &no_image), (true, false));
    }

    #[test]
    fn model_settings_validation() {
        let settings = ModelSettings {
            endpoint_id: "ep".into(),
            model_id: "m".into(),
            effort: None,
            max_output_tokens: None,
        };
        // Provider-default effort is fine even with no supported efforts.
        assert!(settings.validate(&[], 1000, 16).is_ok());
        // Explicit unsupported effort rejected.
        let explicit = ModelSettings {
            effort: Some("extreme".into()),
            ..settings.clone()
        };
        assert!(explicit.validate(&["low".into()], 1000, 16).is_err());
        assert!(explicit.validate(&["extreme".into()], 1000, 16).is_ok());
        // Token bounds.
        let too_small = ModelSettings {
            max_output_tokens: Some(8),
            ..settings.clone()
        };
        assert!(too_small.validate(&[], 1000, 16).is_err());
        let too_big = ModelSettings {
            max_output_tokens: Some(2000),
            ..settings
        };
        assert!(too_big.validate(&[], 1000, 16).is_err());
        let edges = ModelSettings {
            endpoint_id: "ep".into(),
            model_id: "m".into(),
            effort: None,
            max_output_tokens: Some(16),
        };
        assert!(edges.validate(&[], 1000, 16).is_ok());
        let at_max = ModelSettings {
            max_output_tokens: Some(1000),
            ..edges
        };
        assert!(at_max.validate(&[], 1000, 16).is_ok());
    }

    #[test]
    fn work_wire_names_are_camel_case() {
        let q = text_question();
        let value = serde_json::to_value(&q).unwrap();
        assert!(value.get("runId").is_some(), "{value}");
        assert!(value.get("questionId").is_some());
        assert!(value.get("targetId").is_some());
        assert!(value.get("maxLength").is_some());
        let decoded: WorkQuestion = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, q);
        // Answer values: text/one serialize as string, many as array.
        assert_eq!(
            serde_json::to_value(WorkAnswerValue::Text("x".into())).unwrap(),
            serde_json::json!("x")
        );
        assert_eq!(
            serde_json::to_value(WorkAnswerValue::Text("a".into())).unwrap(),
            serde_json::json!("a")
        );
        assert_eq!(
            serde_json::to_value(WorkAnswerValue::Many(vec!["a".into()])).unwrap(),
            serde_json::json!(["a"])
        );
    }
}
