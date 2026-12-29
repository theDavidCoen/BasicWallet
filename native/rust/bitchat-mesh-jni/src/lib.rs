//! Hand-written JNI bridge for the Basic Wallet BLE mesh engine.
//! Every export wraps the body in `catch_unwind` so a panic never unwinds
//! into the JVM.

pub mod blocklist;
pub mod engine;
pub mod files;
pub mod identity;
pub mod noise_sessions;
pub mod private_dm;

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Mutex, MutexGuard};

use jni::objects::{JByteArray, JClass, JString};
use jni::sys::{jbyteArray, jint, jstring};
use jni::JNIEnv;
use serde_json::{json, Value};
use zeroize::Zeroize;

use crate::engine::{b64_decode, b64_encode, Action, Engine, EngineError, MAX_FRAME_BYTES};

static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

fn lock_engine() -> MutexGuard<'static, Option<Engine>> {
    ENGINE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn err_json(code: &str, message: &str) -> String {
    json!({"ok": false, "code": code, "message": message}).to_string()
}

fn engine_err(e: EngineError) -> String {
    err_json(e.code, &e.message)
}

fn guarded<F>(f: F) -> String
where
    F: FnOnce() -> String,
{
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(s) => s,
        Err(_) => err_json("INTERNAL", "native panic"),
    }
}

fn with_engine<F>(f: F) -> String
where
    F: FnOnce(&mut Engine) -> Result<Value, EngineError>,
{
    guarded(|| {
        let mut guard = lock_engine();
        let Some(engine) = guard.as_mut() else {
            return engine_err(EngineError::not_init());
        };
        match f(engine) {
            Ok(v) => v.to_string(),
            Err(e) => engine_err(e),
        }
    })
}

fn jstring_to_rust(env: &mut JNIEnv, s: JString) -> Result<String, EngineError> {
    env.get_string(&s)
        .map(|j| j.into())
        .map_err(|_| EngineError::bad_args("invalid java string"))
}

fn jbytes(env: &mut JNIEnv, arr: JByteArray) -> Result<Vec<u8>, EngineError> {
    env.convert_byte_array(arr)
        .map_err(|_| EngineError::bad_args("invalid byte array"))
}

