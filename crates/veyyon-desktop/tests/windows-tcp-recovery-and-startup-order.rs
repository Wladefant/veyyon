//! WHY: on Windows, `veyyon gui` binds an ephemeral loopback TCP port and mints
//! a fresh per-start 256-bit token on every launch. Attaching as a `Fixed`
//! target strands the desktop on a dead port whenever the host restarts, and
//! starting the desktop with an explicit TCP endpoint before the host writes
//! `gui-host.endpoint` must wait and retry rather than failing fatally.
//!
//! CLASS CLOSED:
//! 1. Attaching through `<agent-dir>/gui-host.endpoint` uses
//!    `TransportTarget::PublishedFile` so a host restart on a new port + new
//!    token recovers automatically on reconnect.
//! 2. Passing an explicit `--endpoint tcp:...` before the host publishes its
//!    token to `<agent-dir>/gui-host.endpoint` retries cleanly instead of
//!    failing immediately in `ConnectionState::Fatal`.

use std::{
	env,
	ffi::OsString,
	path::Path,
	sync::{Mutex, MutexGuard},
	time::Duration,
};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use veyyon_desktop::{
	Endpoint, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken, TransportTarget, VEYYON_GUI_AUTH_TOKEN_ENV,
	VEYYON_GUI_ENDPOINT_ENV, VEYYON_PROFILE_ENV, compute_server_proof, connect_or_spawn,
	connect_or_spawn_published_with_wait, gui_host_endpoint_path, spawn_transport_target,
	verify_client_proof,
};
use veyyon_desktop_model::{
	ConnectionState, HostEvent, HostRequest, PROTOCOL_VERSION, SnapshotSection,
};

static ENV_LOCK: Mutex<()> = Mutex::new(());

const TOKEN_ONE_HEX: &str = "4444444444444444444444444444444444444444444444444444444444444444";
const TOKEN_TWO_HEX: &str = "5555555555555555555555555555555555555555555555555555555555555555";
const TOKEN_THREE_HEX: &str = "6666666666666666666666666666666666666666666666666666666666666666";
const NONCE_ONE_HEX: &str = "1010101010101010101010101010101010101010101010101010101010101010";
const NONCE_TWO_HEX: &str = "2020202020202020202020202020202020202020202020202020202020202020";

struct EnvRestore {
	_lock: MutexGuard<'static, ()>,
	saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvRestore {
	fn acquire() -> Self {
		let lock = ENV_LOCK
			.lock()
			.unwrap_or_else(std::sync::PoisonError::into_inner);
		Self { _lock: lock, saved: Vec::new() }
	}

	fn set(&mut self, key: &'static str, value: Option<&std::ffi::OsStr>) {
		if !self.saved.iter().any(|(k, _)| *k == key) {
			self.saved.push((key, env::var_os(key)));
		}
		match value {
			// SAFETY: serialized by ENV_LOCK across tests in this binary.
			Some(val) => unsafe { env::set_var(key, val) },
			// SAFETY: serialized by ENV_LOCK across tests in this binary.
			None => unsafe { env::remove_var(key) },
		}
	}
}

impl Drop for EnvRestore {
	fn drop(&mut self) {
		for (key, value) in self.saved.drain(..) {
			match value {
				// SAFETY: serialized by ENV_LOCK while guard is live.
				Some(val) => unsafe { env::set_var(key, val) },
				// SAFETY: serialized by ENV_LOCK while guard is live.
				None => unsafe { env::remove_var(key) },
			}
		}
	}
}

fn token(hex: &str) -> TcpAuthToken {
	TcpAuthToken::parse(hex).expect("valid 64-hex token")
}

async fn serve_one_auth_connection(
	listener: &tokio::net::TcpListener,
	expected_token: &TcpAuthToken,
	server_nonce: &str,
	endpoint_str: &str,
	send_greeting: bool,
) -> tokio::net::TcpStream {
	let (mut stream, _) = listener.accept().await.expect("accept client");
	let challenge = format!(
		"{{\"type\":\"tcp_auth_challenge\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"nonce\":\"\
		 {server_nonce}\"}}\n"
	);
	stream
		.write_all(challenge.as_bytes())
		.await
		.expect("write challenge");
	let mut reader = tokio::io::BufReader::new(stream);
	let mut line = String::new();
	reader.read_line(&mut line).await.expect("read client auth");
	let auth: serde_json::Value = serde_json::from_str(line.trim()).expect("parse auth");
	let nonce = auth["nonce"].as_str().expect("client nonce");
	let proof = auth["proof"].as_str().expect("client proof");
	assert!(
		verify_client_proof(expected_token, server_nonce, nonce, proof),
		"client proof must match current host token"
	);
	let ack = format!(
		"{{\"type\":\"tcp_auth_ok\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"proof\":\"{}\"}}\n",
		compute_server_proof(expected_token, server_nonce, nonce)
	);
	let mut stream = reader.into_inner();
	stream.write_all(ack.as_bytes()).await.expect("write ack");
	if send_greeting {
		let frames = format!(
			"{}\n{}\n",
			serde_json::to_string(&HostEvent::ConnectionChanged(ConnectionState::Connected {
				endpoint: endpoint_str.to_string(),
				protocol: PROTOCOL_VERSION,
			}))
			.expect("serialize Connected"),
			serde_json::to_string(&HostEvent::Snapshot(SnapshotSection::Capabilities(Vec::new())))
				.expect("serialize Capabilities"),
		);
		stream
			.write_all(frames.as_bytes())
			.await
			.expect("write greeting");
		let mut reader = tokio::io::BufReader::new(stream);
		let mut req_line = String::new();
		reader
			.read_line(&mut req_line)
			.await
			.expect("read ListSessions");
		let req: HostRequest = serde_json::from_str(req_line.trim()).expect("parse sync request");
		let settled = format!(
			"{}\n",
			serde_json::to_string(&HostEvent::RequestSucceeded { request: req.id })
				.expect("serialize settlement")
		);
		stream = reader.into_inner();
		stream
			.write_all(settled.as_bytes())
			.await
			.expect("write settlement");
	}
	stream
}

async fn wait_for_connected(
	events: &mut tokio::sync::mpsc::Receiver<HostEvent>,
	timeout: Duration,
	context: &str,
) -> String {
	tokio::time::timeout(timeout, async {
		while let Some(event) = events.recv().await {
			match event {
				HostEvent::ConnectionChanged(ConnectionState::Connected { endpoint, .. }) => {
					return Some(endpoint);
				},
				HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) => {
					panic!("{context} failed fatally: {message}");
				},
				_ => {},
			}
		}
		None
	})
	.await
	.unwrap_or_else(|_| panic!("{context} timed out"))
	.unwrap_or_else(|| panic!("{context} closed before Connected"))
}

