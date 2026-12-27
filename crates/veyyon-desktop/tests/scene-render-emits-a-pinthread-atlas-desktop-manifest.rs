//! WHY THIS SUITE EXISTS:
//! Issue #1722 adds opt-in `--atlas-manifest <path>` emission to
//! `veyyon-desktop scene render` so `pinthread-atlas`
//! (`adapters/desktop/index.mjs`) can ingest rendered desktop scenes directly
//! via `desktop-run.json`.
//!
//! THE CLASS THIS CLOSES:
//! - CLI regressions where `--atlas-manifest` fails to parse or breaks existing
//!   `scene render` flags and defaults.
//! - Schema drift against `pinthread-atlas`'s `desktop-run.json` contract
//!   (`captures` array of raw desktop captures carrying `view`, `title`,
//!   `screenshot`, `os`, `dpiScale`, `theme`, `viewport: { width, height }`,
//!   without pre-normalized `surfaceType` or `canonicalId` keys).
//! - Non-deterministic ordering or duplicate capture identities across
//!   multi-scene runs and the full `SceneRegistry` catalogue.
//!
//! WHAT IT DOES NOT CATCH:
//! - GPU rasterization byte parity of rendered scene PNGs (covered by
//!   `every-registered-scene-builds-and-renders-distinct-bytes.rs` on GPU
//!   hosts).

use std::{
	collections::BTreeSet,
	fs,
	path::{Path, PathBuf},
};

use clap::Parser as _;
use serde_json::Value;
use veyyon_desktop::{
	cli::{AppearanceArg, Cli, Command, SceneCommand},
	scene::{
		AtlasCapture, AtlasManifest, AtlasViewport, matching, png_path, title_for_scene,
		write_atlas_manifest,
	},
};
use veyyon_desktop_scene::{Appearance, RenderOptions, SceneRegistry};
use veyyon_test_scratch::scratch_dir;

fn write_stub_png(path: &Path) {
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent).expect("create stub PNG parent");
	}
	fs::write(path, b"\x89PNG\r\n\x1a\n").expect("write stub PNG");
}

fn assert_valid_pinthread_atlas_json(json_text: &str, expected_count: usize) -> Value {
	let doc: Value = serde_json::from_str(json_text).expect("manifest must be valid JSON");
	let top = doc
		.as_object()
		.expect("manifest root must be a JSON object");
	assert_eq!(top.len(), 1, "manifest root must contain only `captures`");

	let captures = top
		.get("captures")
		.and_then(Value::as_array)
		.expect("`captures` must be an array");
	assert_eq!(captures.len(), expected_count);

	let expected_keys: BTreeSet<&str> =
		["view", "title", "screenshot", "os", "dpiScale", "theme", "viewport"]
			.into_iter()
			.collect();
	let mut seen_names = BTreeSet::new();

	for row in captures {
		let obj = row.as_object().expect("capture row must be a JSON object");
		let actual_keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
		assert_eq!(actual_keys, expected_keys, "capture keys must match desktop-run.json schema");
		assert!(!obj.contains_key("surfaceType"), "raw capture must omit surfaceType");
		assert!(!obj.contains_key("canonicalId"), "raw capture must omit canonicalId");

		let view = obj["view"].as_str().expect("view must be a string");
		assert!(!view.is_empty() && !view.contains("..") && !view.contains('\\'));

		let title = obj["title"].as_str().expect("title must be a string");
		assert!(!title.trim().is_empty());

		let screenshot = obj["screenshot"]
			.as_str()
			.expect("screenshot must be a string");
		assert!(
			!screenshot.is_empty() && !screenshot.contains('\\') && !screenshot.starts_with('/'),
			"screenshot must be a relative POSIX path: {screenshot}"
		);
		assert!(
			Path::new(screenshot)
				.extension()
				.is_some_and(|ext| ext.eq_ignore_ascii_case("png")),
			"expected .png screenshot, got {screenshot}"
		);

		let os = obj["os"].as_str().expect("os must be a string");
		let theme = obj["theme"].as_str().expect("theme must be a string");
		let dpi = obj["dpiScale"]
			.as_f64()
			.expect("dpiScale must be a JSON number");
		assert!(dpi.is_finite() && dpi > 0.0);

		let viewport = obj["viewport"]
			.as_object()
			.expect("viewport must be an object");
		assert_eq!(viewport.len(), 2, "viewport must have only width and height");
		let width = viewport["width"]
			.as_u64()
			.expect("viewport.width must be an integer");
		let height = viewport["height"]
			.as_u64()
			.expect("viewport.height must be an integer");
		assert!(width > 0 && height > 0);

		let canonical = format!("desktop/{view}@{os}-{width}x{height}-{dpi}x-{theme}");
		assert!(seen_names.insert(canonical.clone()), "duplicate capture identity: {canonical}");
	}
	doc
}

