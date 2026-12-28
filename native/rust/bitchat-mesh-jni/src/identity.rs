//! In-memory mesh identity. Secrets enter from JS as a one-shot handoff.
//! Kotlin and Rust never generate or persist these secrets.

use bitchat_protocol::peer_id::peer_id_bytes;
use bitchat_protocol::signing::MeshSigner;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::engine::EngineResult;

/// Noise static secret plus Ed25519 signer held only in native memory.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct MeshIdentity {
    noise_secret: [u8; 32],
    #[zeroize(skip)]
    noise_public: [u8; 32],
    ed25519_seed: [u8; 32],
    #[zeroize(skip)]
    signing_public: [u8; 32],
    #[zeroize(skip)]
    peer_id: [u8; 8],
}

impl MeshIdentity {
    /// Build identity from 32-byte Noise secret and 32-byte Ed25519 seed.
    pub fn from_secrets(
        mut noise_secret: [u8; 32],
        mut ed25519_seed: [u8; 32],
    ) -> EngineResult<Self> {
        let noise_public = x25519_public(&noise_secret);
        let signer = MeshSigner::from_seed(&ed25519_seed);
        let signing_public = signer.public_key();
        let peer_id = peer_id_bytes(&noise_public);
        let identity = Self {
            noise_secret,
            noise_public,
            ed25519_seed,
            signing_public,
            peer_id,
        };
        // `[u8; 32]` is Copy, so the caller-facing parameters still hold secrets.
        noise_secret.zeroize();
        ed25519_seed.zeroize();
        Ok(identity)
    }

    pub fn noise_public(&self) -> [u8; 32] {
        self.noise_public
    }

    pub fn signing_public(&self) -> [u8; 32] {
        self.signing_public
    }

    pub fn peer_id(&self) -> [u8; 8] {
        self.peer_id
    }

    pub fn signer(&self) -> MeshSigner {
        MeshSigner::from_seed(&self.ed25519_seed)
    }

    /// Noise static secret for XX handshake. Callers must not log or persist it.
    pub fn noise_secret(&self) -> [u8; 32] {
        self.noise_secret
    }
}

fn x25519_public(secret: &[u8; 32]) -> [u8; 32] {
    let static_secret = StaticSecret::from(*secret);
    *PublicKey::from(&static_secret).as_bytes()
}
