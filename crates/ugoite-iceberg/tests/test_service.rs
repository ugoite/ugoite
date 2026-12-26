//! Phase 6 service-boundary coverage for server and CLI adapters.

mod common;

use common::LegacyServiceEntryExt;

use anyhow::Result;
use chrono::Utc;
use serde_json::{json, Map};
use std::collections::{BTreeMap, BTreeSet};
use ugoite_core::entry_query::{EntryPageRequest, EntryProjection, EntryQuery, EntryQueryScope};
use ugoite_core::error::{AppError, ErrorCode};
use ugoite_core::sql_query::{SavedSqlRevisionRef, SqlQueryCountRequest, SqlQueryRequest};
use ugoite_domain::id::{FormId, RevisionId, SpaceId};
use ugoite_domain::identity::{
    AccessPolicy, PrincipalKind, PrincipalState, SpacePrincipal, SpaceRole,
};
use ugoite_domain::tool::{ToolAccessScope, ToolRunCapabilityClaims, ToolRunContext};
use ugoite_domain::tool_package::{
    build_tool_package_v1, ToolPackageInputFile, TOOL_PACKAGE_PROFILE_V1,
    TOOL_PACKAGE_SEMANTIC_ROLE,
};
use ugoite_iceberg::authorization::{Authorizer, ResourceKind, ResourceRef};
use ugoite_iceberg::saved_sql::{SqlKind, SqlPayload};
use ugoite_iceberg::service::UgoiteService;
use uuid::Uuid;

fn semantic_error_code(error: anyhow::Error) -> ErrorCode {
    error
        .downcast::<AppError>()
        .expect("entry write failures must be typed AppErrors")
        .code()
}

#[tokio::test]
async fn tool_run_capabilities_preserve_scope_and_reject_tampering() -> Result<()> {
    let service = UgoiteService::new("memory://tool-run-capability")?;
    let principal_id = Uuid::from_u128(801);
    let space_id = service
        .create_space_for_principal("tool-capability", principal_id, "Owner")
        .await?;
    let claims = ToolRunCapabilityClaims {
        context: ToolRunContext {
            space_id: SpaceId::from_uuid(space_id),
            tool_entry_id: "expense-tool".to_string(),
            tool_revision_id: RevisionId::from_uuid(Uuid::now_v7()),
            access: ToolAccessScope::Caller,
        },
        principal_id,
    };
    let token = service
        .issue_tool_run_capability(&space_id.to_string(), &claims)
        .await?;
    assert_eq!(
        service
            .verify_tool_run_capability(&space_id.to_string(), &token)
            .await?,
        claims
    );

    let mut tampered = token.into_bytes();
    let last = tampered.last_mut().expect("token has a signature");
    *last = if *last == b'a' { b'b' } else { b'a' };
    let tampered = String::from_utf8(tampered)?;
    assert!(service
        .verify_tool_run_capability(&space_id.to_string(), &tampered)
        .await
        .is_err());
    Ok(())
}

