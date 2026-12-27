use std::{
	net::{Ipv6Addr, SocketAddr, ToSocketAddrs},
	path::{Path, PathBuf},
	sync::Mutex,
};

use veyyon_desktop::{
	DEFAULT_ENDPOINT_FILENAME, Endpoint, EndpointError, PublishedEndpoint, TcpAuthToken,
	VEYYON_GUI_ENDPOINT_ENV, gui_host_endpoint_path, read_published_endpoint,
	read_published_endpoint_record, tcp_connect_target,
};

static ENV_LOCK: Mutex<()> = Mutex::new(());

const SAMPLE_TOKEN: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

fn platform_abs_dir(suffix: &str) -> PathBuf {
	if cfg!(windows) {
		PathBuf::from(format!(r"C:\tmp\{suffix}"))
	} else {
		PathBuf::from(format!("/tmp/{suffix}"))
	}
}

#[test]
fn unix_endpoint_parses_absolute_and_relative_paths() {
	let endpoint =
		Endpoint::parse("unix:/var/run/veyyon.sock", None).expect("valid unix path should parse");
	assert_eq!(endpoint, Endpoint::Unix { path: PathBuf::from("/var/run/veyyon.sock") });
	assert_eq!(endpoint.formatted(), "unix:/var/run/veyyon.sock");

	let rel_endpoint =
		Endpoint::parse("unix:local.sock", None).expect("relative unix path should parse");
	assert_eq!(rel_endpoint, Endpoint::Unix { path: PathBuf::from("local.sock") });
	assert_eq!(rel_endpoint.formatted(), "unix:local.sock");
}

#[test]
fn empty_unix_endpoint_path_is_rejected_as_named_error() {
	let err1 = Endpoint::parse("unix:", None).unwrap_err();
	assert_eq!(err1, EndpointError::EmptyUnixPath);

	let err2 = Endpoint::parse("unix:   \t", None).unwrap_err();
	assert_eq!(err2, EndpointError::EmptyUnixPath);
}

#[test]
fn tcp_endpoint_parses_standard_empty_host_and_bracketed_ipv6_notations() {
	let ep1 = Endpoint::parse("tcp:127.0.0.1:7654", None).expect("standard tcp endpoint");
	assert_eq!(ep1, Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 7654 });
	assert_eq!(ep1.formatted(), "tcp:127.0.0.1:7654");

	// Empty host defaults to 127.0.0.1
	let ep2 = Endpoint::parse("tcp::8080", None).expect("empty host should default to 127.0.0.1");
	assert_eq!(ep2, Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 8080 });
	assert_eq!(ep2.formatted(), "tcp:127.0.0.1:8080");

	let ep3 = Endpoint::parse("tcp:host.internal:9000", None).expect("named host");
	assert_eq!(ep3, Endpoint::Tcp { host: "host.internal".to_string(), port: 9000 });
	assert_eq!(ep3.formatted(), "tcp:host.internal:9000");

	let ep4 = Endpoint::parse("tcp:[::1]:7654", None).expect("bracketed IPv6 endpoint");
	assert_eq!(ep4, Endpoint::Tcp { host: "[::1]".to_string(), port: 7654 });
	assert_eq!(ep4.formatted(), "tcp:[::1]:7654");

	let connect_target = tcp_connect_target("[::1]", 7654);
	assert_eq!(connect_target, "[::1]:7654");
	let resolved: Vec<SocketAddr> = connect_target
		.to_socket_addrs()
		.expect("bracketed IPv6 target resolves via ToSocketAddrs")
		.collect();
	assert_eq!(resolved, vec![SocketAddr::from((Ipv6Addr::LOCALHOST, 7654))]);
	assert_eq!(tcp_connect_target("::1", 7654), "[::1]:7654");
}

#[test]
fn tcp_endpoint_missing_port_is_rejected_as_named_error() {
	let err = Endpoint::parse("tcp:127.0.0.1", None).unwrap_err();
	assert_eq!(err, EndpointError::MissingTcpPort("tcp:127.0.0.1".to_string()));

	let ipv6_err = Endpoint::parse("tcp:[::1]", None).unwrap_err();
	assert_eq!(ipv6_err, EndpointError::MissingTcpPort("tcp:[::1]".to_string()));
}

#[test]
fn tcp_endpoint_invalid_ports_are_rejected_as_named_error() {
	let zero_err = Endpoint::parse("tcp:127.0.0.1:0", None).unwrap_err();
	assert_eq!(zero_err, EndpointError::InvalidTcpPort("0".to_string()));

	let high_err = Endpoint::parse("tcp:127.0.0.1:65536", None).unwrap_err();
	assert_eq!(high_err, EndpointError::InvalidTcpPort("65536".to_string()));

	let alpha_err = Endpoint::parse("tcp:127.0.0.1:abc", None).unwrap_err();
	assert_eq!(alpha_err, EndpointError::InvalidTcpPort("abc".to_string()));
}

#[test]
fn tcp_endpoint_empty_or_malformed_bracket_host_is_rejected() {
	for bad in ["tcp:[]:5", "tcp:[   ]:5", "tcp:[[::1]]:5"] {
		let err = Endpoint::parse(bad, None).unwrap_err();
		assert_eq!(err, EndpointError::InvalidTcpHost(bad.to_string()));
	}
}

