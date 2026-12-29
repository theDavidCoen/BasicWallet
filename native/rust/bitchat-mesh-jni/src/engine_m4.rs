// M4 Noise sessions, private DMs, files, fragmentation TX, and block policy.
// Included from engine.rs so these methods share Engine private state.

impl Engine {
    pub fn set_cache_inbox(&mut self, path: PathBuf) {
        self.cache_inbox = path;
    }

    pub fn set_media_root(&mut self, path: PathBuf) {
        let _ = std::fs::create_dir_all(&path);
        self.media_root = path;
    }

    pub fn media_root(&self) -> &std::path::Path {
        &self.media_root
    }

    pub fn set_blocked_peers(&mut self, peers: &[[u8; 8]]) {
        let set: HashSet<[u8; 8]> = peers.iter().copied().collect();
        for peer in &set {
            self.drop_peer_session(peer, "blocked");
        }
        self.blocked.replace(set);
    }

    pub fn set_block_list_loaded(&mut self, loaded: bool) {
        self.blocked.set_loaded(loaded);
        if !loaded {
            self.noise.drop_all();
        }
    }

    pub fn reset_peer_session(&mut self, peer: [u8; 8]) -> Vec<Action> {
        self.drop_peer_session(&peer, "reset");
        vec![Action::Session {
            peer_id_hex: hex::encode(peer),
            up: false,
        }]
    }

    pub fn drop_sessions(&mut self) -> Vec<Action> {
        self.noise.drop_all();
        self.queued_private_text.clear();
        self.locked_dm_encoding.clear();
        let ids: Vec<String> = self.transfers.keys().cloned().collect();
        let mut actions = Vec::new();
        for id in ids {
            if let Some(transfer) = self.transfers.remove(&id) {
                actions.push(Action::Transfer {
                    transfer_id: id,
                    peer_id_hex: hex::encode(transfer.peer),
                    status: "failed".into(),
                    message_id: transfer.message_id,
                    reason: None,
                });
            }
        }
        actions
    }

    pub fn session_is_initiator(&self, peer: [u8; 8]) -> Option<bool> {
        self.noise.sessions.get(&peer).map(|session| session.initiator)
    }

    pub fn record_plaintext_consent(&mut self, peer: [u8; 8]) {
        self.plaintext_consent.insert(peer);
    }

    pub fn prove_caps(&self, peer: [u8; 8]) -> (bool, bool) {
        match self.noise.proven.get(&peer) {
            Some(p) => (
                p.capabilities.contains(PeerCapabilities::PRIVATE_MEDIA),
                p.capabilities
                    .contains(PeerCapabilities::PRIVATE_MEDIA_RECEIPTS),
            ),
            None => (false, false),
        }
    }

    pub fn session_up(&self, peer: [u8; 8]) -> bool {
        self.noise.sessions.contains_key(&peer)
    }

    pub fn handshake_pending(&self, peer: [u8; 8]) -> bool {
        self.noise.handshakes.contains_key(&peer)
    }

    pub fn session_count(&self) -> usize {
        self.noise.sessions.len()
    }

    /// Host-test hook: treat the next encrypt as past `MAX_NONCE`.
    pub fn mark_session_nonce_exhausted_for_test(&mut self, peer: [u8; 8]) {
        if let Some(session) = self.noise.sessions.get_mut(&peer) {
            session.nonce_override = Some(MAX_NONCE + 1);
        }
    }

    /// Host-test hook: drop the live session while leaving proven peer state.
    pub fn forget_session_keep_proven_for_test(&mut self, peer: [u8; 8]) {
        self.noise.sessions.remove(&peer);
    }

    pub fn session_in_flight(&self, peer: [u8; 8]) -> bool {
        self.noise
            .sessions
            .get(&peer)
            .map(|session| session.in_flight)
            .unwrap_or(false)
    }

    pub fn cancel_legacy_file(&mut self, transfer_id: &str, now_ms: u64) -> EngineResult<Vec<Action>> {
        self.now_hint_ms = now_ms;
        let Some(file) = self.transfers.get(transfer_id) else {
            return Err(EngineError::bad_args("unknown transfer id"));
        };
        let peer = file.peer;
        let message_id = file.message_id.clone();
        self.fail_transfer(transfer_id, peer, &message_id);
        let pending = self.take_pending_tx();
        let mut failed = Vec::new();
        let mut rest = Vec::new();
        for action in pending {
            match &action {
                Action::Transfer {
                    transfer_id: id,
                    status,
                    ..
                } if id == transfer_id && status == "failed" => failed.push(action),
                _ => rest.push(action),
            }
        }
        self.pending_tx = rest;
        Ok(failed)
    }

    fn refresh_in_flight(&mut self, peer: [u8; 8]) {
        let flying = self.transfers.values().any(|transfer| transfer.peer == peer);
        if let Some(session) = self.noise.sessions.get_mut(&peer) {
            session.in_flight = flying;
        }
    }

    /// Host-test hook: replace a pinned Noise key after import.
    pub fn set_tofu_noise_for_test(&mut self, peer: [u8; 8], noise: [u8; 32]) {
        if let Some(pin) = self.tofu.get_mut(&peer) {
            pin.noise_pub = noise;
        }
    }

    /// Host-test hook: encrypt an arbitrary Noise plaintext.
    pub fn encrypt_plain_for_test(
        &mut self,
        peer: [u8; 8],
        plain: &[u8],
        now_ms: u64,
    ) -> EngineResult<Vec<Vec<u8>>> {
        self.encrypt_and_queue(peer, plain, now_ms, None)?;
        Ok(self.take_tx_frames())
    }

    pub fn pending_transfer_ids(&self) -> Vec<String> {
        self.transfers.keys().cloned().collect()
    }

    pub fn start_handshake(&mut self, peer: [u8; 8], now_ms: u64) -> EngineResult<()> {
        self.now_hint_ms = now_ms;
        self.begin_initiator_handshake(peer, now_ms)
    }

