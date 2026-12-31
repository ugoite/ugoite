//! Sans-IO [`ugoite_konase::AgentRuntime`] implementation (formerly
//! Rig-backed; the Rig dependency was removed).
//!
//! This adapter is its own per-Job state machine. It stops at model and tool
//! boundaries so the CLI or browser host remains the owner of provider and
//! MCP I/O. There is deliberately **no fixed turn limit**: the run continues
//! until the model completes, the host fails, a write is denied, or the host
//! stops it. State is dropped when a Job completes and is never part of the
//! portable Konase state.

use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use ugoite_konase::{
    AgentAction, AgentRuntime, AgentRuntimeError, AgentRuntimeInput, ContextCapsule, JobOutcome,
    JobSpec, McpRequest, McpResult, ModelMessage, ModelRequest, ModelResult, ModelTool,
};

#[derive(Debug)]
enum PendingStep {
    Model {
        request_id: String,
    },
    Tool {
        request_id: String,
        call_id: String,
        name: String,
    },
    Confirmation {
        request: McpRequest,
        call_id: String,
        name: String,
    },
}

#[derive(Debug)]
struct QueuedToolCall {
    call_id: String,
    name: String,
    arguments: BTreeMap<String, Value>,
    effect: Option<ugoite_konase::CapabilityEffect>,
}

/// A fresh sans-IO agent run for the active Konase Job. Kept the historic
/// `RigAgentRuntime` name for host compatibility.
#[derive(Debug, Default)]
pub struct RigAgentRuntime {
    job_id: Option<String>,
    work_id: Option<String>,
    tools: Vec<ModelTool>,
    pending: Option<PendingStep>,
    queued_tools: VecDeque<QueuedToolCall>,
    history: Vec<ModelMessage>,
    tool_results: Vec<ModelMessage>,
    mcp_sequence: u64,
    model_sequence: u64,
}

impl RigAgentRuntime {
    fn error(kind: &str, message: impl Into<String>) -> AgentRuntimeError {
        AgentRuntimeError::new(kind, message)
    }

    fn active_job_id(&self) -> Result<&str, AgentRuntimeError> {
        self.job_id
            .as_deref()
            .ok_or_else(|| Self::error("inactive", "agent runtime has no active Job"))
    }

    fn active_work_id(&self) -> Result<&str, AgentRuntimeError> {
        self.work_id
            .as_deref()
            .ok_or_else(|| Self::error("inactive", "agent runtime has no active Work"))
    }

    fn clear(&mut self) {
        self.job_id = None;
        self.work_id = None;
        self.tools.clear();
        self.pending = None;
        self.queued_tools.clear();
        self.history.clear();
        self.tool_results.clear();
        self.mcp_sequence = 0;
        self.model_sequence = 0;
    }

    fn call_model(&mut self, prompt: String) -> Result<AgentAction, AgentRuntimeError> {
        self.model_sequence = self.model_sequence.saturating_add(1);
        let request_id = format!("{}:model:{}", self.active_job_id()?, self.model_sequence);
        self.pending = Some(PendingStep::Model {
            request_id: request_id.clone(),
        });
        Ok(AgentAction::CallModel(ModelRequest {
            request_id,
            prompt,
            history: self.history.clone(),
            tools: self.tools.clone(),
        }))
    }

