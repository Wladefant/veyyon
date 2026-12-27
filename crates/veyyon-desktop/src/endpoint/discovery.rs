//! Host process discovery, published endpoint lookup, and connect-or-spawn
//! attachment (§8.11).

use std::{
	env,
	ffi::{OsStr, OsString},
	io::{BufRead, BufReader, Read},
	net::{TcpStream, ToSocketAddrs},
	path::{Path, PathBuf},
	process::{Command, Stdio},
	sync::mpsc,
	thread,
	time::{Duration, Instant},
};

use thiserror::Error;

use super::{DEFAULT_ENDPOINT_FILENAME, Endpoint, EndpointError, VEYYON_GUI_ENDPOINT_ENV};

/// How long a spawned host is given to print its endpoint and accept a
/// connection (§8.11).
pub const SPAWN_WAIT_MS: u64 = 5000;

/// Environment variable naming the `veyyon` binary to spawn as the host, for
/// a checkout or an install that is not on `PATH`.
pub const VEYYON_BIN_ENV: &str = "VEYYON_BIN";

/// Environment variable naming the profile whose agent directory holds the
/// default socket or published endpoint file.
pub const VEYYON_PROFILE_ENV: &str = "VEYYON_PROFILE";

/// The line the host prints once it listens, followed by its endpoint.
const LISTENING_PREFIX: &str = "GUI engine host listening at ";

const HOST_BINARY_NAMES_WINDOWS: &[&str] = &["veyyon.exe", "veyyon.cmd", "veyyon.bat", "veyyon"];
const HOST_BINARY_NAMES_UNIX: &[&str] = &["veyyon"];

/// Errors encountered while spawning a child host process.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum HostSpawnError {
	#[error("no `veyyon` binary on PATH; install veyyon or set {VEYYON_BIN_ENV} to the binary")]
	NoBinary,
	#[error("failed to spawn `{0} gui`: {1}")]
	SpawnFailed(PathBuf, String),
	#[error("`veyyon gui` exited before it listened: {0}")]
	ExitedBeforeListening(String),
	#[error("`veyyon gui` printed no endpoint within {SPAWN_WAIT_MS}ms")]
	NoEndpointLine,
	#[error("`veyyon gui` printed an endpoint that does not parse: {0}")]
	BadEndpoint(#[from] EndpointError),
	#[error("`veyyon gui` reported {endpoint} but it accepted no connection within {waited_ms}ms")]
	NotListening { endpoint: Endpoint, waited_ms: u64 },
}

/// A host this window started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildHostHandle {
	/// Where the host listens, as it reported.
	pub endpoint: Endpoint,
	/// The host's process id. The host outlives the window that started it,
	/// so the next window attaches instead of starting another.
	pub pid:      u32,
}

/// Absolute path of the published endpoint file inside `agent_dir`.
///
/// Mirrors `guiHostEndpointPath` in
/// `packages/coding-agent/src/gui-host/endpoint-file.ts`.
#[must_use]
pub fn gui_host_endpoint_path(agent_dir: &Path) -> PathBuf {
	agent_dir.join(DEFAULT_ENDPOINT_FILENAME)
}

