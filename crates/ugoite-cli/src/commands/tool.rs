use crate::{
    cli_config::{resolve_command_target, SpaceTarget},
    http,
    output::{effective_format, emit_success, Format},
    tool_host::{self, LaunchTool, PackageReference},
};
use anyhow::{bail, Context, Result};
use clap::{Args, Subcommand};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};
use ugoite_domain::{
    id::FormId,
    tool::{ToolAccessScope, ToolRunContext},
    tool_package::{
        build_tool_package_v1, inspect_tool_package_manifest_v1, validate_tool_package_v1,
        BuiltToolPackageV1, ToolPackageDigest, ToolPackageInputFile, TOOL_PACKAGE_ARTIFACT_TYPE,
        TOOL_PACKAGE_MANIFEST_MEDIA_TYPE, TOOL_PACKAGE_MAX_FILES, TOOL_PACKAGE_MAX_MANIFEST_BYTES,
        TOOL_PACKAGE_MAX_TOTAL_BYTES, TOOL_PACKAGE_PROFILE_V1, TOOL_PACKAGE_SEMANTIC_ROLE,
    },
};
use ugoite_iceberg::service::UgoiteService;
use uuid::Uuid;

const WORK_CONFIG_NAME: &str = "tool-package.json";
const MAX_WORK_CONFIG_BYTES: usize = 16 * 1024;

#[derive(Args)]
pub struct ToolCmd {
    /// Output format (default: table when TTY, json when piped)
    #[arg(short = 'o', long, value_enum, global = true)]
    pub format: Option<Format>,
    #[command(subcommand)]
    pub sub: ToolSubCmd,
}

#[derive(Subcommand)]
pub enum ToolSubCmd {
    /// Open a saved Tool Package or preview draft Work in the CLI user's Ugoite window.
    Open {
        #[arg(value_name = "ENTRY_ID", required_unless_present = "draft")]
        entry_id: Option<String>,
        /// Open this exact historical revision (read-only).
        #[arg(long, value_name = "REVISION_ID", conflicts_with = "draft")]
        revision: Option<String>,
        /// Preview a local Tool Package Work file or directory without a Knowledge API.
        #[arg(
            long,
            value_name = "INPUT",
            required_unless_present = "entry_id",
            conflicts_with = "entry_id"
        )]
        draft: Option<PathBuf>,
    },
    /// Publish one file or directory as a Tool Package Entry.
    Publish {
        #[arg(value_name = "INPUT")]
        input: PathBuf,
        #[arg(long, value_name = "FORM")]
        form: String,
        #[arg(long = "field", value_name = "KEY=VALUE")]
        fields: Vec<String>,
        #[arg(long = "fields-file", value_name = "PATH")]
        fields_files: Vec<String>,
        #[arg(long = "tag", value_name = "TAG")]
        tags: Vec<String>,
        /// Update this Tool Entry instead of creating a new one.
        #[arg(long, value_name = "ENTRY_ID", requires = "parent_revision_id")]
        entry: Option<String>,
        /// Exact Entry Revision to update from.
        #[arg(long, value_name = "REVISION_ID", requires = "entry")]
        parent_revision_id: Option<String>,
    },
    /// Export an exact Tool Package revision as editable Work files.
    Export {
        #[arg(value_name = "ENTRY_ID")]
        entry_id: String,
        #[arg(value_name = "DEST")]
        destination: PathBuf,
        /// Export this exact historical revision instead of the current one.
        #[arg(long, value_name = "REVISION_ID")]
        revision: Option<String>,
        /// Write a standard OCI Image Layout instead of editable Work files.
        #[arg(long)]
        oci_layout: bool,
    },
}

pub async fn run(
    command: ToolCmd,
    explicit_config: Option<&Path>,
    context_override: Option<&str>,
) -> Result<()> {
    let format = effective_format(command.format);
    match command.sub {
        ToolSubCmd::Open {
            entry_id,
            revision,
            draft,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "tool open")?;
            match draft {
                Some(input) => open_draft(target, &input).await,
                None => {
                    open_saved(
                        target,
                        entry_id.context("tool open requires ENTRY_ID or --draft INPUT")?,
                        revision,
                    )
                    .await
                }
            }
        }
        ToolSubCmd::Publish {
            input,
            form,
            fields,
            fields_files,
            tags,
            entry,
            parent_revision_id,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "tool publish")?;
            let receipt = publish(
                target,
                PublishOptions {
                    input: &input,
                    form_name: &form,
                    field_args: &fields,
                    field_files: &fields_files,
                    requested_tags: &tags,
                    entry_id: entry.as_deref(),
                    parent_revision_id: parent_revision_id.as_deref(),
                },
            )
            .await?;
            emit_success(&receipt, &format, None);
            Ok(())
        }
        ToolSubCmd::Export {
            entry_id,
            destination,
            revision,
            oci_layout,
        } => {
            let target = resolve_command_target(explicit_config, context_override, "tool export")?;
            let receipt = export(
                target,
                &entry_id,
                &destination,
                revision.as_deref(),
                oci_layout,
            )
            .await?;
            emit_success(&receipt, &format, None);
            Ok(())
        }
    }
}

