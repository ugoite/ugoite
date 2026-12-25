use crate::{
    cli_config::{resolve_command_target, SpaceTarget},
    http,
    tool_host::{self, LaunchTool},
};
use anyhow::{Context, Result};
use clap::{Args, Subcommand};
use serde_json::Value;
use ugoite_domain::tool::HTML_TOOL_SEMANTIC_ROLE;
use ugoite_iceberg::service::UgoiteService;

#[derive(Args)]
pub struct ToolCmd {
    #[command(subcommand)]
    pub sub: ToolSubCmd,
}

#[derive(Subcommand)]
pub enum ToolSubCmd {
    /// Open a saved HTML Tool in a short-lived local Ugoite window.
    Open {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        /// Open this exact historical revision (read-only).
        #[arg(long, value_name = "REVISION_ID")]
        revision: Option<String>,
    },
}

pub async fn run(
    command: ToolCmd,
    explicit_config: Option<&std::path::Path>,
    context_override: Option<&str>,
) -> Result<()> {
    match command.sub {
        ToolSubCmd::Open { entry_id, revision } => {
            let target = resolve_command_target(explicit_config, context_override, "tool open")?;
            open(target, entry_id, revision).await
        }
    }
}

async fn open(
    target: SpaceTarget,
    entry_id: String,
    requested_revision: Option<String>,
) -> Result<()> {
    let (space_id, current_entry) = match &target {
        SpaceTarget::Core { root, space_id } => {
            let service = UgoiteService::new_without_background_refresh(root)?;
            (
                space_id.clone(),
                service.get_entry(space_id, &entry_id).await?,
            )
        }
        SpaceTarget::Remote { space_uid, .. } => {
            let current = http::execute_for_target(
                &target,
                "entry.get",
                serde_json::json!({ "space_id": space_uid, "entry_id": entry_id }),
                None,
            )
            .await?;
            (space_uid.clone(), current)
        }
    };
    let current_revision = current_entry
        .get("revision_id")
        .and_then(Value::as_str)
        .filter(|revision| !revision.is_empty())
        .context("Entry response is missing its current revision")?;
    let current_revision = canonical_revision_id(current_revision)
        .context("Entry response has an invalid current revision")?;
    let revision_id = requested_revision.unwrap_or_else(|| current_revision.clone());
    let revision_id = canonical_revision_id(&revision_id).context("REVISION_ID must be a UUID")?;
    let revision = match &target {
        SpaceTarget::Core { root, .. } => {
            UgoiteService::new_without_background_refresh(root)?
                .entry_revision(&space_id, &entry_id, &revision_id)
                .await?
        }
        SpaceTarget::Remote { .. } => {
            http::execute_for_target(
                &target,
                "entry.revision",
                serde_json::json!({
                    "space_id": space_id,
                    "entry_id": entry_id,
                    "revision_id": revision_id,
                }),
                None,
            )
            .await?
        }
    };
    let source = html_tool_source(&revision)?;
    let source_bytes = source.len();
    if source_bytes > 1_000_000 {
        anyhow::bail!("Tool source exceeds the 1 MB limit");
    }
    tool_host::serve(
        target,
        LaunchTool {
            space_id,
            entry_id,
            read_only: revision_id != current_revision,
            revision_id,
            source,
        },
    )
    .await
}

fn canonical_revision_id(value: &str) -> Result<String> {
    Ok(uuid::Uuid::parse_str(value)?.to_string())
}

fn html_tool_source(revision: &Value) -> Result<String> {
    let definitions = revision
        .get("form_definition")
        .and_then(|form| form.get("fields"))
        .and_then(Value::as_object)
        .context("Entry revision has no captured Form definition")?;
    let sources = definitions
        .iter()
        .filter(|(_, definition)| {
            definition.get("semantic_role").and_then(Value::as_str) == Some(HTML_TOOL_SEMANTIC_ROLE)
        })
        .collect::<Vec<_>>();
    let [(field_name, definition)] = sources.as_slice() else {
        anyhow::bail!("Entry revision is not an HTML Tool");
    };
    if definition.get("type").and_then(Value::as_str) != Some("string") {
        anyhow::bail!("HTML Tool source field must have string type");
    }
    revision
        .get("fields")
        .and_then(|fields| fields.get(*field_name))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .context("HTML Tool source is missing from this revision")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_source_comes_from_the_exact_revision_form_snapshot() -> Result<()> {
        let revision = serde_json::json!({
            "form_definition": {
                "fields": {
                    "html": { "type": "string", "semantic_role": HTML_TOOL_SEMANTIC_ROLE },
                    "label": { "type": "string" }
                }
            },
            "fields": { "html": "<form></form>", "label": "Expense" }
        });
        assert_eq!(html_tool_source(&revision)?, "<form></form>");
        Ok(())
    }

    #[test]
    fn tool_source_rejects_missing_or_ambiguous_semantic_fields() {
        let missing = serde_json::json!({
            "form_definition": { "fields": { "label": { "type": "string" } } },
            "fields": { "label": "Expense" }
        });
        assert!(html_tool_source(&missing).is_err());

        let ambiguous = serde_json::json!({
            "form_definition": { "fields": {
                "html": { "type": "string", "semantic_role": HTML_TOOL_SEMANTIC_ROLE },
                "markup": { "type": "string", "semantic_role": HTML_TOOL_SEMANTIC_ROLE }
            } },
            "fields": { "html": "one", "markup": "two" }
        });
        assert!(html_tool_source(&ambiguous).is_err());
    }

    #[test]
    fn revision_ids_are_canonicalized_before_current_revision_comparison() -> Result<()> {
        let current_revision = canonical_revision_id("0192d3e2-06a5-7a10-9f01-18fb567f311e")?;
        let requested_revision = canonical_revision_id("0192D3E2-06A5-7A10-9F01-18FB567F311E")?;
        assert_eq!(requested_revision, current_revision);
        Ok(())
    }
}
