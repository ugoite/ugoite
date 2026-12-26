use ugoite_domain::tool_package::{
    build_tool_package_v1, BuiltToolPackageV1, ToolPackageInputFile,
};

fn build_package(html: &str, scripts: &[(&str, &str)]) -> anyhow::Result<BuiltToolPackageV1> {
    let mut files = vec![ToolPackageInputFile {
        path: "runtime/index.html".to_owned(),
        bytes: html.as_bytes().to_vec(),
    }];
    files.extend(scripts.iter().map(|(path, source)| ToolPackageInputFile {
        path: format!("runtime/{path}"),
        bytes: source.as_bytes().to_vec(),
    }));
    build_tool_package_v1(files, "index.html")
}

#[test]
fn package_requires_exactly_one_head_api_declaration() {
    assert!(build_package("<!doctype html><p>Tool</p>", &[]).is_err());
    assert!(build_package("<body><meta name=\"ugoite-api\" content=\"1\"></body>", &[]).is_err());
    assert!(build_package(
        "<!doctype html><meta name=\"ugoite-api\" content=\"1\"><meta name=\"ugoite-api\" content=\"1\">",
        &[],
    )
    .is_err());
}

#[test]
fn package_rejects_missing_invalid_and_dynamic_import_scripts() {
    assert!(build_package(
        "<meta name=\"ugoite-api\" content=\"1\"><script src=\"./missing.js\"></script>",
        &[],
    )
    .is_err());
    assert!(build_package(
        "<meta name=\"ugoite-api\" content=\"1\"><script src=\"./app.js\"></script>",
        &[("app.js", "function {")],
    )
    .is_err());
    assert!(build_package(
        "<meta name=\"ugoite-api\" content=\"1\"><script src=\"./app.js\"></script>",
        &[("app.js", "import('./other.js');")],
    )
    .is_err());
}

#[test]
fn package_accepts_valid_ordered_classic_scripts() -> anyhow::Result<()> {
    let package = build_package(
        "<meta name=\"ugoite-api\" content=\"1\"><script src=\"./first.js\"></script><script src=\"./second.js\"></script>",
        &[
            ("first.js", "globalThis.value = 1;"),
            ("second.js", "globalThis.value += 1;"),
        ],
    )?;

    assert_eq!(package.descriptors.len(), 3);
    Ok(())
}

#[test]
fn declarations_in_template_or_svg_do_not_count_and_nested_scripts_are_ignored() {
    for hidden_declaration in [
        "<template><meta name=\"ugoite-api\" content=\"1\"></template>",
        "<svg><meta name=\"ugoite-api\" content=\"1\"></meta></svg>",
    ] {
        assert!(
            build_package(hidden_declaration, &[]).is_err(),
            "hidden declaration was accepted: {hidden_declaration}"
        );
    }

    let html = concat!(
        "<meta name=\"ugoite-api\" content=\"1\">",
        "<template><script src=\"./missing-template.js\">import('hidden')</script></template>",
        "<svg><script src=\"./missing-svg.js\">import('hidden')</script></svg>",
    );
    assert!(build_package(html, &[]).is_ok());
}

#[test]
fn ui_text_limit_counts_visible_body_text_but_not_script_source() -> anyhow::Result<()> {
    let visible_over_limit = format!(
        "<meta name=\"ugoite-api\" content=\"1\"><body>{}</body>",
        "x".repeat(100_001),
    );
    assert!(build_package(&visible_over_limit, &[]).is_err());

    let large_script = format!("globalThis.ready = true;{}", " ".repeat(120_000),);
    build_package(
        "<meta name=\"ugoite-api\" content=\"1\"><body><script src=\"./large.js\"></script></body>",
        &[("large.js", &large_script)],
    )?;
    Ok(())
}
