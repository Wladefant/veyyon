//! Path normalization, step-by-step physical symlink resolution, and POSIX
//! formatting for Pinthread Atlas manifest paths.

use std::{
	collections::VecDeque,
	ffi::OsString,
	fs, io,
	path::{Component, Path, PathBuf},
};

use super::AtlasManifestError;

/// Maximum symlink indirections followed when resolving target paths.
const MAX_SYMLINK_HOPS: usize = 40;

enum OwnedComponent {
	Prefix(OsString),
	RootDir(OsString),
	CurDir,
	ParentDir,
	Normal(OsString),
}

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

/// Resolves `path` component-by-component so existing symlink or junction
/// prefixes are expanded before applying `..` (matching POSIX kernel lookup
/// rather than lexical `..` collapsing).
pub(super) fn resolve_target_path(path: &Path) -> Result<PathBuf, AtlasManifestError> {
	let mut pending = initial_components(path)?;
	let mut resolved = PathBuf::new();
	let mut hops = 0usize;

	while let Some(component) = pending.pop_front() {
		match component {
			OwnedComponent::Prefix(prefix) => {
				resolved.push(prefix);
			},
			OwnedComponent::RootDir(root) => {
				resolved.push(root);
			},
			OwnedComponent::CurDir => {},
			OwnedComponent::ParentDir => {
				ensure_parent_dir_traversable(&resolved)?;
				if matches!(resolved.components().next_back(), Some(Component::Normal(_))) {
					resolved.pop();
				}
			},
			OwnedComponent::Normal(part) => {
				let candidate = resolved.join(part);
				match fs::symlink_metadata(&candidate) {
					Ok(meta) => {
						if is_link_metadata(&meta)
							&& let Ok(raw_target) = fs::read_link(&candidate)
						{
							hops += 1;
							if hops > MAX_SYMLINK_HOPS {
								return Err(AtlasManifestError::ResolvePath {
									path:   path.to_path_buf(),
									source: io::Error::new(
										io::ErrorKind::InvalidInput,
										"path exceeded symlink resolution limit",
									),
								});
							}
							let target = strip_windows_verbatim(raw_target);
							if target.is_absolute() {
								resolved.clear();
							}
							for next in split_components(&target).into_iter().rev() {
								pending.push_front(next);
							}
							continue;
						}
						resolved =
							strip_windows_verbatim(fs::canonicalize(&candidate).map_err(|source| {
								AtlasManifestError::ResolvePath { path: candidate.clone(), source }
							})?);
					},
					Err(err)
						if matches!(
							err.kind(),
							io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
						) =>
					{
						resolved = candidate;
					},
					Err(source) => {
						return Err(AtlasManifestError::ResolvePath { path: candidate, source });
					},
				}
			},
		}
	}

	Ok(resolved)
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

fn initial_components(path: &Path) -> Result<VecDeque<OwnedComponent>, AtlasManifestError> {
	#[cfg(unix)]
	let full = if path.is_absolute() {
		path.to_path_buf()
	} else {
		std::env::current_dir()
			.map_err(|source| AtlasManifestError::ResolvePath { path: path.to_path_buf(), source })?
			.join(path)
	};
	#[cfg(not(unix))]
	let full = {
		let abs = std::path::absolute(path)
			.map_err(|source| AtlasManifestError::ResolvePath { path: path.to_path_buf(), source })?;
		strip_windows_verbatim(abs)
	};
	Ok(split_components(&full).into())
}

fn split_components(path: &Path) -> Vec<OwnedComponent> {
	path
		.components()
		.map(|component| match component {
			Component::Prefix(prefix) => OwnedComponent::Prefix(prefix.as_os_str().to_os_string()),
			Component::RootDir => OwnedComponent::RootDir(component.as_os_str().to_os_string()),
			Component::CurDir => OwnedComponent::CurDir,
			Component::ParentDir => OwnedComponent::ParentDir,
			Component::Normal(part) => OwnedComponent::Normal(part.to_os_string()),
		})
		.collect()
}

fn ensure_parent_dir_traversable(path: &Path) -> Result<(), AtlasManifestError> {
	match fs::symlink_metadata(path) {
		Ok(meta) if !meta.is_dir() => Err(AtlasManifestError::ResolvePath {
			path:   path.to_path_buf(),
			source: io::Error::new(
				io::ErrorKind::NotADirectory,
				"cannot traverse '..' through non-directory path",
			),
		}),
		Ok(_) => Ok(()),
		Err(err) if matches!(err.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => {
			Ok(())
		},
		Err(source) => Err(AtlasManifestError::ResolvePath { path: path.to_path_buf(), source }),
	}
}

#[cfg(windows)]
fn is_link_metadata(meta: &fs::Metadata) -> bool {
	use std::os::windows::fs::MetadataExt as _;
	const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
	meta.file_type().is_symlink() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_link_metadata(meta: &fs::Metadata) -> bool {
	meta.file_type().is_symlink()
}

#[cfg(windows)]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
	if let Some(text) = path.to_str() {
		if let Some(unc) = text
			.strip_prefix(r"\\?\UNC\")
			.or_else(|| text.strip_prefix(r"\??\UNC\"))
		{
			return PathBuf::from(format!(r"\\{unc}"));
		}
		if let Some(stripped) = text
			.strip_prefix(r"\\?\")
			.or_else(|| text.strip_prefix(r"\??\"))
		{
			return PathBuf::from(stripped);
		}
	}
	path
}

#[cfg(not(windows))]
const fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
	path
}
