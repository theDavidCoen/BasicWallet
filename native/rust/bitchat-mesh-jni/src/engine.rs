//! Mesh policy engine: TOFU, clock, dedup, relay, reassembly, TX cap.
//! Radio TX and relay always use `PaddingPolicy::NoiseOnly`. Signature
//! preimages stay on the Always-padded form via `sign_packet` / `verify_packet`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;

use bitchat_protocol::file_packet::FilePacket;
use bitchat_protocol::fragment::{self, Fragment, Reassembler, MAX_FRAGMENTS};
use bitchat_protocol::noise::{NoiseHandshake, MAX_NONCE};
use bitchat_protocol::packet::{
    encrypted_packet, handshake_packet, PaddingPolicy, BROADCAST_RECIPIENT,
};
use bitchat_protocol::peer_id::peer_id_bytes;
use bitchat_protocol::peer_state::AuthenticatedPeerState;
use bitchat_protocol::private_message::split_noise_plaintext;
use bitchat_protocol::signing::{sign_packet, verify_packet};
use bitchat_protocol::sonar::{SonarAnnounce, MAX_MESH_PAYLOAD_BYTES};
use bitchat_protocol::types::{msg_type, noise_payload};
use bitchat_protocol::{Announce, Packet, PeerCapabilities};
use sha2::{Digest, Sha256};

use crate::blocklist::BlockList;
use crate::files::{
    mime_allowed_on_send, sanitize_file_name, sanitize_mime, BASIC_EMIT_MAX_FRAGMENTS,
    LEGACY_FILE_CAP, LEGACY_MAX_FRAGMENTS, NON_BASIC_EMIT_MAX_FRAGMENTS, inbound_message_id_ok,
    CONSENT_WAIT_MS, NOISE_FILE_CAP, PROOF_WAIT_MS, V1_PAYLOAD_CEILING,
};
use crate::identity::MeshIdentity;
use crate::noise_sessions::{
    bind_remote_static, local_is_initiator, proven_caps, HandshakePhase, HandshakeSlot,
    NoiseTables, ProvenPeerState, SessionSlot, HANDSHAKE_RETRY_MS, QUEUED_PRIVATE_TEXT_CAP,
};
use crate::private_dm::{
    decode_private_message, encode_delivered, encode_outbound_texts, encode_read, is_private_file_type,
    receipt_id,
};

pub const ORIGINATE_TTL: u8 = 7;
pub const CLOCK_WINDOW_MS: u64 = 120_000;
pub const DEDUP_CACHE_SIZE: usize = 2048;
pub const DEDUP_TTL_MS: u64 = 5 * 60 * 1000;
pub const ANNOUNCE_PERIOD_MS: u64 = 8_000;
pub const PEER_EXPIRY_MS: u64 = 60_000;
pub const HELD_53_MAX: usize = 32;
pub const HELD_53_TTL_MS: u64 = 30_000;
pub const RELAY_QUEUE_CAP: usize = 64;
pub const RATE_PER_SEC: u32 = 20;
pub const RATE_BURST: u32 = 40;
pub const RATE_MAP_CAP: usize = 256;
pub const RATE_IDLE_MS: u64 = 60_000;
pub const MAX_FRAME_BYTES: usize = 512;
pub const NICKNAME_MAX_BYTES: usize = 255;
pub const CLOCK_WINDOW_FRAGMENT_MS: u64 = 300_000;
pub const FRAGMENT_RATE_PER_SEC: u32 = 200;
pub const FRAGMENT_RATE_BURST: u32 = 400;
pub const RELAY_QUEUE_CAP_FRAG: usize = 512;

#[derive(Debug, Clone)]
pub struct EngineError {
    pub code: &'static str,
    pub message: String,
}

impl EngineError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn bad_args(message: impl Into<String>) -> Self {
        Self::new("BAD_ARGS", message)
    }
    pub fn not_init() -> Self {
        Self::new("NOT_INIT", "mesh engine is not initialized")
    }
    pub fn no_npub() -> Self {
        Self::new("NO_NPUB", "no Nostr public key is set")
    }
    pub fn no_ready_link() -> Self {
        Self::new("NO_READY_LINK", "no TX-ready mesh link")
    }
    pub fn frame_too_large() -> Self {
        Self::new("FRAME_TOO_LARGE", "on-air frame exceeds the originate cap")
    }
    pub fn nickname_too_long() -> Self {
        Self::new("NICKNAME_TOO_LONG", "nickname exceeds 255 UTF-8 bytes")
    }
    pub fn utf8() -> Self {
        Self::new("UTF8", "text is not valid UTF-8")
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL", message)
    }
    pub fn busy() -> Self {
        Self::new("MESH_BUSY", "mesh session table is busy")
    }
    pub fn tofu_import() -> Self {
        Self::new("TOFU_IMPORT", "TOFU pin noise key does not match peer id")
    }
    pub fn path_jail() -> Self {
        Self::new("PATH_JAIL", "path is outside the mesh media jail")
    }
}