#[tokio::test]
async fn local_tool_run_scopes_operations_and_keeps_change_source_provenance() -> Result<()> {
    let service = UgoiteService::new("memory://local-tool-run")?;
    service.create_space("tool-space").await?;
    let space_id = "tool-space".to_owned();
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "Tool",
                "tool_package_profile": TOOL_PACKAGE_PROFILE_V1,
                "fields": {
                    "Package": {
                        "type": "string",
                        "required": true,
                        "semantic_role": TOOL_PACKAGE_SEMANTIC_ROLE
                    }
                }
            }),
        )
        .await?;
    let tool_form = service.get_form(&space_id, "Tool").await?;
    let tool_form_id: FormId = serde_json::from_value(tool_form["id"].clone())?;
    let tool_form_version = tool_form["version"]
        .as_u64()
        .and_then(|version| u32::try_from(version).ok())
        .expect("Tool Form version");
    let package = build_tool_package_v1(
        vec![ToolPackageInputFile {
            path: "runtime/index.html".to_owned(),
            bytes: b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><html><body><main>Tool package v1</main></body></html>"
                .to_vec(),
        }],
        "index.html",
    )?;
    let tool = service
        .publish_tool_package_local(
            &space_id,
            tool_form_id,
            tool_form_version,
            &package,
            None,
            None,
            BTreeMap::new(),
            None,
            BTreeMap::new(),
            "cli",
        )
        .await?;
    let tool_entry_id = tool["id"].as_str().expect("Tool Entry ID").to_owned();
    assert_eq!(
        tool["fields"]["Package"],
        package.root_digest.to_string(),
        "the Entry stores the package root, not HTML source"
    );
    let tool_revision_id = tool["revision_id"]
        .as_str()
        .expect("Tool revision ID")
        .to_owned();
    let context = service
        .open_tool_run_local(
            &space_id,
            &tool_entry_id,
            &tool_revision_id,
            ToolAccessScope::Caller,
        )
        .await?;
    assert_eq!(
        service
            .read_tool_package_manifest_local(&space_id, &context)
            .await?,
        package.manifest_bytes
    );

    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "Note",
                "fields": {"Title": {"type": "string"}}
            }),
        )
        .await?;
    let note_form = service.get_form(&space_id, "Note").await?;
    let note_form_id: ugoite_domain::id::FormId = serde_json::from_value(note_form["id"].clone())?;
    let note_form_version = note_form["version"]
        .as_u64()
        .and_then(|version| u32::try_from(version).ok())
        .expect("Note Form version");
    let title_field_id = note_form["fields"]["Title"]["id"]
        .as_i64()
        .and_then(|value| i32::try_from(value).ok())
        .and_then(|value| ugoite_domain::id::FieldId::new(value).ok())
        .expect("Title Field ID");
    let created = service
        .create_tool_entry_local(
            &space_id,
            &context,
            note_form_id,
            note_form_version,
            vec!["from-tool".to_owned()],
            vec![ugoite_domain::tool::ToolFieldValue {
                field_id: title_field_id,
                value: json!("Draft"),
            }],
            "local-tool-create".to_owned(),
            "cli",
        )
        .await?;
    assert_eq!(
        created
            .as_object()
            .map(|value| { value.keys().map(String::as_str).collect::<BTreeSet<_>>() }),
        Some(BTreeSet::from(["change_id", "id", "revision_id"])),
        "local write results match the remote Tool API"
    );
    assert_eq!(created["change_id"], "local-tool-create");
    let created_id = created["id"].as_str().expect("created Entry ID");
    let created_revision = created["revision_id"]
        .as_str()
        .expect("created revision ID");
    let created_content = service
        .entry_revision(&space_id, created_id, created_revision)
        .await?;
    assert_eq!(
        created_content["form_id"], note_form["id"],
        "{created_content:#}"
    );
    service
        .get_tool_entry_local(&space_id, &context, note_form_id, created_id)
        .await?;

    let outside_scope = service
        .create_structured_entry_with_receipt(
            &space_id,
            "outside-tool-scope",
            "Note".to_owned(),
            Vec::new(),
            BTreeMap::from([("Title".to_owned(), json!("Outside"))]),
            BTreeMap::new(),
            "cli",
        )
        .await?
        .0;
    let restricted_context = service
        .open_tool_run_local(
            &space_id,
            &tool_entry_id,
            &tool_revision_id,
            ToolAccessScope::Restricted {
                forms: BTreeMap::from([(
                    note_form_id,
                    ugoite_domain::tool::ToolFormAccess {
                        read: ugoite_domain::tool::ToolEntryGrant::Only {
                            entry_ids: BTreeSet::from([created_id.to_owned()]),
                        },
                        create: false,
                        update: ugoite_domain::tool::ToolEntryGrant::None,
                    },
                )]),
            },
        )
        .await?;
    let scoped_page = service
        .query_tool_entries_local(
            &space_id,
            &restricted_context,
            EntryPageRequest {
                query: EntryQuery {
                    scope: EntryQueryScope::Form {
                        form_id: note_form_id,
                    },
                    text: None,
                    filters: Vec::new(),
                    sort: Vec::new(),
                },
                projection: EntryProjection::Preview,
                limit: 100,
                after: None,
                // A caller cannot widen the run's immutable launch ceiling.
                tool_access: Some(ToolAccessScope::Caller),
            },
        )
        .await?;
    assert_eq!(
        scoped_page
            .rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec![created_id],
        "the local Tool adapter replaces an untrusted broader scope"
    );
    assert_ne!(outside_scope["id"], created_id);

    let updated = service
        .update_tool_entry_local(
            &space_id,
            &context,
            created_id,
            note_form_id,
            note_form_version,
            created_revision,
            None,
            vec![ugoite_domain::tool::ToolFieldValue {
                field_id: title_field_id,
                value: json!("Reviewed"),
            }],
            "local-tool-update".to_owned(),
            "cli",
        )
        .await?;
    assert_eq!(
        updated
            .as_object()
            .map(|value| { value.keys().map(String::as_str).collect::<BTreeSet<_>>() }),
        Some(BTreeSet::from(["change_id", "id", "revision_id"])),
        "local write results match the remote Tool API"
    );
    assert_eq!(updated["change_id"], "local-tool-update");
    let changes = service.list_changes(&space_id).await?;
    let changes = changes.as_array().expect("Change list");
    for change_id in ["local-tool-create", "local-tool-update"] {
        let change = changes
            .iter()
            .find(|change| change["change_id"] == change_id)
            .expect("Tool Change was published");
        assert_eq!(change["change"]["actor_principal_id"], "cli");
        assert_eq!(change["change"]["source"]["kind"], "tool");
        assert_eq!(change["change"]["source"]["entry_id"], tool_entry_id);
        assert_eq!(change["change"]["source"]["revision_id"], tool_revision_id);
    }

    let newer_package = build_tool_package_v1(
        vec![ToolPackageInputFile {
            path: "runtime/index.html".to_owned(),
            bytes: b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><html><body><main>Tool package v2</main></body></html>"
                .to_vec(),
        }],
        "index.html",
    )?;
    let newer_tool = service
        .publish_tool_package_local(
            &space_id,
            tool_form_id,
            tool_form_version,
            &newer_package,
            Some(&tool_entry_id),
            Some(&tool_revision_id),
            BTreeMap::new(),
            None,
            BTreeMap::new(),
            "cli",
        )
        .await?;
    assert_ne!(newer_tool["revision_id"], tool_revision_id);
    let historical = service
        .open_tool_run_local(
            &space_id,
            &tool_entry_id,
            &tool_revision_id,
            ToolAccessScope::Caller,
        )
        .await?;
    assert_eq!(historical.access, ToolAccessScope::CallerReadOnly);
    assert!(service
        .create_tool_entry_local(
            &space_id,
            &historical,
            note_form_id,
            note_form_version,
            Vec::new(),
            vec![ugoite_domain::tool::ToolFieldValue {
                field_id: title_field_id,
                value: json!("Blocked"),
            }],
            "historical-tool-create".to_owned(),
            "cli",
        )
        .await
        .is_err());
    Ok(())
}

