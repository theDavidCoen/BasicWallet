mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::fragment::Fragment;
use bitchat_protocol::packet::PaddingPolicy;
use bitchat_protocol::types::msg_type;
use bitchat_protocol::Packet;
use common::*;

fn fragment_frame(sender: [u8; 8], frag: &Fragment, ttl: u8, ts: u64) -> Vec<u8> {
    let packet = Packet::new(msg_type::FRAGMENT, ttl, ts, sender).with_payload(frag.encode_payload());
    packet.encode_with(PaddingPolicy::NoiseOnly).unwrap()
}

fn ingest_fragments(engine: &mut bitchat_mesh_jni::engine::Engine, original: &[u8], ts: u64) -> Vec<Action> {
    let mid = original.len() / 2;
    let sender = Packet::decode(original).unwrap().sender_id;
    let f0 = Fragment {
        fragment_id: [9; 8],
        index: 0,
        total: 2,
        original_type: original[1],
        chunk: original[..mid].to_vec(),
    };
    let f1 = Fragment {
        fragment_id: [9; 8],
        index: 1,
        total: 2,
        original_type: original[1],
        chunk: original[mid..].to_vec(),
    };
    engine.ingest_frame(&fragment_frame(sender, &f0, 7, ts), ts, None);
    engine.ingest_frame(&fragment_frame(sender, &f1, 7, ts), ts, None)
}

#[test]
fn local_announce_is_not_a_nearby_peer_or_tofu_pin() {
    let mut engine = local_engine();
    let own = engine.build_announce(NOW).unwrap();
    let actions = engine.ingest_frame(&own, NOW, None);
    assert!(
        !actions.iter().any(|a| matches!(a, Action::Peer { .. })),
        "local announce must not surface as a nearby peer"
    );
    assert!(
        !actions.iter().any(|a| matches!(a, Action::Relay { .. })),
        "local announce must not be relayed"
    );
    assert!(engine.peer_snapshot().is_empty());
    assert!(engine.tofu_export().is_empty());
}

#[test]
fn local_sonar_is_not_held_or_shown() {
    let mut engine = local_engine();
    engine.set_npub(Some([0x55; 32]));
    let own = engine.build_sonar_announce(NOW).unwrap();
    let actions = engine.ingest_frame(&own, NOW, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::Peer { .. } | Action::Held53)));
    assert_eq!(engine.held_53_len(), 0);
    assert!(engine.peer_snapshot().is_empty());
}

#[test]
fn remote_peer_with_same_nickname_still_appears() {
    let mut engine = local_engine();
    let own = engine.build_announce(NOW).unwrap();
    engine.ingest_frame(&own, NOW, None);
    let remote = peer_announce("local", [0x33; 32], [0x44; 32], NOW);
    let actions = engine.ingest_frame(&remote, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "local")));
    assert_eq!(engine.peer_snapshot().len(), 1);
    assert_eq!(engine.tofu_export().len(), 1);
}

#[test]
fn reassembled_local_announce_is_dropped() {
    let mut engine = local_engine();
    let own = engine.build_announce(NOW).unwrap();
    let actions = ingest_fragments(&mut engine, &own, NOW);
    assert!(!actions.iter().any(|a| matches!(a, Action::Peer { .. })));
    assert!(engine.peer_snapshot().is_empty());
    assert!(engine.tofu_export().is_empty());
}

#[test]
fn reassembled_remote_announce_still_appears() {
    let mut engine = local_engine();
    let remote = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let actions = ingest_fragments(&mut engine, &remote, NOW);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "bob")));
    assert_eq!(engine.peer_snapshot().len(), 1);
}

#[test]
fn tofu_import_skips_local_peer_and_keeps_remote_pins() {
    let mut engine = local_engine();
    let own_before = engine.build_announce(NOW).unwrap();
    let local_packet = Packet::decode(&own_before).unwrap();
    let local_id = local_packet.sender_id;
    let local_announce = bitchat_protocol::Announce::decode(&local_packet.payload).unwrap();
    let mut local_signing = [0u8; 32];
    local_signing.copy_from_slice(&local_announce.signing_public_key);
    let remote = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    engine.ingest_frame(&remote, NOW, None);
    let remote_pins = engine.tofu_export();
    assert_eq!(remote_pins.len(), 1);

    let mut restarted = local_engine();
    restarted.tofu_import(&[
        (local_id, local_signing),
        remote_pins[0],
    ]);
    let exported = restarted.tofu_export();
    assert_eq!(exported.len(), 1);
    assert_eq!(exported[0].0, remote_pins[0].0);

    let own = restarted.build_announce(NOW + 1).unwrap();
    restarted.ingest_frame(&own, NOW + 1, None);
    assert!(restarted.peer_snapshot().is_empty());

    let again = restarted.ingest_frame(&peer_announce("bob", [0x33; 32], [0x44; 32], NOW + 2), NOW + 2, None);
    assert!(again.iter().any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "bob")));
}