#[test]
fn cli_parses_scene_render_defaults_and_opt_in_atlas_manifest_flag() {
	let default_cli = Cli::try_parse_from(["veyyon-desktop", "scene", "render", "queue-card/rest"])
		.expect("default scene render parses");
	let Some(Command::Scene(SceneCommand::Render(default_render))) = default_cli.command else {
		panic!("expected SceneCommand::Render");
	};
	assert_eq!(default_render.pattern, "queue-card/rest");
	assert_eq!(default_render.frame.width, 1180);
	assert_eq!(default_render.frame.height, 800);
	assert_eq!(default_render.frame.scale, 1.0);
	assert_eq!(default_render.frame.appearance, AppearanceArg::Dark);
	assert!(!default_render.contact_sheet);
	assert_eq!(default_render.columns, 4);
	assert_eq!(default_render.out, PathBuf::from("target/desktop-scenes"));
	assert_eq!(default_render.atlas_manifest, None);

	let opt_in_cli = Cli::try_parse_from([
		"veyyon-desktop",
		"--endpoint",
		"tcp:127.0.0.1:47000",
		"scene",
		"render",
		"whole-window/*",
		"--width",
		"1440",
		"--height",
		"900",
		"--scale",
		"1.5",
		"--appearance",
		"light",
		"--contact-sheet",
		"--columns",
		"3",
		"--out",
		"out/scenes",
		"--atlas-manifest",
		"out/desktop-run.json",
	])
	.expect("scene render with --atlas-manifest parses");
	assert_eq!(opt_in_cli.endpoint.as_deref(), Some("tcp:127.0.0.1:47000"));
	let Some(Command::Scene(SceneCommand::Render(render))) = opt_in_cli.command else {
		panic!("expected SceneCommand::Render");
	};
	assert_eq!(render.pattern, "whole-window/*");
	assert_eq!(render.frame.width, 1440);
	assert_eq!(render.frame.height, 900);
	assert_eq!(render.frame.scale, 1.5);
	assert_eq!(render.frame.appearance, AppearanceArg::Light);
	assert!(render.contact_sheet);
	assert_eq!(render.columns, 3);
	assert_eq!(render.out, PathBuf::from("out/scenes"));
	assert_eq!(render.atlas_manifest, Some(PathBuf::from("out/desktop-run.json")));

	let eq_cli = Cli::try_parse_from([
		"veyyon-desktop",
		"scene",
		"render",
		"composer/*",
		"--atlas-manifest=custom/desktop-run.json",
	])
	.expect("--atlas-manifest=<path> form parses");
	let Some(Command::Scene(SceneCommand::Render(eq_render))) = eq_cli.command else {
		panic!("expected SceneCommand::Render");
	};
	assert_eq!(eq_render.atlas_manifest, Some(PathBuf::from("custom/desktop-run.json")));

	assert!(
		Cli::try_parse_from(["veyyon-desktop", "scene", "render", "composer/*", "--atlas-manifest"])
			.is_err()
	);
}