/// Raw and structured writes share one admission/auth prelude, so the same
/// denied principal fails with the same semantic error code on both paths.
#[tokio::test]
async fn raw_and_structured_denied_principal_share_semantic_error_code() -> Result<()> {
    let service = UgoiteService::new("memory://raw-structured-denied-parity")?;
    let owner = Uuid::from_u128(301);
    let editor = Uuid::from_u128(302);
    let space_id = service
        .create_space_for_principal("denied-parity", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &serde_json::json!({
                "name": "Note",
                "fields": {"Body": {"type": "markdown"}}
            }),
        )
        .await?;
    service
        .create_entry_authorized_for_principals(
            &space_id,
            "denied-note",
            "---\nform: Note\n---\n# Denied\n\n## Body\nInitial",
            "owner",
            &[owner],
        )
        .await?;

    let authorizer = Authorizer::new(service.operator().clone());
    authorizer
        .add_human_member(
            &space_id,
            owner,
            SpacePrincipal {
                principal_id: editor,
                kind: PrincipalKind::Human,
                display_name: "Editor".to_string(),
                state: PrincipalState::Active,
                created_at: Utc::now().to_rfc3339(),
            },
            SpaceRole::Editor,
        )
        .await?;
    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Form,
                id: "Note".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;

    let raw_create = service
        .create_entry_authorized_for_principals(
            &space_id,
            "denied-raw",
            "---\nform: Note\n---\n# Denied",
            "editor",
            &[editor],
        )
        .await
        .expect_err("denied raw create must fail");
    let mut structured_fields = BTreeMap::new();
    structured_fields.insert("Body".to_string(), json!("Denied"));
    let structured_create = service
        .create_structured_entry_authorized_for_principals(
            &space_id,
            "denied-structured",
            "Note".to_string(),
            Vec::new(),
            structured_fields,
            BTreeMap::new(),
            "editor",
            &[editor],
        )
        .await
        .expect_err("denied structured create must fail");
    assert_eq!(
        semantic_error_code(raw_create),
        semantic_error_code(structured_create)
    );

    let raw_update = service
        .update_entry_authorized_for_principals(
            &space_id,
            "denied-note",
            "---\nform: Note\n---\n# Denied",
            None,
            "editor",
            &[editor],
        )
        .await
        .expect_err("denied raw update must fail");
    let mut structured_update_fields = BTreeMap::new();
    structured_update_fields.insert("Body".to_string(), json!("Denied"));
    let structured_update = service
        .update_structured_entry_authorized_for_principals(
            &space_id,
            "denied-note",
            None,
            None,
            structured_update_fields,
            BTreeMap::new(),
            None,
            "editor",
            &[editor],
        )
        .await
        .expect_err("denied structured update must fail");
    assert_eq!(
        semantic_error_code(raw_update),
        semantic_error_code(structured_update)
    );
    Ok(())
}

/// The same admissible update through raw Markdown and structured fields
/// reaches the same durable revision representation.
#[tokio::test]
async fn raw_and_structured_admissible_updates_reach_same_durable_outcome() -> Result<()> {
    let service = UgoiteService::new("memory://raw-structured-update-parity")?;
    let owner = Uuid::from_u128(303);
    let space_id = service
        .create_space_for_principal("update-parity", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &serde_json::json!({
                "name": "Note",
                "fields": {"Body": {"type": "markdown"}}
            }),
        )
        .await?;
    for entry_id in ["parity-raw", "parity-structured"] {
        service
            .create_entry_authorized_for_principals(
                &space_id,
                entry_id,
                "---\nform: Note\n---\n# Parity\n\n## Body\nInitial",
                "owner",
                &[owner],
            )
            .await?;
    }

    service
        .update_entry_authorized_for_principals(
            &space_id,
            "parity-raw",
            "---\nform: Note\n---\n# Parity\n\n## Body\nUpdated",
            None,
            "owner",
            &[owner],
        )
        .await?;
    let mut fields = BTreeMap::new();
    fields.insert("Body".to_string(), json!("Updated"));
    service
        .update_structured_entry_authorized_for_principals(
            &space_id,
            "parity-structured",
            None,
            None,
            fields,
            BTreeMap::new(),
            None,
            "owner",
            &[owner],
        )
        .await?;

    let raw = service.get_entry(&space_id, "parity-raw").await?;
    let structured = service.get_entry(&space_id, "parity-structured").await?;
    for key in ["content", "frontmatter", "sections"] {
        assert_eq!(raw[key], structured[key], "durable {key} must agree");
    }
    Ok(())
}

