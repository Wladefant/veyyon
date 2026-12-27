//! Protocol version negotiation, capability sync, and connection settlement
//! state machine (§8.12).

use std::collections::HashSet;

use thiserror::Error;
use veyyon_desktop_model::{
	Capability, CapabilityStatus, ConnectionState, DamageSet, HostAction, HostEvent, HostRequest,
	PROTOCOL_VERSION, RequestId, SnapshotSection, Store, reduce,
};

/// Errors originating from the transport and handshake lifecycle.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum TransportError {
	#[error("Protocol version mismatch: {0}")]
	FatalProtocol(String),
	#[error("Connection fatal error: {0}")]
	Fatal(String),
	#[error("Socket I/O error: {0}")]
	Io(String),
	#[error("Handshake aborted: {0}")]
	HandshakeAborted(String),
}

/// Dispatches initial sync actions based on host capability statuses (§8.12).
///
/// `ListSessions` is unconditional. Domain snapshots (`Settings`, `Themes`,
/// etc.) are dispatched ONLY when their corresponding capability is reported as
/// [`CapabilityStatus::Available`].
#[must_use]
pub fn initial_sync_actions(capabilities: &[(Capability, CapabilityStatus)]) -> Vec<HostAction> {
	let mut actions = Vec::new();

	// Sessions capability is the primary sync prerequisite
	actions.push(HostAction::ListSessions);

	for (cap, status) in capabilities {
		if *status != CapabilityStatus::Available {
			continue;
		}

		let maybe_action = match cap {
			Capability::Settings => Some(HostAction::LoadSettings),
			Capability::Themes => Some(HostAction::LoadThemes),
			Capability::Keybindings => Some(HostAction::LoadKeybindings),
			Capability::Models => Some(HostAction::RefreshModels),
			Capability::Providers => Some(HostAction::RefreshProviders),
			// Authentication refresh requires an explicitly selected provider.
			Capability::Authentication => None,
			Capability::Mcp => Some(HostAction::RefreshMcp),
			Capability::Diagnostics => Some(HostAction::RefreshDiagnostics),
			Capability::Changes => Some(HostAction::RefreshChanges),
			Capability::ProcessSupervisor => Some(HostAction::RefreshProcesses),
			Capability::Usage => Some(HostAction::GetUsage { session: None }),
			Capability::Files => Some(HostAction::LoadFileTree { root: None }),
			_ => None,
		};

		if let Some(action) = maybe_action {
			actions.push(action);
		}
	}

	actions
}

/// State machine driving protocol version negotiation, capability sync, and
/// connection settlement.
#[derive(Debug)]
pub struct HandshakeDriver {
	endpoint_str:            String,
	state:                   ConnectionState,
	expected_sync_requests:  HashSet<RequestId>,
	received_settlements:    u32,
	expected_count:          Option<u32>,
	initial_sync_dispatched: bool,
	next_request_id:         u64,
	handshake_complete:      bool,
}

impl HandshakeDriver {
	/// Creates a new handshake driver in [`ConnectionState::Connecting`].
	#[must_use]
	pub fn new(endpoint_str: String) -> Self {
		Self {
			endpoint_str,
			state: ConnectionState::Connecting { attempt: 1 },
			expected_sync_requests: HashSet::new(),
			received_settlements: 0,
			expected_count: None,
			initial_sync_dispatched: false,
			next_request_id: 1,
			handshake_complete: false,
		}
	}

	/// Returns current connection state.
	#[must_use]
	pub const fn state(&self) -> &ConnectionState {
		&self.state
	}

	/// Returns true if the handshake reached [`ConnectionState::Connected`].
	#[must_use]
	pub const fn is_connected(&self) -> bool {
		matches!(self.state, ConnectionState::Connected { .. })
	}

	/// Returns true if the connection is in terminal [`ConnectionState::Fatal`].
	#[must_use]
	pub const fn is_fatal(&self) -> bool {
		matches!(self.state, ConnectionState::Fatal { .. })
	}

	/// Allocates a new monotonically increasing [`RequestId`].
	const fn alloc_id(&mut self) -> RequestId {
		let id = self.next_request_id;
		self.next_request_id = self.next_request_id.saturating_add(1);
		RequestId(id)
	}

	/// Ingests an incoming [`HostEvent`] and returns any outbound requests to
	/// send immediately.
	pub fn handle_event(&mut self, event: &HostEvent) -> Result<Vec<HostRequest>, TransportError> {
		if self.handshake_complete {
			return Ok(Vec::new());
		}

		match event {
			HostEvent::ConnectionChanged(ConnectionState::Connected { endpoint, protocol }) => {
				if *protocol != PROTOCOL_VERSION {
					let message = format!(
						"Protocol version mismatch: client expects protocol v{PROTOCOL_VERSION}, host \
						 vended v{protocol}"
					);
					self.state = ConnectionState::Fatal { message: message.clone() };
					return Err(TransportError::FatalProtocol(message));
				}
				self.endpoint_str.clone_from(endpoint);
			},

			HostEvent::Snapshot(SnapshotSection::Capabilities(caps))
				if !self.initial_sync_dispatched =>
			{
				let actions = initial_sync_actions(caps);
				let mut requests = Vec::with_capacity(actions.len());

				for action in actions {
					let id = self.alloc_id();
					self.expected_sync_requests.insert(id);
					requests.push(HostRequest { id, action });
				}

				let total = u32::try_from(requests.len()).unwrap_or(u32::MAX);
				self.expected_count = Some(total);
				self.received_settlements = 0;
				self.state = ConnectionState::Syncing { received: 0, expected: self.expected_count };
				self.initial_sync_dispatched = true;

				if self.expected_sync_requests.is_empty() {
					self.state = ConnectionState::Connected {
						endpoint: self.endpoint_str.clone(),
						protocol: PROTOCOL_VERSION,
					};
					self.handshake_complete = true;
				}

				return Ok(requests);
			},

			HostEvent::RequestSucceeded { request } => {
				self.settle_request(*request);
			},

			HostEvent::RequestFailed { request, .. } => {
				self.settle_request(*request);
			},

			HostEvent::FatalProtocolError { message } => {
				self.state = ConnectionState::Fatal { message: message.clone() };
				return Err(TransportError::FatalProtocol(message.clone()));
			},

			_ => {},
		}

		Ok(Vec::new())
	}

	/// Marks a sync request as settled, transitioning to `Connected` once all
	/// have settled.
	fn settle_request(&mut self, request_id: RequestId) {
		if self.expected_sync_requests.remove(&request_id) {
			self.received_settlements = self.received_settlements.saturating_add(1);
			self.state = ConnectionState::Syncing {
				received: self.received_settlements,
				expected: self.expected_count,
			};

			if self.expected_sync_requests.is_empty() {
				self.state = ConnectionState::Connected {
					endpoint: self.endpoint_str.clone(),
					protocol: PROTOCOL_VERSION,
				};
				self.handshake_complete = true;
			}
		}
	}
}

/// Applies an inbound event to the store via [`reduce`], returning the
/// resulting [`DamageSet`].
///
/// Ensures the transport thread does not mutate [`Store`] fields directly.
#[must_use]
pub fn apply_event_to_store(store: &mut Store, event: HostEvent) -> DamageSet {
	reduce(store, event)
}