pub type EngineResult<T> = Result<T, EngineError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Drop {
        reason: String,
    },
    Peer {
        peer_id_hex: String,
        nickname: String,
        signing_pub_hex: String,
        noise_pub_hex: String,
        badge: String,
        npub_hex: Option<String>,
        verified01: bool,
    },
    Public {
        peer_id_hex: String,
        nickname: String,
        text: String,
        timestamp_ms: u64,
        message_key: String,
    },
    Relay {
        frame_b64: String,
        ttl: u8,
    },
    Held53,
    AnnounceHint,
    Tx {
        frames_b64: Vec<String>,
        transfer_id: Option<String>,
    },
    Dm {
        peer_id_hex: String,
        message_id: String,
        text: String,
        timestamp_ms: u64,
    },
    Receipt {
        peer_id_hex: String,
        message_id: String,
        kind: String,
    },
    File {
        peer_id_hex: String,
        message_id: String,
        path: String,
        file_name: String,
        mime: String,
        size: u64,
        sha256_hex: String,
        private_media: bool,
    },
    Session {
        peer_id_hex: String,
        up: bool,
    },
    HandshakeDrop {
        peer_id_hex: String,
        reason: String,
    },
    Transfer {
        transfer_id: String,
        peer_id_hex: String,
        status: String,
        message_id: String,
        reason: Option<String>,
    },
    DmEncoded {
        peer_id_hex: String,
        message_id: String,
        part_count: usize,
    },
}

#[derive(Clone)]
pub(crate) struct TofuPin {
    pub(crate) signing_pub: [u8; 32],
    pub(crate) noise_pub: [u8; 32],
    pub(crate) nickname: String,
}

#[derive(Clone)]
struct PeerState {
    nickname: String,
    signing_pub: [u8; 32],
    noise_pub: [u8; 32],
    badge: String,
    npub: Option<[u8; 32]>,
    last_announce_ms: u64,
}

struct Held53 {
    sender: [u8; 8],
    packet: Packet,
    received_ms: u64,
}

struct DedupEntry {
    key: [u8; 32],
    seen_ms: u64,
}

struct RateState {
    tokens: f64,
    last_ms: u64,
}

#[derive(Clone, Copy)]
struct LinkState {
    mtu: u32,
    ready: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PendingFileState {
    Queued,
    WaitingSession,
    WaitingProof,
    SendNoise,
    NeedConsent,
    SendLegacy,
    Failed,
}

pub(crate) struct PendingFile {
    pub peer: [u8; 8],
    pub message_id: String,
    pub file_name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
    pub plaintext_consent: bool,
    pub basic_peer: bool,
    pub state: PendingFileState,
    pub proof_deadline_ms: u64,
}

#[derive(Debug, Clone)]
pub struct NoiseFilePlan {
    pub fragments: usize,
    pub chunk: usize,
    pub min_ready_cap: u32,
    pub max_content_bytes: usize,
    pub emit_max: u16,
    pub include_0x05: bool,
    pub min_mtu: u32,
}

pub struct Engine {
    pub(crate) identity: MeshIdentity,
    nickname: String,
    nostr_pub: Option<[u8; 32]>,
    pub(crate) tofu: HashMap<[u8; 8], TofuPin>,
    peers: HashMap<[u8; 8], PeerState>,
    held_53: Vec<Held53>,
    dedup: VecDeque<DedupEntry>,
    reassembler: Reassembler,
    links: HashMap<String, LinkState>,
    rate: HashMap<[u8; 8], RateState>,
    relay_queued: usize,
    last_announce_hint_ms: u64,
    pub(crate) noise: NoiseTables,
    pub(crate) blocked: BlockList,
    fragment_rate: HashMap<[u8; 8], RateState>,
    relay_queued_frag: usize,
    pub(crate) transfers: HashMap<String, PendingFile>,
    pub(crate) pending_tx: Vec<Action>,
    pub(crate) cache_inbox: PathBuf,
    pub(crate) media_root: PathBuf,
    pub(crate) plaintext_consent: HashSet<[u8; 8]>,
    pub(crate) now_hint_ms: u64,
    pub(crate) queued_private_text: Vec<QueuedPrivateText>,
    pub(crate) locked_dm_encoding: HashMap<([u8; 8], String), bool>,
}

#[derive(Clone)]
pub(crate) struct QueuedPrivateText {
    pub(crate) peer: [u8; 8],
    pub(crate) message_id: String,
    pub(crate) text: String,
    pub(crate) expected_part_count: Option<usize>,
}

impl Engine {
    pub fn init(
        noise_secret: [u8; 32],
        ed25519_seed: [u8; 32],
        nickname: &str,
        nostr_pub: Option<[u8; 32]>,
    ) -> EngineResult<Self> {
        check_nickname(nickname)?;
        let identity = MeshIdentity::from_secrets(noise_secret, ed25519_seed)?;
        Ok(Self {
            identity,
            nickname: nickname.to_string(),
            nostr_pub,
            tofu: HashMap::new(),
            peers: HashMap::new(),
            held_53: Vec::new(),
            dedup: VecDeque::new(),
            reassembler: Reassembler::new(),
            links: HashMap::new(),
            rate: HashMap::new(),
            relay_queued: 0,
            last_announce_hint_ms: 0,
            noise: NoiseTables::new(),
            blocked: BlockList::new(),
            fragment_rate: HashMap::new(),
            relay_queued_frag: 0,
            transfers: HashMap::new(),
            pending_tx: Vec::new(),
            cache_inbox: std::env::temp_dir().join("mesh-inbox"),
            media_root: std::env::temp_dir().join("mesh-media"),
            plaintext_consent: HashSet::new(),
            now_hint_ms: 0,
            queued_private_text: Vec::new(),
            locked_dm_encoding: HashMap::new(),
        })
    }

    pub fn set_nickname(&mut self, nickname: &str) -> EngineResult<()> {
        check_nickname(nickname)?;
        self.nickname = nickname.to_string();
        Ok(())
    }

