use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::file_transfer::{FileTransferSnapshot, FileTransferState};
use crate::identity::PublicIdentity;
use crate::ratchet::SessionRatchet;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionMode {
    Offline,
    Connecting,
    DirectP2p,
    Relayed,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PrivacyMode {
    DirectP2p,
    RelayOnly,
    /// Placeholder flag for future multi-hop onion routing (P2 milestone).
    MultiHopPlanned,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacySettings {
    pub privacy_mode: PrivacyMode,
    /// Default OFF per FR-MSG-05 so typing/read metadata is never leaked silently.
    pub send_typing_indicators: bool,
    pub send_read_receipts: bool,
    /// Default disappearing message TTL in seconds (None = stays in RAM until session burn).
    pub default_ttl_seconds: Option<u64>,
    /// Default true: ephemeral RAM-only storage (FR-STOR-01).
    pub ram_only_mode: bool,
    /// Optional local-only signaling endpoint URL (provider-agnostic).
    pub signaling_url: String,
    /// Optional custom STUN/TURN URLs (no long-lived secrets embedded in client).
    pub stun_urls: Vec<String>,
}

impl Default for PrivacySettings {
    fn default() -> Self {
        Self {
            privacy_mode: PrivacyMode::DirectP2p,
            send_typing_indicators: false,
            send_read_receipts: false,
            default_ttl_seconds: None,
            ram_only_mode: true,
            signaling_url: "ws://127.0.0.1:8787/ws".into(),
            stun_urls: vec!["stun:stun.cloudflare.com:3478".into()],
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MessageSender {
    SelfPeer,
    RemotePeer,
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub sender: MessageSender,
    pub body: String,
    pub sent_at_ms: u64,
    pub expires_at_ms: Option<u64>,
    pub read_by_peer: bool,
    pub ratchet_epoch: Option<u32>,
    pub ratchet_index: Option<u32>,
}

impl ChatMessage {
    pub fn wipe(&mut self) {
        self.body.zeroize();
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HandshakeState {
    AwaitingPeerAccept,
    Ready,
}

/// Public serializable snapshot of a peer session for any UI layer (Tauri, CraftUI, Web).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSnapshot {
    pub session_id: String,
    pub room_id: String,
    pub role_initiator: bool,
    pub handshake_state: HandshakeState,
    pub peer: Option<PublicIdentity>,
    pub safety_number: Option<String>,
    pub short_fingerprint: Option<String>,
    pub verified: bool,
    pub connection_mode: ConnectionMode,
    pub peer_typing: bool,
    pub ratchet_epoch: u32,
    pub send_index: u32,
    pub recv_index: u32,
    pub messages: Vec<ChatMessage>,
    pub transfers: Vec<FileTransferSnapshot>,
    pub pending_invite_code: Option<String>,
    pub pending_invite_qr_svg: Option<String>,
}

pub struct PeerSession {
    pub session_id: String,
    pub room_id: String,
    pub role_initiator: bool,
    pub handshake_state: HandshakeState,
    pub peer: Option<PublicIdentity>,
    pub safety_number: Option<String>,
    pub short_fingerprint: Option<String>,
    pub verified: bool,
    pub connection_mode: ConnectionMode,
    pub peer_typing: bool,
    pub pending_ephemeral_secret: Option<[u8; 32]>,
    pub pending_ephemeral_pub_b64: Option<String>,
    pub pending_invite_code: Option<String>,
    pub pending_invite_qr_svg: Option<String>,
    pub ratchet: Option<SessionRatchet>,
    pub messages: Vec<ChatMessage>,
    pub transfers: HashMap<String, FileTransferState>,
}

impl PeerSession {
    pub fn to_snapshot(&self) -> SessionSnapshot {
        let (ratchet_epoch, send_index, recv_index) = self
            .ratchet
            .as_ref()
            .map(|r| (r.epoch(), r.send_index(), r.recv_index()))
            .unwrap_or((0, 0, 0));

        let mut transfers: Vec<FileTransferSnapshot> = self
            .transfers
            .values()
            .map(|t| t.snapshot.clone())
            .collect();
        transfers.sort_by(|a, b| a.transfer_id.cmp(&b.transfer_id));

        SessionSnapshot {
            session_id: self.session_id.clone(),
            room_id: self.room_id.clone(),
            role_initiator: self.role_initiator,
            handshake_state: self.handshake_state,
            peer: self.peer.clone(),
            safety_number: self.safety_number.clone(),
            short_fingerprint: self.short_fingerprint.clone(),
            verified: self.verified,
            connection_mode: self.connection_mode,
            peer_typing: self.peer_typing,
            ratchet_epoch,
            send_index,
            recv_index,
            messages: self.messages.clone(),
            transfers,
            pending_invite_code: self.pending_invite_code.clone(),
            pending_invite_qr_svg: self.pending_invite_qr_svg.clone(),
        }
    }

    /// Zeroize all secrets, keys, message text, and file buffers in RAM.
    pub fn wipe_all(&mut self) {
        if let Some(ref mut sec) = self.pending_ephemeral_secret {
            sec.zeroize();
        }
        self.pending_ephemeral_secret = None;
        if let Some(ref mut r) = self.ratchet {
            r.wipe();
        }
        self.ratchet = None;
        for msg in &mut self.messages {
            msg.wipe();
        }
        self.messages.clear();
        for (_, mut transfer) in self.transfers.drain() {
            transfer.wipe_buffers();
        }
        self.pending_invite_code = None;
        self.pending_invite_qr_svg = None;
        self.peer_typing = false;
    }
}

impl Drop for PeerSession {
    fn drop(&mut self) {
        self.wipe_all();
    }
}
