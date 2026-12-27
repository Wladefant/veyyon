//! Pinthread Atlas `desktop-run.json` manifest emission for headless scene
//! renders.
//!
//! Matches `pinthread-atlas`'s `adapters/desktop/index.mjs` contract: a
//! top-level `{ "captures": [...] }` document of raw desktop captures (`view`,
//! `title`, `screenshot`, `os`, `dpiScale`, `theme`, `viewport`), without
//! pre-normalized `surfaceType` or `canonicalId` keys.

pub mod error;
mod metadata;
pub mod path;
mod resolve;
pub mod session;
pub mod writer;

use std::{collections::BTreeSet, path::Path};

use serde::{Deserialize, Serialize};
use veyyon_desktop_scene::RenderOptions;

pub use self::{
	error::AtlasManifestError,
	metadata::{current_os, title_for_scene},
	path::{
		ensure_no_capture_collision, resolve_screenshot_path, validate_manifest_path,
		validate_out_dir_within_manifest_dir,
	},
	session::{RenderBackend, RenderSession, SceneOutput, WrittenSheet, render_with_backend},
	writer::write_atlas_manifest,
};
use self::{
	metadata::{validate_dpi_scale, validate_metadata_token, validate_view},
	path::validate_screenshot_string,
};

/// Logical viewport dimensions in pixels, as `pinthread-atlas` expects under
/// `viewport`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AtlasViewport {
	pub width:  u32,
	pub height: u32,
}

impl AtlasViewport {
	/// Constructs a validated viewport with positive logical dimensions.
	pub const fn new(width: u32, height: u32) -> Result<Self, AtlasManifestError> {
		if width == 0 || height == 0 {
			return Err(AtlasManifestError::InvalidViewport { width, height });
		}
		Ok(Self { width, height })
	}

	/// Extracts the validated logical viewport from `RenderOptions`.
	pub const fn from_options(options: &RenderOptions) -> Result<Self, AtlasManifestError> {
		Self::new(options.width, options.height)
	}
}

/// One raw desktop capture entry in `desktop-run.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AtlasCapture {
	pub view:       String,
	pub title:      String,
	pub screenshot: String,
	pub os:         String,
	pub dpi_scale:  f32,
	pub theme:      String,
	pub viewport:   AtlasViewport,
}

impl AtlasCapture {
	/// Builds a validated capture entry for one rendered desktop scene using the
	/// current host operating system.
	pub fn for_scene(
		scene_name: &str,
		screenshot_path: &Path,
		manifest_path: &Path,
		options: &RenderOptions,
		theme: &str,
	) -> Result<Self, AtlasManifestError> {
		Self::for_scene_with_os(
			scene_name,
			screenshot_path,
			manifest_path,
			options,
			theme,
			current_os(),
		)
	}

	/// Builds a validated capture entry for one rendered desktop scene with an
	/// explicit `os` tag.
	pub fn for_scene_with_os(
		scene_name: &str,
		screenshot_path: &Path,
		manifest_path: &Path,
		options: &RenderOptions,
		theme: &str,
		os: &str,
	) -> Result<Self, AtlasManifestError> {
		let viewport = AtlasViewport::from_options(options)?;
		Self::for_capture(
			scene_name,
			title_for_scene(scene_name),
			screenshot_path,
			manifest_path,
			viewport,
			options.scale_factor,
			theme,
			os,
		)
	}

	/// Builds a validated capture entry for one tiled contact sheet using the
	/// current host operating system.
	pub fn for_contact_sheet(
		view: &str,
		title: &str,
		screenshot_path: &Path,
		manifest_path: &Path,
		viewport: AtlasViewport,
		dpi_scale: f32,
		theme: &str,
	) -> Result<Self, AtlasManifestError> {
		Self::for_capture(
			view,
			title,
			screenshot_path,
			manifest_path,
			viewport,
			dpi_scale,
			theme,
			current_os(),
		)
	}

	/// Builds and validates a capture entry from explicit metadata and paths.
	pub fn for_capture(
		view: impl Into<String>,
		title: impl Into<String>,
		screenshot_path: &Path,
		manifest_path: &Path,
		viewport: AtlasViewport,
		dpi_scale: f32,
		theme: impl Into<String>,
		os: impl Into<String>,
	) -> Result<Self, AtlasManifestError> {
		let screenshot = resolve_screenshot_path(manifest_path, screenshot_path)?;
		let capture = Self {
			view: view.into(),
			title: title.into(),
			screenshot,
			os: os.into(),
			dpi_scale,
			theme: theme.into(),
			viewport,
		};
		capture.validate()?;
		Ok(capture)
	}

	/// Validates every field against `pinthread-atlas`'s desktop adapter rules.
	pub fn validate(&self) -> Result<(), AtlasManifestError> {
		validate_view(&self.view)?;
		if self.title.trim().is_empty() {
			return Err(AtlasManifestError::EmptyTitle { view: self.view.clone() });
		}
		validate_screenshot_string(&self.screenshot)?;
		validate_metadata_token("os", &self.os)?;
		validate_metadata_token("theme", &self.theme)?;
		validate_dpi_scale(self.dpi_scale)?;
		let _ = AtlasViewport::new(self.viewport.width, self.viewport.height)?;
		Ok(())
	}

	/// Returns the canonical capture name `pinthread-atlas` computes for
	/// deduplication: `desktop/<view>@<os>-<width>x<height>-<dpi>x-<theme>`.
	#[must_use]
	pub fn canonical_name(&self) -> String {
		format!(
			"desktop/{}@{}-{}x{}-{}x-{}",
			self.view, self.os, self.viewport.width, self.viewport.height, self.dpi_scale, self.theme,
		)
	}
}

/// Top-level `desktop-run.json` document consumed by `pinthread-atlas`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AtlasManifest {
	pub captures: Vec<AtlasCapture>,
}

impl AtlasManifest {
	/// Constructs a validated, deterministically ordered manifest.
	pub fn new(mut captures: Vec<AtlasCapture>) -> Result<Self, AtlasManifestError> {
		captures.sort_by(|a, b| {
			(
				a.view.as_str(),
				a.os.as_str(),
				a.theme.as_str(),
				a.viewport.width,
				a.viewport.height,
				a.dpi_scale.to_bits(),
				a.screenshot.as_str(),
			)
				.cmp(&(
					b.view.as_str(),
					b.os.as_str(),
					b.theme.as_str(),
					b.viewport.width,
					b.viewport.height,
					b.dpi_scale.to_bits(),
					b.screenshot.as_str(),
				))
		});
		let manifest = Self { captures };
		manifest.validate()?;
		Ok(manifest)
	}

	/// Validates that the manifest is non-empty, every capture is valid, and no
	/// two captures collide under `pinthread-atlas`'s canonical capture name.
	pub fn validate(&self) -> Result<(), AtlasManifestError> {
		if self.captures.is_empty() {
			return Err(AtlasManifestError::EmptyCaptures);
		}
		let mut seen = BTreeSet::new();
		for capture in &self.captures {
			capture.validate()?;
			let name = capture.canonical_name();
			if !seen.insert(name.clone()) {
				return Err(AtlasManifestError::DuplicateCapture { name });
			}
		}
		Ok(())
	}

	/// Serializes the validated manifest as deterministic pretty-printed JSON
	/// with a trailing newline.
	pub fn to_json_pretty(&self) -> Result<String, AtlasManifestError> {
		self.validate()?;
		let mut json = serde_json::to_string_pretty(self)
			.map_err(|source| AtlasManifestError::Serialize { source })?;
		json.push('\n');
		Ok(json)
	}
}
