//! WHY: on Windows, `veyyon gui` binds an ephemeral loopback TCP port, mints a
//! per-start 256-bit auth token, and publishes both to
//! `<agent-dir>/gui-host.endpoint` under `%USERPROFILE%`.
//!
//! CLASS CLOSED:
//! 1. `connect_or_spawn` attaches to a live mutually authenticated host in
//!    `<agent-dir>/gui-host.endpoint` without spawning a second host.
//! 2. `spawn_transport` connects cleanly over loopback IPv4 and bracketed IPv6
//!    (`tcp:[::1]:<port>`), and fails fatally on non-Unix for `unix:`
//!    endpoints.
//! 3. On Unix, a live default `gui-host.sock` takes precedence over
//!    `gui-host.endpoint`.

use std::{
	env,
	ffi::OsString,
	io::{BufRead, BufReader, Write},
	net::TcpListener,
	path::Path,
	sync::{Mutex, MutexGuard},
	thread,
	time::Duration,
};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use veyyon_desktop::{
	Endpoint, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken, TransportTarget, VEYYON_GUI_ENDPOINT_ENV,
	VEYYON_PROFILE_ENV, compute_server_proof, connect_or_spawn, gui_host_endpoint_path,
	spawn_transport, verify_client_proof,
};
use veyyon_desktop_model::{ConnectionState, HostEvent, PROTOCOL_VERSION};

static ENV_LOCK: Mutex<()> = Mutex::new(());

const VALID_TOKEN_HEX: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SERVER_NONCE_HEX: &str = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";

fn token(hex: &str) -> TcpAuthToken {
	TcpAuthToken::parse(hex).expect("valid 64-hex token")
}

struct EnvRestore {
	_lock: MutexGuard<'static, ()>,
	saved: Vec<(&'static str, Option<OsString>)>,
}

impl EnvRestore {
	fn acquire() -> Self {
		let lock = ENV_LOCK
			.lock()
			.unwrap_or_else(|poisoned| poisoned.into_inner());
		Self { _lock: lock, saved: Vec::new() }
	}

	fn remember(&mut self, key: &'static str) {
		if !self.saved.iter().any(|(existing, _)| *existing == key) {
			self.saved.push((key, env::var_os(key)));
		}
	}

	fn set(&mut self, key: &'static str, value: impl AsRef<std::ffi::OsStr>) {
		self.remember(key);
		// SAFETY: serialized by ENV_LOCK across tests in this binary.
		unsafe { env::set_var(key, value) };
	}

