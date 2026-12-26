mod common;

use bitchat_mesh_jni::engine::Action;
use common::*;

#[test]
fn tofu_pin_then_impersonation_drop() {
    let mut engine = local_engine();
    let first = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let actions = engine.ingest_frame(&first, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Peer { .. })));

    // Same Noise key (same peerID) but a different Ed25519 seed.
    let impostor = peer_announce("bob", [0x33; 32], [0x99; 32], NOW + 1);
    let dropped = engine.ingest_frame(&impostor, NOW + 1, None);
    assert!(dropped.iter().any(|a| matches!(a, Action::Drop { reason } if reason.contains("impersonation") || reason.contains("signature"))));
}

#[test]
fn tofu_import_export_roundtrip() {
    let mut engine = local_engine();
    let first = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    engine.ingest_frame(&first, NOW, None);
    let pins = engine.tofu_export();
    assert_eq!(pins.len(), 1);
    let mut restarted = local_engine();
    restarted.tofu_import(&pins);
    let impostor = peer_announce("bob", [0x33; 32], [0x99; 32], NOW + 2);
    let dropped = restarted.ingest_frame(&impostor, NOW + 2, None);
    assert!(dropped.iter().any(|a| matches!(a, Action::Drop { .. })));
}

#[test]
fn nickname_may_update_after_pin() {
    let mut engine = local_engine();
    engine.ingest_frame(&peer_announce("bob", [0x33; 32], [0x44; 32], NOW), NOW, None);
    let renamed = engine.ingest_frame(&peer_announce("robert", [0x33; 32], [0x44; 32], NOW + 1), NOW + 1, None);
    assert!(renamed.iter().any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "robert")));
}
