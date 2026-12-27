//! Path normalization, symlink target resolution, and POSIX formatting for
//! Pinthread Atlas manifest paths.

use std::{
	fs,
	path::{Component, Path, PathBuf},
};

use super::AtlasManifestError;

/// Maximum symlink indirections followed when resolving target paths.
const MAX_SYMLINK_HOPS: usize = 16;

pub(super) fn manifest_dir_of(manifest_path: &Path) -> &Path {
	match manifest_path.parent() {
		Some(parent) if !parent.as_os_str().is_empty() => parent,
		_ => Path::new("."),
	}
}

pub(super) fn path_has_nul(path: &Path) -> bool {
	path.to_string_lossy().contains('\0')
}

pub(super) fn ends_with_dir_marker(path: &Path) -> bool {
	let raw = path.to_string_lossy();
	let trailing_sep = raw.ends_with('/') || (cfg!(windows) && raw.ends_with('\\'));
	trailing_sep
		|| raw == "."
		|| raw == ".."
		|| raw.ends_with("/.")
		|| raw.ends_with("/..")
		|| (cfg!(windows) && (raw.ends_with("\\.") || raw.ends_with("\\..")))
}

pub(super) fn resolve_target_path(path: &Path) -> Result<PathBuf, AtlasManifestError> {
	let mut current = std::path::absolute(path)
		.map_err(|source| AtlasManifestError::ResolvePath { path: path.to_path_buf(), source })?;
	for _ in 0..MAX_SYMLINK_HOPS {
		current = normalize_lexical(&current);
		match fs::symlink_metadata(&current) {
			Ok(meta) if meta.file_type().is_symlink() => {
				let target = fs::read_link(&current).map_err(|source| {
					AtlasManifestError::ResolvePath { path: current.clone(), source }
				})?;
				current = if target.is_absolute() {
					target
				} else if let Some(parent) = current.parent() {
					parent.join(target)
				} else {
					target
				};
			},
			_ => return canonical_or_normalized(&current),
		}
	}
	Err(AtlasManifestError::InvalidManifestPath {
		path:   path.to_path_buf(),
		reason: "path exceeded symlink resolution limit".to_owned(),
	})
}

pub(super) fn canonical_or_normalized(path: &Path) -> Result<PathBuf, AtlasManifestError> {
	let absolute = std::path::absolute(path)
		.map_err(|source| AtlasManifestError::ResolvePath { path: path.to_path_buf(), source })?;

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

pub(super) fn path_to_posix_string(path: &Path) -> Result<String, AtlasManifestError> {
	let text = path
		.to_str()
		.ok_or_else(|| AtlasManifestError::NonUtf8Path { path: path.to_path_buf() })?;
	if cfg!(windows) {
		Ok(text.replace('\\', "/"))
	} else {
		Ok(text.to_owned())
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
