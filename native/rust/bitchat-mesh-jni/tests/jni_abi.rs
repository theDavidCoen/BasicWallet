use bitchat_mesh_jni::engine::{b64_decode, b64_encode};
use bitchat_mesh_jni::{force_panic_json, optional_nostr};
use bitchat_protocol::MeshSigner;

#[test]
fn catch_unwind_converts_forced_panic_to_internal() {
    let json = force_panic_json();
    assert!(json.contains("\"ok\":false"));
    assert!(json.contains("INTERNAL"));
}

#[test]
fn base64_roundtrip() {
    let raw = b"mesh-frame-bytes";
    let enc = b64_encode(raw);
    let dec = b64_decode(&enc).unwrap();
    assert_eq!(dec, raw);
}

#[test]
fn nostr_inputs_reject_non_32_bytes_including_bech32_looking() {
    assert!(optional_nostr(b"npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqzq").is_err());
    assert!(optional_nostr(&[1u8; 31]).is_err());
    assert!(optional_nostr(&[1u8; 32]).is_ok());
    assert!(optional_nostr(&[]).unwrap().is_none());
}

#[test]
fn mesh_signer_from_seed_is_deterministic() {
    let a = MeshSigner::from_seed(&[7; 32]).public_key();
    let b = MeshSigner::from_seed(&[7; 32]).public_key();
    assert_eq!(a, b);
}