#[test]
fn published_endpoint_recovers_across_host_restart_with_new_port_and_token() {
	let runtime = tokio::runtime::Builder::new_multi_thread()
		.worker_threads(2)
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let scratch = veyyon_test_scratch::scratch_dir("published-restart-recovery");
		let agent_dir = scratch.join("agent");
		std::fs::create_dir_all(&agent_dir).expect("create agent dir");

		let listener1 = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind host 1");
		let port1 = listener1.local_addr().expect("host 1 addr").port();
		let endpoint1 = format!("tcp:127.0.0.1:{port1}");
		let endpoint_file = gui_host_endpoint_path(&agent_dir);
		std::fs::write(&endpoint_file, format!("{endpoint1}\ntoken={TOKEN_ONE_HEX}\n"))
			.expect("publish host 1");

		let host1_ep = endpoint1.clone();
		let host1 = tokio::spawn(async move {
			// Connection 1: discovery probe from connect_or_spawn_published_with_wait.
			let probe = serve_one_auth_connection(
				&listener1,
				&token(TOKEN_ONE_HEX),
				NONCE_ONE_HEX,
				&host1_ep,
				false,
			)
			.await;
			drop(probe);
			// Connection 2: live transport session, then simulate host shutdown.
			let live = serve_one_auth_connection(
				&listener1,
				&token(TOKEN_ONE_HEX),
				NONCE_ONE_HEX,
				&host1_ep,
				true,
			)
			.await;
			tokio::time::sleep(Duration::from_millis(80)).await;
			drop(live);
			drop(listener1);
		});

		let dir_for_attach = agent_dir.clone();
		let cwd_for_attach = scratch.path().to_path_buf();
		let attachment = tokio::task::spawn_blocking(move || {
			connect_or_spawn_published_with_wait(
				&dir_for_attach,
				&cwd_for_attach,
				Duration::from_millis(200),
			)
		})
		.await
		.expect("attach task")
		.expect("attach to live host 1");

		assert_eq!(
			attachment.target,
			TransportTarget::PublishedFile { agent_dir: agent_dir.clone(), stale: None },
			"published attachment must re-read gui-host.endpoint across restarts"
		);

		let (_egress, mut events, task) = spawn_transport_target(attachment.target);
		let first_connected =
			wait_for_connected(&mut events, Duration::from_secs(3), "connect to host 1").await;
		assert_eq!(first_connected, endpoint1);
		host1.await.expect("host 1 exits");

		// Start host 2 on a brand-new port with a brand-new token and overwrite
		// gui-host.endpoint.
		let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind host 2");
		let port2 = listener2.local_addr().expect("host 2 addr").port();
		assert_ne!(port1, port2);
		let endpoint2 = format!("tcp:127.0.0.1:{port2}");
		std::fs::write(&endpoint_file, format!("{endpoint2}\ntoken={TOKEN_TWO_HEX}\n"))
			.expect("publish host 2");

		let host2_ep = endpoint2.clone();
		let host2 = tokio::spawn(async move {
			let _live = serve_one_auth_connection(
				&listener2,
				&token(TOKEN_TWO_HEX),
				NONCE_TWO_HEX,
				&host2_ep,
				true,
			)
			.await;
			tokio::time::sleep(Duration::from_millis(120)).await;
		});

		let second_connected =
			wait_for_connected(&mut events, Duration::from_secs(4), "restart recovery").await;
		assert_eq!(
			second_connected, endpoint2,
			"transport must discover and authenticate to restarted host's new port and token"
		);
		task.abort();
		let _ = host2.await;
	});
}

