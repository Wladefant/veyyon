//! Platform-gated socket connection for [`Endpoint`].
//!
//! Unix platforms connect to both TCP and Unix domain sockets. Non-Unix
//! platforms (Windows) connect over TCP and return
//! [`io::ErrorKind::Unsupported`] for Unix domain socket endpoints so the
//! transport surfaces a fatal diagnostic immediately instead of retrying a
//! transport the platform cannot open.

use std::io;

use crate::endpoint::Endpoint;

#[cfg(unix)]
pub type TransportStream =
	tokio_util::either::Either<tokio::net::TcpStream, tokio::net::UnixStream>;

#[cfg(not(unix))]
pub type TransportStream = tokio::net::TcpStream;

/// Connects to `endpoint` using the platform's supported transport.
#[cfg(unix)]
pub async fn connect_endpoint(endpoint: &Endpoint) -> io::Result<TransportStream> {
	match endpoint {
		Endpoint::Tcp { host, port } => tokio::net::TcpStream::connect((host.as_str(), *port))
			.await
			.map(tokio_util::either::Either::Left),
		Endpoint::Unix { path } => tokio::net::UnixStream::connect(path)
			.await
			.map(tokio_util::either::Either::Right),
	}
}

/// Connects to `endpoint` using the platform's supported transport.
#[cfg(not(unix))]
pub async fn connect_endpoint(endpoint: &Endpoint) -> io::Result<TransportStream> {
	match endpoint {
		Endpoint::Tcp { host, port } => tokio::net::TcpStream::connect((host.as_str(), *port)).await,
		Endpoint::Unix { path } => Err(io::Error::new(
			io::ErrorKind::Unsupported,
			format!(
				"Unix domain socket endpoints are not supported on this platform: {}",
				path.display()
			),
		)),
	}
}
