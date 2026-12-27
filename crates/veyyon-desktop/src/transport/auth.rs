//! Mutual HMAC-SHA256 wire handshake for loopback TCP GUI host connections.
//!
//! Neither side transmits the raw 256-bit secret over the socket:
//! 1. Client sends
//!    `{"type":"tcp_auth","version":1,"nonce":"<n>","proof":"<c>"}`.
//! 2. Server verifies `<c>` in constant time (dropping the socket immediately
//!    on failure) and replies
//!    `{"type":"tcp_auth_ok","version":1,"proof":"<s>"}`.
//! 3. Client verifies `<s>` in constant time before dispatching any
//!    `HostAction`.
//!
//! Unix domain sockets rely on filesystem permissions and bypass this layer.

use std::{
	io::{self, Read, Write},
	sync::atomic::{AtomicU64, Ordering},
	time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::auth_token::{TcpAuthToken, compute_client_proof, encode_hex, verify_server_proof};

/// Wire version of the loopback TCP mutual-authentication handshake.
pub const TCP_AUTH_PROTOCOL_VERSION: u32 = 1;

/// Maximum pre-authentication response line length accepted from a TCP peer.
pub const MAX_TCP_AUTH_FRAME_BYTES: usize = 4096;

/// Maximum duration to wait for a TCP peer to prove host identity.
pub const TCP_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Shorter timeout used while probing a published TCP endpoint during
/// discovery.
pub const TCP_PROBE_TIMEOUT: Duration = Duration::from_millis(500);

static NONCE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Outcome when client-side TCP mutual authentication does not complete.
#[derive(Debug)]
pub enum TcpAuthFailure {
	/// Peer closed the connection before sending any bytes (clean EOF).
	PeerClosed,
	/// Peer failed to send a valid server proof within the auth timeout.
	Timeout,
	/// Peer sent an invalid, non-veyyon, or mismatched authentication response.
	Rejected(String),
	/// Underlying socket I/O error before handshake completion.
	Io(io::Error),
}

#[derive(Serialize)]
struct TcpAuthClientFrame<'a> {
	#[serde(rename = "type")]
	kind:    &'static str,
	version: u32,
	nonce:   &'a str,
	proof:   String,
}

#[derive(Deserialize)]
struct TcpAuthServerFrame {
	#[serde(rename = "type")]
	kind:    String,
	version: u32,
	proof:   String,
}

fn generate_nonce() -> String {
	let counter = NONCE_COUNTER.fetch_add(1, Ordering::Relaxed);
	let pid = std::process::id();
	let now_nanos = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0u128, |d| d.as_nanos());
	let mut hasher = Sha256::new();
	hasher.update(pid.to_le_bytes());
	hasher.update(counter.to_le_bytes());
	hasher.update(now_nanos.to_le_bytes());
	let digest = hasher.finalize();
	encode_hex(&digest[..16])
}

fn encode_client_auth_line(token: &TcpAuthToken, nonce: &str) -> Result<Vec<u8>, TcpAuthFailure> {
	let frame = TcpAuthClientFrame {
		kind: "tcp_auth",
		version: TCP_AUTH_PROTOCOL_VERSION,
		nonce,
		proof: compute_client_proof(token, nonce),
	};
	let mut encoded = serde_json::to_vec(&frame)
		.map_err(|_| TcpAuthFailure::Rejected("failed to encode TCP auth frame".to_string()))?;
	encoded.push(b'\n');
	Ok(encoded)
}

