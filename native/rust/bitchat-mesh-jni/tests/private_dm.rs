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
fn spoofed_no_session_encrypted_dm_keeps_responder_handshake() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    let m1 = a.take_tx_frames();
    let b_m1 = deliver(&mut b, &m1, NOW);
    let mut m2 = tx_frames(&b_m1);
    m2.extend(b.take_tx_frames());
    let a_m2 = deliver(&mut a, &m2, NOW);
    let mut m3_and_state = tx_frames(&a_m2);
    m3_and_state.extend(a.take_tx_frames());
    assert!(a.session_up(peer_id_of(&b)));
    assert!(!b.session_up(peer_id_of(&a)));
    assert!(b.handshake_pending(peer_id_of(&a)));

    a.send_private_text(peer_id_of(&b), "lost-m3", "Hi", NOW)
        .unwrap();
    let dm = a.take_tx_frames();
    let first = deliver(&mut b, &dm, NOW);
    assert!(first
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason == "no session")));

    a.send_private_text(peer_id_of(&b), "lost-m3b", "Hi", NOW)
        .unwrap();
    let dm2 = a.take_tx_frames();
    let second = deliver(&mut b, &dm2, NOW);
    assert!(second
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason == "no session")));
    assert!(
        b.handshake_pending(peer_id_of(&a)),
        "unauthenticated 0x11 packets must not clear an in-progress responder handshake"
    );

    let b_m3 = deliver(&mut b, &m3_and_state, NOW);
    let _ = b_m3;
    settle(&mut a, &mut b, NOW);
    assert!(b.session_up(peer_id_of(&a)));

    a.reset_peer_session(peer_id_of(&b));
    assert!(!a.session_up(peer_id_of(&b)));
}

#[test]
fn spoofed_no_session_encrypted_dm_keeps_proven_state() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    assert!(b.session_up(peer_id_of(&a)));
    assert_eq!(b.prove_caps(peer_id_of(&a)), (true, true));
    b.forget_session_keep_proven_for_test(peer_id_of(&a));
    assert!(!b.session_up(peer_id_of(&a)));
    assert_eq!(b.prove_caps(peer_id_of(&a)), (true, true));

    a.send_private_text(peer_id_of(&b), "spoof-1", "Hi", NOW)
        .unwrap();
    let first = deliver(&mut b, &a.take_tx_frames(), NOW);
    assert!(first
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason == "no session")));
    a.send_private_text(peer_id_of(&b), "spoof-2", "Hi", NOW)
        .unwrap();
    let second = deliver(&mut b, &a.take_tx_frames(), NOW);
    assert!(second
        .iter()
        .any(|act| matches!(act, Action::Drop { reason } if reason == "no session")));
    assert_eq!(
        b.prove_caps(peer_id_of(&a)),
        (true, true),
        "unauthenticated 0x11 packets must not clear proven state"
    );

    b.reset_peer_session(peer_id_of(&a));
    assert_eq!(b.prove_caps(peer_id_of(&a)), (false, false));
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
fn send_before_handshake_queues_and_delivers_after_session() {
    let (mut a, mut b) = pair();
    announce_pair(&mut a, &mut b, NOW);
    assert_eq!(
        a.send_private_text(peer_id_of(&b), "queued-1", "Hi", NOW)
            .unwrap(),
        "pending"
    );
    assert!(a.handshake_pending(peer_id_of(&b)));
    let queued_frames = a.take_tx_frames();
    assert!(
        queued_frames.iter().any(|frame| frame.get(1) == Some(&0x10)),
        "handshake m1 must be transmitted while the DM is queued"
    );
    assert!(
        queued_frames.iter().all(|frame| frame.get(1) != Some(&0x11)),
        "queued DM must not be encrypted before the Noise session exists"
    );
    let b_m1 = deliver(&mut b, &queued_frames, NOW);
    let mut to_a = tx_frames(&b_m1);
    to_a.extend(b.take_tx_frames());
    let a_m2 = deliver(&mut a, &to_a, NOW);
    let mut to_b = tx_frames(&a_m2);
    to_b.extend(a.take_tx_frames());
    let b_m3 = deliver(&mut b, &to_b, NOW);
    let (a_acts, mut b_acts) = settle(&mut a, &mut b, NOW);
    b_acts.extend(b_m3);
    let _ = a_acts;
    assert!(a.session_up(peer_id_of(&b)));
    assert!(b.session_up(peer_id_of(&a)));
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::Dm { message_id, text, .. } if message_id == "queued-1" && text == "Hi"
    )));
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
