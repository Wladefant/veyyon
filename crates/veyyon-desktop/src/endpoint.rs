use std::{
	fmt,
	path::{Path, PathBuf},
};

use thiserror::Error;

mod discovery;
mod published;
mod socket_path;
mod spawn;

pub use discovery::{
	AttachError, Attachment, VEYYON_BIN_ENV, VEYYON_PROFILE_ENV, accepts_connection,
	accepts_published_endpoint, connect_or_spawn, connect_or_spawn_published_with_wait,
};
pub use published::{
	PublishedEndpoint, default_agent_dir, gui_host_endpoint_path, parse_published_endpoint_content,
	read_published_endpoint, read_published_endpoint_record, resolve_tcp_auth_token,
};
pub use socket_path::{
	check_unix_path, gui_host_socket_path, runtime_directory, runtime_socket_path, unix_path_fits,
	unix_path_limit,
};
pub use spawn::{ChildHostHandle, HostSpawnError, SPAWN_WAIT_MS, spawn_child_host};

/// Environment variable used to discover the GUI host endpoint when not passed
/// explicitly.
pub const VEYYON_GUI_ENDPOINT_ENV: &str = "VEYYON_GUI_ENDPOINT";

/// Default socket filename within an agent profile directory.
pub const DEFAULT_SOCKET_FILENAME: &str = "gui-host.sock";

/// Default published endpoint filename within an agent profile directory.
/// Mirrors `ENDPOINT_FILENAME` in
/// `packages/coding-agent/src/gui-host/endpoint-file.ts`.
pub const DEFAULT_ENDPOINT_FILENAME: &str = "gui-host.endpoint";

/// Errors encountered while parsing or resolving host endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum EndpointError {
	#[error("Unix endpoint path must not be empty")]
	EmptyUnixPath,
	#[error("TCP endpoint must specify a port (e.g. tcp:127.0.0.1:7654): '{0}'")]
	MissingTcpPort(String),
	#[error("Invalid TCP port number: '{0}'")]
	InvalidTcpPort(String),
	#[error("Invalid TCP host in endpoint: '{0}'")]
	InvalidTcpHost(String),
	#[error(
		"Unix endpoint path is {bytes} bytes, over this platform's {limit}-byte limit, and a client \
		 cannot connect to it: {path}"
	)]
	UnixPathTooLong { path: String, bytes: usize, limit: usize },
	#[error(
		"No GUI host socket path fits this platform's {limit}-byte limit: tried {tried}. A client \
		 cannot connect to a longer path. Set XDG_RUNTIME_DIR to a short directory, or pass an \
		 explicit endpoint: --endpoint unix:/short/path.sock"
	)]
	NoSocketPathFits { tried: String, limit: usize },
}

/// Target socket connection descriptor for the desktop transport.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
	Unix { path: PathBuf },
	Tcp { host: String, port: u16 },
}

fn split_tcp_authority<'a>(
	written: &str,
	authority: &'a str,
) -> Result<(&'a str, &'a str), EndpointError> {
	if authority.starts_with('[') {
		let Some(closing) = authority.rfind(']') else {
			return Err(EndpointError::MissingTcpPort(written.to_string()));
		};
		let Some(port_str) = authority
			.get(closing + 1..)
			.and_then(|rest| rest.strip_prefix(':'))
		else {
			return Err(EndpointError::MissingTcpPort(written.to_string()));
		};
		let inner = &authority[1..closing];
		if inner.trim().is_empty() || inner.contains('[') || inner.contains(']') {
			return Err(EndpointError::InvalidTcpHost(written.to_string()));
		}
		return Ok((&authority[..=closing], port_str));
	}
	let Some((host_part, port_str)) = authority.rsplit_once(':') else {
		return Err(EndpointError::MissingTcpPort(written.to_string()));
	};
	if host_part.contains('[') || host_part.contains(']') {
		return Err(EndpointError::InvalidTcpHost(written.to_string()));
	}
	Ok((host_part, port_str))
}

impl Endpoint {
	/// Constructs the default unix endpoint for a given agent directory.
	pub fn default_unix(agent_dir: &Path) -> Result<Self, EndpointError> {
		Ok(Self::Unix { path: gui_host_socket_path(agent_dir)? })
	}

	/// Parses an endpoint string matching the host server grammar.
	///
	/// Recognizes:
	/// - `unix:<path>`: Unix domain socket at `<path>`
	/// - `tcp:<host>:<port>` (including bracketed IPv6 `tcp:[::1]:<port>`): TCP
	///   socket at `<host>:<port>`, defaulting host to `127.0.0.1` if empty
	/// - bare string: defaults to the unix socket inside `default_agent_dir`
	pub fn parse(written: &str, default_agent_dir: Option<&Path>) -> Result<Self, EndpointError> {
		if let Some(socket_path) = written.strip_prefix("unix:") {
			if socket_path.trim().is_empty() {
				return Err(EndpointError::EmptyUnixPath);
			}
			let path = PathBuf::from(socket_path);
			check_unix_path(&path)?;
			return Ok(Self::Unix { path });
		}

		if let Some(authority) = written.strip_prefix("tcp:") {
			let (host_part, port_str) = split_tcp_authority(written, authority)?;

			let host = if host_part.is_empty() {
				"127.0.0.1".to_string()
			} else {
				host_part.to_string()
			};

			let port = match port_str.parse::<i64>() {
				Ok(p) if (1..=65535).contains(&p) => match u16::try_from(p) {
					Ok(valid) => valid,
					Err(_) => return Err(EndpointError::InvalidTcpPort(port_str.to_string())),
				},
				_ => return Err(EndpointError::InvalidTcpPort(port_str.to_string())),
			};

			return Ok(Self::Tcp { host, port });
		}

		// Fallback to the default socket, which the host's own rule mirrors.
		match default_agent_dir {
			Some(dir) => Self::default_unix(dir),
			None => Ok(Self::Unix { path: PathBuf::from(DEFAULT_SOCKET_FILENAME) }),
		}
	}