	fn remove(&mut self, key: &'static str) {
		self.remember(key);
		// SAFETY: serialized by ENV_LOCK across tests in this binary.
		unsafe { env::remove_var(key) };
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

async fn accept_authenticated_tcp(
	listener: &tokio::net::TcpListener,
	expected_token: &TcpAuthToken,
) -> Option<tokio::net::TcpStream> {
	let (mut stream, _) = listener.accept().await.expect("accept client");
	let challenge = format!(
		"{{\"type\":\"tcp_auth_challenge\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"nonce\":\"\
		 {SERVER_NONCE_HEX}\"}}\n"
	);
	stream.write_all(challenge.as_bytes()).await.ok()?;
	let mut reader = tokio::io::BufReader::new(stream);
	let mut line = String::new();
	if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
		return None;
	}
	let Ok(auth) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
		return None;
	};
	let nonce = auth["nonce"].as_str()?;
	let proof = auth["proof"].as_str()?;
	if auth["type"] != "tcp_auth"
		|| auth["version"] != TCP_AUTH_PROTOCOL_VERSION
		|| !verify_client_proof(expected_token, SERVER_NONCE_HEX, nonce, proof)
	{
		return None;
	}
	let ack = format!(
		"{{\"type\":\"tcp_auth_ok\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"proof\":\"{}\"}}\n",
		compute_server_proof(expected_token, SERVER_NONCE_HEX, nonce)
	);
	let mut stream = reader.into_inner();
	stream.write_all(ack.as_bytes()).await.ok()?;
	Some(stream)
}

fn spawn_blocking_auth_probe_server(
	expected_token: TcpAuthToken,
) -> (Endpoint, thread::JoinHandle<()>) {
	let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
	let addr = listener.local_addr().expect("listener addr");
	let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
	let handle = thread::spawn(move || {
		let Ok((mut stream, _)) = listener.accept() else {
			return;
		};
		let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
		let challenge = format!(
			"{{\"type\":\"tcp_auth_challenge\",\"version\":{TCP_AUTH_PROTOCOL_VERSION},\"nonce\":\"\
			 {SERVER_NONCE_HEX}\"}}\n"
		);
		if stream.write_all(challenge.as_bytes()).is_err() {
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
	(endpoint, handle)
}

#[test]
fn connect_or_spawn_attaches_to_live_authenticated_published_tcp_endpoint_without_spawning() {
	let expected_token = token(VALID_TOKEN_HEX);
	let (expected, server_thread) = spawn_blocking_auth_probe_server(expected_token);

	let home = veyyon_test_scratch::scratch_dir("published-tcp-attach");
	let agent_dir = home
		.join(".veyyon")
		.join("profiles")
		.join("win-test")
		.join("agent");
	std::fs::create_dir_all(&agent_dir).expect("create isolated agent dir");
	std::fs::write(
		gui_host_endpoint_path(&agent_dir),
		format!("{}\ntoken={VALID_TOKEN_HEX}\n", expected.formatted()),
	)
	.expect("write gui-host.endpoint");

	let mut env_guard = EnvRestore::acquire();
	env_guard.set("HOME", home.path());
	env_guard.set("USERPROFILE", home.path());
	env_guard.set(VEYYON_PROFILE_ENV, "win-test");
	env_guard.remove(VEYYON_GUI_ENDPOINT_ENV);
	env_guard.remove("VEYYON_BIN");

	let attachment = connect_or_spawn(None, Path::new(".")).expect("attach to published endpoint");
	assert_eq!(attachment.endpoint, Some(expected));
	assert_eq!(attachment.spawned, Ok(None), "live published host must not spawn a child");
	assert_eq!(attachment.target, TransportTarget::PublishedFile { agent_dir, stale: None });
	let _ = server_thread.join();
}

#[test]
fn spawn_transport_authenticates_and_connects_over_tcp_loopback() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let auth_token = token(VALID_TOKEN_HEX);
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind async tcp listener");
		let addr = listener.local_addr().expect("local addr");
		let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
		let endpoint_str = endpoint.formatted();
		let server_token = auth_token.clone();

		let server = tokio::spawn(async move {
			let mut socket = accept_authenticated_tcp(&listener, &server_token)
				.await
				.expect("matching-token client authenticates");
			let greeting =
				serde_json::to_string(&HostEvent::ConnectionChanged(ConnectionState::Connected {
					endpoint: endpoint_str,
					protocol: PROTOCOL_VERSION,
				}))
				.expect("serialize greeting");
			let frame = format!("{greeting}\n");
			socket
				.write_all(frame.as_bytes())
				.await
				.expect("write greeting");
		});

		let (_egress, mut events, task) = spawn_transport(endpoint, Some(auth_token));
		let connected = tokio::time::timeout(Duration::from_secs(3), async {
			while let Some(event) = events.recv().await {
				if matches!(
					event,
					HostEvent::ConnectionChanged(ConnectionState::Connected { protocol, .. })
						if protocol == PROTOCOL_VERSION
				) {
					return true;
				}
			}
			false
		})
		.await
		.expect("transport connects before timeout");

		assert!(connected, "authenticated TCP transport must deliver Connected greeting");
		task.abort();
		let _ = server.await;
	});
}

#[test]
fn spawn_transport_connects_over_bracketed_ipv6_loopback() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let Ok(listener) = tokio::net::TcpListener::bind("[::1]:0").await else {
			// Skip live IPv6 bind only when the host kernel disables ::1.
			return;
		};
		let port = listener.local_addr().expect("ipv6 local addr").port();
		let endpoint = Endpoint::parse(&format!("tcp:[::1]:{port}"), None).expect("parse ipv6");
		assert_eq!(endpoint.formatted(), format!("tcp:[::1]:{port}"));

		let auth_token = token(VALID_TOKEN_HEX);
		let server_token = auth_token.clone();
		let endpoint_str = endpoint.formatted();
		let server = tokio::spawn(async move {
			let mut socket = accept_authenticated_tcp(&listener, &server_token)
				.await
				.expect("ipv6 client authenticates");
			let greeting =
				serde_json::to_string(&HostEvent::ConnectionChanged(ConnectionState::Connected {
					endpoint: endpoint_str,
					protocol: PROTOCOL_VERSION,
				}))
				.expect("serialize greeting");
			let _ = socket.write_all(format!("{greeting}\n").as_bytes()).await;
		});

