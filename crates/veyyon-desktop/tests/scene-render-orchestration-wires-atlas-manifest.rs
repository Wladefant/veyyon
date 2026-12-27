//! WHY THIS SUITE EXISTS:
//! Mutation-gated tests for the renderer-free orchestration helper
//! (`render_with_backend`) called directly by `scene::render`.
//!
//! THE CLASS THIS CLOSES:
//! - Regressions in `scene/mod.rs` wiring where deleting per-scene capture
//!   push, contact-sheet capture push, up-front path/collision validation, or
//!   the final atomic manifest write would silently pass offline tests.
//! - Starting a headless GPU session before manifest path, `--out` containment,
//!   option metadata, or capture path collision checks complete.

use std::{
	collections::BTreeSet,
	error::Error,
	fs,
	path::{Path, PathBuf},
};

use veyyon_desktop::{
	AssetPaths, StartupBundle,
	cli::{AppearanceArg, FrameArgs, RenderCommand, SceneCommand},
	load_startup_bundle,
	scene::{
		AtlasManifest, AtlasViewport, RenderBackend, RenderSession, SceneOutput, WrittenSheet,
		current_os, matching, png_path, render_with_backend, run_scene,
	},
};
use veyyon_desktop_scene::{RenderOptions, Scene, SceneRegistry};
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

fn render_cmd(
	pattern: &str,
	out: PathBuf,
	atlas_manifest: Option<PathBuf>,
	contact_sheet: bool,
) -> RenderCommand {
	RenderCommand {
		pattern: pattern.to_owned(),
		frame: FrameArgs {
			width:      1280,
			height:     720,
			scale:      2.0,
			appearance: AppearanceArg::Light,
		},
		contact_sheet,
		columns: 3,
		out,
		atlas_manifest,
	}
}

struct StubBackend {
	unreachable:    BTreeSet<String>,
	sheet_pages:    usize,
	session_opened: usize,
	written_pngs:   Vec<PathBuf>,
}

impl StubBackend {
	fn new(unreachable: impl IntoIterator<Item = String>, sheet_pages: usize) -> Self {
		Self {
			unreachable: unreachable.into_iter().collect(),
			sheet_pages,
			session_opened: 0,
			written_pngs: Vec::new(),
		}
	}
}

struct StubSession<'a> {
	backend: &'a mut StubBackend,
}

impl RenderSession for StubSession<'_> {
	type Cell = String;

	fn render_scene(&mut self, scene: &Scene) -> Result<SceneOutput<Self::Cell>, Box<dyn Error>> {
		if self.backend.unreachable.contains(&scene.name) {
			return Ok(SceneOutput::Unreachable("stub unreachable".to_owned()));
		}
		Ok(SceneOutput::Rendered(scene.name.clone()))
	}

	fn write_scene_png(&mut self, _cell: &Self::Cell, path: &Path) -> Result<(), Box<dyn Error>> {
		write_stub_png(path);
		self.backend.written_pngs.push(path.to_path_buf());
		Ok(())
	}
}

impl RenderBackend for StubBackend {
	type Cell = String;

	fn run_session<F>(
		&mut self,
		_options: &RenderOptions,
		mut run_loop: F,
	) -> Result<(), Box<dyn Error>>
	where
		F: FnMut(&mut dyn RenderSession<Cell = Self::Cell>) -> Result<(), Box<dyn Error>>,
	{
		self.session_opened += 1;
		let mut session = StubSession { backend: self };
		run_loop(&mut session)
	}

