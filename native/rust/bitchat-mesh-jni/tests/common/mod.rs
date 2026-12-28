#![allow(dead_code)]

use bitchat_mesh_jni::engine::{
    encode_foreign_signed, foreign_announce_payload, Engine,
};

pub const NOW: u64 = 1_700_000_000_000;

pub fn local_engine() -> Engine {
    let mut e = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    e.set_link_mtu("link-a", 512).unwrap();
    e.set_block_list_loaded(true);
    e.set_media_root(std::env::temp_dir().join("mesh-media-local"));
    e
}

pub fn m4_engine(noise: [u8; 32], seed: [u8; 32], nick: &str) -> Engine {
    let mut e = Engine::init(noise, seed, nick, None).unwrap();
    e.set_link_mtu("link-a", 512).unwrap();
    e.set_block_list_loaded(true);
    e.set_cache_inbox(std::env::temp_dir().join(format!("mesh-inbox-{nick}")));
    e.set_media_root(std::env::temp_dir().join(format!("mesh-media-{nick}")));
    e
}

pub fn write_media_file(engine: &Engine, name: &str, bytes: &[u8]) -> std::path::PathBuf {
    let root = engine.media_root().to_path_buf();
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

pub fn peer_id_of(engine: &Engine) -> [u8; 8] {
    engine.peer_id_bytes()
}

pub fn tx_frames(actions: &[bitchat_mesh_jni::engine::Action]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for action in actions {
        if let bitchat_mesh_jni::engine::Action::Tx { frames_b64, .. } = action {
            for b64 in frames_b64 {
                out.push(bitchat_mesh_jni::engine::b64_decode(b64).unwrap());
            }
        }
    }
    out
}

pub fn deliver(
    engine: &mut Engine,
    frames: &[Vec<u8>],
    now: u64,
) -> Vec<bitchat_mesh_jni::engine::Action> {
    let mut all = Vec::new();
    for frame in frames {
        all.extend(engine.ingest_frame(frame, now, None));
    }
    all
}

pub fn announce_pair(a: &mut Engine, b: &mut Engine, now: u64) {
    let fa = a.build_announce(now).unwrap();
    let fb = b.build_announce(now).unwrap();
    a.ingest_frame(&fb, now, None);
    b.ingest_frame(&fa, now, None);
}

pub fn settle(
    a: &mut Engine,
    b: &mut Engine,
    now: u64,
) -> (
    Vec<bitchat_mesh_jni::engine::Action>,
    Vec<bitchat_mesh_jni::engine::Action>,
) {
    let mut a_all = Vec::new();
    let mut b_all = Vec::new();
    let mut to_b = a.take_tx_frames();
    let mut to_a = b.take_tx_frames();
    for _ in 0..24 {
        if to_a.is_empty() && to_b.is_empty() {
            break;
        }
        let b_acts = deliver(b, &to_b, now);
        let a_acts = deliver(a, &to_a, now);
        to_b = tx_frames(&a_acts);
        to_b.extend(a.take_tx_frames());
        to_a = tx_frames(&b_acts);
        to_a.extend(b.take_tx_frames());
        a_all.extend(a_acts);
        b_all.extend(b_acts);
    }
    (a_all, b_all)
}

pub fn establish_session(a: &mut Engine, b: &mut Engine, now: u64) {
    announce_pair(a, b, now);
    a.start_handshake(peer_id_of(b), now).unwrap();
    settle(a, b, now);
}

pub fn settle_handshake_only(
    a: &mut Engine,
    b: &mut Engine,
    now: u64,
) -> (Vec<Vec<u8>>, Vec<Vec<u8>>) {
    let mut held_for_a = Vec::new();
    let mut held_for_b = Vec::new();
    let mut to_b = a.take_tx_frames();
    let mut to_a = b.take_tx_frames();
    for _ in 0..16 {
        if to_a.is_empty() && to_b.is_empty() {
            break;
        }
        let b_acts = deliver(b, &to_b, now);
        let a_acts = deliver(a, &to_a, now);
        let mut next_b = a.take_tx_frames();
        let mut next_a = b.take_tx_frames();
        for frame in tx_frames(&a_acts) {
            if frame.get(1) == Some(&0x10) {
                next_b.push(frame);
            } else {
                held_for_b.push(frame);
            }
        }
        for frame in tx_frames(&b_acts) {
            if frame.get(1) == Some(&0x10) {
                next_a.push(frame);
            } else {
                held_for_a.push(frame);
            }
        }
        to_a = next_a;
        to_b = next_b;
    }
    (held_for_a, held_for_b)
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
