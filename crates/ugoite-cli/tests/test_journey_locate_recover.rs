//! JOURNEY-LOCATE-RECOVER-001 through the local/core CLI.
//!
//! Evidence identity: surface=cli, transport=core/local. This runs the same
//! logical locate-and-recover scenario as the Frontend evidence: Form-backed
//! Entries are discovered by keyword, narrowed by typed structured Search,
//! updated, observed in Space Change history, recovered by Change revert,
//! and re-verified by search and reopen reads. CLI stdout wording is never
//! compared; only exit status and the returned durable state matter.

use std::process::{Command, Output};
use ugoite_domain::{
    change::{ChangeCommand, RunId},
    id::RevisionId,
};
use ugoite_iceberg::authorization::Authorizer;
use ugoite_iceberg::{
    iceberg_store::native_workspace, publication_context_for_change, service::UgoiteService,
};

fn ugoite_bin() -> std::path::PathBuf {
    if let Some(path) = option_env!("CARGO_BIN_EXE_ugoite") {
        return std::path::PathBuf::from(path);
    }

    let mut path = std::env::current_exe().unwrap();
    path.pop();
    if path.ends_with("deps") {
        path.pop();
    }
    path.push("ugoite");
    path
}

fn run_cli(config: &std::path::Path, args: &[&str]) -> Output {
    let bin = ugoite_bin();
    if !config.exists() && args.first().copied() != Some("config") {
        let initialized = Command::new(&bin)
            .args(["--config", config.to_str().unwrap(), "config", "init"])
            .output()
            .expect("initialize canonical config");
        assert!(initialized.status.success(), "config init failed");
        let configured = Command::new(&bin)
            .args([
                "--config",
                config.to_str().unwrap(),
                "config",
                "connection",
                "set",
                "local",
                "--type",
                "core",
                "--root",
                config.parent().unwrap().to_str().unwrap(),
            ])
            .output()
            .expect("configure canonical core connection");
        assert!(configured.status.success(), "connection set failed");
    }
    let mut canonical = vec![
        "--config".to_string(),
        config.to_string_lossy().into_owned(),
    ];
    canonical.extend(args.iter().map(|arg| (*arg).to_string()));
    Command::new(bin)
        .args(canonical)
        .output()
        .expect("run ugoite")
}

