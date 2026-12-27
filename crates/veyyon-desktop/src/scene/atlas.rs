//! Pinthread Atlas `desktop-run.json` manifest emission for headless scene
//! renders.
//!
//! Matches `pinthread-atlas`'s `adapters/desktop/index.mjs` contract: a
//! top-level `{ "captures": [...] }` document of raw desktop captures (`view`,
//! `title`, `screenshot`, `os`, `dpiScale`, `theme`, `viewport`), without
//! pre-normalized `surfaceType` or `canonicalId` keys.

use std::{
	collections::BTreeSet,
	ffi::OsStr,
	fs,
	path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use veyyon_desktop_scene::RenderOptions;

/// Why an Atlas desktop manifest could not be built or written.
#[derive(Debug, thiserror::Error)]
pub enum AtlasManifestError {
	#[error("atlas manifest requires at least one capture")]
	EmptyCaptures,
	#[error("invalid atlas manifest path {}: {reason}", path.display())]
	InvalidManifestPath { path: PathBuf, reason: String },
	#[error("invalid atlas screenshot path {}: {reason}", path.display())]
	InvalidScreenshotPath { path: PathBuf, reason: String },
	#[error("invalid atlas view {view:?}: {reason}")]
	InvalidView { view: String, reason: &'static str },
	#[error("atlas capture {view:?} has an empty title")]
	EmptyTitle { view: String },
	#[error("invalid atlas {field} metadata {value:?}")]
	InvalidMetadata { field: &'static str, value: String },
	#[error("invalid atlas dpiScale {dpi_scale}: must be finite and greater than zero")]
	InvalidDpiScale { dpi_scale: f32 },
	#[error("invalid atlas viewport {width}x{height}: width and height must be positive")]
	InvalidViewport { width: u32, height: u32 },
	#[error("duplicate atlas capture {name:?}")]
	DuplicateCapture { name: String },
	#[error("path is not valid UTF-8: {}", path.display())]
	NonUtf8Path { path: PathBuf },
	#[error("could not resolve path {}: {source}", path.display())]
	ResolvePath {
		path:   PathBuf,
		#[source]
		source: std::io::Error,
	},
	#[error("could not create {}: {source}", path.display())]
	CreateDir {
		path:   PathBuf,
		#[source]
		source: std::io::Error,
	},
	#[error("could not serialize atlas manifest: {source}")]
	Serialize {
		#[source]
		source: serde_json::Error,
	},
	#[error("could not write {}: {source}", path.display())]
	Write {
		path:   PathBuf,
		#[source]
		source: std::io::Error,
	},
}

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
		if !self.dpi_scale.is_finite() || self.dpi_scale <= 0.0 {
			return Err(AtlasManifestError::InvalidDpiScale { dpi_scale: self.dpi_scale });
		}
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

/// The host operating system identifier emitted under `os`.
#[must_use]
pub const fn current_os() -> &'static str {
	std::env::consts::OS
}

/// Formats a deterministic human-readable window title from a canonical scene
/// name (`queue-card/rest` -> `Queue Card: Rest`).
#[must_use]
pub fn title_for_scene(scene_name: &str) -> String {
	let mut segments = scene_name
		.split('/')
		.map(title_case_segment)
		.filter(|segment| !segment.is_empty());
	let Some(first) = segments.next() else {
		return scene_name.trim().to_owned();
	};
	let rest: Vec<String> = segments.collect();
	if rest.is_empty() {
		first
	} else {
		format!("{first}: {}", rest.join(" / "))
	}
}

/// Validates that `path` names a writable file target rather than an empty
/// path, directory marker, existing directory, or path under a regular file.
pub fn validate_manifest_path(path: &Path) -> Result<(), AtlasManifestError> {
	if path.as_os_str().is_empty() {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "path is empty".to_owned(),
		});
	}
	if path_has_nul(path) {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "path contains a NUL byte".to_owned(),
		});
	}
	if ends_with_dir_marker(path) || path.file_name().is_none() {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "path must name a file, not a directory".to_owned(),
		});
	}
	if path.is_dir() {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "path is an existing directory".to_owned(),
		});
	}
	if let Some(parent) = path.parent() {
		for ancestor in parent.ancestors() {
			if ancestor.as_os_str().is_empty() {
				break;
			}
			if ancestor.exists() {
				if !ancestor.is_dir() {
					return Err(AtlasManifestError::InvalidManifestPath {
						path:   path.to_path_buf(),
						reason: format!("ancestor {} exists and is not a directory", ancestor.display()),
					});
				}
				break;
			}
		}
	}
	Ok(())
}