/// Reads the published endpoint from `<agent_dir>/gui-host.endpoint`, if
/// present and carrying a recognized `tcp:` or `unix:` endpoint.
///
/// Missing, empty, or malformed files return `None` so callers fall back to
/// probing the default socket or spawning a host.
#[must_use]
pub fn read_published_endpoint(agent_dir: &Path) -> Option<Endpoint> {
	let raw = std::fs::read_to_string(gui_host_endpoint_path(agent_dir)).ok()?;
	let trimmed = raw.trim();
	if !trimmed.starts_with("tcp:") && !trimmed.starts_with("unix:") {
		return None;
	}
	Endpoint::parse(trimmed, None).ok()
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
fn host_binary() -> Option<PathBuf> {
	let explicit = env::var_os(VEYYON_BIN_ENV);
	let path_var = env::var_os("PATH");
	find_host_binary(explicit.as_deref(), path_var.as_deref(), cfg!(windows))
}

/// Whether the endpoint accepts a connection right now.
#[must_use]
pub fn accepts_connection(endpoint: &Endpoint) -> bool {
	match endpoint {
		#[cfg(unix)]
		Endpoint::Unix { path } => std::os::unix::net::UnixStream::connect(path).is_ok(),
		#[cfg(not(unix))]
		Endpoint::Unix { .. } => false,
		Endpoint::Tcp { host, port } => {
			let Some(addr) = (host.as_str(), *port)
				.to_socket_addrs()
				.ok()
				.and_then(|mut addrs| addrs.next())
			else {
				return false;
			};
			TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
		},
	}
}

/// Starts `veyyon gui` as a detached child in `cwd` and waits for it to
/// listen.
///
/// The host prints the endpoint it bound; that line, not a path computed
/// here, is what the window attaches to, so the host's own profile and layout
/// rules decide where the socket is. The child's output is drained for its
/// lifetime so a later write never blocks it.
pub fn spawn_child_host(cwd: &Path) -> Result<ChildHostHandle, HostSpawnError> {
	let bin = host_binary().ok_or(HostSpawnError::NoBinary)?;
	let mut command = Command::new(&bin);
	command
		.arg("gui")
		.current_dir(cwd)
		.stdin(Stdio::null())
		.stdout(Stdio::piped())
		.stderr(Stdio::piped());
	#[cfg(unix)]
	{
		use std::os::unix::process::CommandExt as _;
		// Its own process group, so the window's terminal signals do not
		// reach a host other windows will attach to.
		command.process_group(0);
	}
	#[cfg(windows)]
	{
		use std::os::windows::process::CommandExt as _;
		const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
		const CREATE_NO_WINDOW: u32 = 0x0800_0000;
		// Its own process group so console Ctrl+C does not kill a shared host,
		// and no flashing console window when launched from the desktop GUI.
		command.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
	}
	let mut child = command
		.spawn()
		.map_err(|err| HostSpawnError::SpawnFailed(bin.clone(), err.to_string()))?;
	let pid = child.id();

	let Some(stdout) = child.stdout.take() else {
		return Err(HostSpawnError::SpawnFailed(bin, "stdout was not piped".to_string()));
	};
	let Some(stderr) = child.stderr.take() else {
		return Err(HostSpawnError::SpawnFailed(bin, "stderr was not piped".to_string()));
	};

	let (lines_tx, lines_rx) = mpsc::channel::<String>();
	thread::Builder::new()
		.name("veyyon-gui-stdout".to_string())
		.spawn(move || {
			for line in BufReader::new(stdout).lines().map_while(Result::ok) {
				// The child may become ready after the startup deadline.
				// Keep its pipe open even after the waiting caller returns.
				let _ = lines_tx.send(line);
			}
		})
		.map_err(|err| HostSpawnError::SpawnFailed(bin.clone(), err.to_string()))?;
	let (stderr_tx, stderr_rx) = mpsc::channel::<String>();
	thread::Builder::new()
		.name("veyyon-gui-stderr".to_string())
		.spawn(move || {
			let mut text = String::new();
			let _ = BufReader::new(stderr).read_to_string(&mut text);
			let _ = stderr_tx.send(text);
		})
		.map_err(|err| HostSpawnError::SpawnFailed(bin.clone(), err.to_string()))?;

	let started = Instant::now();
	let deadline = started + Duration::from_millis(SPAWN_WAIT_MS);
	let endpoint = loop {
		let remaining = deadline.saturating_duration_since(Instant::now());
		match lines_rx.recv_timeout(remaining) {
			Ok(line) => {
				if let Some(written) = line.strip_prefix(LISTENING_PREFIX) {
					break Endpoint::parse(written.trim(), None)?;
				}
			},
			Err(mpsc::RecvTimeoutError::Timeout) => return Err(HostSpawnError::NoEndpointLine),
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				let status = child
					.try_wait()
					.ok()
					.flatten()
					.map_or_else(|| "output closed".to_string(), |s| s.to_string());
				let stderr = stderr_rx
					.recv_timeout(Duration::from_millis(250))
					.unwrap_or_default();
				return Err(HostSpawnError::ExitedBeforeListening(if stderr.trim().is_empty() {
					status
				} else {
					format!("{status}: {}", stderr.trim())
				}));
			},
		}
	};

	// Keep draining stdout after the endpoint line, for the host's lifetime.
	thread::Builder::new()
		.name("veyyon-gui-drain".to_string())
		.spawn(move || for _ in lines_rx {})
		.map_err(|err| HostSpawnError::SpawnFailed(bin, err.to_string()))?;

	while !accepts_connection(&endpoint) {
		if Instant::now() >= deadline {
			return Err(HostSpawnError::NotListening { endpoint, waited_ms: SPAWN_WAIT_MS });
		}
		thread::sleep(Duration::from_millis(50));
	}

	Ok(ChildHostHandle { endpoint, pid })
}

