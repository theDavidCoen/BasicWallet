mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::fragment::{Fragment, MAX_BUCKETS, MAX_FRAGMENTS};
use bitchat_protocol::packet::PaddingPolicy;
use bitchat_protocol::types::msg_type;
use bitchat_protocol::Packet;
use common::*;

fn fragment_frame(sender: [u8; 8], frag: &Fragment, ttl: u8, ts: u64) -> Vec<u8> {
    let packet = Packet::new(msg_type::FRAGMENT, ttl, ts, sender).with_payload(frag.encode_payload());
    packet.encode_with(PaddingPolicy::NoiseOnly).unwrap()
}

#[test]
fn incomplete_fragment_returns_no_surface_actions() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let frag = Fragment {
        fragment_id: [1; 8],
        index: 0,
        total: 2,
        original_type: 0x01,
        chunk: original[..original.len() / 2].to_vec(),
    };
    let sender = Packet::decode(&original).unwrap().sender_id;
    let frame = fragment_frame(sender, &frag, 7, NOW);
    let actions = engine.ingest_frame(&frame, NOW, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::Peer { .. })));
}

#[test]
fn two_fragments_reassemble_announce() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let mid = original.len() / 2;
    let sender = Packet::decode(&original).unwrap().sender_id;
    let f0 = Fragment {
        fragment_id: [2; 8],
        index: 0,
        total: 2,
        original_type: 0x01,
        chunk: original[..mid].to_vec(),
    };
    let f1 = Fragment {
        fragment_id: [2; 8],
        index: 1,
        total: 2,
        original_type: 0x01,
        chunk: original[mid..].to_vec(),
    };
    engine.ingest_frame(&fragment_frame(sender, &f0, 7, NOW), NOW, None);
    let actions = engine.ingest_frame(&fragment_frame(sender, &f1, 7, NOW), NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "bob")));
}

#[test]
fn fragment_total_over_8192_drops() {
    let mut engine = local_engine();
    let frag = Fragment {
        fragment_id: [3; 8],
        index: 0,
        total: MAX_FRAGMENTS + 1,
        original_type: 0x01,
        chunk: vec![1, 2, 3],
    };
    let frame = fragment_frame([0x44; 8], &frag, 7, NOW);
    let actions = engine.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { .. })));
}

#[test]
fn idle_stream_expires_on_tick() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let sender = Packet::decode(&original).unwrap().sender_id;
    let frag = Fragment {
        fragment_id: [4; 8],
        index: 0,
        total: 2,
        original_type: 0x01,
        chunk: original[..4].to_vec(),
    };
    engine.ingest_frame(&fragment_frame(sender, &frag, 7, NOW), NOW, None);
    engine.tick(NOW + 30_001);
    // Completing after idle expiry should not surface the peer from the stale stream.
    let f1 = Fragment {
        fragment_id: [4; 8],
        index: 1,
        total: 2,
        original_type: 0x01,
        chunk: original[4..].to_vec(),
    };
    let actions = engine.ingest_frame(&fragment_frame(sender, &f1, 7, NOW + 30_002), NOW + 30_002, None);
    assert!(!actions.iter().any(|a| matches!(a, Action::Peer { .. })));
}

#[test]
fn max_buckets_constant_is_256() {
    assert_eq!(MAX_BUCKETS, 256);
}

#[test]
fn fragments_are_relayed() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let sender = Packet::decode(&original).unwrap().sender_id;
    let frag = Fragment {
        fragment_id: [5; 8],
        index: 0,
        total: 2,
        original_type: 0x01,
        chunk: original[..8].to_vec(),
    };
    let actions = engine.ingest_frame(&fragment_frame(sender, &frag, 7, NOW), NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { ttl, .. } if *ttl == 6)));
}