#[tokio::test]
async fn test_service_boundary_covers_primary_adapter_operations() -> Result<()> {
    let service = UgoiteService::new("memory://core-service-boundary")?;

    service.create_space("demo").await?;
    let spaces = service.list_space_ids().await?;
    assert_eq!(spaces, vec!["demo"]);

    service
        .upsert_form(
            "demo",
            &serde_json::json!({
                "name": "Note",
                "fields": {
                    "Body": {"type": "markdown"}
                }
            }),
        )
        .await?;
    assert_eq!(service.get_form("demo", "Note").await?["name"], "Note");

    let created = service
        .create_entry(
            "demo",
            "first",
            "---\nform: Note\n---\n# First\n\n## Body\nhello service",
            "test",
        )
        .await?;
    assert_eq!(created["id"], "first");

    let entries = service.list_entries("demo").await?;
    assert_eq!(entries.len(), 1);

    let page = service
        .query_entry_page(
            "demo",
            EntryPageRequest {
                query: EntryQuery {
                    scope: EntryQueryScope::All,
                    text: Some("service".to_string()),
                    filters: Vec::new(),
                    sort: Vec::new(),
                },
                projection: EntryProjection::Preview,
                limit: 10,
                after: None,

                tool_access: None,
            },
        )
        .await?;
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].id, "first");

    let asset = service.save_asset("demo", "hello.txt", b"hello").await?;
    let content = service.read_asset("demo", &asset.asset_id).await?;
    assert_eq!(content.bytes, b"hello");

    service.delete_asset("demo", &asset.asset_id).await?;

    Ok(())
}

#[tokio::test]
async fn authorized_entry_reads_find_entries_after_creating_multiple_asset_forms() -> Result<()> {
    let service = UgoiteService::new("memory://authorized-multiple-asset-forms")?;
    let owner = Uuid::from_u128(301);
    let space_id = service
        .create_space_for_principal("authorized-multiple-asset-forms", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "MediaAssets",
                "fields": {
                    "thumbnail": {"type": "asset_reference", "required": true},
                    "microscope_images": {
                        "type": "list",
                        "required": true,
                        "items": {"type": "asset_reference"}
                    }
                }
            }),
        )
        .await?;
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "ContractsAssets",
                "fields": {
                    "contract": {"type": "asset_reference", "required": true},
                    "raw_data": {
                        "type": "list",
                        "required": true,
                        "items": {"type": "asset_reference"}
                    }
                }
            }),
        )
        .await?;

    let thumbnail = service
        .save_asset(&space_id, "thumbnail.txt", b"thumbnail")
        .await?;
    let microscope_a = service
        .save_asset(&space_id, "microscope-a.txt", b"a")
        .await?;
    let contract = service
        .save_asset(&space_id, "contract.pdf", b"contract")
        .await?;
    let raw_data = service
        .save_asset(&space_id, "raw-data.csv", b"raw")
        .await?;

    let media_id = "media-entry";
    service
        .create_entry_authorized_for_principals(
            &space_id,
            media_id,
            &format!(
                "---\nform: MediaAssets\nthumbnail: {}\nmicroscope_images: [{}]\n---\n# Media",
                serde_json::to_string(&thumbnail)?,
                serde_json::to_string(&microscope_a)?
            ),
            "owner",
            &[owner],
        )
        .await?;
    assert_eq!(
        service
            .get_entry_authorized_for_principals(&space_id, media_id, &[owner])
            .await?["id"],
        media_id
    );

    let contracts_id = "contracts-entry";
    service
        .create_entry_authorized_for_principals(
            &space_id,
            contracts_id,
            &format!(
                "---\nform: ContractsAssets\ncontract: {}\nraw_data: [{}]\n---\n# Contracts",
                serde_json::to_string(&contract)?,
                serde_json::to_string(&raw_data)?
            ),
            "owner",
            &[owner],
        )
        .await?;
    assert_eq!(
        service
            .get_entry_authorized_for_principals(&space_id, contracts_id, &[owner])
            .await?["id"],
        contracts_id
    );
    Ok(())
}