fn to_jstring(env: &mut JNIEnv, s: String) -> jstring {
    env.new_string(s)
        .map(|j| j.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

fn bytes32(v: &[u8], label: &str) -> Result<[u8; 32], EngineError> {
    if v.len() != 32 {
        return Err(EngineError::bad_args(format!("{label} must be 32 bytes")));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(v);
    Ok(out)
}

pub fn optional_nostr(v: &[u8]) -> Result<Option<[u8; 32]>, EngineError> {
    if v.is_empty() {
        return Ok(None);
    }
    // Reject bech32-looking or any non-32-byte input.
    if v.len() != 32 {
        return Err(EngineError::bad_args(
            "Nostr public key must be 32 raw bytes",
        ));
    }
    if v.starts_with(b"npub") || v.starts_with(b"nsec") {
        return Err(EngineError::bad_args("bech32 Nostr keys are not accepted"));
    }
    Ok(Some(bytes32(v, "Nostr public key")?))
}

fn actions_json(actions: Vec<Action>) -> Value {
    let items: Vec<Value> = actions.into_iter().map(action_json).collect();
    json!({"ok": true, "actions": items})
}

fn action_json(action: Action) -> Value {
    match action {
        Action::Drop { reason } => json!({"type": "drop", "reason": reason}),
        Action::Peer {
            peer_id_hex,
            nickname,
            signing_pub_hex,
            noise_pub_hex,
            badge,
            npub_hex,
            verified01,
        } => json!({
            "type": "peer",
            "peerIdHex": peer_id_hex,
            "nickname": nickname,
            "signingPubHex": signing_pub_hex,
            "noisePubHex": noise_pub_hex,
            "badge": badge,
            "npubHex": npub_hex,
            "verified01": verified01,
        }),
        Action::Public {
            peer_id_hex,
            nickname,
            text,
            timestamp_ms,
            message_key,
        } => json!({
            "type": "public",
            "peerIdHex": peer_id_hex,
            "nickname": nickname,
            "text": text,
            "timestampMs": timestamp_ms,
            "messageKey": message_key,
        }),
        Action::Relay { frame_b64, ttl } => json!({
            "type": "relay",
            "frameB64": frame_b64,
            "ttl": ttl,
        }),
        Action::Held53 => json!({"type": "held53"}),
        Action::AnnounceHint => json!({"type": "announceHint"}),
        Action::Tx {
            frames_b64,
            transfer_id,
        } => json!({
            "type": "tx",
            "framesB64": frames_b64,
            "transferId": transfer_id,
        }),
        Action::Dm {
            peer_id_hex,
            message_id,
            text,
            timestamp_ms,
        } => json!({
            "type": "dm",
            "peerIdHex": peer_id_hex,
            "messageId": message_id,
            "text": text,
            "timestampMs": timestamp_ms,
        }),
        Action::Receipt {
            peer_id_hex,
            message_id,
            kind,
        } => json!({
            "type": "receipt",
            "peerIdHex": peer_id_hex,
            "messageId": message_id,
            "kind": kind,
        }),
        Action::File {
            peer_id_hex,
            message_id,
            path,
            file_name,
            mime,
            size,
            sha256_hex,
            private_media,
        } => json!({
            "type": "file",
            "peerIdHex": peer_id_hex,
            "messageId": message_id,
            "path": path,
            "fileName": file_name,
            "mime": mime,
            "size": size,
            "sha256Hex": sha256_hex,
            "privateMedia": private_media,
        }),
        Action::Session { peer_id_hex, up } => json!({
            "type": "session",
            "peerIdHex": peer_id_hex,
            "up": up,
        }),
        Action::HandshakeDrop {
            peer_id_hex,
            reason,
        } => json!({
            "type": "handshakeDrop",
            "peerIdHex": peer_id_hex,
            "reason": reason,
        }),
        Action::Transfer {
            transfer_id,
            peer_id_hex,
            status,
            message_id,
            reason,
        } => {
            let mut value = json!({
                "type": "transfer",
                "transferId": transfer_id,
                "peerIdHex": peer_id_hex,
                "status": status,
                "messageId": message_id,
            });
            if let Some(reason) = reason {
                value["reason"] = json!(reason);
            }
            value
        }
        Action::DmEncoded {
            peer_id_hex,
            message_id,
            part_count,
        } => json!({
            "type": "dmEncoded",
            "peerIdHex": peer_id_hex,
            "messageId": message_id,
            "partCount": part_count,
        }),
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Test hook: convert a forced panic into the INTERNAL JSON error.
/// Production builds still compile the unwind boundary.
pub fn force_panic_json() -> String {
    guarded(|| panic!("forced panic"))
}

pub fn reset_engine_for_test() {
    *lock_engine() = None;
}

fn zeroize_secret_vec(buf: &mut Vec<u8>) {
    buf.zeroize();
}

fn zeroize_secret32(buf: &mut [u8; 32]) {
    buf.zeroize();
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeInit(
    mut env: JNIEnv,
    _class: JClass,
    noise_secret: JByteArray,
    ed25519_seed: JByteArray,
    nickname: JString,
    nostr_pub: JByteArray,
) -> jstring {
    let out = guarded(|| {
        let mut noise = match jbytes(&mut env, noise_secret) {
            Ok(v) => v,
            Err(e) => return engine_err(e),
        };
        let mut seed = match jbytes(&mut env, ed25519_seed) {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                return engine_err(e);
            }
        };
        let nick = match jstring_to_rust(&mut env, nickname) {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                zeroize_secret_vec(&mut seed);
                return engine_err(e);
            }
        };
        let nostr = match jbytes(&mut env, nostr_pub) {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                zeroize_secret_vec(&mut seed);
                return engine_err(e);
            }
        };
        let mut noise32 = match bytes32(&noise, "noise secret") {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                zeroize_secret_vec(&mut seed);
                return engine_err(e);
            }
        };
        let mut seed32 = match bytes32(&seed, "ed25519 seed") {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                zeroize_secret_vec(&mut seed);
                zeroize_secret32(&mut noise32);
                return engine_err(e);
            }
        };
        let nostr_opt = match optional_nostr(&nostr) {
            Ok(v) => v,
            Err(e) => {
                zeroize_secret_vec(&mut noise);
                zeroize_secret_vec(&mut seed);
                zeroize_secret32(&mut noise32);
                zeroize_secret32(&mut seed32);
                return engine_err(e);
            }
        };
        let init = Engine::init(noise32, seed32, &nick, nostr_opt);
        zeroize_secret_vec(&mut noise);
        zeroize_secret_vec(&mut seed);
        zeroize_secret32(&mut noise32);
        zeroize_secret32(&mut seed32);
        match init {
            Ok(engine) => {
                let body = json!({
                    "ok": true,
                    "peerIdHex": engine.peer_id_hex(),
                    "noisePubHex": engine.noise_pub_hex(),
                    "signingPubHex": engine.signing_pub_hex(),
                });
                *lock_engine() = Some(engine);
                body.to_string()
            }
            Err(e) => engine_err(e),
        }
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetNickname(
    mut env: JNIEnv,
    _class: JClass,
    nickname: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let nick = jstring_to_rust(&mut env, nickname)?;
        engine.set_nickname(&nick)?;
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetNpub(
    mut env: JNIEnv,
    _class: JClass,
    nostr_pub: JByteArray,
) -> jstring {
    let out = with_engine(|engine| {
        let nostr = jbytes(&mut env, nostr_pub)?;
        engine.set_npub(optional_nostr(&nostr)?);
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeShutdown(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = guarded(|| {
        // Recover a poisoned mutex so secrets still drop after a caught panic.
        *lock_engine() = None;
        json!({"ok": true}).to_string()
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeExportPublicIdentity(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        Ok(json!({
            "ok": true,
            "peerIdHex": engine.peer_id_hex(),
            "noisePubHex": engine.noise_pub_hex(),
            "signingPubHex": engine.signing_pub_hex(),
        }))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeBuildAnnounce(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let frame = engine.build_announce(now_ms())?;
        Ok(json!({
            "ok": true,
            "frameB64": b64_encode(&frame),
            "peerIdHex": engine.peer_id_hex(),
        }))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeBuildSonarAnnounce(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let frame = engine.build_sonar_announce(now_ms())?;
        Ok(json!({"ok": true, "frameB64": b64_encode(&frame)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeBuildPublicMessage(
    mut env: JNIEnv,
    _class: JClass,
    text: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let text = jstring_to_rust(&mut env, text)?;
        let frame = engine.build_public_message(&text, now_ms())?;
        Ok(json!({"ok": true, "frameB64": b64_encode(&frame)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetLinkMtu(
    mut env: JNIEnv,
    _class: JClass,
    link_id: JString,
    mtu: jint,
) -> jstring {
    let out = with_engine(|engine| {
        let id = jstring_to_rust(&mut env, link_id)?;
        let max_frame = engine.set_link_mtu(&id, mtu.max(0) as u32)?;
        Ok(json!({"ok": true, "maxFrameBytes": max_frame}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeClearLink(
    mut env: JNIEnv,
    _class: JClass,
    link_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let id = jstring_to_rust(&mut env, link_id)?;
        engine.clear_link(&id);
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeAssertTxFits(
    mut env: JNIEnv,
    _class: JClass,
    frame: JByteArray,
    link_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let bytes = jbytes(&mut env, frame)?;
        let id = jstring_to_rust(&mut env, link_id)?;
        engine.assert_tx_fits(&bytes, &id)?;
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeOriginateCap(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let (cap, ready) = engine.originate_cap();
        Ok(json!({"ok": true, "originateCapBytes": cap, "readyLinkCount": ready}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeIngestFrame(
    mut env: JNIEnv,
    _class: JClass,
    frame: JByteArray,
    now_ms_j: jni::sys::jlong,
    from_peer_hint: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let len = env
            .get_array_length(&frame)
            .map_err(|_| EngineError::bad_args("invalid byte array"))?;
        if len < 0 || (len as usize) > MAX_FRAME_BYTES {
            return Ok(actions_json(vec![Action::Drop {
                reason: "frame exceeds 512 bytes".into(),
            }]));
        }
        let bytes = jbytes(&mut env, frame)?;
        let hint = jstring_to_rust(&mut env, from_peer_hint).ok();
        let hint_ref = hint.as_deref().filter(|s| !s.is_empty());
        let actions = engine.ingest_frame(&bytes, now_ms_j.max(0) as u64, hint_ref);
        Ok(actions_json(actions))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeNoteRelaySent(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        engine.note_relay_sent();
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeTick(
    mut env: JNIEnv,
    _class: JClass,
    now_ms_j: jni::sys::jlong,
) -> jstring {
    let out = with_engine(|engine| {
        let actions = engine.tick(now_ms_j.max(0) as u64);
        Ok(actions_json(actions))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativePeerSnapshot(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let peers: Vec<Value> = engine
            .peer_snapshot()
            .into_iter()
            .map(action_json)
            .collect();
        Ok(json!({"ok": true, "peers": peers}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeTofuImport(
    mut env: JNIEnv,
    _class: JClass,
    json_pins: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let raw = jstring_to_rust(&mut env, json_pins)?;
        let parsed: Value =
            serde_json::from_str(&raw).map_err(|_| EngineError::bad_args("invalid TOFU JSON"))?;
        let arr = parsed
            .as_array()
            .ok_or_else(|| EngineError::bad_args("TOFU JSON must be an array"))?;
        let mut pins = Vec::new();
        for item in arr {
            let peer = item
                .get("peerIdHex")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EngineError::bad_args("missing peerIdHex"))?;
            let signing = item
                .get("signingPubHex")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EngineError::bad_args("missing signingPubHex"))?;
            let noise = item
                .get("noisePubHex")
                .and_then(|v| v.as_str())
                .ok_or_else(|| EngineError::bad_args("missing noisePubHex"))?;
            let peer_bytes = hex::decode(peer).map_err(|_| EngineError::bad_args("peerIdHex"))?;
            let sig_bytes =
                hex::decode(signing).map_err(|_| EngineError::bad_args("signingPubHex"))?;
            let noise_bytes =
                hex::decode(noise).map_err(|_| EngineError::bad_args("noisePubHex"))?;
            if peer_bytes.len() != 8 || sig_bytes.len() != 32 || noise_bytes.len() != 32 {
                return Err(EngineError::bad_args("TOFU pin length"));
            }
            let mut n = [0u8; 32];
            n.copy_from_slice(&noise_bytes);
            let mut p = [0u8; 8];
            p.copy_from_slice(&peer_bytes);
            let mut s = [0u8; 32];
            s.copy_from_slice(&sig_bytes);
            pins.push((p, s, n));
        }
        engine.tofu_import_noise(&pins)?;
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeTofuExport(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let pins: Vec<Value> = engine
            .tofu_export_noise()
            .into_iter()
            .map(|(peer, signing, noise)| {
                json!({
                    "peerIdHex": hex::encode(peer),
                    "signingPubHex": hex::encode(signing),
                    "noisePubHex": hex::encode(noise),
                })
            })
            .collect();
        Ok(json!({"ok": true, "pins": pins}))
    });
    to_jstring(&mut env, out)
}

fn parse_peer_id_hex(peer: &str) -> Result<[u8; 8], EngineError> {
    let bytes = hex::decode(peer).map_err(|_| EngineError::bad_args("peerIdHex"))?;
    if bytes.len() != 8 {
        return Err(EngineError::bad_args("peerIdHex must be 8 bytes"));
    }
    let mut out = [0u8; 8];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn frames_from_engine(engine: &mut Engine) -> Vec<String> {
    engine
        .take_tx_frames()
        .into_iter()
        .map(|f| b64_encode(&f))
        .collect()
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetBlockedPeers(
    mut env: JNIEnv,
    _class: JClass,
    json_ids: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let raw = jstring_to_rust(&mut env, json_ids)?;
        let parsed: Value =
            serde_json::from_str(&raw).map_err(|_| EngineError::bad_args("invalid blocked JSON"))?;
        let arr = parsed
            .as_array()
            .ok_or_else(|| EngineError::bad_args("blocked JSON must be an array"))?;
        let mut peers = Vec::new();
        for item in arr {
            let hex_id = item
                .as_str()
                .ok_or_else(|| EngineError::bad_args("blocked peer id"))?;
            peers.push(parse_peer_id_hex(hex_id)?);
        }
        engine.set_blocked_peers(&peers);
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetBlockListLoaded(
    mut env: JNIEnv,
    _class: JClass,
    loaded: jni::sys::jboolean,
) -> jstring {
    let out = with_engine(|engine| {
        engine.set_block_list_loaded(loaded != 0);
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeStartHandshake(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        engine.start_handshake(peer, now_ms())?;
        Ok(json!({"ok": true, "framesB64": frames_from_engine(engine)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSendPrivateText(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
    message_id: JString,
    text: JString,
    expected_part_count: jint,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let id = jstring_to_rust(&mut env, message_id)?;
        let body = jstring_to_rust(&mut env, text)?;
        let expected = if expected_part_count > 0 {
            Some(expected_part_count as usize)
        } else {
            None
        };
        let status = engine.send_private_text_with_count(peer, &id, &body, now_ms(), expected)?;
        let frames = frames_from_engine(engine);
        let actions: Vec<Value> = engine.take_pending_tx().into_iter().map(action_json).collect();
        Ok(json!({"ok": true, "status": status, "framesB64": frames, "actions": actions}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSendDelivered(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
    message_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let id = jstring_to_rust(&mut env, message_id)?;
        engine.send_delivered(peer, &id, now_ms())?;
        Ok(json!({"ok": true, "framesB64": frames_from_engine(engine)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSendRead(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
    message_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let id = jstring_to_rust(&mut env, message_id)?;
        engine.send_read(peer, &id, now_ms())?;
        Ok(json!({"ok": true, "framesB64": frames_from_engine(engine)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSendPrivateFile(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
    message_id: JString,
    path: JString,
    file_name: JString,
    mime: JString,
    plaintext_consent: jni::sys::jboolean,
    basic_peer: jni::sys::jboolean,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let id = jstring_to_rust(&mut env, message_id)?;
        let path = jstring_to_rust(&mut env, path)?;
        let name = jstring_to_rust(&mut env, file_name)?;
        let mime = jstring_to_rust(&mut env, mime)?;
        let transfer_id = engine.send_private_file(
            peer,
            &id,
            &path,
            &name,
            &mime,
            plaintext_consent != 0,
            basic_peer != 0,
            now_ms(),
        )?;
        let frames = frames_from_engine(engine);
        let actions: Vec<Value> = engine.take_pending_tx().into_iter().map(action_json).collect();
        Ok(json!({
            "ok": true,
            "transferId": transfer_id,
            "framesB64": frames,
            "actions": actions,
        }))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativePlanNoiseFileBudget(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
    message_id: JString,
    file_name: JString,
    mime: JString,
    content_len: jint,
    basic_peer: jni::sys::jboolean,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let id = jstring_to_rust(&mut env, message_id)?;
        let name = jstring_to_rust(&mut env, file_name)?;
        let mime = jstring_to_rust(&mut env, mime)?;
        let len = if content_len < 0 { 0 } else { content_len as usize };
        let plan = engine.plan_noise_file_fragments(
            peer,
            &name,
            &mime,
            len,
            &id,
            basic_peer != 0,
            now_ms(),
        )?;
        Ok(json!({
            "ok": true,
            "fragments": plan.fragments,
            "chunk": plan.chunk,
            "minReadyCap": plan.min_ready_cap,
            "maxContentBytes": plan.max_content_bytes,
            "emitMax": plan.emit_max,
            "include05": plan.include_0x05,
            "minMtu": plan.min_mtu,
        }))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeDropSessions(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let out = with_engine(|engine| {
        let actions = engine.drop_sessions();
        Ok(actions_json(actions))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeResetPeerSession(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let actions = engine.reset_peer_session(peer);
        Ok(actions_json(actions))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeProveCaps(
    mut env: JNIEnv,
    _class: JClass,
    peer_id_hex: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let peer = parse_peer_id_hex(&jstring_to_rust(&mut env, peer_id_hex)?)?;
        let (media, receipts) = engine.prove_caps(peer);
        Ok(json!({
            "ok": true,
            "privateMedia": media,
            "privateMediaReceipts": receipts,
        }))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeConfirmLegacyFile(
    mut env: JNIEnv,
    _class: JClass,
    transfer_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let id = jstring_to_rust(&mut env, transfer_id)?;
        engine.confirm_legacy_file(&id, now_ms())?;
        Ok(json!({"ok": true, "framesB64": frames_from_engine(engine)}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeCancelLegacyFile(
    mut env: JNIEnv,
    _class: JClass,
    transfer_id: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let id = jstring_to_rust(&mut env, transfer_id)?;
        let actions = engine.cancel_legacy_file(&id, now_ms())?;
        Ok(actions_json(actions))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetCacheInbox(
    mut env: JNIEnv,
    _class: JClass,
    path: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let p = jstring_to_rust(&mut env, path)?;
        engine.set_cache_inbox(std::path::PathBuf::from(p));
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[no_mangle]
pub extern "system" fn Java_app_basic_wallet_BitchatMeshNative_nativeSetMediaRoot(
    mut env: JNIEnv,
    _class: JClass,
    path: JString,
) -> jstring {
    let out = with_engine(|engine| {
        let p = jstring_to_rust(&mut env, path)?;
        engine.set_media_root(std::path::PathBuf::from(p));
        Ok(json!({"ok": true}))
    });
    to_jstring(&mut env, out)
}

#[cfg(test)]
mod action_json_tests {
    use super::*;

    #[test]
    fn transfer_reason_is_serialized_when_present() {
        let with_reason = action_json(Action::Transfer {
            transfer_id: "t1".into(),
            peer_id_hex: "0011223344556677".into(),
            status: "failed".into(),
            message_id: "file-1".into(),
            reason: Some("FRAGMENT_BUDGET".into()),
        });
        assert_eq!(with_reason["reason"], "FRAGMENT_BUDGET");
        let without = action_json(Action::Transfer {
            transfer_id: "t1".into(),
            peer_id_hex: "0011223344556677".into(),
            status: "sent".into(),
            message_id: "file-1".into(),
            reason: None,
        });
        assert!(without.get("reason").is_none());
    }
}

// Silence unused import warnings if decode helper is only used by tests.
#[allow(dead_code)]
fn _keep_b64_decode(s: &str) -> Result<Vec<u8>, EngineError> {
    b64_decode(s)
}

// Keep jbyteArray in scope for potential raw helpers.
#[allow(dead_code)]
fn _keep_jbyte_array(_: jbyteArray) {}
