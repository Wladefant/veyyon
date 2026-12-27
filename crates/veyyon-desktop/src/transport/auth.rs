//! Challenge-response mutual HMAC-SHA256 wire handshake for loopback TCP GUI
//! host connections.
//!
//! Neither side transmits the raw 256-bit secret over the socket:
//! 1. Immediately on accept, server sends a fresh single-use 256-bit challenge:
//!    `{"type":"tcp_auth_challenge","version":1,"nonce":"<s_nonce>"}`.
//! 2. Client generates a fresh `c_nonce` and sends
//!    `{"type":"tcp_auth","version":1,"nonce":"<c_nonce>","proof":"<c>"}` where
//!    `<c>` is the domain-separated HMAC-SHA256 client proof bound to `s_nonce`
//!    and `c_nonce`.
//! 3. Server verifies `<c>` in constant time against that connection's
//!    `s_nonce` (dropping the socket immediately on failure or replay) and
//!    replies `{"type":"tcp_auth_ok","version":1,"proof":"<s>"}` where `<s>` is
//!    the domain-separated HMAC-SHA256 server proof bound to `s_nonce` and
//!    `c_nonce`.
//! 4. Client verifies `<s>` in constant time before dispatching any
//!    `HostAction`.
//!
//! Unix domain sockets rely on filesystem permissions and bypass this layer.