async fn open_saved(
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
                json!({ "space_id": space_uid, "entry_id": entry_id }),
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
    let current_revision = canonical_revision_id(current_revision)?;
    let revision_id = requested_revision.unwrap_or_else(|| current_revision.clone());
    let revision_id = canonical_revision_id(&revision_id)?;
    let revision = read_revision(&target, &space_id, &entry_id, &revision_id).await?;
    let package_reference = package_reference_from_revision(&revision)?;
    let read_only = revision_id != current_revision;
    let local_read_context = match &target {
        SpaceTarget::Core { root, .. } => Some(
            UgoiteService::new_without_background_refresh(root)?
                .open_tool_run_local(
                    &space_id,
                    &entry_id,
                    &revision_id,
                    ToolAccessScope::CallerReadOnly,
                )
                .await?,
        ),
        SpaceTarget::Remote { .. } => None,
    };
    tool_host::serve(
        target,
        LaunchTool {
            space_id,
            entry_id,
            revision_id,
            package_reference,
            read_only,
            draft_preview: false,
            draft_package: None,
            local_read_context,
        },
    )
    .await
}

async fn open_draft(target: SpaceTarget, input: &Path) -> Result<()> {
    let work = read_work_package(input)?;
    let space_id = match &target {
        SpaceTarget::Core { space_id, .. } => space_id.clone(),
        SpaceTarget::Remote { space_uid, .. } => space_uid.clone(),
    };
    let launch_id = Uuid::new_v4();
    let package_reference = PackageReference {
        package_field_name: "__ugoite_draft_package__".to_owned(),
        root_digest: work.package.root_digest.to_string(),
        form_id: Uuid::new_v4().to_string(),
        form_version: 1,
    };
    tool_host::serve(
        target,
        LaunchTool {
            space_id,
            entry_id: format!("draft-{launch_id}"),
            revision_id: launch_id.to_string(),
            package_reference,
            read_only: true,
            draft_preview: true,
            draft_package: Some(Arc::new(work.package)),
            local_read_context: None,
        },
    )
    .await
}

fn package_reference_from_revision(revision: &Value) -> Result<PackageReference> {
    if revision
        .get("form_definition")
        .and_then(|form| form.get("tool_package_profile"))
        .and_then(Value::as_u64)
        != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
    {
        bail!("Entry Revision is not a Tool Package");
    }
    let definitions = revision
        .get("form_definition")
        .and_then(|form| form.get("fields"))
        .and_then(Value::as_object)
        .context("Entry Revision has no captured Form definition")?;
    let package_fields = definitions
        .iter()
        .filter(|(_, definition)| {
            definition.get("semantic_role").and_then(Value::as_str)
                == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
        })
        .collect::<Vec<_>>();
    let [(field_name, definition)] = package_fields.as_slice() else {
        bail!("Entry Revision is not a Tool Package");
    };
    if definition.get("type").and_then(Value::as_str) != Some("string")
        || definition.get("required").and_then(Value::as_bool) != Some(true)
    {
        bail!("Tool Package field must be a required string field");
    }
    let root_digest = revision
        .get("fields")
        .and_then(|fields| fields.get(*field_name))
        .and_then(Value::as_str)
        .context("Tool Package root is missing from this revision")?;
    ToolPackageDigest::parse(root_digest.to_owned()).context("Tool Package root is invalid")?;
    let form_id = revision
        .get("form_id")
        .and_then(Value::as_str)
        .context("Entry Revision is missing its Form ID")?;
    let form_id: FormId =
        serde_json::from_value(json!(form_id)).context("Entry Revision has an invalid Form ID")?;
    let form_version = revision
        .get("form_version")
        .and_then(Value::as_u64)
        .and_then(|version| u32::try_from(version).ok())
        .context("Entry Revision is missing its Form version")?;
    Ok(PackageReference {
        package_field_name: (*field_name).clone(),
        root_digest: root_digest.to_owned(),
        form_id: form_id.to_string(),
        form_version,
    })
}

struct PublishOptions<'a> {
    input: &'a Path,
    form_name: &'a str,
    field_args: &'a [String],
    field_files: &'a [String],
    requested_tags: &'a [String],
    entry_id: Option<&'a str>,
    parent_revision_id: Option<&'a str>,
}

