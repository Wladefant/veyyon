//! Error types for Pinthread Atlas manifest construction, path validation, and
//! atomic persistence.

use std::path::PathBuf;

/// Why an Atlas desktop manifest could not be built or written.
#[derive(Debug, thiserror::Error)]
pub enum AtlasManifestError {
	#[error("atlas manifest requires at least one capture")]
	EmptyCaptures,
	#[error("invalid atlas manifest path {}: {reason}", path.display())]
	InvalidManifestPath { path: PathBuf, reason: String },
	#[error(
		"atlas output directory {} must be inside manifest directory {}",
		out_dir.display(),
		manifest_dir.display()
	)]
	OutputOutsideManifestDir { manifest_dir: PathBuf, out_dir: PathBuf },
	#[error(
		"atlas screenshot {} must be inside manifest directory {}",
		screenshot.display(),
		manifest_dir.display()
	)]
	ScreenshotOutsideManifestDir { manifest_dir: PathBuf, screenshot: PathBuf },
	#[error(
		"atlas manifest path {} collides with capture output {}",
		manifest.display(),
		screenshot.display()
	)]
	CapturePathCollision { manifest: PathBuf, screenshot: PathBuf },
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
