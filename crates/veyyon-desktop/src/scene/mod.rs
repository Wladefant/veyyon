//! The headless half of the iteration engine (§9.4–9.7).
//!
//! `build` turns a scene name into the protocol state it shows, `render`
//! rasterises it with the window's tokens, `sweep` materialises k candidate
//! token sets, and this module runs the subcommands over them, printing one
//! line of measurements per frame so a judgement is made on numbers beside
//! the image rather than on the image alone.

pub mod atlas;
pub mod build;
pub mod render;
pub mod seed;
pub mod sweep;

use std::path::{Path, PathBuf};

use veyyon_desktop_scene::{
	Captured, MetricReport, RenderOptions, SceneRegistry, SheetCell, SheetGrid, SurfaceClass,
	headless_context, measure, page, text_sizes, tile, write_png,
};
use veyyon_desktop_tokens::{Theme, TokenError, Tokens, dump_to_dir};

pub use self::{
	atlas::{
		AtlasCapture, AtlasManifest, AtlasManifestError, AtlasViewport, RenderBackend, RenderSession,
		SceneOutput, WrittenSheet, current_os, ensure_no_capture_collision, render_with_backend,
		resolve_screenshot_path, title_for_scene, validate_manifest_path,
		validate_out_dir_within_manifest_dir, write_atlas_manifest,
	},
	build::{SceneBuildError, SceneRoot, build},
	render::{Assets, Rendered, SceneRenderError, SceneWindow, matching},
	seed::{Built, SCENE_CLOCK_MS, Seed},
	sweep::{SweepError, TokenKey, candidates, materialise},
};
use crate::{
	StartupBundle,
	cli::{FrameArgs, RenderCommand, SceneCommand, SweepCommand, TokensCommand},
};

/// The process exit code of a subcommand.
const OK: i32 = 0;
const FAILED: i32 = 1;

impl FrameArgs {
	pub(crate) fn options(&self) -> RenderOptions {
		RenderOptions {
			width: self.width,
			height: self.height,
			scale_factor: self.scale,
			appearance: self.appearance.into(),
			..RenderOptions::default()
		}
	}

	/// The bundled theme of the requested appearance.
	fn theme(&self, bundle: &StartupBundle) -> Result<Theme, TokenError> {
		let appearance: veyyon_desktop_scene::Appearance = self.appearance.into();
		bundle
			.theme_of(appearance.as_str())
			.cloned()
			.ok_or_else(|| TokenError::UnknownAppearance {
				appearance: appearance.as_str().to_string(),
				known:      bundle
					.themes
					.iter()
					.map(|theme| theme.appearance.as_str())
					.collect::<Vec<&str>>()
					.join(", "),
			})
	}
}

/// `scene list` and `scene render`.
pub fn run_scene(bundle: &StartupBundle, command: SceneCommand) -> i32 {
	let registry = SceneRegistry::new();
	match command {
		SceneCommand::List { pattern } => list(&registry, &pattern),
		SceneCommand::Render(command) => report(render(bundle, &registry, &command)),
	}
}

/// `sweep`.
pub fn run_sweep(bundle: &StartupBundle, command: SweepCommand) -> i32 {
	report(sweep(bundle, &SceneRegistry::new(), &command))
}

/// `tokens dump`.
pub fn run_tokens(bundle: &StartupBundle, command: TokensCommand) -> i32 {
	let TokensCommand::Dump { out } = command;
	match dump_to_dir(&bundle.tokens, &out) {
		Ok(()) => {
			println!("wrote the live token set under {}", out.display());
			OK
		},
		Err(error) => {
			eprintln!("tokens dump failed: {error}");
			FAILED
		},
	}
}

fn report(result: Result<(), Box<dyn std::error::Error>>) -> i32 {
	match result {
		Ok(()) => OK,
		Err(error) => {
			eprintln!("{error}");
			FAILED
		},
	}
}