#[test]
fn explicit_tcp_endpoint_retries_until_published_token_appears() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	let home = veyyon_test_scratch::scratch_dir("desktop-before-host");
	let agent_dir = home
		.join(".veyyon")
		.join("profiles")
		.join("startup-order")
		.join("agent");
	std::fs::create_dir_all(&agent_dir).expect("create agent dir");

	let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("reserve explicit port");
	listener
		.set_nonblocking(true)
		.expect("nonblocking listener");
	let port = listener.local_addr().expect("local addr").port();
	let explicit_endpoint = format!("tcp:127.0.0.1:{port}");

	// Desktop attaches with explicit endpoint BEFORE host writes gui-host.endpoint.
	let attachment = {
		let mut env_guard = EnvRestore::acquire();
		env_guard.set("HOME", Some(home.path().as_os_str()));
		env_guard.set("USERPROFILE", Some(home.path().as_os_str()));
		env_guard.set(VEYYON_PROFILE_ENV, Some("startup-order".as_ref()));
		env_guard.set(VEYYON_GUI_ENDPOINT_ENV, None);
		env_guard.set(VEYYON_GUI_AUTH_TOKEN_ENV, None);

		connect_or_spawn(Some(&explicit_endpoint), Path::new("."))
			.expect("explicit endpoint resolves before host starts")
	};

	assert_eq!(attachment.target, TransportTarget::ExplicitPublishedToken {
		endpoint:   Endpoint::Tcp { host: "127.0.0.1".to_string(), port },
		auth_token: None,
		agent_dir:  agent_dir.clone(),
	});

	runtime.block_on(async {
		let async_listener = tokio::net::TcpListener::from_std(listener).expect("tokio tcp listener");
		let (_egress, mut events, task) = spawn_transport_target(attachment.target);

		// First attempt must enter Reconnecting waiting for the published token,
		// NOT ConnectionState::Fatal.
		let saw_waiting = tokio::time::timeout(Duration::from_secs(2), async {
			while let Some(event) = events.recv().await {
				match event {
					HostEvent::ConnectionChanged(ConnectionState::Reconnecting { message, .. }) => {
						return message.contains("authentication token");
					},
					HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) => {
						panic!("explicit endpoint before host start must not fail fatally: {message}");
					},
					_ => {},
				}
			}
			false
		})
		.await
		.expect("waiting for Reconnecting event");
		assert!(saw_waiting, "expected Reconnecting state while awaiting published token");

		// Host now starts and publishes matching endpoint + token.
		std::fs::write(
			gui_host_endpoint_path(&agent_dir),
			format!("{explicit_endpoint}\ntoken={TOKEN_THREE_HEX}\n"),
		)
		.expect("publish endpoint after desktop start");

		let host_ep = explicit_endpoint.clone();
		let host = tokio::spawn(async move {
			let _live = serve_one_auth_connection(
				&async_listener,
				&token(TOKEN_THREE_HEX),
				NONCE_ONE_HEX,
				&host_ep,
				true,
			)
			.await;
			tokio::time::sleep(Duration::from_millis(120)).await;
		});

		let connected =
			wait_for_connected(&mut events, Duration::from_secs(4), "desktop-before-host").await;
		assert_eq!(connected, explicit_endpoint);

		task.abort();
		let _ = host.await;
	});
}
