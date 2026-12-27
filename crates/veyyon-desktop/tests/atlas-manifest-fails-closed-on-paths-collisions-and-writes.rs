//! WHY THIS SUITE EXISTS:
//! Verifies that Pinthread Atlas manifest path resolution, filename validation,
//! collision checks, metadata guards, and atomic persistence fail closed
//! without corrupting existing manifests or leaking sibling temporary files.
//!
//! THE CLASS THIS CLOSES:
//! - Emitting absolute paths outside the manifest directory that
//!   `pinthread-atlas` rejects (`invalid desktop media`).
//! - Accepting non-`.json` manifest names or `export-manifest.json`, or letting
//!   a manifest path collide with a rendered capture PNG path.
//! - Corrupting an existing `desktop-run.json` or leaking sibling `.writing.*`
//!   files when a write fails.

use std::{
	fs,
	path::{Path, PathBuf},
};

use veyyon_desktop::scene::{
	AtlasCapture, AtlasManifest, AtlasManifestError, AtlasViewport, ensure_no_capture_collision,
	png_path, resolve_screenshot_path, validate_manifest_path, validate_out_dir_within_manifest_dir,
	write_atlas_manifest,
};
use veyyon_desktop_scene::{Appearance, RenderOptions};
use veyyon_test_scratch::scratch_dir;

fn write_stub_png(path: &Path) {
	if let Some(parent) = path.parent() {
		fs::create_dir_all(parent).expect("create stub PNG parent");
	}
	fs::write(path, b"\x89PNG\r\n\x1a\n").expect("write stub PNG");
}

fn assert_no_temp_manifest_files(dir: &Path) {
	let leftover: Vec<String> = fs::read_dir(dir)
		.expect("read manifest dir")
		.flatten()
		.filter_map(|entry| {
			let name = entry.file_name().to_string_lossy().into_owned();
			name.contains(".writing.").then_some(name)
		})
		.collect();
	assert!(leftover.is_empty(), "leftover atomic temp files found: {leftover:?}");
}

#[test]
fn screenshot_paths_require_manifest_directory_and_fail_closed_outside_it() {
	let tree = scratch_dir("atlas-path-containment");
	let run_dir = tree.path().join("run");
	let same_dir_manifest = run_dir.join("desktop-run.json");
	let same_dir_png = png_path(&run_dir, "queue-card/rest");
	write_stub_png(&same_dir_png);

	assert!(validate_out_dir_within_manifest_dir(&same_dir_manifest, &run_dir).is_ok());
	assert_eq!(
		resolve_screenshot_path(&same_dir_manifest, &same_dir_png).expect("same dir relative"),
		"queue-card/rest.png"
	);

	let nested_out = run_dir.join("shots");
	let nested_png = png_path(&nested_out, "queue-card/rest");
	write_stub_png(&nested_png);
	assert!(validate_out_dir_within_manifest_dir(&same_dir_manifest, &nested_out).is_ok());
	assert_eq!(
		resolve_screenshot_path(&same_dir_manifest, &nested_png).expect("nested relative"),
		"shots/queue-card/rest.png"
	);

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

	let sibling_manifest = tree.path().join("manifests").join("desktop-run.json");
	let outside_dir = tree.path().join("shots");
	let outside_png = png_path(&outside_dir, "composer/typing");
	write_stub_png(&outside_png);
	assert!(matches!(
		validate_out_dir_within_manifest_dir(&sibling_manifest, &outside_dir),
		Err(AtlasManifestError::OutputOutsideManifestDir { .. })
	));
	assert!(matches!(
		resolve_screenshot_path(&sibling_manifest, &outside_png),
		Err(AtlasManifestError::ScreenshotOutsideManifestDir { .. })
	));

	let sub_manifest = run_dir.join("sub").join("desktop-run.json");
	assert!(matches!(
		validate_out_dir_within_manifest_dir(&sub_manifest, &run_dir),
		Err(AtlasManifestError::OutputOutsideManifestDir { .. })
	));
	assert!(matches!(
		resolve_screenshot_path(&sub_manifest, &same_dir_png),
		Err(AtlasManifestError::ScreenshotOutsideManifestDir { .. })
	));

	for bad_out in [run_dir.join("..").join("outside"), tree.path().join("run-extra")] {
		assert!(matches!(
			validate_out_dir_within_manifest_dir(&same_dir_manifest, &bad_out),
			Err(AtlasManifestError::OutputOutsideManifestDir { .. })
		));
	}

	#[cfg(windows)]
	{
		let other_drive = if run_dir
			.to_string_lossy()
			.to_ascii_uppercase()
			.starts_with("Z:")
		{
			PathBuf::from(r"Y:\outside-atlas")
		} else {
			PathBuf::from(r"Z:\outside-atlas")
		};
		assert!(matches!(
			validate_out_dir_within_manifest_dir(&same_dir_manifest, &other_drive),
			Err(AtlasManifestError::OutputOutsideManifestDir { .. })
		));
		assert!(matches!(
			resolve_screenshot_path(&same_dir_manifest, &other_drive.join("a.png")),
			Err(AtlasManifestError::ScreenshotOutsideManifestDir { .. })
		));
	}

	for bad_shot in ["/tmp/a.png", "C:/tmp/a.png", r"shots\a.png", "./a.png", "../a.png"] {
		let capture = AtlasCapture {
			view:       "queue-card/rest".to_owned(),
			title:      "Queue Card: Rest".to_owned(),
			screenshot: bad_shot.to_owned(),
			os:         "linux".to_owned(),
			dpi_scale:  1.0,
			theme:      "dark".to_owned(),
			viewport:   AtlasViewport { width: 1180, height: 800 },
		};
		assert!(capture.validate().is_err(), "screenshot {bad_shot:?} must fail validation");
	}
}

