//! Integration tests for CLI form commands.
//! REQ-FORM-001, REQ-FORM-002

use std::process::Command;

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

/// REQ-FORM-001: CLI lists available form column types.
#[test]
fn test_cli_list_types() {
    // list-types does not require a space path
    let output = Command::new(ugoite_bin())
        .args(["form", "list-types"])
        .output()
        .expect("failed to execute");

    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Should list some column types
    assert!(!stdout.trim().is_empty());
}

/// REQ-FORM-002: CLI form save writes the canonical Form definition.
#[test]
fn test_cli_form_save() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_string_lossy().to_string();
    let config_path = dir.path().join("cli-config.json");
    let init = Command::new(ugoite_bin())
        .args(["--config", config_path.to_str().unwrap(), "config", "init"])
        .env("UGOITE_CLI_CONFIG_PATH", &config_path)
        .output()
        .expect("config init");
    assert!(init.status.success());
    let connection = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "config",
            "connection",
            "set",
            "local",
            "--type",
            "core",
            "--root",
            &root,
        ])
        .env("UGOITE_CLI_CONFIG_PATH", &config_path)
        .output()
        .expect("connection set");
    assert!(
        connection.status.success(),
        "connection set failed: {} {}",
        String::from_utf8_lossy(&connection.stdout),
        String::from_utf8_lossy(&connection.stderr)
    );
    let create = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "space",
            "create",
            "form-space",
            "--connection",
            "local",
        ])
        .output()
        .expect("space create");
    assert!(
        create.status.success(),
        "space create failed: {} {}",
        String::from_utf8_lossy(&create.stdout),
        String::from_utf8_lossy(&create.stderr)
    );

    let patch = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "space",
            "--format",
            "json",
            "patch",
            "--name",
            "Updated Form Space",
        ])
        .output()
        .expect("space patch");
    assert!(
        patch.status.success(),
        "space patch failed: {}",
        String::from_utf8_lossy(&patch.stderr)
    );
    let patched_space: serde_json::Value =
        serde_json::from_slice(&patch.stdout).expect("parse sanitized space patch output");
    assert!(patched_space.get("hmac_key").is_none(), "{patched_space}");
    assert!(
        patched_space.get("hmac_key_id").is_none(),
        "{patched_space}"
    );
    assert!(
        patched_space.get("last_rotation").is_none(),
        "{patched_space}"
    );

    let missing_form = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "form",
            "save",
            dir.path().join("missing-form.json").to_str().unwrap(),
        ])
        .output()
        .expect("missing form file preflight");
    assert!(!missing_form.status.success());
    let missing_error: serde_json::Value =
        serde_json::from_slice(&missing_form.stderr).expect("machine error envelope");
    assert_eq!(missing_error["error"]["code"], "MUTATION_REJECTED");

    // Create the form via form save
    let form_file = dir.path().join("entry-form.json");
    std::fs::write(
        &form_file,
        r#"{"name":"Entry","fields":{"Body":{"type":"markdown"}}}"#,
    )
    .unwrap();

    let update_output = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "form",
            "--format",
            "ndjson",
            "save",
            form_file.to_str().unwrap(),
        ])
        .env("UGOITE_CLI_CONFIG_PATH", &config_path)
        .output()
        .expect("failed to execute");

    assert!(
        update_output.status.success(),
        "update stderr: {}",
        String::from_utf8_lossy(&update_output.stderr)
    );
    let receipt_line = String::from_utf8_lossy(&update_output.stdout);
    assert_eq!(receipt_line.lines().count(), 1, "{receipt_line}");
    assert!(serde_json::from_str::<serde_json::Value>(receipt_line.trim()).is_ok());

    // Get the form that was just created
    let get_output = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "form",
            "get",
            "Entry",
        ])
        .env("UGOITE_CLI_CONFIG_PATH", &config_path)
        .output()
        .expect("failed to execute");

    assert!(
        get_output.status.success(),
        "get stderr: {}",
        String::from_utf8_lossy(&get_output.stderr)
    );

    let table = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "form",
            "--format",
            "table",
            "list",
        ])
        .output()
        .expect("form list table");
    assert!(table.status.success());
    let table_stdout = String::from_utf8_lossy(&table.stdout);
    assert!(table_stdout.contains("name"), "{table_stdout}");
    assert!(
        !table_stdout.trim_start().starts_with('{'),
        "{table_stdout}"
    );

    let ndjson = Command::new(ugoite_bin())
        .args([
            "--config",
            config_path.to_str().unwrap(),
            "form",
            "--format",
            "ndjson",
            "list",
        ])
        .output()
        .expect("form list NDJSON");
    assert!(ndjson.status.success());
    let ndjson_stdout = String::from_utf8_lossy(&ndjson.stdout);
    assert!(
        ndjson_stdout
            .lines()
            .all(|line| serde_json::from_str::<serde_json::Value>(line).is_ok()),
        "{ndjson_stdout}"
    );
    assert_eq!(ndjson_stdout.lines().count(), 1, "{ndjson_stdout}");
}
