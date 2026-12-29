mod common;

use std::fs;
use std::path::PathBuf;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::file_packet::FilePacket;
use bitchat_protocol::Packet;
use common::*;

fn pair() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

fn write_temp(engine: &bitchat_mesh_jni::engine::Engine, name: &str, bytes: &[u8]) -> PathBuf {
    write_media_file(engine, name, bytes)
}

fn reassemble_original(frames: &[Vec<u8>]) -> Vec<u8> {
    let mut parts: Vec<(u16, Vec<u8>)> = Vec::new();
    let mut total = 0u16;
    let mut saw_fragment = false;
    for frame in frames {
        let packet = Packet::decode(frame).unwrap();
        if packet.type_ != 0x20 {
            continue;
        }
        saw_fragment = true;
        let frag = bitchat_protocol::fragment::Fragment::decode_payload(&packet.payload).unwrap();
        total = frag.total;
        parts.push((frag.index, frag.chunk));
    }
    if !saw_fragment {
        assert_eq!(frames.len(), 1);
        return frames[0].clone();
    }
    parts.sort_by_key(|(index, _)| *index);
    assert_eq!(parts.len() as u16, total);
    let mut out = Vec::new();
    for (_, chunk) in parts {
        out.extend(chunk);
    }
    out
}

fn incompressible(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

#[test]
fn noise_file_sends_after_proven_private_media() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let path = write_temp(&a, "m4-small.jpg", &[0xff, 0xd8, 0xff, 0xd9]);
    let transfer = a
        .send_private_file(
            peer_id_of(&b),
            "file-1",
            path.to_str().unwrap(),
            "pic.jpg",
            "image/jpeg",
            false,
            false,
            NOW,
        )
        .unwrap();
    assert!(!transfer.is_empty());
    let (_, b_acts) = settle(&mut a, &mut b, NOW);
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::File { file_name, private_media, .. } if file_name == "pic.jpg" && *private_media
    )));
}

#[test]
fn proof_wait_is_non_blocking_and_does_not_emit_legacy_early() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let (held_for_a, held_for_b) = settle_handshake_only(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    let path = write_temp(&a, "m4-wait.jpg", &[1, 2, 3, 4]);
    a.send_private_file(
        peer_id_of(&b),
        "file-wait",
        path.to_str().unwrap(),
        "wait.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let public = peer_public("still-live", [0x33; 32], [0x44; 32], NOW);
    // Public from a third peer needs announce first.
    let ann = peer_announce("carol", [0x33; 32], [0x44; 32], NOW);
    a.ingest_frame(&ann, NOW, None);
    let public_acts = a.ingest_frame(&public, NOW, None);
    assert!(public_acts
        .iter()
        .any(|act| matches!(act, Action::Public { text, .. } if text == "still-live")));
    let early = a.take_tx_frames();
    assert!(
        early.iter().all(|f| f.get(1) != Some(&0x22)),
        "legacy 0x22 must not leave before the 3 s bound"
    );
    a.tick(NOW + 2_000);
    let a_proof = deliver(&mut a, &held_for_a, NOW + 2_000);
    deliver(&mut b, &held_for_b, NOW + 2_000);
    let file_frames = tx_frames(&a_proof);
    let b_file = deliver(&mut b, &file_frames, NOW + 2_000);
    let (_, b_acts) = settle(&mut a, &mut b, NOW + 2_000);
    assert!(
        b_file.iter().chain(b_acts.iter()).any(|act| matches!(
            act,
            Action::File { file_name, private_media, .. } if file_name == "wait.jpg" && *private_media
        ))
    );
}

#[test]
fn proof_timeout_without_consent_asks_and_sends_no_legacy() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    let path = write_temp(&a, "m4-consent.jpg", &[9, 9, 9]);
    a.send_private_file(
        peer_id_of(&b),
        "file-c",
        path.to_str().unwrap(),
        "c.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let actions = a.tick(NOW + 3_000);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Transfer { status, .. } if status == "NEED_PLAINTEXT_CONSENT"
    )));
    let frames = a.take_tx_frames();
    assert!(frames.iter().all(|f| f.get(1) != Some(&0x22)));
}

#[test]
fn announce_bit_alone_does_not_select_noise_media() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    assert_eq!(a.prove_caps(peer_id_of(&b)), (false, false));
    let path = write_temp(&a, "m4-bit.jpg", &[7, 7, 7]);
    a.send_private_file(
        peer_id_of(&b),
        "file-bit",
        path.to_str().unwrap(),
        "bit.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    a.tick(NOW + 1_000);
    let frames = a.take_tx_frames();
    assert!(frames.iter().all(|f| {
        let t = f.get(1).copied().unwrap_or(0);
        t != 0x22
    }));
}

