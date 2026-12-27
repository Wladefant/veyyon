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
//! - Platform separator or path normalization bugs (`\` on Windows, unstripped
//!   `./` or `..`, or broken fallback when screenshots live outside the
//!   manifest's directory).
//! - Non-deterministic ordering or duplicate capture identities across
//!   multi-scene runs and the full `SceneRegistry` catalogue.
//! - Silent failures when `--atlas-manifest` points to an invalid or unwritable
//!   path.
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
	AssetPaths, StartupBundle,
	cli::{AppearanceArg, Cli, Command, FrameArgs, RenderCommand, SceneCommand},
	load_startup_bundle,
	scene::{
		AtlasCapture, AtlasManifest, AtlasManifestError, AtlasViewport, current_os, matching,
		png_path, resolve_screenshot_path, run_scene, title_for_scene, validate_manifest_path,
		write_atlas_manifest,
	},
};
use veyyon_desktop_scene::{Appearance, RenderOptions, SceneRegistry};
use veyyon_test_scratch::scratch_dir;

fn startup_assets() -> StartupBundle {
	let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../veyyon-desktop-tokens");
	load_startup_bundle(AssetPaths {
		tokens_dir: root.join("tokens"),
		themes_dir: root.join("themes"),
	})
	.expect("bundled tokens and themes load")
}

fn write_stub_png(path: &Path) {
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent).expect("create stub PNG parent");
	}
	// Minimal PNG signature header bytes; this suite verifies manifest paths
	// and schema offline without requiring a GPU renderer.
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
		assert!(!screenshot.is_empty() && !screenshot.contains('\\'));
		assert!(
			Path::new(screenshot)
				.extension()
				.is_some_and(|ext| ext.eq_ignore_ascii_case("png")),
			"expected .png screenshot, got {screenshot}"
		);

		let os = obj["os"].as_str().expect("os must be a string");
		assert!(
			!os.is_empty()
				&& os
					.chars()
					.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')),
			"invalid os token: {os:?}"
		);

		let theme = obj["theme"].as_str().expect("theme must be a string");
		assert!(
			!theme.is_empty()
				&& theme
					.chars()
					.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')),
			"invalid theme token: {theme:?}"
		);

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

	let missing_value =
		Cli::try_parse_from(["veyyon-desktop", "scene", "render", "composer/*", "--atlas-manifest"]);
	assert!(missing_value.is_err(), "--atlas-manifest without a path value must fail");
}

#[test]
fn manifest_json_matches_pinthread_atlas_schema_and_roundtrips_deterministically() {
	let tree = scratch_dir("atlas-schema-roundtrip");
	let out_dir = tree.path().join("run");
	let manifest_path = out_dir.join("desktop-run.json");
	let shot_path = png_path(&out_dir, "whole-window/mid-approval");
	write_stub_png(&shot_path);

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
	let first_bytes = fs::read_to_string(&manifest_path).expect("read first manifest");

	write_atlas_manifest(&manifest, &manifest_path).expect("second write succeeds");
	let second_bytes = fs::read_to_string(&manifest_path).expect("read second manifest");
	assert_eq!(first_bytes, second_bytes, "manifest serialization must be byte-deterministic");
	assert!(first_bytes.ends_with('\n'), "manifest file must end with a trailing newline");

	let doc = assert_valid_pinthread_atlas_json(&first_bytes, 1);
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
		serde_json::from_str(&first_bytes).expect("manifest round-trips via serde_json");
	assert_eq!(parsed, manifest);
}