async fn publish(target: SpaceTarget, options: PublishOptions<'_>) -> Result<Value> {
    let PublishOptions {
        input,
        form_name,
        field_args,
        field_files,
        requested_tags,
        entry_id,
        parent_revision_id,
    } = options;
    if entry_id.is_some() != parent_revision_id.is_some() {
        bail!("--entry and --parent-revision-id must be used together");
    }
    let work = read_work_package(input)?;
    let (space_id, form) = read_form(&target, form_name).await?;
    let package_field_name = package_field_from_form(&form)?;
    let form_id: FormId = serde_json::from_value(
        form.get("id")
            .cloned()
            .context("Form response is missing its ID")?,
    )
    .context("Form response has an invalid ID")?;
    let form_version = form
        .get("version")
        .and_then(Value::as_u64)
        .and_then(|version| u32::try_from(version).ok())
        .context("Form response has an invalid version")?;
    let mut fields = parse_field_inputs(field_args, field_files)?;
    if fields.contains_key(&package_field_name) {
        bail!("the Tool Package root field is set by `tool publish`; do not pass it with --field");
    }

    let mut tags = requested_tags.to_vec();
    let mut tags_for_local = (!requested_tags.is_empty()).then(|| requested_tags.to_vec());
    let mut extra_attributes = BTreeMap::new();
    let mut reuse_from = Vec::new();
    let canonical_parent = parent_revision_id.map(canonical_revision_id).transpose()?;
    if let (Some(entry_id), Some(parent_revision_id)) = (entry_id, canonical_parent.as_deref()) {
        let current = read_entry(&target, &space_id, entry_id).await?;
        if current.get("revision_id").and_then(Value::as_str) != Some(parent_revision_id) {
            bail!(
                "Tool Entry changed; fetch its current revision and retry with --parent-revision-id"
            );
        }
        let parent = read_revision(&target, &space_id, entry_id, parent_revision_id).await?;
        let parent_package = package_reference_from_revision(&parent)?;
        if parent_package.form_id != form_id.to_string()
            || parent_package.form_version != form_version
        {
            bail!("the selected Form coordinate does not match the exact parent revision");
        }
        let existing_fields = object_map(&parent, "fields")?;
        for (name, value) in existing_fields {
            if name != package_field_name {
                fields.entry(name).or_insert(value);
            }
        }
        if requested_tags.is_empty() {
            tags = parent
                .get("tags")
                .and_then(Value::as_array)
                .context("Entry Revision tags are invalid")?
                .iter()
                .map(|tag| {
                    tag.as_str()
                        .map(str::to_owned)
                        .context("Entry Revision contains a non-string tag")
                })
                .collect::<Result<Vec<_>>>()?;
            tags_for_local = None;
        } else {
            tags_for_local = Some(requested_tags.to_vec());
        }
        extra_attributes = object_map(&parent, "extra_attributes")?;
        reuse_from.push(json!({
            "entry_id": entry_id,
            "revision_id": parent_revision_id,
        }));
    }

    let prepare_body = json!({
        "form_id": form_id,
        "form_version": form_version,
        "entry_id": entry_id,
        "parent_revision_id": canonical_parent,
        "manifest": String::from_utf8(work.package.manifest_bytes.clone())
            .context("canonical Tool Package manifest is not UTF-8")?,
        "fields": fields,
        "tags": tags,
        "extra_attributes": extra_attributes,
        "reuse_from": reuse_from,
    });
    let prepare = match &target {
        SpaceTarget::Core {
            root,
            space_id: local_space_id,
        } => {
            let entry = UgoiteService::new_without_background_refresh(root)?
                .publish_tool_package_local(
                    local_space_id,
                    form_id,
                    form_version,
                    &work.package,
                    entry_id,
                    canonical_parent.as_deref(),
                    fields.clone(),
                    tags_for_local,
                    extra_attributes.clone(),
                    "cli",
                )
                .await?;
            return Ok(json!({
                "entry_id": entry.get("id").or_else(|| entry.get("entry_id")),
                "revision_id": entry.get("revision_id"),
                "change_id": entry.get("change_id"),
                "root_digest": work.package.root_digest,
                "form_id": form_id,
                "form_version": form_version,
            }));
        }
        SpaceTarget::Remote { .. } => {
            http::execute_for_target(
                &target,
                "tool.packages.publish.prepare",
                json!({ "space_id": space_id }),
                Some(prepare_body),
            )
            .await?
        }
    };
    let attempt_id = prepare
        .get("attemptId")
        .and_then(Value::as_str)
        .context("Package Prepare response is missing its attempt ID")?;
    let attempt_id =
        Uuid::parse_str(attempt_id).context("Package Prepare attempt ID is invalid")?;
    let prepared_entry_id = prepare
        .get("entryId")
        .and_then(Value::as_str)
        .context("Package Prepare response is missing its Entry ID")?;
    let prepared_change_id = prepare
        .get("changeId")
        .and_then(Value::as_str)
        .context("Package Prepare response is missing its Change ID")?;
    if let Some(requested_entry_id) = entry_id {
        if prepared_entry_id != requested_entry_id {
            bail!("Package Prepare selected a different Entry than requested");
        }
    }
    let prepared_root = prepare
        .get("rootDigest")
        .and_then(Value::as_str)
        .context("Package Prepare response is missing its root digest")?;
    if prepared_root != work.package.root_digest.as_str() {
        bail!("server Package Prepare root does not match the built Work");
    }
    let required = prepare
        .get("requiredBlobs")
        .and_then(Value::as_array)
        .context("Package Prepare response has no required blob list")?;
    for declaration in required {
        let digest_text = declaration
            .get("digest")
            .and_then(Value::as_str)
            .context("Package Prepare returned an invalid blob digest")?;
        let digest = ToolPackageDigest::parse(digest_text.to_owned())?;
        let expected_size = declaration
            .get("size")
            .and_then(Value::as_u64)
            .context("Package Prepare returned an invalid blob size")?;
        let bytes = work
            .package
            .blobs
            .get(&digest)
            .context("Package Prepare requested a blob outside the submitted Work")?;
        if bytes.len() as u64 != expected_size {
            bail!("Package Prepare returned an incorrect blob size");
        }
        if let SpaceTarget::Remote { .. } = &target {
            http::execute_multipart_for_target(
                &target,
                "tool.packages.publish.upload",
                json!({
                    "space_id": space_id,
                    "attempt_id": attempt_id,
                    "digest": digest,
                }),
                digest.to_string(),
                bytes.clone(),
            )
            .await
            .with_context(|| {
                format!(
                    "Package blob upload outcome is unconfirmed for {digest}; do not retry blindly"
                )
            })?;
        }
    }

    let finalize = match &target {
        SpaceTarget::Core { .. } => unreachable!("local publish returns above"),
        SpaceTarget::Remote { .. } => {
            http::execute_for_target(
                &target,
                "tool.packages.publish.finalize",
                json!({ "space_id": space_id }),
                Some(json!({ "attempt_id": attempt_id })),
            )
            .await
        }
    };
    let entry = match finalize {
        Ok(entry) => entry,
        Err(finalize_error) => {
            let status = http::execute_for_target(
                &target,
                "tool.packages.publish.status",
                json!({ "space_id": space_id }),
                Some(json!({ "attempt_id": attempt_id })),
            )
            .await
            .with_context(|| {
                format!(
                    "Finalize outcome is unconfirmed; attempt {attempt_id}, Change {prepared_change_id}, Entry {prepared_entry_id}; status could not be checked, do not retry blindly"
                )
            })?;
            if status.get("state").and_then(Value::as_str) == Some("committed") {
                status
                    .get("entry")
                    .cloned()
                    .with_context(|| {
                        format!(
                            "Package status says committed but omitted its exact Entry Revision; attempt {attempt_id}, Change {prepared_change_id}, Entry {prepared_entry_id}"
                        )
                    })?
            } else {
                return Err(finalize_error).context(format!(
                    "Package finalize outcome is unconfirmed (status: {}); attempt {attempt_id}, Change {prepared_change_id}, Entry {prepared_entry_id}; do not replay the attempt",
                    status
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                ));
            }
        }
    };
    Ok(json!({
        "entry_id": entry.get("id").or_else(|| entry.get("entry_id")).cloned()
            .unwrap_or_else(|| json!(prepared_entry_id)),
        "revision_id": entry.get("revision_id"),
        "change_id": entry.get("change_id").cloned()
            .unwrap_or_else(|| json!(prepared_change_id)),
        "root_digest": work.package.root_digest,
        "form_id": form_id,
        "form_version": form_version,
    }))
}

