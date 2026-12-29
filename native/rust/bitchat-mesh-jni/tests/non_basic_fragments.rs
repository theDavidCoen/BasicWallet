mod common;

use bitchat_mesh_jni::engine::Action;
use bitchat_protocol::Packet;
use common::*;

fn pair() -> (bitchat_mesh_jni::engine::Engine, bitchat_mesh_jni::engine::Engine) {
    (
        m4_engine([0x31; 32], [0x41; 32], "alice"),
        m4_engine([0x32; 32], [0x42; 32], "bob"),
    )
}

fn incompressible(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i % 251) as u8).collect()
}

fn fragment_total(frames: &[Vec<u8>]) -> (usize, u16) {
    let mut total = 0u16;
    let mut n = 0usize;
    for frame in frames {
        let packet = Packet::decode(frame).unwrap();
        if packet.type_ != 0x20 {
            continue;
        }
        let frag = bitchat_protocol::fragment::Fragment::decode_payload(&packet.payload).unwrap();
        total = frag.total;
        n += 1;
    }
    if n == 0 {
        (frames.len(), frames.len() as u16)
    } else {
        (n, total)
    }
}

#[test]
fn non_basic_303k_noise_file_is_not_emitted() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let big = incompressible(303_000);
    let path = write_media_file(&a, "1000114096.jpg", &big);
    let plan = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "1000114096.jpg",
            "image/jpeg",
            303_000,
            "file-303k",
            false,
            NOW,
        )
        .unwrap();
    assert!(plan.fragments > 248, "live plan should exceed the non-Basic cap, got {}", plan.fragments);
    a.send_private_file(
        peer_id_of(&b),
        "file-303k",
        path.to_str().unwrap(),
        "1000114096.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.is_empty(), "over-budget non-Basic file must not emit data fragments");
    let actions = a.tick(NOW);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Transfer { status, reason, .. }
            if status == "failed" && reason.as_deref() == Some("FRAGMENT_BUDGET")
    )));
}

#[test]
fn non_basic_in_limit_file_is_emitted_unchanged() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let bytes = incompressible(8_000);
    let path = write_media_file(&a, "small.jpg", &bytes);
    let plan = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "small.jpg",
            "image/jpeg",
            bytes.len(),
            "file-small",
            false,
            NOW,
        )
        .unwrap();
    assert!(plan.fragments <= 248);
    a.send_private_file(
        peer_id_of(&b),
        "file-small",
        path.to_str().unwrap(),
        "small.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    let (n, total) = fragment_total(&frames);
    assert_eq!(n as u16, total);
    assert_eq!(n, plan.fragments);
    let mut b_acts = deliver(&mut b, &frames, NOW);
    let (_, settled) = settle(&mut a, &mut b, NOW);
    b_acts.extend(settled);
    assert!(b_acts.iter().any(|act| matches!(
        act,
        Action::File { size, private_media, .. } if *size == 8_000 && *private_media
    )));
}

#[test]
fn basic_peer_seam_still_emits_one_mib() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let path = write_media_file(&a, "full.jpg", &vec![0x33; 1_048_576]);
    a.send_private_file(
        peer_id_of(&b),
        "file-1m-seam",
        path.to_str().unwrap(),
        "full.jpg",
        "image/jpeg",
        false,
        true,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.len() > 256, "Basic seam keeps the 1 MiB / 8192 path");
}

#[test]
fn file_over_one_mib_still_file_cap() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let path = write_media_file(&a, "over.bin", &vec![0x11; 1_048_577]);
    let err = a
        .send_private_file(
            peer_id_of(&b),
            "file-over",
            path.to_str().unwrap(),
            "over.bin",
            "application/pdf",
            false,
            false,
            NOW,
        )
        .unwrap_err();
    assert_eq!(err.code, "FILE_CAP");
}

#[test]
fn plan_image_over_one_mib_is_file_cap() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let err = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "gallery.jpg",
            "image/jpeg",
            2_000_000,
            "file-2m",
            false,
            NOW,
        )
        .unwrap_err();
    assert_eq!(err.code, "FILE_CAP");
}

#[test]
fn mtu_185_lowers_budget_versus_512() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let plan_512 = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "pic.jpg",
            "image/jpeg",
            40_000,
            "file-mtu",
            false,
            NOW,
        )
        .unwrap();
    a.set_link_mtu("link-b", 185).unwrap();
    let plan_185 = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "pic.jpg",
            "image/jpeg",
            40_000,
            "file-mtu",
            false,
            NOW,
        )
        .unwrap();
    assert!(plan_185.max_content_bytes < plan_512.max_content_bytes);
    assert!(plan_185.fragments > plan_512.fragments);
}

#[test]
fn planner_and_emit_agree_on_sanitized_name_mime_and_0x05() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let dirty_name = "pic<>.jpg";
    let plan = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            dirty_name,
            "IMAGE/JPEG",
            1200,
            "file-san",
            false,
            NOW,
        )
        .unwrap();
    let path = write_media_file(&a, "san.jpg", &incompressible(1200));
    a.send_private_file(
        peer_id_of(&b),
        "file-san",
        path.to_str().unwrap(),
        dirty_name,
        "IMAGE/JPEG",
        false,
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    let (n, total) = fragment_total(&frames);
    assert_eq!(n as u16, total);
    assert_eq!(n, plan.fragments);
}

#[test]
fn mtu_drop_after_fit_fails_fragment_budget() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let plan_512 = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "fit.jpg",
            "image/jpeg",
            1,
            "file-fit",
            false,
            NOW,
        )
        .unwrap();
    let fit_len = plan_512.max_content_bytes;
    assert!(fit_len > 0);
    a.set_link_mtu("link-b", 185).unwrap();
    let plan_185 = a
        .plan_noise_file_fragments(
            peer_id_of(&b),
            "fit.jpg",
            "image/jpeg",
            fit_len,
            "file-fit",
            false,
            NOW,
        )
        .unwrap();
    if plan_185.fragments <= 248 {
        return;
    }
    let path = write_media_file(&a, "fit.jpg", &incompressible(fit_len));
    a.send_private_file(
        peer_id_of(&b),
        "file-fit",
        path.to_str().unwrap(),
        "fit.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let frames = a.take_tx_frames();
    assert!(frames.is_empty());
    let actions = a.tick(NOW);
    assert!(actions.iter().any(|act| matches!(
        act,
        Action::Transfer { status, reason, .. }
            if status == "failed" && reason.as_deref() == Some("FRAGMENT_BUDGET")
    )));
}

#[test]
fn take_pending_tx_drains_fragment_budget_so_tick_does_not_repeat() {
    let (mut a, mut b) = pair();
    establish_session(&mut a, &mut b, NOW);
    let path = write_media_file(&a, "drain.jpg", &incompressible(303_000));
    a.send_private_file(
        peer_id_of(&b),
        "file-drain",
        path.to_str().unwrap(),
        "drain.jpg",
        "image/jpeg",
        false,
        false,
        NOW,
    )
    .unwrap();
    let _ = a.take_tx_frames();
    let first = a.tick(NOW);
    assert!(first.iter().any(|act| matches!(
        act,
        Action::Transfer { reason, .. } if reason.as_deref() == Some("FRAGMENT_BUDGET")
    )));
    let tick = a.tick(NOW + 10);
    assert!(tick.iter().all(|act| !matches!(
        act,
        Action::Transfer { message_id, .. } if message_id == "file-drain"
    )));
}
