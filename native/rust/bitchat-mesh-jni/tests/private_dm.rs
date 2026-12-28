mod common;

use bitchat_mesh_jni::engine::{Action, PEER_EXPIRY_MS};
use bitchat_protocol::private_message::split_for_legacy;
use common::*;

fn dm_encoded_part_count(actions: &[Action], message_id: &str) -> Option<usize> {
    actions.iter().find_map(|act| match act {
        Action::DmEncoded {
            message_id: id,
            part_count,
            ..
        } if id == message_id => Some(*part_count),
        _ => None,
    })
}

fn drain_encoded(engine: &mut bitchat_mesh_jni::engine::Engine, now: u64) -> Vec<Action> {
    engine.tick(now)
}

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

#[test]
fn queued_long_dm_encodes_extended_when_sonar_arrives_before_session() {
    let mut a = m4_engine([0x31; 32], [0x41; 32], "alice");
    let mut b = m4_engine([0x32; 32], [0x42; 32], "bob");
    a.set_npub(Some([0xab; 32]));
    b.set_npub(Some([0xcd; 32]));
    announce_pair(&mut a, &mut b, NOW);
    let text = "q".repeat(400);
    assert_eq!(
        a.send_private_text(peer_id_of(&b), "queued-long", &text, NOW)
            .unwrap(),
        "pending"
    );
    let mut to_b = a.take_tx_frames();
    let sb = b.build_sonar_announce(NOW).unwrap();
    let sonar_acts = a.ingest_frame(&sb, NOW, None);
    to_b.extend(tx_frames(&sonar_acts));
    to_b.extend(a.take_tx_frames());
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    to_b.extend(a.take_tx_frames());
    let mut to_a = Vec::new();
    let mut a_acts = sonar_acts;
    let mut b_acts = Vec::new();
    for _ in 0..24 {
        if to_a.is_empty() && to_b.is_empty() {
            break;
        }
        let b_step = deliver(&mut b, &to_b, NOW);
        let a_step = deliver(&mut a, &to_a, NOW);
        to_b = tx_frames(&a_step);
        to_b.extend(a.take_tx_frames());
        to_a = tx_frames(&b_step);
        to_a.extend(b.take_tx_frames());
        a_acts.extend(a_step);
        b_acts.extend(b_step);
    }
    let mut encoded = a_acts;
    encoded.extend(drain_encoded(&mut a, NOW));
    assert_eq!(
        dm_encoded_part_count(&encoded, "queued-long"),
        Some(1),
        "verified 0x53 before session must encode one extended DM"
    );
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::Dm { message_id, text: got, .. } if message_id == "queued-long" && got == &text
    )));
}

#[test]
fn queued_long_dm_encodes_legacy_split_when_peer_expires_before_session() {
    let mut a = m4_engine([0x31; 32], [0x41; 32], "alice");
    let mut b = m4_engine([0x32; 32], [0x42; 32], "bob");
    a.set_npub(Some([0xab; 32]));
    b.set_npub(Some([0xcd; 32]));
    announce_pair(&mut a, &mut b, NOW);
    let sa = a.build_sonar_announce(NOW).unwrap();
    let sb = b.build_sonar_announce(NOW).unwrap();
    a.ingest_frame(&sb, NOW, None);
    b.ingest_frame(&sa, NOW, None);
    let text = "e".repeat(400);
    assert_eq!(
        a.send_private_text(peer_id_of(&b), "expired-long", &text, NOW)
            .unwrap(),
        "pending"
    );
    let later = NOW + PEER_EXPIRY_MS + 1;
    let _ = a.tick(later);
    a.start_handshake(peer_id_of(&b), later).unwrap();
    let (a_acts, _) = settle(&mut a, &mut b, later);
    let mut encoded = a_acts;
    encoded.extend(drain_encoded(&mut a, later));
    let parts = split_for_legacy(&text, 255).len();
    assert!(parts > 1);
    assert_eq!(
        dm_encoded_part_count(&encoded, "expired-long"),
        Some(parts),
        "expired native peer must encode a legacy split and report that part count"
    );
}