async fn export(
    target: SpaceTarget,
    entry_id: &str,
    destination: &Path,
    requested_revision: Option<&str>,
    oci_layout: bool,
) -> Result<Value> {
    let (space_id, current) = match &target {
        SpaceTarget::Core { root, space_id } => (
            space_id.clone(),
            UgoiteService::new_without_background_refresh(root)?
                .get_entry(space_id, entry_id)
                .await?,
        ),
        SpaceTarget::Remote { space_uid, .. } => (
            space_uid.clone(),
            read_entry(&target, space_uid, entry_id).await?,
        ),
    };
    let current_revision = canonical_revision_id(
        current
            .get("revision_id")
            .and_then(Value::as_str)
            .context("Entry response is missing its current revision")?,
    )?;
    let revision_id = canonical_revision_id(requested_revision.unwrap_or(&current_revision))?;
    let revision = read_revision(&target, &space_id, entry_id, &revision_id).await?;
    let package_reference = package_reference_from_revision(&revision)?;
    let local_read_context = match &target {
        SpaceTarget::Core { root, .. } => Some(
            UgoiteService::new_without_background_refresh(root)?
                .open_tool_run_local(
                    &space_id,
                    entry_id,
                    &revision_id,
                    ToolAccessScope::CallerReadOnly,
                )
                .await?,
        ),
        SpaceTarget::Remote { .. } => None,
    };
    let manifest_bytes = read_revision_package_bytes(
        &target,
        &space_id,
        entry_id,
        &revision_id,
        None,
        None,
        local_read_context.as_ref(),
    )
    .await?;
    if manifest_bytes.len() > TOOL_PACKAGE_MAX_MANIFEST_BYTES {
        bail!("Tool Package manifest exceeds its size limit");
    }
    let plan = inspect_tool_package_manifest_v1(&manifest_bytes)?;
    if plan.root_digest.as_str() != package_reference.root_digest {
        bail!("Package manifest does not match the selected Entry Revision");
    }
    let config_bytes = read_revision_package_bytes(
        &target,
        &space_id,
        entry_id,
        &revision_id,
        Some(plan.config_digest.as_str()),
        Some(plan.config_size),
        local_read_context.as_ref(),
    )
    .await?;
    let mut blobs = BTreeMap::new();
    blobs.insert(plan.config_digest.clone(), config_bytes.clone());
    for descriptor in &plan.descriptors {
        if blobs.contains_key(&descriptor.digest) {
            continue;
        }
        let bytes = read_revision_package_bytes(
            &target,
            &space_id,
            entry_id,
            &revision_id,
            Some(descriptor.digest.as_str()),
            Some(descriptor.size),
            local_read_context.as_ref(),
        )
        .await?;
        blobs.insert(descriptor.digest.clone(), bytes);
    }
    let package = validate_tool_package_v1(&manifest_bytes, &blobs)?;
    if oci_layout {
        write_oci_layout(
            destination,
            &manifest_bytes,
            &blobs,
            &package_reference.root_digest,
        )?;
    } else {
        let export_config =
            (package.config.entrypoint != "index.html").then_some(config_bytes.as_slice());
        write_export(destination, &package.descriptors, &blobs, export_config)?;
    }
    Ok(json!({
        "entry_id": entry_id,
        "revision_id": revision_id,
        "root_digest": package_reference.root_digest,
        "destination": destination,
        "file_count": package.descriptors.len(),
        "format": if oci_layout { "oci-layout" } else { "work" },
    }))
}