#[test]
fn manifest_paths_reject_non_json_names_and_capture_path_collisions() {
	let tree = scratch_dir("atlas-names-and-collisions");
	let out_dir = tree.path().join("out");
	let existing_dir = tree.path().join("existing-dir");
	fs::create_dir_all(&existing_dir).expect("create existing dir");
	let blocker_file = tree.path().join("blocker-file");
	fs::write(&blocker_file, b"not a directory").expect("create blocker file");

	let invalid_manifest_paths = [
		PathBuf::new(),
		PathBuf::from("."),
		PathBuf::from(".."),
		PathBuf::from("dir/"),
		PathBuf::from("dir/."),
		PathBuf::from("bad\0desktop-run.json"),
		existing_dir,
		blocker_file.join("desktop-run.json"),
		blocker_file.join("nested").join("desktop-run.json"),
		out_dir.join("desktop-run"),
		out_dir.join("desktop-run.txt"),
		out_dir.join("desktop-run.JSON"),
		out_dir.join(".json"),
		out_dir.join("..json"),
		out_dir.join("export-manifest.json"),
		png_path(&out_dir, "queue-card/rest"),
	];
	for bad in &invalid_manifest_paths {
		assert!(
			matches!(validate_manifest_path(bad), Err(AtlasManifestError::InvalidManifestPath { .. })),
			"validate_manifest_path must reject {}",
			bad.display()
		);
	}

	let shot = png_path(&out_dir, "queue-card/rest");
	let dot_shot = out_dir
		.join("sub")
		.join("..")
		.join(".")
		.join("queue-card")
		.join("rest.png");
	assert!(matches!(
		ensure_no_capture_collision(&shot, &shot),
		Err(AtlasManifestError::CapturePathCollision { .. })
	));
	assert!(matches!(
		ensure_no_capture_collision(&dot_shot, &shot),
		Err(AtlasManifestError::CapturePathCollision { .. })
	));
	assert!(ensure_no_capture_collision(&out_dir.join("desktop-run.json"), &shot).is_ok());

	#[cfg(unix)]
	{
		use std::os::unix::fs::symlink;
		fs::create_dir_all(&out_dir).expect("create out dir");
		let link_manifest = out_dir.join("desktop-run.json");
		symlink(Path::new("queue-card/rest.png"), &link_manifest).expect("create symlink");
		assert!(matches!(
			resolve_screenshot_path(&link_manifest, &shot),
			Err(AtlasManifestError::CapturePathCollision { .. })
		));
	}
}