/// Resolves `screenshot_path` to a POSIX path string for `desktop-run.json`.
///
/// Paths inside `manifest_path`'s parent directory are emitted relative to that
/// directory; paths outside it fall back to a canonical POSIX path.
pub fn resolve_screenshot_path(
	manifest_path: &Path,
	screenshot_path: &Path,
) -> Result<String, AtlasManifestError> {
	validate_manifest_path(manifest_path)?;
	validate_screenshot_path(screenshot_path)?;

	let manifest_dir = match manifest_path.parent() {
		Some(parent) if !parent.as_os_str().is_empty() => parent,
		_ => Path::new("."),
	};

	let resolved_manifest_dir = canonical_or_normalized(manifest_dir)?;
	let resolved_screenshot = canonical_or_normalized(screenshot_path)?;

	if let Ok(relative) = resolved_screenshot.strip_prefix(&resolved_manifest_dir)
		&& !relative.as_os_str().is_empty()
	{
		return path_to_posix_string(relative);
	}

	path_to_posix_string(&resolved_screenshot)
}

/// Validates, serializes, and writes `manifest` to `path`, creating missing
/// parent directories. Fails closed on invalid manifests or unwritable paths.
pub fn write_atlas_manifest(
	manifest: &AtlasManifest,
	path: &Path,
) -> Result<(), AtlasManifestError> {
	validate_manifest_path(path)?;
	let json = manifest.to_json_pretty()?;
	if let Some(parent) = path.parent()
		&& !parent.as_os_str().is_empty()
	{
		fs::create_dir_all(parent)
			.map_err(|source| AtlasManifestError::CreateDir { path: parent.to_path_buf(), source })?;
	}
	fs::write(path, json)
		.map_err(|source| AtlasManifestError::Write { path: path.to_path_buf(), source })
}

fn title_case_segment(segment: &str) -> String {
	segment
		.split(['-', '_'])
		.filter(|word| !word.is_empty())
		.map(|word| {
			let mut chars = word.chars();
			match chars.next() {
				Some(first) => {
					let mut out = String::with_capacity(word.len());
					for upper in first.to_uppercase() {
						out.push(upper);
					}
					for ch in chars {
						for lower in ch.to_lowercase() {
							out.push(lower);
						}
					}
					out
				},
				None => String::new(),
			}
		})
		.collect::<Vec<String>>()
		.join(" ")
}

fn validate_view(view: &str) -> Result<(), AtlasManifestError> {
	if view.is_empty() || view != view.trim() {
		return Err(AtlasManifestError::InvalidView {
			view:   view.to_owned(),
			reason: "must be non-empty with no leading or trailing whitespace",
		});
	}
	if view.starts_with('/') || view.ends_with('/') || view.contains("//") {
		return Err(AtlasManifestError::InvalidView {
			view:   view.to_owned(),
			reason: "must not have leading, trailing, or empty path segments",
		});
	}
	if view.contains("..") {
		return Err(AtlasManifestError::InvalidView {
			view:   view.to_owned(),
			reason: "must not contain parent traversal ('..')",
		});
	}
	let valid = view
		.chars()
		.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '/' | '_' | '-'));
	if !valid {
		return Err(AtlasManifestError::InvalidView {
			view:   view.to_owned(),
			reason: "must contain only lowercase ASCII letters, digits, '/', '_', or '-'",
		});
	}
	Ok(())
}

fn validate_metadata_token(field: &'static str, value: &str) -> Result<(), AtlasManifestError> {
	let valid = !value.is_empty()
		&& value
			.chars()
			.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
	if !valid {
		return Err(AtlasManifestError::InvalidMetadata { field, value: value.to_owned() });
	}
	Ok(())
}

fn validate_screenshot_path(path: &Path) -> Result<(), AtlasManifestError> {
	if path.as_os_str().is_empty() {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   path.to_path_buf(),
			reason: "path is empty".to_owned(),
		});
	}
	if path_has_nul(path) {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   path.to_path_buf(),
			reason: "path contains a NUL byte".to_owned(),
		});
	}
	if ends_with_dir_marker(path) || path.file_name().is_none() {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   path.to_path_buf(),
			reason: "path must name an image file".to_owned(),
		});
	}
	if path.is_dir() {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   path.to_path_buf(),
			reason: "path is an existing directory".to_owned(),
		});
	}
	if !has_supported_screenshot_extension(path) {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   path.to_path_buf(),
			reason: "screenshot must have a .png, .webp, .jpg, or .jpeg extension".to_owned(),
		});
	}
	Ok(())
}

fn validate_screenshot_string(screenshot: &str) -> Result<(), AtlasManifestError> {
	if screenshot.is_empty() || screenshot.contains('\0') {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot path is empty or contains NUL".to_owned(),
		});
	}
	if screenshot.contains('\\') {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot path must use POSIX '/' separators".to_owned(),
		});
	}
	if screenshot.split('/').any(|segment| segment == "..") {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot path must not contain '..' segments".to_owned(),
		});
	}
	if !has_supported_screenshot_extension(Path::new(screenshot)) {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot must have a .png, .webp, .jpg, or .jpeg extension".to_owned(),
		});
	}
	Ok(())
}