	fn write_sheets(
		&mut self,
		cells: Vec<Self::Cell>,
		command: &RenderCommand,
	) -> Result<Vec<WrittenSheet>, Box<dyn Error>> {
		assert!(!cells.is_empty(), "write_sheets requires rendered cells");
		let pages = self.sheet_pages.max(1);
		let mut sheets = Vec::with_capacity(pages);
		for index in 0..pages {
			let (view, title, file) = if pages > 1 {
				let page_no = index + 1;
				(
					format!("contact-sheet-{page_no:02}"),
					format!("Contact Sheet {page_no:02}"),
					format!("contact-sheet-{page_no:02}.png"),
				)
			} else {
				("contact-sheet".to_owned(), "Contact Sheet".to_owned(), "contact-sheet.png".to_owned())
			};
			let path = command.out.join(file);
			write_stub_png(&path);
			self.written_pngs.push(path.clone());
			sheets.push(WrittenSheet { view, title, path, viewport: AtlasViewport::new(2400, 1600)? });
		}
		Ok(sheets)
	}
}

#[test]
fn render_with_backend_wires_per_scene_and_contact_sheet_manifest_emission() {
	let tree = scratch_dir("atlas-orchestration");
	let registry = SceneRegistry::new();
	let matched = matching(&registry, "whole-window/*").expect("whole-window scenes exist");
	let skipped = matched[0].name.clone();

	// Per-scene mode: atomically overwrites sentinel, skips unreachable scene,
	// and records every rendered scene PNG in `desktop-run.json`.
	let per_scene_dir = tree.path().join("per-scene");
	let per_scene_out = per_scene_dir.join("shots");
	let per_scene_manifest = per_scene_dir.join("desktop-run.json");
	fs::create_dir_all(&per_scene_dir).expect("create per-scene dir");
	fs::write(&per_scene_manifest, "{\"sentinel\":true}\n").expect("seed sentinel");

	let cmd = render_cmd("whole-window/*", per_scene_out, Some(per_scene_manifest.clone()), false);
	let mut backend = StubBackend::new([skipped.clone()], 1);
	render_with_backend(&registry, &cmd, "light", &mut backend).expect("per-scene run succeeds");
	assert_eq!(backend.session_opened, 1);
	assert_eq!(backend.written_pngs.len(), matched.len() - 1);
	assert_no_temp_manifest_files(&per_scene_dir);

	let parsed: AtlasManifest =
		serde_json::from_str(&fs::read_to_string(&per_scene_manifest).expect("read manifest"))
			.expect("parse per-scene manifest");
	assert_eq!(parsed.captures.len(), matched.len() - 1);
	assert!(parsed.captures.iter().all(|c| c.view != skipped));
	assert!(
		parsed.captures[0]
			.screenshot
			.starts_with("shots/whole-window/")
	);
	assert_eq!(parsed.captures[0].os, current_os());
	assert_eq!(parsed.captures[0].theme, "light");
	assert_eq!(parsed.captures[0].dpi_scale, 2.0);
	assert_eq!(parsed.captures[0].viewport, AtlasViewport { width: 1280, height: 720 });

	// Contact-sheet mode (paged): records every emitted sheet capture.
	let sheet_dir = tree.path().join("sheets");
	let sheet_manifest = sheet_dir.join("desktop-run.json");
	let sheet_cmd =
		render_cmd("whole-window/*", sheet_dir.clone(), Some(sheet_manifest.clone()), true);
	let mut sheet_backend = StubBackend::new(std::iter::empty(), 2);
	render_with_backend(&registry, &sheet_cmd, "dark", &mut sheet_backend)
		.expect("contact-sheet run succeeds");
	assert_no_temp_manifest_files(&sheet_dir);

	let sheet_parsed: AtlasManifest =
		serde_json::from_str(&fs::read_to_string(&sheet_manifest).expect("read sheet manifest"))
			.expect("parse sheet manifest");
	assert_eq!(sheet_parsed.captures.len(), 2);
	assert_eq!(sheet_parsed.captures[0].view, "contact-sheet-01");
	assert_eq!(sheet_parsed.captures[0].screenshot, "contact-sheet-01.png");
	assert_eq!(sheet_parsed.captures[1].view, "contact-sheet-02");
	assert_eq!(sheet_parsed.captures[1].screenshot, "contact-sheet-02.png");

	// Opt-out (`atlas_manifest: None`) writes PNGs and no manifest file.
	let opt_out_dir = tree.path().join("opt-out");
	let opt_out_cmd = render_cmd(&matched[0].name, opt_out_dir.clone(), None, false);
	let mut opt_out_backend = StubBackend::new(std::iter::empty(), 1);
	render_with_backend(&registry, &opt_out_cmd, "dark", &mut opt_out_backend)
		.expect("opt-out run succeeds");
	assert_eq!(opt_out_backend.written_pngs.len(), 1);
	assert!(!opt_out_dir.join("desktop-run.json").exists());

	// All-unreachable fails closed and writes no manifest.
	let empty_dir = tree.path().join("all-unreachable");
	let empty_manifest = empty_dir.join("desktop-run.json");
	let empty_cmd = render_cmd(&matched[0].name, empty_dir, Some(empty_manifest.clone()), false);
	let mut empty_backend = StubBackend::new([matched[0].name.clone()], 1);
	assert!(render_with_backend(&registry, &empty_cmd, "dark", &mut empty_backend).is_err());
	assert!(!empty_manifest.exists());
}