    pub fn send_private_text(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        text: &str,
        now_ms: u64,
    ) -> EngineResult<&'static str> {
        self.send_private_text_with_count(peer, message_id, text, now_ms, None)
    }

    pub fn send_private_text_with_count(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        text: &str,
        now_ms: u64,
        expected_part_count: Option<usize>,
    ) -> EngineResult<&'static str> {
        self.now_hint_ms = now_ms;
        if !self.local_m4_allowed(peer) {
            return Err(EngineError::new("BLOCKED", "peer is blocked or block list unloaded"));
        }
        if !self.tofu.contains_key(&peer) {
            return Err(EngineError::new("NO_PIN", "no TOFU pin for peer"));
        }
        if self.noise.sessions.contains_key(&peer) {
            self.encrypt_and_queue_texts(peer, message_id, text, now_ms, expected_part_count)?;
            return Ok("sent");
        }
        self.queue_private_text(peer, message_id, text, expected_part_count)?;
        self.begin_initiator_handshake(peer, now_ms)?;
        Ok("pending")
    }

    fn queue_private_text(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        text: &str,
        expected_part_count: Option<usize>,
    ) -> EngineResult<()> {
        if self
            .queued_private_text
            .iter()
            .any(|row| row.peer == peer && row.message_id == message_id)
        {
            return Ok(());
        }
        if self.queued_private_text.len() >= QUEUED_PRIVATE_TEXT_CAP {
            return Err(EngineError::busy());
        }
        self.queued_private_text.push(QueuedPrivateText {
            peer,
            message_id: message_id.to_string(),
            text: text.to_string(),
            expected_part_count,
        });
        Ok(())
    }

    fn flush_queued_private_text(&mut self, peer: [u8; 8], now_ms: u64) {
        if !self.noise.sessions.contains_key(&peer) {
            return;
        }
        let mut rest = Vec::new();
        let queued = std::mem::take(&mut self.queued_private_text);
        for row in queued {
            if row.peer != peer {
                rest.push(row);
                continue;
            }
            if self
                .encrypt_and_queue_texts(
                    peer,
                    &row.message_id,
                    &row.text,
                    now_ms,
                    row.expected_part_count,
                )
                .is_err()
            {
                rest.push(row);
            }
        }
        self.queued_private_text = rest;
    }

    pub fn send_delivered(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        now_ms: u64,
    ) -> EngineResult<()> {
        self.now_hint_ms = now_ms;
        if !self.local_m4_allowed(peer) {
            return Err(EngineError::new("BLOCKED", "peer is blocked or block list unloaded"));
        }
        let plain = encode_delivered(message_id)?;
        self.encrypt_and_queue(peer, &plain, now_ms, None)
    }

    pub fn send_read(&mut self, peer: [u8; 8], message_id: &str, now_ms: u64) -> EngineResult<()> {
        self.now_hint_ms = now_ms;
        if !self.local_m4_allowed(peer) {
            return Err(EngineError::new("BLOCKED", "peer is blocked or block list unloaded"));
        }
        let plain = encode_read(message_id)?;
        self.encrypt_and_queue(peer, &plain, now_ms, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send_private_file(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        path: &str,
        file_name: &str,
        mime: &str,
        plaintext_consent: bool,
        basic_peer: bool,
        now_ms: u64,
    ) -> EngineResult<String> {
        self.now_hint_ms = now_ms;
        if !self.local_m4_allowed(peer) {
            return Err(EngineError::new("BLOCKED", "peer is blocked or block list unloaded"));
        }
        if !self.tofu.contains_key(&peer) {
            return Err(EngineError::new("NO_PIN", "no TOFU pin for peer"));
        }
        let jailed = self.jail_outbound_media_path(path)?;
        let bytes = std::fs::read(&jailed).map_err(|_| EngineError::path_jail())?;
        if bytes.is_empty() || bytes.len() > NOISE_FILE_CAP {
            return Err(EngineError::new("FILE_CAP", "file exceeds the 1 MiB wire cap"));
        }
        let mime = sanitize_mime(mime);
        if !mime_allowed_on_send(&mime) {
            return Err(EngineError::bad_args("MIME type is not allowed"));
        }
        let file_name = sanitize_file_name(file_name);
        let transfer_id = random_id_hex();
        if plaintext_consent {
            self.plaintext_consent.insert(peer);
        }
        self.transfers.insert(
            transfer_id.clone(),
            PendingFile {
                peer,
                message_id: message_id.to_string(),
                file_name,
                mime,
                bytes,
                plaintext_consent: plaintext_consent || self.plaintext_consent.contains(&peer),
                basic_peer,
                state: PendingFileState::Queued,
                proof_deadline_ms: 0,
            },
        );
        if let Some(session) = self.noise.sessions.get_mut(&peer) {
            session.in_flight = true;
        } else {
            let _ = self.begin_initiator_handshake(peer, now_ms);
        }
        self.advance_pending_files(now_ms);
        Ok(transfer_id)
    }

    pub fn take_tx_frames(&mut self) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        let mut rest = Vec::new();
        for action in self.take_pending_tx() {
            if let Action::Tx { frames_b64, .. } = action {
                for b64 in frames_b64 {
                    if let Ok(bytes) = b64_decode(&b64) {
                        frames.push(bytes);
                    }
                }
            } else {
                rest.push(action);
            }
        }
        self.pending_tx = rest;
        frames
    }

    fn tick_m4(&mut self, now_ms: u64) -> Vec<Action> {
        let mut actions = Vec::new();
        for peer in self.noise.expire_handshakes(now_ms) {
            actions.push(Action::HandshakeDrop {
                peer_id_hex: hex::encode(peer),
                reason: "handshake timeout".into(),
            });
        }
        self.resend_pending_handshakes(now_ms);
        let ready: Vec<[u8; 8]> = self.noise.sessions.keys().copied().collect();
        for peer in ready {
            self.flush_queued_private_text(peer, now_ms);
        }
        self.advance_pending_files(now_ms);
        actions
    }

    fn resend_pending_handshakes(&mut self, now_ms: u64) {
        let due: Vec<([u8; 8], Vec<u8>)> = self
            .noise
            .handshakes
            .iter()
            .filter(|(_, slot)| {
                matches!(
                    slot.phase,
                    HandshakePhase::SentM1 | HandshakePhase::SentM2
                ) && now_ms.saturating_sub(slot.last_tx_ms) >= HANDSHAKE_RETRY_MS
                    && !slot.last_payload.is_empty()
            })
            .map(|(peer, slot)| (*peer, slot.last_payload.clone()))
            .collect();
        for (peer, payload) in due {
            if let Ok(frame) = self.encode_handshake_frame(peer, payload, now_ms) {
                if let Ok(frames) = self.prepare_tx_frames(frame, now_ms) {
                    self.queue_tx_frames(frames, None);
                }
            }
            if let Some(slot) = self.noise.handshakes.get_mut(&peer) {
                slot.last_tx_ms = now_ms;
            }
        }
    }

    fn apply_handshake(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        if packet.recipient_id != Some(self.identity.peer_id()) {
            return Vec::new();
        }
        let peer = packet.sender_id;
        if peer == self.identity.peer_id() {
            return vec![Action::Drop {
                reason: "self handshake".into(),
            }];
        }
        if !self.local_m4_allowed(peer) {
            return vec![Action::Drop {
                reason: "blocked or unloaded".into(),
            }];
        }
        if !self.tofu.contains_key(&peer) {
            return vec![Action::Drop {
                reason: "no TOFU pin".into(),
            }];
        }

        if self.noise.sessions.contains_key(&peer) && !self.noise.handshakes.contains_key(&peer) {
            return self.begin_responder(peer, &packet.payload, now_ms, true);
        }

        match self.noise.handshakes.get(&peer).map(|h| h.phase) {
            None => self.begin_responder(peer, &packet.payload, now_ms, false),
            Some(HandshakePhase::SentM1) => {
                // XX m1 is a 32-byte ephemeral key. A longer payload is m2.
                if packet.payload.len() != 32 {
                    self.continue_handshake(peer, &packet.payload, now_ms)
                } else if local_is_initiator(self.identity.peer_id(), peer) {
                    Vec::new()
                } else {
                    self.noise.handshakes.remove(&peer);
                    self.begin_responder(peer, &packet.payload, now_ms, false)
                }
            }
            Some(HandshakePhase::ReceivedM1) => Vec::new(),
            Some(HandshakePhase::SentM2) => {
                // Duplicate m1 while waiting for m3: retransmit m2 in case it was lost.
                if packet.payload.len() == 32 {
                    self.retransmit_handshake_payload(peer, now_ms)
                } else {
                    self.continue_handshake(peer, &packet.payload, now_ms)
                }
            }
        }
    }

    fn apply_noise_encrypted(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        if packet.recipient_id != Some(self.identity.peer_id()) {
            return Vec::new();
        }
        let peer = packet.sender_id;
        if !self.local_m4_allowed(peer) {
            return vec![Action::Drop {
                reason: "blocked or unloaded".into(),
            }];
        }
        if !self.noise.sessions.contains_key(&peer) {
            return self.recover_missing_session(peer, now_ms);
        }
        let plain = {
            let session = self.noise.sessions.get_mut(&peer).unwrap();
            match session.session.decrypt(&packet.payload) {
                Ok(p) => {
                    session.last_activity_ms = now_ms;
                    p
                }
                Err(_) => {
                    self.drop_peer_session(&peer, "decrypt failed");
                    return vec![Action::Drop {
                        reason: "decrypt failed".into(),
                    }];
                }
            }
        };
        self.handle_noise_plaintext(peer, &plain, packet.timestamp, now_ms)
    }

    fn apply_file_transfer(&mut self, packet: &Packet, now_ms: u64) -> Vec<Action> {
        let directed_to_us = packet.recipient_id == Some(self.identity.peer_id());
        if !directed_to_us {
            return vec![Action::Drop {
                reason: "broadcast or third-party file ignored".into(),
            }];
        }
        let peer = packet.sender_id;
        if !self.local_m4_allowed(peer) {
            return vec![Action::Drop {
                reason: "blocked or unloaded".into(),
            }];
        }
        let Some(pin) = self.tofu.get(&peer) else {
            return vec![Action::Drop {
                reason: "no TOFU pin".into(),
            }];
        };
        if packet.signature.is_none() || !verify_packet(packet, &pin.signing_pub) {
            return vec![Action::Drop {
                reason: "bad file signature".into(),
            }];
        }
        self.persist_inbound_file(peer, &packet.payload, None, false, now_ms)
    }

    fn local_m4_allowed(&self, peer: [u8; 8]) -> bool {
        peer != self.identity.peer_id() && self.blocked.allows_local(&peer)
    }

    fn drop_peer_session(&mut self, peer: &[u8; 8], _reason: &str) {
        self.noise.drop_peer(peer);
    }

    fn recover_missing_session(&mut self, peer: [u8; 8], now_ms: u64) -> Vec<Action> {
        // 0x11 frames are unsigned. Never tear down handshakes or proven state
        // from an unauthenticated no-session drop.
        if self.noise.handshakes.get(&peer).is_some_and(|slot| {
            slot.phase == HandshakePhase::SentM2
                && now_ms.saturating_sub(slot.last_tx_ms) >= HANDSHAKE_RETRY_MS
                && !slot.last_payload.is_empty()
        }) {
            let _ = self.retransmit_handshake_payload(peer, now_ms);
        }
        vec![Action::Drop {
            reason: "no session".into(),
        }]
    }

    fn retransmit_handshake_payload(&mut self, peer: [u8; 8], now_ms: u64) -> Vec<Action> {
        let Some(payload) = self
            .noise
            .handshakes
            .get(&peer)
            .map(|slot| slot.last_payload.clone())
        else {
            return Vec::new();
        };
        if payload.is_empty() {
            return Vec::new();
        }
        if let Ok(frame) = self.encode_handshake_frame(peer, payload, now_ms) {
            if let Ok(frames) = self.prepare_tx_frames(frame, now_ms) {
                self.queue_tx_frames(frames, None);
            }
        }
        if let Some(slot) = self.noise.handshakes.get_mut(&peer) {
            slot.last_tx_ms = now_ms;
        }
        Vec::new()
    }

    fn begin_initiator_handshake(&mut self, peer: [u8; 8], now_ms: u64) -> EngineResult<()> {
        if self.noise.sessions.contains_key(&peer) || self.noise.handshakes.contains_key(&peer) {
            return Ok(());
        }
        if !self.local_m4_allowed(peer) {
            return Err(EngineError::new("BLOCKED", "peer is blocked or block list unloaded"));
        }
        if !self.tofu.contains_key(&peer) {
            return Err(EngineError::new("NO_PIN", "no TOFU pin for peer"));
        }
        if !self.noise.ensure_handshake_slot() || !self.noise.ensure_session_slot(now_ms) {
            return Err(EngineError::busy());
        }
        let mut hs = NoiseHandshake::initiator(&self.identity.noise_secret())
            .map_err(|e| EngineError::internal(e.to_string()))?;
        let m1 = hs
            .write_message()
            .map_err(|e| EngineError::internal(e.to_string()))?;
        self.noise.handshakes.insert(
            peer,
            HandshakeSlot {
                handshake: hs,
                phase: HandshakePhase::SentM1,
                started_ms: now_ms,
                last_tx_ms: now_ms,
                last_payload: m1.clone(),
                initiator: true,
            },
        );
        let frame = self.encode_handshake_frame(peer, m1, now_ms)?;
        let frames = self.prepare_tx_frames(frame, now_ms)?;
        self.queue_tx_frames(frames, None);
        Ok(())
    }

    fn begin_responder(
        &mut self,
        peer: [u8; 8],
        m1: &[u8],
        now_ms: u64,
        rekey: bool,
    ) -> Vec<Action> {
        if !rekey && (!self.noise.ensure_handshake_slot() || !self.noise.ensure_session_slot(now_ms))
        {
            return vec![Action::Drop {
                reason: "MESH_BUSY".into(),
            }];
        }
        let mut hs = match NoiseHandshake::responder(&self.identity.noise_secret()) {
            Ok(h) => h,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "handshake init failed".into(),
                }]
            }
        };
        if hs.read_message(m1).is_err() {
            return vec![Action::Drop {
                reason: "handshake m1 failed".into(),
            }];
        }
        let m2 = match hs.write_message() {
            Ok(m) => m,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "handshake m2 failed".into(),
                }]
            }
        };
        self.noise.handshakes.insert(
            peer,
            HandshakeSlot {
                handshake: hs,
                phase: HandshakePhase::SentM2,
                started_ms: now_ms,
                last_tx_ms: now_ms,
                last_payload: m2.clone(),
                initiator: false,
            },
        );
        if let Ok(frame) = self.encode_handshake_frame(peer, m2, now_ms) {
            if let Ok(frames) = self.prepare_tx_frames(frame, now_ms) {
                self.queue_tx_frames(frames, None);
            }
        }
        Vec::new()
    }

    fn continue_handshake(&mut self, peer: [u8; 8], payload: &[u8], now_ms: u64) -> Vec<Action> {
        let Some(slot) = self.noise.handshakes.get_mut(&peer) else {
            return Vec::new();
        };
        match slot.phase {
            HandshakePhase::SentM1 => {
                if slot.handshake.read_message(payload).is_err() {
                    self.noise.handshakes.remove(&peer);
                    return vec![Action::Drop {
                        reason: "handshake m2 failed".into(),
                    }];
                }
                let remote = slot.handshake.remote_static().unwrap_or_default();
                let tofu_noise = self
                    .tofu
                    .get(&peer)
                    .map(|p| p.noise_pub)
                    .unwrap_or([0u8; 32]);
                if bind_remote_static(&remote, peer, tofu_noise).is_none() {
                    self.noise.handshakes.remove(&peer);
                    return vec![Action::Drop {
                        reason: "handshake bind failed".into(),
                    }];
                }
                let m3 = match slot.handshake.write_message() {
                    Ok(m) => m,
                    Err(_) => {
                        self.noise.handshakes.remove(&peer);
                        return vec![Action::Drop {
                            reason: "handshake m3 failed".into(),
                        }];
                    }
                };
                if let Ok(frame) = self.encode_handshake_frame(peer, m3, now_ms) {
                    if let Ok(frames) = self.prepare_tx_frames(frame, now_ms) {
                        self.queue_tx_frames(frames, None);
                    }
                }
                self.finish_handshake(peer, now_ms)
            }
            HandshakePhase::SentM2 => {
                if slot.handshake.read_message(payload).is_err() {
                    self.noise.handshakes.remove(&peer);
                    return vec![Action::Drop {
                        reason: "handshake m3 failed".into(),
                    }];
                }
                self.finish_handshake(peer, now_ms)
            }
            HandshakePhase::ReceivedM1 => Vec::new(),
        }
    }

    fn finish_handshake(&mut self, peer: [u8; 8], now_ms: u64) -> Vec<Action> {
        let Some(slot) = self.noise.handshakes.remove(&peer) else {
            return Vec::new();
        };
        let remote = slot.handshake.remote_static().unwrap_or_default();
        let tofu_noise = self
            .tofu
            .get(&peer)
            .map(|p| p.noise_pub)
            .unwrap_or([0u8; 32]);
        let Some(remote_static) = bind_remote_static(&remote, peer, tofu_noise) else {
            return vec![Action::Drop {
                reason: "handshake bind failed".into(),
            }];
        };
        let session = match slot.handshake.into_session() {
            Ok(s) => s,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "handshake finish failed".into(),
                }]
            }
        };
        self.noise.sessions.insert(
            peer,
            SessionSlot {
                session,
                remote_static,
                initiator: slot.initiator,
                last_activity_ms: now_ms,
                local_state_sent: false,
                handshake_complete_ms: now_ms,
                in_flight: self.transfers.values().any(|t| t.peer == peer),
                nonce_override: None,
            },
        );
        let _ = self.send_local_peer_state(peer, now_ms);
        self.flush_queued_private_text(peer, now_ms);
        self.advance_pending_files(now_ms);
        vec![Action::Session {
            peer_id_hex: hex::encode(peer),
            up: true,
        }]
    }

    fn send_local_peer_state(&mut self, peer: [u8; 8], now_ms: u64) -> EngineResult<()> {
        let state = AuthenticatedPeerState {
            capabilities: proven_caps(),
            signing_public_key: self.identity.signing_public(),
        };
        let mut plain = vec![noise_payload::AUTHENTICATED_PEER_STATE];
        plain.extend(
            state
                .encode()
                .map_err(|e| EngineError::internal(e.to_string()))?,
        );
        self.encrypt_and_queue(peer, &plain, now_ms, None)?;
        if let Some(session) = self.noise.sessions.get_mut(&peer) {
            session.local_state_sent = true;
        }
        Ok(())
    }

    fn handle_noise_plaintext(
        &mut self,
        peer: [u8; 8],
        plain: &[u8],
        timestamp_ms: u64,
        now_ms: u64,
    ) -> Vec<Action> {
        let Some((typ, body)) = split_noise_plaintext(plain) else {
            return vec![Action::Drop {
                reason: "empty noise plaintext".into(),
            }];
        };
        match typ {
            noise_payload::AUTHENTICATED_PEER_STATE => self.apply_peer_state(peer, body, now_ms),
            noise_payload::PRIVATE_MESSAGE => self.apply_private_message(peer, body, timestamp_ms),
            noise_payload::DELIVERED => match receipt_id(body) {
                Ok(id) => vec![Action::Receipt {
                    peer_id_hex: hex::encode(peer),
                    message_id: id,
                    kind: "delivered".into(),
                }],
                Err(_) => vec![Action::Drop {
                    reason: "bad delivered receipt".into(),
                }],
            },
            noise_payload::READ_RECEIPT => match receipt_id(body) {
                Ok(id) => vec![Action::Receipt {
                    peer_id_hex: hex::encode(peer),
                    message_id: id,
                    kind: "read".into(),
                }],
                Err(_) => vec![Action::Drop {
                    reason: "bad read receipt".into(),
                }],
            },
            t if is_private_file_type(t) => self.persist_inbound_file(peer, body, None, true, now_ms),
            _ => Vec::new(),
        }
    }

    fn apply_peer_state(&mut self, peer: [u8; 8], body: &[u8], now_ms: u64) -> Vec<Action> {
        let decoded = match AuthenticatedPeerState::decode(body) {
            Ok(s) => s,
            Err(_) => {
                return vec![Action::Drop {
                    reason: "malformed peer state".into(),
                }]
            }
        };
        let Some(pin) = self.tofu.get(&peer) else {
            self.drop_peer_session(&peer, "0x21 without pin");
            return vec![Action::Drop {
                reason: "0x21 signing key mismatch".into(),
            }];
        };
        if decoded.signing_public_key != pin.signing_pub {
            self.drop_peer_session(&peer, "0x21 signing key mismatch");
            return vec![Action::Drop {
                reason: "0x21 signing key mismatch".into(),
            }];
        }
        let already = self.noise.proven.contains_key(&peer);
        self.noise.proven.insert(
            peer,
            ProvenPeerState {
                capabilities: decoded.capabilities,
                signing_pub: decoded.signing_public_key,
            },
        );
        if !already {
            if let Some(session) = self.noise.sessions.get(&peer) {
                if !session.local_state_sent {
                    let _ = self.send_local_peer_state(peer, now_ms);
                }
            }
        }
        self.advance_pending_files(now_ms);
        Vec::new()
    }

    fn apply_private_message(&mut self, peer: [u8; 8], body: &[u8], timestamp_ms: u64) -> Vec<Action> {
        match decode_private_message(body) {
            Ok(msg) if inbound_message_id_ok(&msg.message_id) => vec![Action::Dm {
                peer_id_hex: hex::encode(peer),
                message_id: msg.message_id,
                text: msg.content,
                timestamp_ms,
            }],
            Ok(_) => vec![Action::Drop {
                reason: "bad message id".into(),
            }],
            Err(_) => vec![Action::Drop {
                reason: "private message decode failed".into(),
            }],
        }
    }

    fn persist_inbound_file(
        &mut self,
        peer: [u8; 8],
        payload: &[u8],
        message_id_hint: Option<String>,
        private_media: bool,
        _now_ms: u64,
    ) -> Vec<Action> {
        let Some(file) = FilePacket::decode(payload) else {
            return vec![Action::Drop {
                reason: "file decode failed".into(),
            }];
        };
        if file.content.is_empty() || file.content.len() > NOISE_FILE_CAP {
            return vec![Action::Drop {
                reason: "file cap".into(),
            }];
        }
        let name = sanitize_file_name(file.file_name.as_deref().unwrap_or("file.bin"));
        let mime = sanitize_mime(file.mime_type.as_deref().unwrap_or("application/octet-stream"));
        let message_id = file
            .message_id
            .or(message_id_hint)
            .unwrap_or_else(random_id_hex);
        if !inbound_message_id_ok(&message_id) {
            return vec![Action::Drop {
                reason: "bad message id".into(),
            }];
        }
        if std::fs::create_dir_all(&self.cache_inbox).is_err() {
            return vec![Action::Drop {
                reason: "cache dir failed".into(),
            }];
        }
        let Some(path) = self.write_new_inbound_cache_file(&file.content) else {
            return vec![Action::Drop {
                reason: "cache write failed".into(),
            }];
        };
        let mut hasher = Sha256::new();
        hasher.update(&file.content);
        vec![Action::File {
            peer_id_hex: hex::encode(peer),
            message_id,
            path: path.to_string_lossy().into_owned(),
            file_name: name,
            mime,
            size: file.content.len() as u64,
            sha256_hex: hex::encode(hasher.finalize()),
            private_media,
        }]
    }

    fn live_peer_is_sonar(&self, peer: [u8; 8]) -> bool {
        self.peers
            .get(&peer)
            .map(|p| p.npub.is_some() || p.badge == "sonar")
            .unwrap_or(false)
    }

    fn resolve_dm_encoding(
        &self,
        peer: [u8; 8],
        message_id: &str,
        text: &str,
        expected_part_count: Option<usize>,
    ) -> bool {
        if let Some(count) = expected_part_count {
            if count > 1 {
                return false;
            }
            if count == 1 && text.len() > 255 {
                return true;
            }
        }
        if let Some(extended) = self
            .locked_dm_encoding
            .get(&(peer, message_id.to_string()))
            .copied()
        {
            return extended;
        }
        self.live_peer_is_sonar(peer)
    }

    fn encrypt_and_queue_texts(
        &mut self,
        peer: [u8; 8],
        message_id: &str,
        text: &str,
        now_ms: u64,
        expected_part_count: Option<usize>,
    ) -> EngineResult<()> {
        let sonar = self.resolve_dm_encoding(peer, message_id, text, expected_part_count);
        let pieces = encode_outbound_texts(message_id, text, sonar)?;
        let part_count = pieces.len();
        self.locked_dm_encoding
            .insert((peer, message_id.to_string()), sonar);
        for (_id, plain) in pieces {
            self.encrypt_and_queue(peer, &plain, now_ms, None)?;
        }
        self.pending_tx.push(Action::DmEncoded {
            peer_id_hex: hex::encode(peer),
            message_id: message_id.to_string(),
            part_count,
        });
        Ok(())
    }

    fn encrypt_and_queue(
        &mut self,
        peer: [u8; 8],
        plain: &[u8],
        now_ms: u64,
        transfer_id: Option<String>,
    ) -> EngineResult<()> {
        if let Some(session) = self.noise.sessions.get(&peer) {
            let nonce = session
                .nonce_override
                .unwrap_or_else(|| session.session.sending_nonce());
            if nonce > MAX_NONCE {
                self.noise.sessions.remove(&peer);
                self.noise.proven.remove(&peer);
                self.begin_initiator_handshake(peer, now_ms)?;
                return Err(EngineError::new("REKEY", "session rekey started"));
            }
        }
        let ciphertext = {
            let session = self
                .noise
                .sessions
                .get_mut(&peer)
                .ok_or_else(|| EngineError::new("NO_SESSION", "noise session is not established"))?;
            session.last_activity_ms = now_ms;
            session
                .session
                .encrypt(plain)
                .map_err(|e| EngineError::internal(e.to_string()))?
        };
        let frame = self.encode_noise_frame(peer, ciphertext, now_ms)?;
        let frames = self.prepare_tx_frames(frame, now_ms)?;
        self.queue_tx_frames(frames, transfer_id);
        Ok(())
    }

    fn encode_handshake_frame(
        &self,
        peer: [u8; 8],
        noise_msg: Vec<u8>,
        now_ms: u64,
    ) -> EngineResult<Vec<u8>> {
        let packet = handshake_packet(
            self.identity.peer_id(),
            peer,
            ORIGINATE_TTL,
            now_ms,
            noise_msg,
        );
        encode_on_air(&packet)
    }

    fn encode_noise_frame(
        &self,
        peer: [u8; 8],
        ciphertext: Vec<u8>,
        now_ms: u64,
    ) -> EngineResult<Vec<u8>> {
        let packet = if ciphertext.len() > V1_PAYLOAD_CEILING {
            Packet::new_v2(
                msg_type::NOISE_ENCRYPTED,
                ORIGINATE_TTL,
                now_ms,
                self.identity.peer_id(),
            )
            .to(peer)
            .with_payload(ciphertext)
        } else {
            encrypted_packet(
                self.identity.peer_id(),
                peer,
                ORIGINATE_TTL,
                now_ms,
                ciphertext,
            )
        };
        encode_on_air(&packet)
    }

    fn encode_file_packet(
        &self,
        peer: [u8; 8],
        payload: Vec<u8>,
        now_ms: u64,
    ) -> EngineResult<Vec<u8>> {
        let mut packet = if payload.len() > V1_PAYLOAD_CEILING {
            Packet::new_v2(
                msg_type::FILE_TRANSFER,
                ORIGINATE_TTL,
                now_ms,
                self.identity.peer_id(),
            )
        } else {
            Packet::new(
                msg_type::FILE_TRANSFER,
                ORIGINATE_TTL,
                now_ms,
                self.identity.peer_id(),
            )
        }
        .to(peer)
        .with_payload(payload);
        sign_packet(&mut packet, &self.identity.signer())
            .map_err(|e| EngineError::internal(e.to_string()))?;
        encode_on_air(&packet)
    }

    pub(crate) fn min_ready_cap(&self) -> Option<u32> {
        let mut min: Option<u32> = None;
        for link in self.links.values() {
            if link.ready {
                let cap = link_cap(link.mtu);
                min = Some(min.map_or(cap, |m| m.min(cap)));
            }
        }
        min
    }

    fn prepare_tx_frames(&mut self, frame: Vec<u8>, now_ms: u64) -> EngineResult<Vec<Vec<u8>>> {
        let Some(min_cap) = self.min_ready_cap() else {
            return Err(EngineError::no_ready_link());
        };
        if frame.len() as u32 <= min_cap {
            return Ok(vec![frame]);
        }
        let original_type = frame.get(1).copied().unwrap_or(0);
        let overhead = fragment_overhead_bytes(self.identity.peer_id(), min_cap);
        let chunk = (min_cap as usize).saturating_sub(overhead).clamp(1, 469);
        let mut fragment_id = [0u8; 8];
        getrandom::getrandom(&mut fragment_id)
            .map_err(|_| EngineError::internal("fragment id rng failed"))?;
        let parts = fragment::split(&frame, fragment_id, original_type, chunk)
            .ok_or_else(EngineError::frame_too_large)?;
        let mut out = Vec::with_capacity(parts.len());
        for part in parts {
            let packet = Packet::new(
                msg_type::FRAGMENT,
                ORIGINATE_TTL,
                now_ms,
                self.identity.peer_id(),
            )
            .with_payload(part.encode_payload());
            let encoded = encode_on_air(&packet)?;
            if encoded.len() as u32 > min_cap {
                return Err(EngineError::frame_too_large());
            }
            out.push(encoded);
        }
        Ok(out)
    }

    fn advance_pending_files(&mut self, now_ms: u64) {
        let ids: Vec<String> = self.transfers.keys().cloned().collect();
        for id in ids {
            self.advance_one_file(&id, now_ms);
        }
    }

    fn advance_one_file(&mut self, transfer_id: &str, now_ms: u64) {
        let Some(snapshot) = self.transfers.get(transfer_id).map(|t| {
            (
                t.peer,
                t.state,
                t.proof_deadline_ms,
                t.plaintext_consent,
                t.message_id.clone(),
            )
        }) else {
            return;
        };
        let (peer, state, deadline, consent, message_id) = snapshot;
        if state == PendingFileState::Failed {
            return;
        }
        if state == PendingFileState::NeedConsent {
            if deadline != 0 && now_ms >= deadline {
                self.fail_transfer(transfer_id, peer, &message_id);
            }
            return;
        }
        if !self.local_m4_allowed(peer) {
            self.fail_transfer(transfer_id, peer, &message_id);
            return;
        }
        if !self.noise.sessions.contains_key(&peer) {
            if let Some(t) = self.transfers.get_mut(transfer_id) {
                t.state = PendingFileState::WaitingSession;
            }
            if !self.noise.handshakes.contains_key(&peer) {
                let _ = self.begin_initiator_handshake(peer, now_ms);
            }
            return;
        }
        let proven_media = self
            .noise
            .proven
            .get(&peer)
            .map(|p| p.capabilities.contains(PeerCapabilities::PRIVATE_MEDIA))
            .unwrap_or(false);
        if proven_media {
            if let Some(t) = self.transfers.get_mut(transfer_id) {
                t.state = PendingFileState::SendNoise;
            }
            self.emit_noise_file(transfer_id, now_ms);
            return;
        }
        if matches!(state, PendingFileState::Queued | PendingFileState::WaitingSession) {
            if let Some(t) = self.transfers.get_mut(transfer_id) {
                t.state = PendingFileState::WaitingProof;
                t.proof_deadline_ms = now_ms.saturating_add(PROOF_WAIT_MS);
            }
            return;
        }
        if state == PendingFileState::WaitingProof {
            if now_ms < deadline {
                return;
            }
            if consent || self.plaintext_consent.contains(&peer) {
                if let Some(t) = self.transfers.get_mut(transfer_id) {
                    t.state = PendingFileState::SendLegacy;
                }
                self.emit_legacy_file(transfer_id, now_ms);
            } else if let Some(t) = self.transfers.get_mut(transfer_id) {
                t.state = PendingFileState::NeedConsent;
                t.proof_deadline_ms = now_ms.saturating_add(CONSENT_WAIT_MS);
                self.pending_tx.push(Action::Transfer {
                    transfer_id: transfer_id.to_string(),
                    peer_id_hex: hex::encode(peer),
                    status: "NEED_PLAINTEXT_CONSENT".into(),
                    message_id,
                    reason: None,
                });
            }
            return;
        }
        if state == PendingFileState::SendLegacy {
            self.emit_legacy_file(transfer_id, now_ms);
        }
    }

    fn noise_file_include_0x05(&self, peer: [u8; 8]) -> bool {
        self.peers
            .get(&peer)
            .map(|p| p.npub.is_some() || p.badge == "sonar")
            .unwrap_or(false)
    }

    fn emit_max_for(basic_peer: bool) -> u16 {
        if basic_peer {
            BASIC_EMIT_MAX_FRAGMENTS
        } else {
            NON_BASIC_EMIT_MAX_FRAGMENTS
        }
    }

    fn min_ready_mtu(&self) -> Option<u32> {
        let mut min: Option<u32> = None;
        for link in self.links.values() {
            if link.ready {
                min = Some(min.map_or(link.mtu, |m| m.min(link.mtu)));
            }
        }
        min
    }

    fn log_mesh_file_plan(&self, plan: &NoiseFilePlan, basic_peer: bool) {
        let line = format!(
            "MeshFile fragments={} emitMax={} minCap={} chunk={} basic={} mtuMin={}",
            plan.fragments,
            plan.emit_max,
            plan.min_ready_cap,
            plan.chunk,
            if basic_peer { 1 } else { 0 },
            plan.min_mtu
        );
        mesh_file_native_log(&line);
    }

    fn noise_file_plain(
        &self,
        peer: [u8; 8],
        file_name: &str,
        mime: &str,
        content_len: usize,
        message_id: &str,
    ) -> Option<(Vec<u8>, bool)> {
        let include_0x05 = self.noise_file_include_0x05(peer);
        let packet = FilePacket {
            file_name: Some(file_name.to_string()),
            file_size: Some(content_len as u64),
            mime_type: Some(mime.to_string()),
            message_id: if include_0x05 {
                Some(message_id.to_string())
            } else {
                None
            },
            // Worst-case incompressible bytes so the live plan cannot under-count
            // fragments when FilePacket compresses a dummy payload.
            content: {
                let mut content = vec![0u8; content_len];
                let mut state = 0x9E37_79B9_7F4A_7C15u64;
                for byte in content.iter_mut() {
                    state = state
                        .wrapping_mul(6364136223846793005)
                        .wrapping_add(1);
                    *byte = (state >> 33) as u8;
                }
                content
            },
        };
        let tlv = packet.encode()?;
        let mut plain = vec![noise_payload::PRIVATE_FILE];
        plain.extend(tlv);
        Some((plain, include_0x05))
    }

    fn planned_noise_frame_len(&self, peer: [u8; 8], plain_len: usize, now_ms: u64) -> EngineResult<usize> {
        let cipher_len = bitchat_protocol::noise::NONCE_PREFIX_BYTES
            + plain_len
            + bitchat_protocol::noise::TAG_BYTES;
        // Noise ciphertext is incompressible. A zero dummy would let the
        // packet encoder shrink the frame and under-count fragments.
        let mut dummy = vec![0u8; cipher_len];
        let mut state = 0xD1B5_4A32_D192_ED03u64;
        for byte in dummy.iter_mut() {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            *byte = (state >> 33) as u8;
        }
        Ok(self.encode_noise_frame(peer, dummy, now_ms)?.len())
    }

    fn fragment_plan_for_frame_len(
        &self,
        frame_len: usize,
    ) -> EngineResult<(usize, usize, u32)> {
        let Some(min_cap) = self.min_ready_cap() else {
            return Err(EngineError::no_ready_link());
        };
        if frame_len as u32 <= min_cap {
            return Ok((1, frame_len, min_cap));
        }
        let overhead = fragment_overhead_bytes(self.identity.peer_id(), min_cap);
        let chunk = (min_cap as usize).saturating_sub(overhead).clamp(1, 469);
        let fragments = frame_len.div_ceil(chunk);
        Ok((fragments, chunk, min_cap))
    }

    pub fn plan_noise_file_fragments(
        &self,
        peer: [u8; 8],
        file_name: &str,
        mime: &str,
        content_len: usize,
        message_id: &str,
        basic_peer: bool,
        now_ms: u64,
    ) -> EngineResult<NoiseFilePlan> {
        let file_name = sanitize_file_name(file_name);
        let mime = sanitize_mime(mime);
        let Some((plain, include_0x05)) =
            self.noise_file_plain(peer, &file_name, &mime, content_len, message_id)
        else {
            return Err(EngineError::new("FILE_CAP", "file exceeds the 1 MiB wire cap"));
        };
        let frame_len = self.planned_noise_frame_len(peer, plain.len(), now_ms)?;
        let (fragments, chunk, min_ready_cap) = self.fragment_plan_for_frame_len(frame_len)?;
        let emit_max = Self::emit_max_for(basic_peer);
        let mut lo = 0usize;
        let mut hi = content_len.min(NOISE_FILE_CAP);
        let mut max_content_bytes = 0usize;
        if content_len <= NOISE_FILE_CAP {
            let fits = |len: usize, engine: &Engine| -> bool {
                let Some((plain, _)) =
                    engine.noise_file_plain(peer, &file_name, &mime, len, message_id)
                else {
                    return false;
                };
                let Ok(frame_len) = engine.planned_noise_frame_len(peer, plain.len(), now_ms) else {
                    return false;
                };
                engine
                    .fragment_plan_for_frame_len(frame_len)
                    .map(|(n, _, _)| n <= emit_max as usize)
                    .unwrap_or(false)
            };
            if fits(hi, self) {
                max_content_bytes = hi;
            } else {
                while lo < hi {
                    let mid = lo + (hi - lo).div_ceil(2);
                    if fits(mid, self) {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }
                max_content_bytes = lo;
            }
        }
        Ok(NoiseFilePlan {
            fragments,
            chunk,
            min_ready_cap,
            max_content_bytes,
            emit_max,
            include_0x05,
            min_mtu: self.min_ready_mtu().unwrap_or(0),
        })
    }

    fn emit_noise_file(&mut self, transfer_id: &str, now_ms: u64) {
        let Some(file) = self.transfers.get(transfer_id) else {
            return;
        };
        let peer = file.peer;
        let basic_peer = file.basic_peer;
        let sonar = self.noise_file_include_0x05(peer);
        let packet = FilePacket {
            file_name: Some(file.file_name.clone()),
            file_size: Some(file.bytes.len() as u64),
            mime_type: Some(file.mime.clone()),
            message_id: if sonar {
                Some(file.message_id.clone())
            } else {
                None
            },
            content: file.bytes.clone(),
        };
        let Some(tlv) = packet.encode() else {
            self.fail_transfer(transfer_id, peer, &file.message_id.clone());
            return;
        };
        let mut plain = vec![noise_payload::PRIVATE_FILE];
        plain.extend(tlv);
        let message_id = file.message_id.clone();
        let content_len = self
            .transfers
            .get(transfer_id)
            .map(|f| f.bytes.len())
            .unwrap_or(0);
        let file_name = self
            .transfers
            .get(transfer_id)
            .map(|f| f.file_name.clone())
            .unwrap_or_default();
        let mime = self
            .transfers
            .get(transfer_id)
            .map(|f| f.mime.clone())
            .unwrap_or_default();
        if let Ok(plan) = self.plan_noise_file_fragments(
            peer,
            &file_name,
            &mime,
            content_len,
            &message_id,
            basic_peer,
            now_ms,
        ) {
            self.log_mesh_file_plan(&plan, basic_peer);
        }
        match self.encrypt_noise_file_frames(peer, &plain, now_ms) {
            Ok(frames) => {
                let emit_max = Self::emit_max_for(basic_peer);
                if !basic_peer && frames.len() as u16 > emit_max {
                    if let Ok(plan) = self.plan_noise_file_fragments(
                        peer,
                        &file_name,
                        &mime,
                        content_len,
                        &message_id,
                        basic_peer,
                        now_ms,
                    ) {
                        self.log_mesh_file_plan(&plan, basic_peer);
                    }
                    self.fail_transfer_reason(
                        transfer_id,
                        peer,
                        &message_id,
                        Some("FRAGMENT_BUDGET"),
                    );
                    return;
                }
                self.queue_tx_frames(frames, Some(transfer_id.to_string()));
                self.pending_tx.push(Action::Transfer {
                    transfer_id: transfer_id.to_string(),
                    peer_id_hex: hex::encode(peer),
                    status: "sent".into(),
                    message_id,
                    reason: None,
                });
                self.transfers.remove(transfer_id);
                self.refresh_in_flight(peer);
            }
            Err(_) => self.fail_transfer(transfer_id, peer, &message_id),
        }
    }

    fn encrypt_noise_file_frames(
        &mut self,
        peer: [u8; 8],
        plain: &[u8],
        now_ms: u64,
    ) -> EngineResult<Vec<Vec<u8>>> {
        if let Some(session) = self.noise.sessions.get(&peer) {
            let nonce = session
                .nonce_override
                .unwrap_or_else(|| session.session.sending_nonce());
            if nonce > MAX_NONCE {
                self.noise.sessions.remove(&peer);
                self.noise.proven.remove(&peer);
                self.begin_initiator_handshake(peer, now_ms)?;
                return Err(EngineError::new("REKEY", "session rekey started"));
            }
        }
        let ciphertext = {
            let session = self
                .noise
                .sessions
                .get_mut(&peer)
                .ok_or_else(|| EngineError::new("NO_SESSION", "noise session is not established"))?;
            session.last_activity_ms = now_ms;
            session
                .session
                .encrypt(plain)
                .map_err(|e| EngineError::internal(e.to_string()))?
        };
        let frame = self.encode_noise_frame(peer, ciphertext, now_ms)?;
        self.prepare_tx_frames(frame, now_ms)
    }

    fn emit_legacy_file(&mut self, transfer_id: &str, now_ms: u64) {
        let Some(file) = self.transfers.get(transfer_id) else {
            return;
        };
        let peer = file.peer;
        let message_id = file.message_id.clone();
        if file.bytes.len() > LEGACY_FILE_CAP {
            self.fail_transfer_reason(transfer_id, peer, &message_id, Some("FILE_CAP"));
            return;
        }
        let packet = FilePacket {
            file_name: Some(file.file_name.clone()),
            file_size: Some(file.bytes.len() as u64),
            mime_type: Some(file.mime.clone()),
            message_id: None,
            content: file.bytes.clone(),
        };
        let Some(tlv) = packet.encode() else {
            self.fail_transfer(transfer_id, peer, &message_id);
            return;
        };
        match self.encode_file_packet(peer, tlv, now_ms) {
            Ok(frame) => match self.prepare_tx_frames(frame, now_ms) {
                Ok(frames) => {
                    if frames.len() as u16 > LEGACY_MAX_FRAGMENTS {
                        self.fail_transfer(transfer_id, peer, &message_id);
                        return;
                    }
                    self.queue_tx_frames(frames, Some(transfer_id.to_string()));
                    self.pending_tx.push(Action::Transfer {
                        transfer_id: transfer_id.to_string(),
                        peer_id_hex: hex::encode(peer),
                        status: "sent".into(),
                        message_id,
                        reason: None,
                    });
                    self.transfers.remove(transfer_id);
                    self.refresh_in_flight(peer);
                }
                Err(_) => self.fail_transfer(transfer_id, peer, &message_id),
            },
            Err(_) => self.fail_transfer(transfer_id, peer, &message_id),
        }
    }

    fn fail_transfer(&mut self, transfer_id: &str, peer: [u8; 8], message_id: &str) {
        self.fail_transfer_reason(transfer_id, peer, message_id, None);
    }

    fn fail_transfer_reason(
        &mut self,
        transfer_id: &str,
        peer: [u8; 8],
        message_id: &str,
        reason: Option<&str>,
    ) {
        if let Some(t) = self.transfers.get_mut(transfer_id) {
            t.state = PendingFileState::Failed;
        }
        self.pending_tx.push(Action::Transfer {
            transfer_id: transfer_id.to_string(),
            peer_id_hex: hex::encode(peer),
            status: "failed".into(),
            message_id: message_id.to_string(),
            reason: reason.map(|r| r.to_string()),
        });
        self.transfers.remove(transfer_id);
        self.refresh_in_flight(peer);
    }

    pub fn confirm_legacy_file(&mut self, transfer_id: &str, now_ms: u64) -> EngineResult<()> {
        self.now_hint_ms = now_ms;
        let Some(file) = self.transfers.get_mut(transfer_id) else {
            return Err(EngineError::bad_args("unknown transfer id"));
        };
        file.plaintext_consent = true;
        let peer = file.peer;
        self.plaintext_consent.insert(peer);
        if file.state == PendingFileState::NeedConsent {
            file.state = PendingFileState::SendLegacy;
        }
        self.advance_one_file(transfer_id, now_ms);
        Ok(())
    }

    fn jail_outbound_media_path(&self, path: &str) -> EngineResult<PathBuf> {
        if path.is_empty() || path.contains('\0') {
            return Err(EngineError::path_jail());
        }
        let root = std::fs::canonicalize(&self.media_root).map_err(|_| EngineError::path_jail())?;
        let candidate = PathBuf::from(path);
        let meta = std::fs::symlink_metadata(&candidate).map_err(|_| EngineError::path_jail())?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(EngineError::path_jail());
        }
        let mut cursor = candidate.clone();
        loop {
            if let Ok(parent_meta) = std::fs::symlink_metadata(&cursor) {
                if parent_meta.file_type().is_symlink() {
                    return Err(EngineError::path_jail());
                }
            }
            if cursor == self.media_root || cursor == root {
                break;
            }
            if !cursor.pop() {
                break;
            }
        }
        let canonical = std::fs::canonicalize(&candidate).map_err(|_| EngineError::path_jail())?;
        if canonical == root || !canonical.starts_with(&root) {
            return Err(EngineError::path_jail());
        }
        Ok(canonical)
    }

    fn write_new_inbound_cache_file(&self, content: &[u8]) -> Option<PathBuf> {
        use std::io::Write;
        for _ in 0..8 {
            let path = self.cache_inbox.join(format!("{}.bin", random_id_hex()));
            if std::fs::symlink_metadata(&path).is_ok() {
                continue;
            }
            let opened = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path);
            let mut file = match opened {
                Ok(file) => file,
                Err(_) => continue,
            };
            if std::fs::symlink_metadata(&path)
                .map(|meta| meta.file_type().is_symlink())
                .unwrap_or(true)
            {
                let _ = std::fs::remove_file(&path);
                return None;
            }
            if file.write_all(content).is_err() {
                let _ = std::fs::remove_file(&path);
                return None;
            }
            return Some(path);
        }
        None
    }
}

