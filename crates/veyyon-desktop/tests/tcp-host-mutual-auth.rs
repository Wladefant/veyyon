//! WHY: loopback TCP listeners are reachable by other local/RDP users, and a
//! rogue process reusing a stale port from `gui-host.endpoint` could otherwise
//! impersonate `veyyon gui`, capture prompts/secrets, or stall desktop startup.
//!
//! CLASS CLOSED:
//! 1. `spawn_transport` fails closed (`ConnectionState::Fatal`) when handed a
//!    fixed TCP endpoint without a `TcpAuthToken`.
//! 2. `spawn_transport` refuses rogue TCP listeners (invalid challenge, spoofed
//!    `Connected`, wrong server proof, reflected client proof, or non-veyyon
//!    service) before transmitting any `HostAction`, and never leaks the token
//!    on the wire or in diagnostics.
//! 3. `accepts_published_endpoint` rejects rogue listeners, wrong-token
//!    clients, and drip-feeding listeners within its single overall deadline.
//! 4. Transient TCP auth timeouts retry via reconnect backoff rather than
//!    permanently bricking the transport in `ConnectionState::Fatal`.

use std::{
	io::{BufRead, BufReader, Write},
	net::TcpListener,
	sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
	},
	thread,
	time::{Duration, Instant},
};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use veyyon_desktop::{
	Endpoint, PublishedEndpoint, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken, TransportTarget,
	accepts_published_endpoint, compute_server_proof, spawn_transport,
	spawn_transport_target_with_auth_timeout, verify_client_proof,
};
use veyyon_desktop_model::{
	ConnectionState, HostAction, HostEvent, HostRequest, PROTOCOL_VERSION, RequestId,
	SnapshotSection,
};

const VALID_TOKEN_HEX: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WRONG_TOKEN_HEX: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SERVER_NONCE_HEX: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn token(hex: &str) -> TcpAuthToken {
	TcpAuthToken::parse(hex).expect("valid 64-hex token")
}

