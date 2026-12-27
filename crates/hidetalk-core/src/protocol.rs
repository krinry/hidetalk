use serde::{Deserialize, Serialize};

use crate::identity::PublicIdentity;
use crate::ratchet::RatchetFrame;

/// One-time invite code / link payload exchanged out-of-band to initiate pairing.
/// Contains only public keys, room ID, and an Ed25519 signature over the invite fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInvite {
    pub version: u8,
    pub room_id: String,
    pub session_id: String,
    pub sender: PublicIdentity,
    /// Ephemeral X25519 public key (base64url) for handshake forward secrecy.
    pub ephemeral_dh_pub_b64: String,
    /// Optional signaling endpoint URL hint (decoupled from any vendor).
    pub signaling_url: Option<String>,
    /// Unix epoch ms when invite expires (informational client-side guard).
    pub created_at_ms: u64,
    /// Ed25519 signature over canonical invite bytes.
    pub signature_b64: String,
}

impl SessionInvite {
    pub fn canonical_bytes(&self) -> Vec<u8> {
        format!(
            "hidetalk:invite:v{}|{}|{}|{}|{}|{}|{}",
            self.version,
            self.room_id,
            self.session_id,
            self.sender.user_id,
            self.sender.dh_pub_b64,
            self.ephemeral_dh_pub_b64,
            self.created_at_ms
        )
        .into_bytes()
    }
}

/// Handshake acceptance payload returned by Peer B to complete authenticated key agreement.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandshakeAccept {
    pub version: u8,
    pub room_id: String,
    pub session_id: String,
    pub responder: PublicIdentity,
    pub ephemeral_dh_pub_b64: String,
    pub created_at_ms: u64,
    pub signature_b64: String,
}

impl HandshakeAccept {
    pub fn canonical_bytes(&self) -> Vec<u8> {
        format!(
            "hidetalk:accept:v{}|{}|{}|{}|{}|{}",
            self.version,
            self.room_id,
            self.session_id,
            self.responder.user_id,
            self.ephemeral_dh_pub_b64,
            self.created_at_ms
        )
        .into_bytes()
    }
}

/// Opaque encrypted envelope relayed over WebRTC DataChannel or stateless signaling.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireEnvelope {
    pub version: u8,
    pub session_id: String,
    pub frame: RatchetFrame,
}

/// Decrypted application packet inside a `WireEnvelope`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PlainPacket {
    Text {
        id: String,
        body: String,
        sent_at_ms: u64,
        ttl_seconds: Option<u64>,
    },
    Typing {
        is_typing: bool,
    },
    ReadReceipt {
        message_id: String,
    },
    FileOffer {
        transfer_id: String,
        file_name: String,
        mime_type: String,
        total_size: u64,
        chunk_size: usize,
        total_chunks: u32,
        file_hash_hex: String,
    },
    FileAnswer {
        transfer_id: String,
        accepted: bool,
    },
    FileChunk {
        transfer_id: String,
        index: u32,
        data_b64: String,
        chunk_hash_hex: String,
    },
    FileCancel {
        transfer_id: String,
    },
    BurnNotice,
    PresencePing {
        sent_at_ms: u64,
    },
    CallSignal {
        call_id: String,
        kind: String,
        payload_json: String,
    },
}

/// Stateless signaling message routed strictly in-memory by `hidetalk-signal`.
/// Server never reads, logs, or stores the opaque `payload_json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SignalFrame {
    Join { room_id: String },
    Leave { room_id: String },
    PeerJoined { room_id: String, peer_count: usize },
    PeerLeft { room_id: String, peer_count: usize },
    Relay { room_id: String, payload_json: String },
    Error { message: String },
}