    fn next_action(&mut self) -> Result<AgentAction, AgentRuntimeError> {
        if let Some(call) = self.queued_tools.pop_front() {
            self.mcp_sequence = self.mcp_sequence.saturating_add(1);
            let request_id = format!("{}:mcp:{}", self.active_job_id()?, self.mcp_sequence);
            let mut request = McpRequest {
                request_id,
                server: "ugoite".into(),
                operation: call.name.to_string(),
                arguments: call.arguments,
                effect: call.effect,
            };
            let effect = effective_effect(&request)?;
            request.effect = Some(effect);
            match effect {
                ugoite_konase::CapabilityEffect::Read => {
                    self.pending = Some(PendingStep::Tool {
                        request_id: request.request_id.clone(),
                        call_id: call.call_id,
                        name: call.name,
                    });
                    return Ok(AgentAction::CallMcp(request));
                }
                ugoite_konase::CapabilityEffect::Write => {
                    let preview = ugoite_konase::write_preview(
                        &request.request_id,
                        self.active_work_id()?,
                        "authorized-space",
                        &request.operation,
                        &request.arguments.clone().into_iter().collect(),
                    )
                    .map_err(|message| AgentRuntimeError::new("invalid_write_preview", message))?;
                    let reason = if preview.action == "undo" {
                        preview.summary
                    } else {
                        format!(
                            "{} in the authorized Space; Form {}{}. {}",
                            if preview.action == "update" {
                                "Update"
                            } else {
                                "Create"
                            },
                            preview.form.as_deref().unwrap_or("from the existing Entry"),
                            preview
                                .entry_id_label
                                .as_deref()
                                .map(|id| format!("; Entry {id}"))
                                .unwrap_or_default(),
                            preview.summary
                        )
                    };
                    self.pending = Some(PendingStep::Confirmation {
                        request: request.clone(),
                        call_id: call.call_id,
                        name: call.name,
                    });
                    return Ok(AgentAction::AskConfirmation(
                        ugoite_konase::ConfirmationRequest {
                            request_id: request.request_id,
                            operation: request.operation,
                            reason,
                        },
                    ));
                }
            }
        }

        // The queue is empty: ask the model again. Callers that just drained
        // tool results go through `call_model` directly with those results as
        // the prompt; this fallback only guards the queue-pop path.
        self.call_model(String::new())
    }

    fn model_completed(&mut self, result: ModelResult) -> Result<AgentAction, AgentRuntimeError> {
        let PendingStep::Model { request_id } = self
            .pending
            .take()
            .ok_or_else(|| Self::error("unexpected_model_result", "no model request is pending"))?
        else {
            return Err(Self::error(
                "unexpected_model_result",
                "model result arrived while an MCP request was pending",
            ));
        };
        if request_id != result.request_id {
            self.pending = Some(PendingStep::Model { request_id });
            return Err(Self::error(
                "unexpected_model_result",
                "model result does not match the pending request",
            ));
        }
        // Validate the whole batch before queueing anything, so a bad call
        // can never leak a partial MCP dispatch.
        for call in &result.tool_calls {
            if !call.arguments.is_object() {
                return Err(Self::error(
                    "invalid_tool_arguments",
                    "model tool arguments must be a JSON object",
                ));
            }
            if !self.tools.iter().any(|tool| tool.name == call.name) {
                return Err(Self::error(
                    "unknown_tool",
                    "model response requested an unavailable tool",
                ));
            }
        }
        let text = result.text.filter(|text| !text.is_empty());
        if result.tool_calls.is_empty() {
            let Some(summary) = text else {
                return Err(Self::error(
                    "empty_model_result",
                    "model result must contain text or a tool call",
                ));
            };
            let job_id = self.active_job_id()?.to_owned();
            let meaningful = !summary.trim().is_empty();
            self.clear();
            return Ok(AgentAction::Complete(JobOutcome {
                job_id,
                meaningful,
                summary,
            }));
        }
        self.history.push(ModelMessage::Assistant {
            content: text.unwrap_or_default(),
            tool_calls: result.tool_calls.clone(),
        });
        self.queued_tools = result
            .tool_calls
            .into_iter()
            .map(|call| QueuedToolCall {
                effect: self
                    .tools
                    .iter()
                    .find(|tool| tool.name == call.name)
                    .and_then(|tool| tool.effect),
                call_id: call.id,
                name: call.name,
                arguments: call
                    .arguments
                    .as_object()
                    .expect("validated object above")
                    .clone()
                    .into_iter()
                    .collect(),
            })
            .collect();
        self.next_action()
    }

