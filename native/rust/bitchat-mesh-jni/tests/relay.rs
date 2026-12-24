mod common;

use bitchat_mesh_jni::engine::{b64_decode, Action};
use bitchat_protocol::packet::PaddingPolicy;
use bitchat_protocol::Packet;
use common::*;

#[test]
fn relay_decrements_ttl_and_preserves_payload() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let original = Packet::decode(&frame).unwrap();
    let actions = engine.ingest_frame(&frame, NOW, None);
    let relay = actions.iter().find_map(|a| match a {
        Action::Relay { frame_b64, ttl } => Some((frame_b64.clone(), *ttl)),
        _ => None,
    });
    let (b64, ttl) = relay.expect("verified announce should relay");
    assert_eq!(ttl, 6);
    let relayed_bytes = b64_decode(&b64).unwrap();
    let relayed = Packet::decode(&relayed_bytes).unwrap();
    assert_eq!(relayed.ttl, 6);
    assert_eq!(relayed.payload, original.payload);
    assert_eq!(relayed.signature, original.signature);
}

#[test]
fn relay_skips_ttl_zero_and_self() {
    let mut engine = local_engine();
    let mut frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let mut packet = Packet::decode(&frame).unwrap();
    packet.ttl = 0;
    // TTL is outside the signature, so the original signature still verifies.
    frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = engine.ingest_frame(&frame, NOW, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::Relay { .. })));

    let own = engine.build_announce(NOW).unwrap();
    let self_actions = engine.ingest_frame(&own, NOW, None);
    assert!(!self_actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn relay_reencodes_with_noise_only() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let actions = engine.ingest_frame(&frame, NOW, None);
    let b64 = actions.iter().find_map(|a| match a {
        Action::Relay { frame_b64, .. } => Some(frame_b64.clone()),
        _ => None,
    }).unwrap();
    let relayed = b64_decode(&b64).unwrap();
    let always = Packet::decode(&relayed).unwrap().encode().unwrap();
    // NoiseOnly announce stays at natural length, Always pads toward a bucket.
    assert!(relayed.len() <= always.len());
}

#[test]
fn unknown_type_relays_by_ttl() {
    let mut engine = local_engine();
    let packet = Packet::new(0x7a, 4, NOW, [0xab; 8]).with_payload(b"opaque".to_vec());
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = engine.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { ttl, .. } if *ttl == 3)));
}

#[test]
fn rate_limit_drops_excess() {
    let mut engine = local_engine();
    engine.ingest_frame(&peer_announce("bob", [0x33; 32], [0x44; 32], NOW), NOW, None);
    let mut drops = 0;
    for i in 0..50 {
        let msg = peer_public(&format!("m{i}"), [0x33; 32], [0x44; 32], NOW + 10 + i);
        let actions = engine.ingest_frame(&msg, NOW + 10 + i, None);
        if actions.iter().any(|a| matches!(a, Action::Drop { reason } if reason.contains("rate"))) {
            drops += 1;
        }
    }
    assert!(drops > 0, "burst above 40 must drop");
}
