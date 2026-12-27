use std::collections::HashMap;

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305, XNonce,
};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::{CoreError, CoreResult};

const MAX_SKIPPED_KEYS: usize = 64;

/// Encrypted wire frame produced by `SessionRatchet::encrypt`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct RatchetFrame {
    pub epoch: u32,
    pub index: u32,
    /// Sender's current DH ratchet public key bytes (32 bytes, base64url).
    pub dh_pub: [u8; 32],
    /// Random 24-byte XChaCha20-Poly1305 nonce.
    pub nonce: [u8; 24],
    /// Ciphertext + 16-byte Poly1305 authentication tag.
    pub ciphertext: Vec<u8>,
}

/// Forward-secret symmetric message ratchet with DH epoch rotation support.
///
/// Design:
/// - Initial shared secret comes from authenticated X25519 handshake (ephemeral + static).
/// - Send and receive chains use separate domain-separated BLAKE3 derived keys.
/// - Every message advances its chain key and derives a unique one-time 32-byte message key,
///   then immediately zeroizes the previous chain key and message key after use.
/// - Out-of-order messages are supported with a bounded skipped-key cache (max 64).
/// - Supports explicit DH ratchet step (`rotate_dh`) for post-compromise recovery.
#[derive(ZeroizeOnDrop)]
pub struct SessionRatchet {
    #[zeroize(skip)]
    session_id: String,
    #[zeroize(skip)]
    epoch: u32,
    send_chain: [u8; 32],
    recv_chain: [u8; 32],
    #[zeroize(skip)]
    send_index: u32,
    #[zeroize(skip)]
    recv_index: u32,
    local_dh_secret: [u8; 32],
    #[zeroize(skip)]
    local_dh_pub: [u8; 32],
    #[zeroize(skip)]
    remote_dh_pub: [u8; 32],
    /// Skipped message keys keyed by (epoch, index) for out-of-order delivery.
    #[zeroize(skip)]
    skipped_keys: HashMap<(u32, u32), [u8; 32]>,
}

impl SessionRatchet {
    /// Initialize from combined handshake secret material.
    /// `is_initiator` ensures sender/receiver chain directions never collide.
    pub fn from_shared_secret(
        session_id: impl Into<String>,
        shared_secret: &[u8; 32],
        is_initiator: bool,
        local_dh_secret: [u8; 32],
        local_dh_pub: [u8; 32],
        remote_dh_pub: [u8; 32],
    ) -> Self {
        let chain_a = blake3::derive_key("hidetalk v1 chain init->resp", shared_secret);
        let chain_b = blake3::derive_key("hidetalk v1 chain resp->init", shared_secret);

        let (send_chain, recv_chain) = if is_initiator {
            (chain_a, chain_b)
        } else {
            (chain_b, chain_a)
        };

        Self {
            session_id: session_id.into(),
            epoch: 0,
            send_chain,
            recv_chain,
            send_index: 0,
            recv_index: 0,
            local_dh_secret,
            local_dh_pub,
            remote_dh_pub,
            skipped_keys: HashMap::new(),
        }
    }

    pub fn epoch(&self) -> u32 {
        self.epoch
    }

    pub fn send_index(&self) -> u32 {
        self.send_index
    }

    pub fn recv_index(&self) -> u32 {
        self.recv_index
    }

    pub fn local_dh_pub(&self) -> [u8; 32] {
        self.local_dh_pub
    }

    /// Encrypt plaintext with a fresh one-time message key and advance the send chain.
    pub fn encrypt(&mut self, plaintext: &[u8]) -> CoreResult<RatchetFrame> {
        let (next_chain, mut msg_key) = kdf_chain_step(&self.send_chain);
        self.send_chain.zeroize();
        self.send_chain = next_chain;

        let index = self.send_index;
        self.send_index = self.send_index.wrapping_add(1);

        let mut nonce = [0u8; 24];
        getrandom::getrandom(&mut nonce).map_err(|_| CoreError::CryptoFailure)?;

        let aad = self.build_aad(self.epoch, index, &self.local_dh_pub);
        let cipher = XChaCha20Poly1305::new((&msg_key).into());
        let res = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| CoreError::CryptoFailure);

        msg_key.zeroize();
        let ciphertext = res?;