#[test]
fn retry_keeps_locked_encoding_after_peer_state_changes() {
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
    let text = "r".repeat(400);
    a.send_private_text(peer_id_of(&b), "locked-1", &text, NOW)
        .unwrap();
    let first = drain_encoded(&mut a, NOW);
    assert_eq!(dm_encoded_part_count(&first, "locked-1"), Some(1));
    let later = NOW + PEER_EXPIRY_MS + 1;
    let _ = a.tick(later);
    a.send_private_text(peer_id_of(&b), "locked-1", &text, later)
        .unwrap();
    let retry = drain_encoded(&mut a, later);
    assert_eq!(
        dm_encoded_part_count(&retry, "locked-1"),
        Some(1),
        "retry must reuse the encoding locked on the first send"
    );
}

#[test]
fn retry_keeps_legacy_split_after_sonar_arrives() {
    let mut a = m4_engine([0x31; 32], [0x41; 32], "alice");
    let mut b = m4_engine([0x32; 32], [0x42; 32], "bob");
    a.set_npub(Some([0xab; 32]));
    b.set_npub(Some([0xcd; 32]));
    announce_pair(&mut a, &mut b, NOW);
    a.start_handshake(peer_id_of(&b), NOW).unwrap();
    settle(&mut a, &mut b, NOW);
    let text = "l".repeat(400);
    let parts = split_for_legacy(&text, 255).len();
    assert!(parts > 1);
    a.send_private_text(peer_id_of(&b), "locked-legacy", &text, NOW)
        .unwrap();
    let first = drain_encoded(&mut a, NOW);
    assert_eq!(dm_encoded_part_count(&first, "locked-legacy"), Some(parts));
    let sb = b.build_sonar_announce(NOW).unwrap();
    a.ingest_frame(&sb, NOW, None);
    a.send_private_text_with_count(peer_id_of(&b), "locked-legacy", &text, NOW, Some(parts))
        .unwrap();
    let retry = drain_encoded(&mut a, NOW);
    assert_eq!(
        dm_encoded_part_count(&retry, "locked-legacy"),
        Some(parts),
        "retry must keep the legacy split after the peer later verifies as sonar"
    );
}

#[test]
fn retry_expected_part_count_survives_cleared_native_lock() {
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
    let text = "p".repeat(400);
    a.send_private_text(peer_id_of(&b), "locked-restart", &text, NOW)
        .unwrap();
    let first = drain_encoded(&mut a, NOW);
    assert_eq!(dm_encoded_part_count(&first, "locked-restart"), Some(1));
    a.drop_sessions();
    let later = NOW + PEER_EXPIRY_MS + 1;
    let _ = a.tick(later);
    a.start_handshake(peer_id_of(&b), later).unwrap();
    settle(&mut a, &mut b, later);
    a.send_private_text_with_count(
        peer_id_of(&b),
        "locked-restart",
        &text,
        later,
        Some(1),
    )
    .unwrap();
    let retry = drain_encoded(&mut a, later);
    assert_eq!(
        dm_encoded_part_count(&retry, "locked-restart"),
        Some(1),
        "JS expected part count must restore the extended encoding after native lock loss"
    );
}

fn assert_private_text_round_trip(text: &str, message_id: &str) {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    assert_eq!(
        a.send_private_text(peer_id_of(&b), message_id, text, NOW)
            .unwrap(),
        "sent"
    );
    let (_a_acts, b_acts) = settle(&mut a, &mut b, NOW);
    let got = b_acts.iter().find_map(|act| match act {
        Action::Dm {
            message_id: id,
            text,
            ..
        } if id == message_id => Some(text.clone()),
        _ => None,
    });
    assert_eq!(
        got.as_deref(),
        Some(text),
        "private DM must keep every character of {text:?}"
    );
}

#[test]
fn private_text_keeps_short_ascii_utf8_and_pay_json() {
    assert_private_text_round_trip("a", "mid-a");
    assert_private_text_round_trip("hi", "mid-hi");
    assert_private_text_round_trip("Qwer", "mid-qwer");
    assert_private_text_round_trip("qwerty", "mid-qwerty");
    assert_private_text_round_trip("ciao 👋", "mid-emoji");
    assert_private_text_round_trip(
        r#"{"v":1,"type":"basic.wallet.chat.pay_request","requestId":"req-1","amountSats":21,"asset":"btc","expiresAt":1,"sentAt":1}"#,
        "mid-pay",
    );
}