#[test]
fn atomic_write_preserves_existing_manifest_on_failure_and_leaves_no_temp_files() {
	let tree = scratch_dir("atlas-atomic-write");
	let out_dir = tree.path().join("out");
	let shot_path = png_path(&out_dir, "queue-card/rest");
	write_stub_png(&shot_path);
	let manifest_path = out_dir.join("desktop-run.json");
	let sentinel = "{\"sentinel\":true}\n";
	fs::write(&manifest_path, sentinel).expect("seed sentinel");

	let options = RenderOptions {
		width: 1180,
		height: 800,
		scale_factor: 1.0,
		appearance: Appearance::Dark,
		..RenderOptions::default()
	};
	let valid_capture =
		AtlasCapture::for_scene("queue-card/rest", &shot_path, &manifest_path, &options, "dark")
			.expect("valid capture");
	let manifest = AtlasManifest::new(vec![valid_capture.clone()]).expect("valid manifest");

	let invalid_manifest = AtlasManifest { captures: Vec::new() };
	assert!(matches!(
		write_atlas_manifest(&invalid_manifest, &manifest_path),
		Err(AtlasManifestError::EmptyCaptures)
	));
	assert_eq!(fs::read_to_string(&manifest_path).expect("read sentinel"), sentinel);
	assert_no_temp_manifest_files(&out_dir);

	write_atlas_manifest(&manifest, &manifest_path).expect("atomic overwrite succeeds");
	assert_ne!(fs::read_to_string(&manifest_path).expect("read overwritten"), sentinel);
	assert_no_temp_manifest_files(&out_dir);

	assert!(matches!(
		AtlasManifest::new(vec![valid_capture.clone(), valid_capture]),
		Err(AtlasManifestError::DuplicateCapture { .. })
	));
	assert!(matches!(
		AtlasCapture::for_scene_with_os(
			"queue-card/rest",
			&shot_path,
			&manifest_path,
			&options,
			"dark theme",
			"linux",
		),
		Err(AtlasManifestError::InvalidMetadata { field: "theme", .. })
	));
	assert!(matches!(
		AtlasCapture::for_scene_with_os(
			"queue-card/rest",
			&shot_path,
			&manifest_path,
			&options,
			"dark",
			"linux/x64",
		),
		Err(AtlasManifestError::InvalidMetadata { field: "os", .. })
	));
	for bad_scale in [0.0_f32, -1.0, f32::NAN, f32::INFINITY] {
		let bad_opts = RenderOptions { scale_factor: bad_scale, ..options };
		assert!(matches!(
			AtlasCapture::for_scene("queue-card/rest", &shot_path, &manifest_path, &bad_opts, "dark"),
			Err(AtlasManifestError::InvalidDpiScale { .. })
		));
	}
	assert!(matches!(
		resolve_screenshot_path(&manifest_path, &out_dir.join("queue-card").join("rest.txt")),
		Err(AtlasManifestError::InvalidScreenshotPath { .. })
	));

	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt as _;
		let ro_dir = tree.path().join("readonly-dir");
		fs::create_dir_all(&ro_dir).expect("create ro dir");
		let ro_manifest = ro_dir.join("desktop-run.json");
		fs::write(&ro_manifest, sentinel).expect("seed ro sentinel");
		fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o555)).expect("chmod 555");
		let os_enforces = fs::write(ro_dir.join("probe.tmp"), b"x").is_err();
		if os_enforces {
			assert!(matches!(
				write_atlas_manifest(&manifest, &ro_manifest),
				Err(AtlasManifestError::Write { .. })
			));
			assert_eq!(fs::read_to_string(&ro_manifest).expect("read sentinel"), sentinel);
			assert_no_temp_manifest_files(&ro_dir);
		}
		fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o755)).expect("restore 755");
	}
	#[cfg(windows)]
	{
		let ro_manifest = tree.path().join("desktop-run.json");
		fs::write(&ro_manifest, sentinel).expect("seed ro sentinel");
		let mut perms = fs::metadata(&ro_manifest).expect("metadata").permissions();
		perms.set_readonly(true);
		fs::set_permissions(&ro_manifest, perms).expect("set readonly");
		let err = write_atlas_manifest(&manifest, &ro_manifest)
			.expect_err("read-only target must fail closed on Windows");
		assert!(matches!(err, AtlasManifestError::Write { .. }));
		assert_eq!(fs::read_to_string(&ro_manifest).expect("read sentinel"), sentinel);
		assert_no_temp_manifest_files(tree.path());
		let mut writable = fs::metadata(&ro_manifest).expect("metadata").permissions();
		#[allow(
			clippy::permissions_set_readonly_false,
			reason = "restoring temp file permissions for cleanup"
		)]
		writable.set_readonly(false);
		fs::set_permissions(&ro_manifest, writable).expect("restore writable");
	}
}