#[test]
fn manifest_json_matches_pinthread_atlas_schema_and_roundtrips_deterministically() {
	let tree = scratch_dir("atlas-schema-roundtrip");
	let out_dir = tree.path().join("run");
	let manifest_path = out_dir.join("desktop-run.json");
	let shot_path = png_path(&out_dir, "whole-window/mid-approval");
	write_stub_png(&shot_path);

	assert_eq!(title_for_scene("queue-card/rest"), "Queue Card: Rest");
	assert_eq!(title_for_scene("contact-sheet-01"), "Contact Sheet 01");
	assert!(AtlasViewport::new(0, 800).is_err());
	assert!(AtlasViewport::new(1180, 0).is_err());

	let options = RenderOptions {
		width: 1440,
		height: 900,
		scale_factor: 1.5,
		appearance: Appearance::Light,
		..RenderOptions::default()
	};
	let capture = AtlasCapture::for_scene_with_os(
		"whole-window/mid-approval",
		&shot_path,
		&manifest_path,
		&options,
		"light",
		"windows",
	)
	.expect("capture builds");
	let manifest = AtlasManifest::new(vec![capture]).expect("manifest builds");

	write_atlas_manifest(&manifest, &manifest_path).expect("first write succeeds");
	let first = fs::read_to_string(&manifest_path).expect("read first manifest");
	write_atlas_manifest(&manifest, &manifest_path).expect("second write succeeds");
	let second = fs::read_to_string(&manifest_path).expect("read second manifest");
	assert_eq!(first, second, "manifest serialization must be byte-deterministic");
	assert!(first.ends_with('\n'), "manifest file must end with a trailing newline");

	let doc = assert_valid_pinthread_atlas_json(&first, 1);
	let row = &doc["captures"][0];
	assert_eq!(row["view"], "whole-window/mid-approval");
	assert_eq!(row["title"], "Whole Window: Mid Approval");
	assert_eq!(row["screenshot"], "whole-window/mid-approval.png");
	assert_eq!(row["os"], "windows");
	assert_eq!(row["dpiScale"], 1.5);
	assert_eq!(row["theme"], "light");
	assert_eq!(row["viewport"]["width"], 1440);
	assert_eq!(row["viewport"]["height"], 900);

	let parsed: AtlasManifest =
		serde_json::from_str(&first).expect("manifest round-trips via serde_json");
	assert_eq!(parsed, manifest);
}

#[test]
fn multi_scene_manifest_orders_deterministically_and_covers_entire_registry() {
	let tree = scratch_dir("atlas-multi-scene");
	let out_dir = tree.path().join("desktop-scenes");
	let manifest_path = out_dir.join("desktop-run.json");
	let registry = SceneRegistry::new();
	let matched = matching(&registry, "whole-window/*").expect("whole-window scenes exist");
	assert!(matched.len() >= 10);

	let options = RenderOptions::default();
	let reversed_captures: Vec<AtlasCapture> = matched
		.iter()
		.rev()
		.map(|scene| {
			let shot = png_path(&out_dir, &scene.name);
			write_stub_png(&shot);
			AtlasCapture::for_scene(&scene.name, &shot, &manifest_path, &options, "dark")
				.expect("scene capture")
		})
		.collect();

	let manifest = AtlasManifest::new(reversed_captures).expect("multi-scene manifest");
	write_atlas_manifest(&manifest, &manifest_path).expect("write multi-scene manifest");

	let written = fs::read_to_string(&manifest_path).expect("read multi-scene manifest");
	let doc = assert_valid_pinthread_atlas_json(&written, matched.len());
	let emitted_views: Vec<&str> = doc["captures"]
		.as_array()
		.expect("captures array")
		.iter()
		.map(|row| row["view"].as_str().expect("view string"))
		.collect();
	let expected_views: Vec<&str> = matched.iter().map(|scene| scene.name.as_str()).collect();
	assert_eq!(emitted_views, expected_views);

	let all_out = tree.path().join("all-scenes");
	let all_manifest_path = all_out.join("desktop-run.json");
	let all_captures: Vec<AtlasCapture> = registry
		.iter()
		.map(|scene| {
			let shot = png_path(&all_out, &scene.name);
			AtlasCapture::for_scene(&scene.name, &shot, &all_manifest_path, &options, "dark")
				.unwrap_or_else(|err| panic!("registered scene {} failed: {err}", scene.name))
		})
		.collect();
	let all_json = AtlasManifest::new(all_captures)
		.expect("full catalogue manifest")
		.to_json_pretty()
		.expect("full catalogue JSON");
	assert_valid_pinthread_atlas_json(&all_json, registry.len());
}