#[test]
fn upfront_validation_blocks_render_session_and_run_scene_before_gpu() {
	let tree = scratch_dir("atlas-upfront-fail-closed");
	let registry = SceneRegistry::new();
	let out_dir = tree.path().join("shots");
	let sibling_manifest = tree.path().join("manifests").join("desktop-run.json");

	let failing_cmds = [
		render_cmd("queue-card/rest", out_dir.clone(), Some(out_dir.join("manifest.txt")), false),
		render_cmd(
			"queue-card/rest",
			out_dir.clone(),
			Some(png_path(&out_dir, "queue-card/rest")),
			false,
		),
		render_cmd(
			"queue-card/rest",
			out_dir.clone(),
			Some(out_dir.join("export-manifest.json")),
			false,
		),
		render_cmd("queue-card/rest", out_dir.clone(), Some(sibling_manifest.clone()), false),
		RenderCommand {
			frame: FrameArgs {
				width:      1180,
				height:     800,
				scale:      0.0,
				appearance: AppearanceArg::Dark,
			},
			..render_cmd(
				"queue-card/rest",
				out_dir.clone(),
				Some(out_dir.join("desktop-run.json")),
				false,
			)
		},
	];
	for cmd in failing_cmds {
		let mut backend = StubBackend::new(std::iter::empty(), 1);
		assert!(render_with_backend(&registry, &cmd, "dark", &mut backend).is_err());
		assert_eq!(backend.session_opened, 0, "must fail closed before opening session");
		assert!(backend.written_pngs.is_empty(), "must not write PNGs on failed validation");
	}
	#[cfg(unix)]
	{
		use std::os::unix::fs::symlink;
		let link_dir = tree.path().join("symlink-collision");
		fs::create_dir_all(&link_dir).expect("create symlink dir");
		let link_manifest = link_dir.join("desktop-run.json");
		symlink(Path::new("queue-card/rest.png"), &link_manifest).expect("create symlink");
		let cmd = render_cmd("queue-card/rest", link_dir, Some(link_manifest), false);
		let mut backend = StubBackend::new(std::iter::empty(), 1);
		assert!(render_with_backend(&registry, &cmd, "dark", &mut backend).is_err());
		assert_eq!(backend.session_opened, 0, "symlink collision must fail before opening session");
		assert!(backend.written_pngs.is_empty());
	}
	#[cfg(windows)]
	{
		let other_drive = if out_dir
			.to_string_lossy()
			.to_ascii_uppercase()
			.starts_with("Z:")
		{
			PathBuf::from(r"Y:\outside-atlas")
		} else {
			PathBuf::from(r"Z:\outside-atlas")
		};
		let cmd = render_cmd(
			"queue-card/rest",
			other_drive,
			Some(tree.path().join("desktop-run.json")),
			false,
		);
		let mut backend = StubBackend::new(std::iter::empty(), 1);
		assert!(render_with_backend(&registry, &cmd, "dark", &mut backend).is_err());
		assert_eq!(backend.session_opened, 0, "cross-drive --out must fail before opening session");
		assert!(backend.written_pngs.is_empty());
	}
	assert!(!out_dir.exists(), "failed up-front validation must not create output dir");

	let bundle = startup_assets();
	for bad in [PathBuf::new(), out_dir.join("manifest.png"), sibling_manifest] {
		let exit_code = run_scene(
			&bundle,
			SceneCommand::Render(render_cmd("queue-card/rest", out_dir.clone(), Some(bad), false)),
		);
		assert_ne!(exit_code, 0, "run_scene must exit non-zero before opening any GPU window");
	}
}

