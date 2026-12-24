mod common;

use bitchat_mesh_jni::engine::Action;
use common::*;

#[test]
fn oversized_gatt_value_drops() {
    let mut engine = local_engine();
    let big = vec![0u8; 513];
    let actions = engine.ingest_frame(&big, NOW, None);
    assert!(actions
        .iter()
        .any(|a| matches!(a, Action::Drop { reason } if reason.contains("512"))));
}

#[test]
fn held_53_is_bounded_to_32() {
    let mut engine = local_engine();
    for i in 0..40u8 {
        let mut noise = [0x33; 32];
        noise[0] = i;
        let mut seed = [0x44; 32];
        seed[0] = i;
        let frame = peer_sonar([i; 32], noise, seed, NOW + i as u64);
        engine.ingest_frame(&frame, NOW + i as u64, None);
    }
    assert!(engine.held_53_len() <= 32);
    // Engine stays alive; later announce still works.
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW + 100);
    let actions = engine.ingest_frame(&ann, NOW + 100, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { .. })));
}

#[test]
fn held_53_keeps_earlier_valid_packet_when_flooded() {
    let mut engine = local_engine();
    let valid = peer_sonar([0x66; 32], [0x33; 32], [0x44; 32], NOW);
    let held = engine.ingest_frame(&valid, NOW, None);
    assert!(held.iter().any(|a| matches!(a, Action::Held53)));
    for i in 1..40u8 {
        let mut noise = [0x33; 32];
        noise[0] = i;
        let mut seed = [0x44; 32];
        seed[0] = i;
        let frame = peer_sonar([i; 32], noise, seed, NOW + i as u64);
        engine.ingest_frame(&frame, NOW + i as u64, None);
    }
    let malformed = {
        let packet = bitchat_protocol::Packet::new(0x53, 7, NOW + 50, [0x99; 8])
            .with_payload(b"not-a-sonar-tlv".to_vec());
        let mut signed = packet;
        let id =
            bitchat_mesh_jni::identity::MeshIdentity::from_secrets([0x55; 32], [0x66; 32]).unwrap();
        bitchat_protocol::signing::sign_packet(&mut signed, &id.signer()).unwrap();
        signed
            .encode_with(bitchat_protocol::packet::PaddingPolicy::NoiseOnly)
            .unwrap()
    };
    let dropped = engine.ingest_frame(&malformed, NOW + 50, None);
    assert!(dropped.iter().any(|a| matches!(a, Action::Drop { .. })));
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW + 100);
    let actions = engine.ingest_frame(&ann, NOW + 100, None);
    assert!(
        actions.iter().any(|a| matches!(a, Action::Peer { badge, npub_hex, .. } if badge == "sonar" && npub_hex.is_some())),
        "flood must not evict the earlier valid held 0x53"
    );
}

#[test]
fn held_53_accepts_later_valid_packet_after_ttl() {
    let mut engine = local_engine();
    for i in 0..32u8 {
        let mut noise = [0x33; 32];
        // X25519 clamps the low bits of byte 0, so vary an unclamped byte.
        noise[1] = i.wrapping_add(1);
        let mut seed = [0x44; 32];
        seed[1] = i.wrapping_add(1);
        let frame = peer_sonar([i; 32], noise, seed, NOW + i as u64);
        engine.ingest_frame(&frame, NOW + i as u64, None);
    }
    assert_eq!(engine.held_53_len(), 32);
    let later = NOW + 32 + 30_001;
    let valid = peer_sonar([0x66; 32], [0x33; 32], [0x44; 32], later);
    let held = engine.ingest_frame(&valid, later, None);
    assert!(held.iter().any(|a| matches!(a, Action::Held53)));
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], later);
    let actions = engine.ingest_frame(&ann, later, None);
    assert!(
        actions.iter().any(|a| matches!(a, Action::Peer { badge, npub_hex, .. } if badge == "sonar" && npub_hex.is_some())),
        "a later valid 0x53 must be holdable after the flood TTL expires"
    );
}

#[test]
fn garbage_bytes_do_not_panic() {
    let mut engine = local_engine();
    let junk = [0xff, 0x00, 0x01, 0x02, 0x03];
    let actions = engine.ingest_frame(&junk, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { .. })));
}