    pub fn set_npub(&mut self, nostr_pub: Option<[u8; 32]>) {
        self.nostr_pub = nostr_pub;
    }

    pub fn peer_id_hex(&self) -> String {
        hex::encode(self.identity.peer_id())
    }

    pub fn peer_id_bytes(&self) -> [u8; 8] {
        self.identity.peer_id()
    }

    pub fn noise_pub_hex(&self) -> String {
        hex::encode(self.identity.noise_public())
    }

    pub fn signing_pub_hex(&self) -> String {
        hex::encode(self.identity.signing_public())
    }

    pub fn set_link_mtu(&mut self, link_id: &str, mtu: u32) -> EngineResult<u32> {
        if link_id.is_empty() {
            return Err(EngineError::bad_args("empty link id"));
        }
        let mtu = mtu.max(23);
        self.links
            .insert(link_id.to_string(), LinkState { mtu, ready: true });
        Ok(link_cap(mtu))
    }

    pub fn clear_link(&mut self, link_id: &str) {
        self.links.remove(link_id);
    }

    pub fn originate_cap(&self) -> (u32, u32) {
        let mut max_cap = 0u32;
        let mut ready = 0u32;
        for link in self.links.values() {
            if link.ready {
                ready += 1;
                max_cap = max_cap.max(link_cap(link.mtu));
            }
        }
        (max_cap, ready)
    }

    pub fn assert_tx_fits(&self, frame: &[u8], link_id: &str) -> EngineResult<()> {
        if frame.len() > MAX_FRAME_BYTES {
            return Err(EngineError::frame_too_large());
        }
        let Some(link) = self.links.get(link_id) else {
            return Err(EngineError::no_ready_link());
        };
        if !link.ready {
            return Err(EngineError::no_ready_link());
        }
        if frame.len() as u32 > link_cap(link.mtu) {
            return Err(EngineError::frame_too_large());
        }
        Ok(())
    }

    pub fn build_announce(&mut self, now_ms: u64) -> EngineResult<Vec<u8>> {
        let payload = Announce::new(
            self.nickname.clone(),
            self.identity.noise_public().to_vec(),
            self.identity.signing_public().to_vec(),
        )
        .with_capabilities(
            PeerCapabilities::PRIVATE_MEDIA.union(PeerCapabilities::PRIVATE_MEDIA_RECEIPTS),
        )
        .encode()
        .map_err(|e| EngineError::internal(e.to_string()))?;
        self.originate_signed(msg_type::ANNOUNCE, payload, now_ms)
    }

    pub fn build_sonar_announce(&mut self, now_ms: u64) -> EngineResult<Vec<u8>> {
        let Some(npub) = self.nostr_pub else {
            return Err(EngineError::no_npub());
        };
        let payload = SonarAnnounce::new(npub, 0x00)
            .encode()
            .map_err(|e| EngineError::internal(e.to_string()))?;
        if payload.len() > MAX_MESH_PAYLOAD_BYTES {
            return Err(EngineError::frame_too_large());
        }
        self.originate_signed(msg_type::SONAR_ANNOUNCE, payload, now_ms)
    }

    pub fn build_public_message(&mut self, text: &str, now_ms: u64) -> EngineResult<Vec<u8>> {
        if text.is_empty() {
            return Err(EngineError::bad_args("empty public message"));
        }
        let (_, ready) = self.originate_cap();
        if ready == 0 {
            return Err(EngineError::no_ready_link());
        }
        if text.len() > 128 * 1024 {
            return Err(EngineError::frame_too_large());
        }
        self.originate_signed(msg_type::MESSAGE, text.as_bytes().to_vec(), now_ms)
    }

    fn originate_signed(
        &mut self,
        type_: u8,
        payload: Vec<u8>,
        now_ms: u64,
    ) -> EngineResult<Vec<u8>> {
        let (cap, ready) = self.originate_cap();
        if ready == 0 {
            return Err(EngineError::no_ready_link());
        }
        let mut packet = Packet::new(type_, ORIGINATE_TTL, now_ms, self.identity.peer_id())
            .to(BROADCAST_RECIPIENT)
            .with_payload(payload);
        sign_packet(&mut packet, &self.identity.signer())
            .map_err(|e| EngineError::internal(e.to_string()))?;
        let frame = encode_on_air(&packet)?;
        if frame.len() as u32 > cap {
            return Err(EngineError::frame_too_large());
        }
        Ok(frame)
    }

    pub fn ingest_frame(
        &mut self,
        frame: &[u8],
        now_ms: u64,
        _from_peer_hint: Option<&str>,
    ) -> Vec<Action> {
        self.ingest_inner(frame, now_ms, false)
    }