#[test]
fn large_noise_file_and_legacy_file_use_v2_and_reassemble() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let big = vec![0x5a; 70_000];
    let path = write_temp(&a, "m4-big.bin", &big);
    a.send_private_file(
        peer_id_of(&b),
        "file-big",
        path.to_str().unwrap(),
        "big.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.len() > 1);
    let first = Packet::decode(&frames[0]).unwrap();
    assert_eq!(first.type_, 0x20);
    let frag = bitchat_protocol::fragment::Fragment::decode_payload(&first.payload).unwrap();
    assert_eq!(frag.original_type, 0x11);
    let original = reassemble_original(&frames);
    let decoded = Packet::decode(&original).unwrap();
    assert_eq!(decoded.version, 2);
    assert_eq!(decoded.type_, 0x11);
    let (_, b_acts) = {
        let acts = deliver(&mut b, &frames, NOW);
        settle(&mut a, &mut b, NOW);
        ((), acts)
    };
    assert!(b_acts.iter().any(|act| matches!(act, Action::File { size, .. } if *size == 70_000)));

    let (mut c, mut d) = pair();
    announce_pair(&mut c, &mut d, NOW);
    c.start_handshake(peer_id_of(&d), NOW).unwrap();
    let _held = settle_handshake_only(&mut c, &mut d, NOW);
    assert!(c.session_up(peer_id_of(&d)));
    let legacy = incompressible(112_640);
    let legacy_path = write_temp(&c, "m4-legacy-near.bin", &legacy);
    c.send_private_file(
        peer_id_of(&d),
        "file-legacy-near",
        legacy_path.to_str().unwrap(),
        "near.jpg",
        "image/jpeg",
        true,
        false,
        NOW,
    )
    .unwrap();
    let tick_acts = c.tick(NOW + 3_000);
    let mut legacy_frames = tx_frames(&tick_acts);
    legacy_frames.extend(c.take_tx_frames());
    assert!(legacy_frames.len() > 1);
    let legacy_first = Packet::decode(&legacy_frames[0]).unwrap();
    assert_eq!(legacy_first.type_, 0x20);
    let legacy_frag = bitchat_protocol::fragment::Fragment::decode_payload(&legacy_first.payload).unwrap();
    assert_eq!(legacy_frag.original_type, 0x22);
    let legacy_original = reassemble_original(&legacy_frames);
    let legacy_decoded = Packet::decode(&legacy_original).unwrap();
    assert_eq!(legacy_decoded.version, 2);
    assert_eq!(legacy_decoded.type_, 0x22);
}

#[test]
fn legacy_file_above_cap_is_refused() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    let big = vec![0x11; 112_641];
    let path = write_temp(&a, "m4-legacy.bin", &big);
    a.send_private_file(
        peer_id_of(&b),
        "file-leg",
        path.to_str().unwrap(),
        "leg.jpg",
        "image/jpeg",
        true,
        false,
        NOW,
    )
    .unwrap();
    let actions = a.tick(NOW + 3_000);
    assert!(actions
        .iter()
        .any(|act| matches!(act, Action::Transfer { status, .. } if status == "failed")));
}

#[test]
fn one_mib_noise_file_round_trips_after_proof() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let path = write_temp(&a, "m4-1mib.jpg", &vec![0x33; 1_048_576]);
    a.send_private_file(
        peer_id_of(&b),
        "file-1m",
        path.to_str().unwrap(),
        "full.jpg",
        "image/jpeg",
        false,
        true,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.len() > 1);
    let mut actions = Vec::new();
    for (i, frame) in frames.iter().enumerate() {
        // Pace ingest at 200 fragments/s so the 400 burst is not exhausted.
        actions.extend(b.ingest_frame(frame, NOW + (i as u64) * 5, None));
    }
    assert!(actions
        .iter()
        .any(|act| matches!(act, Action::File { size, private_media, .. } if *size == 1_048_576 && *private_media)));
}

#[test]
fn inbound_legacy_file_requires_signature() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    let ann = {
        let mut r = remote;
        r.build_announce(NOW).unwrap()
    };
    local.ingest_frame(&ann, NOW, None);
    let packet = FilePacket {
        file_name: Some("x.jpg".into()),
        file_size: Some(3),
        mime_type: Some("image/jpeg".into()),
        message_id: None,
        content: vec![1, 2, 3],
    };
    let payload = packet.encode().unwrap();
    let unsigned = Packet::new(0x22, 7, NOW, [0x33; 8])
        .to(local.peer_id_bytes())
        .with_payload(payload);
    let frame = unsigned
        .encode_with(bitchat_protocol::packet::PaddingPolicy::NoiseOnly)
        .unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::File { .. })));
}

#[test]
fn outbound_file_outside_media_root_is_path_jail() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let outside = std::env::temp_dir().join("m4-outside-jail.bin");
    fs::write(&outside, [1, 2, 3, 4]).unwrap();
    let err = a
        .send_private_file(
            peer_id_of(&b),
            "file-jail",
            outside.to_str().unwrap(),
            "jail.bin",
            "image/jpeg",
            false,
            false,
            NOW,
        )
        .unwrap_err();
    assert_eq!(err.code, "PATH_JAIL");
}