async fn read_revision(
    target: &SpaceTarget,
    space_id: &str,
    entry_id: &str,
    revision_id: &str,
) -> Result<Value> {
    match target {
        SpaceTarget::Core { root, .. } => {
            UgoiteService::new_without_background_refresh(root)?
                .entry_revision(space_id, entry_id, revision_id)
                .await
        }
        SpaceTarget::Remote { .. } => {
            http::execute_for_target(
                target,
                "entry.revision",
                json!({
                    "space_id": space_id,
                    "entry_id": entry_id,
                    "revision_id": revision_id,
                }),
                None,
            )
            .await
        }
    }
}

async fn read_entry(target: &SpaceTarget, space_id: &str, entry_id: &str) -> Result<Value> {
    match target {
        SpaceTarget::Core { root, .. } => {
            UgoiteService::new_without_background_refresh(root)?
                .get_entry(space_id, entry_id)
                .await
        }
        SpaceTarget::Remote { .. } => {
            http::execute_for_target(
                target,
                "entry.get",
                json!({ "space_id": space_id, "entry_id": entry_id }),
                None,
            )
            .await
        }
    }
}

async fn read_form(target: &SpaceTarget, form_name: &str) -> Result<(String, Value)> {
    let (space_id, form) = match target {
        SpaceTarget::Core { root, space_id } => (
            space_id.clone(),
            UgoiteService::new_without_background_refresh(root)?
                .get_form(space_id, form_name)
                .await?,
        ),
        SpaceTarget::Remote { space_uid, .. } => (
            space_uid.clone(),
            http::execute_for_target(
                target,
                "form.get",
                json!({ "space_id": space_uid, "form_name": form_name }),
                None,
            )
            .await?,
        ),
    };
    Ok((space_id, form))
}

fn package_field_from_form(form: &Value) -> Result<String> {
    if form.get("tool_package_profile").and_then(Value::as_u64)
        != Some(TOOL_PACKAGE_PROFILE_V1 as u64)
    {
        bail!("Form does not activate Tool Package Profile v1");
    }
    let definitions = form
        .get("fields")
        .and_then(Value::as_object)
        .context("Form response has no field definitions")?;
    let package_fields = definitions
        .iter()
        .filter(|(_, definition)| {
            definition.get("semantic_role").and_then(Value::as_str)
                == Some(TOOL_PACKAGE_SEMANTIC_ROLE)
        })
        .collect::<Vec<_>>();
    let [(name, definition)] = package_fields.as_slice() else {
        bail!("Form must contain exactly one Tool Package field");
    };
    if definition.get("type").and_then(Value::as_str) != Some("string")
        || definition.get("required").and_then(Value::as_bool) != Some(true)
    {
        bail!("Tool Package field must be a required string field");
    }
    Ok((*name).clone())
}

