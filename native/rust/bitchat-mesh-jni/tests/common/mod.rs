#![allow(dead_code)]

use bitchat_mesh_jni::engine::{
    encode_foreign_signed, foreign_announce_payload, Engine,
};

pub const NOW: u64 = 1_700_000_000_000;

pub fn local_engine() -> Engine {
    let mut e = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    e.set_link_mtu("link-a", 512).unwrap();
    e
}

pub fn peer_announce(nick: &str, noise: [u8; 32], seed: [u8; 32], ts: u64) -> Vec<u8> {
    let payload = foreign_announce_payload(nick, noise, seed).unwrap();
    encode_foreign_signed(noise, seed, 0x01, 7, ts, payload).unwrap()
}

pub fn peer_public(text: &str, noise: [u8; 32], seed: [u8; 32], ts: u64) -> Vec<u8> {
    encode_foreign_signed(noise, seed, 0x02, 7, ts, text.as_bytes().to_vec()).unwrap()
}

pub fn peer_sonar(npub: [u8; 32], noise: [u8; 32], seed: [u8; 32], ts: u64) -> Vec<u8> {
    let payload = bitchat_protocol::sonar::SonarAnnounce::new(npub, 0x00)
        .encode()
        .unwrap();
    encode_foreign_signed(noise, seed, 0x53, 7, ts, payload).unwrap()
}
