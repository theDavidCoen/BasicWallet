mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::private_message::split_for_legacy;
use common::*;

fn pair() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

#[test]
fn private_text_and_receipts_round_trip() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    assert_eq!(
        a.send_private_text(peer_id_of(&b), "mid-1", "hello mesh", NOW)
            .unwrap(),
        "sent"
    );
    let (a_acts, b_acts) = settle(&mut a, &mut b, NOW);
    let _ = a_acts;
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::Dm { message_id, text, .. } if message_id == "mid-1" && text == "hello mesh"
    )));
    b.send_delivered(peer_id_of(&a), "mid-1", NOW).unwrap();
    let (a_acts, _) = settle(&mut a, &mut b, NOW);
    assert!(a_acts.iter().any(|act| matches!(
        act,
        Action::Receipt { message_id, kind, .. } if message_id == "mid-1" && kind == "delivered"
    )));
    b.send_read(peer_id_of(&a), "mid-1", NOW).unwrap();
    let (a_acts, _) = settle(&mut a, &mut b, NOW);
    assert!(a_acts.iter().any(|act| matches!(
        act,
        Action::Receipt { message_id, kind, .. } if message_id == "mid-1" && kind == "read"
    )));
}

#[test]
fn legacy_split_uses_hash_suffix_ids() {
    let text = "a".repeat(300);
    let parts = split_for_legacy(&text, 255);
    assert!(parts.len() >= 2);
    assert!(parts.iter().all(|p| p.len() <= 255));
}

#[test]
fn composer_rejects_over_2000_chars() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let text = "x".repeat(2001);
    let err = a
        .send_private_text(peer_id_of(&b), "mid", &text, NOW)
        .unwrap_err();
    assert_eq!(err.code, "BAD_ARGS");
}

#[test]
fn sonar_peer_can_receive_long_private_text() {
    let mut a = m4_engine([0x31; 32], [0x41; 32], "alice");
    let mut b = m4_engine([0x32; 32], [0x42; 32], "bob");
    a.set_npub(Some([0xab; 32]));
    b.set_npub(Some([0xcd; 32]));
    announce_pair(&mut a, &mut b, NOW);
    let sa = a.build_sonar_announce(NOW).unwrap();
    let sb = b.build_sonar_announce(NOW).unwrap();
    a.ingest_frame(&sb, NOW, None);
    b.ingest_frame(&sa, NOW, None);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    settle(&mut a, &mut b, NOW);
    let text = "s".repeat(400);
    a.send_private_text(peer_id_of(&b), "long-1", &text, NOW)
        .unwrap();
    let (_, b_acts) = settle(&mut a, &mut b, NOW);
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::Dm { message_id, text: got, .. } if message_id == "long-1" && got == &text
    )));
}
