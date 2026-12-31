use crate::cli_config::{resolve_command_target, SpaceTarget};
use crate::commands::entry_query::EntryListOptions;
use crate::http;
use crate::output::{
    effective_format, emit_mutation, emit_success, render_receipt, stdout_style, Format,
    MutationReceipt, UsageError,
};
use anyhow::Result;
use clap::{Args, Subcommand};
use ugoite_iceberg::service::UgoiteService;

#[derive(Args)]
pub struct EntryCmd {
    /// Output format (default: table when TTY, json when piped)
    #[arg(short = 'o', long, value_enum, global = true)]
    pub format: Option<Format>,
    #[command(subcommand)]
    pub sub: EntrySubCmd,
}

#[derive(Subcommand)]
pub enum EntrySubCmd {
    /// List entries in a space
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    List {
        #[arg(
            long,
            value_name = "FORM",
            help = "Form scope for property-aware querying"
        )]
        form: Option<String>,
        #[arg(long, value_name = "TEXT", help = "Keyword/text search")]
        text: Option<String>,
        #[arg(
            long = "filter",
            value_name = "FIELD[:OPERATOR]=VALUE",
            help = "Logical filter; repeatable (for example status:eq=active)"
        )]
        filters: Vec<String>,
        #[arg(
            long = "sort",
            value_name = "FIELD:DIRECTION",
            help = "Logical sort; repeatable (for example priority:asc)"
        )]
        sorts: Vec<String>,
        #[arg(
            long,
            value_name = "COLUMN,...",
            help = "Projection columns; Form properties require --form"
        )]
        columns: Option<String>,
        #[arg(
            long,
            value_name = "ROWS",
            help = "Traversal goal; follows EntryQuery cursors"
        )]
        limit: Option<usize>,
    },
    /// Get an entry by ID
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    Get {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
    },
    /// Create an entry
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    Create {
        #[arg(
            long,
            value_name = "ENTRY_ID",
            help = "Advanced identity override for imports and reconciliation"
        )]
        id: Option<String>,
        #[arg(long, value_name = "FORM", help = "Form name for structured authoring")]
        form: Option<String>,
        #[arg(
            long = "field",
            value_name = "KEY=VALUE",
            help = "Structured field as KEY=VALUE (repeatable; VALUE stays a string and the shared Rust boundary coerces it)"
        )]
        fields: Vec<String>,
        #[arg(
            long = "fields-file",
            value_name = "PATH",
            help = "Read structured fields as a JSON object from PATH, or from explicit stdin with --fields-file - (duplicate inputs are errors; duplicate keys within one JSON object use the parser's last value)"
        )]
        fields_files: Vec<String>,
        #[arg(
            long,
            help = "Author name to record in the revision history (local only)"
        )]
        author: Option<String>,
        #[arg(
            short = 'p',
            long = "prompt",
            value_name = "TEXT",
            help = "Delegate to `ugoite work` scoped to entry.create (conflicts with --field/--fields-file)"
        )]
        prompt: Option<String>,
    },
    /// Update an entry
    #[command(
        long_about = "Use the selected context or --context NAME for this command.\n\nComplete replacement: unspecified existing Form fields are removed. To change one field, get all fields with `entry get`, edit only the desired value, then resend the full map with `--fields-file`. Pin the expected revision with `--parent-revision-id` to detect concurrent updates."
    )]
    Update {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        #[arg(
            long,
            value_name = "FORM",
            help = "Form name for structured authoring (must match the stored form; changes are rejected)"
        )]
        form: Option<String>,
        #[arg(
            long = "field",
            value_name = "KEY=VALUE",
            help = "One field in the complete post-update map (repeatable; unspecified existing Form fields are removed; VALUE stays a string and the shared Rust boundary coerces it)"
        )]
        fields: Vec<String>,
        #[arg(
            long = "fields-file",
            value_name = "PATH",
            help = "Read the complete post-update Form field map as a JSON object from PATH, or from explicit stdin with --fields-file -; unspecified existing Form fields are removed (duplicate inputs are errors; duplicate keys within one JSON object use the parser's last value)"
        )]
        fields_files: Vec<String>,
        #[arg(
            long,
            help = "Expected current revision ID to enforce optimistic concurrency checks; if omitted, the CLI reads it immediately before updating"
        )]
        parent_revision_id: Option<String>,
        #[arg(
            long,
            default_value = "cli",
            help = "Author name to record in the revision history (local only)"
        )]
        author: String,
        #[arg(
            short = 'p',
            long = "prompt",
            value_name = "TEXT",
            help = "Delegate to `ugoite work` scoped to entry.update on this entry (conflicts with --field/--fields-file)"
        )]
        prompt: Option<String>,
    },
    /// Change selected fields while preserving the rest of the entry
    #[command(
        long_about = "Use the selected context or --context NAME for this command. Reads the current entry, applies only the requested field changes, and pins the update to the revision that was read. Concurrent changes are rejected as conflicts."
    )]
    Patch {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        #[arg(
            long = "field",
            value_name = "KEY=VALUE",
            help = "Set one field (repeatable; VALUE stays a string and the shared Rust boundary coerces it)"
        )]
        fields: Vec<String>,
        #[arg(
            long = "remove-field",
            value_name = "KEY",
            help = "Remove one field (repeatable)"
        )]
        remove_fields: Vec<String>,
        #[arg(
            long,
            default_value = "cli",
            help = "Author name to record in the revision history (local only)"
        )]
        author: String,
    },
    /// Delete an entry
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    Delete {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        /// Single-use approval token issued by a recently reauthenticated human.
        #[arg(long)]
        human_approval: Option<String>,
        #[arg(
            long,
            default_value = "cli",
            help = "Actor name to record for the delete (local only)"
        )]
        author: String,
    },
    /// Get entry history
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    History {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
    },
    /// Get a specific revision
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    Revision {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        #[arg(value_name = "REVISION_ID")]
        revision_id: String,
    },
    /// Restore an entry to a revision
    #[command(long_about = "Use the selected context or --context NAME for this command.")]
    Restore {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        #[arg(value_name = "REVISION_ID")]
        revision_id: String,
        #[arg(
            long,
            default_value = "cli",
            help = "Author name to record in the revision history (local only)"
        )]
        author: String,
    },
}