async fn read_revision_package_bytes(
    target: &SpaceTarget,
    space_id: &str,
    entry_id: &str,
    revision_id: &str,
    digest: Option<&str>,
    expected_size: Option<u64>,
    local_read_context: Option<&ToolRunContext>,
) -> Result<Vec<u8>> {
    let (operation, body) = match digest {
        Some(digest) => (
            "tool.packages.revision.blob",
            json!({
                "entry_id": entry_id,
                "revision_id": revision_id,
                "digest": digest,
            }),
        ),
        None => (
            "tool.packages.revision.manifest",
            json!({ "entry_id": entry_id, "revision_id": revision_id }),
        ),
    };
    let bytes = match target {
        SpaceTarget::Core { root, .. } => {
            let context =
                local_read_context.context("local Tool Package read context is unavailable")?;
            let service = UgoiteService::new_without_background_refresh(root)?;
            match digest {
                Some(digest) => {
                    service
                        .read_tool_package_blob_local(
                            space_id,
                            context,
                            &ToolPackageDigest::parse(digest.to_owned())?,
                        )
                        .await?
                }
                None => {
                    service
                        .read_tool_package_manifest_local(space_id, context)
                        .await?
                }
            }
        }
        SpaceTarget::Remote { .. } => {
            http::execute_bytes_for_target_with_json_body(
                target,
                operation,
                json!({ "space_id": space_id }),
                body,
            )
            .await?
        }
    };
    if expected_size.is_some_and(|size| size != bytes.len() as u64) {
        bail!("Tool Package blob size does not match its descriptor");
    }
    Ok(bytes)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkConfig {
    #[serde(default = "one")]
    format_version: u32,
    #[serde(default = "runtime_root")]
    runtime_root: String,
    #[serde(default = "default_entrypoint")]
    entrypoint: String,
    #[serde(default)]
    source_root: Option<String>,
}

const fn one() -> u32 {
    1
}

fn runtime_root() -> String {
    "runtime/".to_owned()
}

fn default_entrypoint() -> String {
    "index.html".to_owned()
}

struct WorkPackage {
    package: BuiltToolPackageV1,
}

fn read_work_package(input: &Path) -> Result<WorkPackage> {
    let metadata = fs::symlink_metadata(input)
        .with_context(|| format!("inspect Tool Work input {}", input.display()))?;
    if metadata.file_type().is_symlink() {
        bail!("Tool Work input must not be a symlink");
    }
    if metadata.is_file() {
        if input.file_name().and_then(|name| name.to_str()) == Some(WORK_CONFIG_NAME) {
            bail!("{WORK_CONFIG_NAME} describes a directory Work, not a single HTML file");
        }
        let bytes = read_work_file(input, TOOL_PACKAGE_MAX_TOTAL_BYTES)?;
        let package = build_tool_package_v1(
            vec![ToolPackageInputFile {
                path: "runtime/index.html".to_owned(),
                bytes,
            }],
            "index.html",
        )?;
        return Ok(WorkPackage { package });
    }
    if !metadata.is_dir() {
        bail!("Tool Work input must be a regular file or directory");
    }

    let mut raw_files = Vec::new();
    collect_work_files(input, input, &mut raw_files, 0)?;
    if raw_files.len() > TOOL_PACKAGE_MAX_FILES + 1 {
        bail!("Tool Work contains too many files");
    }
    let config_bytes = raw_files
        .iter()
        .find(|(path, _)| path == WORK_CONFIG_NAME)
        .map(|(_, bytes)| bytes.as_slice());
    let config = match config_bytes {
        Some(bytes) => {
            if bytes.len() > MAX_WORK_CONFIG_BYTES {
                bail!("{WORK_CONFIG_NAME} exceeds its size limit");
            }
            serde_json::from_slice::<WorkConfig>(bytes)
                .with_context(|| format!("parse {WORK_CONFIG_NAME}"))?
        }
        None => WorkConfig {
            format_version: 1,
            runtime_root: "runtime/".to_owned(),
            entrypoint: "index.html".to_owned(),
            source_root: None,
        },
    };
    if config.format_version != 1 || config.runtime_root != "runtime/" {
        bail!("{WORK_CONFIG_NAME} must use Package format version 1 and runtime root runtime/");
    }
    let mut total = 0usize;
    let mut files = Vec::new();
    for (path, bytes) in raw_files {
        if path == WORK_CONFIG_NAME {
            continue;
        }
        total = total
            .checked_add(bytes.len())
            .context("Tool Work size overflow")?;
        if total > TOOL_PACKAGE_MAX_TOTAL_BYTES {
            bail!("Tool Work exceeds the 32 MiB Package limit");
        }
        let package_path = if path.starts_with("runtime/") || path.starts_with("source/") {
            path
        } else {
            format!("runtime/{path}")
        };
        files.push(ToolPackageInputFile {
            path: package_path,
            bytes,
        });
    }
    if let Some(source_root) = config.source_root.as_deref() {
        if source_root != "source/" || !files.iter().any(|file| file.path.starts_with("source/")) {
            bail!("{WORK_CONFIG_NAME} has a source root that does not match the Work files");
        }
    }
    let package = build_tool_package_v1(files, config.entrypoint)?;
    Ok(WorkPackage { package })
}

fn collect_work_files(
    root: &Path,
    directory: &Path,
    files: &mut Vec<(String, Vec<u8>)>,
    current_total: usize,
) -> Result<usize> {
    let mut total = current_total;
    for item in fs::read_dir(directory).with_context(|| format!("read {}", directory.display()))? {
        let item = item?;
        let path = item.path();
        let metadata = fs::symlink_metadata(&path)?;
        if metadata.file_type().is_symlink() {
            bail!("Tool Work must not contain symlinks: {}", path.display());
        }
        if metadata.is_dir() {
            total = collect_work_files(root, &path, files, total)?;
        } else if metadata.is_file() {
            let relative = path
                .strip_prefix(root)?
                .to_string_lossy()
                .replace('\\', "/");
            if relative.is_empty() || relative.starts_with('/') || relative.contains("../") {
                bail!("Tool Work contains an invalid relative path");
            }
            if files.len() > TOOL_PACKAGE_MAX_FILES {
                bail!("Tool Work contains too many files");
            }
            let remaining = TOOL_PACKAGE_MAX_TOTAL_BYTES.saturating_sub(total);
            let bytes = read_work_file(&path, remaining)?;
            total = total
                .checked_add(bytes.len())
                .context("Tool Work size overflow")?;
            files.push((relative, bytes));
        } else {
            bail!("Tool Work must contain only regular files and directories");
        }
    }
    Ok(total)
}

fn read_work_file(path: &Path, max_bytes: usize) -> Result<Vec<u8>> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        bail!("Tool Work input is not a regular file: {}", path.display());
    }
    if metadata.len() > max_bytes as u64 {
        bail!("Tool Work exceeds the 32 MiB Package limit");
    }
    let file = fs::File::open(path)?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(max_bytes.saturating_add(1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        bail!("Tool Work exceeds the 32 MiB Package limit");
    }
    Ok(bytes)
}

fn write_export(
    destination: &Path,
    descriptors: &[ugoite_domain::tool_package::ToolPackageFileDescriptor],
    blobs: &BTreeMap<ToolPackageDigest, Vec<u8>>,
    config_bytes: Option<&[u8]>,
) -> Result<()> {
    if destination.exists() || fs::symlink_metadata(destination).is_ok() {
        bail!(
            "export destination already exists: {}",
            destination.display()
        );
    }
    fs::create_dir(destination)
        .with_context(|| format!("create export directory {}", destination.display()))?;
    for descriptor in descriptors {
        let relative = Path::new(&descriptor.path);
        if relative.is_absolute()
            || relative.components().any(|component| {
                matches!(
                    component,
                    std::path::Component::ParentDir | std::path::Component::RootDir
                )
            })
        {
            bail!("Package descriptor path is unsafe for export");
        }
        let output = destination.join(relative);
        if let Some(parent) = output.parent() {
            create_export_parents(destination, parent)?;
        }
        let bytes = blobs
            .get(&descriptor.digest)
            .context("Package descriptor blob is missing")?;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&output)
            .with_context(|| format!("write Package file {}", output.display()))?;
        use std::io::Write;
        file.write_all(bytes)?;
    }
    if let Some(config_bytes) = config_bytes {
        let mut metadata_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination.join(WORK_CONFIG_NAME))?;
        use std::io::Write;
        metadata_file.write_all(config_bytes)?;
        metadata_file.sync_all()?;
    }
    Ok(())
}

