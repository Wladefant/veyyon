//! Published endpoint file parsing, home directory resolution, and `veyyon`
//! binary lookup shared by host discovery (§8.11).

use std::{
	env,
	ffi::{OsStr, OsString},
	path::{Path, PathBuf},
};

use super::{DEFAULT_ENDPOINT_FILENAME, Endpoint, VEYYON_BIN_ENV, VEYYON_PROFILE_ENV};
use crate::transport::TcpAuthToken;

const TOKEN_PREFIX: &str = "token=";
const HOST_BINARY_NAMES_WINDOWS: &[&str] = &["veyyon.exe", "veyyon.cmd", "veyyon.bat", "veyyon"];
const HOST_BINARY_NAMES_UNIX: &[&str] = &["veyyon"];

/// Endpoint record parsed from `<agent-dir>/gui-host.endpoint`.
///
/// TCP endpoints always carry a validated 256-bit [`TcpAuthToken`]; Unix
/// domain socket endpoints carry `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishedEndpoint {
	pub endpoint:   Endpoint,
	pub auth_token: Option<TcpAuthToken>,
}

/// Absolute path of the published endpoint file inside `agent_dir`.
///
/// Mirrors `guiHostEndpointPath` in
/// `packages/coding-agent/src/gui-host/endpoint-file.ts`.
#[must_use]
pub fn gui_host_endpoint_path(agent_dir: &Path) -> PathBuf {
	agent_dir.join(DEFAULT_ENDPOINT_FILENAME)
}

/// Parses the contents of a `gui-host.endpoint` file.
///
/// Format:
/// - Line 1: `tcp:<host>:<port>` or `unix:<path>`
/// - Line 2 (required for `tcp:` endpoints): `token=<64-hex>`
///
/// Missing, empty, malformed, or unauthenticated TCP records return `None`
/// (fail closed).
#[must_use]
pub fn parse_published_endpoint_content(raw: &str) -> Option<PublishedEndpoint> {
	let mut lines = raw.lines().map(str::trim).filter(|line| !line.is_empty());
	let first = lines.next()?;
	if !first.starts_with("tcp:") && !first.starts_with("unix:") {
		return None;
	}
	let endpoint = Endpoint::parse(first, None).ok()?;

	let mut auth_token: Option<TcpAuthToken> = None;
	for extra in lines {
		let value = extra.strip_prefix(TOKEN_PREFIX)?;
		if auth_token.is_some() {
			return None;
		}
		auth_token = Some(TcpAuthToken::parse(value)?);
	}

	match &endpoint {
		Endpoint::Tcp { .. } => {
			let token = auth_token?;
			Some(PublishedEndpoint { endpoint, auth_token: Some(token) })
		},
		Endpoint::Unix { .. } => Some(PublishedEndpoint { endpoint, auth_token: None }),
	}
}

/// Reads and validates `<agent_dir>/gui-host.endpoint`, returning both the
/// endpoint and (for TCP endpoints) its per-start authentication token.
#[must_use]
pub fn read_published_endpoint_record(agent_dir: &Path) -> Option<PublishedEndpoint> {
	let raw = std::fs::read_to_string(gui_host_endpoint_path(agent_dir)).ok()?;
	parse_published_endpoint_content(&raw)
}

/// Reads the published endpoint from `<agent_dir>/gui-host.endpoint`, if
/// present and valid (including a valid `token=` line for `tcp:` endpoints).
///
/// Missing, empty, or malformed files return `None` so callers fall back to
/// probing the default socket or spawning a host.
#[must_use]
pub fn read_published_endpoint(agent_dir: &Path) -> Option<Endpoint> {
	read_published_endpoint_record(agent_dir).map(|record| record.endpoint)
}