#[test]
fn symlinked_scene_folder_fails_closed_before_opening_session_or_writing_outside() {
	let is_empty = |dir: &Path| fs::read_dir(dir).expect("read dir").next().is_none();
	let tree = scratch_dir("atlas-symlinked-scene-folder");
	let registry = SceneRegistry::new();
	let run_dir = tree.path().join("run");
	let shots = run_dir.join("shots");
	let outside = tree.path().join("outside");
	fs::create_dir_all(&shots).expect("create shots dir");
	fs::create_dir_all(&outside).expect("create outside dir");

	let scene_link = shots.join("queue-card");
	#[cfg(unix)]
	std::os::unix::fs::symlink(&outside, scene_link).expect("symlink shots/queue-card -> outside");
	#[cfg(windows)]
	{
		let out = std::process::Command::new("cmd")
			.args(["/C", "mklink", "/J"])
			.arg(scene_link)
			.arg(&outside)
			.output()
			.expect("invoke mklink /J");
		assert!(out.status.success(), "mklink /J failed: {}", String::from_utf8_lossy(&out.stderr));
	}

	let manifest = run_dir.join("desktop-run.json");
	let cmd = render_cmd("queue-card/*", run_dir.join("shots"), Some(manifest.clone()), false);
	let mut backend = StubBackend::new(std::iter::empty(), 1);
	assert!(render_with_backend(&registry, &cmd, "dark", &mut backend).is_err());
	assert_eq!(backend.session_opened, 0, "linked scene folder must fail before opening session");
	assert!(backend.written_pngs.is_empty(), "linked scene folder must write no PNGs");
	assert!(is_empty(&outside), "zero files may be written into outside target");
	assert!(!manifest.exists(), "manifest must not be created on rejected scene folder");

	#[cfg(unix)]
	{
		use std::os::unix::fs::symlink;

		symlink(outside.join("sheet.png"), shots.join("contact-sheet.png"))
			.expect("symlink contact-sheet.png -> outside/sheet.png");
		let sheet_cmd = render_cmd("queue-card/rest", shots, Some(manifest), true);
		let mut sheet_backend = StubBackend::new(std::iter::empty(), 1);
		assert!(render_with_backend(&registry, &sheet_cmd, "dark", &mut sheet_backend).is_err());
		assert_eq!(sheet_backend.session_opened, 0);
		assert!(is_empty(&outside));

		let w_dir = tree.path().join("w");
		let w_run = w_dir.join("run");
		let srv_checkout = tree.path().join("srv").join("checkout");
		let repo = srv_checkout.join("repo");
		fs::create_dir_all(&w_run).expect("create w/run");
		fs::create_dir_all(&repo).expect("create srv/checkout/repo");
		let alias = w_dir.join("alias");
		symlink(repo, &alias).expect("symlink alias -> repo");
		let alias_cmd = render_cmd(
			"queue-card/rest",
			alias.join("..").join("run").join("shots"),
			Some(w_run.join("desktop-run.json")),
			false,
		);
		let mut alias_backend = StubBackend::new(std::iter::empty(), 1);
		assert!(render_with_backend(&registry, &alias_cmd, "dark", &mut alias_backend).is_err());
		assert_eq!(alias_backend.session_opened, 0);
		assert!(!srv_checkout.join("run").exists());
	}
}