fn stdout_json(output: &Output, what: &str) -> serde_json::Value {
    assert!(
        output.status.success(),
        "{what} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(&stdout).unwrap_or_else(|_| panic!("{what} stdout is not JSON: {stdout}"))
}

fn contains_string(value: &serde_json::Value, needle: &str) -> bool {
    match value {
        serde_json::Value::String(text) => text == needle,
        serde_json::Value::Array(items) => items.iter().any(|item| contains_string(item, needle)),
        serde_json::Value::Object(fields) => {
            fields.values().any(|item| contains_string(item, needle))
        }
        _ => false,
    }
}

fn search_ids(results: &serde_json::Value) -> Vec<String> {
    results
        .as_array()
        .unwrap_or_else(|| panic!("search results must be an array: {results}"))
        .iter()
        .map(|row| {
            row.get("_ugoite_id")
                .or_else(|| row.get("id"))
                .and_then(|id| id.as_str())
                .unwrap_or_else(|| panic!("search row has no id: {row}"))
                .to_string()
        })
        .collect()
}

fn change_ids(changes: &serde_json::Value) -> Vec<String> {
    changes
        .as_array()
        .unwrap_or_else(|| panic!("change list must be an array: {changes}"))
        .iter()
        .map(|change| {
            change
                .get("change_id")
                .and_then(|id| id.as_str())
                .unwrap_or_else(|| panic!("change has no change_id: {change}"))
                .to_string()
        })
        .collect()
}

fn revision_ids(history: &serde_json::Value) -> Vec<String> {
    history
        .get("revisions")
        .and_then(|revisions| revisions.as_array())
        .unwrap_or_else(|| panic!("history has no revisions array: {history}"))
        .iter()
        .map(|revision| {
            revision
                .get("revision_id")
                .and_then(|id| id.as_str())
                .unwrap_or_else(|| panic!("revision has no revision_id: {revision}"))
                .to_string()
        })
        .collect()
}

/// JOURNEY-LOCATE-RECOVER-001 on surface=cli transport=core/local reaches
/// the same durable locate-and-recover outcome as the Frontend evidence.
#[test]
fn test_journey_cli_core_locate_recover_durable_outcome() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("cli-config.toml");
    let root = dir.path().to_string_lossy().into_owned();
    let space_slug = "locate-recover-core";

    // 1. Create the canonical Space.
    let output = run_cli(&config_path, &["space", "create", space_slug]);
    assert!(
        output.status.success(),
        "space create failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let space_uid = stdout_json(&output, "space create")["space"]["space_uid"]
        .as_str()
        .expect("space create returns its canonical UID")
        .to_string();

    // 2. Create multiple Form-backed Entries sharing one Form.
    let form_file = dir.path().join("locate-recover-form.json");
    std::fs::write(
        &form_file,
        "{\"name\":\"Task\",\"version\":1,\"template\":\"# Task\\n\\n## status\\n\\n## priority\\n\",\"fields\":{\"status\":{\"type\":\"string\",\"required\":true},\"priority\":{\"type\":\"integer\",\"required\":false}}}",
    )
    .unwrap();
    let output = run_cli(&config_path, &["form", "save", form_file.to_str().unwrap()]);
    assert!(
        output.status.success(),
        "form establish failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    for (entry_id, status, priority) in
        [("locate-task-a", "open", 3), ("locate-task-b", "closed", 7)]
    {
        let priority = priority.to_string();
        let status_field = format!("status={status}");
        let priority_field = format!("priority={priority}");
        let output = run_cli(
            &config_path,
            &[
                "entry",
                "create",
                "--id",
                entry_id,
                "--form",
                "Task",
                "--field",
                &status_field,
                "--field",
                &priority_field,
            ],
        );
        assert!(
            output.status.success(),
            "entry create failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    // 3. EntryQuery text search discovers the target by title.
    let results = stdout_json(
        &run_cli(&config_path, &["entry", "list", "--text", "locate-task-a"]),
        "entry list --text discovers the target",
    );
    assert!(contains_string(&results, "locate-task-a"));

    // 4. EntryQuery filters narrow to the intended Entry set.
    let results = stdout_json(
        &run_cli(
            &config_path,
            &["entry", "list", "--form", "Task", "--filter", "status=open"],
        ),
        "entry list --filter narrows to open tasks",
    );
    assert_eq!(search_ids(&results), vec!["locate-task-a".to_string()]);
    let results = stdout_json(
        &run_cli(
            &config_path,
            &["entry", "list", "--form", "Task", "--filter", "status=nope"],
        ),
        "entry list --filter excludes on non-matching condition",
    );
    assert!(search_ids(&results).is_empty());

    // 5. Update the Entry; the receipt carries the durable Change ID.
    let history = stdout_json(
        &run_cli(&config_path, &["entry", "history", "locate-task-a"]),
        "entry history after create",
    );
    assert_eq!(revision_ids(&history).len(), 1);
    let status_field = "status=in-progress";
    let priority_field = "priority=3";
    let rev1 = revision_ids(&history)[0].clone();
    let updated = stdout_json(
        &run_cli(
            &config_path,
            &[
                "entry",
                "update",
                "locate-task-a",
                "--form",
                "Task",
                "--field",
                status_field,
                "--field",
                priority_field,
                "--parent-revision-id",
                &rev1,
            ],
        ),
        "entry update",
    );
    let update_change_id = updated
        .get("change_id")
        .and_then(|id| id.as_str())
        .expect("update returns durable change_id")
        .to_string();

    let inspection = stdout_json(
        &run_cli(
            &config_path,
            &["change", "show", &update_change_id, "--limit", "1"],
        ),
        "change show pages committed targets",
    );
    assert_eq!(inspection["summary"]["affected_entry_count"], 1);
    assert_eq!(inspection["targets"].as_array().unwrap().len(), 1);
    let target_id = inspection["targets"][0]["entry_id"]
        .as_str()
        .expect("inspection returns the canonical target ID");
    let target = stdout_json(
        &run_cli(
            &config_path,
            &["change", "target", &update_change_id, target_id],
        ),
        "change target returns typed evidence",
    );
    assert_eq!(target["change_id"], update_change_id);
    assert_eq!(target["target"]["fields"].as_array().unwrap().len(), 1);

    // A real two-target Change lets the CLI exercise an opaque continuation.
    for entry_id in ["cursor-target-a", "cursor-target-b"] {
        let output = run_cli(
            &config_path,
            &[
                "entry",
                "create",
                "--id",
                entry_id,
                "--form",
                "Task",
                "--field",
                "status=closed",
                "--field",
                "priority=1",
            ],
        );
        assert!(
            output.status.success(),
            "cursor fixture Entry create failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let cursor_change_id = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let service = UgoiteService::new(root.clone()).unwrap();
            let workspace =
                native_workspace(service.operator(), &service.workspace_path(&space_uid))
                    .await
                    .unwrap();
            let form = workspace
                .list_forms()
                .await
                .unwrap()
                .into_iter()
                .find(|form| form.name == "Task")
                .unwrap();
            let revisions = workspace.read_revisions(form.id).await.unwrap();
            let committed_at_micros = chrono::Utc::now().timestamp_micros();
            let cursor_change_id = uuid::Uuid::now_v7().to_string();
            let mut grouped = Vec::new();
            for external_id in ["cursor-target-a", "cursor-target-b"] {
                let mut revision = revisions
                    .iter()
                    .filter(|revision| revision.entry.external_id == external_id)
                    .max_by_key(|revision| revision.entry_version)
                    .cloned()
                    .expect("cursor fixture Entry has a current revision");
                revision.parent_revision_id = Some(revision.revision_id);
                revision.revision_id = RevisionId::from_uuid(uuid::Uuid::now_v7());
                revision.entry_version += 1;
                revision.expected_version = Some(revision.entry_version - 1);
                revision.change_id = cursor_change_id.clone();
                revision.committed_at_micros = committed_at_micros;
                revision.source_kind = "cli_cursor_test".to_string();
                revision.entry.updated_at_micros = committed_at_micros;
                grouped.push(revision);
            }
            let command = ChangeCommand {
                change_id: cursor_change_id.clone(),
                run_id: None,
                actor_principal_id: grouped[0].author_id.clone(),
                requested_by_principal_id: None,
                message: Some("CLI cursor continuation fixture".to_string()),
                reverts_change_id: None,
                source: None,
                created_at_micros: committed_at_micros,
            };
            let publication =
                publication_context_for_change(&command, "test.cli.cursor", &grouped[0]).unwrap();
            workspace
                .commit(publication)
                .unwrap()
                .append_revisions(form.id, grouped)
                .await
                .unwrap();
            cursor_change_id
        });

    let first_page = stdout_json(
        &run_cli(
            &config_path,
            &["change", "show", &cursor_change_id, "--limit", "1"],
        ),
        "change show first committed target page",
    );
    assert_eq!(first_page["change_id"], cursor_change_id);
    assert_eq!(first_page["summary"]["affected_entry_count"], 2);
    assert_eq!(first_page["targets"].as_array().unwrap().len(), 1);
    let cursor = first_page["next_cursor"]
        .as_str()
        .expect("first target page exposes its opaque continuation");
    let first_target_id = first_page["targets"][0]["entry_id"].as_str().unwrap();

    let second_page = stdout_json(
        &run_cli(
            &config_path,
            &[
                "change",
                "show",
                &cursor_change_id,
                "--limit",
                "1",
                "--cursor",
                cursor,
            ],
        ),
        "change show continuation target page",
    );
    assert_eq!(second_page["change_id"], cursor_change_id);
    assert_eq!(second_page["summary"]["affected_entry_count"], 2);
    assert_eq!(second_page["targets"].as_array().unwrap().len(), 1);
    assert_eq!(second_page["next_cursor"], serde_json::Value::Null);
    assert_ne!(second_page["targets"][0]["entry_id"], first_target_id);

    // Narrowing reflects the updated state: open no longer matches task-a.
    let results = stdout_json(
        &run_cli(
            &config_path,
            &["entry", "list", "--form", "Task", "--filter", "status=open"],
        ),
        "entry list --filter reflects the update",
    );
    assert!(search_ids(&results).is_empty());

    // 6. Space History observes create and update Changes.
    let changes = stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list observes the timeline",
    );
    let before_ids = change_ids(&changes);
    assert!(before_ids.contains(&update_change_id));
    assert!(before_ids.len() >= 3);

    // 7. Change revert appends its inverse; the reverted Change is kept.
    let revert_message = "Revert incorrect status edit";
    let preview = stdout_json(
        &run_cli(
            &config_path,
            &["change", "revert", &update_change_id, "--dry-run"],
        ),
        "change revert dry-run",
    );
    assert_eq!(preview["ready"], true);
    assert_eq!(preview["target_entry_count"], 1);
    let changes_after_preview = stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list after dry-run",
    );
    assert_eq!(change_ids(&changes_after_preview).len(), before_ids.len());

    let reverted = stdout_json(
        &run_cli(
            &config_path,
            &[
                "change",
                "revert",
                &update_change_id,
                "--message",
                revert_message,
            ],
        ),
        "change revert",
    );
    assert_eq!(reverted["kind"].as_str(), Some("change"));
    let revert_id = reverted
        .get("id")
        .and_then(|id| id.as_str())
        .expect("revert returns the appended change id")
        .to_string();
    assert_ne!(revert_id, update_change_id);

    // 8. Entry history grows append-only; no revision is lost.
    let history = stdout_json(
        &run_cli(&config_path, &["entry", "history", "locate-task-a"]),
        "entry history after revert",
    );
    let ids = revision_ids(&history);
    assert_eq!(ids.len(), 3);
    assert!(ids.contains(&rev1));
    let changes = stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list after revert",
    );
    let after_ids = change_ids(&changes);
    assert!(after_ids.contains(&update_change_id));
    assert!(after_ids.contains(&revert_id));
    assert_eq!(after_ids.len(), before_ids.len() + 1);
    let reverted_change = changes
        .as_array()
        .expect("change list after revert is an array")
        .iter()
        .find(|change| change["change_id"] == revert_id)
        .expect("appended revert Change is listed");
    assert_eq!(
        reverted_change["change"]["reverts_change_id"],
        update_change_id
    );
    assert_eq!(reverted_change["change"]["message"], revert_message);

    // 9. Current EntryQuery results reflect the recovered state.
    let results = stdout_json(
        &run_cli(
            &config_path,
            &["entry", "list", "--form", "Task", "--filter", "status=open"],
        ),
        "entry list --filter reflects recovered state",
    );
    assert_eq!(search_ids(&results), vec!["locate-task-a".to_string()]);

    // 10. Reopen: fresh invocations read the same durable state.
    let history = stdout_json(
        &run_cli(&config_path, &["entry", "history", "locate-task-a"]),
        "entry history on reopen",
    );
    assert_eq!(revision_ids(&history).len(), 3);
    let results = stdout_json(
        &run_cli(&config_path, &["entry", "list", "--text", "locate-task-a"]),
        "entry list --text on reopen",
    );
    assert!(contains_string(&results, "locate-task-a"));
    let changes = stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list on reopen",
    );
    assert_eq!(change_ids(&changes).len(), after_ids.len());
}