fn has_supported_screenshot_extension(path: &Path) -> bool {
	path.extension().and_then(OsStr::to_str).is_some_and(|ext| {
		ext.eq_ignore_ascii_case("png")
			|| ext.eq_ignore_ascii_case("webp")
			|| ext.eq_ignore_ascii_case("jpg")
			|| ext.eq_ignore_ascii_case("jpeg")
	})
}

fn path_has_nul(path: &Path) -> bool {
	path.to_string_lossy().contains('\0')
}

fn ends_with_dir_marker(path: &Path) -> bool {
	let raw = path.to_string_lossy();
	let trailing_sep = raw.ends_with('/') || (cfg!(windows) && raw.ends_with('\\'));
	trailing_sep
		|| raw == "."
		|| raw == ".."
		|| raw.ends_with("/.")
		|| raw.ends_with("/..")
		|| (cfg!(windows) && (raw.ends_with("\\.") || raw.ends_with("\\..")))
}

fn canonical_or_normalized(path: &Path) -> Result<PathBuf, AtlasManifestError> {
	let absolute = if path.is_absolute() {
		path.to_path_buf()
	} else {
		std::env::current_dir()
			.map_err(|source| AtlasManifestError::ResolvePath { path: path.to_path_buf(), source })?
			.join(path)
	};

	if let Ok(canonical) = fs::canonicalize(&absolute) {
		return Ok(strip_windows_verbatim(canonical));
	}

	let lexically_clean = normalize_lexical(&absolute);
	let mut tail = Vec::new();
	let mut cursor = lexically_clean.as_path();
	loop {
		if cursor.exists() {
			let mut resolved = strip_windows_verbatim(fs::canonicalize(cursor).map_err(|source| {
				AtlasManifestError::ResolvePath { path: cursor.to_path_buf(), source }
			})?);
			for component in tail.into_iter().rev() {
				resolved.push(component);
			}
			return Ok(resolved);
		}
		let Some(name) = cursor.file_name() else {
			return Ok(lexically_clean);
		};
		tail.push(name.to_os_string());
		let Some(parent) = cursor.parent() else {
			return Ok(lexically_clean);
		};
		cursor = parent;
	}
}

fn normalize_lexical(path: &Path) -> PathBuf {
	let mut normalized = PathBuf::new();
	for component in path.components() {
		match component {
			Component::CurDir => {},
			Component::ParentDir => {
				if matches!(normalized.components().next_back(), Some(Component::Normal(_))) {
					normalized.pop();
				}
			},
			Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
				normalized.push(component.as_os_str());
			},
		}
	}
	normalized
}

#[cfg(windows)]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
	if let Some(text) = path.to_str() {
		if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
			return PathBuf::from(format!(r"\\{unc}"));
		}
		if let Some(stripped) = text.strip_prefix(r"\\?\") {
			return PathBuf::from(stripped);
		}
	}
	path
}

#[cfg(not(windows))]
const fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
	path
}

fn path_to_posix_string(path: &Path) -> Result<String, AtlasManifestError> {
	let text = path
		.to_str()
		.ok_or_else(|| AtlasManifestError::NonUtf8Path { path: path.to_path_buf() })?;
	if cfg!(windows) {
		Ok(text.replace('\\', "/"))
	} else {
		Ok(text.to_owned())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn title_for_scene_formats_surface_and_state_deterministically() {
		assert_eq!(title_for_scene("queue-card/rest"), "Queue Card: Rest");
		assert_eq!(title_for_scene("whole-window/mid-approval"), "Whole Window: Mid Approval");
		assert_eq!(title_for_scene("contact-sheet"), "Contact Sheet");
		assert_eq!(title_for_scene("contact-sheet-01"), "Contact Sheet 01");
		assert_eq!(title_for_scene("a/b/c"), "A: B / C");
	}

	#[test]
	fn validate_view_rejects_unnormalized_or_traversal_inputs() {
		assert!(validate_view("queue-card/rest").is_ok());
		assert!(validate_view("contact-sheet-01").is_ok());
		assert!(validate_view("").is_err());
		assert!(validate_view(" queue-card/rest").is_err());
		assert!(validate_view("/queue-card/rest").is_err());
		assert!(validate_view("queue-card/rest/").is_err());
		assert!(validate_view("queue-card//rest").is_err());
		assert!(validate_view("../secret").is_err());
		assert!(validate_view("Queue-Card/Rest").is_err());
	}

	#[test]
	fn viewport_rejects_zero_dimensions() {
		assert!(AtlasViewport::new(0, 800).is_err());
		assert!(AtlasViewport::new(1180, 0).is_err());
		assert_eq!(AtlasViewport::new(1180, 800).expect("positive viewport"), AtlasViewport {
			width:  1180,
			height: 800,
		});
	}
}
