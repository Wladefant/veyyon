pub mod app;
pub mod bridge;
pub mod cli;
pub mod damage;
pub mod endpoint;
pub mod framing;
pub mod launch;
pub mod link;
pub mod notify;
pub mod project;
pub mod reconnect;
pub mod scene;
pub mod state;
pub mod transport;

pub use app::{
	AssetPaths, StartupBundle, discover_asset_paths, load_startup_bundle, start_token_supervision,
};
pub use bridge::{
	ActionClassification, EGRESS_CAPACITY, EgressBridge, EgressError, INGRESS_CAPACITY,
	MUTATION_TIMEOUT_MS, classify_action, create_egress_channel, create_ingress_channel,
	current_timestamp_ms,
};
pub use damage::{Repaint, request_frame};
pub use endpoint::{
	AttachError, Attachment, ChildHostHandle, DEFAULT_ENDPOINT_FILENAME, DEFAULT_SOCKET_FILENAME,
	Endpoint, EndpointError, HostSpawnError, PublishedEndpoint, SPAWN_WAIT_MS, VEYYON_BIN_ENV,
	VEYYON_GUI_ENDPOINT_ENV, VEYYON_PROFILE_ENV, accepts_connection, accepts_published_endpoint,
	check_unix_path, connect_or_spawn, connect_or_spawn_published_with_wait, default_agent_dir,
	gui_host_endpoint_path, gui_host_socket_path, parse_published_endpoint_content,
	read_published_endpoint, read_published_endpoint_record, resolve_tcp_auth_token,
	runtime_directory, runtime_socket_path, spawn_child_host, unix_path_fits, unix_path_limit,
};
pub use framing::{FrameDecoder, FramingError, MAX_FRAME_BYTES, encode_request};
pub use link::{HostLink, TRANSPORT_THREAD_NAME};
pub use notify::{
	Carrier, DesktopCarrier, NoticeCarrier, NoticeDelivery, SOUND_SETTING, SYSTEM_SETTING,
	announcement_sound, system_notification,
};
pub use project::{
	NO_SESSION_OPEN, PANE_LINE_CEILING, SessionIndex, TRANSITIONS_SETTING, actions_for,
	command_declined, contextual_surface_for_action, drawer_lines, elapsed_label, expire_notices,
	land_failure, project, project_clock, project_controls, project_notices, project_turn_phase,
	record_sent, reduced_motion, resize_terminals, strip_control_sequences, surface_for_action,
	transport_gate, transport_gate_capability,
};
pub use reconnect::{
	DeterministicJitter, FATAL_MESSAGE, INITIAL_DELAY_MS, JITTER_PCT, JitterSource, MAX_ATTEMPTS,
	MAX_DELAY_MS, MAX_ELAPSED_MS, MULTIPLIER, ReconnectError, ReconnectPolicy, SeededJitter,
	ZeroJitter, base_delay_ms, delay_with_jitter_factor, max_jitter_delay_ms, min_jitter_delay_ms,
};
pub use transport::{
	HandshakeDriver, TCP_AUTH_PROTOCOL_VERSION, TcpAuthToken, TransportError, TransportTarget,
	VEYYON_GUI_AUTH_TOKEN_ENV, apply_event_to_store, compute_client_proof, compute_server_proof,
	initial_sync_actions, is_valid_challenge_nonce, spawn_transport, spawn_transport_target,
	spawn_transport_target_with_auth_timeout, tcp_connect_target, verify_client_proof,
	verify_server_proof,
};
