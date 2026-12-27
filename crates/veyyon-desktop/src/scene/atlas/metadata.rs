//! Deterministic scene title formatting and metadata validators matching
//! `pinthread-atlas`'s desktop adapter contract.

use super::AtlasManifestError;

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

pub(super) const fn validate_dpi_scale(dpi_scale: f32) -> Result<(), AtlasManifestError> {
	if !dpi_scale.is_finite() || dpi_scale <= 0.0 {
		return Err(AtlasManifestError::InvalidDpiScale { dpi_scale });
	}
	Ok(())
}

pub(super) fn validate_metadata_token(
	field: &'static str,
	value: &str,
) -> Result<(), AtlasManifestError> {
	let valid = !value.is_empty()
		&& value
			.chars()
			.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
	if !valid {
		return Err(AtlasManifestError::InvalidMetadata { field, value: value.to_owned() });
	}
	Ok(())
}

pub(super) fn validate_view(view: &str) -> Result<(), AtlasManifestError> {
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

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn title_and_view_validation_are_deterministic() {
		assert_eq!(title_for_scene("queue-card/rest"), "Queue Card: Rest");
		assert_eq!(title_for_scene("whole-window/mid-approval"), "Whole Window: Mid Approval");
		assert_eq!(title_for_scene("contact-sheet"), "Contact Sheet");
		assert_eq!(title_for_scene("a/b/c"), "A: B / C");
		assert!(validate_view("queue-card/rest").is_ok());
		assert!(validate_view("contact-sheet-01").is_ok());
		for bad in ["", " a/b", "/a/b", "a/b/", "a//b", "../secret", "Queue-Card/Rest"] {
			assert!(validate_view(bad).is_err(), "view {bad:?} must fail validation");
		}
	}
}
