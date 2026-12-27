//! 256-bit TCP authentication token and RFC 2104 HMAC-SHA256 proof primitives
//! shared by the client handshake and discovery probes.

use std::{env, fmt};

use sha2::{Digest, Sha256};

/// Environment variable allowing explicit TCP auth token supply without passing
/// secrets on the process command line.
pub const VEYYON_GUI_AUTH_TOKEN_ENV: &str = "VEYYON_GUI_AUTH_TOKEN";

const CLIENT_PROOF_DOMAIN: &[u8] = b"veyyon-gui-host-tcp-auth-v1:client:";
const SERVER_PROOF_DOMAIN: &[u8] = b"veyyon-gui-host-tcp-auth-v1:server:";
const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

/// Validated 256-bit (64 lowercase hex character) TCP authentication token.
///
/// `Debug` redacts the secret and `Display` is intentionally omitted so tokens
/// are never leaked into diagnostics, error messages, or logs.
#[derive(Clone, PartialEq, Eq)]
pub struct TcpAuthToken {
	bytes: [u8; 32],
}

impl TcpAuthToken {
	/// Parses a 64-character lowercase hexadecimal 256-bit token.
	#[must_use]
	pub fn parse(raw: &str) -> Option<Self> {
		let bytes = decode_hex_32(raw.trim())?;
		Some(Self { bytes })
	}

	/// Reads and validates `VEYYON_GUI_AUTH_TOKEN` from the process environment.
	#[must_use]
	pub fn from_env() -> Option<Self> {
		let raw = env::var(VEYYON_GUI_AUTH_TOKEN_ENV).ok()?;
		Self::parse(&raw)
	}

	/// Raw 32-byte key material for HMAC computation.
	#[must_use]
	const fn as_bytes(&self) -> &[u8; 32] {
		&self.bytes
	}
}

impl fmt::Debug for TcpAuthToken {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("TcpAuthToken([REDACTED])")
	}
}

/// RFC 2104 HMAC-SHA256 over `key` and `message`.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
	const BLOCK_SIZE: usize = 64;
	let mut key_block = [0u8; BLOCK_SIZE];
	if key.len() > BLOCK_SIZE {
		let hashed = Sha256::digest(key);
		key_block[..32].copy_from_slice(&hashed);
	} else {
		key_block[..key.len()].copy_from_slice(key);
	}

	let mut ipad = [0x36u8; BLOCK_SIZE];
	let mut opad = [0x5cu8; BLOCK_SIZE];
	for i in 0..BLOCK_SIZE {
		ipad[i] ^= key_block[i];
		opad[i] ^= key_block[i];
	}

	let mut inner = Sha256::new();
	inner.update(ipad);
	inner.update(message);
	let inner_hash = inner.finalize();

	let mut outer = Sha256::new();
	outer.update(opad);
	outer.update(inner_hash);
	outer.finalize().into()
}

fn constant_time_eq(left: &[u8; 32], right: &[u8; 32]) -> bool {
	let mut diff = 0u8;
	for (&a, &b) in left.iter().zip(right.iter()) {
		diff |= a ^ b;
	}
	std::hint::black_box(diff) == 0
}

pub(super) fn encode_hex(bytes: &[u8]) -> String {
	let mut out = String::with_capacity(bytes.len() * 2);
	for &byte in bytes {
		out.push(char::from(HEX_DIGITS[usize::from(byte >> 4)]));
		out.push(char::from(HEX_DIGITS[usize::from(byte & 0x0f)]));
	}
	out
}

const fn decode_hex_nibble(byte: u8) -> Option<u8> {
	match byte {
		b'0'..=b'9' => Some(byte - b'0'),
		b'a'..=b'f' => Some(byte - b'a' + 10),
		_ => None,
	}
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
	let raw = hex.as_bytes();
	if raw.len() != 64 {
		return None;
	}
	let mut out = [0u8; 32];
	for (slot, pair) in out.iter_mut().zip(raw.chunks_exact(2)) {
		let high = decode_hex_nibble(pair[0])?;
		let low = decode_hex_nibble(pair[1])?;
		*slot = (high << 4) | low;
	}
	Some(out)
}

/// Validates a 256-bit (64 lowercase hexadecimal character) server challenge
/// nonce.
#[must_use]
pub fn is_valid_challenge_nonce(nonce: &str) -> bool {
	decode_hex_32(nonce).is_some()
}

