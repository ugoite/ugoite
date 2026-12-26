//! Admission checks for the fixed, offline Tool Runtime Profile v1.
//!
//! This validates executable inputs at package creation. Rendering remains a
//! separate Frontend responsibility: the browser still rebuilds an allowlisted
//! UI instead of navigating to package HTML.

use std::{borrow::Cow, collections::BTreeMap};

use anyhow::{ensure, Context, Result};
#[cfg(not(target_arch = "wasm32"))]
use oxc_allocator::Allocator;
#[cfg(not(target_arch = "wasm32"))]
use oxc_ast::ast::ImportExpression;
#[cfg(not(target_arch = "wasm32"))]
use oxc_ast_visit::Visit;
#[cfg(not(target_arch = "wasm32"))]
use oxc_lexer::{LexOptions, Lexer as JavaScriptLexer, Tokens};
#[cfg(not(target_arch = "wasm32"))]
use oxc_parser::{ParseOptions, Parser};
#[cfg(not(target_arch = "wasm32"))]
use oxc_semantic::SemanticBuilder;
#[cfg(not(target_arch = "wasm32"))]
use oxc_span::SourceType;
use scraper::{Html, Node};
#[cfg(not(target_arch = "wasm32"))]
use tree_sitter::Parser as JavaScriptParser;

use crate::tool_package::{
    ToolPackageDigest, ToolPackageFileDescriptor, ValidatedToolPackageV1,
    TOOL_PACKAGE_MAX_ENTRYPOINT_BYTES, TOOL_PACKAGE_MAX_RUNTIME_JS_BYTES,
    TOOL_PACKAGE_MAX_SINGLE_RUNTIME_JS_BYTES,
};

const MAX_SCRIPT_COUNT: usize = 256;
const MAX_UI_NODES: usize = 10_000;
const MAX_UI_DEPTH: usize = 32;
const MAX_UI_TEXT_BYTES: usize = 100_000;
#[cfg(not(target_arch = "wasm32"))]
const MAX_JS_AST_NODES: usize = 250_000;
#[cfg(not(target_arch = "wasm32"))]
const MAX_JS_AST_DEPTH: usize = 128;
#[cfg(not(target_arch = "wasm32"))]
const MAX_JS_TOKEN_COUNT: usize = 250_000;
const STRICT_PREFIX: &str = "\"use strict\";\n";

#[cfg(not(target_arch = "wasm32"))]
#[derive(Default)]
struct ImportExpressionFinder {
    found: bool,
}

#[cfg(not(target_arch = "wasm32"))]
impl<'a> Visit<'a> for ImportExpressionFinder {
    fn visit_import_expression(&mut self, _node: &ImportExpression<'a>) {
        self.found = true;
    }
}

/// Validate HTML declarations, static script closure, resource limits, and
/// JavaScript syntax for one complete immutable Package closure.
pub fn validate_tool_package_runtime_v1(
    package: &ValidatedToolPackageV1,
    blobs: &BTreeMap<ToolPackageDigest, Vec<u8>>,
) -> Result<()> {
    let entrypoint_path = format!("runtime/{}", package.config.entrypoint);
    let entrypoint_descriptor = package
        .descriptors
        .iter()
        .find(|descriptor| descriptor.path == entrypoint_path)
        .context("Tool Package entrypoint descriptor is missing")?;
    ensure!(
        entrypoint_descriptor.size <= TOOL_PACKAGE_MAX_ENTRYPOINT_BYTES as u64,
        "Tool Package entrypoint exceeds its size limit"
    );
    let html_bytes = package_blob(blobs, entrypoint_descriptor)?;
    let html = std::str::from_utf8(html_bytes).context("Tool Package entrypoint must be UTF-8")?;
    ensure!(
        !html.starts_with('\u{feff}'),
        "Tool Package entrypoint must not start with a UTF-8 BOM"
    );

    let document = Html::parse_document(html);
    let (api_versions, scripts) = inspect_document(&document, &entrypoint_path, package, blobs)?;
    ensure!(
        api_versions.len() == 1 && api_versions[0] == "1",
        "Tool Package entrypoint must declare exactly one Ugoite API version 1"
    );
    let total_script_bytes = scripts.iter().try_fold(0usize, |total, script| {
        total
            .checked_add(script.source.len())
            .context("Tool Package JavaScript size overflow")
    })?;
    ensure!(
        total_script_bytes <= TOOL_PACKAGE_MAX_RUNTIME_JS_BYTES,
        "Tool Package JavaScript exceeds its total size limit"
    );

    let mut combined = String::from("(function () {\n");
    combined.push_str(STRICT_PREFIX);
    for (index, script) in scripts.iter().enumerate() {
        validate_classic_script(&script.path, &format!("{STRICT_PREFIX}{}", script.source))?;
        if index > 0 {
            combined.push_str("\n;\n");
        }
        combined.push_str(&script.source);
    }
    combined.push_str("\n}).call(undefined);");
    validate_classic_script("combined Tool program", &combined)?;
    Ok(())
}

#[derive(Debug)]
struct RuntimeScript<'a> {
    path: Cow<'a, str>,
    source: Cow<'a, str>,
}

