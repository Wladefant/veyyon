//! Path validation, manifest-directory containment, and collision detection for
//! Pinthread Atlas manifests.

use std::{
	ffi::OsStr,
	path::{Path, PathBuf},
};

use super::{
	AtlasManifestError,
	resolve::{
		ends_with_dir_marker, manifest_dir_of, path_has_nul, path_to_posix_string,
		resolve_target_path,
	},
};

/// Validates that `path` names a writable `.json` manifest file target rather
/// than an empty path, non-`.json` filename, directory marker, existing
/// directory, or path under a regular file.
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
	validate_manifest_filename(path)?;
	if path.is_dir() {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "path is an existing directory".to_owned(),
		});
	}
	validate_ancestors_are_dirs(path, |ancestor| AtlasManifestError::InvalidManifestPath {
		path:   path.to_path_buf(),
		reason: format!("ancestor {} exists and is not a directory", ancestor.display()),
	})?;
	Ok(())
}

/// Validates up front that `out_dir` is equal to or nested inside
/// `manifest_path`'s parent directory, failing closed before rendering begins.
pub fn validate_out_dir_within_manifest_dir(
	manifest_path: &Path,
	out_dir: &Path,
) -> Result<(), AtlasManifestError> {
	validate_manifest_path(manifest_path)?;
	if out_dir.as_os_str().is_empty() {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   out_dir.to_path_buf(),
			reason: "output directory path is empty".to_owned(),
		});
	}
	if path_has_nul(out_dir) {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   out_dir.to_path_buf(),
			reason: "output directory path contains a NUL byte".to_owned(),
		});
	}
	if out_dir.exists() && !out_dir.is_dir() {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   out_dir.to_path_buf(),
			reason: "output directory exists and is not a directory".to_owned(),
		});
	}
	validate_ancestors_are_dirs(out_dir, |ancestor| AtlasManifestError::InvalidScreenshotPath {
		path:   out_dir.to_path_buf(),
		reason: format!("ancestor {} exists and is not a directory", ancestor.display()),
	})?;

	let resolved_manifest_dir = resolve_target_path(manifest_dir_of(manifest_path))?;
	let resolved_out = resolve_target_path(out_dir)?;
	if resolved_out.strip_prefix(&resolved_manifest_dir).is_err() {
		return Err(AtlasManifestError::OutputOutsideManifestDir {
			manifest_dir: resolved_manifest_dir,
			out_dir:      resolved_out,
		});
	}
	let resolved_manifest = resolve_target_path(manifest_path)?;
	if out_dir_collides_with_manifest(&resolved_out, &resolved_manifest) {
		return Err(AtlasManifestError::CapturePathCollision {
			manifest:   manifest_path.to_path_buf(),
			screenshot: out_dir.to_path_buf(),
		});
	}
	Ok(())
}

/// Fails closed when `manifest_path` and `screenshot_path` resolve to the same
/// file or overlapping path prefix (including through symlinks).
pub fn ensure_no_capture_collision(
	manifest_path: &Path,
	screenshot_path: &Path,
) -> Result<(), AtlasManifestError> {
	let resolved_manifest = resolve_target_path(manifest_path)?;
	let resolved_screenshot = resolve_target_path(screenshot_path)?;
	if paths_collide(&resolved_manifest, &resolved_screenshot) {
		return Err(AtlasManifestError::CapturePathCollision {
			manifest:   manifest_path.to_path_buf(),
			screenshot: screenshot_path.to_path_buf(),
		});
	}
	Ok(())
}

