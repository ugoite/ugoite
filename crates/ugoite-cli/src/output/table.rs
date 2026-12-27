//! Compact, role-aware table rendering for human-facing CLI output.

use super::style::{stdout_style, Role, StylePolicy};
use std::borrow::Cow;
use unicode_width::UnicodeWidthStr;

/// Print a list of string IDs as a single-column table.
pub fn print_list_table(header: &str, items: &[impl std::fmt::Display]) {
    println!("{}", render_list_table(header, items, &stdout_style()));
}

/// Print a list of JSON objects as a table, selecting the given columns.
/// Columns is a slice of `(header, json_key)` pairs.
pub fn print_json_table(rows: &[serde_json::Value], columns: &[(&str, &str)]) {
    println!("{}", render_json_table(rows, columns, &stdout_style()));
}

fn render_list_table(
    header: &str,
    items: &[impl std::fmt::Display],
    style: &StylePolicy,
) -> String {
    let mut lines = Vec::with_capacity(items.len() + 1);
    lines.push(style.paint(Role::Muted, header));
    lines.extend(items.iter().map(|item| style.paint(Role::Primary, item)));
    lines.join("\n")
}

pub fn render_json_table(
    rows: &[serde_json::Value],
    columns: &[(&str, &str)],
    style: &StylePolicy,
) -> String {
    let mut widths: Vec<usize> = columns
        .iter()
        .map(|(header, _)| UnicodeWidthStr::width(*header))
        .collect();
    let cell_matrix: Vec<Vec<Cow<'_, str>>> = rows
        .iter()
        .map(|row| {
            columns
                .iter()
                .enumerate()
                .map(|(index, (_, key))| {
                    let cell = match &row[key] {
                        serde_json::Value::String(value) => Cow::Borrowed(value.as_str()),
                        serde_json::Value::Null => Cow::Borrowed(""),
                        other => Cow::Owned(other.to_string()),
                    };
                    widths[index] = widths[index].max(UnicodeWidthStr::width(cell.as_ref()));
                    cell
                })
                .collect()
        })
        .collect();

    let mut output = String::new();
    for (index, (value, _)) in columns.iter().enumerate() {
        if index > 0 {
            output.push_str("  ");
        }
        let padded = pad_cell(value, widths[index], index + 1 == columns.len());
        output.push_str(&style.paint(Role::Muted, padded));
    }
    for cells in &cell_matrix {
        output.push('\n');
        for (index, value) in cells.iter().enumerate() {
            if index > 0 {
                output.push_str("  ");
            }
            let padded = pad_cell(value, widths[index], index + 1 == columns.len());
            if index == 0 {
                output.push_str(&style.paint(Role::Primary, padded));
            } else {
                output.push_str(&padded);
            }
        }
    }
    output
}

fn pad_cell(value: &str, width: usize, last: bool) -> String {
    if last {
        value.to_string()
    } else {
        format!(
            "{value}{}",
            " ".repeat(width.saturating_sub(UnicodeWidthStr::width(value)))
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip_ansi(text: &str) -> String {
        let mut stripped = String::with_capacity(text.len());
        let mut escape = false;
        for character in text.chars() {
            if escape {
                if character.is_ascii_alphabetic() {
                    escape = false;
                }
            } else if character == '\u{1b}' {
                escape = true;
            } else {
                stripped.push(character);
            }
        }
        stripped
    }

    #[test]
    fn list_tables_are_borderless_and_role_aware() {
        let items = ["team-notes", "research", "scratch"];
        let plain = render_list_table("LOCAL_SPACE_PATH", &items, &StylePolicy::new(false));
        assert_eq!(plain, "LOCAL_SPACE_PATH\nteam-notes\nresearch\nscratch");
        assert!(!plain
            .lines()
            .any(|line| line.chars().all(|character| character == '-')));

        let styled = render_list_table("LOCAL_SPACE_PATH", &items, &StylePolicy::new(true));
        assert_eq!(strip_ansi(&styled), plain);
        assert!(styled.contains("\u{1b}[2mLOCAL_SPACE_PATH\u{1b}[0m"));
        assert!(styled.contains("\u{1b}[36mteam-notes\u{1b}[0m"));
    }

    #[test]
    fn styles_are_applied_after_raw_width_calculation() {
        let rows = [
            serde_json::json!({"id": "note-1", "title": "Planning"}),
            serde_json::json!({"id": "note-2", "title": "Decisions"}),
        ];
        let columns = [("ID", "id"), ("TITLE", "title")];
        let plain = render_json_table(&rows, &columns, &StylePolicy::new(false));
        let styled = render_json_table(&rows, &columns, &StylePolicy::new(true));

        assert_eq!(plain, "ID      TITLE\nnote-1  Planning\nnote-2  Decisions");
        assert_eq!(strip_ansi(&styled), plain);
        assert!(styled.contains("\u{1b}[2mID    \u{1b}[0m"));
        assert!(styled.contains("\u{1b}[36mnote-1\u{1b}[0m"));
        assert!(styled.contains("  Planning"));
        assert!(!styled.contains('-'.to_string().repeat(2).as_str()));
    }

    #[test]
    fn json_tables_preserve_unicode_and_json_cell_rendering() {
        let rows = [serde_json::json!({
            "text": "東京",
            "null": null,
            "number": 12,
            "object": {"ok": true}
        })];
        let columns = [
            ("TEXT", "text"),
            ("NULL", "null"),
            ("NUMBER", "number"),
            ("OBJECT", "object"),
            ("MISSING", "missing"),
        ];

        assert_eq!(
            render_json_table(&rows, &columns, &StylePolicy::new(false)),
            "TEXT  NULL  NUMBER  OBJECT       MISSING\n東京        12      {\"ok\":true}  "
        );
    }

    #[test]
    fn json_table_columns_align_by_terminal_width() {
        let rows = [
            serde_json::json!({"title": "東京", "status": "open"}),
            serde_json::json!({"title": "a", "status": "done"}),
        ];
        let columns = [("タイトル", "title"), ("状態", "status")];

        assert_eq!(
            render_json_table(&rows, &columns, &StylePolicy::new(false)),
            "タイトル  状態\n東京      open\na         done"
        );
    }

    #[test]
    fn json_tables_preserve_empty_column_rows() {
        let rows = [serde_json::json!({}), serde_json::json!({})];
        assert_eq!(
            render_json_table(&rows, &[], &StylePolicy::new(false)),
            "\n\n"
        );
    }
}
