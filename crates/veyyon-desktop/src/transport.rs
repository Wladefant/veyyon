mod auth;
mod auth_token;
mod connect;
mod handshake;

use std::time::SystemTime;

pub use auth::{
	MAX_TCP_AUTH_FRAME_BYTES, TCP_AUTH_PROTOCOL_VERSION, TCP_AUTH_TIMEOUT, TCP_PROBE_TIMEOUT,
	TcpAuthFailure, authenticate_tcp_client, probe_tcp_auth_blocking,
};
pub use auth_token::{
	TcpAuthToken, VEYYON_GUI_AUTH_TOKEN_ENV, compute_client_proof, compute_server_proof,
	verify_client_proof, verify_server_proof,
};
pub use connect::{TransportTarget, connect_endpoint, tcp_connect_target};
pub use handshake::{HandshakeDriver, TransportError, apply_event_to_store, initial_sync_actions};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use veyyon_desktop_model::{ConnectionState, HostEvent};

use crate::{
	bridge::{EgressBridge, create_egress_channel, create_ingress_channel},
	endpoint::{Endpoint, read_published_endpoint_record},
	framing::{FrameDecoder, encode_request},
	reconnect::{FATAL_MESSAGE, ReconnectPolicy},
};

enum ResolvedTarget {
	Ready { endpoint: Endpoint, auth_token: Option<TcpAuthToken> },
	Waiting(String),
	Fatal(String),
}

fn resolve_target(target: &TransportTarget) -> ResolvedTarget {
	match target {
		TransportTarget::Fixed { endpoint, auth_token } => {
			if matches!(endpoint, Endpoint::Tcp { .. }) && auth_token.is_none() {
				return ResolvedTarget::Fatal(
					"TCP GUI host endpoint requires an authentication token".to_string(),
				);
			}
			ResolvedTarget::Ready { endpoint: endpoint.clone(), auth_token: auth_token.clone() }
		},
		TransportTarget::PublishedFile { agent_dir, stale } => {
			match read_published_endpoint_record(agent_dir) {
				Some(published) if stale.as_ref() != Some(&published) => ResolvedTarget::Ready {
					endpoint:   published.endpoint,
					auth_token: published.auth_token,
				},
				_ => ResolvedTarget::Waiting("Waiting for GUI host to publish endpoint".to_string()),
			}
		},
	}
}

async fn wait_for_reconnect(
	reconnect_policy: &mut ReconnectPolicy,
	ingress_tx: &tokio::sync::mpsc::Sender<HostEvent>,
	message: String,
) -> bool {
	let Ok(delay) = reconnect_policy.next_delay() else {
		let _ = ingress_tx
			.send(HostEvent::ConnectionChanged(ConnectionState::Fatal {
				message: FATAL_MESSAGE.to_string(),
			}))
			.await;
		return false;
	};

	let retry_at_ms = SystemTime::now()
		.duration_since(SystemTime::UNIX_EPOCH)
		.map_or(0, |d| {
			u64::try_from(d.as_millis().saturating_add(delay.as_millis())).unwrap_or(u64::MAX)
		});

	let _ = ingress_tx
		.send(HostEvent::ConnectionChanged(ConnectionState::Reconnecting {
			attempt: reconnect_policy.attempt(),
			retry_at_ms,
			message,
		}))
		.await;

	tokio::time::sleep(delay).await;
	true
}

async fn process_decoded_chunk<W>(
	chunk: &[u8],
	decoder: &mut FrameDecoder,
	handshake: &mut HandshakeDriver,
	reconnect_policy: &mut ReconnectPolicy,
	writer: &mut W,
	ingress_tx: &tokio::sync::mpsc::Sender<HostEvent>,
) -> bool
where
	W: tokio::io::AsyncWrite + Unpin,
{
	match decoder.decode_chunk(chunk) {
		Ok(events) => {
			for event in events {
				if !handshake.is_connected() {
					match handshake.handle_event(&event) {
						Ok(outbound_reqs) => {
							for req in outbound_reqs {
								if let Ok(encoded) = encode_request(&req) {
									let _ = writer.write_all(&encoded).await;
								}
							}
						},
						Err(TransportError::FatalProtocol(msg)) => {
							let _ = ingress_tx
								.send(HostEvent::FatalProtocolError { message: msg })
								.await;
							return false;
						},
						Err(_) => {},
					}
					// A handshake that completed is a connection that worked, so
					// the retry ceiling starts again from it. Without this the
					// ceiling counts every disconnection a window ever recovered
					// from: the tenth host restart is refused as "failed after 10
					// retry attempts" with a manual re-attach as the only way out,
					// and each recovery before it waits longer than the last for a
					// host that is already back.
					if handshake.is_connected() {
						reconnect_policy.reset();
					}
				}
				if ingress_tx.send(event).await.is_err() {
					return false;
				}
			}
			true
		},
		Err(err) => {
			let _ = ingress_tx
				.send(HostEvent::FatalProtocolError { message: err.to_string() })
				.await;
			false
		},
	}
}

/// Spawns the background transport supervisor against a fixed endpoint and
/// optional TCP auth token, returning the [`EgressBridge`] and channels.
#[must_use]
pub fn spawn_transport(
	endpoint: Endpoint,
	auth_token: Option<TcpAuthToken>,
) -> (EgressBridge, tokio::sync::mpsc::Receiver<HostEvent>, tokio::task::JoinHandle<()>) {
	spawn_transport_target(TransportTarget::Fixed { endpoint, auth_token })
}

