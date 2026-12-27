//! WHY: when a Windows `veyyon gui` child starts slower than the initial
//! `SPAWN_WAIT_MS` probe window, returning a stale `gui-host.endpoint` that
//! just failed the probe strands the desktop on a dead port, and returning a
//! fatal `AttachError` abandons a live spawned host that finishes binding
//! seconds later.
//!
//! CLASS CLOSED:
//! 1. `connect_or_spawn_published_with_wait` NEVER returns a stale published
//!    endpoint that failed the initial probe.
//! 2. When a live spawned child exceeds the initial wait, discovery returns a
//!    `TransportTarget::PublishedFile` handle that ignores the stale record and
//!    re-reads `<agent-dir>/gui-host.endpoint` on transport retries until the
//!    late-starting host publishes its fresh endpoint + token and
//!    authenticates.

use std::{
	env,
	ffi::OsString,
	io::{BufRead, BufReader, Write},
	net::TcpListener,
	path::{Path, PathBuf},
	sync::{Mutex, MutexGuard},
	thread,
	time::{Duration, Instant},
};

use veyyon_desktop::{
	Endpoint, HostSpawnError, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken, TransportTarget,
	VEYYON_BIN_ENV, compute_server_proof, connect_or_spawn_published_with_wait,
	gui_host_endpoint_path, spawn_transport_target, verify_client_proof,
};
use veyyon_desktop_model::{ConnectionState, HostEvent, PROTOCOL_VERSION};

static ENV_LOCK: Mutex<()> = Mutex::new(());

const STALE_TOKEN_HEX: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const FRESH_TOKEN_HEX: &str = "3333333333333333333333333333333333333333333333333333333333333333";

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

	fn set(&mut self, key: &'static str, value: impl AsRef<std::ffi::OsStr>) {
		if !self.saved.iter().any(|(existing, _)| *existing == key) {
			self.saved.push((key, env::var_os(key)));
		}
		// SAFETY: serialized by ENV_LOCK across tests in this binary.
		unsafe { env::set_var(key, value) };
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

fn write_fixture_launcher(dir: &Path) -> PathBuf {
	#[cfg(windows)]
	{
		let launcher = dir.join("late-host.cmd");
		std::fs::write(
			&launcher,
			"@echo off\r\n\"%VEYYON_LATE_TEST_BIN%\" --exact late_tcp_host_fixture --ignored \
			 --nocapture\r\n",
		)
		.expect("write Windows launcher");
		launcher
	}
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt;
		let launcher = dir.join("late-host.sh");
		std::fs::write(
			&launcher,
			"#!/bin/sh\nexec \"$VEYYON_LATE_TEST_BIN\" --exact late_tcp_host_fixture --ignored \
			 --nocapture\n",
		)
		.expect("write Unix launcher");
		std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o700))
			.expect("chmod launcher");
		launcher
	}
}

#[test]
fn slow_host_start_never_returns_stale_endpoint_and_recovers_when_fresh_file_arrives() {
	let scratch = veyyon_test_scratch::scratch_dir("late-tcp-host");
	let agent_dir = scratch.join("agent");
	std::fs::create_dir_all(&agent_dir).expect("create agent dir");

	// Reserve and immediately release a dead port so the seeded endpoint file is
	// guaranteed stale and fails the initial probe.
	let dead_listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
	let stale_port = dead_listener.local_addr().expect("dead port").port();
	drop(dead_listener);
	let stale_endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: stale_port };
	std::fs::write(
		gui_host_endpoint_path(&agent_dir),
		format!("{}\ntoken={STALE_TOKEN_HEX}\n", stale_endpoint.formatted()),
	)
	.expect("seed stale gui-host.endpoint");

	let launcher = write_fixture_launcher(scratch.path());
	let current_exe = env::current_exe().expect("current test executable");

	let mut env_guard = EnvRestore::acquire();
	env_guard.set(VEYYON_BIN_ENV, &launcher);
	env_guard.set("VEYYON_LATE_TEST_BIN", &current_exe);
	env_guard.set("VEYYON_LATE_AGENT_DIR", &agent_dir);

	// Wait budget is shorter than the fixture's 350ms startup delay so initial
	// discovery times out while the spawned host is still starting.
	let attachment =
		connect_or_spawn_published_with_wait(&agent_dir, scratch.path(), Duration::from_millis(120))
			.expect("slow live host must not fail fatally");

	assert_eq!(
		attachment.endpoint, None,
		"stale published endpoint that failed the probe must never be returned"
	);
	assert_eq!(attachment.spawned, Err(HostSpawnError::NoEndpointLine));
	match &attachment.target {
		TransportTarget::PublishedFile { agent_dir: target_dir, stale } => {
			assert_eq!(target_dir, &agent_dir);
			let stale = stale
				.as_ref()
				.expect("stale record must be remembered and ignored");
			assert_eq!(stale.endpoint, stale_endpoint);
		},
		other => panic!("expected dynamic PublishedFile target, got {other:?}"),
	}

	// Transport supervisor re-reads gui-host.endpoint on retries, ignoring the
	// stale file until the live child publishes the fresh endpoint + token.
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");
	runtime.block_on(async {
		let (_egress, mut events, task) = spawn_transport_target(attachment.target);
		let connected_endpoint = tokio::time::timeout(Duration::from_secs(6), async {
			while let Some(event) = events.recv().await {
				match event {
					HostEvent::ConnectionChanged(ConnectionState::Connected { endpoint, protocol })
						if protocol == PROTOCOL_VERSION =>
					{
						return Some(endpoint);
					},
					HostEvent::ConnectionChanged(ConnectionState::Fatal { message }) => {
						panic!("late-start transport failed fatally: {message}");
					},
					_ => {},
				}
			}
			None
		})
		.await
		.expect("late-starting host must connect within retry bound")
		.expect("expected Connected event");

		assert_ne!(
			connected_endpoint,
			stale_endpoint.formatted(),
			"transport must connect to the fresh host port, never the stale one"
		);
		task.abort();
	});
}

