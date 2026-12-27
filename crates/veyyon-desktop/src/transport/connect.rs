//! Platform-gated socket connection and target addressing for [`Endpoint`].
//!
//! Unix platforms connect to both TCP and Unix domain sockets. Non-Unix
//! platforms (Windows) connect over TCP and return
//! [`io::ErrorKind::Unsupported`] for Unix domain socket endpoints so the
//! transport surfaces a fatal diagnostic immediately instead of retrying a
//! transport the platform cannot open.

use std::{io, path::PathBuf};

use crate::{
	endpoint::{Endpoint, PublishedEndpoint},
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
	/// TCP).
	Fixed { endpoint: Endpoint, auth_token: Option<TcpAuthToken> },
	/// Re-read `<agent_dir>/gui-host.endpoint` on each connection attempt until
	/// a fresh published endpoint (distinct from any `stale` record that already
	/// failed the probe) becomes available.
	PublishedFile { agent_dir: PathBuf, stale: Option<PublishedEndpoint> },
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