    fn mcp_completed(&mut self, result: McpResult) -> Result<AgentAction, AgentRuntimeError> {
        let PendingStep::Tool {
            request_id,
            call_id,
            name,
        } = self
            .pending
            .take()
            .ok_or_else(|| Self::error("unexpected_mcp_result", "no MCP request is pending"))?
        else {
            return Err(Self::error(
                "unexpected_mcp_result",
                "MCP result arrived while a model request was pending",
            ));
        };
        if request_id != result.request_id {
            self.pending = Some(PendingStep::Tool {
                request_id,
                call_id,
                name,
            });
            return Err(Self::error(
                "unexpected_mcp_result",
                "MCP result does not match the pending request",
            ));
        }
        let content = serde_json::to_string(&result)
            .map_err(|error| Self::error("serialization", error.to_string()))?;
        let tool_message = ModelMessage::Tool {
            call_id,
            name,
            content,
        };
        self.history.push(tool_message.clone());
        self.tool_results.push(tool_message);
        if !self.queued_tools.is_empty() {
            return self.next_action();
        }

        let prompt = self
            .tool_results
            .iter()
            .map(|message| match message {
                ModelMessage::Tool { content, .. } => content.clone(),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join("\n");
        self.tool_results.clear();
        self.call_model(prompt)
    }

    fn confirmation_completed(
        &mut self,
        result: ugoite_konase::ConfirmationResult,
    ) -> Result<AgentAction, AgentRuntimeError> {
        let Some(PendingStep::Confirmation {
            request,
            call_id,
            name,
        }) = self.pending.take()
        else {
            return Err(Self::error(
                "unexpected_confirmation",
                "no write confirmation is pending",
            ));
        };
        if request.request_id != result.request_id {
            self.pending = Some(PendingStep::Confirmation {
                request,
                call_id,
                name,
            });
            return Err(Self::error(
                "unexpected_confirmation",
                "confirmation does not match the pending write",
            ));
        }
        if !result.approved {
            self.clear();
            return Err(Self::error("write_denied", "Konase write was denied"));
        }
        self.pending = Some(PendingStep::Tool {
            request_id: request.request_id.clone(),
            call_id,
            name,
        });
        Ok(AgentAction::CallMcp(request))
    }
}

impl AgentRuntime for RigAgentRuntime {
    fn start(
        &mut self,
        job: JobSpec,
        context: ContextCapsule,
    ) -> Result<AgentAction, AgentRuntimeError> {
        if self.job_id.is_some() {
            return Err(Self::error(
                "already_running",
                "agent runtime can execute only one Job at a time",
            ));
        }
        let tools = context
            .available_capabilities
            .iter()
            .filter_map(|capability| {
                capability
                    .input_schema
                    .clone()
                    .map(|input_schema| ModelTool {
                        name: capability.name.clone(),
                        description: capability.description.clone(),
                        input_schema,
                        effect: capability.effect,
                    })
            })
            .collect::<Vec<_>>();
        let prompt = serde_json::to_string(&context)
            .map_err(|error| Self::error("serialization", error.to_string()))?;
        let prompt = format!("Job goal: {}\nContext: {prompt}", job.goal);
        self.job_id = Some(job.id);
        self.work_id = Some(job.work_id);
        self.tools = tools;
        self.pending = None;
        self.queued_tools.clear();
        self.history.clear();
        self.tool_results.clear();
        self.mcp_sequence = 0;
        self.model_sequence = 0;
        // Initial request: the prompt carries the Job goal and context; the
        // history stays empty until the model first responds.
        self.call_model(prompt)
    }

    fn resume(&mut self, input: AgentRuntimeInput) -> Result<AgentAction, AgentRuntimeError> {
        match input {
            AgentRuntimeInput::ModelCompleted(result) => self.model_completed(result),
            AgentRuntimeInput::McpCompleted(result) => self.mcp_completed(result),
            AgentRuntimeInput::ConfirmationCompleted(result) => self.confirmation_completed(result),
            AgentRuntimeInput::HostFailed(error) => {
                self.clear();
                Err(Self::error(error.kind.as_str(), error.message))
            }
        }
    }
}

fn effective_effect(
    request: &McpRequest,
) -> Result<ugoite_konase::CapabilityEffect, AgentRuntimeError> {
    ugoite_konase::effective_capability_effect(&request.operation, request.effect).map_err(
        |message| {
            let kind = if request.effect == Some(ugoite_konase::CapabilityEffect::Write) {
                "unsupported_write"
            } else {
                "unknown_effect"
            };
            AgentRuntimeError::new(kind, message)
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::BTreeMap;
    use ugoite_konase::{
        Capability, CapabilityEffect, Observation, ObservationKind, ResourceContent,
        ResourceReference,
    };

    fn job() -> JobSpec {
        JobSpec {
            id: "job-1".into(),
            work_id: "work-1".into(),
            goal: "find and summarize notes".into(),
            expected_response_schema: None,
        }
    }

    fn context() -> ContextCapsule {
        ContextCapsule {
            work_goal: "find and summarize notes".into(),
            job_goal: "find and summarize notes".into(),
            current_strategy_summary: None,
            relevant_observations: vec![],
            available_capabilities: vec![Capability {
                name: "ugoite.search".into(),
                description: "search entries".into(),
                input_schema: Some(serde_json::json!({
                    "type": "object",
                    "properties": {"q": {"type": "string"}},
                    "required": ["q"]
                })),
                effect: Some(CapabilityEffect::Read),
            }],
            selected_resource_contents: vec![],
            safety_hints: vec![],
            expected_response_schema: None,
        }
    }

    fn context_with_writes() -> ContextCapsule {
        let mut context = context();
        context.available_capabilities.push(Capability {
            name: "ugoite.save".into(),
            description: "Save a structured Entry".into(),
            input_schema: Some(serde_json::json!({"type":"object"})),
            effect: None,
        });
        context
    }

    #[test]
    fn capability_schema_reaches_model_request_unchanged() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(request) = runtime.start(job(), context()).unwrap() else {
            panic!("expected initial model call");
        };

        assert_eq!(
            request.tools[0].input_schema,
            serde_json::json!({
                "type": "object",
                "properties": {"q": {"type": "string"}},
                "required": ["q"]
            })
        );
    }

    #[test]
    fn selected_context_reaches_initial_model_request_within_prompt_limit() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../ugoite-konase/fixtures/selected-context.json"
        ))
        .unwrap();
        let selected: Vec<ResourceContent> =
            serde_json::from_value(fixture["selected"].clone()).unwrap();
        let mut context = context();
        context.work_goal = "w".repeat(1_024);
        context.job_goal = "j".repeat(1_024);
        context.selected_resource_contents = selected;
        let mut job = job();
        job.goal = "g".repeat(3_500);

        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(request) = runtime.start(job, context).unwrap() else {
            panic!("expected the initial model request");
        };

        assert!(request.prompt.contains("ugoite://form/"));
        assert!(request.prompt.contains("Expense"));
        assert!(request.prompt.contains("amount: 125"));
        assert!(request.prompt.chars().count() <= 8_192);
    }

