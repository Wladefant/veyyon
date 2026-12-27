//! Renderer-free scene render orchestration and Atlas manifest recording.
//!
//! [`render_with_backend`] owns the entire validation, per-scene capture
//! collection, contact-sheet capture collection, and atomic manifest write flow
//! called by `scene::render`, decoupled from GPUI rasterization so tests can
//! verify every branch directly without a GPU.

use std::{
	error::Error,
	path::{Path, PathBuf},
};

use veyyon_desktop_scene::{RenderOptions, Scene, SceneRegistry};

use super::{
	AtlasCapture, AtlasManifest, AtlasManifestError, AtlasViewport, ensure_no_capture_collision,
	resolve_screenshot_path, validate_dpi_scale, validate_manifest_path, validate_metadata_token,
	validate_out_dir_within_manifest_dir, write_atlas_manifest,
};
use crate::{
	cli::RenderCommand,
	scene::{SceneRenderError, matching, png_path},
};

/// Metadata for one written contact-sheet PNG page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenSheet {
	pub view:     String,
	pub title:    String,
	pub path:     PathBuf,
	pub viewport: AtlasViewport,
}

/// Result of attempting to render one scene in a [`RenderSession`].
#[derive(Debug)]
pub enum SceneOutput<Cell> {
	Rendered(Cell),
	Unreachable(String),
}

/// Active per-scene rendering handle scoped to one backend session.
pub trait RenderSession {
	type Cell;

	/// Renders one matched scene.
	fn render_scene(&mut self, scene: &Scene) -> Result<SceneOutput<Self::Cell>, Box<dyn Error>>;

	/// Writes one rendered scene cell as a PNG at `path`.
	fn write_scene_png(&mut self, cell: &Self::Cell, path: &Path) -> Result<(), Box<dyn Error>>;
}

/// Rasterization and sheet-tiling backend driven by [`render_with_backend`].
pub trait RenderBackend {
	type Cell;

	/// Opens the rendering session after up-front validation succeeds, runs
	/// `run_loop` over it, and releases the session before returning.
	fn run_session<F>(&mut self, options: &RenderOptions, run_loop: F) -> Result<(), Box<dyn Error>>
	where
		F: FnMut(&mut dyn RenderSession<Cell = Self::Cell>) -> Result<(), Box<dyn Error>>;

	/// Tiles and writes contact-sheet pages for all rendered cells.
	fn write_sheets(
		&mut self,
		cells: Vec<Self::Cell>,
		command: &RenderCommand,
	) -> Result<Vec<WrittenSheet>, Box<dyn Error>>;
}

/// Orchestrates headless scene rendering and optional `desktop-run.json`
/// manifest emission against `backend`.
///
/// Validates manifest path, `--out` containment, frame metadata, and planned
/// capture path collisions before opening the backend session so invalid runs
/// fail closed without starting a renderer or writing partial outputs.
pub fn render_with_backend<B: RenderBackend>(
	registry: &SceneRegistry,
	command: &RenderCommand,
	theme_appearance: &str,
	backend: &mut B,
) -> Result<(), Box<dyn Error>> {
	let options = command.frame.options();
	if let Some(manifest_path) = &command.atlas_manifest {
		validate_manifest_path(manifest_path)?;
		validate_out_dir_within_manifest_dir(manifest_path, &command.out)?;
		let _ = AtlasViewport::from_options(&options)?;
		validate_dpi_scale(options.scale_factor)?;
		validate_metadata_token("theme", theme_appearance)?;
	}

	let scenes = matching(registry, &command.pattern)?;
	if let Some(manifest_path) = &command.atlas_manifest {
		validate_planned_capture_paths(manifest_path, &command.out, command.contact_sheet, &scenes)?;
	}

	let mut cells = Vec::with_capacity(scenes.len());
	let mut captures = Vec::new();
	let mut rendered = 0usize;

	backend.run_session(&options, |session| {
		for scene in &scenes {
			let cell = match session.render_scene(scene)? {
				SceneOutput::Rendered(cell) => cell,
				SceneOutput::Unreachable(reason) => {
					println!("{}\tskipped, unreachable: {reason}", scene.name);
					continue;
				},
			};
			rendered += 1;
			if command.contact_sheet {
				cells.push(cell);
			} else {
				let path = png_path(&command.out, &scene.name);
				session.write_scene_png(&cell, &path)?;
				println!("\t-> {}", path.display());
				if let Some(manifest_path) = &command.atlas_manifest {
					captures.push(AtlasCapture::for_scene(
						&scene.name,
						&path,
						manifest_path,
						&options,
						theme_appearance,
					)?);
				}
			}
		}
		if rendered == 0 {
			return Err(SceneRenderError::NoMatch(command.pattern.clone()).into());
		}
		Ok(())
	})?;

	if command.contact_sheet {
		let sheets = backend.write_sheets(cells, command)?;
		if let Some(manifest_path) = &command.atlas_manifest {
			for sheet in sheets {
				ensure_no_capture_collision(manifest_path, &sheet.path)?;
				captures.push(AtlasCapture::for_contact_sheet(
					&sheet.view,
					&sheet.title,
					&sheet.path,
					manifest_path,
					sheet.viewport,
					options.scale_factor,
					theme_appearance,
				)?);
			}
		}
	}

	if let Some(manifest_path) = &command.atlas_manifest {
		let manifest = AtlasManifest::new(captures)?;
		write_atlas_manifest(&manifest, manifest_path)?;
		println!("atlas manifest -> {}", manifest_path.display());
	}
	Ok(())
}

fn validate_planned_capture_paths(
	manifest_path: &Path,
	out_dir: &Path,
	contact_sheet: bool,
	scenes: &[Scene],
) -> Result<(), AtlasManifestError> {
	if contact_sheet {
		let _ = resolve_screenshot_path(manifest_path, &out_dir.join("contact-sheet.png"))?;
		for page_no in 1..=scenes.len() {
			let page_path = out_dir.join(format!("contact-sheet-{page_no:02}.png"));
			let _ = resolve_screenshot_path(manifest_path, &page_path)?;
		}
	} else {
		for scene in scenes {
			let _ = resolve_screenshot_path(manifest_path, &png_path(out_dir, &scene.name))?;
		}
	}
	Ok(())
}