	/// Resolves the endpoint following §8.12's priority:
	/// 1. Explicit endpoint string (CLI argument or option).
	/// 2. `VEYYON_GUI_ENDPOINT` environment variable.
	/// 3. On Unix: `<agent-dir>/gui-host.sock` (when present) before falling
	///    back to `<agent-dir>/gui-host.endpoint`, then the default Unix socket
	///    path. On Windows: `<agent-dir>/gui-host.endpoint` (when present and
	///    valid), then the default fallback.
	pub fn resolve(explicit: Option<&str>, agent_dir: &Path) -> Result<Self, EndpointError> {
		Self::resolve_for_platform(explicit, agent_dir, cfg!(unix))
	}

	/// Platform-parameterized endpoint resolution used by [`Self::resolve`] and
	/// cross-platform precedence tests.
	pub fn resolve_for_platform(
		explicit: Option<&str>,
		agent_dir: &Path,
		prefer_unix_socket: bool,
	) -> Result<Self, EndpointError> {
		if let Some(raw) = explicit {
			let trimmed = raw.trim();
			if !trimmed.is_empty() {
				return Self::parse(trimmed, Some(agent_dir));
			}
		}

		if let Ok(env_val) = std::env::var(VEYYON_GUI_ENDPOINT_ENV) {
			let trimmed = env_val.trim();
			if !trimmed.is_empty() {
				return Self::parse(trimmed, Some(agent_dir));
			}
		}

		if prefer_unix_socket {
			if let Ok(Self::Unix { path }) = Self::default_unix(agent_dir)
				&& path.exists()
			{
				return Ok(Self::Unix { path });
			}
			if let Some(published) = read_published_endpoint(agent_dir) {
				return Ok(published);
			}
			return Self::default_unix(agent_dir);
		}

		if let Some(published) = read_published_endpoint(agent_dir) {
			return Ok(published);
		}

		Self::default_unix(agent_dir)
	}

	/// Returns canonical formatted wire representation (`unix:<path>` or
	/// `tcp:<host>:<port>`).
	#[must_use]
	pub fn formatted(&self) -> String {
		match self {
			Self::Unix { path } => format!("unix:{}", path.display()),
			Self::Tcp { host, port } => {
				if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
					format!("tcp:[{host}]:{port}")
				} else {
					format!("tcp:{host}:{port}")
				}
			},
		}
	}
}

impl fmt::Display for Endpoint {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		write!(f, "{}", self.formatted())
	}
}

#[cfg(test)]
mod tests {
	use std::ffi::OsStr;

	use super::published::{find_host_binary, resolve_home_dir};

	#[test]
	fn resolve_home_dir_prefers_userprofile_on_windows_and_home_on_unix() {
		let win = resolve_home_dir(
			true,
			Some("C:\\unix-home".into()),
			Some("C:\\Users\\alice".into()),
			Some("C:".into()),
			Some("\\Users\\fallback".into()),
		);
		assert_eq!(win, Some(std::path::PathBuf::from("C:\\Users\\alice")));

		let win_drive_fallback = resolve_home_dir(
			true,
			Some(String::new().into()),
			None,
			Some("C:".into()),
			Some("\\Users\\alice".into()),
		);
		assert_eq!(win_drive_fallback, Some(std::path::PathBuf::from("C:\\Users\\alice")));

		let unix = resolve_home_dir(
			false,
			Some("/home/alice".into()),
			Some("C:\\Users\\alice".into()),
			None,
			None,
		);
		assert_eq!(unix, Some(std::path::PathBuf::from("/home/alice")));

		let unix_fallback = resolve_home_dir(false, None, Some("/users/alice".into()), None, None);
		assert_eq!(unix_fallback, Some(std::path::PathBuf::from("/users/alice")));
	}

	#[test]
	fn find_host_binary_prefers_veyyon_exe_on_windows_and_veyyon_on_unix() {
		let dir = veyyon_test_scratch::scratch_dir("bin-lookup");
		let unix_bin = dir.join("veyyon");
		let win_bin = dir.join("veyyon.exe");
		std::fs::write(&unix_bin, b"shim").expect("write unix shim");
		std::fs::write(&win_bin, b"exe").expect("write win exe");

		let path_var = std::env::join_paths([dir.path()]).expect("join PATH");
		assert_eq!(find_host_binary(None, Some(path_var.as_os_str()), true), Some(win_bin));
		assert_eq!(find_host_binary(None, Some(path_var.as_os_str()), false), Some(unix_bin));
		assert_eq!(
			find_host_binary(Some(OsStr::new("custom-veyyon")), Some(path_var.as_os_str()), true),
			Some(std::path::PathBuf::from("custom-veyyon"))
		);
	}
}