/// Spawns the background transport supervisor against a [`TransportTarget`]
/// (either fixed or dynamically re-read from `<agent-dir>/gui-host.endpoint`).
#[must_use]
pub fn spawn_transport_target(
	target: TransportTarget,
) -> (EgressBridge, tokio::sync::mpsc::Receiver<HostEvent>, tokio::task::JoinHandle<()>) {
	let (ingress_tx, ingress_rx) = create_ingress_channel();
	let (egress_tx, mut egress_rx) = create_egress_channel();
	let egress_bridge = EgressBridge::new(egress_tx);

	let join_handle = tokio::spawn(async move {
		let mut reconnect_policy = ReconnectPolicy::default();
		let mut decoder = FrameDecoder::new();
		let mut read_buf = [0u8; 8192];

		loop {
			let _ = ingress_tx
				.send(HostEvent::ConnectionChanged(ConnectionState::Connecting {
					attempt: reconnect_policy.attempt().saturating_add(1),
				}))
				.await;

			let (endpoint, auth_token) = match resolve_target(&target) {
				ResolvedTarget::Ready { endpoint, auth_token } => (endpoint, auth_token),
				ResolvedTarget::Waiting(message) => {
					if !wait_for_reconnect(&mut reconnect_policy, &ingress_tx, message).await {
						break;
					}
					continue;
				},
				ResolvedTarget::Fatal(message) => {
					let _ = ingress_tx
						.send(HostEvent::ConnectionChanged(ConnectionState::Fatal { message }))
						.await;
					break;
				},
			};

			let endpoint_str = endpoint.formatted();
			let mut stream = match connect_endpoint(&endpoint).await {
				Ok(s) => s,
				Err(err) if err.kind() == std::io::ErrorKind::Unsupported => {
					let _ = ingress_tx
						.send(HostEvent::ConnectionChanged(ConnectionState::Fatal {
							message: err.to_string(),
						}))
						.await;
					break;
				},
				Err(err) => {
					if !wait_for_reconnect(&mut reconnect_policy, &ingress_tx, err.to_string()).await {
						break;
					}
					continue;
				},
			};

			let mut initial_bytes = Vec::new();
			if matches!(endpoint, Endpoint::Tcp { .. }) {
				let Some(token) = auth_token.as_ref() else {
					let _ = ingress_tx
						.send(HostEvent::ConnectionChanged(ConnectionState::Fatal {
							message: "TCP GUI host endpoint requires an authentication token".to_string(),
						}))
						.await;
					break;
				};
				match authenticate_tcp_client(&mut stream, token, TCP_AUTH_TIMEOUT).await {
					Ok(leftover) => initial_bytes = leftover,
					Err(TcpAuthFailure::Rejected(message)) => {
						let _ = ingress_tx
							.send(HostEvent::ConnectionChanged(ConnectionState::Fatal { message }))
							.await;
						break;
					},
					Err(TcpAuthFailure::Timeout) => {
						let _ = ingress_tx
							.send(HostEvent::ConnectionChanged(ConnectionState::Fatal {
								message: "TCP host authentication timed out: peer did not prove host \
								          identity"
									.to_string(),
							}))
							.await;
						break;
					},
					Err(TcpAuthFailure::PeerClosed) => {
						if !wait_for_reconnect(
							&mut reconnect_policy,
							&ingress_tx,
							"Socket connection lost".to_string(),
						)
						.await
						{
							break;
						}
						continue;
					},
					Err(TcpAuthFailure::Io(err)) => {
						if !wait_for_reconnect(&mut reconnect_policy, &ingress_tx, err.to_string()).await
						{
							break;
						}
						continue;
					},
				}
			}

			let mut handshake = HandshakeDriver::new(endpoint_str);
			decoder.clear();
			let mut socket_active = true;
			let (mut reader, mut writer) = tokio::io::split(stream);

			if !initial_bytes.is_empty() {
				socket_active = process_decoded_chunk(
					&initial_bytes,
					&mut decoder,
					&mut handshake,
					&mut reconnect_policy,
					&mut writer,
					&ingress_tx,
				)
				.await;
			}

			while socket_active {
				tokio::select! {
					read_res = reader.read(&mut read_buf) => {
						match read_res {
							Ok(0) | Err(_) => {
								socket_active = false;
							},
							Ok(n) => {
								let chunk = read_buf.get(..n).unwrap_or(&[]);
								socket_active = process_decoded_chunk(
									chunk,
									&mut decoder,
									&mut handshake,
									&mut reconnect_policy,
									&mut writer,
									&ingress_tx,
								)
								.await;
							},
						}
					}
					Some(request) = egress_rx.recv() => {
						if let Ok(encoded) = encode_request(&request)
							&& writer.write_all(&encoded).await.is_err() {
								socket_active = false;
							}
					}
				}
			}

			if handshake.is_fatal() {
				break;
			}

			if !wait_for_reconnect(
				&mut reconnect_policy,
				&ingress_tx,
				"Socket connection lost".to_string(),
			)
			.await
			{
				break;
			}
		}
	});

	(egress_bridge, ingress_rx, join_handle)
}
