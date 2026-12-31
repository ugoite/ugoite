//! Portable, client-side control-plane semantics for Konase.
//!
//! This crate intentionally owns no UI, async runtime, network, filesystem,
//! storage, or model-provider implementation. Hosts execute the serializable
//! effects returned by the step function and send resulting events back into
//! the same deterministic state transition function.

mod agent_runtime;
mod context;
mod contract;
mod engine;
pub mod work_engine;

pub(crate) use context::{has_projection_compaction_marker, normalize_selected_resource_contents};

pub use agent_runtime::{
    AgentAction, AgentRuntime, AgentRuntimeError, AgentRuntimeInput, ModelMessage, ModelRequest,
    ModelResult, ModelTool, ModelToolCall,
};
pub use context::{
    ContextBuildRequest, ContextBuilder, ContextLimits, ResourceAdmission, ResourceAdmissionReason,
    ResourceAdmissionStatus, MAX_CONTEXT_CAPABILITY_JSON_BYTES, MAX_CONTEXT_JSON_BYTES,
    MAX_SELECTED_RESOURCES,
};
pub use contract::{
    effective_capability_effect, mutation_receipt_is_valid, write_preview, WritePreview,
};
pub use engine::{
    normalize_state, step, AgentProgress, Capability, CapabilityEffect, ConfirmationRequest,
    ConfirmationResult, ContextCapsule, HostError, Job, JobOutcome, JobRequest, JobSpec, JobStatus,
    KnowledgeOutcome, KonaseEffect, KonaseError, KonaseEvent, KonaseOutput, KonaseState,
    McpRequest, McpResult, Observation, ObservationKind, PendingEffect, ResourceContent,
    ResourceReference, SessionStatus, StepResult, UserRequest, Work, WorkStatus,
    MAX_STATE_JSON_BYTES, MAX_STATE_OBSERVATIONS,
};

/// Version for portable Konase JSON semantics, independent of Ugoite REST.
///
/// Version 3 adds explicitly selected resource contents to UserSubmitted and
/// admission metadata to StartJob. An omitted selection remains empty. Older
/// internal state is not migrated.
pub const KONASE_PROTOCOL_VERSION: u32 = 3;

/// Version for the sans-IO Work engine state/effect semantics.
pub const WORK_PROTOCOL_VERSION: u32 = 1;

pub use work_engine::{
    outcome_of, step as work_step, FrozenWrite, WorkEffectOut, WorkInput, WorkMessage,
    WorkModelCall, WorkPermit, WorkState, WorkStateStatus, WorkStepResult,
};