fn write_oci_layout(
    destination: &Path,
    manifest_bytes: &[u8],
    blobs: &BTreeMap<ToolPackageDigest, Vec<u8>>,
    root_digest: &str,
) -> Result<()> {
    let root_digest = ToolPackageDigest::parse(root_digest.to_owned())?;
    if ToolPackageDigest::from_bytes(manifest_bytes) != root_digest {
        bail!("OCI Layout manifest bytes do not match the Package root digest");
    }
    if manifest_bytes.len() > TOOL_PACKAGE_MAX_MANIFEST_BYTES {
        bail!("OCI Layout manifest exceeds its size limit");
    }
    let mut total_bytes = manifest_bytes.len();
    for (digest, bytes) in blobs {
        if ToolPackageDigest::from_bytes(bytes).as_str() != digest.as_str() {
            bail!("OCI Layout blob bytes do not match their declared digest");
        }
        total_bytes = total_bytes
            .checked_add(bytes.len())
            .context("OCI Layout size overflow")?;
        if total_bytes > TOOL_PACKAGE_MAX_TOTAL_BYTES + TOOL_PACKAGE_MAX_MANIFEST_BYTES {
            bail!("OCI Layout exceeds its size limit");
        }
    }
    if destination.exists() || fs::symlink_metadata(destination).is_ok() {
        bail!(
            "export destination already exists: {}",
            destination.display()
        );
    }
    fs::create_dir(destination)
        .with_context(|| format!("create OCI Layout directory {}", destination.display()))?;

    let layout_bytes = br#"{"imageLayoutVersion":"1.0.0"}"#;
    write_export_file(destination, &destination.join("oci-layout"), layout_bytes)?;
    let index_bytes = serde_json::to_vec(&json!({
        "schemaVersion": 2,
        "manifests": [{
            "mediaType": TOOL_PACKAGE_MANIFEST_MEDIA_TYPE,
            "digest": root_digest,
            "size": manifest_bytes.len(),
            "artifactType": TOOL_PACKAGE_ARTIFACT_TYPE,
        }],
    }))?;
    write_export_file(destination, &destination.join("index.json"), &index_bytes)?;

    let manifest_path = destination
        .join("blobs")
        .join("sha256")
        .join(root_digest.hex());
    create_export_parents(
        destination,
        manifest_path.parent().context("manifest blob path")?,
    )?;
    write_export_file(destination, &manifest_path, manifest_bytes)?;
    for (digest, bytes) in blobs {
        let path = destination.join("blobs").join("sha256").join(digest.hex());
        create_export_parents(destination, path.parent().context("OCI blob path")?)?;
        if digest == &root_digest {
            if bytes.as_slice() != manifest_bytes {
                bail!("OCI Layout root digest collides with a different blob");
            }
            continue;
        }
        write_export_file(destination, &path, bytes)?;
    }
    Ok(())
}