    fn ingest_inner(&mut self, frame: &[u8], now_ms: u64, reassembled: bool) -> Vec<Action> {
        self.now_hint_ms = now_ms;
        if !reassembled && frame.len() > MAX_FRAME_BYTES {
            return vec![Action::Drop {
                reason: "frame exceeds 512 bytes".into(),
            }];
        }
        if frame.len() < 2 {
            return vec![Action::Drop {
                reason: "truncated frame".into(),
            }];
        }

        if frame[1] == msg_type::FRAGMENT {
            return self.ingest_fragment(frame, now_ms);
        }

        let packet = match Packet::decode(frame) {
            Ok(p) => p,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "decode failed".into(),
                }]
            }
        };

        let window = if reassembled {
            CLOCK_WINDOW_FRAGMENT_MS
        } else {
            CLOCK_WINDOW_MS
        };
        if clock_skew(packet.timestamp, now_ms) > window {
            return vec![Action::Drop {
                reason: "clock window".into(),
            }];
        }

        if !self.allow_rate(packet.sender_id, now_ms) {
            return vec![Action::Drop {
                reason: "rate limit".into(),
            }];
        }

        if self.is_duplicate(&packet, now_ms) {
            return vec![Action::Drop {
                reason: "duplicate".into(),
            }];
        }

        // Echoed local frames must never become radar peers, TOFU pins, or held 0x53.
        // Identify self by peer ID, never by nickname.
        if packet.sender_id == self.identity.peer_id() {
            return vec![Action::Drop {
                reason: "self packet".into(),
            }];
        }

        let mut actions = self.apply_typed(&packet, now_ms);
        if let Some(relay) = self.maybe_relay(&packet, frame, &actions) {
            actions.push(relay);
        }
        actions.append(&mut self.take_pending_tx());
        actions
    }

    fn ingest_fragment(&mut self, frame: &[u8], now_ms: u64) -> Vec<Action> {
        let packet = match Packet::decode(frame) {
            Ok(p) => p,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "fragment decode failed".into(),
                }]
            }
        };
        if clock_skew(packet.timestamp, now_ms) > CLOCK_WINDOW_FRAGMENT_MS {
            return vec![Action::Drop {
                reason: "clock window".into(),
            }];
        }
        if !self.allow_fragment_rate(packet.sender_id, now_ms) {
            return vec![Action::Drop {
                reason: "rate limit".into(),
            }];
        }
        if self.is_duplicate(&packet, now_ms) {
            return vec![Action::Drop {
                reason: "duplicate".into(),
            }];
        }
        if packet.sender_id == self.identity.peer_id() {
            return vec![Action::Drop {
                reason: "self packet".into(),
            }];
        }
        let Some(frag) = Fragment::decode_payload(&packet.payload) else {
            return vec![Action::Drop {
                reason: "malformed fragment".into(),
            }];
        };
        if frag.total == 0 || frag.total > MAX_FRAGMENTS {
            return vec![Action::Drop {
                reason: "fragment total out of bounds".into(),
            }];
        }

        let mut actions = Vec::new();
        if let Some(relay) = self.maybe_relay_fragment(&packet, frame) {
            actions.push(relay);
        }

        if let Some(original) = self.reassembler.add(packet.sender_id, &frag, now_ms) {
            let mut inner = self.ingest_inner(&original, now_ms, true);
            actions.append(&mut inner);
        }
        actions.append(&mut self.take_pending_tx());
        actions
    }

    fn apply_typed(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        match packet.type_ {
            msg_type::ANNOUNCE => self.apply_announce(packet, now_ms),
            msg_type::SONAR_ANNOUNCE => self.apply_sonar(packet, now_ms),
            msg_type::MESSAGE => self.apply_public(packet),
            msg_type::NOISE_HANDSHAKE => self.apply_handshake(packet, now_ms),
            msg_type::NOISE_ENCRYPTED => self.apply_noise_encrypted(packet, now_ms),
            msg_type::FILE_TRANSFER => self.apply_file_transfer(packet, now_ms),
            _ => Vec::new(),
        }
    }

    fn apply_announce(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        if packet.signature.is_none() {
            return vec![Action::Drop {
                reason: "unsigned announce".into(),
            }];
        }
        let announce = match Announce::decode(&packet.payload) {
            Ok(a) => a,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "announce decode failed".into(),
                }]
            }
        };
        if announce.nickname.len() > NICKNAME_MAX_BYTES {
            return vec![Action::Drop {
                reason: "nickname too long".into(),
            }];
        }
        if announce.noise_public_key.len() != 32 || announce.signing_public_key.len() != 32 {
            return vec![Action::Drop {
                reason: "announce key length".into(),
            }];
        }
        let derived = peer_id_bytes(&announce.noise_public_key);
        if packet.sender_id != derived {
            return vec![Action::Drop {
                reason: "senderID/peerID mismatch".into(),
            }];
        }
        if !verify_packet(packet, &announce.signing_public_key) {
            return vec![Action::Drop {
                reason: "bad announce signature".into(),
            }];
        }
        let mut signing = [0u8; 32];
        signing.copy_from_slice(&announce.signing_public_key);
        let mut noise = [0u8; 32];
        noise.copy_from_slice(&announce.noise_public_key);
        if self.is_local_announce(packet.sender_id, &noise, &signing) {
            return vec![Action::Drop {
                reason: "self announce".into(),
            }];
        }

        if let Some(pin) = self.tofu.get(&packet.sender_id) {
            if pin.signing_pub != signing {
                return vec![Action::Drop {
                    reason: "TOFU impersonation".into(),
                }];
            }
            if pin.noise_pub != [0u8; 32] && pin.noise_pub != noise {
                return vec![Action::Drop {
                    reason: "TOFU impersonation".into(),
                }];
            }
        } else {
            self.tofu.insert(
                packet.sender_id,
                TofuPin {
                    signing_pub: signing,
                    noise_pub: noise,
                    nickname: announce.nickname.clone(),
                },
            );
        }
        if let Some(pin) = self.tofu.get_mut(&packet.sender_id) {
            pin.nickname = announce.nickname.clone();
            if pin.noise_pub == [0u8; 32] {
                pin.noise_pub = noise;
            }
        }

        let existing_npub = self.peers.get(&packet.sender_id).and_then(|p| p.npub);
        let badge = if existing_npub.is_some() {
            "sonar"
        } else {
            "bitchat"
        };
        self.peers.insert(
            packet.sender_id,
            PeerState {
                nickname: announce.nickname.clone(),
                signing_pub: signing,
                noise_pub: noise,
                badge: badge.into(),
                npub: existing_npub,
                last_announce_ms: now_ms,
            },
        );

        let mut actions = vec![peer_action(
            packet.sender_id,
            &announce.nickname,
            signing,
            noise,
            badge,
            existing_npub,
        )];

        let held: Vec<Held53> = self
            .held_53
            .drain(..)
            .filter(|h| {
                if now_ms.saturating_sub(h.received_ms) > HELD_53_TTL_MS {
                    return false;
                }
                true
            })
            .collect();
        let mut keep = Vec::new();
        for h in held {
            if h.sender == packet.sender_id {
                actions.extend(self.verify_held_sonar(&h.packet, now_ms));
            } else {
                keep.push(h);
            }
        }
        self.held_53 = keep;
        actions
    }

    fn apply_sonar(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        if packet.signature.is_none() {
            return vec![Action::Drop {
                reason: "unsigned sonar announce".into(),
            }];
        }
        if packet.version != 1 {
            return vec![Action::Drop {
                reason: "sonar version".into(),
            }];
        }
        if packet.sender_id == self.identity.peer_id() {
            return vec![Action::Drop {
                reason: "self sonar announce".into(),
            }];
        }
        if SonarAnnounce::decode(&packet.payload).is_err() {
            return vec![Action::Drop {
                reason: "sonar decode failed".into(),
            }];
        }
        if !self.peers.contains_key(&packet.sender_id) {
            self.expire_held(now_ms);
            if let Some(existing) = self
                .held_53
                .iter_mut()
                .find(|h| h.sender == packet.sender_id)
            {
                existing.packet = packet.clone();
                existing.received_ms = now_ms;
                return vec![Action::Held53];
            }
            // Drop the new packet when the hold queue is full so a flood cannot
            // evict a previously held valid 0x53 for a peer that later announces.
            if self.held_53.len() >= HELD_53_MAX {
                return vec![Action::Drop {
                    reason: "held 0x53 queue full".into(),
                }];
            }
            self.held_53.push(Held53 {
                sender: packet.sender_id,
                packet: packet.clone(),
                received_ms: now_ms,
            });
            return vec![Action::Held53];
        }
        self.verify_held_sonar(packet, now_ms)
    }

    fn verify_held_sonar(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        let Some(peer) = self.peers.get(&packet.sender_id).cloned() else {
            return vec![Action::Drop {
                reason: "sonar without announce".into(),
            }];
        };
        if !verify_packet(packet, &peer.signing_pub) {
            return vec![Action::Drop {
                reason: "bad sonar signature".into(),
            }];
        }
        let sonar = match SonarAnnounce::decode(&packet.payload) {
            Ok(s) => s,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "sonar decode failed".into(),
                }]
            }
        };
        if let Some(p) = self.peers.get_mut(&packet.sender_id) {
            p.badge = "sonar".into();
            p.npub = Some(sonar.npub);
            p.last_announce_ms = p.last_announce_ms.max(now_ms);
        }
        vec![peer_action(
            packet.sender_id,
            &peer.nickname,
            peer.signing_pub,
            peer.noise_pub,
            "sonar",
            Some(sonar.npub),
        )]
    }

    fn apply_public(&mut self, packet: &Packet) -> Vec<Action> {
        if packet.signature.is_none() {
            return vec![Action::Drop {
                reason: "unsigned public message".into(),
            }];
        }
        if packet.sender_id == self.identity.peer_id() {
            return vec![Action::Drop {
                reason: "self public message".into(),
            }];
        }
        let Some(pin) = self.tofu.get(&packet.sender_id) else {
            return vec![Action::Drop {
                reason: "unknown TOFU pin".into(),
            }];
        };
        if !verify_packet(packet, &pin.signing_pub) {
            return vec![Action::Drop {
                reason: "bad public signature".into(),
            }];
        }
        let text = match std::str::from_utf8(&packet.payload) {
            Ok(t) => t.to_string(),
            Err(_) => {
                return vec![Action::Drop {
                    reason: "public payload utf8".into(),
                }]
            }
        };
        let nickname = self
            .peers
            .get(&packet.sender_id)
            .map(|p| p.nickname.clone())
            .unwrap_or_else(|| pin.nickname.clone());
        let message_key = public_message_key(packet);
        vec![Action::Public {
            peer_id_hex: hex::encode(packet.sender_id),
            nickname,
            text,
            timestamp_ms: packet.timestamp,
            message_key,
        }]
    }

    fn maybe_relay(
        &mut self,
        packet: &Packet,
        received: &[u8],
        actions: &[Action],
    ) -> Option<Action> {
        if packet.ttl == 0 {
            return None;
        }
        if packet.sender_id == self.identity.peer_id() {
            return None;
        }
        if drop_forbids_relay(actions) {
            return None;
        }
        let eligible = match packet.type_ {
            msg_type::ANNOUNCE | msg_type::MESSAGE | msg_type::SONAR_ANNOUNCE => actions
                .iter()
                .any(|a| matches!(a, Action::Peer { .. } | Action::Public { .. })),
            msg_type::FRAGMENT => true,
            msg_type::NOISE_HANDSHAKE
            | msg_type::NOISE_ENCRYPTED
            | msg_type::FILE_TRANSFER => true,
            _ => true, // unknown types decoded at frame level
        };
        if !eligible {
            return None;
        }
        self.encode_relay(packet, received, false)
    }

    fn maybe_relay_fragment(&mut self, packet: &Packet, received: &[u8]) -> Option<Action> {
        if packet.ttl == 0 || packet.sender_id == self.identity.peer_id() {
            return None;
        }
        self.encode_relay(packet, received, true)
    }

    fn encode_relay(&mut self, packet: &Packet, received: &[u8], fragment: bool) -> Option<Action> {
        if fragment {
            if self.relay_queued_frag >= RELAY_QUEUE_CAP_FRAG {
                return None;
            }
        } else if self.relay_queued >= RELAY_QUEUE_CAP {
            return None;
        }
        let mut relayed = packet.clone();
        relayed.ttl = packet.ttl.saturating_sub(1);
        let frame = encode_relay_frame(&relayed, received).ok()?;
        if fragment {
            self.relay_queued_frag = self.relay_queued_frag.saturating_add(1);
        } else {
            self.relay_queued = self.relay_queued.saturating_add(1);
        }
        Some(Action::Relay {
            frame_b64: b64_encode(&frame),
            ttl: relayed.ttl,
        })
    }

    pub fn note_relay_sent(&mut self) {
        if self.relay_queued_frag > 0 && self.relay_queued == 0 {
            self.relay_queued_frag = self.relay_queued_frag.saturating_sub(1);
        } else if self.relay_queued > 0 {
            self.relay_queued = self.relay_queued.saturating_sub(1);
        } else {
            self.relay_queued_frag = self.relay_queued_frag.saturating_sub(1);
        }
    }

    pub fn relay_outstanding(&self) -> usize {
        self.relay_queued
    }

    pub fn relay_outstanding_frag(&self) -> usize {
        self.relay_queued_frag
    }

    pub fn rate_map_len(&self) -> usize {
        self.rate.len()
    }

    pub fn held_53_len(&self) -> usize {
        self.held_53.len()
    }

    pub fn tick(&mut self, now_ms: u64) -> Vec<Action> {
        self.now_hint_ms = now_ms;
        self.reassembler.sweep(now_ms);
        self.expire_held(now_ms);
        self.expire_dedup(now_ms);
        self.expire_rate(now_ms);
        self.expire_fragment_rate(now_ms);
        let mut actions = self.tick_m4(now_ms);
        self.peers
            .retain(|_, p| now_ms.saturating_sub(p.last_announce_ms) <= PEER_EXPIRY_MS);
        let (_, ready) = self.originate_cap();
        if ready > 0 && now_ms.saturating_sub(self.last_announce_hint_ms) >= ANNOUNCE_PERIOD_MS {
            self.last_announce_hint_ms = now_ms;
            actions.push(Action::AnnounceHint);
        }
        actions.append(&mut self.take_pending_tx());
        actions
    }

    pub fn peer_snapshot(&self) -> Vec<Action> {
        self.peers
            .iter()
            .filter(|(id, p)| !self.is_local_announce(**id, &p.noise_pub, &p.signing_pub))
            .map(|(id, p)| {
                peer_action(
                    *id,
                    &p.nickname,
                    p.signing_pub,
                    p.noise_pub,
                    &p.badge,
                    p.npub,
                )
            })
            .collect()
    }

    pub fn tofu_import(&mut self, pins: &[([u8; 8], [u8; 32])]) {
        let expanded: Vec<([u8; 8], [u8; 32], [u8; 32])> = pins
            .iter()
            .map(|(peer, signing)| (*peer, *signing, [0u8; 32]))
            .collect();
        let _ = self.tofu_import_noise(&expanded);
    }

    pub fn tofu_import_noise(
        &mut self,
        pins: &[([u8; 8], [u8; 32], [u8; 32])],
    ) -> EngineResult<()> {
        for (peer, signing, noise) in pins {
            if self.is_local_pin(*peer, signing) {
                continue;
            }
            if *noise != [0u8; 32] && peer_id_bytes(noise) != *peer {
                return Err(EngineError::tofu_import());
            }
            self.tofu.entry(*peer).or_insert(TofuPin {
                signing_pub: *signing,
                noise_pub: *noise,
                nickname: String::new(),
            });
            if let Some(pin) = self.tofu.get_mut(peer) {
                if pin.noise_pub == [0u8; 32] && *noise != [0u8; 32] {
                    pin.noise_pub = *noise;
                }
            }
        }
        let local_peer = self.identity.peer_id();
        let local_signing = self.identity.signing_public();
        let local_noise = self.identity.noise_public();
        self.tofu
            .retain(|peer, pin| *peer != local_peer && pin.signing_pub != local_signing);
        self.peers.retain(|peer, state| {
            *peer != local_peer && state.noise_pub != local_noise && state.signing_pub != local_signing
        });
        Ok(())
    }

    pub fn tofu_export(&self) -> Vec<([u8; 8], [u8; 32])> {
        self.tofu
            .iter()
            .filter(|(id, pin)| !self.is_local_pin(**id, &pin.signing_pub))
            .map(|(id, pin)| (*id, pin.signing_pub))
            .collect()
    }

    pub fn tofu_export_noise(&self) -> Vec<([u8; 8], [u8; 32], [u8; 32])> {
        self.tofu
            .iter()
            .filter(|(id, pin)| !self.is_local_pin(**id, &pin.signing_pub))
            .map(|(id, pin)| (*id, pin.signing_pub, pin.noise_pub))
            .collect()
    }

    fn is_local_announce(&self, sender_id: [u8; 8], noise: &[u8; 32], signing: &[u8; 32]) -> bool {
        sender_id == self.identity.peer_id()
            || noise == &self.identity.noise_public()
            || signing == &self.identity.signing_public()
    }

    fn is_local_pin(&self, peer_id: [u8; 8], signing: &[u8; 32]) -> bool {
        peer_id == self.identity.peer_id() || signing == &self.identity.signing_public()
    }

    fn is_duplicate(&mut self, packet: &Packet, now_ms: u64) -> bool {
        self.expire_dedup(now_ms);
        let key = dedup_key(packet);
        if self.dedup.iter().any(|e| e.key == key) {
            return true;
        }
        if self.dedup.len() >= DEDUP_CACHE_SIZE {
            self.dedup.pop_front();
        }
        self.dedup.push_back(DedupEntry {
            key,
            seen_ms: now_ms,
        });
        false
    }

    fn expire_dedup(&mut self, now_ms: u64) {
        while let Some(front) = self.dedup.front() {
            if now_ms.saturating_sub(front.seen_ms) > DEDUP_TTL_MS {
                self.dedup.pop_front();
            } else {
                break;
            }
        }
    }

    fn expire_held(&mut self, now_ms: u64) {
        self.held_53
            .retain(|h| now_ms.saturating_sub(h.received_ms) <= HELD_53_TTL_MS);
    }

    fn expire_rate(&mut self, now_ms: u64) {
        self.rate
            .retain(|_, state| now_ms.saturating_sub(state.last_ms) <= RATE_IDLE_MS);
    }

    fn allow_rate(&mut self, sender: [u8; 8], now_ms: u64) -> bool {
        self.expire_rate(now_ms);
        if !self.rate.contains_key(&sender) && self.rate.len() >= RATE_MAP_CAP {
            if let Some(oldest) = self
                .rate
                .iter()
                .min_by_key(|(_, state)| state.last_ms)
                .map(|(id, _)| *id)
            {
                self.rate.remove(&oldest);
            }
        }
        let state = self.rate.entry(sender).or_insert(RateState {
            tokens: RATE_BURST as f64,
            last_ms: now_ms,
        });
        let elapsed = now_ms.saturating_sub(state.last_ms) as f64 / 1000.0;
        state.tokens = (state.tokens + elapsed * RATE_PER_SEC as f64).min(RATE_BURST as f64);
        state.last_ms = now_ms;
        if state.tokens < 1.0 {
            return false;
        }
        state.tokens -= 1.0;
        true
    }

    fn expire_fragment_rate(&mut self, now_ms: u64) {
        self.fragment_rate
            .retain(|_, state| now_ms.saturating_sub(state.last_ms) <= RATE_IDLE_MS);
    }

    fn allow_fragment_rate(&mut self, sender: [u8; 8], now_ms: u64) -> bool {
        self.expire_fragment_rate(now_ms);
        if !self.fragment_rate.contains_key(&sender) && self.fragment_rate.len() >= RATE_MAP_CAP {
            if let Some(oldest) = self
                .fragment_rate
                .iter()
                .min_by_key(|(_, state)| state.last_ms)
                .map(|(id, _)| *id)
            {
                self.fragment_rate.remove(&oldest);
            }
        }
        let state = self.fragment_rate.entry(sender).or_insert(RateState {
            tokens: FRAGMENT_RATE_BURST as f64,
            last_ms: now_ms,
        });
        let elapsed = now_ms.saturating_sub(state.last_ms) as f64 / 1000.0;
        state.tokens =
            (state.tokens + elapsed * FRAGMENT_RATE_PER_SEC as f64).min(FRAGMENT_RATE_BURST as f64);
        state.last_ms = now_ms;
        if state.tokens < 1.0 {
            return false;
        }
        state.tokens -= 1.0;
        true
    }

    pub(crate) fn take_pending_tx(&mut self) -> Vec<Action> {
        std::mem::take(&mut self.pending_tx)
    }

    pub(crate) fn queue_tx_frames(&mut self, frames: Vec<Vec<u8>>, transfer_id: Option<String>) {
        if frames.is_empty() {
            return;
        }
        self.pending_tx.push(Action::Tx {
            frames_b64: frames.iter().map(|f| b64_encode(f)).collect(),
            transfer_id,
        });
    }
}