use std::{
	collections::hash_map::RandomState,
	hash::BuildHasher,
	io::{self, Read, Write},
	sync::atomic::{AtomicU64, Ordering},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::auth_token::{
	TcpAuthToken, compute_client_proof, encode_hex, is_valid_challenge_nonce, verify_server_proof,
};

/// Wire version of the loopback TCP mutual-authentication handshake.
pub const TCP_AUTH_PROTOCOL_VERSION: u32 = 1;

/// Maximum pre-authentication frame line length accepted from a TCP peer.
pub const MAX_TCP_AUTH_FRAME_BYTES: usize = 4096;

/// Maximum duration to wait for a TCP peer to complete mutual authentication.
pub const TCP_AUTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Shorter overall deadline used while probing a published TCP endpoint during
/// discovery.
pub const TCP_PROBE_TIMEOUT: Duration = Duration::from_millis(500);

static NONCE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Outcome when client-side TCP mutual authentication does not complete.
#[derive(Debug)]
pub enum TcpAuthFailure {
	/// Peer closed the connection before sending a complete frame (clean EOF).
	PeerClosed,
	/// Peer failed to complete mutual authentication within the auth deadline.
	Timeout,
	/// Peer sent an invalid, non-veyyon, or mismatched authentication response.
	Rejected(String),
	/// Underlying socket I/O error before handshake completion.
	Io(io::Error),
}

#[derive(Deserialize)]
struct TcpAuthChallengeFrame {
	#[serde(rename = "type")]
	kind:    String,
	version: Option<u32>,
	nonce:   String,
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
	for step in 0..4u64 {
		let mixed = RandomState::new().hash_one(counter.wrapping_add(step));
		hasher.update(mixed.to_le_bytes());
	}
	hasher.update(pid.to_le_bytes());
	hasher.update(counter.to_le_bytes());
	hasher.update(now_nanos.to_le_bytes());
	let digest = hasher.finalize();
	encode_hex(&digest[..16])
}

fn parse_server_challenge_line(line: &[u8]) -> Result<String, TcpAuthFailure> {
	let text = std::str::from_utf8(line).map_err(|_| {
		TcpAuthFailure::Rejected("TCP peer sent non-UTF-8 auth challenge".to_string())
	})?;
	let challenge: TcpAuthChallengeFrame = serde_json::from_str(text.trim()).map_err(|_| {
		TcpAuthFailure::Rejected(
			"TCP peer is not an authenticated veyyon GUI host (unexpected auth challenge)".to_string(),
		)
	})?;
	if challenge.kind != "tcp_auth_challenge"
		|| challenge
			.version
			.is_some_and(|version| version != TCP_AUTH_PROTOCOL_VERSION)
		|| !is_valid_challenge_nonce(&challenge.nonce)
	{
		return Err(TcpAuthFailure::Rejected(
			"TCP peer sent an invalid authentication challenge".to_string(),
		));
	}
	Ok(challenge.nonce)
}

fn encode_client_auth_line(
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
) -> Result<Vec<u8>, TcpAuthFailure> {
	let frame = TcpAuthClientFrame {
		kind:    "tcp_auth",
		version: TCP_AUTH_PROTOCOL_VERSION,
		nonce:   client_nonce,
		proof:   compute_client_proof(token, server_nonce, client_nonce),
	};
	let mut encoded = serde_json::to_vec(&frame)
		.map_err(|_| TcpAuthFailure::Rejected("failed to encode TCP auth frame".to_string()))?;
	encoded.push(b'\n');
	Ok(encoded)
}

fn verify_server_ack_line(
	line: &[u8],
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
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
		|| !verify_server_proof(token, server_nonce, client_nonce, &ack.proof)
	{
		return Err(TcpAuthFailure::Rejected(
			"TCP host authentication failed: server proof mismatch".to_string(),
		));
	}
	Ok(())
}

async fn read_auth_line_async<S>(
	stream: &mut S,
	buf: &mut Vec<u8>,
) -> Result<Vec<u8>, TcpAuthFailure>
where
	S: AsyncRead + Unpin,
{
	let mut chunk = [0u8; 512];
	loop {
		if let Some(newline_idx) = buf.iter().position(|&b| b == b'\n') {
			if newline_idx > MAX_TCP_AUTH_FRAME_BYTES {
				return Err(TcpAuthFailure::Rejected(
					"TCP peer sent an oversized auth frame".to_string(),
				));
			}
			let line = buf[..newline_idx].to_vec();
			buf.drain(..=newline_idx);
			return Ok(line);
		}
		if buf.len() > MAX_TCP_AUTH_FRAME_BYTES {
			return Err(TcpAuthFailure::Rejected("TCP peer sent an oversized auth frame".to_string()));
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
}

/// Performs the client side of challenge-response mutual TCP authentication on
/// `stream`.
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
	tokio::time::timeout(timeout, async {
		let mut buf = Vec::with_capacity(256);
		let challenge_line = read_auth_line_async(stream, &mut buf).await?;
		let server_nonce = parse_server_challenge_line(&challenge_line)?;

		let client_nonce = generate_nonce();
		let request = encode_client_auth_line(token, &server_nonce, &client_nonce)?;
		stream
			.write_all(&request)
			.await
			.map_err(TcpAuthFailure::Io)?;
		stream.flush().await.map_err(TcpAuthFailure::Io)?;

		let ack_line = read_auth_line_async(stream, &mut buf).await?;
		verify_server_ack_line(&ack_line, token, &server_nonce, &client_nonce)?;
		Ok(buf)
	})
	.await
	.map_err(|_| TcpAuthFailure::Timeout)?
}

fn remaining_before(deadline: Instant) -> Option<Duration> {
	let remaining = deadline.saturating_duration_since(Instant::now());
	(!remaining.is_zero()).then_some(remaining)
}

fn read_auth_line_blocking(
	stream: &mut std::net::TcpStream,
	buf: &mut Vec<u8>,
	deadline: Instant,
) -> Option<Vec<u8>> {
	let mut chunk = [0u8; 512];
	loop {
		if let Some(newline_idx) = buf.iter().position(|&b| b == b'\n') {
			if newline_idx > MAX_TCP_AUTH_FRAME_BYTES {
				return None;
			}
			let line = buf[..newline_idx].to_vec();
			buf.drain(..=newline_idx);
			return Some(line);
		}
		if buf.len() > MAX_TCP_AUTH_FRAME_BYTES {
			return None;
		}
		let remaining = remaining_before(deadline)?;
		stream.set_read_timeout(Some(remaining)).ok()?;
		match stream.read(&mut chunk) {
			Ok(0) => return None,
			Ok(n) => buf.extend_from_slice(&chunk[..n]),
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(_) => return None,
		}
	}
}

fn write_all_blocking(
	stream: &mut std::net::TcpStream,
	mut data: &[u8],
	deadline: Instant,
) -> bool {
	while !data.is_empty() {
		let Some(remaining) = remaining_before(deadline) else {
			return false;
		};
		if stream.set_write_timeout(Some(remaining)).is_err() {
			return false;
		}
		match stream.write(data) {
			Ok(0) => return false,
			Ok(n) => data = &data[n..],
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(_) => return false,
		}
	}
	let Some(remaining) = remaining_before(deadline) else {
		return false;
	};
	stream.set_write_timeout(Some(remaining)).is_ok() && stream.flush().is_ok()
}

/// Blocking mutual-auth probe used during discovery to verify that a published
/// TCP endpoint belongs to the live `veyyon gui` holding `token`.
///
/// Enforces a single overall `Instant::now() + timeout` deadline across all
/// reads and writes so a drip-feeding rogue listener cannot extend the probe
/// past `timeout`.
#[must_use]
pub fn probe_tcp_auth_blocking(
	stream: &mut std::net::TcpStream,
	token: &TcpAuthToken,
	timeout: Duration,
) -> bool {
	let deadline = Instant::now() + timeout;
	let mut buf = Vec::with_capacity(256);
	let Some(challenge_line) = read_auth_line_blocking(stream, &mut buf, deadline) else {
		return false;
	};
	let Ok(server_nonce) = parse_server_challenge_line(&challenge_line) else {
		return false;
	};
	let client_nonce = generate_nonce();
	let Ok(request) = encode_client_auth_line(token, &server_nonce, &client_nonce) else {
		return false;
	};
	if !write_all_blocking(stream, &request, deadline) {
		return false;
	}
	let Some(ack_line) = read_auth_line_blocking(stream, &mut buf, deadline) else {
		return false;
	};
	verify_server_ack_line(&ack_line, token, &server_nonce, &client_nonce).is_ok()
}