/// Prints every scene a pattern names, marking the ones nothing in the
/// protocol can produce.
fn list(registry: &SceneRegistry, pattern: &str) -> i32 {
	let scenes = registry.find_glob(pattern);
	if scenes.is_empty() {
		eprintln!("no scene matches {pattern}");
		return FAILED;
	}
	for scene in scenes {
		match build(scene) {
			Ok(_) => println!("{}", scene.name),
			Err(SceneBuildError::Unreachable { reason, .. }) => {
				println!("{}\tunreachable: {reason}", scene.name);
			},
			Err(error) => println!("{}\terror: {error}", scene.name),
		}
	}
	OK
}

/// One rendered scene, labelled and measured.
///
/// The measurement reads all three channels the capture carries. Measuring the
/// quad tree alone reports no text size and no interactive density, because a
/// recovered tree carries neither, and counts gaps that span prose.
fn cell(
	name: &str,
	captured: Captured,
	assets: &Assets<'_>,
) -> Result<SheetCell, SceneRenderError> {
	let measured = measure(&captured, assets.ground()?);
	let report = MetricReport::new(measured, SurfaceClass::WholeWindow, &assets.tokens.ceilings);
	println!(
		"{name}\t{}x{}@{}\t{report}",
		captured.frame.width(),
		captured.frame.height(),
		captured.frame.scale_factor(),
	);
	for breach in report.verdict.breaches() {
		println!(
			"\t{}: {} over the {} ceiling{}",
			breach.metric,
			breach.actual,
			breach.ceiling,
			if breach.metric == "distinct_text_sizes" {
				let mut sizes = text_sizes(&captured);
				sizes.dedup_by(|a, b| (*a - *b).abs() <= 0.1);
				format!(": {sizes:?}")
			} else {
				String::new()
			}
		);
	}
	Ok(SheetCell::new(name, captured.frame).with_metrics(measured.metrics))
}

fn render(
	bundle: &StartupBundle,
	registry: &SceneRegistry,
	command: &RenderCommand,
) -> Result<(), Box<dyn std::error::Error>> {
	let theme = command.frame.theme(bundle)?;
	let assets = Assets {
		tokens:       &bundle.tokens,
		theme:        &theme,
		surface_path: &bundle.surface_path,
	};
	let mut backend = HeadlessRenderBackend { assets: &assets, cx: None };
	render_with_backend(registry, command, &theme.appearance, &mut backend)
}

struct HeadlessRenderBackend<'a> {
	assets: &'a Assets<'a>,
	cx:     Option<veyyon_desktop_scene::Headless>,
}

struct HeadlessRenderSession<'a, 'cx> {
	assets: &'a Assets<'a>,
	window: SceneWindow<'cx>,
}

impl RenderSession for HeadlessRenderSession<'_, '_> {
	type Cell = SheetCell;

	fn render_scene(
		&mut self,
		scene: &veyyon_desktop_scene::Scene,
	) -> Result<SceneOutput<Self::Cell>, Box<dyn std::error::Error>> {
		let Rendered { captured, unprojected } = match self.window.render(self.assets, scene) {
			Ok(rendered) => rendered,
			Err(SceneRenderError::Build(SceneBuildError::Unreachable { reason, .. })) => {
				return Ok(SceneOutput::Unreachable(reason));
			},
			Err(error) => return Err(error.into()),
		};
		for id in unprojected {
			eprintln!("{}\tread an availability no projection set: {id:?}", scene.name);
		}
		Ok(SceneOutput::Rendered(cell(&scene.name, captured, self.assets)?))
	}

	fn write_scene_png(
		&mut self,
		cell: &Self::Cell,
		path: &Path,
	) -> Result<(), Box<dyn std::error::Error>> {
		write_png(&cell.frame, path)?;
		Ok(())
	}
}

impl RenderBackend for HeadlessRenderBackend<'_> {
	type Cell = SheetCell;

	fn run_session<F>(
		&mut self,
		options: &RenderOptions,
		mut run_loop: F,
	) -> Result<(), Box<dyn std::error::Error>>
	where
		F: FnMut(&mut dyn RenderSession<Cell = Self::Cell>) -> Result<(), Box<dyn std::error::Error>>,
	{
		self.cx = None;
		let cx = self.cx.insert(headless_context()?);
		let window = SceneWindow::open(cx, options)?;
		let mut session = HeadlessRenderSession { assets: self.assets, window };
		let result = run_loop(&mut session);
		drop(session);
		result
	}

	fn write_sheets(
		&mut self,
		cells: Vec<Self::Cell>,
		command: &RenderCommand,
	) -> Result<Vec<WrittenSheet>, Box<dyn std::error::Error>> {
		let cx = self
			.cx
			.as_mut()
			.expect("headless context is opened before writing contact sheets");
		write_sheets(cx, cells, command)
	}
}