fn drop_forbids_relay(actions: &[Action]) -> bool {
    actions.iter().any(|a| match a {
        Action::Drop { reason } => {
            let r = reason.to_ascii_lowercase();
            r.contains("impersonation")
                || r.contains("bad announce signature")
                || r.contains("unsigned announce")
                || r.contains("senderid/peerid mismatch")
                || r.contains("announce decode failed")
                || r.contains("sonar decode failed")
                || r.contains("announce key length")
                || r.contains("nickname too long")
                || r.contains("self announce")
                || r.contains("self packet")
                || r == "decode failed"
                || r.contains("fragment decode failed")
        }
        _ => false,
    })
}

#[allow(dead_code)]
fn local_policy_drop(actions: &[Action]) -> bool {
    actions.iter().any(|a| matches!(a, Action::Drop { .. }))
}

fn check_nickname(nickname: &str) -> EngineResult<()> {
    if nickname.len() > NICKNAME_MAX_BYTES {
        return Err(EngineError::nickname_too_long());
    }
    Ok(())
}

fn link_cap(mtu: u32) -> u32 {
    mtu.min(MAX_FRAME_BYTES as u32).saturating_sub(3)
}

fn clock_skew(ts: u64, now_ms: u64) -> u64 {
    ts.abs_diff(now_ms)
}