    #[test]
    fn model_tool_call_becomes_mcp_call() {
        let mut runtime = RigAgentRuntime::default();
        let first = runtime.start(job(), context()).unwrap();
        let AgentAction::CallModel(request) = first else {
            panic!("expected initial model call");
        };
        let next = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: request.request_id,
                text: None,
                tool_calls: vec![ugoite_konase::ModelToolCall {
                    id: "call-1".into(),
                    name: "ugoite.search".into(),
                    arguments: serde_json::json!({"query": "WebAssembly"}),
                }],
            }))
            .unwrap();
        let AgentAction::CallMcp(request) = next else {
            panic!("expected MCP call");
        };
        assert_eq!(request.operation, "ugoite.search");
        assert_eq!(request.effect, Some(CapabilityEffect::Read));
        assert_eq!(request.arguments["query"], "WebAssembly");
    }

    #[test]
    fn each_queued_save_requires_a_distinct_confirmation_and_keeps_its_arguments() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(model) = runtime.start(job(), context_with_writes()).unwrap()
        else {
            panic!("expected initial model call");
        };
        let save_a = serde_json::json!({"form":"Note", "fields":{"title":"Private title", "api_token":"credential-value"}});
        let save_b = serde_json::json!({"id":"entry-b", "fields":{"title":"B"}});
        let AgentAction::AskConfirmation(confirmation_a) = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: model.request_id,
                text: None,
                tool_calls: vec![
                    ugoite_konase::ModelToolCall {
                        id: "a".into(),
                        name: "ugoite.save".into(),
                        arguments: save_a.clone(),
                    },
                    ugoite_konase::ModelToolCall {
                        id: "b".into(),
                        name: "ugoite.save".into(),
                        arguments: save_b.clone(),
                    },
                ],
            }))
            .unwrap()
        else {
            panic!("expected first write confirmation");
        };
        assert!(confirmation_a.reason.contains("Form Note"));
        assert!(confirmation_a.reason.contains("title: text (13 chars)"));
        assert!(confirmation_a.reason.contains("api_token: [hidden]"));
        assert!(!confirmation_a.reason.contains("Private title"));
        assert!(!confirmation_a.reason.contains("credential-value"));
        assert!(!confirmation_a
            .reason
            .contains("replace the complete structured field map"));
        let AgentAction::CallMcp(first) = runtime
            .resume(AgentRuntimeInput::ConfirmationCompleted(
                ugoite_konase::ConfirmationResult {
                    request_id: confirmation_a.request_id.clone(),
                    approved: true,
                },
            ))
            .unwrap()
        else {
            panic!("approved save should produce the held MCP request")
        };
        assert_eq!(
            serde_json::Value::Object(first.arguments.clone().into_iter().collect()),
            save_a
        );
        let AgentAction::AskConfirmation(confirmation_b) = runtime
            .resume(AgentRuntimeInput::McpCompleted(McpResult {
                request_id: first.request_id,
                operation: first.operation,
                success: true,
                observation: None,
                resources: vec![],
                resource_contents: vec![],
                error: None,
            }))
            .unwrap()
        else {
            panic!("second write needs a new confirmation")
        };
        assert_ne!(confirmation_a.request_id, confirmation_b.request_id);
        assert!(confirmation_b.reason.contains("Entry entry-b"));
        assert!(confirmation_b
            .reason
            .contains("replace the complete structured field map"));
        assert!(runtime
            .resume(AgentRuntimeInput::ConfirmationCompleted(
                ugoite_konase::ConfirmationResult {
                    request_id: confirmation_b.request_id,
                    approved: false
                }
            ))
            .is_err());
        assert!(runtime.job_id.is_none());
    }

    #[test]
    fn write_effect_without_safe_preview_is_rejected() {
        let request = McpRequest {
            request_id: "id".into(),
            server: "ugoite".into(),
            operation: "other.write".into(),
            arguments: BTreeMap::new(),
            effect: Some(CapabilityEffect::Write),
        };
        assert_eq!(
            effective_effect(&request).unwrap_err().kind,
            "unsupported_write"
        );
        let mut unknown = request;
        unknown.effect = None;
        assert_eq!(
            effective_effect(&unknown).unwrap_err().kind,
            "unknown_effect"
        );
    }

    #[test]
    fn multiple_model_tool_calls_are_executed_in_order_and_results_are_batched() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(model) = runtime.start(job(), context()).unwrap() else {
            panic!("expected initial model call");
        };
        let AgentAction::CallMcp(first) = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: model.request_id,
                text: None,
                tool_calls: vec![
                    ugoite_konase::ModelToolCall {
                        id: "call-1".into(),
                        name: "ugoite.search".into(),
                        arguments: serde_json::json!({"query": "first"}),
                    },
                    ugoite_konase::ModelToolCall {
                        id: "call-2".into(),
                        name: "ugoite.search".into(),
                        arguments: serde_json::json!({"query": "second"}),
                    },
                ],
            }))
            .unwrap()
        else {
            panic!("expected first MCP call");
        };
        assert_eq!(first.arguments["query"], "first");

        let first_request_id = first.request_id.clone();
        let AgentAction::CallMcp(second) = runtime
            .resume(AgentRuntimeInput::McpCompleted(McpResult {
                request_id: first_request_id,
                operation: first.operation.clone(),
                success: false,
                observation: None,
                resources: vec![],
                resource_contents: vec![],
                error: Some("first call failed".into()),
            }))
            .unwrap()
        else {
            panic!("expected second MCP call");
        };
        assert_eq!(second.arguments["query"], "second");

        let first_request_id = first.request_id;
        let second_request_id = second.request_id.clone();
        let AgentAction::CallModel(next_model) = runtime
            .resume(AgentRuntimeInput::McpCompleted(McpResult {
                request_id: second_request_id.clone(),
                operation: second.operation,
                success: true,
                observation: None,
                resources: vec![],
                resource_contents: vec![],
                error: None,
            }))
            .unwrap()
        else {
            panic!("expected one model call after the whole batch");
        };
        assert!(next_model.prompt.contains("first call failed"));
        assert!(next_model.prompt.contains(&first_request_id));
        assert!(next_model.prompt.contains(&second_request_id));
    }

    #[test]
    fn invalid_tool_call_in_batch_fails_before_emitting_any_mcp_call() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(model) = runtime.start(job(), context()).unwrap() else {
            panic!("expected initial model call");
        };
        let error = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: model.request_id,
                text: None,
                tool_calls: vec![
                    ugoite_konase::ModelToolCall {
                        id: "call-1".into(),
                        name: "ugoite.search".into(),
                        arguments: serde_json::json!({"query": "valid"}),
                    },
                    ugoite_konase::ModelToolCall {
                        id: "call-2".into(),
                        name: "ugoite.search".into(),
                        arguments: serde_json::json!(["not", "an", "object"]),
                    },
                ],
            }))
            .expect_err("the whole batch must be validated before execution");

        assert_eq!(error.kind, "invalid_tool_arguments");
        assert!(runtime.pending.is_none());
        assert!(runtime.queued_tools.is_empty());
        assert_eq!(runtime.mcp_sequence, 0);
    }

    #[test]
    fn non_object_model_arguments_fail_before_emitting_mcp_calls() {
        for arguments in [
            serde_json::Value::Null,
            serde_json::Value::String(r#"{"query":"normalized object"}"#.into()),
        ] {
            let mut runtime = RigAgentRuntime::default();
            let AgentAction::CallModel(model) = runtime.start(job(), context()).unwrap() else {
                panic!("expected initial model call");
            };

            let error = runtime
                .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                    request_id: model.request_id,
                    text: None,
                    tool_calls: vec![ugoite_konase::ModelToolCall {
                        id: "call-1".into(),
                        name: "ugoite.search".into(),
                        arguments,
                    }],
                }))
                .expect_err("non-object arguments must be rejected before Rig normalizes them");

            assert_eq!(error.kind, "invalid_tool_arguments");
            assert!(runtime.pending.is_none());
            assert!(runtime.queued_tools.is_empty());
            assert_eq!(runtime.mcp_sequence, 0);
        }
    }

    #[test]
    fn unavailable_tool_does_not_enter_rig_invalid_tool_recovery() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(model) = runtime.start(job(), context()).unwrap() else {
            panic!("expected initial model call");
        };

        let error = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: model.request_id,
                text: None,
                tool_calls: vec![ugoite_konase::ModelToolCall {
                    id: "call-1".into(),
                    name: "ugoite.unknown".into(),
                    arguments: serde_json::json!({}),
                }],
            }))
            .expect_err("the current adapter does not resolve unavailable tools");

        assert_eq!(error.kind, "unknown_tool");
        assert!(runtime.pending.is_none());
    }

    #[test]
    fn mcp_result_becomes_final_completion() {
        let mut runtime = RigAgentRuntime::default();
        let AgentAction::CallModel(request) = runtime.start(job(), context()).unwrap() else {
            panic!("expected initial model call");
        };
        let AgentAction::CallMcp(mcp) = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: request.request_id,
                text: None,
                tool_calls: vec![ugoite_konase::ModelToolCall {
                    id: "call-1".into(),
                    name: "ugoite.search".into(),
                    arguments: serde_json::json!({"query": "WebAssembly"}),
                }],
            }))
            .unwrap()
        else {
            panic!("expected MCP call");
        };
        let AgentAction::CallModel(next_model) = runtime
            .resume(AgentRuntimeInput::McpCompleted(McpResult {
                request_id: mcp.request_id,
                operation: mcp.operation,
                success: true,
                observation: Some(Observation {
                    id: "observation-1".into(),
                    kind: ObservationKind::Mcp,
                    summary: "one note found".into(),
                    facts: BTreeMap::new(),
                    resource_references: vec![ResourceReference {
                        uri: "ugoite://entry/1".into(),
                        label: None,
                    }],
                }),
                resources: vec![],
                resource_contents: vec![],
                error: None,
            }))
            .unwrap()
        else {
            panic!("expected second model call");
        };
        let AgentAction::Complete(outcome) = runtime
            .resume(AgentRuntimeInput::ModelCompleted(ModelResult {
                request_id: next_model.request_id,
                text: Some("Found one WebAssembly note.".into()),
                tool_calls: vec![],
            }))
            .unwrap()
        else {
            panic!("expected completion");
        };
        assert_eq!(outcome.job_id, "job-1");
        assert_eq!(outcome.summary, "Found one WebAssembly note.");
        assert!(runtime.job_id.is_none());
    }
}
