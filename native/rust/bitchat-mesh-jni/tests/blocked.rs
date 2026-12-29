mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::packet::{handshake_packet, PaddingPolicy};
use common::*;

#[test]
fn blocked_peer_drops_local_handshake_and_still_relays() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let mut remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    announce_pair(&mut local, &mut remote, NOW);
    local.set_blocked_peers(&[peer_id_of(&remote)]);
    remote.start_handshake(peer_id_of(&local), NOW).unwrap();
    let frames = remote.take_tx_frames();
    let actions = deliver(&mut local, &frames, NOW);
    assert!(!local.session_up(peer_id_of(&remote)));
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { .. })));
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn unloaded_block_list_fail_closes_local_delivery_and_relays() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    local.set_block_list_loaded(false);
    let remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    let packet = handshake_packet(
        remote.peer_id_bytes(),
        local.peer_id_bytes(),
        7,
        NOW,
        vec![0u8; 32],
    );
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Drop { .. })));
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn missing_pin_handshake_relays() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let remote = m4_engine([0x33; 32], [0x44; 32], "remote");
    let packet = handshake_packet(
        remote.peer_id_bytes(),
        local.peer_id_bytes(),
        7,
        NOW,
        vec![1u8; 32],
    );
    let frame = packet.encode_with(PaddingPolicy::NoiseOnly).unwrap();
    let actions = local.ingest_frame(&frame, NOW, None);
    assert!(actions.iter().any(|a| matches!(a, Action::Relay { .. })));
}

#[test]
fn session_table_full_of_in_flight_refuses_new_handshake() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let mut remotes = Vec::new();
    for i in 0..32u8 {
        let mut remote = m4_engine([0x40 + i; 32], [0x80 + i; 32], &format!("p{i}"));
        announce_pair(&mut local, &mut remote, NOW);
        local.start_handshake(peer_id_of(&remote), NOW).unwrap();
        let _held = settle_handshake_only(&mut local, &mut remote, NOW);
        assert!(local.session_up(peer_id_of(&remote)));
        let path = write_media_file(&local, &format!("pin-{i}.bin"), &[1, 2, 3, 4]);
        local
            .send_private_file(
                peer_id_of(&remote),
                &format!("pin-{i}"),
                path.to_str().unwrap(),
                "pin.bin",
                "image/jpeg",
                false,
                false,
                NOW,
            )
            .unwrap();
        remotes.push(remote);
    }
    assert_eq!(local.session_count(), 32);
    let mut extra = m4_engine([0x70; 32], [0x71; 32], "extra");
    announce_pair(&mut local, &mut extra, NOW);
    let err = local.start_handshake(peer_id_of(&extra), NOW);
    assert!(err.is_err(), "full in-flight session table must refuse a new handshake");
    assert!(!local.handshake_pending(peer_id_of(&extra)));
    let _ = remotes;
}

#[test]
fn handshake_cap_refuses_seventeenth_incomplete_handshake() {
    let mut local = m4_engine([0x11; 32], [0x22; 32], "local");
    let mut remotes = Vec::new();
    for i in 0..16u8 {
        let mut remote = m4_engine([0xa0 + i; 32], [0xb0 + i; 32], &format!("h{i}"));
        announce_pair(&mut local, &mut remote, NOW);
        remotes.push(remote);
    }
    for remote in remotes.iter_mut() {
        local.start_handshake(peer_id_of(remote), NOW).unwrap();
    }
    let mut extra = m4_engine([0x70; 32], [0x71; 32], "extra");
    announce_pair(&mut local, &mut extra, NOW);
    let err = local.start_handshake(peer_id_of(&extra), NOW);
    assert!(err.is_err(), "handshake cap must refuse a 17th incomplete handshake");
}
