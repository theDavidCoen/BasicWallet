//! Native blocked-peer set. Fail closed until JS pushes a loaded union.

use std::collections::HashSet;

#[derive(Default)]
pub struct BlockList {
    peers: HashSet<[u8; 8]>,
    loaded: bool,
}

impl BlockList {
    pub fn new() -> Self {
        Self {
            peers: HashSet::new(),
            loaded: false,
        }
    }

    pub fn set_loaded(&mut self, loaded: bool) {
        self.loaded = loaded;
        if !loaded {
            self.peers.clear();
        }
    }

    pub fn replace(&mut self, peers: HashSet<[u8; 8]>) {
        self.peers = peers;
        self.loaded = true;
    }

    pub fn loaded(&self) -> bool {
        self.loaded
    }

    pub fn contains(&self, peer: &[u8; 8]) -> bool {
        self.peers.contains(peer)
    }

    /// Local M4 delivery is allowed only after the list is loaded and the peer is absent.
    pub fn allows_local(&self, peer: &[u8; 8]) -> bool {
        self.loaded && !self.peers.contains(peer)
    }
}
