mod common;

use bitchat_mesh_jni::engine::Engine;
use bitchat_mesh_jni::identity::MeshIdentity;
use common::*;

#[test]
fn tofu_import_rejects_noise_that_does_not_match_peer_id() {
    let mut engine = local_engine();
    let id = MeshIdentity::from_secrets([0x33; 32], [0x44; 32]).unwrap();
    let err = engine
        .tofu_import_noise(&[(id.peer_id(), id.signing_public(), [0x55; 32])])
        .unwrap_err();
    assert_eq!(err.code, "TOFU_IMPORT");
}

#[test]
fn tofu_import_accepts_matching_noise_pub() {
    let mut engine = local_engine();
    let id = MeshIdentity::from_secrets([0x33; 32], [0x44; 32]).unwrap();
    engine
        .tofu_import_noise(&[(id.peer_id(), id.signing_public(), id.noise_public())])
        .unwrap();
    let exported = engine.tofu_export_noise();
    assert!(exported.iter().any(|(peer, _, noise)| {
        *peer == id.peer_id() && *noise == id.noise_public()
    }));
}

#[test]
fn cargo_lock_has_no_sqlite_or_sqlcipher() {
    let lock = include_str!("../../Cargo.lock");
    let lower = lock.to_ascii_lowercase();
    assert!(!lower.contains("sqlite"));
    assert!(!lower.contains("sqlcipher"));
    assert!(!lower.contains("rusqlite"));
}

#[test]
fn engine_init_does_not_need_sqlite() {
    let _ = Engine::init([1; 32], [2; 32], "n", None).unwrap();
}