fn mesh_file_native_log(line: &str) {
    #[cfg(target_os = "android")]
    {
        use std::ffi::CString;
        extern "C" {
            fn __android_log_write(
                prio: i32,
                tag: *const std::os::raw::c_char,
                text: *const std::os::raw::c_char,
            ) -> i32;
        }
        if let (Ok(tag), Ok(text)) = (CString::new("BitchatMesh"), CString::new(line)) {
            unsafe {
                __android_log_write(4, tag.as_ptr(), text.as_ptr());
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = line;
    }
}

fn fragment_overhead_bytes(sender: [u8; 8], min_cap: u32) -> usize {
    let dummy = Fragment {
        fragment_id: [0u8; 8],
        index: 0,
        total: 1,
        original_type: 0x11,
        chunk: vec![0u8; 1],
    };
    let packet = Packet::new(msg_type::FRAGMENT, ORIGINATE_TTL, 0, sender)
        .with_payload(dummy.encode_payload());
    let encoded = encode_on_air(&packet).unwrap_or_else(|_| vec![0u8; 64]);
    let overhead = encoded.len().saturating_sub(1);
    overhead.min(min_cap as usize).max(32)
}

fn random_id_hex() -> String {
    let mut buf = [0u8; 8];
    let _ = getrandom::getrandom(&mut buf);
    hex::encode(buf)
}