fn package_blob<'a>(
    blobs: &'a BTreeMap<ToolPackageDigest, Vec<u8>>,
    descriptor: &ToolPackageFileDescriptor,
) -> Result<&'a [u8]> {
    let bytes = blobs
        .get(&descriptor.digest)
        .context("Tool Package runtime blob is missing")?;
    ensure!(
        bytes.len() as u64 == descriptor.size,
        "Tool Package runtime blob size does not match its descriptor"
    );
    Ok(bytes)
}

fn inspect_document<'a>(
    document: &Html,
    entrypoint_path: &'a str,
    package: &ValidatedToolPackageV1,
    blobs: &'a BTreeMap<ToolPackageDigest, Vec<u8>>,
) -> Result<(Vec<String>, Vec<RuntimeScript<'a>>)> {
    let descriptors = package
        .descriptors
        .iter()
        .map(|descriptor| (descriptor.path.as_str(), descriptor))
        .collect::<BTreeMap<_, _>>();
    let mut api_versions = Vec::new();
    let mut scripts = Vec::new();
    let mut node_count = 0usize;
    let mut text_bytes = 0usize;
    let mut script_bytes = 0usize;
    let mut stack = vec![(document.tree.root(), 0usize, false, false, false)];

    while let Some((node, depth, inside_head, inside_body, inside_discarded_content)) = stack.pop()
    {
        node_count = node_count
            .checked_add(1)
            .context("Tool Package HTML node count overflow")?;
        ensure!(
            node_count <= MAX_UI_NODES,
            "Tool Package UI has too many nodes"
        );
        ensure!(
            depth <= MAX_UI_DEPTH,
            "Tool Package UI is too deeply nested"
        );

        let mut in_head = inside_head;
        let mut in_body = inside_body;
        let mut discarded = inside_discarded_content;
        if let Some(element) = node.value().as_element() {
            let name = element.name();
            let is_html = element.name.ns.to_string() == "http://www.w3.org/1999/xhtml";
            let eligible = is_html && !inside_discarded_content;
            in_head |= eligible && name == "head";
            in_body |= eligible && name == "body";
            if in_head
                && eligible
                && name == "meta"
                && element
                    .attr("name")
                    .is_some_and(|value| value.trim().eq_ignore_ascii_case("ugoite-api"))
            {
                api_versions.push(element.attr("content").unwrap_or("").trim().to_owned());
            }
            if eligible && name == "script" {
                if let Some(script) = collect_script(node, entrypoint_path, &descriptors, blobs)? {
                    ensure!(
                        scripts.len() < MAX_SCRIPT_COUNT,
                        "Tool Package has too many runtime scripts"
                    );
                    script_bytes = script_bytes
                        .checked_add(script.source.len())
                        .context("Tool Package JavaScript size overflow")?;
                    ensure!(
                        script_bytes <= TOOL_PACKAGE_MAX_RUNTIME_JS_BYTES,
                        "Tool Package JavaScript exceeds its total size limit"
                    );
                    scripts.push(script);
                }
            }
            discarded |= !is_html
                || matches!(
                    name,
                    "audio"
                        | "base"
                        | "canvas"
                        | "embed"
                        | "iframe"
                        | "img"
                        | "link"
                        | "math"
                        | "meta"
                        | "noscript"
                        | "object"
                        | "script"
                        | "source"
                        | "style"
                        | "svg"
                        | "template"
                        | "track"
                        | "video"
                );
        } else if let Some(text) = node.value().as_text() {
            if in_body && !inside_discarded_content {
                text_bytes = text_bytes
                    .checked_add(text.text.len())
                    .context("Tool Package UI text size overflow")?;
                ensure!(
                    text_bytes <= MAX_UI_TEXT_BYTES,
                    "Tool Package UI text exceeds its size limit"
                );
            }
        }

        let children = node.children().collect::<Vec<_>>();
        for child in children.into_iter().rev() {
            stack.push((child, depth + 1, in_head, in_body, discarded));
        }
    }

    Ok((api_versions, scripts))
}