#[tokio::test]
async fn authorized_entry_writes_apply_form_entry_and_delegated_principal_policies() -> Result<()> {
    let service = UgoiteService::new("memory://authorized-entry-writes")?;
    let owner = Uuid::from_u128(201);
    let editor = Uuid::from_u128(202);
    let space_id = service
        .create_space_for_principal("authorized-entry-writes", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &serde_json::json!({
                "name": "Note",
                "fields": {"Body": {"type": "markdown"}}
            }),
        )
        .await?;
    service
        .create_entry(
            &space_id,
            "note-1",
            "---\nform: Note\n---\n# Initial\n\n## Body\nInitial",
            "owner",
        )
        .await?;
    let initial_revision = service.get_entry(&space_id, "note-1").await?["revision_id"]
        .as_str()
        .expect("initial revision")
        .to_string();

    let authorizer = Authorizer::new(service.operator().clone());
    authorizer
        .add_human_member(
            &space_id,
            owner,
            SpacePrincipal {
                principal_id: editor,
                kind: PrincipalKind::Human,
                display_name: "Editor".to_string(),
                state: PrincipalState::Active,
                created_at: Utc::now().to_rfc3339(),
            },
            SpaceRole::Editor,
        )
        .await?;
    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Form,
                id: "Note".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;
    assert!(service
        .create_entry_authorized_for_principals(
            &space_id,
            "denied-note",
            "---\nform: Note\n---\n# Denied",
            "editor",
            &[editor],
        )
        .await
        .is_err());
    assert!(service
        .update_entry_authorized_for_principals(
            &space_id,
            "note-1",
            "---\nform: Note\n---\n# Denied",
            None,
            "editor",
            &[editor],
        )
        .await
        .is_err());
    assert!(service
        .restore_entry_authorized_for_principals(
            &space_id,
            "note-1",
            &initial_revision,
            "editor",
            &[editor],
        )
        .await
        .is_err());

    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Form,
                id: "Note".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: true,
                grants: Vec::new(),
            },
        )
        .await?;
    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Entry,
                id: "note-1".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;
    assert!(service
        .update_entry_authorized_for_principals(
            &space_id,
            "note-1",
            "---\nform: Note\n---\n# Entry denied",
            None,
            "owner",
            &[owner, editor],
        )
        .await
        .is_err());

    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Entry,
                id: "note-1".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: true,
                grants: Vec::new(),
            },
        )
        .await?;
    service
        .update_entry_authorized_for_principals(
            &space_id,
            "note-1",
            "---\nform: Note\n---\n# Delegated update",
            None,
            "owner",
            &[owner, editor],
        )
        .await?;
    Ok(())
}

#[tokio::test]
async fn saved_sql_acl_is_applied_before_payload_decode() -> Result<()> {
    let service = UgoiteService::new("memory://saved-sql-acl-boundary")?;
    let owner = Uuid::from_u128(301);
    let viewer = Uuid::from_u128(302);
    let space_id = service
        .create_space_for_principal("saved-sql-acl", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "Note",
                "fields": {"Body": {"type": "string"}}
            }),
        )
        .await?;
    service
        .create_entry(
            &space_id,
            "saved-sql-acl-entry",
            "---\nform: Note\n---\n# Note\n\n## Body\nHello",
            "owner",
        )
        .await?;
    let form: ugoite_domain::id::FormId =
        serde_json::from_value(service.get_form(&space_id, "Note").await?["id"].clone())?;
    let relation = ugoite_domain::form::sql_relation_name(form);
    let payload = |name: &str| SqlPayload {
        name: Some(name.to_string()),
        kind: SqlKind::UserQuery,
        metadata: None,
        sql: format!("SELECT \"_ugoite_id\" FROM \"{relation}\""),
        variables: json!([]),
    };
    let visible = service
        .create_saved_sql(&space_id, Some("visible"), &payload("Visible"), "owner")
        .await?;
    service
        .create_saved_sql(&space_id, Some("hidden"), &payload("Hidden"), "owner")
        .await?;
    service
        .authorized_saved_sql_entry_scope_for_principals(&space_id, &[])
        .await
        .expect_err("authorized saved-SQL reads must reject an empty principal set");

    let authorizer = Authorizer::new(service.operator().clone());
    authorizer
        .add_human_member(
            &space_id,
            owner,
            SpacePrincipal {
                principal_id: viewer,
                kind: PrincipalKind::Human,
                display_name: "Viewer".to_string(),
                state: PrincipalState::Active,
                created_at: Utc::now().to_rfc3339(),
            },
            SpaceRole::Viewer,
        )
        .await?;
    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::SavedSql,
                id: "hidden".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;

    let visible_source = SavedSqlRevisionRef {
        id: "visible".to_string(),
        revision_id: visible["revision_id"]
            .as_str()
            .expect("saved SQL revision id")
            .to_string(),
    };
    let visible_page = service
        .query_sql_authorized_for_principals(
            &space_id,
            &[viewer],
            SqlQueryRequest {
                form_binding_guards: Vec::new(),
                binding_base: None,
                sql: String::new(),
                parameters: Map::new(),
                parameter_types: BTreeMap::new(),
                include_exact_integer_values: false,
                limit: 10,
                continuation: None,
                saved_sql: Some(visible_source.clone()),
            },
        )
        .await?;
    assert_eq!(visible_page.rows.len(), 1);
    assert_eq!(
        service
            .count_sql_authorized_for_principals(
                &space_id,
                &[viewer],
                SqlQueryCountRequest {
                    form_binding_guards: Vec::new(),
                    binding_base: None,
                    sql: String::new(),
                    parameters: Map::new(),
                    parameter_types: BTreeMap::new(),
                    saved_sql: Some(visible_source.clone()),
                },
            )
            .await?,
        1
    );
    let scope = service
        .authorized_saved_sql_entry_scope_for_principals(&space_id, &[viewer])
        .await?;
    let hidden_entry_id = Uuid::new_v5(&Uuid::NAMESPACE_URL, b"hidden").into();
    assert!(matches!(
        &scope,
        ugoite_core::query::EntryScope::AllExcept(ids) if ids.contains(&hidden_entry_id)
    ));
    let listed = service
        .list_saved_sql_authorized_for_principals(&space_id, &[viewer])
        .await?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], "visible");

    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::SavedSql,
                id: "visible".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;
    assert!(service
        .query_sql_authorized_for_principals(
            &space_id,
            &[viewer],
            SqlQueryRequest {
                form_binding_guards: Vec::new(),
                binding_base: None,
                sql: String::new(),
                parameters: Map::new(),
                parameter_types: BTreeMap::new(),
                include_exact_integer_values: false,
                limit: 10,
                continuation: None,
                saved_sql: Some(visible_source.clone()),
            },
        )
        .await
        .is_err());
    assert!(service
        .count_sql_authorized_for_principals(
            &space_id,
            &[viewer],
            SqlQueryCountRequest {
                form_binding_guards: Vec::new(),
                binding_base: None,
                sql: String::new(),
                parameters: Map::new(),
                parameter_types: BTreeMap::new(),
                saved_sql: Some(visible_source),
            },
        )
        .await
        .is_err());

    Ok(())
}