/// Resolves `screenshot_path` to a relative POSIX path inside `manifest_path`'s
/// parent directory for `desktop-run.json`.
///
/// Fails closed if `screenshot_path` lies outside the manifest's directory
/// (including cross-drive paths or symlink escapes) or collides with the
/// manifest file itself.
pub fn resolve_screenshot_path(
	manifest_path: &Path,
	screenshot_path: &Path,
) -> Result<String, AtlasManifestError> {
	validate_manifest_path(manifest_path)?;
	validate_screenshot_path(screenshot_path)?;
	ensure_no_capture_collision(manifest_path, screenshot_path)?;

	let resolved_manifest_dir = resolve_target_path(manifest_dir_of(manifest_path))?;
	let resolved_screenshot = resolve_target_path(screenshot_path)?;

	let Ok(relative) = resolved_screenshot.strip_prefix(&resolved_manifest_dir) else {
		return Err(AtlasManifestError::ScreenshotOutsideManifestDir {
			manifest_dir: resolved_manifest_dir,
			screenshot:   screenshot_path.to_path_buf(),
		});
	};
	if relative.as_os_str().is_empty() {
		return Err(AtlasManifestError::ScreenshotOutsideManifestDir {
			manifest_dir: resolved_manifest_dir,
			screenshot:   screenshot_path.to_path_buf(),
		});
	}
	let posix = path_to_posix_string(relative)?;
	validate_screenshot_string(&posix)?;
	Ok(posix)
}

pub(super) fn validate_screenshot_string(screenshot: &str) -> Result<(), AtlasManifestError> {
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
	if screenshot.starts_with('/') || has_windows_drive_prefix(screenshot) {
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot path must be relative to the manifest directory".to_owned(),
		});
	}
	if screenshot.ends_with('/')
		|| screenshot
			.split('/')
			.any(|segment| segment.is_empty() || segment == "." || segment == "..")
	{
		return Err(AtlasManifestError::InvalidScreenshotPath {
			path:   PathBuf::from(screenshot),
			reason: "screenshot path must not contain empty, '.', or '..' segments".to_owned(),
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

fn validate_manifest_filename(path: &Path) -> Result<(), AtlasManifestError> {
	let Some(file_name) = path.file_name().and_then(OsStr::to_str) else {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "manifest filename must be valid UTF-8".to_owned(),
		});
	};
	let has_json_ext = path.extension() == Some(OsStr::new("json"));
	let valid_stem = path
		.file_stem()
		.and_then(OsStr::to_str)
		.is_some_and(|stem| !stem.is_empty() && stem != "." && stem != "..");
	if !has_json_ext || !valid_stem {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "manifest filename must end with a lowercase .json extension (for example, \
			         desktop-run.json)"
				.to_owned(),
		});
	}
	if file_name.eq_ignore_ascii_case("export-manifest.json") {
		return Err(AtlasManifestError::InvalidManifestPath {
			path:   path.to_path_buf(),
			reason: "manifest filename must not be export-manifest.json (rejected by pinthread-atlas \
			         desktop adapter)"
				.to_owned(),
		});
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
	validate_ancestors_are_dirs(path, |ancestor| AtlasManifestError::InvalidScreenshotPath {
		path:   path.to_path_buf(),
		reason: format!("ancestor {} exists and is not a directory", ancestor.display()),
	})?;
	Ok(())
}

fn validate_ancestors_are_dirs(
	path: &Path,
	on_non_dir: impl Fn(&Path) -> AtlasManifestError,
) -> Result<(), AtlasManifestError> {
	if let Some(parent) = path.parent() {
		for ancestor in parent.ancestors() {
			if ancestor.as_os_str().is_empty() {
				break;
			}
			if ancestor.exists() {
				if !ancestor.is_dir() {
					return Err(on_non_dir(ancestor));
				}
				break;
			}
		}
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

const fn has_windows_drive_prefix(text: &str) -> bool {
	let bytes = text.as_bytes();
	bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn out_dir_collides_with_manifest(out_dir: &Path, manifest: &Path) -> bool {
	if out_dir == manifest || out_dir.starts_with(manifest) {
		return true;
	}
	#[cfg(windows)]
	{
		let out_lower = out_dir.to_string_lossy().to_ascii_lowercase();
		let manifest_lower = manifest.to_string_lossy().to_ascii_lowercase();
		if out_lower == manifest_lower {
			return true;
		}
	}
	false
}

fn paths_collide(a: &Path, b: &Path) -> bool {
	if a == b || a.starts_with(b) || b.starts_with(a) {
		return true;
	}
	#[cfg(windows)]
	{
		let a_lower = a.to_string_lossy().to_ascii_lowercase();
		let b_lower = b.to_string_lossy().to_ascii_lowercase();
		if a_lower == b_lower {
			return true;
		}
	}
	false
}