#[test]
fn bare_string_defaults_to_unix_socket_in_agent_dir() {
	let agent_dir = platform_abs_dir("agent-test-dir");
	let endpoint =
		Endpoint::parse("no-scheme-value", Some(&agent_dir)).expect("bare string fallback");
	assert_eq!(endpoint, Endpoint::Unix { path: agent_dir.join("gui-host.sock") });
}

#[test]
fn resolution_precedence_respects_explicit_over_env_over_platform_defaults() {
	let _guard = ENV_LOCK
		.lock()
		.unwrap_or_else(|poisoned| poisoned.into_inner());
	let agent_dir = platform_abs_dir("profiles/work");

	// 1. Explicit override
	let explicit_ep = Endpoint::resolve(Some("tcp:10.0.0.1:5555"), &agent_dir)
		.expect("explicit endpoint overrides");
	assert_eq!(explicit_ep, Endpoint::Tcp { host: "10.0.0.1".to_string(), port: 5555 });

	// 2. Default fallback when no explicit, env, or published endpoint file
	let previous_env = std::env::var(VEYYON_GUI_ENDPOINT_ENV).ok();
	// SAFETY: protected by ENV_LOCK across tests in this binary.
	unsafe { std::env::remove_var(VEYYON_GUI_ENDPOINT_ENV) };

	let default_ep = Endpoint::resolve(None, &agent_dir).expect("default unix fallback");
	assert_eq!(default_ep, Endpoint::Unix { path: agent_dir.join("gui-host.sock") });

	// 3. Published authenticated gui-host.endpoint resolves when default socket is
	//    absent
	let scratch = veyyon_test_scratch::scratch_dir("endpoint-file-precedence");
	let endpoint_file = gui_host_endpoint_path(scratch.path());
	assert_eq!(endpoint_file, scratch.join(DEFAULT_ENDPOINT_FILENAME));
	std::fs::write(&endpoint_file, format!("tcp:127.0.0.1:43210\r\ntoken={SAMPLE_TOKEN}\r\n"))
		.expect("write published endpoint");
	assert_eq!(
		read_published_endpoint_record(scratch.path()),
		Some(PublishedEndpoint {
			endpoint:   Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 43210 },
			auth_token: TcpAuthToken::parse(SAMPLE_TOKEN),
		})
	);
	let published_ep = Endpoint::resolve(None, scratch.path()).expect("published endpoint resolves");
	assert_eq!(published_ep, Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 43210 });

	// 4. Unix precedence: default gui-host.sock beats gui-host.endpoint when
	//    present
	let default_socket = scratch.join("gui-host.sock");
	std::fs::write(&default_socket, b"").expect("create socket placeholder");
	let unix_preferred =
		Endpoint::resolve_for_platform(None, scratch.path(), true).expect("unix socket precedence");
	assert_eq!(unix_preferred, Endpoint::Unix { path: default_socket });
	let windows_preferred = Endpoint::resolve_for_platform(None, scratch.path(), false)
		.expect("windows published precedence");
	assert_eq!(windows_preferred, Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 43210 });

	// 5. Env var beats published file and default socket
	// SAFETY: protected by ENV_LOCK across tests in this binary.
	unsafe { std::env::set_var(VEYYON_GUI_ENDPOINT_ENV, "tcp:127.0.0.1:7654") };
	let env_ep = Endpoint::resolve(None, scratch.path()).expect("env var resolution");
	assert_eq!(env_ep, Endpoint::Tcp { host: "127.0.0.1".to_string(), port: 7654 });

	// 6. Explicit beats env var, default socket, and published file
	let explicit_over_all = Endpoint::resolve(Some("tcp:10.0.0.2:6666"), scratch.path())
		.expect("explicit overrides env and file");
	assert_eq!(explicit_over_all, Endpoint::Tcp { host: "10.0.0.2".to_string(), port: 6666 });

	// Cleanup env
	if let Some(val) = previous_env {
		// SAFETY: protected by ENV_LOCK across tests in this binary.
		unsafe { std::env::set_var(VEYYON_GUI_ENDPOINT_ENV, val) };
	} else {
		// SAFETY: protected by ENV_LOCK across tests in this binary.
		unsafe { std::env::remove_var(VEYYON_GUI_ENDPOINT_ENV) };
	}
}

#[test]
fn published_endpoint_ignores_missing_empty_unauthenticated_tcp_and_malformed_files() {
	let scratch = veyyon_test_scratch::scratch_dir("endpoint-file-invalid");
	assert_eq!(read_published_endpoint(scratch.path()), None);

	let file = gui_host_endpoint_path(scratch.path());
	for bad in [
		"",
		"   \n",
		"not-an-endpoint\n",
		"tcp:127.0.0.1:0\n",
		"tcp:127.0.0.1:43210\n",
		"tcp:127.0.0.1:43210\ntoken=too-short\n",
		"tcp:127.0.0.1:43210\nnot-a-token-line\n",
		&format!("tcp:[]:5\ntoken={SAMPLE_TOKEN}\n"),
		"unix:\n",
	] {
		std::fs::write(&file, bad).expect("write malformed endpoint file");
		assert_eq!(read_published_endpoint(scratch.path()), None, "input {bad:?} must be ignored");
	}

	std::fs::write(&file, "unix:/tmp/veyyon-published.sock\n").expect("write unix endpoint");
	assert_eq!(
		read_published_endpoint(scratch.path()),
		Some(Endpoint::Unix { path: Path::new("/tmp/veyyon-published.sock").to_path_buf() })
	);
}
