//! Regression coverage for `tree-sitter-md` external scanner serialization.
//!
//! `tree-sitter-md` 0.5.3 copied `s->open_blocks` into tree-sitter's
//! fixed-size `TREE_SITTER_SERIALIZATION_BUFFER_SIZE` (1024-byte) buffer
//! without clamping `blocks_count`, overflowing when markdown nesting exceeded
//! the buffer capacity. Version 0.5.4 clamps the serialized block count to the
//! remaining buffer space.

use ast_grep_core::tree_sitter::LanguageExt;
use veyyon_ast::{
	SupportLang,
	block::{
		BlockRangeOptions, EnclosingBoundaryOptions, LineRange, block_range_at,
		enclosing_block_boundaries,
	},
	summary::{SummaryOptions, summarize_code},
};

/// Exceeds `TREE_SITTER_SERIALIZATION_BUFFER_SIZE` (1024 bytes) even when
/// `open_blocks` stores a single byte per open block.
const DEEP_NESTING_LEVELS: usize = 1_500;

fn parse_markdown(source: &str) -> usize {
	let ast = SupportLang::Markdown.ast_grep(source);
	let root = ast.root();
	assert_eq!(root.kind(), "document", "markdown root should be a document node");
	assert!(!root.text().is_empty(), "parsed markdown root should preserve content");
	root.children().count()
}

#[test]
fn deeply_nested_blockquotes_parse_and_reparse_without_scanner_overflow() {
	let prefix = "> ".repeat(DEEP_NESTING_LEVELS);
	let initial = format!("{prefix}leaf line one\n{prefix}leaf line two\n");
	let edited = format!("{prefix}leaf line one\n{prefix}leaf line two updated\n");

	assert!(parse_markdown(&initial) > 0);
	assert!(parse_markdown(&edited) > 0);

	// Exercise the incremental parse cache path (serialize/deserialize on edit).
	let first = enclosing_block_boundaries(EnclosingBoundaryOptions {
		code:   initial,
		lang:   Some("markdown".to_string()),
		path:   None,
		ranges: vec![LineRange { start_line: 1, end_line: 2 }],
	});
	assert!(first.is_ok(), "initial markdown boundary resolution should not fail: {first:?}");

	let second = enclosing_block_boundaries(EnclosingBoundaryOptions {
		code:   edited,
		lang:   Some("markdown".to_string()),
		path:   None,
		ranges: vec![LineRange { start_line: 1, end_line: 2 }],
	});
	assert!(second.is_ok(), "edited markdown boundary resolution should not fail: {second:?}");
}

#[test]
fn deeply_nested_lists_and_mixed_containers_parse_safely() {
	let mut nested_lists = String::new();
	// 300 true nesting levels exceed the 254-entry serialization limit for 4-byte
	// `Block` enums while keeping the fixture compact (~90 KB).
	for depth in 0..300 {
		nested_lists.push_str(&"  ".repeat(depth));
		nested_lists.push_str("- item\n");
	}
	nested_lists.push('\n');

	let mut mixed = String::new();
	for _ in 0..DEEP_NESTING_LEVELS {
		mixed.push_str("> ");
	}
	mixed.push_str("- # heading\n");
	for _ in 0..DEEP_NESTING_LEVELS {
		mixed.push_str("> ");
	}
	mixed.push_str("  ```rust\n");
	for _ in 0..DEEP_NESTING_LEVELS {
		mixed.push_str("> ");
	}
	mixed.push_str("  fn ok() {}\n");
	for _ in 0..DEEP_NESTING_LEVELS {
		mixed.push_str("> ");
	}
	mixed.push_str("  ```\n");

	assert!(parse_markdown(&nested_lists) > 0);
	assert!(parse_markdown(&mixed) > 0);

	// Subsequent ordinary markdown parsing and block resolution remain intact.
	let ordinary = "# Top\n\nBody paragraph.\n\n## Nested\n\nDetails.\n";
	let block = block_range_at(BlockRangeOptions {
		code: ordinary.to_string(),
		lang: Some("markdown".to_string()),
		path: Some("README.md".to_string()),
		line: 1,
	})
	.expect("block resolution succeeds")
	.expect("heading line resolves to its markdown section");
	assert_eq!(block.start_line, 1);
	assert!(block.end_line >= 7, "expected full markdown section, got {block:?}");

	let summary = summarize_code(SummaryOptions {
		code:               ordinary.to_string(),
		lang:               Some("markdown".to_string()),
		path:               Some("README.md".to_string()),
		min_body_lines:     None,
		min_comment_lines:  None,
		unfold_until_lines: None,
		unfold_limit_lines: None,
	});
	assert!(summary.is_ok(), "markdown summary should succeed: {summary:?}");
}
