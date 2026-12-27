//! Platform-gated socket connection and target addressing for [`Endpoint`].
//!
//! Unix platforms connect to both TCP and Unix domain sockets. Non-Unix
//! platforms (Windows) connect over TCP and return
//! [`io::ErrorKind::Unsupported`] for Unix domain socket endpoints so the
//! transport surfaces a fatal diagnostic immediately instead of retrying a
//! transport the platform cannot open.

use std::{io, path::PathBuf};

use crate::{
	endpoint::{
		Endpoint, PublishedEndpoint, read_published_endpoint_record, resolve_tcp_auth_token,
	},
	transport::TcpAuthToken,
};

#[cfg(unix)]
pub type TransportStream =
	tokio_util::either::Either<tokio::net::TcpStream, tokio::net::UnixStream>;

#[cfg(not(unix))]
pub type TransportStream = tokio::net::TcpStream;

/// Connection target passed to the background transport supervisor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportTarget {
	/// Connect to a fixed endpoint (with a mutual-auth token when `endpoint` is
	/// TCP). TCP endpoints with `auth_token: None` fail closed immediately.
	Fixed { endpoint: Endpoint, auth_token: Option<TcpAuthToken> },
	/// Connect to an explicit endpoint while resolving (and refreshing on
	/// reconnect) its TCP auth token from `VEYYON_GUI_AUTH_TOKEN` or a matching
	/// `<agent_dir>/gui-host.endpoint` file. When no matching token has been
	/// published yet, waits and retries instead of failing fatally immediately.
	ExplicitPublishedToken {
		endpoint:   Endpoint,
		auth_token: Option<TcpAuthToken>,
		agent_dir:  PathBuf,
	},
	/// Re-read `<agent_dir>/gui-host.endpoint` on each connection attempt until
	/// a fresh published endpoint (distinct from any `stale` record that already
	/// failed the probe) becomes available, and pick up new port + token values
	/// across host restarts.
	PublishedFile { agent_dir: PathBuf, stale: Option<PublishedEndpoint> },
}

pub(super) enum ResolvedTarget {
	Ready { endpoint: Endpoint, auth_token: Option<TcpAuthToken> },
	Waiting(String),
	Fatal(String),
}

pub(super) fn resolve_target(target: &TransportTarget) -> ResolvedTarget {
	match target {
		TransportTarget::Fixed { endpoint, auth_token } => {
			if matches!(endpoint, Endpoint::Tcp { .. }) && auth_token.is_none() {
				return ResolvedTarget::Fatal(
					"TCP GUI host endpoint requires an authentication token".to_string(),
				);
			}
			ResolvedTarget::Ready { endpoint: endpoint.clone(), auth_token: auth_token.clone() }
		},
		TransportTarget::ExplicitPublishedToken { endpoint, auth_token, agent_dir } => {
			if matches!(endpoint, Endpoint::Tcp { .. }) {
				let resolved = auth_token
					.clone()
					.or_else(|| resolve_tcp_auth_token(endpoint, Some(agent_dir)));
				match resolved {
					Some(token) => {
						ResolvedTarget::Ready { endpoint: endpoint.clone(), auth_token: Some(token) }
					},
					None => ResolvedTarget::Waiting(
						"Waiting for GUI host authentication token to be published".to_string(),
					),
				}
			} else {
				ResolvedTarget::Ready { endpoint: endpoint.clone(), auth_token: None }
			}
		},
		TransportTarget::PublishedFile { agent_dir, stale } => {
			match read_published_endpoint_record(agent_dir) {
				Some(published) if stale.as_ref() != Some(&published) => ResolvedTarget::Ready {
					endpoint:   published.endpoint,
					auth_token: published.auth_token,
				},
				_ => ResolvedTarget::Waiting("Waiting for GUI host to publish endpoint".to_string()),
			}
		},
	}
}

pub(super) fn published_record_rotated(
	target: &TransportTarget,
	endpoint: &Endpoint,
	auth_token: Option<&TcpAuthToken>,
) -> bool {
	let TransportTarget::PublishedFile { agent_dir, .. } = target else {
		return false;
	};
	let attempted =
		PublishedEndpoint { endpoint: endpoint.clone(), auth_token: auth_token.cloned() };
	read_published_endpoint_record(agent_dir).is_some_and(|current| current != attempted)
}

/// Formats `host` and `port` as a `host:port` TCP connect target.
///
/// Preserves brackets on bracketed IPv6 literals (e.g. `[::1]:7654`) and
/// brackets bare IPv6 literals (e.g. `::1` -> `[::1]:7654`) so `ToSocketAddrs`
/// and `tokio::net::TcpStream::connect` resolve them on every platform.
#[must_use]
pub fn tcp_connect_target(host: &str, port: u16) -> String {
	if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
		format!("[{host}]:{port}")
	} else {
		format!("{host}:{port}")
	}
}

/// Connects to `endpoint` using the platform's supported transport.
#[cfg(unix)]
pub async fn connect_endpoint(endpoint: &Endpoint) -> io::Result<TransportStream> {
	match endpoint {
		Endpoint::Tcp { host, port } => {
			tokio::net::TcpStream::connect(tcp_connect_target(host, *port))
				.await
				.map(tokio_util::either::Either::Left)
		},
		Endpoint::Unix { path } => tokio::net::UnixStream::connect(path)
			.await
			.map(tokio_util::either::Either::Right),
	}
}

/// Connects to `endpoint` using the platform's supported transport.
#[cfg(not(unix))]
pub async fn connect_endpoint(endpoint: &Endpoint) -> io::Result<TransportStream> {
	match endpoint {
		Endpoint::Tcp { host, port } => {
			tokio::net::TcpStream::connect(tcp_connect_target(host, *port)).await
		},
		Endpoint::Unix { path } => Err(io::Error::new(
			io::ErrorKind::Unsupported,
			format!(
				"Unix domain socket endpoints are not supported on this platform: {}",
				path.display()
			),
		)),
	}
}
