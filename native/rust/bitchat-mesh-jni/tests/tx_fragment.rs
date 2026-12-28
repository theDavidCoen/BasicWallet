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

#[test]
fn three_minute_old_fragment_and_reassembled_public_are_accepted() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW - 180_000);
    let sender = Packet::decode(&original).unwrap().sender_id;
    let mid = original.len() / 2;
    let f0 = Fragment {
        fragment_id: [9; 8],
        index: 0,
        total: 2,
        original_type: 0x01,
        chunk: original[..mid].to_vec(),
    };
    let f1 = Fragment {
        fragment_id: [9; 8],
        index: 1,
        total: 2,
        original_type: 0x01,
        chunk: original[mid..].to_vec(),
    };
    let ts = NOW - 180_000;
    engine.ingest_frame(&fragment_frame(sender, &f0, 7, ts), NOW, None);
    let actions = engine.ingest_frame(&fragment_frame(sender, &f1, 7, ts), NOW, None);
    assert!(actions
        .iter()
        .any(|a| matches!(a, Action::Peer { nickname, .. } if nickname == "bob")));
}

#[test]
fn two_link_caps_share_one_fragment_train() {
    let (mut a, mut b) = (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    );
    a.set_link_mtu("link-b", 185).unwrap();
    establish_session(&mut a, &mut b, NOW);
    let path = std::env::temp_dir().join("m4-frag-train.jpg");
    std::fs::write(&path, vec![0x44; 1800]).unwrap();
    a.send_private_file(
        peer_id_of(&b),
        "frag-1",
        path.to_str().unwrap(),
        "train.jpg",
        "image/jpeg",
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.len() > 1, "file should fragment under min cap");
    let mut ids = Vec::new();
    for frame in &frames {
        assert!(frame.len() <= 182, "fragment must fit the smaller link cap");
        let packet = Packet::decode(frame).unwrap();
        assert_eq!(packet.type_, msg_type::FRAGMENT);
        let frag = Fragment::decode_payload(&packet.payload).unwrap();
        ids.push(frag.fragment_id);
    }
    assert!(ids.windows(2).all(|w| w[0] == w[1]));
    let actions = deliver(&mut b, &frames, NOW);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::File { file_name, .. } if file_name == "train.jpg"
    )));
}

#[test]
fn reassembled_three_minute_old_encrypted_is_accepted_locally() {
    let (mut a, mut b) = (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    );
    establish_session(&mut a, &mut b, NOW);
    let old = NOW - 180_000;
    a.send_private_text(peer_id_of(&b), "old-1", "aged dm", old)
        .unwrap();
    let frames = a.take_tx_frames();
    // Force fragmentation by using a tiny cap on a fresh originate path is already
    // covered; here present the directed 0x11 as fragments with a 3-minute-old stamp.
    let original = if frames.len() == 1 {
        frames[0].clone()
    } else {
        panic!("short DM should stay unfragmented at mtu 512");
    };
    let sender = Packet::decode(&original).unwrap().sender_id;
    let mid = original.len() / 2;
    let f0 = Fragment {
        fragment_id: [0x21; 8],
        index: 0,
        total: 2,
        original_type: 0x11,
        chunk: original[..mid].to_vec(),
    };
    let f1 = Fragment {
        fragment_id: [0x21; 8],
        index: 1,
        total: 2,
        original_type: 0x11,
        chunk: original[mid..].to_vec(),
    };
    b.ingest_frame(&fragment_frame(sender, &f0, 7, old), NOW, None);
    let actions = b.ingest_frame(&fragment_frame(sender, &f1, 7, old), NOW, None);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Dm { text, .. } if text == "aged dm"
    )));
}

#[test]
fn fragment_rate_allows_burst_above_non_fragment_limit() {
    let mut engine = local_engine();
    let original = peer_announce("bob", [0x33; 32], [0x44; 32], NOW);
    let sender = Packet::decode(&original).unwrap().sender_id;
    let mut accepted = 0usize;
    for i in 0..50u16 {
        let frag = Fragment {
            fragment_id: [i as u8; 8],
            index: 0,
            total: 2,
            original_type: 0x01,
            chunk: vec![1, 2, 3],
        };
        let actions = engine.ingest_frame(&fragment_frame(sender, &frag, 7, NOW), NOW, None);
        if !actions
            .iter()
            .any(|a| matches!(a, Action::Drop { reason } if reason.contains("rate")))
        {
            accepted += 1;
        }
    }
    assert!(accepted > 40, "fragment burst must exceed the 40 non-fragment burst");
}
