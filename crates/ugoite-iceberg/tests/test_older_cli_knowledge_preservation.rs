use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use tempfile::tempdir;
use ugoite_iceberg::service::UgoiteService;
use uuid::Uuid;

const OLD_READER_BINARY_ENV: &str = "UGOITE_V021_CLI_PATH";
const ENTRY_ID: &str = "older-cli-note";
const FORM_NAME: &str = "OlderCliNote";

fn run_v021(cli: &Path, config: &Path, args: &[&str]) -> Result<Output> {
    Command::new(cli)
        .arg("--config")
        .arg(config)
        .args(args)
        .output()
        .with_context(|| format!("run v0.2.1 CLI with {args:?}"))
}

fn require_success(output: &Output, action: &str) -> Result<()> {
    ensure!(
        output.status.success(),
        "{action} failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

fn cli_config(root: &Path, space_id: &str) -> Result<(tempfile::TempDir, PathBuf)> {
    let directory = tempdir()?;
    let root = root
        .to_str()
        .context("temporary Space root is not valid UTF-8")?;
    let config_path = directory.path().join("ugoite.toml");
    let config = format!(
        "version = 1\ncurrent_context = \"older-cli-check\"\n\n[connections.local]\ntype = \"core\"\nroot = {}\n\n[contexts.older-cli-check]\nconnection = \"local\"\nspace_uid = {}\n",
        serde_json::to_string(root)?,
        serde_json::to_string(space_id)?
    );
    std::fs::write(&config_path, config)?;
    Ok((directory, config_path))
}

/// Verifies that the released v0.2.1 CLI still reads and updates ordinary
/// Knowledge under the current reader and append-only Entry history model.
/// Run with the pinned binary through
/// `mise run test:older-cli-knowledge-preservation`.
#[tokio::test]
#[ignore = "requires the pinned v0.2.1 CLI supplied by the older-CLI preservation task"]
async fn older_cli_reads_and_updates_published_knowledge() -> Result<()> {
    let cli = PathBuf::from(
        std::env::var_os(OLD_READER_BINARY_ENV)
            .with_context(|| format!("{OLD_READER_BINARY_ENV} must be set"))?,
    );
    let version = Command::new(&cli).arg("--version").output()?;
    require_success(&version, "check v0.2.1 CLI version")?;
    ensure!(
        String::from_utf8_lossy(&version.stdout).trim() == "ugoite 0.2.1",
        "unexpected older CLI version: {}",
        String::from_utf8_lossy(&version.stdout).trim()
    );

    let root = tempdir()?;
    let root_uri = format!("file://{}", root.path().display());
    let owner = Uuid::now_v7();
    let service = UgoiteService::new_without_background_refresh(&root_uri)?;
    let space_id = service
        .create_space_for_principal("older-cli-preservation", owner, "Older CLI preservation")
        .await?
        .to_string();
    service
        .upsert_form(
            &space_id,
            &json!({
                "name": FORM_NAME,
                "fields": {
                    "title": {"type": "string", "required": true},
                    "body": {"type": "string", "required": true}
                }
            }),
        )
        .await?;
    let (entry_before, _) = service
        .create_structured_entry_with_receipt(
            &space_id,
            ENTRY_ID,
            FORM_NAME.to_owned(),
            Vec::new(),
            BTreeMap::from([
                ("title".to_owned(), json!("Before older CLI update")),
                (
                    "body".to_owned(),
                    json!("Published Knowledge remains readable."),
                ),
            ]),
            BTreeMap::new(),
            "current-writer",
        )
        .await?;
    let (config_dir, config_path) = cli_config(root.path(), &space_id)?;
    let fields_path = config_dir.path().join("updated-fields.json");
    std::fs::write(
        &fields_path,
        serde_json::to_vec(&json!({
            "title": "After older CLI update",
            "body": "The v0.2.1 writer appended this Knowledge update."
        }))?,
    )?;

    let old_read = run_v021(
        &cli,
        &config_path,
        &["entry", "--format", "json", "get", ENTRY_ID],
    )?;
    require_success(&old_read, "v0.2.1 read of Knowledge")?;
    let old_entry: Value =
        serde_json::from_slice(&old_read.stdout).context("decode v0.2.1 Entry read")?;
    ensure!(
        old_entry["fields"]["title"] == "Before older CLI update",
        "v0.2.1 did not read the expected Entry: {old_entry}"
    );

    let old_write = Command::new(&cli)
        .arg("--config")
        .arg(&config_path)
        .args([
            "entry",
            "--format",
            "json",
            "update",
            ENTRY_ID,
            "--form",
            FORM_NAME,
            "--fields-file",
        ])
        .arg(&fields_path)
        .args(["--author", "v0.2.1-older-cli-fixture"])
        .output()
        .context("run v0.2.1 update of Knowledge")?;
    require_success(&old_write, "v0.2.1 update of Knowledge")?;
    drop(service);

    let reopened = UgoiteService::new_without_background_refresh(&root_uri)?;
    let reopened_space = reopened.get_space(&space_id).await?;
    ensure!(
        reopened_space["space_version"] == "0.1",
        "the older CLI changed the Space compatibility version"
    );
    let entry_after = reopened.get_entry(&space_id, ENTRY_ID).await?;
    ensure!(
        entry_after["fields"]["title"] == "After older CLI update",
        "current CLI did not read the older CLI update: {entry_after}"
    );
    let history = reopened.entry_history(&space_id, ENTRY_ID).await?;
    let revisions = history["revisions"]
        .as_array()
        .context("Entry history is missing its revisions")?;
    ensure!(
        revisions.len() == 2,
        "expected the current and v0.2.1 revisions, got {}",
        revisions.len()
    );
    ensure!(
        revisions[0]["revision_id"] == entry_before["revision_id"],
        "the v0.2.1 update did not append after the original Entry revision"
    );
    ensure!(
        revisions[1]["revision_id"].is_string() && revisions[1]["operation"] == "upsert",
        "the v0.2.1 write did not create an append-only update revision"
    );
    Ok(())
}
