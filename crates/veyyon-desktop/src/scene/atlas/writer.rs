//! Atomic persistence for Pinthread Atlas manifests.
//!
//! Writes serialized JSON to a sibling temporary file, flushes it to disk, and
//! renames it over the target path so an interrupted or failing write never
//! leaves a truncated manifest behind.

use std::{
	ffi::{OsStr, OsString},
	fs::{self, OpenOptions},
	io::Write as _,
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
	write_temp_and_rename(path, &temp_path, json.as_bytes())
}

fn write_temp_and_rename(
	path: &Path,
	temp_path: &Path,
	bytes: &[u8],
) -> Result<(), AtlasManifestError> {
	let mut file = OpenOptions::new()
		.write(true)
		.create_new(true)
		.open(temp_path)
		.map_err(|source| AtlasManifestError::Write { path: path.to_path_buf(), source })?;
	if let Err(source) = file.write_all(bytes).and_then(|()| file.sync_all()) {
		drop(file);
		let _ = fs::remove_file(temp_path);
		return Err(AtlasManifestError::Write { path: path.to_path_buf(), source });
	}
	drop(file);
	if let Err(source) = fs::rename(temp_path, path) {
		let _ = fs::remove_file(temp_path);
		return Err(AtlasManifestError::Write { path: path.to_path_buf(), source });
	}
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

#[cfg(test)]
mod tests {
	use std::io;

	use veyyon_test_scratch::scratch_dir;

	use super::*;

	#[test]
	fn existing_temp_file_is_not_unlinked_when_create_new_fails() {
		let tree = scratch_dir("atlas-writer-existing-temp");
		let manifest_path = tree.path().join("desktop-run.json");
		let existing_temp = tree.path().join("desktop-run.json.writing.preexisting");
		fs::write(&existing_temp, b"keep me").expect("seed pre-existing temp file");

		let err = write_temp_and_rename(&manifest_path, &existing_temp, b"{}\n")
			.expect_err("create_new must fail when temp path already exists");
		assert!(matches!(
			err,
			AtlasManifestError::Write { ref source, .. }
				if source.kind() == io::ErrorKind::AlreadyExists
		));
		assert_eq!(
			fs::read(existing_temp).expect("pre-existing temp file must remain intact"),
			b"keep me"
		);
		assert!(!manifest_path.exists());
	}
}