fn challenge_line(nonce: &str) -> String {
	format!(
		"{{\"type\":\"tcp_auth_challenge\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"nonce\":\"\
		 {nonce}\"}}\n"
	)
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
		// (send_valid_challenge_first, rogue_reply)
		let cases = [
			(
				false,
				"{\"ConnectionChanged\":{\"Connected\":{\"endpoint\":\"tcp:127.0.0.1:9999\",\"\
				 protocol\":1}}}\n",
			),
			(false, "HTTP/1.1 200 OK\r\n\r\n"),
			(
				true,
				"{\"type\":\"tcp_auth_ok\",\"version\":1,\"proof\":\"\
				 0000000000000000000000000000000000000000000000000000000000000000\"}\n",
			),
			(
				true,
				"{\"ConnectionChanged\":{\"Connected\":{\"endpoint\":\"tcp:127.0.0.1:9999\",\"\
				 protocol\":1}}}\n",
			),
		];
		for (send_challenge, rogue_reply) in cases {
			let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
				.await
				.expect("bind rogue listener");
			let addr = listener.local_addr().expect("rogue addr");
			let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
			let reply = rogue_reply.to_string();

			let rogue = tokio::spawn(async move {
				let (mut stream, _) = listener.accept().await.expect("accept client");
				if send_challenge {
					let _ = stream
						.write_all(challenge_line(SERVER_NONCE_HEX).as_bytes())
						.await;
					let mut reader = tokio::io::BufReader::new(stream);
					let mut first_line = String::new();
					let _ = reader.read_line(&mut first_line).await;
					assert!(
						!first_line.contains(VALID_TOKEN_HEX),
						"client must never transmit raw secret token to an unverified listener"
					);
					stream = reader.into_inner();
				}
				let _ = stream.write_all(reply.as_bytes()).await;

				let mut trailing = String::new();
				let mut reader = tokio::io::BufReader::new(stream);
				let bytes =
					tokio::time::timeout(Duration::from_millis(250), reader.read_line(&mut trailing))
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
		if stream
			.write_all(challenge_line(SERVER_NONCE_HEX).as_bytes())
			.is_err()
		{
			return;
		}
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
		if verify_client_proof(&expected_token, SERVER_NONCE_HEX, nonce, proof) {
			let ack = format!(
				"{{\"type\":\"tcp_auth_ok\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"proof\":\"{}\"\
				 }}\n",
				compute_server_proof(&expected_token, SERVER_NONCE_HEX, nonce)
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

#[test]
fn discovery_probe_bounds_drip_feed_rogue_listener_to_overall_deadline() {
	let listener = TcpListener::bind("127.0.0.1:0").expect("bind drip-feed listener");
	let addr = listener.local_addr().expect("drip-feed addr");
	let drip_thread = thread::spawn(move || {
		let Ok((mut stream, _)) = listener.accept() else {
			return;
		};
		// Drip 1 byte every 150ms without a newline: a per-read 500ms timeout
		// without an overall deadline would keep resetting for 4096 bytes (~10m+).
		for _ in 0..25 {
			if stream.write_all(b"{").is_err() {
				break;
			}
			thread::sleep(Duration::from_millis(150));
		}
	});

	let published = PublishedEndpoint {
		endpoint:   Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() },
		auth_token: Some(token(VALID_TOKEN_HEX)),
	};
	let start = Instant::now();
	let accepted = accepts_published_endpoint(&published);
	let elapsed = start.elapsed();
	assert!(!accepted, "drip-feed rogue listener must be rejected");
	assert!(
		elapsed < Duration::from_millis(1500),
		"drip-feed probe must fail within the ~500ms overall deadline, took {elapsed:?}"
	);
	let _ = drip_thread.join();
}

#[test]
fn spawn_transport_retries_after_tcp_auth_timeout_and_connects_on_retry() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind stalling listener");
		let addr = listener.local_addr().expect("stalling addr");
		let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
		let endpoint_str = endpoint.formatted();
		let expected_token = token(VALID_TOKEN_HEX);
		let accepts = Arc::new(AtomicUsize::new(0));
		let server_accepts = Arc::clone(&accepts);

		let server = tokio::spawn(async move {
			// Attempt 1: accept and stall silently until the client's auth timeout fires.
			let (stalled, _) = listener.accept().await.expect("accept attempt 1");
			server_accepts.fetch_add(1, Ordering::SeqCst);
			tokio::time::sleep(Duration::from_millis(300)).await;
			drop(stalled);

			// Attempt 2: complete challenge-response mutual auth and send Connected.
			let (mut stream, _) = listener.accept().await.expect("accept attempt 2");
			server_accepts.fetch_add(1, Ordering::SeqCst);
			stream
				.write_all(challenge_line(SERVER_NONCE_HEX).as_bytes())
				.await
				.expect("write challenge");
			let mut reader = tokio::io::BufReader::new(stream);
			let mut line = String::new();
			reader.read_line(&mut line).await.expect("read client auth");
			let auth: serde_json::Value = serde_json::from_str(line.trim()).expect("parse auth");
			let nonce = auth["nonce"].as_str().expect("client nonce");
			let proof = auth["proof"].as_str().expect("client proof");
			assert!(verify_client_proof(&expected_token, SERVER_NONCE_HEX, nonce, proof));

			let mut stream = reader.into_inner();
			let ack = format!(
				"{{\"type\":\"tcp_auth_ok\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"proof\":\"{}\"\
				 }}\n{}\n{}\n",
				compute_server_proof(&expected_token, SERVER_NONCE_HEX, nonce),
				serde_json::to_string(&HostEvent::ConnectionChanged(ConnectionState::Connected {
					endpoint: endpoint_str,
					protocol: PROTOCOL_VERSION,
				}))
				.expect("serialize Connected"),
				serde_json::to_string(&HostEvent::Snapshot(SnapshotSection::Capabilities(Vec::new())))
					.expect("serialize Capabilities"),
			);
			stream
				.write_all(ack.as_bytes())
				.await
				.expect("write ack + greeting");
			tokio::time::sleep(Duration::from_millis(150)).await;
		});

		let (_egress, mut events, task) = spawn_transport_target_with_auth_timeout(
			TransportTarget::Fixed { endpoint, auth_token: Some(token(VALID_TOKEN_HEX)) },
			Duration::from_millis(180),
		);

		let mut saw_reconnecting = false;
		let connected = tokio::time::timeout(Duration::from_secs(4), async {
			while let Some(event) = events.recv().await {
				match event {
					HostEvent::ConnectionChanged(ConnectionState::Reconnecting { .. }) => {
						saw_reconnecting = true;
					},
					HostEvent::ConnectionChanged(ConnectionState::Connected { protocol, .. })
						if protocol == PROTOCOL_VERSION =>
					{
						return true;
					},
					HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) => {
						panic!("auth timeout must retry instead of failing fatally: {message}");
					},
					_ => {},
				}
			}
			false
		})
		.await
		.expect("transport must recover after transient auth timeout");

		assert!(saw_reconnecting, "auth timeout must transition through Reconnecting");
		assert!(connected, "transport must connect once the host answers on retry");
		assert_eq!(accepts.load(Ordering::SeqCst), 2);
		task.abort();
		let _ = server.await;
	});
}
