//! In-memory Noise XX session and handshake tables.

use std::collections::HashMap;

use bitchat_protocol::announce::PeerCapabilities;
use bitchat_protocol::noise::{NoiseHandshake, NoiseSession};
use bitchat_protocol::peer_id::peer_id_bytes;

pub const SESSION_CAP: usize = 32;
pub const HANDSHAKE_CAP: usize = 16;
pub const HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
pub const HANDSHAKE_RETRY_MS: u64 = 2_500;
pub const SESSION_IDLE_EVICT_MS: u64 = 60_000;
pub const QUEUED_PRIVATE_TEXT_CAP: usize = 32;
pub const NO_SESSION_RESET_AFTER: u8 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HandshakePhase {
    SentM1,
    ReceivedM1,
    SentM2,
}

pub struct HandshakeSlot {
    pub handshake: NoiseHandshake,
    pub phase: HandshakePhase,
    pub started_ms: u64,
    pub last_tx_ms: u64,
    pub last_payload: Vec<u8>,
    pub initiator: bool,
}

pub struct SessionSlot {
    pub session: NoiseSession,
    pub remote_static: [u8; 32],
    pub initiator: bool,
    pub last_activity_ms: u64,
    pub local_state_sent: bool,
    pub handshake_complete_ms: u64,
    pub in_flight: bool,
    pub nonce_override: Option<u64>,
}

#[derive(Clone)]
pub struct ProvenPeerState {
    pub capabilities: PeerCapabilities,
    pub signing_pub: [u8; 32],
}

pub struct NoiseTables {
    pub sessions: HashMap<[u8; 8], SessionSlot>,
    pub handshakes: HashMap<[u8; 8], HandshakeSlot>,
    pub proven: HashMap<[u8; 8], ProvenPeerState>,
}

impl Default for NoiseTables {
    fn default() -> Self {
        Self::new()
    }
}

impl NoiseTables {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            handshakes: HashMap::new(),
            proven: HashMap::new(),
        }
    }

    pub fn drop_peer(&mut self, peer: &[u8; 8]) {
        self.sessions.remove(peer);
        self.handshakes.remove(peer);
        self.proven.remove(peer);
    }

    pub fn drop_all(&mut self) {
        self.sessions.clear();
        self.handshakes.clear();
        self.proven.clear();
    }

    pub fn expire_handshakes(&mut self, now_ms: u64) -> Vec<[u8; 8]> {
        let expired: Vec<[u8; 8]> = self
            .handshakes
            .iter()
            .filter(|(_, h)| now_ms.saturating_sub(h.started_ms) >= HANDSHAKE_TIMEOUT_MS)
            .map(|(id, _)| *id)
            .collect();
        for id in &expired {
            self.handshakes.remove(id);
        }
        expired
    }

    pub fn session_pinned_or_busy(&self, peer: &[u8; 8], now_ms: u64) -> bool {
        if self.handshakes.contains_key(peer) {
            return true;
        }
        if let Some(s) = self.sessions.get(peer) {
            if s.in_flight {
                return true;
            }
            if now_ms.saturating_sub(s.last_activity_ms) < SESSION_IDLE_EVICT_MS {
                return true;
            }
        }
        false
    }

    /// Make room for a new handshake. Returns false when every slot is pinned.
    pub fn ensure_session_slot(&mut self, now_ms: u64) -> bool {
        if self.sessions.len() < SESSION_CAP {
            return true;
        }
        let victim = self
            .sessions
            .iter()
            .filter(|(id, s)| {
                !s.in_flight
                    && !self.handshakes.contains_key(*id)
                    && now_ms.saturating_sub(s.last_activity_ms) >= SESSION_IDLE_EVICT_MS
            })
            .min_by_key(|(_, s)| s.last_activity_ms)
            .map(|(id, _)| *id);
        if let Some(id) = victim {
            self.sessions.remove(&id);
            self.proven.remove(&id);
            true
        } else {
            false
        }
    }

    pub fn ensure_handshake_slot(&self) -> bool {
        self.handshakes.len() < HANDSHAKE_CAP
    }
}

pub fn bind_remote_static(
    remote_static: &[u8],
    sender_id: [u8; 8],
    tofu_noise: [u8; 32],
) -> Option<[u8; 32]> {
    if remote_static.len() != 32 {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(remote_static);
    if peer_id_bytes(&key) != sender_id {
        return None;
    }
    if tofu_noise != [0u8; 32] && key != tofu_noise {
        return None;
    }
    if tofu_noise == [0u8; 32] {
        return None;
    }
    Some(key)
}

pub fn local_is_initiator(local: [u8; 8], remote: [u8; 8]) -> bool {
    local < remote
}

pub fn proven_caps() -> PeerCapabilities {
    PeerCapabilities::PRIVATE_MEDIA.union(PeerCapabilities::PRIVATE_MEDIA_RECEIPTS)
}