#[tokio::test]
async fn run_undo_dry_run_is_read_only_and_reports_authoritative_states() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("cli-config.toml");
    let root = dir.path().to_string_lossy().into_owned();
    let run_id = "run-undo-preview-core-1";

    let output = run_cli(&config_path, &["space", "create", "run-undo-preview-core"]);
    assert!(
        output.status.success(),
        "space create failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let space_id = stdout_json(&output, "space create for Run preview fixture")["space"]
        ["space_uid"]
        .as_str()
        .unwrap()
        .to_string();
    let form_file = dir.path().join("run-undo-preview-form.json");
    std::fs::write(
        &form_file,
        "{\"name\":\"Task\",\"version\":1,\"template\":\"# Task\\n\\n## status\\n\\n## priority\\n\",\"fields\":{\"status\":{\"type\":\"string\",\"required\":true},\"priority\":{\"type\":\"integer\",\"required\":false}}}",
    )
    .unwrap();
    let output = run_cli(&config_path, &["form", "save", form_file.to_str().unwrap()]);
    assert!(
        output.status.success(),
        "form save failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    for entry_id in ["run-preview-a", "run-preview-b"] {
        let output = run_cli(
            &config_path,
            &[
                "entry",
                "create",
                "--id",
                entry_id,
                "--form",
                "Task",
                "--field",
                "status=open",
                "--field",
                "priority=1",
            ],
        );
        assert!(
            output.status.success(),
            "entry create failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    let service = UgoiteService::new(root).unwrap();
    Authorizer::new(service.operator().clone())
        .initialize_owner(
            &space_id,
            uuid::Uuid::parse_str(&space_id).unwrap(),
            uuid::Uuid::now_v7(),
            "CLI test owner",
        )
        .await
        .unwrap();
    let workspace = native_workspace(service.operator(), &service.workspace_path(&space_id))
        .await
        .unwrap();
    let form = workspace
        .list_forms()
        .await
        .unwrap()
        .into_iter()
        .find(|form| form.name == "Task")
        .unwrap();
    let mut run_changes = Vec::new();
    for external_id in ["run-preview-a", "run-preview-b"] {
        let mut revision = workspace
            .read_revisions(form.id)
            .await
            .unwrap()
            .into_iter()
            .filter(|revision| revision.entry.external_id == external_id)
            .max_by_key(|revision| revision.entry_version)
            .unwrap();
        let change_id = uuid::Uuid::now_v7().to_string();
        revision.parent_revision_id = Some(revision.revision_id);
        revision.revision_id = RevisionId::from_uuid(uuid::Uuid::now_v7());
        revision.entry_version += 1;
        revision.expected_version = Some(revision.entry_version - 1);
        revision.change_id = change_id.clone();
        revision.committed_at_micros = chrono::Utc::now().timestamp_micros();
        revision.source_kind = "cli_test".to_string();
        revision.entry.updated_at_micros = revision.committed_at_micros;
        let command = ChangeCommand {
            change_id: change_id.clone(),
            run_id: Some(RunId::new(run_id).unwrap()),
            actor_principal_id: revision.author_id.clone(),
            requested_by_principal_id: None,
            message: Some("Run preview fixture".to_string()),
            reverts_change_id: None,
            source: None,
            created_at_micros: revision.committed_at_micros,
        };
        let publication =
            publication_context_for_change(&command, "test.run.preview", &revision).unwrap();
        workspace
            .commit(publication)
            .unwrap()
            .append_revisions(form.id, vec![revision])
            .await
            .unwrap();
        run_changes.push(change_id);
    }

    let reverted = run_cli(&config_path, &["change", "revert", &run_changes[0]]);
    assert!(
        reverted.status.success(),
        "change revert failed: {}",
        String::from_utf8_lossy(&reverted.stderr)
    );
    let change_count_before = change_ids(&stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list before Run preview",
    ))
    .len();
    let history_counts_before = ["run-preview-a", "run-preview-b"].map(|entry_id| {
        revision_ids(&stdout_json(
            &run_cli(&config_path, &["entry", "history", entry_id]),
            "entry history before Run preview",
        ))
        .len()
    });

    let preview = stdout_json(
        &run_cli(&config_path, &["run", "undo", run_id, "--dry-run"]),
        "run undo dry-run",
    );
    assert_eq!(preview["run_id"], run_id);
    assert_eq!(preview["committed_change_count"], 2);
    assert_eq!(preview["already_reverted_count"], 1);
    assert_eq!(preview["pending_change_count"], 1);
    assert_eq!(preview["ready"], true);
    let changes = preview["changes"].as_array().unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0]["change_id"], run_changes[1]);
    assert_eq!(changes[0]["state"], "ready");
    assert_eq!(changes[0]["target_entry_count"], 1);
    assert_eq!(changes[1]["change_id"], run_changes[0]);
    assert_eq!(changes[1]["state"], "already_reverted");
    assert_eq!(changes[1]["target_entry_count"], 1);

    let change_count_after = change_ids(&stdout_json(
        &run_cli(&config_path, &["change", "list"]),
        "change list after Run preview",
    ))
    .len();
    let history_counts_after = ["run-preview-a", "run-preview-b"].map(|entry_id| {
        revision_ids(&stdout_json(
            &run_cli(&config_path, &["entry", "history", entry_id]),
            "entry history after Run preview",
        ))
        .len()
    });
    assert_eq!(change_count_after, change_count_before);
    assert_eq!(history_counts_after, history_counts_before);
}
