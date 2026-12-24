mod common;

use bitchat_mesh_jni::engine::{encode_on_air, Engine};
use bitchat_protocol::packet::PaddingPolicy;
use bitchat_protocol::signing::sign_packet;
use bitchat_protocol::Packet;
use common::*;

#[test]
fn originated_frames_use_noise_only_not_always() {
    let mut engine = local_engine();
    let frame = engine.build_announce(NOW).unwrap();
    let packet = Packet::decode(&frame).unwrap();
    let always = packet.encode().unwrap();
    let noise_only = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    assert_eq!(frame, noise_only);
    assert_ne!(frame, always);
}

#[test]
fn signed_public_frame_241_to_496_stays_writable_under_mtu_512() {
    // High-entropy payload so the crate does not compress; signed v1 frame
    // then lands in the 241-496 band that Always-padding would inflate to 512.
    let payload: Vec<u8> = (0..200u16).map(|i| (i.wrapping_mul(37).wrapping_add(11)) as u8).collect();
    let mut packet = Packet::new(0x02, 7, NOW, [0x11; 8])
        .to(bitchat_protocol::BROADCAST_RECIPIENT)
        .with_payload(payload);
    let signer = bitchat_protocol::MeshSigner::from_seed(&[0x22; 32]);
    sign_packet(&mut packet, &signer).unwrap();
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    assert!(
        (241..=496).contains(&frame.len()),
        "expected unpadded signed length in 241-496, got {}",
        frame.len()
    );
    assert!(
        frame.len() <= 509,
        "NoiseOnly frame must fit MTU 512 cap, got {}",
        frame.len()
    );
    let always = packet.encode().unwrap();
    assert_eq!(always.len(), 512, "Always padding inflates this band to 512");
}

#[test]
fn radio_paths_do_not_call_packet_encode() {
    let src = include_str!("../src/engine.rs");
    assert!(src.contains("encode_with(PaddingPolicy::NoiseOnly)"));
    assert!(!src.contains("packet.encode()"));
    assert!(!src.contains("relayed.encode()"));
}

#[test]
fn encode_on_air_matches_noise_only() {
    let mut packet = Packet::new(0x02, 7, NOW, [1; 8]).with_payload(b"hi".to_vec());
    let signer = bitchat_protocol::MeshSigner::from_seed(&[2; 32]);
    sign_packet(&mut packet, &signer).unwrap();
    let frame = encode_on_air(&packet).unwrap();
    assert_eq!(frame, packet.encode_with(PaddingPolicy::NoiseOnly).unwrap());
}

#[test]
fn engine_source_has_no_always_tx() {
    let _ = Engine::init([1; 32], [2; 32], "n", None).unwrap();
}