#[test]
fn screenshot_paths_resolve_relative_under_manifest_dir_and_canonical_outside_it() {
	let tree = scratch_dir("atlas-screenshot-paths");
	let run_dir = tree.path().join("run");

	// Same directory as manifest: `queue-card/rest.png`.
	let same_dir_manifest = run_dir.join("desktop-run.json");
	let same_dir_png = png_path(&run_dir, "queue-card/rest");
	write_stub_png(&same_dir_png);
	assert_eq!(
		resolve_screenshot_path(&same_dir_manifest, &same_dir_png).expect("same dir relative"),
		"queue-card/rest.png"
	);

	// Nested output directory under manifest parent: `shots/queue-card/rest.png`.
	let nested_out = run_dir.join("shots");
	let nested_png = png_path(&nested_out, "queue-card/rest");
	write_stub_png(&nested_png);
	assert_eq!(
		resolve_screenshot_path(&same_dir_manifest, &nested_png).expect("nested relative"),
		"shots/queue-card/rest.png"
	);

	// Redundant dot/parent segments in the manifest path still yield a clean
	// relative path.
	let normalized_manifest = run_dir
		.join("shots")
		.join("..")
		.join(".")
		.join("desktop-run.json");
	assert_eq!(
		resolve_screenshot_path(&normalized_manifest, &same_dir_png)
			.expect("dot-segment normalized relative"),
		"queue-card/rest.png"
	);

	// Contact sheet PNG alongside manifest.
	let sheet_png = run_dir.join("contact-sheet-01.png");
	write_stub_png(&sheet_png);
	let sheet_capture = AtlasCapture::for_contact_sheet(
		"contact-sheet-01",
		"Contact Sheet 01",
		&sheet_png,
		&same_dir_manifest,
		AtlasViewport::new(2400, 1800).expect("sheet viewport"),
		2.0,
		"dark",
	)
	.expect("contact sheet capture");
	assert_eq!(sheet_capture.screenshot, "contact-sheet-01.png");
	assert_eq!(sheet_capture.os, current_os());

	// Screenshot outside the manifest's directory falls back to a canonical POSIX
	// path.
	let separate_manifest = tree.path().join("manifests").join("desktop-run.json");
	let outside_png = tree
		.path()
		.join("shots")
		.join("composer")
		.join("typing.png");
	write_stub_png(&outside_png);
	let resolved_outside =
		resolve_screenshot_path(&separate_manifest, &outside_png).expect("outside canonical");
	assert!(!resolved_outside.contains('\\'), "canonical fallback must use POSIX '/'");
	assert!(!resolved_outside.contains(".."), "canonical fallback must not contain '..'");
	assert!(
		!resolved_outside.starts_with("//?/"),
		"Windows verbatim prefix must be stripped: {resolved_outside}"
	);
	assert!(
		resolved_outside.ends_with("/shots/composer/typing.png"),
		"expected canonical suffix /shots/composer/typing.png, got {resolved_outside}"
	);
	assert!(
		Path::new(&resolved_outside).is_file(),
		"canonical fallback path must locate the written PNG: {resolved_outside}"
	);
}

#[test]
fn multi_scene_manifest_orders_deterministically_and_covers_entire_registry() {
	let tree = scratch_dir("atlas-multi-scene");
	let out_dir = tree.path().join("desktop-scenes");
	let manifest_path = out_dir.join("desktop-run.json");
	let registry = SceneRegistry::new();
	let matched = matching(&registry, "whole-window/*").expect("whole-window scenes exist");
	assert!(matched.len() >= 10, "expected multiple whole-window scenes, got {}", matched.len());

	let options = RenderOptions {
		width: 1180,
		height: 800,
		scale_factor: 1.0,
		appearance: Appearance::Dark,
		..RenderOptions::default()
	};

	// Feed matched scenes in reverse order to prove AtlasManifest::new produces
	// deterministic lexicographical output independent of input ordering.
	let mut reversed_captures = Vec::with_capacity(matched.len());
	for scene in matched.iter().rev() {
		let shot = png_path(&out_dir, &scene.name);
		write_stub_png(&shot);
		reversed_captures.push(
			AtlasCapture::for_scene(&scene.name, &shot, &manifest_path, &options, "dark")
				.expect("scene capture"),
		);
	}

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
	assert_eq!(
		emitted_views, expected_views,
		"captures must be sorted in deterministic scene order"
	);

	// Every registered scene in the live catalogue must produce a unique,
	// schema-valid capture entry.
	let all_out = tree.path().join("all-scenes");
	let all_manifest_path = all_out.join("desktop-run.json");
	let all_captures: Vec<AtlasCapture> = registry
		.iter()
		.map(|scene| {
			let shot = png_path(&all_out, &scene.name);
			let capture =
				AtlasCapture::for_scene(&scene.name, &shot, &all_manifest_path, &options, "dark")
					.unwrap_or_else(|err| panic!("registered scene {} failed: {err}", scene.name));
			assert_eq!(capture.title, title_for_scene(&scene.name));
			assert_eq!(capture.screenshot, format!("{}.png", scene.name));
			capture
		})
		.collect();
	let all_manifest = AtlasManifest::new(all_captures).expect("full catalogue manifest");
	let all_json = all_manifest.to_json_pretty().expect("full catalogue JSON");
	assert_valid_pinthread_atlas_json(&all_json, registry.len());
}