/// Resolves the TCP authentication token for an explicit or discovered
/// endpoint:
/// 1. `VEYYON_GUI_AUTH_TOKEN` environment variable, if set and valid.
/// 2. Matching `<agent_dir>/gui-host.endpoint` record whose endpoint equals
///    `endpoint`.
///
/// Returns `None` for Unix domain sockets or when no matching token is found.
#[must_use]
pub fn resolve_tcp_auth_token(
	endpoint: &Endpoint,
	agent_dir: Option<&Path>,
) -> Option<TcpAuthToken> {
	if !matches!(endpoint, Endpoint::Tcp { .. }) {
		return None;
	}
	if let Some(env_token) = TcpAuthToken::from_env() {
		return Some(env_token);
	}
	let dir = agent_dir?;
	let published = read_published_endpoint_record(dir)?;
	(published.endpoint == *endpoint)
		.then_some(published.auth_token)
		.flatten()
}

/// Resolves the user's home directory from environment values.
///
/// On Windows, `USERPROFILE` takes precedence over `HOME` to match Node/Bun's
/// `os.homedir()`, falling back to `HOME` and then `HOMEDRIVE` + `HOMEPATH`.
/// On Unix, `HOME` takes precedence and falls back to `USERPROFILE`.
pub fn resolve_home_dir(
	windows: bool,
	home: Option<OsString>,
	user_profile: Option<OsString>,
	home_drive: Option<OsString>,
	home_path: Option<OsString>,
) -> Option<PathBuf> {
	let non_empty = |val: Option<OsString>| val.filter(|v| !v.is_empty());
	let home = non_empty(home);
	let user_profile = non_empty(user_profile);
	if windows {
		if let Some(profile) = user_profile {
			return Some(PathBuf::from(profile));
		}
		if let Some(home) = home {
			return Some(PathBuf::from(home));
		}
		if let (Some(drive), Some(path)) = (non_empty(home_drive), non_empty(home_path)) {
			let mut combined = drive;
			combined.push(path);
			return Some(PathBuf::from(combined));
		}
		return None;
	}
	home.or(user_profile).map(PathBuf::from)
}

/// The active profile's agent directory, where the default socket and published
/// endpoint file live.
///
/// Mirrors the host's layout: `~/.veyyon/profiles/<profile>/agent` (or
/// `%USERPROFILE%\.veyyon\profiles\<profile>\agent` on Windows), with the
/// profile from `VEYYON_PROFILE` or `default`. `None` when there is no home
/// directory to build it under.
#[must_use]
pub fn default_agent_dir() -> Option<PathBuf> {
	let home = resolve_home_dir(
		cfg!(windows),
		env::var_os("HOME"),
		env::var_os("USERPROFILE"),
		env::var_os("HOMEDRIVE"),
		env::var_os("HOMEPATH"),
	)?;
	let profile = env::var(VEYYON_PROFILE_ENV)
		.ok()
		.filter(|p| !p.trim().is_empty())
		.unwrap_or_else(|| "default".to_string());
	Some(
		home
			.join(".veyyon")
			.join("profiles")
			.join(profile)
			.join("agent"),
	)
}

const fn host_binary_names(windows: bool) -> &'static [&'static str] {
	if windows {
		HOST_BINARY_NAMES_WINDOWS
	} else {
		HOST_BINARY_NAMES_UNIX
	}
}

/// Resolves the `veyyon` host executable from an explicit override or `PATH`.
pub fn find_host_binary(
	explicit_bin: Option<&OsStr>,
	path_var: Option<&OsStr>,
	windows: bool,
) -> Option<PathBuf> {
	if let Some(bin) = explicit_bin.filter(|b| !b.is_empty()) {
		return Some(PathBuf::from(bin));
	}
	let names = host_binary_names(windows);
	env::split_paths(path_var?)
		.flat_map(|dir| names.iter().map(move |name| dir.join(name)))
		.find(|candidate| candidate.is_file())
}

/// The `veyyon` binary to spawn: `VEYYON_BIN`, else the first matching binary
/// on `PATH` (`veyyon.exe` before shims on Windows; `veyyon` on Unix).
pub(super) fn host_binary() -> Option<PathBuf> {
	let explicit = env::var_os(VEYYON_BIN_ENV);
	let path_var = env::var_os("PATH");
	find_host_binary(explicit.as_deref(), path_var.as_deref(), cfg!(windows))
}