/// Writes the sheet set the cells need.
///
/// One sheet holds the whole catalogue only while it fits inside the renderer's
/// texture and readback limits; past that the set is paged, and each page is
/// numbered so the file names sort in scene order.
fn write_sheets(
	cx: &mut veyyon_gpui::HeadlessAppContext,
	cells: Vec<SheetCell>,
	command: &RenderCommand,
) -> Result<Vec<WrittenSheet>, Box<dyn std::error::Error>> {
	let grid = SheetGrid::new(command.columns);
	let options = command.frame.options();
	let pages = page(cells, grid, options.scale_factor);
	let paged = pages.len() > 1;
	let mut written = Vec::with_capacity(pages.len());
	for (index, cells) in pages.into_iter().enumerate() {
		let count = cells.len();
		let sheet = tile(cx, cells, grid, options.scale_factor)?;
		let (view, title, name) = if paged {
			let page_no = index + 1;
			(
				format!("contact-sheet-{page_no:02}"),
				format!("Contact Sheet {page_no:02}"),
				format!("contact-sheet-{page_no:02}.png"),
			)
		} else {
			("contact-sheet".to_owned(), "Contact Sheet".to_owned(), "contact-sheet.png".to_owned())
		};
		let path = command.out.join(name);
		write_png(&sheet, &path)?;
		println!("{count} cells -> {}", path.display());
		let viewport = AtlasViewport::new(
			sheet.logical_width().round().max(1.0) as u32,
			sheet.logical_height().round().max(1.0) as u32,
		)?;
		written.push(WrittenSheet { view, title, path, viewport });
	}
	Ok(written)
}

/// `out/<surface>/<state>.png`.
#[must_use]
pub fn png_path(out: &Path, scene_name: &str) -> PathBuf {
	let mut path = out.to_path_buf();
	for part in scene_name.split('/') {
		path.push(part);
	}
	path.set_extension("png");
	path
}

fn sweep(
	bundle: &StartupBundle,
	registry: &SceneRegistry,
	command: &SweepCommand,
) -> Result<(), Box<dyn std::error::Error>> {
	let key = TokenKey::parse(&command.token)?;
	let values = if command.values.is_empty() {
		let (Some(from), Some(to)) = (&command.from, &command.to) else {
			return Err(SweepError::Range { from: String::new(), to: String::new() }.into());
		};
		candidates(from, to, command.steps)?
	} else {
		command.values.clone()
	};
	let scenes = matching(registry, &command.scene)?;
	let theme = command.frame.theme(bundle)?;
	let options = command.frame.options();
	let mut cx = headless_context()?;
	let mut cells = Vec::with_capacity(values.len() * scenes.len());
	let mut window = SceneWindow::open(&mut cx, &options)?;
	for (index, value) in values.iter().enumerate() {
		let dir = command.work_dir.join(format!("{index:02}"));
		let tokens: Tokens = materialise(&bundle.paths.tokens_dir, &dir, &key, value)?;
		let assets =
			Assets { tokens: &tokens, theme: &theme, surface_path: &bundle.surface_path };
		for scene in &scenes {
			let label = format!("{} @ {}={value}", scene.name, key.key);
			let Rendered { captured, .. } = window.render(&assets, scene)?;
			cells.push(cell(&label, captured, &assets)?);
		}
	}
	drop(window);
	let sheet = tile(&mut cx, cells, SheetGrid::new(command.columns), options.scale_factor)?;
	write_png(&sheet, &command.out)?;
	println!("{} candidates x {} scenes -> {}", values.len(), scenes.len(), command.out.display());
	Ok(())
}