fn collect_script<'a>(
    node: ego_tree::NodeRef<'_, Node>,
    entrypoint_path: &'a str,
    descriptors: &BTreeMap<&str, &ToolPackageFileDescriptor>,
    blobs: &'a BTreeMap<ToolPackageDigest, Vec<u8>>,
) -> Result<Option<RuntimeScript<'a>>> {
    let element = node
        .value()
        .as_element()
        .context("script element is invalid")?;
    for (name, _) in element.attrs() {
        ensure!(
            matches!(name, "src" | "type" | "id"),
            "Tool scripts must use predictable Package order"
        );
    }
    let script_type = element
        .attr("type")
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    ensure!(
        script_type.is_empty()
            || script_type == "text/javascript"
            || script_type == "application/javascript",
        "Tool scripts must use classic JavaScript"
    );
    let inline_source = node
        .children()
        .filter_map(|child| child.value().as_text().map(|text| text.text.to_string()))
        .collect::<String>();
    if let Some(reference) = element.attr("src") {
        ensure!(
            inline_source.trim().is_empty(),
            "A Tool script cannot mix inline code and a Package reference"
        );
        let path = resolve_script_path(entrypoint_path, reference)?;
        let descriptor = descriptors
            .get(path.as_str())
            .context("Tool Package script is missing from the runtime closure")?;
        let bytes = package_blob(blobs, descriptor)?;
        ensure!(
            bytes.len() <= TOOL_PACKAGE_MAX_SINGLE_RUNTIME_JS_BYTES,
            "Tool script exceeds its file size limit"
        );
        let source = std::str::from_utf8(bytes)
            .with_context(|| format!("Tool script {path} must be UTF-8"))?;
        ensure!(
            !source.starts_with('\u{feff}'),
            "Tool script {path} must not start with a UTF-8 BOM"
        );
        validate_classic_script(&path, &format!("{STRICT_PREFIX}{source}"))?;
        return Ok(Some(RuntimeScript {
            path: Cow::Owned(path),
            source: Cow::Borrowed(source),
        }));
    }
    if inline_source.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(RuntimeScript {
        path: Cow::Borrowed(entrypoint_path),
        source: Cow::Owned(inline_source),
    }))
}

fn resolve_script_path(entrypoint_path: &str, reference: &str) -> Result<String> {
    ensure!(
        !reference.is_empty()
            && reference == reference.trim()
            && !reference.contains(['\\', '%', '?', '#', ':'])
            && !reference.starts_with('/')
            && reference
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte)),
        "Tool script references must be plain relative Package paths"
    );
    let mut segments = reference.split('/').collect::<Vec<_>>();
    if segments.first() == Some(&".") {
        segments.remove(0);
    }
    ensure!(
        !segments.is_empty()
            && segments
                .iter()
                .all(|segment| !segment.is_empty() && *segment != "." && *segment != ".."),
        "Tool script references cannot move outside their Package directory"
    );
    let directory = entrypoint_path
        .rsplit_once('/')
        .map(|(directory, _)| directory)
        .context("Tool Package entrypoint path is invalid")?;
    let resolved = format!("{directory}/{}", segments.join("/"));
    ensure!(
        resolved.starts_with("runtime/") && resolved.to_ascii_lowercase().ends_with(".js"),
        "Tool script references must name a runtime JavaScript file"
    );
    Ok(resolved)
}

#[cfg(not(target_arch = "wasm32"))]
fn validate_classic_script(path: &str, source: &str) -> Result<()> {
    preflight_javascript_tree(path, source)?;
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::script())
        .with_options(ParseOptions {
            parse_regular_expression: true,
            ..ParseOptions::default()
        })
        .parse();
    ensure!(
        parsed.diagnostics.is_empty(),
        "Tool script {path} is not valid classic JavaScript"
    );
    let semantic = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&parsed.program);
    ensure!(
        semantic.diagnostics.is_empty(),
        "Tool script {path} is not valid classic JavaScript"
    );
    let mut import_finder = ImportExpressionFinder::default();
    import_finder.visit_program(&parsed.program);
    ensure!(
        !import_finder.found,
        "Tool script {path} cannot use dynamic import"
    );
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
fn preflight_javascript_tree(path: &str, source: &str) -> Result<()> {
    let mut padded_source = source.as_bytes().to_vec();
    padded_source.resize(source.len() + oxc_lexer::PAD, 0);
    let mut lexer = JavaScriptLexer::new();
    let mut tokens = Tokens::new();
    lexer.lex(
        &padded_source,
        source.len(),
        LexOptions::default(),
        &mut tokens,
    );
    ensure!(
        tokens.token_count() <= MAX_JS_TOKEN_COUNT,
        "Tool script {path} has too many JavaScript tokens"
    );

    let mut parser = JavaScriptParser::new();
    let language = tree_sitter_javascript::LANGUAGE.into();
    parser
        .set_language(&language)
        .context("JavaScript grammar could not be initialized")?;
    let tree = parser
        .parse(source, None)
        .context("JavaScript parsing was cancelled")?;
    ensure!(
        !tree.root_node().has_error(),
        "Tool script {path} is not valid classic JavaScript"
    );
    let mut stack = vec![(tree.root_node(), 0usize)];
    let mut node_count = 0usize;
    while let Some((node, depth)) = stack.pop() {
        node_count = node_count
            .checked_add(1)
            .context("Tool JavaScript node count overflow")?;
        ensure!(
            node_count <= MAX_JS_AST_NODES,
            "Tool script {path} has too many JavaScript nodes"
        );
        ensure!(
            depth <= MAX_JS_AST_DEPTH,
            "Tool script {path} is too deeply nested"
        );
        for child_index in (0..node.child_count()).rev() {
            if let Some(child) = node.child(child_index) {
                stack.push((child, depth + 1));
            }
        }
    }
    Ok(())
}

#[cfg(target_arch = "wasm32")]
fn validate_classic_script(_path: &str, _source: &str) -> Result<()> {
    // The WASM build is a client-side preflight and never the authority for a
    // Package. The authenticated server runs the bounded native parser before
    // it accepts or opens a Package; Frontend preview also parses in Worker.
    Ok(())
}
