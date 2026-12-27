//! WHY: on Windows, `veyyon gui` binds an ephemeral loopback TCP port and
//! publishes it to `<agent-dir>/gui-host.endpoint` under `%USERPROFILE%`.
//! Without reading `gui-host.endpoint` or cfg-gating Unix socket transport,
//! the desktop window either failed to compile or could not discover a running
//! host.
//!
//! CLASS CLOSED:
//! 1. `connect_or_spawn` discovers and attaches to a live host published via
//!    `<agent-dir>/gui-host.endpoint` without spawning a second host.
//! 2. `spawn_transport` connects cleanly over loopback TCP on every platform,
//!    and fails immediately with `ConnectionState::Fatal` on non-Unix when
//!    handed a `unix:` endpoint instead of retrying an unsupported transport.

use std::{
	env,
	ffi::OsString,
	net::TcpListener,
	path::Path,
	sync::{Mutex, MutexGuard},
	time::Duration,
};

use tokio::io::AsyncWriteExt;
use veyyon_desktop::{
	Endpoint, VEYYON_GUI_ENDPOINT_ENV, VEYYON_PROFILE_ENV, connect_or_spawn, gui_host_endpoint_path,
	spawn_transport,
};
use veyyon_desktop_model::{ConnectionState, HostEvent, PROTOCOL_VERSION};

static ENV_LOCK: Mutex<()> = Mutex::new(());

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

#[test]
fn connect_or_spawn_attaches_to_live_published_tcp_endpoint_without_spawning() {
	let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
	let addr = listener.local_addr().expect("listener addr");
	let expected = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };

	let home = veyyon_test_scratch::scratch_dir("published-tcp-attach");
	let agent_dir = home
		.join(".veyyon")
		.join("profiles")
		.join("win-test")
		.join("agent");
	std::fs::create_dir_all(&agent_dir).expect("create isolated agent dir");
	std::fs::write(gui_host_endpoint_path(&agent_dir), format!("{}\n", expected.formatted()))
		.expect("write gui-host.endpoint");

	let mut env_guard = EnvRestore::acquire();
	env_guard.set("HOME", home.path());
	env_guard.set("USERPROFILE", home.path());
	env_guard.set(VEYYON_PROFILE_ENV, "win-test");
	env_guard.remove(VEYYON_GUI_ENDPOINT_ENV);
	env_guard.remove("VEYYON_BIN");

	let attachment = connect_or_spawn(None, Path::new(".")).expect("attach to published endpoint");
	assert_eq!(attachment.endpoint, expected);
	assert_eq!(attachment.spawned, Ok(None), "live published host must not spawn a child");
	drop(listener);
}

#[test]
fn spawn_transport_connects_over_tcp_loopback() {
	let runtime = tokio::runtime::Builder::new_current_thread()
		.enable_all()
		.build()
		.expect("tokio runtime");

	runtime.block_on(async {
		let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
			.await
			.expect("bind async tcp listener");
		let addr = listener.local_addr().expect("local addr");
		let endpoint = Endpoint::Tcp { host: "127.0.0.1".to_string(), port: addr.port() };
		let endpoint_str = endpoint.formatted();

		let server = tokio::spawn(async move {
			let (mut socket, _) = listener.accept().await.expect("accept client");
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

		let (_egress, mut events, task) = spawn_transport(endpoint);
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

		assert!(connected, "TCP transport must deliver Connected greeting");
		task.abort();
		let _ = server.await;
	});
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
		let (_egress, mut events, task) = spawn_transport(endpoint);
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