/// Errors from resolving where the window attaches.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AttachError {
	#[error(transparent)]
	Endpoint(#[from] EndpointError),
	#[error(
		"no home directory, so no default socket; pass --endpoint or set {VEYYON_GUI_ENDPOINT_ENV}"
	)]
	NoAgentDir,
	#[error(transparent)]
	HostSpawn(#[from] HostSpawnError),
}

/// The target endpoint and the outcome of starting a host when required.
/// A startup failure does not prevent transport retries against the target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attachment {
	pub endpoint: Endpoint,
	pub spawned:  Result<Option<ChildHostHandle>, HostSpawnError>,
}

/// Resolves the connect-or-spawn topology (§8.11).
///
/// An explicit endpoint, from the flag or `VEYYON_GUI_ENDPOINT`, is attached
/// to as given and never spawns. Otherwise `<agent-dir>/gui-host.endpoint` is
/// checked, followed by the profile's default Unix socket on Unix, and a host
/// is started in `cwd` when nothing answers.
pub fn connect_or_spawn(explicit: Option<&str>, cwd: &Path) -> Result<Attachment, AttachError> {
	let explicit_given = explicit.is_some_and(|e| !e.trim().is_empty())
		|| env::var(VEYYON_GUI_ENDPOINT_ENV).is_ok_and(|e| !e.trim().is_empty());
	let agent_dir = default_agent_dir();
	if explicit_given {
		let endpoint =
			Endpoint::resolve(explicit, agent_dir.as_deref().unwrap_or_else(|| Path::new(".")))?;
		return Ok(Attachment { endpoint, spawned: Ok(None) });
	}

	let agent_dir = agent_dir.ok_or(AttachError::NoAgentDir)?;
	if let Some(published) = read_published_endpoint(&agent_dir)
		&& accepts_connection(&published)
	{
		return Ok(Attachment { endpoint: published, spawned: Ok(None) });
	}

	#[cfg(unix)]
	{
		let endpoint = Endpoint::default_unix(&agent_dir)?;
		if accepts_connection(&endpoint) {
			return Ok(Attachment { endpoint, spawned: Ok(None) });
		}
		let spawned = spawn_child_host(cwd);
		let endpoint = match &spawned {
			Ok(child) => child.endpoint.clone(),
			Err(HostSpawnError::NotListening { endpoint, .. }) => endpoint.clone(),
			Err(_) => endpoint,
		};
		Ok(Attachment { endpoint, spawned: spawned.map(Some) })
	}

	#[cfg(not(unix))]
	{
		match spawn_child_host(cwd) {
			Ok(child) => {
				let endpoint = child.endpoint.clone();
				Ok(Attachment { endpoint, spawned: Ok(Some(child)) })
			},
			Err(HostSpawnError::NotListening { endpoint, waited_ms }) => Ok(Attachment {
				endpoint: endpoint.clone(),
				spawned:  Err(HostSpawnError::NotListening { endpoint, waited_ms }),
			}),
			Err(HostSpawnError::NoEndpointLine) => {
				if let Some(published) = read_published_endpoint(&agent_dir)
					&& matches!(published, Endpoint::Tcp { .. })
				{
					return Ok(Attachment {
						endpoint: published,
						spawned:  Err(HostSpawnError::NoEndpointLine),
					});
				}
				Err(AttachError::HostSpawn(HostSpawnError::NoEndpointLine))
			},
			Err(error) => Err(AttachError::HostSpawn(error)),
		}
	}
}
