mod common;

use bitchat_mesh_jni::engine::{Action, Engine};
use bitchat_protocol::compression;
use bitchat_protocol::signing::verify_packet;
use bitchat_protocol::Packet;
use common::*;

#[test]
fn compression_level_is_five() {
    assert_eq!(compression::LEVEL, 5);
}

#[test]
fn announce_sender_mismatch_drops() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let mut packet = Packet::decode(&frame).unwrap();
    packet.sender_id[0] ^= 0xff;
    let id =
        bitchat_mesh_jni::identity::MeshIdentity::from_secrets([0x33; 32], [0x44; 32]).unwrap();
    bitchat_protocol::signing::sign_packet(&mut packet, &id.signer()).unwrap();
    let mismatched = packet
        .encode_with(bitchat_protocol::packet::PaddingPolicy::NoiseOnly)
        .unwrap();
    let actions = engine.ingest_frame(&mismatched, NOW, None);
    assert!(actions
        .iter()
        .any(|a| matches!(a, Action::Drop { reason } if reason.contains("mismatch"))));
}

#[test]
fn unsigned_announce_public_and_sonar_drop() {
    let mut engine = local_engine();
    for type_ in [0x01u8, 0x02, 0x53] {
        let mut packet = Packet::new(type_, 7, NOW, [9u8; 8]).with_payload(b"x".to_vec());
        packet.signature = None;
        let frame = packet
            .encode_with(bitchat_protocol::packet::PaddingPolicy::NoiseOnly)
            .unwrap();
        let actions = engine.ingest_frame(&frame, NOW, None);
        assert!(
            actions.iter().any(|a| matches!(a, Action::Drop { .. })),
            "unsigned {type_:02x} must drop"
        );
    }
}

#[test]
fn clock_window_120s() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let late = engine.ingest_frame(&frame, NOW + 120_001, None);
    assert!(late
        .iter()
        .any(|a| matches!(a, Action::Drop { reason } if reason.contains("clock"))));
    let ok = engine.ingest_frame(&frame, NOW + 120_000, None);
    assert!(ok.iter().any(|a| matches!(a, Action::Peer { .. })));
}

#[test]
fn dedup_drops_second_copy() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let first = engine.ingest_frame(&frame, NOW, None);
    assert!(first.iter().any(|a| matches!(a, Action::Peer { .. })));
    let second = engine.ingest_frame(&frame, NOW, None);
    assert!(second
        .iter()
        .any(|a| matches!(a, Action::Drop { reason } if reason.contains("duplicate"))));
}

#[test]
fn verified_announce_shows_peer() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let actions = engine.ingest_frame(&frame, NOW, None);
    match actions.iter().find(|a| matches!(a, Action::Peer { .. })) {
        Some(Action::Peer {
            nickname,
            badge,
            npub_hex,
            verified01,
            ..
        }) => {
            assert_eq!(nickname, "bob");
            assert_eq!(badge, "bitchat");
            assert!(npub_hex.is_none());
            assert!(*verified01);
        }
        other => panic!("expected peer, got {other:?}"),
    }
}

#[test]
fn public_message_requires_tofu_pin() {
    let mut engine = local_engine();
    let early = peer_public("hello", [0x33; 32], [0x44; 32], NOW);
    let before = engine.ingest_frame(&early, NOW, None);
    assert!(before.iter().any(|a| matches!(a, Action::Drop { .. })));
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    engine.ingest_frame(&ann, NOW, None);
    let msg = peer_public("hello", [0x33; 32], [0x44; 32], NOW + 1);
    let after = engine.ingest_frame(&msg, NOW + 1, None);
    assert!(after
        .iter()
        .any(|a| matches!(a, Action::Public { text, .. } if text == "hello")));
}

#[test]
fn signature_verify_uses_wire_payload_bytes() {
    let mut engine = local_engine();
    let text = "compress-me-please-".repeat(20);
    let frame = peer_public(&text, [0x33; 32], [0x44; 32], NOW + 1);
    let decoded = Packet::decode(&frame).unwrap();
    assert!(decoded.wire_payload.as_ref().unwrap().compressed);
    let signer_pub = {
        let id =
            bitchat_mesh_jni::identity::MeshIdentity::from_secrets([0x33; 32], [0x44; 32]).unwrap();
        id.signing_public()
    };
    assert!(verify_packet(&decoded, &signer_pub));
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    engine.ingest_frame(&ann, NOW, None);
    let actions = engine.ingest_frame(&frame, NOW + 1, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Public { .. })));
}

#[test]
fn originate_requires_ready_link_then_cap() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    let err = engine.build_announce(NOW).unwrap_err();
    assert_eq!(err.code, "NO_READY_LINK");
    engine.set_link_mtu("a", 512).unwrap();
    let frame = engine.build_announce(NOW).unwrap();
    assert!(frame.len() <= 509);
}

#[test]
fn public_message_empty_rejected() {
    let mut engine = local_engine();
    let err = engine.build_public_message("", NOW).unwrap_err();
    assert_eq!(err.code, "BAD_ARGS");
}

#[test]
fn oversized_public_message_without_ready_link_is_no_ready_link() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    let huge = "x".repeat(128 * 1024 + 1);
    let err = engine.build_public_message(&huge, NOW).unwrap_err();
    assert_eq!(err.code, "NO_READY_LINK");
    engine.set_link_mtu("a", 512).unwrap();
    let err = engine.build_public_message(&huge, NOW).unwrap_err();
    assert_eq!(err.code, "FRAME_TOO_LARGE");
}

#[test]
fn nickname_too_long() {
    let mut engine = local_engine();
    let nick = "n".repeat(256);
    let err = engine.set_nickname(&nick).unwrap_err();
    assert_eq!(err.code, "NICKNAME_TOO_LONG");
}

#[test]
fn sonar_tx_capabilities_are_zero_and_need_npub() {
    let mut engine = local_engine();
    let err = engine.build_sonar_announce(NOW).unwrap_err();
    assert_eq!(err.code, "NO_NPUB");
    engine.set_npub(Some([0x55; 32]));
    let frame = engine.build_sonar_announce(NOW).unwrap();
    let packet = Packet::decode(&frame).unwrap();
    let sonar = bitchat_protocol::sonar::SonarAnnounce::decode(&packet.payload).unwrap();
    assert_eq!(sonar.capabilities, 0x00);
    assert!(sonar.bip353.is_none());
    assert!(sonar.bolt12_offer.is_none());
}

#[test]
fn held_53_then_accept_after_announce() {
    let mut engine = local_engine();
    let sonar = peer_sonar([0x66; 32], [0x33; 32], [0x44; 32], NOW);
    let held = engine.ingest_frame(&sonar, NOW, None);
    assert!(held.iter().any(|a| matches!(a, Action::Held53)));
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let actions = engine.ingest_frame(&ann, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { badge, npub_hex, .. } if badge == "sonar" && npub_hex.is_some())));
}

#[test]
fn peer_expires_after_60s() {
    let mut engine = local_engine();
    let frame = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    engine.ingest_frame(&frame, NOW, None);
    assert_eq!(engine.peer_snapshot().len(), 1);
    engine.tick(NOW + 60_001);
    assert_eq!(engine.peer_snapshot().len(), 0);
}