fn is_valid_nonce(nonce: &str) -> bool {
	!nonce.is_empty()
		&& nonce.len() <= 128
		&& nonce
			.bytes()
			.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn proof_bytes(
	token: &TcpAuthToken,
	domain: &[u8],
	server_nonce: &str,
	client_nonce: &str,
) -> [u8; 32] {
	let mut msg = Vec::with_capacity(domain.len() + server_nonce.len() + 1 + client_nonce.len());
	msg.extend_from_slice(domain);
	msg.extend_from_slice(server_nonce.as_bytes());
	msg.push(b':');
	msg.extend_from_slice(client_nonce.as_bytes());
	hmac_sha256(token.as_bytes(), &msg)
}

/// Computes the client proof hex for `(token, server_nonce, client_nonce)`.
#[must_use]
pub fn compute_client_proof(
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
) -> String {
	encode_hex(&proof_bytes(token, CLIENT_PROOF_DOMAIN, server_nonce, client_nonce))
}

/// Computes the server proof hex for `(token, server_nonce, client_nonce)`.
#[must_use]
pub fn compute_server_proof(
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
) -> String {
	encode_hex(&proof_bytes(token, SERVER_PROOF_DOMAIN, server_nonce, client_nonce))
}

/// Constant-time verification of a client proof hex against the connection's
/// server challenge nonce.
#[must_use]
pub fn verify_client_proof(
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
	proof_hex: &str,
) -> bool {
	if !is_valid_nonce(server_nonce) || !is_valid_nonce(client_nonce) {
		return false;
	}
	let Some(actual) = decode_hex_32(proof_hex) else {
		return false;
	};
	let expected = proof_bytes(token, CLIENT_PROOF_DOMAIN, server_nonce, client_nonce);
	constant_time_eq(&actual, &expected)
}

/// Constant-time verification of a server proof hex against the connection's
/// server challenge nonce and client nonce.
#[must_use]
pub fn verify_server_proof(
	token: &TcpAuthToken,
	server_nonce: &str,
	client_nonce: &str,
	proof_hex: &str,
) -> bool {
	if !is_valid_nonce(server_nonce) || !is_valid_nonce(client_nonce) {
		return false;
	}
	let Some(actual) = decode_hex_32(proof_hex) else {
		return false;
	};
	let expected = proof_bytes(token, SERVER_PROOF_DOMAIN, server_nonce, client_nonce);
	constant_time_eq(&actual, &expected)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn hmac_sha256_matches_rfc4231_vector_1() {
		let key = [0x0bu8; 20];
		let digest = hmac_sha256(&key, b"Hi There");
		assert_eq!(
			encode_hex(&digest),
			"b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
		);
	}

	#[test]
	fn token_debug_redacts_secret_and_validation_rejects_malformed_tokens() {
		let raw = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
		let token = TcpAuthToken::parse(raw).expect("valid 64-hex token");
		let debug = format!("{token:?}");
		assert!(debug.contains("REDACTED"), "Debug must redact token: {debug}");
		assert!(!debug.contains("00010203"), "Debug must never contain token bytes: {debug}");

		assert!(TcpAuthToken::parse("").is_none());
		assert!(TcpAuthToken::parse("short").is_none());
		assert!(TcpAuthToken::parse(&raw.to_uppercase()).is_none());
		assert!(TcpAuthToken::parse(&format!("{}g", &raw[..63])).is_none());
		assert!(is_valid_challenge_nonce(raw));
		assert!(!is_valid_challenge_nonce("short"));
		assert!(!is_valid_challenge_nonce(&raw.to_uppercase()));
	}

	#[test]
	fn client_and_server_proofs_are_domain_separated_and_match_ts_vectors() {
		let token =
			TcpAuthToken::parse("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
				.expect("valid token");
		let server_nonce = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
		let other_server_nonce = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
		let client = compute_client_proof(&token, server_nonce, "test-nonce-1");
		let server = compute_server_proof(&token, server_nonce, "test-nonce-1");
		// Pinned cross-language HMAC-SHA256 vectors matching TypeScript
		// `packages/coding-agent/src/gui-host/tcp-auth.ts`.
		assert_eq!(client, "faa5a137952e0f4bb6eacbaa70b90b9a6f3e80679c7f21e410b768084c66fe4c");
		assert_eq!(server, "e6001df8dcf49e16f908609eeb3ec0e31d52d130046b3501a68143386413f259");
		assert_ne!(client, server, "client and server proofs must be domain-separated");
		assert!(verify_client_proof(&token, server_nonce, "test-nonce-1", &client));
		assert!(verify_server_proof(&token, server_nonce, "test-nonce-1", &server));
		assert!(!verify_server_proof(&token, server_nonce, "test-nonce-1", &client));
		assert!(!verify_client_proof(&token, other_server_nonce, "test-nonce-1", &client));
		assert!(!verify_client_proof(&token, server_nonce, "test-nonce-2", &client));
	}
}
