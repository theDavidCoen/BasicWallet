mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::packet::{handshake_packet, PaddingPolicy};
use common::*;

#[test]
fn blocked_and_missing_pin_frames_still_relay() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    let packet = handshake_packet(
        remote.peer_id_bytes(),
        local.peer_id_bytes(),
        7,
        NOW,
        vec![2u8; 32],
    );
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { ttl, .. } if *ttl == 6)));
}

#[test]
fn directed_noise_bad_private_message_is_dropped_and_relayed() {
    let (mut a, mut b) = pair_ab();
    establish_session(&mut a, &mut b, NOW);
    let frames = a
        .encrypt_plain_for_test(peer_id_of(&b), &[0x01, 0xff, 0xff, 0xff], NOW)
        .unwrap();
    assert!(!frames.is_empty());
    let actions = deliver(&mut b, &frames, NOW);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Drop { reason } if reason.contains("private message decode failed")
    )));
    assert!(!actions.iter().any(|act| matches!(act, Action::Dm { .. })));
    assert!(actions.iter().any(|act| matches!(act, Action::Relay { ttl, .. } if *ttl == 6)));
}

fn pair_ab() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

#[test]
fn three_minute_old_announce_is_dropped() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW - 180_000);
    let actions = engine.ingest_frame(&frame, NOW, None);
    assert!(actions
        .iter()
        .any(|a| matches!(a, Action::Drop { reason } if reason.contains("clock"))));
    assert!(!actions.iter().any(|a| matches!(a, Action::Peer { .. })));
}