#[cfg(unix)]
#[test]
fn unix_symlink_parent_traversal_cannot_escape_manifest_dir() {
	use std::os::unix::fs::symlink;

	let tree = scratch_dir("atlas-unix-symlink-parent");
	let w_dir = tree.path().join("w");
	let w_run = w_dir.join("run");
	let srv_checkout = tree.path().join("srv").join("checkout");
	let repo = srv_checkout.join("repo");
	fs::create_dir_all(&w_run).expect("create /w/run");
	fs::create_dir_all(&repo).expect("create /srv/checkout/repo");

	let alias = w_dir.join("alias");
	symlink(repo, &alias).expect("symlink /w/alias -> /srv/checkout/repo");

	let manifest = w_run.join("desktop-run.json");
	let escaped_out = alias.join("..").join("run").join("shots");
	assert!(matches!(
		validate_out_dir_within_manifest_dir(&manifest, &escaped_out),
		Err(AtlasManifestError::OutputOutsideManifestDir { .. })
	));
	assert!(matches!(
		resolve_screenshot_path(&manifest, &png_path(&escaped_out, "queue-card/rest")),
		Err(AtlasManifestError::ScreenshotOutsideManifestDir { .. })
	));

	let alias_manifest = alias.join("..").join("run").join("desktop-run.json");
	let w_shots = w_run.join("shots");
	assert!(matches!(
		validate_out_dir_within_manifest_dir(&alias_manifest, &w_shots),
		Err(AtlasManifestError::OutputOutsideManifestDir { .. })
	));
	assert!(matches!(
		resolve_screenshot_path(&alias_manifest, &png_path(&w_shots, "queue-card/rest")),
		Err(AtlasManifestError::ScreenshotOutsideManifestDir { .. })
	));

	let srv_shots = srv_checkout.join("run").join("shots");
	assert!(validate_out_dir_within_manifest_dir(&alias_manifest, &srv_shots).is_ok());
	assert_eq!(
		resolve_screenshot_path(&alias_manifest, &png_path(&srv_shots, "queue-card/rest"))
			.expect("same physical parent resolves relative path"),
		"shots/queue-card/rest.png"
	);

	let rel_alias = w_dir.join("rel-alias");
	symlink(Path::new("../srv/checkout/repo"), &rel_alias).expect("create relative symlink");
	let rel_escaped_out = rel_alias.join("..").join("run").join("shots");
	assert!(matches!(
		validate_out_dir_within_manifest_dir(&manifest, &rel_escaped_out),
		Err(AtlasManifestError::OutputOutsideManifestDir { .. })
	));
}
