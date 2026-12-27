//! WHY: loopback TCP listeners are reachable by other local/RDP users, and a
//! rogue process reusing a stale port from `gui-host.endpoint` could otherwise
//! impersonate `veyyon gui` and capture prompts or `SubmitAuthSecret`.
//!
//! CLASS CLOSED:
//! 1. `spawn_transport` fails closed (`ConnectionState::Fatal`) when handed a
//!    TCP endpoint without a `TcpAuthToken`.
//! 2. `spawn_transport` refuses any rogue TCP listener (spoofed `Connected`,
//!    wrong server proof, reflected client proof, or non-veyyon service) before
//!    transmitting any `HostAction`, and never leaks the token on the wire or
//!    in diagnostics.
//! 3. `accepts_published_endpoint` rejects both rogue listeners and wrong-token
//!    clients during discovery probing.

use std::{
	io::{BufRead, BufReader, Write},
	net::TcpListener,
	thread,
	time::Duration,
};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use veyyon_desktop::{
	Endpoint, PublishedEndpoint, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken,
	accepts_published_endpoint, compute_server_proof, spawn_transport, verify_client_proof,
};
use veyyon_desktop_model::{ConnectionState, HostAction, HostEvent, HostRequest, RequestId};

const VALID_TOKEN_HEX: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WRONG_TOKEN_HEX: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

fn token(hex: &str) -> TcpAuthToken {
	TcpAuthToken::parse(hex).expect("valid 64-hex token")
}

#[test]
fn spawn_transport_fails_closed_when_tcp_endpoint_has_no_auth_token() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let (_egress, mut events, task) =
			spawn_transport(Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 9 }, None);
		let missing_msg = tokio::time::timeout(Duration::from_secs(2), async {
			while let Some(event) = events.recv().await {
				if let HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) = event {
					return Some(message);
				}
			}
			None
		})
		.await
		.expect("missing token must fail immediately")
		.expect("expected Fatal state");
		assert!(missing_msg.contains("authentication token"), "unexpected message: {missing_msg}");
		let _ = task.await;
	});
}

#[test]
fn spawn_transport_rejects_rogue_tcp_listeners_before_sending_any_action() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		for rogue_reply in [
			"{\"ConnectionChanged\":{\"Connected\":{\"endpoint\":\"tcp:127.0.0.1:9999\",\"protocol\":\
			 1}}}\n",
			"{\"type\":\"tcp_auth_ok\",\"version\":1,\"proof\":\"\
			 0000000000000000000000000000000000000000000000000000000000000000\"}\n",
			"HTTP/1.1 200 OK\r\n\r\n",
		] {
			let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
				.await
				.expect("bind rogue listener");
			let addr = listener.local_addr().expect("rogue addr");
			let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
			let reply = rogue_reply.to_string();

			let rogue = tokio::spawn(async move {
				let (stream, _) = listener.accept().await.expect("accept client");
				let mut reader = tokio::io::BufReader::new(stream);
				let mut first_line = String::new();
				let _ = reader.read_line(&mut first_line).await;
				assert!(
					!first_line.contains(VALID_TOKEN_HEX),
					"client must never transmit raw secret token to an unverified listener"
				);
				let mut stream = reader.into_inner();
				let _ = stream.write_all(reply.as_bytes()).await;

				let mut second_line = String::new();
				let mut reader = tokio::io::BufReader::new(stream);
				let bytes =
					tokio::time::timeout(Duration::from_millis(300), reader.read_line(&mut second_line))
						.await
						.unwrap_or(Ok(0))
						.unwrap_or(0);
				assert_eq!(bytes, 0, "desktop client must send zero actions to a rogue listener");
			});

			let (egress, mut events, task) = spawn_transport(endpoint, Some(token(VALID_TOKEN_HEX)));
			let _ = egress
				.send(HostRequest { id: RequestId(1), action: HostAction::ListSessions })
				.await;
			let fatal = tokio::time::timeout(Duration::from_secs(2), async {
				while let Some(event) = events.recv().await {
					if let HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) = event {
						return Some(message);
					}
				}
				None
			})
			.await
			.expect("rogue listener must fail immediately")
			.expect("expected ConnectionState::Fatal");
			assert!(!fatal.contains(VALID_TOKEN_HEX), "error must never leak token");
			let _ = task.await;
			rogue.await.expect("rogue assertion task");
		}
	});
}

#[test]
fn discovery_probe_rejects_rogue_listener_and_wrong_token_client() {
	let rogue_listener = TcpListener::bind("127.0.0.1:0").expect("bind rogue probe listener");
	let rogue_addr = rogue_listener.local_addr().expect("rogue probe addr");
	let rogue_thread = thread::spawn(move || {
		if let Ok((mut s, _)) = rogue_listener.accept() {
			let _ = s.write_all(b"{\"ConnectionChanged\":\"Detached\"}\n");
		}
	});
	let published = PublishedEndpoint {
		endpoint:   Endpoint::Tcp { host: "127.0.0.1".to_string(), port: rogue_addr.port() },
		auth_token: Some(token(VALID_TOKEN_HEX)),
	};
	assert!(
		!accepts_published_endpoint(&published),
		"discovery probe must refuse a rogue TCP listener reusing a stale port"
	);
	let _ = rogue_thread.join();

	let auth_listener = TcpListener::bind("127.0.0.1:0").expect("bind auth listener");
	let auth_addr = auth_listener.local_addr().expect("auth addr");
	let expected_token = token(VALID_TOKEN_HEX);
	let server_thread = thread::spawn(move || {
		let Ok((mut stream, _)) = auth_listener.accept() else {
			return;
		};
		let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
		let mut line = String::new();
		if BufReader::new(&stream).read_line(&mut line).unwrap_or(0) == 0 {
			return;
		}
		let Ok(auth) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
			return;
		};
		let (Some(nonce), Some(proof)) = (auth["nonce"].as_str(), auth["proof"].as_str()) else {
			return;
		};
		if verify_client_proof(&expected_token, nonce, proof) {
			let ack = format!(
				"{{\"type\":\"tcp_auth_ok\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"proof\":\"{}\"\
				 }}\n",
				compute_server_proof(&expected_token, nonce)
			);
			let _ = stream.write_all(ack.as_bytes());
		}
	});

	let wrong_published = PublishedEndpoint {
		endpoint:   Endpoint::Tcp { host: "127.0.0.1".to_string(), port: auth_addr.port() },
		auth_token: Some(token(WRONG_TOKEN_HEX)),
	};
	assert!(
		!accepts_published_endpoint(&wrong_published),
		"discovery probe with wrong token must be rejected by server"
	);
	let _ = server_thread.join();
}
