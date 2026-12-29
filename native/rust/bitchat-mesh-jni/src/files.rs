//! Mesh file caps, MIME allowlist, and filename sanitize.

use bitchat_protocol::file_packet::MAX_PAYLOAD_BYTES;

pub const NOISE_FILE_CAP: usize = MAX_PAYLOAD_BYTES;
pub const LEGACY_FILE_CAP: usize = 112_640;
pub const LEGACY_MAX_FRAGMENTS: u16 = 256;
/// Bitchat drop threshold. Basic emit cap for non-Basic peers stays below this.
pub const BITCHAT_MAX_FRAGMENTS: u16 = 256;
/// Rust emit cap for every production peer until a verifiable mesh/npub binding exists.
pub const NON_BASIC_EMIT_MAX_FRAGMENTS: u16 = 248;
pub const BASIC_EMIT_MAX_FRAGMENTS: u16 = 8192;
pub const V1_PAYLOAD_CEILING: usize = 65_535;
pub const PICKER_MAX_BYTES: usize = 30 * 1024 * 1024;
pub const PROOF_WAIT_MS: u64 = 3_000;
pub const CONSENT_WAIT_MS: u64 = 60_000;

/// Inbound DM / file / receipt ids. Allows a legacy `#N` split suffix.
pub fn inbound_message_id_ok(id: &str) -> bool {
    if id.is_empty()
        || id.contains('/')
        || id.contains('\\')
        || id.contains("..")
        || id.contains('\0')
    {
        return false;
    }
    let (base, suffix) = match id.rsplit_once('#') {
        Some((base, suffix)) => (base, Some(suffix)),
        None => (id, None),
    };
    if base.is_empty() || base.len() > 80 {
        return false;
    }
    if !base
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return false;
    }
    match suffix {
        None => true,
        Some(part) => {
            !part.is_empty() && part.len() <= 8 && part.chars().all(|c| c.is_ascii_digit())
        }
    }
}

pub const SEND_MIME_ALLOW: &[&str] = &[
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf",
    "text/plain",
];

pub fn sanitize_file_name(raw: &str) -> String {
    let mut name = raw.replace('\\', "/");
    if let Some(slash) = name.rfind('/') {
        name = name[slash + 1..].to_string();
    }
    name = name
        .chars()
        .filter(|c| *c >= ' ' && *c != '\u{7f}')
        .collect();
    name = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ' ' | '-'))
        .collect();
    name = name.trim().to_string();
    if name.is_empty() || name == "." || name == ".." {
        return "file.bin".into();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (name[..dot].to_string(), name[dot..].to_string()),
        _ => (name.clone(), String::new()),
    };
    let stem = if stem.len() > 64 {
        stem[..64].to_string()
    } else {
        stem
    };
    let mut full = format!("{stem}{ext}");
    if full.len() > 80 {
        full.truncate(80);
    }
    if full.is_empty() || full == "." || full == ".." {
        "file.bin".into()
    } else {
        full
    }
}

pub fn sanitize_mime(raw: &str) -> String {
    let mut mime = raw.trim().to_ascii_lowercase();
    if let Some(semi) = mime.find(';') {
        mime = mime[..semi].trim().to_string();
    }
    if mime.len() > 127 {
        mime.truncate(127);
    }
    let ok = mime
        .split_once('/')
        .map(|(a, b)| {
            !a.is_empty()
                && !b.is_empty()
                && a.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c))
                && b.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c))
        })
        .unwrap_or(false);
    if ok {
        mime
    } else {
        "application/octet-stream".into()
    }
}

pub fn mime_allowed_on_send(mime: &str) -> bool {
    SEND_MIME_ALLOW.contains(&mime)
}

pub fn is_image_mime(mime: &str) -> bool {
    matches!(mime, "image/jpeg" | "image/png" | "image/webp")
}
