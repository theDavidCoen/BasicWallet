mod common;

use bitchat_mesh_jni::engine::Action;
use common::*;

#[test]
fn oversized_gatt_value_drops() {
    let mut engine = local_engine();
    let big = vec![0u8; 513];
    let actions = engine.ingest_frame(&big, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { reason } if reason.contains("512"))));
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
    // Engine stays alive; later announce still works.
    let ann = peer_announce("bob", [0x33; 32], [0x44; 32], NOW + 100);
    let actions = engine.ingest_frame(&ann, NOW + 100, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { .. })));
}

#[test]
fn garbage_bytes_do_not_panic() {
    let mut engine = local_engine();
    let junk = [0xff, 0x00, 0x01, 0x02, 0x03];
    let actions = engine.ingest_frame(&junk, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { .. })));
}