fn write_export_file(destination: &Path, path: &Path, bytes: &[u8]) -> Result<()> {
    if !path.starts_with(destination) {
        bail!("export path escapes destination");
    }
    if let Some(parent) = path.parent() {
        create_export_parents(destination, parent)?;
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("write export file {}", path.display()))?;
    use std::io::Write;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn create_export_parents(destination: &Path, parent: &Path) -> Result<()> {
    let relative = parent.strip_prefix(destination)?;
    let mut current = destination.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => bail!("export path contains a non-directory or symlink"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&current)?,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn parse_field_inputs(
    field_args: &[String],
    field_files: &[String],
) -> Result<BTreeMap<String, Value>> {
    let mut fields = BTreeMap::new();
    for path in field_files {
        let text = if path == "-" {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text)?;
            text
        } else {
            fs::read_to_string(path).with_context(|| format!("read --fields-file {path}"))?
        };
        let value: Value =
            serde_json::from_str(&text).with_context(|| format!("parse --fields-file {path}"))?;
        let Value::Object(object) = value else {
            bail!("--fields-file {path} must contain a JSON object");
        };
        for (name, value) in object {
            if fields.insert(name.clone(), value).is_some() {
                bail!("duplicate Tool Form field {name:?}");
            }
        }
    }
    for argument in field_args {
        let (name, value) = argument
            .split_once('=')
            .context("--field must be KEY=VALUE")?;
        if name.is_empty() {
            bail!("--field must have a non-empty key");
        }
        if fields
            .insert(name.to_owned(), Value::String(value.to_owned()))
            .is_some()
        {
            bail!("duplicate Tool Form field {name:?}");
        }
    }
    Ok(fields)
}

fn object_map(value: &Value, key: &str) -> Result<BTreeMap<String, Value>> {
    let object = value
        .get(key)
        .and_then(Value::as_object)
        .with_context(|| format!("Entry Revision {key} must be an object"))?;
    Ok(object.clone().into_iter().collect())
}

fn canonical_revision_id(value: &str) -> Result<String> {
    Ok(Uuid::parse_str(value)?.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn package_reference_comes_from_the_exact_revision_form_snapshot() -> Result<()> {
        let revision = json!({
            "form_id": "00000000-0000-0000-0000-000000000123",
            "form_version": 4,
            "form_definition": { "tool_package_profile": 1, "fields": {
                "package": { "type": "string", "required": true, "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE },
                "label": { "type": "string" }
            }},
            "fields": { "package": format!("sha256:{}", "a".repeat(64)) }
        });
        let reference = package_reference_from_revision(&revision)?;
        assert_eq!(reference.package_field_name, "package");
        assert_eq!(reference.form_version, 4);
        Ok(())
    }

    #[test]
    fn package_reference_rejects_missing_and_ambiguous_fields() {
        let missing = json!({
            "form_id": "00000000-0000-0000-0000-000000000123", "form_version": 1,
            "form_definition": { "fields": { "label": { "type": "string" } } },
            "fields": { "label": "name" }
        });
        assert!(package_reference_from_revision(&missing).is_err());
        let ambiguous = json!({
            "form_id": "00000000-0000-0000-0000-000000000123", "form_version": 1,
            "form_definition": { "tool_package_profile": 1, "fields": {
                "one": { "type": "string", "required": true, "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE },
                "two": { "type": "string", "required": true, "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE }
            } },
            "fields": { "one": "x", "two": "y" }
        });
        assert!(package_reference_from_revision(&ambiguous).is_err());
    }

    #[test]
    fn directory_work_defaults_to_runtime_index_and_rejects_symlinks() -> Result<()> {
        let directory = tempfile::tempdir()?;
        fs::write(
            directory.path().join("index.html"),
            "<meta name=\"ugoite-api\" content=\"1\"><form></form>",
        )?;
        let work = read_work_package(directory.path())?;
        assert!(work
            .package
            .descriptors
            .iter()
            .any(|item| item.path == "runtime/index.html"));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(
                directory.path().join("index.html"),
                directory.path().join("link.html"),
            )?;
            assert!(read_work_package(directory.path()).is_err());
        }
        Ok(())
    }

    #[test]
    fn single_file_work_becomes_the_default_entrypoint() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let input = directory.path().join("expense.html");
        fs::write(
            &input,
            "<meta name=\"ugoite-api\" content=\"1\"><form></form>",
        )?;
        let work = read_work_package(&input)?;
        let plan = inspect_tool_package_manifest_v1(&work.package.manifest_bytes)?;
        assert_eq!(plan.root_digest, work.package.root_digest);
        assert!(work
            .package
            .descriptors
            .iter()
            .any(|item| item.path == "runtime/index.html"));
        Ok(())
    }

    #[test]
    fn work_config_selects_a_custom_runtime_entrypoint() -> Result<()> {
        let directory = tempfile::tempdir()?;
        fs::write(
            directory.path().join(WORK_CONFIG_NAME),
            r#"{"format_version":1,"runtime_root":"runtime/","entrypoint":"app.html"}"#,
        )?;
        fs::create_dir(directory.path().join("runtime"))?;
        fs::write(
            directory.path().join("runtime/app.html"),
            "<meta name=\"ugoite-api\" content=\"1\"><form></form>",
        )?;
        let work = read_work_package(directory.path())?;
        let package = validate_tool_package_v1(&work.package.manifest_bytes, &work.package.blobs)?;
        assert_eq!(package.config.entrypoint, "app.html");
        Ok(())
    }

    #[test]
    fn oci_layout_export_preserves_exact_package_bytes() -> Result<()> {
        let package = build_tool_package_v1(
            vec![ToolPackageInputFile {
                path: "runtime/index.html".to_owned(),
                bytes: b"<meta name=\"ugoite-api\" content=\"1\"><form></form>".to_vec(),
            }],
            "index.html",
        )?;
        let parent = tempfile::tempdir()?;
        let destination = parent.path().join("layout");
        write_oci_layout(
            &destination,
            &package.manifest_bytes,
            &package.blobs,
            package.root_digest.as_str(),
        )?;

        assert_eq!(
            fs::read(destination.join("oci-layout"))?,
            br#"{"imageLayoutVersion":"1.0.0"}"#
        );
        let index: Value = serde_json::from_slice(&fs::read(destination.join("index.json"))?)?;
        let descriptor = &index["manifests"][0];
        assert_eq!(
            descriptor["mediaType"].as_str(),
            Some(TOOL_PACKAGE_MANIFEST_MEDIA_TYPE)
        );
        assert_eq!(
            descriptor["artifactType"].as_str(),
            Some(TOOL_PACKAGE_ARTIFACT_TYPE)
        );
        assert_eq!(
            descriptor["digest"].as_str(),
            Some(package.root_digest.as_str())
        );
        assert_eq!(
            descriptor["size"].as_u64(),
            Some(package.manifest_bytes.len() as u64)
        );
        assert_eq!(
            fs::read(
                destination
                    .join("blobs/sha256")
                    .join(package.root_digest.hex())
            )?,
            package.manifest_bytes
        );
        for (digest, bytes) in &package.blobs {
            assert_eq!(
                fs::read(destination.join("blobs/sha256").join(digest.hex()))?.as_slice(),
                bytes.as_slice()
            );
        }
        assert!(write_oci_layout(
            &destination,
            &package.manifest_bytes,
            &package.blobs,
            package.root_digest.as_str(),
        )
        .is_err());
        Ok(())
    }

    #[test]
    fn publish_field_inputs_reject_duplicate_keys() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let fields_file = directory.path().join("fields.json");
        fs::write(&fields_file, r#"{"name":"first"}"#)?;
        let error = parse_field_inputs(
            &["name=second".to_owned()],
            &[fields_file.to_string_lossy().into_owned()],
        );
        assert!(error.is_err());
        Ok(())
    }
}