#[test]
#[ignore = "subprocess fixture simulating a slow-starting Windows TCP GUI host"]
fn late_tcp_host_fixture() {
	let agent_dir = PathBuf::from(env::var_os("VEYYON_LATE_AGENT_DIR").expect("agent dir"));
	thread::sleep(Duration::from_millis(350));

	let listener = TcpListener::bind("127.0.0.1:0").expect("bind fresh tcp host");
	let port = listener.local_addr().expect("fresh addr").port();
	let endpoint = format!("tcp:127.0.0.1:{port}");
	let token = TcpAuthToken::parse(FRESH_TOKEN_HEX).expect("fresh token");

	// Atomically publish the fresh endpoint + token to gui-host.endpoint.
	let target = gui_host_endpoint_path(&agent_dir);
	let tmp = agent_dir.join("gui-host.endpoint.tmp");
	std::fs::write(&tmp, format!("{endpoint}\ntoken={FRESH_TOKEN_HEX}\n")).expect("write tmp");
	let _ = std::fs::remove_file(&target);
	std::fs::rename(&tmp, &target).expect("publish fresh gui-host.endpoint");

	println!("GUI engine host listening at {endpoint}");
	let _ = std::io::stdout().flush();

	listener.set_nonblocking(true).expect("nonblocking accept");
	let deadline = Instant::now() + Duration::from_secs(6);
	while Instant::now() < deadline {
		let (mut stream, _) = match listener.accept() {
			Ok(accepted) => accepted,
			Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
				thread::sleep(Duration::from_millis(15));
				continue;
			},
			Err(err) => panic!("accept: {err}"),
		};
		stream
			.set_nonblocking(false)
			.expect("blocking accepted stream");
		let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
		let server_nonce = "7777777777777777777777777777777777777777777777777777777777777777";
		let challenge = format!(
			"{}\n",
			serde_json::json!({
				"type": "tcp_auth_challenge",
				"version": TCP_AUTH_PROTOCOL_VERSION,
				"nonce": server_nonce,
			})
		);
		if stream.write_all(challenge.as_bytes()).is_err() {
			continue;
		}
		let mut line = String::new();
		if BufReader::new(&stream).read_line(&mut line).unwrap_or(0) == 0 {
			continue;
		}
		let Ok(auth) = serde_json::from_str::<serde_json::Value>(line.trim()) else {
			continue;
		};
		let (Some(nonce), Some(proof)) = (auth["nonce"].as_str(), auth["proof"].as_str()) else {
			continue;
		};
		if !verify_client_proof(&token, server_nonce, nonce, proof) {
			continue;
		}
		let server_proof = compute_server_proof(&token, server_nonce, nonce);
		let ack = format!(
			"{}\n{}\n{}\n",
			serde_json::json!({
				"type": "tcp_auth_ok",
				"version": TCP_AUTH_PROTOCOL_VERSION,
				"proof": server_proof,
			}),
			serde_json::json!({
				"ConnectionChanged": {
					"Connected": {
						"endpoint": endpoint,
						"protocol": PROTOCOL_VERSION,
					}
				}
			}),
			serde_json::json!({ "Snapshot": { "Capabilities": [] } }),
		);
		let _ = stream.write_all(ack.as_bytes());
		thread::sleep(Duration::from_millis(100));
		return;
	}
}