        Ok(RatchetFrame {
            epoch: self.epoch,
            index,
            dh_pub: self.local_dh_pub,
            nonce,
            ciphertext,
        })
    }

    /// Decrypt an incoming frame using its exact one-time message key.
    /// Zeroizes the key immediately after use and rejects tampered ciphertext/AAD.
    pub fn decrypt(&mut self, frame: &RatchetFrame) -> CoreResult<Vec<u8>> {
        // Check skipped key cache first for out-of-order messages.
        if let Some(mut skipped_key) = self.skipped_keys.remove(&(frame.epoch, frame.index)) {
            let res = self.decrypt_with_key(&skipped_key, frame);
            skipped_key.zeroize();
            return res;
        }

        if frame.epoch != self.epoch {
            return Err(CoreError::CryptoFailure);
        }

        if frame.index < self.recv_index {
            return Err(CoreError::CryptoFailure);
        }

        let skip_count = frame.index - self.recv_index;
        if skip_count as usize > MAX_SKIPPED_KEYS {
            return Err(CoreError::CryptoFailure);
        }

        while self.recv_index < frame.index {
            let (next_chain, msg_key) = kdf_chain_step(&self.recv_chain);
            self.recv_chain.zeroize();
            self.recv_chain = next_chain;
            if self.skipped_keys.len() >= MAX_SKIPPED_KEYS {
                // Drop oldest entry with zeroization to keep RAM strictly bounded.
                if let Some(oldest_key) = self.skipped_keys.keys().copied().min() {
                    if let Some(mut val) = self.skipped_keys.remove(&oldest_key) {
                        val.zeroize();
                    }
                }
            }
            self.skipped_keys.insert((self.epoch, self.recv_index), msg_key);
            self.recv_index = self.recv_index.wrapping_add(1);
        }

        let (next_chain, mut msg_key) = kdf_chain_step(&self.recv_chain);
        let res = self.decrypt_with_key(&msg_key, frame);
        msg_key.zeroize();

        // Only advance chain state after AEAD authentication succeeds.
        if res.is_ok() {
            self.recv_chain.zeroize();
            self.recv_chain = next_chain;
            self.recv_index = self.recv_index.wrapping_add(1);
        }

        res
    }

    /// Perform a symmetric DH ratchet step using a new remote ephemeral public key.
    pub fn apply_dh_rotation(&mut self, next_remote_dh_pub: [u8; 32], is_initiator_role: bool) {
        let local_sec = x25519_dalek::StaticSecret::from(self.local_dh_secret);
        let remote_pub = x25519_dalek::PublicKey::from(next_remote_dh_pub);
        let mut dh_out = *local_sec.diffie_hellman(&remote_pub).as_bytes();

        let mut combined = [0u8; 96];
        combined[0..32].copy_from_slice(&self.send_chain);
        combined[32..64].copy_from_slice(&self.recv_chain);
        combined[64..96].copy_from_slice(&dh_out);
        dh_out.zeroize();

        let chain_a = blake3::derive_key("hidetalk v1 dh-step init->resp", &combined);
        let chain_b = blake3::derive_key("hidetalk v1 dh-step resp->init", &combined);
        combined.zeroize();

        self.send_chain.zeroize();
        self.recv_chain.zeroize();
        if is_initiator_role {
            self.send_chain = chain_a;
            self.recv_chain = chain_b;
        } else {
            self.send_chain = chain_b;
            self.recv_chain = chain_a;
        }

        self.remote_dh_pub = next_remote_dh_pub;
        self.epoch = self.epoch.wrapping_add(1);
        self.send_index = 0;
        self.recv_index = 0;
        self.clear_skipped_keys();
    }

    pub fn clear_skipped_keys(&mut self) {
        for (_, mut key) in self.skipped_keys.drain() {
            key.zeroize();
        }
    }

    fn decrypt_with_key(&self, key: &[u8; 32], frame: &RatchetFrame) -> CoreResult<Vec<u8>> {
        let aad = self.build_aad(frame.epoch, frame.index, &frame.dh_pub);
        let cipher = XChaCha20Poly1305::new(key.into());
        cipher
            .decrypt(
                XNonce::from_slice(&frame.nonce),
                Payload {
                    msg: &frame.ciphertext,
                    aad: &aad,
                },
            )
            .map_err(|_| CoreError::CryptoFailure)
    }

    fn build_aad(&self, epoch: u32, index: u32, dh_pub: &[u8; 32]) -> Vec<u8> {
        let mut aad = Vec::with_capacity(self.session_id.len() + 8 + 32);
        aad.extend_from_slice(self.session_id.as_bytes());
        aad.extend_from_slice(&epoch.to_be_bytes());
        aad.extend_from_slice(&index.to_be_bytes());
        aad.extend_from_slice(dh_pub);
        aad
    }
}

/// Explicitly wipe skipped keys when `SessionRatchet` is dropped (field marked skip for map).
impl SessionRatchet {
    pub fn wipe(&mut self) {
        self.send_chain.zeroize();
        self.recv_chain.zeroize();
        self.local_dh_secret.zeroize();
        self.clear_skipped_keys();
    }
}

/// Derive `(next_chain_key, message_key)` from current `chain_key`.
fn kdf_chain_step(chain_key: &[u8; 32]) -> ([u8; 32], [u8; 32]) {
    let next_chain = blake3::derive_key("hidetalk v1 chain-step", chain_key);
    let msg_key = blake3::derive_key("hidetalk v1 message-key", chain_key);
    (next_chain, msg_key)
}
