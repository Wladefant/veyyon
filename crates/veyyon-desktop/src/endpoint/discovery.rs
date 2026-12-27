//! Host connection probing and connect-or-spawn attachment (§8.11).

use std::{
	env,
	net::{TcpStream, ToSocketAddrs},
	path::Path,
	time::{Duration, Instant},
};

use thiserror::Error;

use super::{
	ChildHostHandle, Endpoint, EndpointError, HostSpawnError, PublishedEndpoint, SPAWN_WAIT_MS,
	VEYYON_GUI_ENDPOINT_ENV, default_agent_dir, read_published_endpoint_record,
	resolve_tcp_auth_token, spawn::spawn_child_host_with_options,
};
use crate::transport::{
	TCP_PROBE_TIMEOUT, TcpAuthToken, TransportTarget, probe_tcp_auth_blocking, tcp_connect_target,
};

/// Environment variable naming the `veyyon` binary to spawn as the host, for
/// a checkout or an install that is not on `PATH`.
pub const VEYYON_BIN_ENV: &str = "VEYYON_BIN";

/// Environment variable naming the profile whose agent directory holds the
/// default socket or published endpoint file.
pub const VEYYON_PROFILE_ENV: &str = "VEYYON_PROFILE";

/// Whether the endpoint accepts a socket connection right now.
#[must_use]
pub fn accepts_connection(endpoint: &Endpoint) -> bool {
	match endpoint {
		#[cfg(unix)]
		Endpoint::Unix { path } => std::os::unix::net::UnixStream::connect(path).is_ok(),
		#[cfg(not(unix))]
		Endpoint::Unix { .. } => false,
		Endpoint::Tcp { host, port } => {
			let Some(addr) = tcp_connect_target(host, *port)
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

/// Whether a published endpoint accepts a connection and, for TCP endpoints,
/// proves possession of its published authentication token.
#[must_use]
pub fn accepts_published_endpoint(published: &PublishedEndpoint) -> bool {
	match &published.endpoint {
		Endpoint::Unix { .. } => accepts_connection(&published.endpoint),
		Endpoint::Tcp { host, port } => {
			let Some(token) = published.auth_token.as_ref() else {
				return false;
			};
			let Some(addr) = tcp_connect_target(host, *port)
				.to_socket_addrs()
				.ok()
				.and_then(|mut addrs| addrs.next())
			else {
				return false;
			};
			let deadline = Instant::now() + TCP_PROBE_TIMEOUT;
			let Ok(mut stream) = TcpStream::connect_timeout(&addr, TCP_PROBE_TIMEOUT) else {
				return false;
			};
			let remaining = deadline.saturating_duration_since(Instant::now());
			if remaining.is_zero() {
				return false;
			}
			probe_tcp_auth_blocking(&mut stream, token, remaining)
		},
	}
}

/// Errors from resolving where the window attaches.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum AttachError {
	#[error(transparent)]
	Endpoint(#[from] EndpointError),
	#[error(
		"no home directory, so no default host endpoint; pass --endpoint or set \
		 {VEYYON_GUI_ENDPOINT_ENV}"
	)]
	NoAgentDir,
	#[error(transparent)]
	HostSpawn(#[from] HostSpawnError),
}

/// The target endpoint (or published-endpoint discovery source) and the outcome
/// of starting a host when required.
///
/// On Unix, a startup failure still retries the profile's default socket; on
/// Windows (TCP), a live slow-starting host retries by re-reading
/// `<agent-dir>/gui-host.endpoint` until a fresh endpoint is published, while
/// terminal spawn errors surface via [`AttachError::HostSpawn`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attachment {
	pub endpoint: Option<Endpoint>,
	pub target:   TransportTarget,
	pub spawned:  Result<Option<ChildHostHandle>, HostSpawnError>,
}

/// Published-endpoint discovery and connect-or-spawn flow used on Windows
/// (and directly exercisable in cross-platform tests with a custom wait).
pub fn connect_or_spawn_published_with_wait(
	agent_dir: &Path,
	cwd: &Path,
	wait: Duration,
) -> Result<Attachment, AttachError> {
	let prior_published = read_published_endpoint_record(agent_dir);
	if let Some(published) = prior_published.as_ref()
		&& accepts_published_endpoint(published)
	{
		return Ok(Attachment {
			endpoint: Some(published.endpoint.clone()),
			target:   TransportTarget::PublishedFile {
				agent_dir: agent_dir.to_path_buf(),
				stale:     None,
			},
			spawned:  Ok(None),
		});
	}

	let stale = prior_published;
	match spawn_child_host_with_options(cwd, Some(agent_dir), wait, stale.as_ref()) {
		Ok(child) => Ok(Attachment {
			endpoint: Some(child.endpoint.clone()),
			target:   TransportTarget::PublishedFile { agent_dir: agent_dir.to_path_buf(), stale },
			spawned:  Ok(Some(child)),
		}),
		Err(HostSpawnError::NotListening { endpoint, waited_ms }) => {
			let target = if matches!(endpoint, Endpoint::Tcp { .. }) {
				TransportTarget::PublishedFile { agent_dir: agent_dir.to_path_buf(), stale }
			} else {
				TransportTarget::Fixed { endpoint: endpoint.clone(), auth_token: None }
			};
			Ok(Attachment {
				endpoint: Some(endpoint.clone()),
				target,
				spawned: Err(HostSpawnError::NotListening { endpoint, waited_ms }),
			})
		},
		Err(HostSpawnError::NoEndpointLine) => {
			// Never return a stale published endpoint that already failed the
			// probe. Keep waiting for the live spawned host by re-reading
			// `<agent-dir>/gui-host.endpoint` on transport retries.
			if let Some(fresh) = read_published_endpoint_record(agent_dir)
				&& stale.as_ref() != Some(&fresh)
				&& accepts_published_endpoint(&fresh)
			{
				return Ok(Attachment {
					endpoint: Some(fresh.endpoint),
					target:   TransportTarget::PublishedFile {
						agent_dir: agent_dir.to_path_buf(),
						stale,
					},
					spawned:  Ok(None),
				});
			}
			Ok(Attachment {
				endpoint: None,
				target:   TransportTarget::PublishedFile { agent_dir: agent_dir.to_path_buf(), stale },
				spawned:  Err(HostSpawnError::NoEndpointLine),
			})
		},
		Err(error) => Err(AttachError::HostSpawn(error)),
	}
}

/// Resolves the connect-or-spawn topology (§8.11).
///
/// An explicit endpoint, from the flag or `VEYYON_GUI_ENDPOINT`, is attached
/// to as given and never spawns. On Unix, the profile's default Unix socket is
/// tried first, then `<agent-dir>/gui-host.endpoint`, and a host is started in
/// `cwd` when nothing answers. On Windows, `<agent-dir>/gui-host.endpoint` is
/// probed with mutual TCP authentication before starting a child host.
pub fn connect_or_spawn(explicit: Option<&str>, cwd: &Path) -> Result<Attachment, AttachError> {
	let explicit_given = explicit.is_some_and(|e| !e.trim().is_empty())
		|| env::var(VEYYON_GUI_ENDPOINT_ENV).is_ok_and(|e| !e.trim().is_empty());
	let agent_dir = default_agent_dir();
	if explicit_given {
		let endpoint =
			Endpoint::resolve(explicit, agent_dir.as_deref().unwrap_or_else(|| Path::new(".")))?;
		let target = if let (Endpoint::Tcp { .. }, Some(dir)) = (&endpoint, agent_dir) {
			TransportTarget::ExplicitPublishedToken {
				endpoint:   endpoint.clone(),
				auth_token: TcpAuthToken::from_env(),
				agent_dir:  dir,
			}
		} else {
			let auth_token = resolve_tcp_auth_token(&endpoint, None);
			TransportTarget::Fixed { endpoint: endpoint.clone(), auth_token }
		};
		return Ok(Attachment { endpoint: Some(endpoint), target, spawned: Ok(None) });
	}

	let agent_dir = agent_dir.ok_or(AttachError::NoAgentDir)?;

	#[cfg(unix)]
	{
		let default_endpoint = Endpoint::default_unix(&agent_dir)?;
		if accepts_connection(&default_endpoint) {
			return Ok(Attachment {
				endpoint: Some(default_endpoint.clone()),
				target:   TransportTarget::Fixed { endpoint: default_endpoint, auth_token: None },
				spawned:  Ok(None),
			});
		}
		if let Some(published) = read_published_endpoint_record(&agent_dir)
			&& accepts_published_endpoint(&published)
		{
			return Ok(Attachment {
				endpoint: Some(published.endpoint),
				target:   TransportTarget::PublishedFile { agent_dir, stale: None },
				spawned:  Ok(None),
			});
		}
		let spawned = spawn_child_host_with_options(
			cwd,
			Some(&agent_dir),
			Duration::from_millis(SPAWN_WAIT_MS),
			None,
		);
		let (endpoint, target) = match &spawned {
			Ok(child) if matches!(child.endpoint, Endpoint::Tcp { .. }) => {
				(child.endpoint.clone(), TransportTarget::PublishedFile {
					agent_dir: agent_dir.clone(),
					stale:     None,
				})
			},
			Ok(child) => (child.endpoint.clone(), TransportTarget::Fixed {
				endpoint:   child.endpoint.clone(),
				auth_token: child.auth_token.clone(),
			}),
			Err(HostSpawnError::NotListening { endpoint, .. })
				if matches!(endpoint, Endpoint::Tcp { .. }) =>
			{
				(endpoint.clone(), TransportTarget::PublishedFile {
					agent_dir: agent_dir.clone(),
					stale:     None,
				})
			},
			Err(HostSpawnError::NotListening { endpoint, .. }) => {
				(endpoint.clone(), TransportTarget::Fixed {
					endpoint:   endpoint.clone(),
					auth_token: None,
				})
			},
			Err(_) => (default_endpoint.clone(), TransportTarget::Fixed {
				endpoint:   default_endpoint,
				auth_token: None,
			}),
		};
		Ok(Attachment { endpoint: Some(endpoint), target, spawned: spawned.map(Some) })
	}

	#[cfg(not(unix))]
	{
		connect_or_spawn_published_with_wait(&agent_dir, cwd, Duration::from_millis(SPAWN_WAIT_MS))
	}
}