fn verify_server_ack_line(
	line: &[u8],
	token: &TcpAuthToken,
	nonce: &str,
) -> Result<(), TcpAuthFailure> {
	let text = std::str::from_utf8(line)
		.map_err(|_| TcpAuthFailure::Rejected("TCP peer sent non-UTF-8 auth response".to_string()))?;
	let trimmed = text.trim();
	let ack: TcpAuthServerFrame = serde_json::from_str(trimmed).map_err(|_| {
		TcpAuthFailure::Rejected(
			"TCP peer is not an authenticated veyyon GUI host (unexpected handshake response)"
				.to_string(),
		)
	})?;
	if ack.kind != "tcp_auth_ok"
		|| ack.version != TCP_AUTH_PROTOCOL_VERSION
		|| !verify_server_proof(token, nonce, &ack.proof)
	{
		return Err(TcpAuthFailure::Rejected(
			"TCP host authentication failed: server proof mismatch".to_string(),
		));
	}
	Ok(())
}

/// Performs the client side of mutual TCP authentication on `stream`.
///
/// Returns any pipelined bytes that arrived immediately after the server's
/// `tcp_auth_ok\n` line so the caller can feed them into `FrameDecoder`.
pub async fn authenticate_tcp_client<S>(
	stream: &mut S,
	token: &TcpAuthToken,
	timeout: Duration,
) -> Result<Vec<u8>, TcpAuthFailure>
where
	S: AsyncRead + AsyncWrite + Unpin,
{
	let nonce = generate_nonce();
	let request = encode_client_auth_line(token, &nonce)?;

	tokio::time::timeout(timeout, async {
		stream
			.write_all(&request)
			.await
			.map_err(TcpAuthFailure::Io)?;
		stream.flush().await.map_err(TcpAuthFailure::Io)?;

		let mut buf = Vec::with_capacity(256);
		let mut chunk = [0u8; 512];
		loop {
			if let Some(newline_idx) = buf.iter().position(|&b| b == b'\n') {
				if newline_idx > MAX_TCP_AUTH_FRAME_BYTES {
					return Err(TcpAuthFailure::Rejected(
						"TCP peer sent an oversized auth response".to_string(),
					));
				}
				verify_server_ack_line(&buf[..newline_idx], token, &nonce)?;
				return Ok(buf[newline_idx + 1..].to_vec());
			}
			if buf.len() > MAX_TCP_AUTH_FRAME_BYTES {
				return Err(TcpAuthFailure::Rejected(
					"TCP peer sent an oversized auth response".to_string(),
				));
			}
			let n = stream.read(&mut chunk).await.map_err(TcpAuthFailure::Io)?;
			if n == 0 {
				return if buf.is_empty() {
					Err(TcpAuthFailure::PeerClosed)
				} else {
					Err(TcpAuthFailure::Rejected(
						"TCP peer closed before completing authentication".to_string(),
					))
				};
			}
			buf.extend_from_slice(&chunk[..n]);
		}
	})
	.await
	.map_err(|_| TcpAuthFailure::Timeout)?
}

/// Blocking mutual-auth probe used during discovery to verify that a published
/// TCP endpoint belongs to the live `veyyon gui` holding `token`.
#[must_use]
pub fn probe_tcp_auth_blocking(
	stream: &mut std::net::TcpStream,
	token: &TcpAuthToken,
	timeout: Duration,
) -> bool {
	if stream.set_read_timeout(Some(timeout)).is_err()
		|| stream.set_write_timeout(Some(timeout)).is_err()
	{
		return false;
	}
	let nonce = generate_nonce();
	let Ok(request) = encode_client_auth_line(token, &nonce) else {
		return false;
	};
	if stream.write_all(&request).is_err() || stream.flush().is_err() {
		return false;
	}
	let mut buf = Vec::with_capacity(256);
	let mut chunk = [0u8; 512];
	loop {
		if let Some(newline_idx) = buf.iter().position(|&b| b == b'\n') {
			return newline_idx <= MAX_TCP_AUTH_FRAME_BYTES
				&& verify_server_ack_line(&buf[..newline_idx], token, &nonce).is_ok();
		}
		if buf.len() > MAX_TCP_AUTH_FRAME_BYTES {
			return false;
		}
		match stream.read(&mut chunk) {
			Ok(0) | Err(_) => return false,
			Ok(n) => buf.extend_from_slice(&chunk[..n]),
		}
	}
}