#[tokio::test]
async fn saved_sql_form_authorization_is_rechecked_for_continuation_and_count() -> Result<()> {
    let service = UgoiteService::new("memory://saved-sql-form-auth-recheck")?;
    let owner = Uuid::from_u128(311);
    let viewer = Uuid::from_u128(312);
    let space_id = service
        .create_space_for_principal("saved-sql-form-auth", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &json!({"name": "Note", "fields": {"Body": {"type": "string"}}}),
        )
        .await?;
    for id in ["first", "second"] {
        service
            .create_entry(
                &space_id,
                &format!("saved-sql-{id}"),
                &format!("---\nform: Note\n---\n# Note\n\n## Body\n{id}"),
                "owner",
            )
            .await?;
    }
    let authorizer = Authorizer::new(service.operator().clone());
    authorizer
        .add_human_member(
            &space_id,
            owner,
            SpacePrincipal {
                principal_id: viewer,
                kind: PrincipalKind::Human,
                display_name: "Viewer".to_string(),
                state: PrincipalState::Active,
                created_at: Utc::now().to_rfc3339(),
            },
            SpaceRole::Viewer,
        )
        .await?;
    let saved = service
        .create_saved_sql(
            &space_id,
            Some("bound-note-query"),
            &SqlPayload {
                name: Some("Notes".into()),
                kind: SqlKind::UserQuery,
                metadata: None,
                sql: "SELECT \"_ugoite_id\" FROM \"Note\" ORDER BY \"_ugoite_id\"".into(),
                variables: json!([]),
            },
            "owner",
        )
        .await?;
    let source = SavedSqlRevisionRef {
        id: "bound-note-query".into(),
        revision_id: saved["revision_id"].as_str().unwrap().into(),
    };
    let first = service
        .query_sql_authorized_for_principals(
            &space_id,
            &[viewer],
            SqlQueryRequest {
                form_binding_guards: Vec::new(),
                binding_base: None,
                sql: String::new(),
                parameters: Map::new(),
                parameter_types: BTreeMap::new(),
                include_exact_integer_values: false,
                limit: 1,
                continuation: None,
                saved_sql: Some(source.clone()),
            },
        )
        .await?;
    let continuation = first.next.expect("second page continuation");
    assert!(first.has_more);

    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Form,
                id: "Note".to_string(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;
    assert!(
        service
            .query_sql_authorized_for_principals(
                &space_id,
                &[viewer],
                SqlQueryRequest {
                    form_binding_guards: Vec::new(),
                    binding_base: None,
                    sql: String::new(),
                    parameters: Map::new(),
                    parameter_types: BTreeMap::new(),
                    include_exact_integer_values: false,
                    limit: 1,
                    continuation: Some(continuation),
                    saved_sql: Some(source.clone()),
                },
            )
            .await
            .is_err(),
        "a continuation must recheck current Form authorization"
    );
    assert!(
        service
            .count_sql_authorized_for_principals(
                &space_id,
                &[viewer],
                SqlQueryCountRequest {
                    form_binding_guards: Vec::new(),
                    binding_base: None,
                    sql: String::new(),
                    parameters: Map::new(),
                    parameter_types: BTreeMap::new(),
                    saved_sql: Some(source),
                },
            )
            .await
            .is_err(),
        "count must recheck current Form authorization"
    );
    Ok(())
}

#[tokio::test]
async fn saved_sql_identity_is_generated_by_the_shared_service() -> Result<()> {
    let service = UgoiteService::new("memory://saved-sql-generated-id")?;
    let owner = Uuid::from_u128(303);
    let space_id = service
        .create_space_for_principal("saved-sql-generated-id", owner, "Owner")
        .await?
        .to_string();
    let created = service
        .create_saved_sql(
            &space_id,
            None,
            &SqlPayload {
                name: Some("Generated identity".to_string()),
                kind: SqlKind::UserQuery,
                metadata: None,
                sql: "SELECT 1".to_string(),
                variables: json!([]),
            },
            &owner.to_string(),
        )
        .await?;
    let sql_id = created["id"].as_str().expect("create returns SQL id");
    assert_eq!(Uuid::parse_str(sql_id)?.get_version_num(), 4);
    assert_eq!(
        service.get_saved_sql(&space_id, sql_id).await?["id"],
        sql_id
    );
    Ok(())
}

#[tokio::test]
async fn authorized_entry_query_has_exact_policy_filtered_rows_and_no_form_leak() -> Result<()> {
    let service = UgoiteService::new("memory://authorized-structured-search-contract")?;
    let owner = Uuid::from_u128(401);
    let viewer = Uuid::from_u128(402);
    let space_id = service
        .create_space_for_principal("authorized-structured-search-contract", owner, "Owner")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": "Task",
                "fields": {"summary": {"type": "string"}}
            }),
        )
        .await?;
    service
        .create_entry(
            &space_id,
            "visible-task",
            "---\nform: Task\nsummary: visible\n---\n# Visible",
            "owner",
        )
        .await?;
    service
        .create_entry(
            &space_id,
            "hidden-task",
            "---\nform: Task\nsummary: hidden\n---\n# Hidden",
            "owner",
        )
        .await?;

    let form_id: ugoite_domain::id::FormId =
        serde_json::from_value(service.get_form(&space_id, "Task").await?["id"].clone())?;
    let request = EntryPageRequest {
        query: EntryQuery {
            scope: EntryQueryScope::Form { form_id },
            text: None,
            filters: Vec::new(),
            sort: Vec::new(),
        },
        projection: EntryProjection::Preview,
        limit: 100,
        after: None,

        tool_access: None,
    };
    let direct = service.query_entry_page(&space_id, request.clone()).await?;
    let direct_ids = direct
        .rows
        .iter()
        .map(|row| row.id.clone())
        .collect::<Vec<_>>();
    assert_eq!(direct_ids, vec!["hidden-task", "visible-task"]);

    let local_restricted_scope = ToolAccessScope::Restricted {
        forms: BTreeMap::from([(
            form_id,
            ugoite_domain::tool::ToolFormAccess {
                read: ugoite_domain::tool::ToolEntryGrant::Only {
                    entry_ids: BTreeSet::from(["visible-task".to_string()]),
                },
                create: false,
                update: ugoite_domain::tool::ToolEntryGrant::None,
            },
        )]),
    };
    let mut local_restricted_request = request.clone();
    local_restricted_request.tool_access = Some(local_restricted_scope.clone());
    let local_restricted_page = service
        .query_entry_page(&space_id, local_restricted_request)
        .await?;
    assert_eq!(
        local_restricted_page
            .rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["visible-task"],
        "a local Tool scope narrows rows before the EntryQuery page is built"
    );

    let mut local_first_page_request = request.clone();
    local_first_page_request.limit = 1;
    local_first_page_request.tool_access = Some(ToolAccessScope::Restricted {
        forms: BTreeMap::from([(
            form_id,
            ugoite_domain::tool::ToolFormAccess {
                read: ugoite_domain::tool::ToolEntryGrant::AllCurrent,
                create: false,
                update: ugoite_domain::tool::ToolEntryGrant::None,
            },
        )]),
    });
    let local_first_page = service
        .query_entry_page(&space_id, local_first_page_request)
        .await?;
    let local_cursor = local_first_page
        .next
        .expect("two locally readable rows have a next page");
    let mut changed_local_scope_request = request.clone();
    changed_local_scope_request.limit = 1;
    changed_local_scope_request.after = Some(local_cursor);
    changed_local_scope_request.tool_access = Some(local_restricted_scope);
    assert!(
        service
            .query_entry_page(&space_id, changed_local_scope_request)
            .await
            .is_err(),
        "a local continuation cannot be reused under another Tool scope"
    );

    let authorizer = Authorizer::new(service.operator().clone());
    authorizer
        .add_human_member(
            &space_id,
            owner,
            SpacePrincipal {
                principal_id: viewer,
                kind: PrincipalKind::Human,
                display_name: "Viewer".to_owned(),
                state: PrincipalState::Active,
                created_at: Utc::now().to_rfc3339(),
            },
            SpaceRole::Viewer,
        )
        .await?;
    authorizer
        .set_policy(
            &space_id,
            owner,
            &ResourceRef {
                kind: ResourceKind::Entry,
                id: "hidden-task".to_owned(),
                parent: None,
            },
            AccessPolicy {
                policy_id: Uuid::now_v7(),
                inherit_space_role: false,
                grants: Vec::new(),
            },
        )
        .await?;

    let viewer_page = service
        .query_entry_page_authorized_for_principals(&space_id, &[viewer], request.clone())
        .await?;
    let viewer_ids = viewer_page
        .rows
        .iter()
        .map(|row| row.id.clone())
        .collect::<Vec<_>>();
    assert_eq!(viewer_ids, vec!["visible-task"]);

    let mut restricted_request = request.clone();
    restricted_request.tool_access = Some(ugoite_domain::tool::ToolAccessScope::Restricted {
        forms: BTreeMap::from([(
            form_id,
            ugoite_domain::tool::ToolFormAccess {
                read: ugoite_domain::tool::ToolEntryGrant::Only {
                    entry_ids: BTreeSet::from([
                        "visible-task".to_string(),
                        "hidden-task".to_string(),
                    ]),
                },
                create: false,
                update: ugoite_domain::tool::ToolEntryGrant::None,
            },
        )]),
    });
    let tool_restricted_page = service
        .query_entry_page_authorized_for_principals(
            &space_id,
            &[viewer],
            restricted_request.clone(),
        )
        .await?;
    assert_eq!(
        tool_restricted_page
            .rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["visible-task"],
        "Tool scope intersects the current Entry ACL before the result is paged"
    );

    let mut first_page_request = restricted_request.clone();
    first_page_request.limit = 1;
    let first_page = service
        .query_entry_page_authorized_for_principals(&space_id, &[owner], first_page_request)
        .await?;
    let cursor = first_page
        .next
        .expect("two owner-visible rows have a next page");
    let mut changed_scope_request = restricted_request;
    changed_scope_request.limit = 1;
    changed_scope_request.after = Some(cursor);
    changed_scope_request.tool_access = Some(ugoite_domain::tool::ToolAccessScope::Restricted {
        forms: BTreeMap::from([(
            form_id,
            ugoite_domain::tool::ToolFormAccess {
                read: ugoite_domain::tool::ToolEntryGrant::Only {
                    entry_ids: BTreeSet::from(["visible-task".to_string()]),
                },
                create: false,
                update: ugoite_domain::tool::ToolEntryGrant::None,
            },
        )]),
    });
    assert!(service
        .query_entry_page_authorized_for_principals(&space_id, &[owner], changed_scope_request)
        .await
        .is_err());

    // An unknown Form scope reveals nothing: no rows and no typed leak.
    let unknown_request = EntryPageRequest {
        query: EntryQuery {
            scope: EntryQueryScope::Form {
                form_id: ugoite_domain::id::FormId::from(Uuid::now_v7()),
            },
            text: None,
            filters: Vec::new(),
            sort: Vec::new(),
        },
        projection: EntryProjection::Preview,
        limit: 100,
        after: None,

        tool_access: None,
    };
    let authorized_unknown = service
        .query_entry_page_authorized_for_principals(&space_id, &[viewer], unknown_request)
        .await?;
    assert!(authorized_unknown.rows.is_empty());
    Ok(())
}