#[allow(dead_code)]
fn is_m4_plus(type_: u8) -> bool {
    matches!(
        type_,
        msg_type::NOISE_HANDSHAKE
            | msg_type::NOISE_ENCRYPTED
            | msg_type::FILE_TRANSFER
            | msg_type::REQUEST_SYNC
    )
}

/// On-air encode for originate and relay. Never `Packet::encode()`.
pub fn encode_on_air(packet: &Packet) -> EngineResult<Vec<u8>> {
    packet
        .encode_with(PaddingPolicy::NoiseOnly)
        .map_err(|e| EngineError::internal(e.to_string()))
}

fn encode_relay_frame(packet: &Packet, received: &[u8]) -> EngineResult<Vec<u8>> {
    let noise_only = encode_on_air(packet)?;
    let unpadded = bitchat_protocol::padding::unpad(received);
    if unpadded.len() != received.len() && unpadded.len() == noise_only.len() {
        // Preserve the received pad shape when the relayed unpadded length matches.
        let pad_len = received.len() - unpadded.len();
        if pad_len > 0 && pad_len <= 255 {
            let mut padded = noise_only;
            padded.extend(std::iter::repeat(pad_len as u8).take(pad_len));
            return Ok(padded);
        }
    }
    Ok(noise_only)
}

