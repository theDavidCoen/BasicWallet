mod common;

use bitchat_mesh_jni::engine::Engine;
use common::*;

#[test]
fn originate_cap_is_maximum_ready_link() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    engine.set_link_mtu("small", 23).unwrap();
    engine.set_link_mtu("big", 512).unwrap();
    let (cap, ready) = engine.originate_cap();
    assert_eq!(ready, 2);
    assert_eq!(cap, 509);
}

#[test]
fn mtu23_link_does_not_fail_tx_on_ready_512() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    engine.set_link_mtu("small", 23).unwrap();
    engine.set_link_mtu("big", 512).unwrap();
    let frame = engine.build_announce(NOW).unwrap();
    assert!(frame.len() > 20);
    engine.assert_tx_fits(&frame, "big").unwrap();
    let small = engine.assert_tx_fits(&frame, "small").unwrap_err();
    assert_eq!(small.code, "FRAME_TOO_LARGE");
}

#[test]
fn no_ready_link_is_not_frame_too_large() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    let err = engine.build_public_message("hello", NOW).unwrap_err();
    assert_eq!(err.code, "NO_READY_LINK");
}

#[test]
fn frame_too_large_only_when_ready_cap_exists() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    engine.set_link_mtu("small", 23).unwrap();
    let err = engine.build_announce(NOW).unwrap_err();
    assert_eq!(err.code, "FRAME_TOO_LARGE");
}

#[test]
fn later_mtu_upgrade_raises_cap() {
    let mut engine = Engine::init([0x11; 32], [0x22; 32], "local", None).unwrap();
    engine.set_link_mtu("link", 23).unwrap();
    assert_eq!(engine.originate_cap().0, 20);
    engine.set_link_mtu("link", 512).unwrap();
    assert_eq!(engine.originate_cap().0, 509);
    engine.build_announce(NOW).unwrap();
}

#[test]
fn clear_link_drops_ready_count() {
    let mut engine = local_engine();
    engine.clear_link("link-a");
    assert_eq!(engine.originate_cap().1, 0);
}