#[tokio::test]
async fn listing_inventory_is_authoritative_for_one_operation() -> Result<()> {
    use std::collections::BTreeMap;
    let service = UgoiteService::new("memory://listing-inventory-authority")?;
    service.create_space("demo").await?;
    let validated = service.list_space_ids().await?;
    assert_eq!(validated, vec!["demo"]);

    // The inventory method must not re-run discovery: an explicitly empty
    // inventory stays empty even though durable state contains a Space.
    let empty = service
        .list_spaces_authorized_for_inventory(Vec::new(), &BTreeMap::new())
        .await?;
    assert!(empty.is_empty());

    // A validated ID without a principal scope fails closed instead of
    // falling back to another Space or a repeated scan.
    let error = service
        .list_spaces_authorized_for_inventory(validated, &BTreeMap::new())
        .await
        .expect_err("missing principal scope must fail");
    let typed = error
        .downcast_ref::<ugoite_core::error::AppError>()
        .expect("listing inventory failure is typed");
    assert_eq!(
        typed.code(),
        ugoite_core::error::ErrorCode::SpaceDiscoveryFailed
    );
    let message = typed.to_string();
    assert!(!message.contains("memory://"), "{message}");
    assert!(!message.contains("request"), "{message}");
    Ok(())
}

#[tokio::test]
async fn authorized_entry_query_rejects_invalid_input_before_space_lookup() -> Result<()> {
    let service = UgoiteService::new("memory://authorized-structured-search-admission-order")?;
    let request = EntryPageRequest {
        query: EntryQuery {
            scope: EntryQueryScope::All,
            text: None,
            filters: Vec::new(),
            sort: Vec::new(),
        },
        projection: EntryProjection::Preview,
        limit: 0,
        after: None,

        tool_access: None,
    };
    let error = service
        .query_entry_page_authorized_for_principals(
            "missing-space",
            &[Uuid::from_u128(404)],
            request,
        )
        .await
        .expect_err("invalid EntryQuery must fail before Space lookup");
    let error = error
        .downcast_ref::<ugoite_core::error::AppError>()
        .expect("EntryQuery admission failure is typed");
    assert_eq!(error.code(), ugoite_core::error::ErrorCode::InvalidInput);
    Ok(())
}