#[test]
fn fail_closed_on_invalid_or_unwritable_manifest_paths_and_invalid_captures() {
	let tree = scratch_dir("atlas-fail-closed");
	let out_dir = tree.path().join("out");
	let shot_path = png_path(&out_dir, "queue-card/rest");
	write_stub_png(&shot_path);

	let options = RenderOptions {
		width: 1180,
		height: 800,
		scale_factor: 1.0,
		appearance: Appearance::Dark,
		..RenderOptions::default()
	};
	let valid_manifest_path = out_dir.join("desktop-run.json");
	let valid_capture = AtlasCapture::for_scene(
		"queue-card/rest",
		&shot_path,
		&valid_manifest_path,
		&options,
		"dark",
	)
	.expect("valid baseline capture");
	let manifest = AtlasManifest::new(vec![valid_capture.clone()]).expect("valid manifest");

	// Empty, directory-marker, NUL, existing-directory, and file-ancestor paths all
	// fail closed.
	let existing_dir = tree.path().join("existing-dir");
	fs::create_dir_all(&existing_dir).expect("create existing dir");
	let blocker_file = tree.path().join("blocker-file");
	fs::write(&blocker_file, b"not a directory").expect("create blocker file");

	let invalid_paths = [
		PathBuf::new(),
		PathBuf::from("."),
		PathBuf::from(".."),
		PathBuf::from("dir/"),
		PathBuf::from("dir/."),
		PathBuf::from("bad\0manifest.json"),
		existing_dir.clone(),
		blocker_file.join("desktop-run.json"),
		blocker_file.join("nested").join("desktop-run.json"),
	];
	for bad in &invalid_paths {
		assert!(
			matches!(validate_manifest_path(bad), Err(AtlasManifestError::InvalidManifestPath { .. })),
			"validate_manifest_path must reject {}",
			bad.display()
		);
		assert!(
			write_atlas_manifest(&manifest, bad).is_err(),
			"write_atlas_manifest must fail closed on {}",
			bad.display()
		);
	}

	// Production `run_scene` entry point fails closed before opening any GPU
	// window.
	let bundle = startup_assets();
	for bad in [PathBuf::new(), existing_dir, blocker_file.join("desktop-run.json")] {
		let exit_code = run_scene(
			&bundle,
			SceneCommand::Render(RenderCommand {
				pattern:        "queue-card/rest".to_owned(),
				frame:          FrameArgs {
					width:      1180,
					height:     800,
					scale:      1.0,
					appearance: AppearanceArg::Dark,
				},
				contact_sheet:  false,
				columns:        4,
				out:            out_dir.clone(),
				atlas_manifest: Some(bad.clone()),
			}),
		);
		assert_ne!(
			exit_code,
			0,
			"run_scene must exit non-zero for invalid manifest path {}",
			bad.display()
		);
	}

	// Read-only target file fails closed without modifying its contents (when
	// the current OS identity enforces read-only permissions, i.e., non-root).
	let readonly_path = tree.path().join("readonly-desktop-run.json");
	let sentinel = "{\"sentinel\":true}\n";
	fs::write(&readonly_path, sentinel).expect("seed readonly target");
	let mut perms = fs::metadata(&readonly_path)
		.expect("readonly metadata")
		.permissions();
	perms.set_readonly(true);
	fs::set_permissions(&readonly_path, perms).expect("mark target read-only");

	let os_enforces_readonly = fs::OpenOptions::new()
		.write(true)
		.open(&readonly_path)
		.is_err();
	if os_enforces_readonly {
		let err = write_atlas_manifest(&manifest, &readonly_path)
			.expect_err("read-only target file must fail closed");
		assert!(
			matches!(err, AtlasManifestError::Write { .. }),
			"expected Write error for read-only target, got {err:?}"
		);
		assert_eq!(
			fs::read_to_string(&readonly_path).expect("read sentinel"),
			sentinel,
			"failed write must not corrupt read-only target"
		);
	}

	// Restore writable permissions so scratch cleanup succeeds on Windows too.
	let mut writable = fs::metadata(&readonly_path)
		.expect("metadata")
		.permissions();
	#[allow(
		clippy::permissions_set_readonly_false,
		reason = "restoring temp file permissions for cleanup"
	)]
	writable.set_readonly(false);
	fs::set_permissions(&readonly_path, writable).expect("restore writable permissions");

	// Empty manifests, duplicate captures, bad metadata, bad dpiScale, and
	// non-image screenshots fail closed.
	assert!(matches!(AtlasManifest::new(Vec::new()), Err(AtlasManifestError::EmptyCaptures)));
	assert!(matches!(
		AtlasManifest::new(vec![valid_capture.clone(), valid_capture]),
		Err(AtlasManifestError::DuplicateCapture { .. })
	));
	assert!(matches!(
		AtlasCapture::for_scene_with_os(
			"queue-card/rest",
			&shot_path,
			&valid_manifest_path,
			&options,
			"dark theme",
			"windows",
		),
		Err(AtlasManifestError::InvalidMetadata { field: "theme", .. })
	));
	assert!(matches!(
		AtlasCapture::for_scene_with_os(
			"queue-card/rest",
			&shot_path,
			&valid_manifest_path,
			&options,
			"dark",
			"windows/11",
		),
		Err(AtlasManifestError::InvalidMetadata { field: "os", .. })
	));
	for bad_scale in [0.0_f32, -1.0, f32::NAN, f32::INFINITY] {
		let bad_opts = RenderOptions { scale_factor: bad_scale, ..options };
		assert!(
			matches!(
				AtlasCapture::for_scene(
					"queue-card/rest",
					&shot_path,
					&valid_manifest_path,
					&bad_opts,
					"dark",
				),
				Err(AtlasManifestError::InvalidDpiScale { .. })
			),
			"dpiScale {bad_scale} must be rejected"
		);
	}
	let bad_ext = out_dir.join("queue-card").join("rest.txt");
	assert!(matches!(
		resolve_screenshot_path(&valid_manifest_path, &bad_ext),
		Err(AtlasManifestError::InvalidScreenshotPath { .. })
	));
}
