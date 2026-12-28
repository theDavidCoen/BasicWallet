mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::packet::{encrypted_packet, PaddingPolicy, BROADCAST_RECIPIENT};
use common::*;

fn pair() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

#[test]
fn replayed_transport_frame_is_rejected() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    a.send_private_text(peer_id_of(&b), "m1", "hello", NOW)
        .unwrap();
    let frames = a.take_tx_frames();
    assert!(!frames.is_empty());
    let first = deliver(&mut b, &frames, NOW);
    assert!(first.iter().any(|act| matches!(act, Action::Dm { text, .. } if text == "hello")));
    let replay = deliver(&mut b, &frames, NOW);
    assert!(!replay.iter().any(|act| matches!(act, Action::Dm { .. })));
}

#[test]
fn third_party_encrypted_is_relayed_without_decrypt() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    a.send_private_text(peer_id_of(&b), "m1", "secret", NOW)
        .unwrap();
    let frames = a.take_tx_frames();
    let mut relay = m4_engine([0x51; 32], [0x61; 32], "relay");
    let actions = deliver(&mut relay, &frames, NOW);
    assert!(!actions.iter().any(|act| matches!(act, Action::Dm { .. })));
    assert!(actions.iter().any(|act| matches!(act, Action::Relay { .. })));
}

#[test]
fn broadcast_encrypted_is_relay_only() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let packet = encrypted_packet([0x55; 8], BROADCAST_RECIPIENT, 7, NOW, vec![9u8; 24]);
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(!actions.iter().any(|act| matches!(act, Action::Dm { .. })));
    assert!(actions.iter().any(|act| matches!(act, Action::Relay { .. })));
}

#[test]
fn decrypt_failure_drops_session() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let packet = encrypted_packet(
        peer_id_of(&a),
        peer_id_of(&b),
        7,
        NOW,
        vec![0u8; 32],
    );
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = b.ingest_frame(&frame, NOW, None);
    assert!(actions
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason.contains("decrypt"))));
    assert!(!b.session_up(peer_id_of(&a)));
}

#[test]
fn rekey_starts_when_nonce_is_exhausted() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    a.mark_session_nonce_exhausted_for_test(peer_id_of(&b));
    let err = a
        .send_private_text(peer_id_of(&b), "m2", "again", NOW)
        .unwrap_err();
    assert_eq!(err.code, "REKEY");
    assert!(a.handshake_pending(peer_id_of(&b)));
    settle(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
}
