mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::packet::{handshake_packet, PaddingPolicy, BROADCAST_RECIPIENT};
use bitchat_protocol::Packet;
use common::*;

fn pair() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

#[test]
fn live_xx_handshake_binds_and_exchanges_peer_state() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    assert!(b.session_up(peer_id_of(&a)));
    assert_eq!(a.prove_caps(peer_id_of(&b)), (true, true));
    assert_eq!(b.prove_caps(peer_id_of(&a)), (true, true));
}

#[test]
fn tofu_noise_pin_equality_binds_and_inequality_drops() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    settle(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));

    let (mut c, mut d) = pair();
    announce_pair(&mut c, &mut d, NOW);
    let mut wrong = [0x99u8; 32];
    wrong[0] ^= 0x01;
    c.set_tofu_noise_for_test(peer_id_of(&d), wrong);
    c.start_handshake(peer_id_of(&d), NOW).unwrap();
    let (c_acts, _d_acts) = settle(&mut c, &mut d, NOW);
    assert!(!c.session_up(peer_id_of(&d)));
    assert!(c_acts
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason.contains("bind"))));
}

#[test]
fn glare_smaller_id_stays_initiator() {
    assert_glare_roles(
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    );
    assert_glare_roles(
        m4_engine([0x32; 32], [0x42; 32], "bob"),
        m4_engine([0x31; 32], [0x41; 32], "alice"),
    );
}

fn assert_glare_roles(
    mut a: bitchat_mesh_jni::engine::Engine,
    mut b: bitchat_mesh_jni::engine::Engine,
) {
    announce_pair(&mut a, &mut b, NOW);
    let a_id = peer_id_of(&a);
    let b_id = peer_id_of(&b);
    a.start_handshake(b_id, NOW).unwrap();
    b.start_handshake(a_id, NOW).unwrap();
    settle(&mut a, &mut b, NOW);
    assert!(a.session_up(b_id));
    assert!(b.session_up(a_id));
    if a_id < b_id {
        assert_eq!(a.session_is_initiator(b_id), Some(true));
        assert_eq!(b.session_is_initiator(a_id), Some(false));
    } else {
        assert_eq!(a.session_is_initiator(b_id), Some(false));
        assert_eq!(b.session_is_initiator(a_id), Some(true));
    }
}

#[test]
fn handshake_m1_is_resent_while_pending() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let first = a.take_tx_frames();
    assert!(first.iter().any(|frame| frame.get(1) == Some(&0x10)));
    let early = a.tick(NOW + 1_000);
    assert!(
        tx_frames(&early)
            .iter()
            .all(|frame| frame.get(1) != Some(&0x10)),
        "m1 must not be resent before the retry interval"
    );
    let retry = a.tick(NOW + 2_500);
    assert!(a.handshake_pending(peer_id_of(&b)));
    assert!(
        tx_frames(&retry)
            .iter()
            .any(|frame| frame.get(1) == Some(&0x10)),
        "pending handshake must resend m1 at a bounded interval"
    );
}

#[test]
fn handshake_timeout_drops_incomplete_state() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    assert!(a.handshake_pending(peer_id_of(&b)));
    let actions = a.tick(NOW + 10_000);
    assert!(!a.handshake_pending(peer_id_of(&b)));
    assert!(actions.iter().any(|act| matches!(act, Action::HandshakeDrop { .. })));
}

#[test]
fn handshake_without_pin_drops_local_and_still_relays() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    let packet = handshake_packet(
        remote.peer_id_bytes(),
        local.peer_id_bytes(),
        7,
        NOW,
        vec![0u8; 32],
    );
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { reason } if reason.contains("TOFU"))));
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn broadcast_handshake_is_relay_only() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let packet = Packet::new(0x10, 7, NOW, [0x55; 8])
        .to(BROADCAST_RECIPIENT)
        .with_payload(vec![1u8; 32]);
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::Session { .. })));
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn peer_state_signing_mismatch_drops_session() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let _held = settle_handshake_only(&mut a, &mut b, NOW);
    assert!(a.session_up(peer_id_of(&b)));
    let mut plain = vec![0x21];
    let forged = bitchat_protocol::peer_state::AuthenticatedPeerState {
        capabilities: bitchat_protocol::PeerCapabilities::PRIVATE_MEDIA,
        signing_public_key: [0x77; 32],
    };
    plain.extend(forged.encode().unwrap());
    let frames = b
        .encrypt_plain_for_test(peer_id_of(&a), &plain, NOW)
        .unwrap();
    let actions = deliver(&mut a, &frames, NOW);
    assert!(actions
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason.contains("0x21"))));
    assert!(!a.session_up(peer_id_of(&b)));
    assert_eq!(a.prove_caps(peer_id_of(&b)), (false, false));
}