fn scoped_work_output(fmt: &Format) -> crate::commands::work::OutputMode {
    if *fmt == Format::Json {
        crate::commands::work::OutputMode::Json
    } else {
        crate::commands::work::OutputMode::Plain
    }
}

fn entry_receipt(
    id: String,
    revision_id: Option<String>,
    change_id: Option<String>,
) -> MutationReceipt {
    MutationReceipt::entry(id, revision_id, change_id)
}

fn current_entry_revision_id(entry: &serde_json::Value) -> Result<String> {
    entry
        .get("revision_id")
        .and_then(serde_json::Value::as_str)
        .filter(|revision_id| !revision_id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| anyhow::anyhow!("current entry response is missing revision_id"))
}

fn entry_object_map(
    entry: &serde_json::Value,
    key: &str,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>> {
    let value = entry
        .get(key)
        .ok_or_else(|| anyhow::anyhow!("current entry response is missing {key}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("current entry response field {key} must be an object"))?;
    Ok(object.clone().into_iter().collect())
}

/// Parse one `--field KEY=VALUE` argument. Values stay strings; the shared
/// Rust boundary owns all coercion, so the CLI never interprets types here.
fn parse_field_arg(arg: &str) -> Result<(String, serde_json::Value), UsageError> {
    let (key, value) = arg.split_once('=').ok_or_else(|| {
        UsageError(format!(
            "--field must be KEY=VALUE, got {arg:?}; complex values belong in --fields-file JSON"
        ))
    })?;
    if key.is_empty() {
        return Err(UsageError(format!(
            "--field must be KEY=VALUE with a non-empty key, got {arg:?}"
        )));
    }
    Ok((
        key.to_string(),
        serde_json::Value::String(value.to_string()),
    ))
}

/// Read one `--fields-file` JSON object (or `-` for explicit stdin). Values
/// stay typed JSON; the shared Rust boundary owns coercion and validation.
fn read_fields_file(
    path: &str,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>, anyhow::Error> {
    let text = if path == "-" {
        use std::io::Read;
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .map_err(|error| anyhow::anyhow!("read stdin: {error}"))?;
        text
    } else {
        std::fs::read_to_string(path)
            .map_err(|error| UsageError(format!("read --fields-file {path}: {error}")))?
    };
    let parsed: serde_json::Value = serde_json::from_str(&text)
        .map_err(|error| UsageError(format!("parse --fields-file {path}: {error}")))?;
    match parsed {
        serde_json::Value::Object(map) => Ok(map.into_iter().collect()),
        _ => Err(UsageError(format!(
            "--fields-file {path} must contain a JSON object mapping field names to values"
        ))
        .into()),
    }
}

/// Merge `--field` and `--fields-file` inputs. Duplicate keys are a
/// deterministic usage error so concurrent authors never silently win.
fn merge_structured_fields(
    fields: Vec<String>,
    fields_files: Vec<String>,
) -> Result<std::collections::BTreeMap<String, serde_json::Value>, anyhow::Error> {
    let mut merged = std::collections::BTreeMap::new();
    let mut duplicates = std::collections::BTreeSet::new();
    for path in &fields_files {
        for (key, value) in read_fields_file(path)? {
            if merged.insert(key.clone(), value).is_some() {
                duplicates.insert(key);
            }
        }
    }
    for arg in &fields {
        let (key, value) = parse_field_arg(arg).map_err(anyhow::Error::from)?;
        if merged.insert(key.clone(), value).is_some() {
            duplicates.insert(key);
        }
    }
    if !duplicates.is_empty() {
        let names: Vec<String> = duplicates.into_iter().collect();
        let noun = if names.len() == 1 { "field" } else { "fields" };
        return Err(UsageError(format!(
            "duplicate {noun} {} from --field/--fields-file; specify each field once",
            names.join(", ")
        ))
        .into());
    }
    Ok(merged)
}

#[allow(clippy::too_many_arguments)]
async fn create_structured_entry(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: Option<String>,
    form: Option<String>,
    fields: Vec<String>,
    fields_files: Vec<String>,
    author: Option<String>,
) -> Result<()> {
    let Some(form_name) = form else {
        return Err(
            UsageError("--form is required for structured entry create".to_string()).into(),
        );
    };
    let merged = merge_structured_fields(fields, fields_files)?;
    match target {
        SpaceTarget::Remote { .. } => {
            create_structured_entry_remote(target, fmt, entry_id, form_name, merged, author).await
        }
        SpaceTarget::Core { .. } => {
            create_structured_entry_core(target, fmt, entry_id, form_name, merged, author).await
        }
    }
}

async fn create_structured_entry_remote(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: Option<String>,
    form_name: String,
    merged: std::collections::BTreeMap<String, serde_json::Value>,
    author: Option<String>,
) -> Result<()> {
    let SpaceTarget::Remote { space_uid, .. } = target else {
        anyhow::bail!("operation entry.create does not use the local core transport")
    };
    if author.is_some() {
        return Err(UsageError(
            "entry create --author is only supported on a local core connection; remote backend/api connections derive author from the authenticated identity"
                .to_string(),
        )
        .into());
    }
    let mut body = serde_json::json!({
        "form": form_name,
        "fields": merged,
    });
    if let Some(entry_id) = entry_id {
        body["id"] = serde_json::json!(entry_id);
    }
    let result = http::execute_for_target(
        target,
        "entry.create",
        serde_json::json!({"space_id": space_uid}),
        Some(body),
    )
    .await?;
    let created_id = result
        .get("id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| anyhow::anyhow!("entry.create response is missing id"))?
        .to_owned();
    let receipt = entry_receipt(
        created_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

async fn create_structured_entry_core(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: Option<String>,
    form_name: String,
    merged: std::collections::BTreeMap<String, serde_json::Value>,
    author: Option<String>,
) -> Result<()> {
    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.create does not use the remote transport")
    };
    let author = author.unwrap_or_else(|| "cli".to_string());
    let service = UgoiteService::new_without_background_refresh(root)?;
    let (meta, _commit_receipt) = service
        .create_structured_entry_with_optional_id_and_receipt(
            space_id,
            entry_id.as_deref(),
            form_name,
            Vec::new(),
            merged,
            std::collections::BTreeMap::new(),
            &author,
        )
        .await?;
    let receipt = entry_receipt(
        meta.get("id")
            .and_then(|value| value.as_str())
            .ok_or_else(|| anyhow::anyhow!("entry.create result is missing id"))?
            .to_owned(),
        meta.get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        meta.get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn update_structured_entry(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    form: Option<String>,
    fields: Vec<String>,
    fields_files: Vec<String>,
    parent_revision_id: Option<String>,
    author: String,
) -> Result<()> {
    if fields.is_empty() && fields_files.is_empty() {
        return Err(UsageError(
            "structured update requires --field or --fields-file carrying the complete post-update field map"
                .to_string(),
        )
        .into());
    }
    let fields = merge_structured_fields(fields, fields_files)?;
    match target {
        SpaceTarget::Remote { .. } => {
            update_structured_entry_remote(
                target,
                fmt,
                entry_id,
                form,
                fields,
                parent_revision_id,
                author,
            )
            .await
        }
        SpaceTarget::Core { .. } => {
            update_structured_entry_core(
                target,
                fmt,
                entry_id,
                form,
                fields,
                parent_revision_id,
                author,
            )
            .await
        }
    }
}

async fn update_structured_entry_remote(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    form: Option<String>,
    fields: std::collections::BTreeMap<String, serde_json::Value>,
    parent_revision_id: Option<String>,
    author: String,
) -> Result<()> {
    let SpaceTarget::Remote { space_uid, .. } = target else {
        anyhow::bail!("operation entry.update does not use the local core transport")
    };
    if author != "cli" {
        return Err(UsageError(
            "entry update --author is only supported on a local core connection; remote backend/api connections derive author from the authenticated identity"
                .to_string(),
        )
        .into());
    }
    let current = http::execute_for_target(
        target,
        "entry.get",
        serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
        None,
    )
    .await?;
    let mut extra_attributes = entry_object_map(&current, "extra_attributes")?;
    // Explicit structured inputs are the complete post-update field map:
    // they replace preserved extra_attributes on key overlap. The shared
    // Rust boundary rejects overlap instead of preferring a side, so the
    // caller resolves it here, explicitly, before sending.
    for key in fields.keys() {
        extra_attributes.remove(key);
    }
    let parent_revision_id = match parent_revision_id {
        Some(parent_revision_id) => parent_revision_id,
        None => current_entry_revision_id(&current)?,
    };
    let mut body = serde_json::json!({
        "fields": fields,
        "extra_attributes": extra_attributes,
    });
    if let Some(form) = form.as_deref() {
        body["form"] = serde_json::json!(form);
    }
    body["parent_revision_id"] = serde_json::json!(parent_revision_id);
    let result = http::execute_for_target(
        target,
        "entry.update",
        serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
        Some(body),
    )
    .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

async fn update_structured_entry_core(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    form: Option<String>,
    fields: std::collections::BTreeMap<String, serde_json::Value>,
    parent_revision_id: Option<String>,
    author: String,
) -> Result<()> {
    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.update does not use the remote transport")
    };
    let service = UgoiteService::new_without_background_refresh(root)?;
    let current = service.get_entry(space_id, &entry_id).await?;
    let mut extra_attributes = entry_object_map(&current, "extra_attributes")?;
    // Explicit structured inputs are the complete post-update field map:
    // they replace preserved extra_attributes on key overlap. The shared
    // Rust boundary rejects overlap instead of preferring a side, so the
    // caller resolves it here, explicitly, before sending.
    for key in fields.keys() {
        extra_attributes.remove(key);
    }
    let parent_revision_id = match parent_revision_id {
        Some(parent_revision_id) => parent_revision_id,
        None => current_entry_revision_id(&current)?,
    };
    let result = service
        .update_structured_entry(
            space_id,
            &entry_id,
            form,
            fields,
            extra_attributes,
            Some(&parent_revision_id),
            &author,
        )
        .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

/// Apply a narrow field delta to the current complete field maps. The read's
/// revision is always used as the update parent so an intervening writer is a
/// conflict instead of silently overwritten data.
async fn patch_structured_entry(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    fields: Vec<String>,
    remove_fields: Vec<String>,
    author: String,
) -> Result<()> {
    if fields.is_empty() && remove_fields.is_empty() {
        return Err(UsageError(
            "entry patch requires at least one --field or --remove-field".to_string(),
        )
        .into());
    }
    let mut changes = std::collections::BTreeMap::new();
    let mut changed_names = std::collections::BTreeSet::new();
    for field in fields {
        let (key, value) = parse_field_arg(&field).map_err(anyhow::Error::from)?;
        if !changed_names.insert(key.clone()) {
            return Err(UsageError(format!("field {key} is specified more than once")).into());
        }
        changes.insert(key, Some(value));
    }
    for key in remove_fields {
        if key.is_empty() || key.contains('=') {
            return Err(UsageError(format!(
                "--remove-field must be a non-empty KEY without '=', got {key:?}"
            ))
            .into());
        }
        if !changed_names.insert(key.clone()) {
            return Err(UsageError(format!(
                "field {key} cannot be both set and removed or specified more than once"
            ))
            .into());
        }
        changes.insert(key, None);
    }

    if let SpaceTarget::Remote { space_uid, .. } = target {
        if author != "cli" {
            return Err(UsageError(
                "entry patch --author is only supported on a local core connection; remote backend/api connections derive author from the authenticated identity"
                    .to_string(),
            )
            .into());
        }
        let current = http::execute_for_target(
            target,
            "entry.get",
            serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
            None,
        )
        .await?;
        let revision_id = current_entry_revision_id(&current)?;
        let form = current
            .get("form")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        let mut fields = entry_object_map(&current, "fields")?;
        let mut extra_attributes = entry_object_map(&current, "extra_attributes")?;
        apply_entry_field_delta(&mut fields, &mut extra_attributes, changes);
        let mut body = serde_json::json!({
            "fields": fields,
            "extra_attributes": extra_attributes,
            "parent_revision_id": revision_id,
        });
        if let Some(form) = form {
            body["form"] = serde_json::json!(form);
        }
        let result = http::execute_for_target(
            target,
            "entry.update",
            serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
            Some(body),
        )
        .await?;
        let receipt = entry_receipt(
            entry_id,
            result
                .get("revision_id")
                .and_then(|value| value.as_str())
                .map(str::to_string),
            result
                .get("change_id")
                .and_then(|value| value.as_str())
                .map(str::to_string),
        );
        emit_mutation(
            &receipt,
            fmt,
            Some(render_receipt(&receipt, &stdout_style())),
        );
        return Ok(());
    }

    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.patch does not use the remote transport")
    };
    let service = UgoiteService::new_without_background_refresh(root)?;
    let current = service.get_entry(space_id, &entry_id).await?;
    let revision_id = current_entry_revision_id(&current)?;
    let mut fields = entry_object_map(&current, "fields")?;
    let mut extra_attributes = entry_object_map(&current, "extra_attributes")?;
    apply_entry_field_delta(&mut fields, &mut extra_attributes, changes);
    let result = service
        .update_structured_entry(
            space_id,
            &entry_id,
            current
                .get("form")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned),
            fields,
            extra_attributes,
            Some(&revision_id),
            &author,
        )
        .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

fn apply_entry_field_delta(
    fields: &mut std::collections::BTreeMap<String, serde_json::Value>,
    extra_attributes: &mut std::collections::BTreeMap<String, serde_json::Value>,
    changes: std::collections::BTreeMap<String, Option<serde_json::Value>>,
) {
    for (key, value) in changes {
        match value {
            Some(value) => {
                if fields.contains_key(&key) || !extra_attributes.contains_key(&key) {
                    extra_attributes.remove(&key);
                    fields.insert(key, value);
                } else {
                    extra_attributes.insert(key, value);
                }
            }
            None => {
                fields.remove(&key);
                extra_attributes.remove(&key);
            }
        }
    }
}

pub async fn run(
    cmd: EntryCmd,
    explicit_config: Option<&std::path::Path>,
    context_override: Option<&str>,
) -> Result<()> {
    let fmt = effective_format(cmd.format);
    match cmd.sub {
        EntrySubCmd::List {
            form,
            text,
            filters,
            sorts,
            columns,
            limit,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "entry list")?;
            crate::commands::entry_query::list(
                &target,
                &fmt,
                EntryListOptions {
                    form,
                    text,
                    filters,
                    sorts,
                    columns,
                    limit,
                },
            )
            .await?;
        }
        EntrySubCmd::Get { entry_id } => {
            let target = resolve_command_target(explicit_config, context_override, "entry get")?;
            if let SpaceTarget::Remote { space_uid, .. } = &target {
                let result = http::execute_for_target(
                    &target,
                    "entry.get",
                    serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
                    None,
                )
                .await?;
                emit_success(&result, &fmt, None);
                return Ok(());
            }
            let SpaceTarget::Core { root, space_id } = &target else {
                anyhow::bail!("operation entry.get does not use the remote transport")
            };
            let service = UgoiteService::new_without_background_refresh(root)?;
            let entry = service.get_entry(space_id, &entry_id).await?;
            emit_success(&entry, &fmt, None);
        }
        EntrySubCmd::Create {
            id,
            form,
            fields,
            fields_files,
            author,
            prompt,
        } => {
            if let Some(prompt) = prompt {
                if !fields.is_empty() || !fields_files.is_empty() {
                    return Err(UsageError(
                        "-p/--prompt conflicts with --field/--fields-file".to_string(),
                    )
                    .into());
                }
                let code = crate::commands::work::run_scoped(
                    crate::commands::work::ScopedWorkRequest {
                        prompt,
                        operations: ["entry.create".to_string()].into_iter().collect(),
                        forms: form.into_iter().collect(),
                        target_entry_id: id,
                    },
                    explicit_config,
                    context_override,
                    scoped_work_output(&fmt),
                )
                .await?;
                std::process::exit(code);
            }
            let target = resolve_command_target(explicit_config, context_override, "entry create")?;
            create_structured_entry(&target, &fmt, id, form, fields, fields_files, author).await?;
        }
        EntrySubCmd::Update {
            entry_id,
            form,
            fields,
            fields_files,
            parent_revision_id,
            author,
            prompt,
        } => {
            if let Some(prompt) = prompt {
                if !fields.is_empty() || !fields_files.is_empty() {
                    return Err(UsageError(
                        "-p/--prompt conflicts with --field/--fields-file".to_string(),
                    )
                    .into());
                }
                let code = crate::commands::work::run_scoped(
                    crate::commands::work::ScopedWorkRequest {
                        prompt,
                        operations: ["entry.update".to_string()].into_iter().collect(),
                        forms: form.into_iter().collect(),
                        target_entry_id: Some(entry_id),
                    },
                    explicit_config,
                    context_override,
                    scoped_work_output(&fmt),
                )
                .await?;
                std::process::exit(code);
            }
            let target = resolve_command_target(explicit_config, context_override, "entry update")?;
            update_structured_entry(
                &target,
                &fmt,
                entry_id,
                form,
                fields,
                fields_files,
                parent_revision_id,
                author,
            )
            .await?;
        }
        EntrySubCmd::Patch {
            entry_id,
            fields,
            remove_fields,
            author,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "entry patch")?;
            patch_structured_entry(&target, &fmt, entry_id, fields, remove_fields, author).await?;
        }
        EntrySubCmd::Delete {
            entry_id,
            human_approval,
            author,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "entry delete")?;
            let human_approval =
                human_approval.or_else(|| std::env::var("UGOITE_HUMAN_APPROVAL").ok());
            if let SpaceTarget::Remote { space_uid, .. } = &target {
                if author != "cli" {
                    return Err(UsageError(
                        "entry delete --author is only supported on a local core connection; remote backend/api connections derive actor from the authenticated identity"
                            .to_string(),
                    )
                    .into());
                }
                let result = http::execute_for_target(
                    &target,
                    "entry.delete",
                    serde_json::json!({
                        "space_id": space_uid,
                        "entry_id": entry_id,
                        "human_approval": human_approval,
                    }),
                    None,
                )
                .await?;
                let receipt = entry_receipt(
                    entry_id,
                    result
                        .get("revision_id")
                        .and_then(|value| value.as_str())
                        .map(str::to_string),
                    result
                        .get("change_id")
                        .and_then(|value| value.as_str())
                        .map(str::to_string),
                );
                emit_mutation(
                    &receipt,
                    &fmt,
                    Some(render_receipt(&receipt, &stdout_style())),
                );
                return Ok(());
            }
            delete_entry_core(&target, &fmt, entry_id, human_approval, author).await?;
        }
        EntrySubCmd::History { entry_id } => {
            let target =
                resolve_command_target(explicit_config, context_override, "entry history")?;
            match &target {
                SpaceTarget::Remote { .. } => {
                    entry_history_remote(&target, &fmt, entry_id).await?;
                }
                SpaceTarget::Core { .. } => {
                    entry_history_core(&target, &fmt, entry_id).await?;
                }
            }
        }
        EntrySubCmd::Revision {
            entry_id,
            revision_id,
        } => {
            let target =
                resolve_command_target(explicit_config, context_override, "entry revision")?;
            if let SpaceTarget::Remote { space_uid, .. } = &target {
                let result = http::execute_for_target(
                    &target,
                    "entry.revision",
                    serde_json::json!({
                        "space_id": space_uid,
                        "entry_id": entry_id,
                        "revision_id": revision_id,
                    }),
                    None,
                )
                .await?;
                emit_success(&result, &fmt, None);
                return Ok(());
            }
            let SpaceTarget::Core { root, space_id } = &target else {
                anyhow::bail!("operation entry.revision does not use the remote transport")
            };
            let service = UgoiteService::new_without_background_refresh(root)?;
            let rev = service
                .entry_revision(space_id, &entry_id, &revision_id)
                .await?;
            emit_success(&rev, &fmt, None);
        }
        EntrySubCmd::Restore {
            entry_id,
            revision_id,
            author,
        } => {
            let target =
                resolve_command_target(explicit_config, context_override, "entry restore")?;
            match &target {
                SpaceTarget::Remote { .. } => {
                    restore_entry_remote(&target, &fmt, entry_id, revision_id, author).await?;
                }
                SpaceTarget::Core { .. } => {
                    restore_entry_core(&target, &fmt, entry_id, revision_id, author).await?;
                }
            }
        }
    }
    Ok(())
}

async fn delete_entry_core(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    human_approval: Option<String>,
    author: String,
) -> Result<()> {
    if human_approval.is_some() {
        return Err(UsageError(
            "--human-approval is only supported on a remote backend/api connection".to_string(),
        )
        .into());
    }
    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.delete does not use the remote transport")
    };
    // Do not wait for Derived refreshes in a one-shot mutation.
    let service = UgoiteService::new_without_background_refresh(root)?;
    let result = service
        .delete_entry_with_receipt(space_id, &entry_id, &author)
        .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

async fn entry_history_remote(target: &SpaceTarget, fmt: &Format, entry_id: String) -> Result<()> {
    let SpaceTarget::Remote { space_uid, .. } = target else {
        anyhow::bail!("operation entry.history does not use the local core transport")
    };
    let result = http::execute_for_target(
        target,
        "entry.history",
        serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
        None,
    )
    .await?;
    emit_success(&result, fmt, None);
    Ok(())
}

async fn entry_history_core(target: &SpaceTarget, fmt: &Format, entry_id: String) -> Result<()> {
    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.history does not use the remote transport")
    };
    let service = UgoiteService::new_without_background_refresh(root)?;
    let history = service.entry_history(space_id, &entry_id).await?;
    emit_success(&history, fmt, None);
    Ok(())
}

async fn restore_entry_remote(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    revision_id: String,
    author: String,
) -> Result<()> {
    let SpaceTarget::Remote { space_uid, .. } = target else {
        anyhow::bail!("operation entry.restore does not use the local core transport")
    };
    if author != "cli" {
        return Err(UsageError(
            "entry restore --author is only supported on a local core connection; remote backend/api connections derive author from the authenticated identity"
                .to_string(),
        )
        .into());
    }
    let result = http::execute_for_target(
        target,
        "entry.restore",
        serde_json::json!({"space_id": space_uid, "entry_id": entry_id}),
        Some(serde_json::json!({"revision_id": revision_id})),
    )
    .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}

async fn restore_entry_core(
    target: &SpaceTarget,
    fmt: &Format,
    entry_id: String,
    revision_id: String,
    author: String,
) -> Result<()> {
    let SpaceTarget::Core { root, space_id } = target else {
        anyhow::bail!("operation entry.restore does not use the remote transport")
    };
    // Do not wait for Derived refreshes in a one-shot mutation.
    let service = UgoiteService::new_without_background_refresh(root)?;
    let result = service
        .restore_entry(space_id, &entry_id, &revision_id, &author)
        .await?;
    let receipt = entry_receipt(
        entry_id,
        result
            .get("revision_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
        result
            .get("change_id")
            .and_then(|value| value.as_str())
            .map(str::to_string),
    );
    emit_mutation(
        &receipt,
        fmt,
        Some(render_receipt(&receipt, &stdout_style())),
    );
    Ok(())
}