		let (_egress, mut events, task) = spawn_transport(endpoint, Some(auth_token));
		let connected = tokio::time::timeout(Duration::from_secs(3), async {
			while let Some(event) = events.recv().await {
				if matches!(event, HostEvent::ConnectionChanged(ConnectionState::Connected { .. })) {
					return true;
				}
			}
			false
		})
		.await
		.expect("ipv6 transport connects");
		assert!(connected, "bracketed IPv6 endpoint tcp:[::1]:{port} must connect cleanly");
		task.abort();
		let _ = server.await;
	});
}

#[cfg(unix)]
#[test]
fn unix_connect_or_spawn_prefers_default_socket_over_published_endpoint_file() {
	use std::os::unix::net::UnixListener;

	let home = veyyon_test_scratch::scratch_dir("unix-precedence");
	let agent_dir = home
		.join(".veyyon")
		.join("profiles")
		.join("unix-prec")
		.join("agent");
	std::fs::create_dir_all(&agent_dir).expect("create isolated agent dir");

	let default_socket = veyyon_desktop::gui_host_socket_path(&agent_dir).expect("default sock");
	let unix_listener = UnixListener::bind(&default_socket).expect("bind default unix socket");
	let (tcp_ep, tcp_thread) = spawn_blocking_auth_probe_server(token(VALID_TOKEN_HEX));
	std::fs::write(
		gui_host_endpoint_path(&agent_dir),
		format!("{}\ntoken={VALID_TOKEN_HEX}\n", tcp_ep.formatted()),
	)
	.expect("write gui-host.endpoint");

	let mut env_guard = EnvRestore::acquire();
	env_guard.set("HOME", home.path());
	env_guard.set(VEYYON_PROFILE_ENV, "unix-prec");
	env_guard.remove(VEYYON_GUI_ENDPOINT_ENV);
	env_guard.remove("VEYYON_BIN");

	let attachment = connect_or_spawn(None, Path::new(".")).expect("attach on unix");
	assert_eq!(
		attachment.endpoint,
		Some(Endpoint::Unix { path: default_socket.clone() }),
		"Unix default gui-host.sock must take precedence over gui-host.endpoint"
	);
	assert_eq!(attachment.spawned, Ok(None));

	// Once the default Unix socket is gone, connect_or_spawn falls back to the
	// live authenticated gui-host.endpoint file.
	drop(unix_listener);
	let _ = std::fs::remove_file(&default_socket);
	let fallback = connect_or_spawn(None, Path::new(".")).expect("fallback to published endpoint");
	assert_eq!(fallback.endpoint, Some(tcp_ep));
	assert_eq!(fallback.spawned, Ok(None));
	let _ = tcp_thread.join();
}

#[cfg(not(unix))]
#[test]
fn unix_endpoint_on_non_unix_fails_fatally_without_retrying() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let endpoint = Endpoint::Unix { path: std::path::PathBuf::from("gui-host.sock") };
		let (_egress, mut events, task) = spawn_transport(endpoint, None);
		let fatal_message = tokio::time::timeout(Duration::from_secs(2), async {
			while let Some(event) = events.recv().await {
				if let HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) = event {
					return Some(message);
				}
			}
			None
		})
		.await
		.expect("non-unix unix-socket failure must settle immediately");

		let message = fatal_message.expect("expected ConnectionState::Fatal");
		assert!(message.contains("not supported"), "unexpected fatal message: {message}");
		let _ = task.await;
	});
}

#[cfg(not(unix))]
#[test]
fn connect_or_spawn_uses_userprofile_and_skips_unix_socket_limit_on_windows() {
	use veyyon_desktop::{AttachError, HostSpawnError};

	let root = veyyon_test_scratch::scratch_dir("win-deep-userprofile");
	let deep_home = root.join("u".repeat(90));
	std::fs::create_dir_all(&deep_home).expect("create deep userprofile");

	let mut env_guard = EnvRestore::acquire();
	env_guard.remove("HOME");
	env_guard.set("USERPROFILE", &deep_home);
	env_guard.set(VEYYON_PROFILE_ENV, "win-deep");
	env_guard.remove(VEYYON_GUI_ENDPOINT_ENV);
	env_guard.remove("VEYYON_BIN");
	env_guard.set("PATH", "");

	let err = connect_or_spawn(None, Path::new(".")).expect_err("missing host binary should fail");
	assert_eq!(
		err,
		AttachError::HostSpawn(HostSpawnError::NoBinary),
		"Windows discovery must resolve USERPROFILE without failing on Unix sun_path limits"
	);
}
