//! Atomic persistence for Pinthread Atlas manifests.
//!
//! Writes serialized JSON to a sibling temporary file, flushes it to disk, and
//! renames it over the target path so an interrupted or failing write never
//! leaves a truncated manifest behind.

use std::{
	ffi::{OsStr, OsString},
	fs::{self, OpenOptions},
	io::{self, Write as _},
	path::{Path, PathBuf},
	sync::atomic::{AtomicU64, Ordering},
};

use super::{AtlasManifest, AtlasManifestError, validate_manifest_path};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Validates, serializes, and atomically writes `manifest` to `path`.
///
/// Creates missing parent directories and fails closed on invalid manifests or
/// unwritable paths without corrupting any existing file at `path`.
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
	let temp_path = sibling_temp_path(path);
	let write_result = write_and_sync(&temp_path, json.as_bytes());
	if let Err(source) = write_result {
		let _ = fs::remove_file(&temp_path);
		return Err(AtlasManifestError::Write { path: path.to_path_buf(), source });
	}
	if let Err(source) = fs::rename(&temp_path, path) {
		let _ = fs::remove_file(&temp_path);
		return Err(AtlasManifestError::Write { path: path.to_path_buf(), source });
	}
	Ok(())
}

fn write_and_sync(temp_path: &Path, bytes: &[u8]) -> io::Result<()> {
	let mut file = OpenOptions::new()
		.write(true)
		.create_new(true)
		.open(temp_path)?;
	file.write_all(bytes)?;
	file.sync_all()?;
	Ok(())
}

fn sibling_temp_path(path: &Path) -> PathBuf {
	let mut name = path
		.file_name()
		.map_or_else(|| OsString::from("desktop-run.json"), OsStr::to_os_string);
	let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
	name.push(format!(".writing.{}.{seq}", std::process::id()));
	match path.parent() {
		Some(parent) if !parent.as_os_str().is_empty() => parent.join(name),
		_ => PathBuf::from(name),
	}
}
