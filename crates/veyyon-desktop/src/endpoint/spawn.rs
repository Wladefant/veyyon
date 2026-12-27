//! Child `veyyon gui` process spawning and readiness waiting (§8.11).

use std::{
	io::{BufRead, BufReader, Read},
	path::{Path, PathBuf},
	process::{Child, Command, Stdio},
	sync::mpsc,
	thread,
	time::{Duration, Instant},
};

use thiserror::Error;

use super::{
	Endpoint, EndpointError, PublishedEndpoint, VEYYON_BIN_ENV, accepts_connection,
	accepts_published_endpoint, default_agent_dir, published::host_binary,
	read_published_endpoint_record, resolve_tcp_auth_token,
};
use crate::transport::TcpAuthToken;

/// How long a spawned host is given to print its endpoint and accept a
/// connection (§8.11).
pub const SPAWN_WAIT_MS: u64 = 5000;

/// The line the host prints once it listens, followed by its endpoint.
const LISTENING_PREFIX: &str = "GUI engine host listening at ";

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
	pub endpoint:   Endpoint,
	/// Per-start authentication token when the host listens on TCP.
	pub auth_token: Option<TcpAuthToken>,
	/// The host's process id. The host outlives the window that started it,
	/// so the next window attaches instead of starting another.
	pub pid:        u32,
}

fn format_exit_detail(child: &mut Child, stderr_rx: &mpsc::Receiver<String>) -> String {
	let status = child
		.try_wait()
		.ok()
		.flatten()
		.map_or_else(|| "output closed".to_string(), |s| s.to_string());
	let stderr = stderr_rx
		.recv_timeout(Duration::from_millis(250))
		.unwrap_or_default();
	if stderr.trim().is_empty() {
		status
	} else {
		format!("{status}: {}", stderr.trim())
	}
}

pub(super) fn spawn_child_host_with_options(
	cwd: &Path,
	agent_dir: Option<&Path>,
	wait: Duration,
	stale: Option<&PublishedEndpoint>,
) -> Result<ChildHostHandle, HostSpawnError> {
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

	let deadline = Instant::now() + wait;
	let waited_ms = u64::try_from(wait.as_millis()).unwrap_or(SPAWN_WAIT_MS);
	let endpoint = loop {
		let remaining = deadline.saturating_duration_since(Instant::now());
		let slice = remaining.min(Duration::from_millis(50));
		match lines_rx.recv_timeout(slice) {
			Ok(line) => {
				if let Some(written) = line.strip_prefix(LISTENING_PREFIX) {
					break Endpoint::parse(written.trim(), None)?;
				}
			},
			Err(mpsc::RecvTimeoutError::Timeout) => {
				if let Some(dir) = agent_dir
					&& let Some(fresh) = read_published_endpoint_record(dir)
					&& stale != Some(&fresh)
					&& accepts_published_endpoint(&fresh)
				{
					let _ = thread::Builder::new()
						.name("veyyon-gui-drain".to_string())
						.spawn(move || for _ in lines_rx {});
					return Ok(ChildHostHandle {
						endpoint: fresh.endpoint,
						auth_token: fresh.auth_token,
						pid,
					});
				}
				if Instant::now() >= deadline {
					if let Ok(Some(_)) = child.try_wait() {
						return Err(HostSpawnError::ExitedBeforeListening(format_exit_detail(
							&mut child, &stderr_rx,
						)));
					}
					return Err(HostSpawnError::NoEndpointLine);
				}
			},
			Err(mpsc::RecvTimeoutError::Disconnected) => {
				return Err(HostSpawnError::ExitedBeforeListening(format_exit_detail(
					&mut child, &stderr_rx,
				)));
			},
		}
	};

	// Keep draining stdout after the endpoint line, for the host's lifetime.
	thread::Builder::new()
		.name("veyyon-gui-drain".to_string())
		.spawn(move || for _ in lines_rx {})
		.map_err(|err| HostSpawnError::SpawnFailed(bin, err.to_string()))?;

	let mut auth_token: Option<TcpAuthToken> = None;
	loop {
		if matches!(endpoint, Endpoint::Tcp { .. }) {
			if auth_token.is_none() {
				auth_token = resolve_tcp_auth_token(&endpoint, agent_dir);
			}
			if let Some(token) = auth_token.clone() {
				let candidate =
					PublishedEndpoint { endpoint: endpoint.clone(), auth_token: Some(token) };
				if accepts_published_endpoint(&candidate) {
					break;
				}
			}
		} else if accepts_connection(&endpoint) {
			break;
		}
		if Instant::now() >= deadline {
			return Err(HostSpawnError::NotListening { endpoint, waited_ms });
		}
		thread::sleep(Duration::from_millis(50));
	}

	Ok(ChildHostHandle { endpoint, auth_token, pid })
}

/// Starts `veyyon gui` as a detached child in `cwd` and waits for it to
/// listen.
///
/// The host prints the endpoint it bound; that line, not a path computed
/// here, is what the window attaches to, so the host's own profile and layout
/// rules decide where the socket is. The child's output is drained for its
/// lifetime so a later write never blocks it.
pub fn spawn_child_host(cwd: &Path) -> Result<ChildHostHandle, HostSpawnError> {
	let agent_dir = default_agent_dir();
	spawn_child_host_with_options(
		cwd,
		agent_dir.as_deref(),
		Duration::from_millis(SPAWN_WAIT_MS),
		None,
	)
}