fn wire_payload_bytes(packet: &Packet) -> Vec<u8> {
    packet
        .wire_payload
        .as_ref()
        .map(|w| w.bytes.clone())
        .unwrap_or_else(|| packet.payload.clone())
}

fn dedup_key(packet: &Packet) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(packet.sender_id);
    hasher.update(packet.timestamp.to_be_bytes());
    hasher.update([packet.type_]);
    hasher.update(Sha256::digest(wire_payload_bytes(packet)));
    hasher.finalize().into()
}

fn public_message_key(packet: &Packet) -> String {
    hex::encode(dedup_key(packet))
}

fn peer_action(
    peer_id: [u8; 8],
    nickname: &str,
    signing: [u8; 32],
    noise: [u8; 32],
    badge: &str,
    npub: Option<[u8; 32]>,
) -> Action {
    Action::Peer {
        peer_id_hex: hex::encode(peer_id),
        nickname: nickname.to_string(),
        signing_pub_hex: hex::encode(signing),
        noise_pub_hex: hex::encode(noise),
        badge: badge.to_string(),
        npub_hex: npub.map(hex::encode),
        verified01: true,
    }
}

pub fn b64_encode(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        out.push(T[(b0 >> 2) as usize] as char);
        out.push(T[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(T[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < bytes.len() {
            out.push(T[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

pub fn b64_decode(s: &str) -> EngineResult<Vec<u8>> {
    fn val(c: u8) -> EngineResult<u8> {
        match c {
            b'A'..=b'Z' => Ok(c - b'A'),
            b'a'..=b'z' => Ok(c - b'a' + 26),
            b'0'..=b'9' => Ok(c - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(EngineError::bad_args("invalid base64")),
        }
    }
    let bytes = s.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err(EngineError::bad_args("invalid base64 length"));
    }
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let pad = (bytes[i + 2] == b'=') as usize + (bytes[i + 3] == b'=') as usize;
        let n = ((val(bytes[i])? as u32) << 18)
            | ((val(bytes[i + 1])? as u32) << 12)
            | ((if bytes[i + 2] == b'=' {
                0
            } else {
                val(bytes[i + 2])? as u32
            }) << 6)
            | (if bytes[i + 3] == b'=' {
                0
            } else {
                val(bytes[i + 3])? as u32
            });
        out.push(((n >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((n & 0xff) as u8);
        }
        i += 4;
    }
    Ok(out)
}

/// Test helper: sign and NoiseOnly-encode a packet from a foreign identity.
pub fn encode_foreign_signed(
    noise_secret: [u8; 32],
    ed25519_seed: [u8; 32],
    type_: u8,
    ttl: u8,
    timestamp: u64,
    payload: Vec<u8>,
) -> EngineResult<Vec<u8>> {
    let id = MeshIdentity::from_secrets(noise_secret, ed25519_seed)?;
    let mut packet = Packet::new(type_, ttl, timestamp, id.peer_id())
        .to(BROADCAST_RECIPIENT)
        .with_payload(payload);
    sign_packet(&mut packet, &id.signer()).map_err(|e| EngineError::internal(e.to_string()))?;
    encode_on_air(&packet)
}

pub fn foreign_announce_payload(
    nickname: &str,
    noise_secret: [u8; 32],
    ed25519_seed: [u8; 32],
) -> EngineResult<Vec<u8>> {
    let id = MeshIdentity::from_secrets(noise_secret, ed25519_seed)?;
    Announce::new(
        nickname.to_string(),
        id.noise_public().to_vec(),
        id.signing_public().to_vec(),
    )
    .encode()
    .map_err(|e| EngineError::internal(e.to_string()))
}

pub fn foreign_peer_id(noise_secret: [u8; 32], ed25519_seed: [u8; 32]) -> EngineResult<[u8; 8]> {
    Ok(MeshIdentity::from_secrets(noise_secret, ed25519_seed)?.peer_id())
}

include!("engine_m4.rs");
