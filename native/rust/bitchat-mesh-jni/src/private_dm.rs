//! Private mesh DM encode helpers. Receipts stay keyed by each wire id.

use bitchat_protocol::private_message::{
    encode_delivered_plaintext, encode_private_message_plaintext, encode_read_receipt_plaintext,
    split_for_legacy, PrivateMessage,
};
use bitchat_protocol::types::noise_payload;

use crate::engine::{EngineError, EngineResult};

pub const COMPOSER_MAX_CHARS: usize = 2000;
pub const LEGACY_CONTENT_BYTES: usize = 255;

pub fn count_chars(text: &str) -> usize {
    text.chars().count()
}

pub fn check_composer(text: &str) -> EngineResult<()> {
    if text.is_empty() {
        return Err(EngineError::bad_args("empty private message"));
    }
    if count_chars(text) > COMPOSER_MAX_CHARS {
        return Err(EngineError::bad_args("private message exceeds 2000 characters"));
    }
    Ok(())
}

/// Encode outbound private-message Noise plaintexts.
/// Verified Sonar uses extended TLVs. Stock peers get legacy UTF-8 splits.
pub fn encode_outbound_texts(
    message_id: &str,
    text: &str,
    peer_is_sonar: bool,
) -> EngineResult<Vec<(String, Vec<u8>)>> {
    check_composer(text)?;
    if message_id.is_empty() {
        return Err(EngineError::bad_args("empty message id"));
    }
    if peer_is_sonar {
        let msg = PrivateMessage::new(message_id, text);
        let plain = encode_private_message_plaintext(&msg, true)
            .map_err(|e| EngineError::internal(e.to_string()))?;
        return Ok(vec![(message_id.to_string(), plain)]);
    }
    let pieces = split_for_legacy(text, LEGACY_CONTENT_BYTES);
    let mut out = Vec::with_capacity(pieces.len());
    for (i, piece) in pieces.into_iter().enumerate() {
        let id = if i == 0 {
            message_id.to_string()
        } else {
            format!("{message_id}#{}", i + 1)
        };
        let msg = PrivateMessage::new(&id, piece);
        let plain = encode_private_message_plaintext(&msg, false)
            .map_err(|e| EngineError::internal(e.to_string()))?;
        out.push((id, plain));
    }
    Ok(out)
}

pub fn encode_delivered(message_id: &str) -> EngineResult<Vec<u8>> {
    encode_delivered_plaintext(message_id).map_err(|e| EngineError::internal(e.to_string()))
}

pub fn encode_read(message_id: &str) -> EngineResult<Vec<u8>> {
    encode_read_receipt_plaintext(message_id).map_err(|e| EngineError::internal(e.to_string()))
}

pub fn decode_private_message(body: &[u8]) -> EngineResult<PrivateMessage> {
    PrivateMessage::decode(body).map_err(|e| EngineError::internal(e.to_string()))
}

pub fn receipt_id(body: &[u8]) -> EngineResult<String> {
    let id = std::str::from_utf8(body).map_err(|_| EngineError::utf8())?;
    if id.is_empty() {
        return Err(EngineError::bad_args("empty receipt id"));
    }
    Ok(id.to_string())
}

pub fn is_private_file_type(t: u8) -> bool {
    t == noise_payload::PRIVATE_FILE || t == noise_payload::PRERELEASE_PRIVATE_FILE
}