#[test]
fn inbound_unsanitary_message_id_is_rejected_before_cache_write() {
    let (mut a, mut b) = pair();
    a.set_npub(Some([0x77; 32]));
    b.set_npub(Some([0x78; 32]));
    announce_pair(&mut a, &mut b, NOW);
    let sa = a.build_sonar_announce(NOW).unwrap();
    let sb = b.build_sonar_announce(NOW).unwrap();
    a.ingest_frame(&sb, NOW, None);
    b.ingest_frame(&sa, NOW, None);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    settle(&mut a, &mut b, NOW);
    let inbox = std::env::temp_dir().join("mesh-inbox-bob");
    let _ = fs::create_dir_all(&inbox);
    let before = fs::read_dir(&inbox).map(|d| d.count()).unwrap_or(0);
    let path = write_temp(&a, "m4-bad-id.jpg", &[0xff, 0xd8, 0xff, 0xd9]);
    a.send_private_file(
        peer_id_of(&b),
        "../secret",
        path.to_str().unwrap(),
        "pic.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let (_, b_acts) = settle(&mut a, &mut b, NOW);
    assert!(!b_acts.iter().any(|act| matches!(act, Action::File { .. })));
    let after = fs::read_dir(&inbox).map(|d| d.count()).unwrap_or(0);
    assert_eq!(after, before, "unsanitary inbound ids must not write cache files");
}

#[test]
fn need_consent_cancel_fails_transfer_and_unpins_session() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    let path = write_temp(&a, "m4-cancel.jpg", &[9, 9, 9]);
    let transfer = a
        .send_private_file(
            peer_id_of(&b),
            "file-cancel",
            path.to_str().unwrap(),
            "c.jpg",
            "image/jpeg",
            false,
            false,
            NOW,
        )
        .unwrap();
    let asked = a.tick(NOW + 3_000);
    assert!(asked.iter().any(|act| matches!(
        act,
        Action::Transfer { status, .. } if status == "NEED_PLAINTEXT_CONSENT"
    )));
    a.send_private_text(peer_id_of(&b), "keep-tx", "queued dm", NOW + 3_050)
        .unwrap();
    let cancelled = a.cancel_legacy_file(&transfer, NOW + 3_100).unwrap();
    assert!(cancelled.iter().any(|act| matches!(
        act,
        Action::Transfer { transfer_id, status, .. } if transfer_id.as_str() == transfer && status == "failed"
    )));
    assert!(
        cancelled
            .iter()
            .all(|act| matches!(act, Action::Transfer { status, .. } if status == "failed")),
        "cancel must return only the failed transfer action"
    );
    assert!(
        !a.take_tx_frames().is_empty(),
        "cancel must leave unrelated pending tx queued for the radio tick"
    );
    assert!(!a.session_in_flight(peer_id_of(&b)));
}

#[test]
fn need_consent_timeout_fails_transfer() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    let path = write_temp(&a, "m4-consent-timeout.jpg", &[8, 8, 8]);
    a.send_private_file(
        peer_id_of(&b),
        "file-timeout",
        path.to_str().unwrap(),
        "t.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let asked = a.tick(NOW + 3_000);
    assert!(asked.iter().any(|act| matches!(
        act,
        Action::Transfer { status, .. } if status == "NEED_PLAINTEXT_CONSENT"
    )));
    let timed = a.tick(NOW + 3_000 + 60_000);
    assert!(timed.iter().any(|act| matches!(
        act,
        Action::Transfer { status, message_id, .. } if status == "failed" && message_id == "file-timeout"
    )));
    assert!(!a.session_in_flight(peer_id_of(&b)));
}

#[test]
fn finishing_one_file_keeps_in_flight_while_another_remains() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    let path_a = write_temp(&a, "m4-pin-a.jpg", &[1, 1, 1]);
    let path_b = write_temp(&a, "m4-pin-b.jpg", &[2, 2, 2]);
    let first = a
        .send_private_file(
            peer_id_of(&b),
            "file-pin-a",
            path_a.to_str().unwrap(),
            "a.jpg",
            "image/jpeg",
            false,
            false,
            NOW,
        )
        .unwrap();
    a.send_private_file(
        peer_id_of(&b),
        "file-pin-b",
        path_b.to_str().unwrap(),
        "b.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    a.tick(NOW + 3_000);
    assert!(a.session_in_flight(peer_id_of(&b)));
    a.confirm_legacy_file(&first, NOW + 3_100).unwrap();
    assert!(
        a.session_in_flight(peer_id_of(&b)),
        "second pending file must keep the session pin"
    );
}

#[test]
fn drop_sessions_emits_failed_and_clears_transfers() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    let path = write_temp(&a, "m4-drop.bin", &[1, 2, 3, 4]);
    let transfer = a
        .send_private_file(
            peer_id_of(&b),
            "file-drop",
            path.to_str().unwrap(),
            "drop.bin",
            "image/jpeg",
            false,
            false,
            NOW,
        )
        .unwrap();
    let actions = a.drop_sessions();
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Transfer { transfer_id, status, message_id, .. }
            if transfer_id == &transfer && status == "failed" && message_id == "file-drop"
    )));
    assert!(a.drop_sessions().is_empty());
}
