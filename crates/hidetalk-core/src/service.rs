use std::collections::HashMap;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::Zeroize;

use crate::error::{CoreError, CoreResult};
use crate::file_transfer::{
    FileTransferSnapshot, FileTransferState, TransferDirection, TransferStatus, DEFAULT_CHUNK_SIZE,
};
use crate::identity::{render_qr_svg, LocalIdentity, PublicIdentity};
use crate::protocol::{HandshakeAccept, PlainPacket, SessionInvite, WireEnvelope};
use crate::ratchet::SessionRatchet;
use crate::safety::{compute_safety_number, short_fingerprint};
use crate::session::{
    ChatMessage, ConnectionMode, HandshakeState, MessageSender, PeerSession, PrivacySettings,
    SessionSnapshot,
};

const PROTOCOL_VERSION: u8 = 1;
const INVITE_PREFIX: &str = "htk1:";
const ACCEPT_PREFIX: &str = "hta1:";

/// Complete UI-agnostic state snapshot emitted to Tauri, CraftUI, or Web/WASM shells.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppStateSnapshot {
    pub identity: Option<PublicIdentity>,
    pub settings: PrivacySettings,
    pub sessions: Vec<SessionSnapshot>,
}

/// Output when Peer A creates a one-time invite link / code / QR SVG.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedInvite {
    pub session_id: String,
    pub room_id: String,
    pub invite_code: String,
    pub invite_json: String,
    pub qr_svg: String,
}

/// Output when Peer B accepts an invite code / link and prepares their signed response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinedInvite {
    pub session_id: String,
    pub room_id: String,
    pub accept_code: String,
    pub accept_json: String,
    pub peer: PublicIdentity,
    pub safety_number: String,
    pub short_fingerprint: String,
}

/// Result of decrypting an incoming wire envelope.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IncomingEvent {
    Message {
        session_id: String,
        message: ChatMessage,
    },
    Typing {
        session_id: String,
        is_typing: bool,
    },
    ReadReceipt {
        session_id: String,
        message_id: String,
    },
    FileOffer {
        session_id: String,
        transfer: FileTransferSnapshot,
    },
    FileAnswer {
        session_id: String,
        transfer_id: String,
        accepted: bool,
    },
    FileChunk {
        session_id: String,
        transfer: FileTransferSnapshot,
    },
    FileCancel {
        session_id: String,
        transfer_id: String,
    },
    BurnNotice {
        session_id: String,
    },
    PresencePing {
        session_id: String,
        sent_at_ms: u64,
    },
    CallSignal {
        session_id: String,
        call_id: String,
        signal_kind: String,
        payload_json: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutgoingEncrypted {
    pub session_id: String,
    pub wire_envelope_json: String,
    pub message: Option<ChatMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutgoingFileOffer {
    pub session_id: String,
    pub transfer: FileTransferSnapshot,
    pub wire_envelope_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutgoingFileChunk {
    pub session_id: String,
    pub transfer: FileTransferSnapshot,
    pub wire_envelope_json: Option<String>,
}

/// The single UI-agnostic backend service for HideTalk.
///
/// Swap the UI layer freely (Tauri v2 + React today, CraftUI `.cui` later, or Web/WASM):
/// every cryptographic operation, session state, safety number, ratchet, file verification,
/// TTL expiration, and RAM wipe lives strictly inside this struct.
pub struct HideTalkService {
    identity: Option<LocalIdentity>,
    settings: PrivacySettings,
    sessions: HashMap<String, PeerSession>,
}

impl Default for HideTalkService {
    fn default() -> Self {
        Self::new()
    }
}

impl HideTalkService {
    pub fn new() -> Self {
        Self {
            identity: None,
            settings: PrivacySettings::default(),
            sessions: HashMap::new(),
        }
    }

    /// Generate a local cryptographic identity in RAM without network access (FR-ID-01).
    pub fn init_identity(&mut self, label: &str, ephemeral: bool) -> PublicIdentity {
        let identity = LocalIdentity::generate(label, ephemeral);
        let public = identity.public_identity().clone();
        self.identity = Some(identity);
        public
    }

    /// Rotate/reset local identity and wipe all active sessions from RAM.
    pub fn reset_identity(&mut self, label: &str, ephemeral: bool) -> PublicIdentity {
        self.burn_all_sessions();
        self.init_identity(label, ephemeral)
    }

    pub fn update_settings(&mut self, settings: PrivacySettings) -> PrivacySettings {
        self.settings = settings;
        self.settings.clone()
    }

    pub fn snapshot(&self) -> AppStateSnapshot {
        let mut sessions: Vec<SessionSnapshot> =
            self.sessions.values().map(PeerSession::to_snapshot).collect();
        sessions.sort_by(|a, b| a.session_id.cmp(&b.session_id));

        AppStateSnapshot {
            identity: self.identity.as_ref().map(|id| id.public_identity().clone()),
            settings: self.settings.clone(),
            sessions,
        }
    }

    /// Create a one-time signed session invite link/code + QR SVG (FR-ID-02, FR-ID-03).
    pub fn create_invite(&mut self, now_ms: u64) -> CoreResult<CreatedInvite> {
        let identity = self.identity.as_ref().ok_or(CoreError::NoIdentity)?;
        let room_id = random_hex_id(12);
        let session_id = random_hex_id(16);
        let (eph_secret, eph_pub_b64) = LocalIdentity::generate_ephemeral_dh();

        let mut invite = SessionInvite {
            version: PROTOCOL_VERSION,
            room_id: room_id.clone(),
            session_id: session_id.clone(),
            sender: identity.public_identity().clone(),
            ephemeral_dh_pub_b64: eph_pub_b64.clone(),
            signaling_url: Some(self.settings.signaling_url.clone()),
            created_at_ms: now_ms,
            signature_b64: String::new(),
        };
        invite.signature_b64 = identity.sign_base64(&invite.canonical_bytes());

        let invite_json = serde_json::to_string(&invite)?;
        let invite_code = format!(
            "{}{}",
            INVITE_PREFIX,
            URL_SAFE_NO_PAD.encode(invite_json.as_bytes())
        );
        let qr_svg = render_qr_svg(&invite_code)?;

        let session = PeerSession {
            session_id: session_id.clone(),
            room_id: room_id.clone(),
            role_initiator: true,
            handshake_state: HandshakeState::AwaitingPeerAccept,
            peer: None,
            safety_number: None,
            short_fingerprint: None,
            verified: false,
            connection_mode: ConnectionMode::Connecting,
            peer_typing: false,
            pending_ephemeral_secret: Some(eph_secret),
            pending_ephemeral_pub_b64: Some(eph_pub_b64),
            pending_invite_code: Some(invite_code.clone()),
            pending_invite_qr_svg: Some(qr_svg.clone()),
            ratchet: None,
            messages: Vec::new(),
            transfers: HashMap::new(),
        };

        self.sessions.insert(session_id.clone(), session);

        Ok(CreatedInvite {
            session_id,
            room_id,
            invite_code,
            invite_json,
            qr_svg,
        })
    }

    /// Join a session from an invite code (`htk1:...`) or raw JSON.
    /// Verifies the sender's Ed25519 signature and computes the shared X25519 ratchet immediately.
    pub fn join_invite(&mut self, invite_input: &str, now_ms: u64) -> CoreResult<JoinedInvite> {
        let identity = self.identity.as_ref().ok_or(CoreError::NoIdentity)?;
        let invite = parse_invite(invite_input)?;

        if invite.version != PROTOCOL_VERSION {
            return Err(CoreError::InvalidInvite("unsupported protocol version".into()));
        }
        invite
            .sender
            .verify_signature(&invite.canonical_bytes(), &invite.signature_b64)
            .map_err(|_| CoreError::InvalidInvite("signature verification failed".into()))?;

        let (mut eph_secret, eph_pub_b64) = LocalIdentity::generate_ephemeral_dh();
        let eph_pub_bytes = decode_32(&eph_pub_b64)?;
        let remote_eph_bytes = decode_32(&invite.ephemeral_dh_pub_b64)?;
        let remote_static_pub = invite.sender.dh_public_key()?;

        let mut shared = derive_handshake_secret(
            identity,
            &eph_secret,
            &remote_static_pub,
            &remote_eph_bytes,
            &invite.session_id,
            false,
        );

        let ratchet = SessionRatchet::from_shared_secret(
            invite.session_id.clone(),
            &shared,
            false,
            eph_secret,
            eph_pub_bytes,
            remote_eph_bytes,
        );
        shared.zeroize();
        eph_secret.zeroize();

        let safety_number = compute_safety_number(identity.public_identity(), &invite.sender);
        let short_fp = short_fingerprint(&safety_number);

        let mut accept = HandshakeAccept {
            version: PROTOCOL_VERSION,
            room_id: invite.room_id.clone(),
            session_id: invite.session_id.clone(),
            responder: identity.public_identity().clone(),
            ephemeral_dh_pub_b64: eph_pub_b64,
            created_at_ms: now_ms,
            signature_b64: String::new(),
        };
        accept.signature_b64 = identity.sign_base64(&accept.canonical_bytes());

        let accept_json = serde_json::to_string(&accept)?;
        let accept_code = format!(
            "{}{}",
            ACCEPT_PREFIX,
            URL_SAFE_NO_PAD.encode(accept_json.as_bytes())
        );

        let session = PeerSession {
            session_id: invite.session_id.clone(),
            room_id: invite.room_id.clone(),
            role_initiator: false,
            handshake_state: HandshakeState::Ready,
            peer: Some(invite.sender.clone()),
            safety_number: Some(safety_number.clone()),
            short_fingerprint: Some(short_fp.clone()),
            verified: false,
            connection_mode: ConnectionMode::Connecting,
            peer_typing: false,
            pending_ephemeral_secret: None,
            pending_ephemeral_pub_b64: None,
            pending_invite_code: None,
            pending_invite_qr_svg: None,
            ratchet: Some(ratchet),
            messages: vec![system_message(
                "Handshake derived. Compare Safety Number to verify this peer.",
                now_ms,
            )],
            transfers: HashMap::new(),
        };

        self.sessions.insert(invite.session_id.clone(), session);

        Ok(JoinedInvite {
            session_id: invite.session_id,
            room_id: invite.room_id,
            accept_code,
            accept_json,
            peer: invite.sender,
            safety_number,
            short_fingerprint: short_fp,
        })
    }

    /// Initiator (Peer A) completes the authenticated handshake after receiving `HandshakeAccept`.
    pub fn complete_handshake(
        &mut self,
        session_id: &str,
        accept_input: &str,
        now_ms: u64,
    ) -> CoreResult<SessionSnapshot> {
        let identity = self.identity.as_ref().ok_or(CoreError::NoIdentity)?;
        let accept = parse_accept(accept_input)?;

        if accept.version != PROTOCOL_VERSION || accept.session_id != session_id {
            return Err(CoreError::InvalidInvite("mismatched session accept payload".into()));
        }
        accept
            .responder
            .verify_signature(&accept.canonical_bytes(), &accept.signature_b64)
            .map_err(|_| CoreError::InvalidInvite("responder signature invalid".into()))?;

        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;

        let mut eph_secret = session
            .pending_ephemeral_secret
            .take()
            .ok_or(CoreError::HandshakeIncomplete)?;
        let eph_pub_b64 = session
            .pending_ephemeral_pub_b64
            .take()
            .ok_or(CoreError::HandshakeIncomplete)?;
        let eph_pub_bytes = decode_32(&eph_pub_b64)?;
        let remote_eph_bytes = decode_32(&accept.ephemeral_dh_pub_b64)?;
        let remote_static_pub = accept.responder.dh_public_key()?;

        let mut shared = derive_handshake_secret(
            identity,
            &eph_secret,
            &remote_static_pub,
            &remote_eph_bytes,
            session_id,
            true,
        );

        let ratchet = SessionRatchet::from_shared_secret(
            session_id.to_string(),
            &shared,
            true,
            eph_secret,
            eph_pub_bytes,
            remote_eph_bytes,
        );
        shared.zeroize();
        eph_secret.zeroize();

        let safety_number = compute_safety_number(identity.public_identity(), &accept.responder);
        let short_fp = short_fingerprint(&safety_number);

        session.peer = Some(accept.responder);
        session.safety_number = Some(safety_number);
        session.short_fingerprint = Some(short_fp);
        session.handshake_state = HandshakeState::Ready;
        session.pending_invite_code = None;
        session.pending_invite_qr_svg = None;
        session.ratchet = Some(ratchet);
        session.messages.push(system_message(
            "End-to-end encrypted session ready. Verify Safety Number out-of-band.",
            now_ms,
        ));

        Ok(session.to_snapshot())
    }

    pub fn set_peer_verified(
        &mut self,
        session_id: &str,
        verified: bool,
    ) -> CoreResult<SessionSnapshot> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
        session.verified = verified;
        Ok(session.to_snapshot())
    }

    pub fn set_connection_mode(
        &mut self,
        session_id: &str,
        mode: ConnectionMode,
    ) -> CoreResult<SessionSnapshot> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
        session.connection_mode = mode;
        if mode == ConnectionMode::Offline {
            session.peer_typing = false;
        }
        Ok(session.to_snapshot())
    }

    /// Encrypt a text message using the forward-secret ratchet.
    /// Rejects sending while peer is offline (FR-MSG-03: no silent queuing/uploading).
    pub fn encrypt_text_message(
        &mut self,
        session_id: &str,
        body: &str,
        now_ms: u64,
    ) -> CoreResult<OutgoingEncrypted> {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return Err(CoreError::InvalidInput("message cannot be empty".into()));
        }

        let default_ttl = self.settings.default_ttl_seconds;
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;

        if session.connection_mode == ConnectionMode::Offline {
            return Err(CoreError::PeerOffline);
        }

        let ratchet = session
            .ratchet
            .as_mut()
            .ok_or(CoreError::HandshakeIncomplete)?;

        let msg_id = random_hex_id(8);
        let packet = PlainPacket::Text {
            id: msg_id.clone(),
            body: trimmed.to_string(),
            sent_at_ms: now_ms,
            ttl_seconds: default_ttl,
        };
        let encoded = serde_json::to_vec(&packet)?;
        let frame = ratchet.encrypt(&encoded)?;
        let epoch = frame.epoch;
        let index = frame.index;

        let envelope = WireEnvelope {
            version: PROTOCOL_VERSION,
            session_id: session_id.to_string(),
            frame,
        };
        let wire_envelope_json = serde_json::to_string(&envelope)?;

        let chat_msg = ChatMessage {
            id: msg_id,
            sender: MessageSender::SelfPeer,
            body: trimmed.to_string(),
            sent_at_ms: now_ms,
            expires_at_ms: default_ttl.map(|s| now_ms.saturating_add(s * 1000)),
            read_by_peer: false,
            ratchet_epoch: Some(epoch),
            ratchet_index: Some(index),
        };
        session.messages.push(chat_msg.clone());

        Ok(OutgoingEncrypted {
            session_id: session_id.to_string(),
            wire_envelope_json,
            message: Some(chat_msg),
        })
    }

    /// Emit an encrypted typing indicator only if the user opted in (FR-MSG-05, default OFF).
    pub fn encrypt_typing(
        &mut self,
        session_id: &str,
        is_typing: bool,
    ) -> CoreResult<Option<String>> {
        if !self.settings.send_typing_indicators {
            return Ok(None);
        }
        self.encrypt_packet(session_id, &PlainPacket::Typing { is_typing })
            .map(Some)
    }

    /// Emit an encrypted read receipt only if the user opted in (FR-MSG-05, default OFF).
    pub fn encrypt_read_receipt(
        &mut self,
        session_id: &str,
        message_id: &str,
    ) -> CoreResult<Option<String>> {
        if !self.settings.send_read_receipts {
            return Ok(None);
        }
        self.encrypt_packet(
            session_id,
            &PlainPacket::ReadReceipt {
                message_id: message_id.to_string(),
            },
        )
        .map(Some)
    }

    /// Encrypt WebRTC SDP/ICE call signaling so relay/signaling hosts only see ciphertext.
    pub fn encrypt_call_signal(
        &mut self,
        session_id: &str,
        call_id: &str,
        kind: &str,
        payload_json: &str,
    ) -> CoreResult<String> {
        self.encrypt_packet(
            session_id,
            &PlainPacket::CallSignal {
                call_id: call_id.to_string(),
                kind: kind.to_string(),
                payload_json: payload_json.to_string(),
            },
        )
    }

    /// Prepare a chunked P2P file offer (64KB to 1MB chunks, BLAKE3 hashes).
    pub fn create_file_offer(
        &mut self,
        session_id: &str,
        file_name: &str,
        mime_type: &str,
        bytes: &[u8],
        chunk_size: Option<usize>,
    ) -> CoreResult<OutgoingFileOffer> {
        let transfer_id = random_hex_id(8);
        let state = FileTransferState::new_outgoing(
            transfer_id.clone(),
            session_id.to_string(),
            file_name.to_string(),
            mime_type.to_string(),
            bytes,
            chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE),
        );
        let snap = state.snapshot.clone();
        let packet = PlainPacket::FileOffer {
            transfer_id: snap.transfer_id.clone(),
            file_name: snap.file_name.clone(),
            mime_type: snap.mime_type.clone(),
            total_size: snap.total_size,
            chunk_size: snap.chunk_size,
            total_chunks: snap.total_chunks,
            file_hash_hex: snap.file_hash_hex.clone(),
        };

        let wire_envelope_json = self.encrypt_packet(session_id, &packet)?;
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
        session.transfers.insert(transfer_id, state);

        Ok(OutgoingFileOffer {
            session_id: session_id.to_string(),
            transfer: snap,
            wire_envelope_json,
        })
    }

    /// Explicit receiver consent gate (FR-FILE-03). Rejecting wipes buffers.
    pub fn answer_file_offer(
        &mut self,
        session_id: &str,
        transfer_id: &str,
        accepted: bool,
    ) -> CoreResult<(FileTransferSnapshot, String)> {
        let snap = {
            let session = self
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
            let transfer = session
                .transfers
                .get_mut(transfer_id)
                .ok_or_else(|| CoreError::TransferNotFound(transfer_id.to_string()))?;
            if accepted {
                transfer.snapshot.status = TransferStatus::Accepted;
            } else {
                transfer.snapshot.status = TransferStatus::Rejected;
                transfer.wipe_buffers();
            }
            transfer.snapshot.clone()
        };

        let wire_envelope_json = self.encrypt_packet(
            session_id,
            &PlainPacket::FileAnswer {
                transfer_id: transfer_id.to_string(),
                accepted,
            },
        )?;
        Ok((snap, wire_envelope_json))
    }

    /// Encrypt the next outgoing chunk after receiver consent has been granted.
    pub fn next_outgoing_chunk(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> CoreResult<OutgoingFileChunk> {
        let (next_chunk, snap) = {
            let session = self
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
            let transfer = session
                .transfers
                .get_mut(transfer_id)
                .ok_or_else(|| CoreError::TransferNotFound(transfer_id.to_string()))?;
            let chunk = transfer.next_outgoing_chunk()?;
            (chunk, transfer.snapshot.clone())
        };

        let wire_envelope_json = match next_chunk {
            Some((index, data_b64, chunk_hash_hex)) => Some(self.encrypt_packet(
                session_id,
                &PlainPacket::FileChunk {
                    transfer_id: transfer_id.to_string(),
                    index,
                    data_b64,
                    chunk_hash_hex,
                },
            )?),
            None => None,
        };

        Ok(OutgoingFileChunk {
            session_id: session_id.to_string(),
            transfer: snap,
            wire_envelope_json,
        })
    }

    /// Cancel an active transfer and wipe all partial chunk buffers from RAM.
    pub fn cancel_file_transfer(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> CoreResult<(FileTransferSnapshot, String)> {
        let snap = {
            let session = self
                .sessions
                .get_mut(session_id)
                .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
            let transfer = session
                .transfers
                .get_mut(transfer_id)
                .ok_or_else(|| CoreError::TransferNotFound(transfer_id.to_string()))?;
            transfer.snapshot.status = TransferStatus::Cancelled;
            transfer.wipe_buffers();
            transfer.snapshot.clone()
        };

        let wire = self.encrypt_packet(
            session_id,
            &PlainPacket::FileCancel {
                transfer_id: transfer_id.to_string(),
            },
        )?;
        Ok((snap, wire))
    }

    /// Extract verified incoming file bytes after completion and wipe RAM buffers.
    pub fn take_completed_file_bytes(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> CoreResult<(String, String, Vec<u8>)> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
        let transfer = session
            .transfers
            .get_mut(transfer_id)
            .ok_or_else(|| CoreError::TransferNotFound(transfer_id.to_string()))?;
        let name = transfer.snapshot.file_name.clone();
        let mime = transfer.snapshot.mime_type.clone();
        let bytes = transfer.take_completed_bytes()?;
        Ok((name, mime, bytes))
    }

    /// Decrypt and process an incoming wire envelope.
    pub fn receive_wire_envelope(
        &mut self,
        wire_envelope_json: &str,
        now_ms: u64,
    ) -> CoreResult<IncomingEvent> {
        let envelope: WireEnvelope = serde_json::from_str(wire_envelope_json)?;
        if envelope.version != PROTOCOL_VERSION {
            return Err(CoreError::CryptoFailure);
        }

        let session_id = envelope.session_id.clone();
        let mut plaintext = {
            let session = self
                .sessions
                .get_mut(&session_id)
                .ok_or_else(|| CoreError::SessionNotFound(session_id.clone()))?;
            let ratchet = session
                .ratchet
                .as_mut()
                .ok_or(CoreError::HandshakeIncomplete)?;
            ratchet.decrypt(&envelope.frame)?
        };

        let packet: PlainPacket = serde_json::from_slice(&plaintext).inspect_err(|_| {
            plaintext.zeroize();
        })?;
        plaintext.zeroize();

        let session = self
            .sessions
            .get_mut(&session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.clone()))?;

        match packet {
            PlainPacket::Text {
                id,
                body,
                sent_at_ms,
                ttl_seconds,
            } => {
                let msg = ChatMessage {
                    id,
                    sender: MessageSender::RemotePeer,
                    body,
                    sent_at_ms,
                    expires_at_ms: ttl_seconds.map(|s| now_ms.saturating_add(s * 1000)),
                    read_by_peer: false,
                    ratchet_epoch: Some(envelope.frame.epoch),
                    ratchet_index: Some(envelope.frame.index),
                };
                session.peer_typing = false;
                session.messages.push(msg.clone());
                Ok(IncomingEvent::Message {
                    session_id,
                    message: msg,
                })
            }
            PlainPacket::Typing { is_typing } => {
                session.peer_typing = is_typing;
                Ok(IncomingEvent::Typing {
                    session_id,
                    is_typing,
                })
            }
            PlainPacket::ReadReceipt { message_id } => {
                if let Some(m) = session.messages.iter_mut().find(|m| m.id == message_id) {
                    m.read_by_peer = true;
                }
                Ok(IncomingEvent::ReadReceipt {
                    session_id,
                    message_id,
                })
            }
            PlainPacket::FileOffer {
                transfer_id,
                file_name,
                mime_type,
                total_size,
                chunk_size,
                total_chunks,
                file_hash_hex,
            } => {
                let state = FileTransferState::new_incoming(
                    transfer_id.clone(),
                    session_id.clone(),
                    file_name,
                    mime_type,
                    total_size,
                    chunk_size,
                    total_chunks,
                    file_hash_hex,
                );
                let snap = state.snapshot.clone();
                session.transfers.insert(transfer_id, state);
                Ok(IncomingEvent::FileOffer {
                    session_id,
                    transfer: snap,
                })
            }
            PlainPacket::FileAnswer {
                transfer_id,
                accepted,
            } => {
                if let Some(t) = session.transfers.get_mut(&transfer_id) {
                    if t.snapshot.direction == TransferDirection::Outgoing {
                        if accepted {
                            t.snapshot.status = TransferStatus::Accepted;
                        } else {
                            t.snapshot.status = TransferStatus::Rejected;
                            t.wipe_buffers();
                        }
                    }
                }
                Ok(IncomingEvent::FileAnswer {
                    session_id,
                    transfer_id,
                    accepted,
                })
            }
            PlainPacket::FileChunk {
                transfer_id,
                index,
                data_b64,
                chunk_hash_hex,
            } => {
                let transfer = session
                    .transfers
                    .get_mut(&transfer_id)
                    .ok_or_else(|| CoreError::TransferNotFound(transfer_id.clone()))?;
                transfer.receive_chunk(index, &data_b64, &chunk_hash_hex)?;
                Ok(IncomingEvent::FileChunk {
                    session_id,
                    transfer: transfer.snapshot.clone(),
                })
            }
            PlainPacket::FileCancel { transfer_id } => {
                if let Some(t) = session.transfers.get_mut(&transfer_id) {
                    t.snapshot.status = TransferStatus::Cancelled;
                    t.wipe_buffers();
                }
                Ok(IncomingEvent::FileCancel {
                    session_id,
                    transfer_id,
                })
            }
            PlainPacket::BurnNotice => {
                if let Some(mut burned) = self.sessions.remove(&session_id) {
                    burned.wipe_all();
                }
                Ok(IncomingEvent::BurnNotice { session_id })
            }
            PlainPacket::PresencePing { sent_at_ms } => Ok(IncomingEvent::PresencePing {
                session_id,
                sent_at_ms,
            }),
            PlainPacket::CallSignal {
                call_id,
                kind,
                payload_json,
            } => Ok(IncomingEvent::CallSignal {
                session_id,
                call_id,
                signal_kind: kind,
                payload_json,
            }),
        }
    }

    /// Burn a single session: build optional encrypted BurnNotice, zeroize keys/messages/files.
    pub fn burn_session(&mut self, session_id: &str) -> Option<String> {
        let notice = self.encrypt_packet(session_id, &PlainPacket::BurnNotice).ok();
        if let Some(mut session) = self.sessions.remove(session_id) {
            session.wipe_all();
        }
        notice
    }

    /// Emergency exit wipe: destroys every session, key, message, and transfer buffer in RAM.
    pub fn burn_all_sessions(&mut self) -> Vec<(String, String)> {
        let ids: Vec<String> = self.sessions.keys().cloned().collect();
        let mut notices = Vec::new();
        for id in ids {
            if let Some(n) = self.burn_session(&id) {
                notices.push((id, n));
            }
        }
        notices
    }

    /// Remove and zeroize any messages whose disappearing TTL timer has expired (FR-MSG-04).
    pub fn prune_expired_messages(&mut self, now_ms: u64) -> usize {
        let mut removed = 0usize;
        for session in self.sessions.values_mut() {
            let mut kept = Vec::with_capacity(session.messages.len());
            for mut msg in session.messages.drain(..) {
                let expired = msg.expires_at_ms.is_some_and(|exp| now_ms >= exp);
                if expired {
                    msg.wipe();
                    removed += 1;
                } else {
                    kept.push(msg);
                }
            }
            session.messages = kept;
        }
        removed
    }

    fn encrypt_packet(&mut self, session_id: &str, packet: &PlainPacket) -> CoreResult<String> {
        let session = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| CoreError::SessionNotFound(session_id.to_string()))?;
        let ratchet = session
            .ratchet
            .as_mut()
            .ok_or(CoreError::HandshakeIncomplete)?;

        let mut encoded = serde_json::to_vec(packet)?;
        let res = ratchet.encrypt(&encoded);
        encoded.zeroize();
        let frame = res?;

        let envelope = WireEnvelope {
            version: PROTOCOL_VERSION,
            session_id: session_id.to_string(),
            frame,
        };
        Ok(serde_json::to_string(&envelope)?)
    }
}

fn derive_handshake_secret(
    local_id: &LocalIdentity,
    local_eph_secret: &[u8; 32],
    remote_static_pub: &X25519PublicKey,
    remote_eph_bytes: &[u8; 32],
    session_id: &str,
    is_initiator: bool,
) -> [u8; 32] {
    let remote_eph_pub = X25519PublicKey::from(*remote_eph_bytes);
    let eph_sec = X25519StaticSecret::from(*local_eph_secret);

    // 3-DH authenticated exchange:
    // dh_ee = eph_local * eph_remote (forward secrecy)
    // dh_sr = static_local * eph_remote / eph_local * static_remote (symmetric order)
    let mut dh_ee = *eph_sec.diffie_hellman(&remote_eph_pub).as_bytes();
    let mut dh_a = local_id.diffie_hellman(&remote_eph_pub);
    let mut dh_b = *eph_sec.diffie_hellman(remote_static_pub).as_bytes();

    let mut hasher = blake3::Hasher::new_derive_key("hidetalk v1 handshake-secret");
    hasher.update(session_id.as_bytes());
    hasher.update(&dh_ee);
    if is_initiator {
        hasher.update(&dh_a);
        hasher.update(&dh_b);
    } else {
        hasher.update(&dh_b);
        hasher.update(&dh_a);
    }

    dh_ee.zeroize();
    dh_a.zeroize();
    dh_b.zeroize();

    *hasher.finalize().as_bytes()
}

fn parse_invite(input: &str) -> CoreResult<SessionInvite> {
    let trimmed = input.trim();
    let json = if let Some(b64) = trimmed.strip_prefix(INVITE_PREFIX) {
        let bytes = URL_SAFE_NO_PAD
            .decode(b64)
            .map_err(|_| CoreError::InvalidInvite("invalid base64 invite code".into()))?;
        String::from_utf8(bytes)
            .map_err(|_| CoreError::InvalidInvite("invalid UTF-8 in invite code".into()))?
    } else {
        trimmed.to_string()
    };
    serde_json::from_str(&json).map_err(|_| CoreError::InvalidInvite("malformed invite JSON".into()))
}

fn parse_accept(input: &str) -> CoreResult<HandshakeAccept> {
    let trimmed = input.trim();
    let json = if let Some(b64) = trimmed.strip_prefix(ACCEPT_PREFIX) {
        let bytes = URL_SAFE_NO_PAD
            .decode(b64)
            .map_err(|_| CoreError::InvalidInvite("invalid base64 accept code".into()))?;
        String::from_utf8(bytes)
            .map_err(|_| CoreError::InvalidInvite("invalid UTF-8 in accept code".into()))?
    } else {
        trimmed.to_string()
    };
    serde_json::from_str(&json).map_err(|_| CoreError::InvalidInvite("malformed accept JSON".into()))
}

fn decode_32(b64: &str) -> CoreResult<[u8; 32]> {
    let bytes = URL_SAFE_NO_PAD
        .decode(b64)
        .map_err(|_| CoreError::InvalidInput("invalid 32-byte key encoding".into()))?;
    bytes
        .try_into()
        .map_err(|_| CoreError::InvalidInput("expected 32-byte key".into()))
}

fn random_hex_id(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable");
    hex::encode(buf)
}

fn system_message(body: &str, now_ms: u64) -> ChatMessage {
    ChatMessage {
        id: random_hex_id(6),
        sender: MessageSender::System,
        body: body.to_string(),
        sent_at_ms: now_ms,
        expires_at_ms: None,
        read_by_peer: false,
        ratchet_epoch: None,
        ratchet_index: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair_two_peers() -> (HideTalkService, HideTalkService, String) {
        let mut a = HideTalkService::new();
        let mut b = HideTalkService::new();
        a.init_identity("Alice", false);
        b.init_identity("Bob", false);

        let invite = a.create_invite(1000).expect("invite created");
        assert!(invite.qr_svg.contains("<svg"));

        let joined = b.join_invite(&invite.invite_code, 1001).expect("joined");
        let a_snap = a
            .complete_handshake(&invite.session_id, &joined.accept_code, 1002)
            .expect("handshake completed");

        assert_eq!(a_snap.safety_number.as_deref(), Some(joined.safety_number.as_str()));
        a.set_connection_mode(&invite.session_id, ConnectionMode::DirectP2p)
            .unwrap();
        b.set_connection_mode(&invite.session_id, ConnectionMode::DirectP2p)
            .unwrap();

        (a, b, invite.session_id)
    }

    #[test]
    fn pairing_safety_number_and_forward_secret_chat() {
        let (mut a, mut b, sid) = pair_two_peers();

        let out1 = a.encrypt_text_message(&sid, "hello zero storage", 2000).unwrap();
        let out2 = a.encrypt_text_message(&sid, "second message", 2001).unwrap();

        // Out-of-order decryption works with forward-secret skipped key cache.
        let ev2 = b.receive_wire_envelope(&out2.wire_envelope_json, 2002).unwrap();
        let ev1 = b.receive_wire_envelope(&out1.wire_envelope_json, 2003).unwrap();

        match ev1 {
            IncomingEvent::Message { message, .. } => assert_eq!(message.body, "hello zero storage"),
            _ => panic!("expected message"),
        }
        match ev2 {
            IncomingEvent::Message { message, .. } => assert_eq!(message.body, "second message"),
            _ => panic!("expected message"),
        }

        // Replaying already-decrypted frame fails (forward secrecy).
        assert!(b.receive_wire_envelope(&out1.wire_envelope_json, 2004).is_err());
    }

    #[test]
    fn offline_peer_blocks_message_instead_of_queuing() {
        let (mut a, _b, sid) = pair_two_peers();
        a.set_connection_mode(&sid, ConnectionMode::Offline).unwrap();
        let err = a.encrypt_text_message(&sid, "should not queue", 2000).unwrap_err();
        assert!(matches!(err, CoreError::PeerOffline));
    }

    #[test]
    fn tampered_envelope_is_rejected() {
        let (mut a, mut b, sid) = pair_two_peers();
        let out = a.encrypt_text_message(&sid, "authentic", 2000).unwrap();
        let mut env: WireEnvelope = serde_json::from_str(&out.wire_envelope_json).unwrap();
        env.frame.ciphertext[0] ^= 0xFF;
        let tampered = serde_json::to_string(&env).unwrap();
        assert!(b.receive_wire_envelope(&tampered, 2001).is_err());
    }

    #[test]
    fn privacy_toggles_suppress_typing_and_read_metadata() {
        let (mut a, _b, sid) = pair_two_peers();
        assert!(a.encrypt_typing(&sid, true).unwrap().is_none());
        assert!(a.encrypt_read_receipt(&sid, "msg1").unwrap().is_none());

        let mut settings = PrivacySettings::default();
        settings.send_typing_indicators = true;
        settings.send_read_receipts = true;
        a.update_settings(settings);

        assert!(a.encrypt_typing(&sid, true).unwrap().is_some());
        assert!(a.encrypt_read_receipt(&sid, "msg1").unwrap().is_some());
    }

    #[test]
    fn file_transfer_requires_consent_and_verifies_chunks() {
        let (mut a, mut b, sid) = pair_two_peers();
        let payload = vec![42u8; 150_000];
        let offer = a
            .create_file_offer(&sid, "notes.bin", "application/octet-stream", &payload, Some(65_536))
            .unwrap();

        let ev = b.receive_wire_envelope(&offer.wire_envelope_json, 3000).unwrap();
        let tid = match ev {
            IncomingEvent::FileOffer { transfer, .. } => transfer.transfer_id,
            _ => panic!("expected offer"),
        };

        // Sender cannot send chunks until accepted.
        assert!(a.next_outgoing_chunk(&sid, &tid).is_err());

        let (_b_snap, answer_wire) = b.answer_file_offer(&sid, &tid, true).unwrap();
        a.receive_wire_envelope(&answer_wire, 3001).unwrap();

        while let Some(chunk_wire) = a.next_outgoing_chunk(&sid, &tid).unwrap().wire_envelope_json {
            b.receive_wire_envelope(&chunk_wire, 3002).unwrap();
        }

        let (name, _mime, received) = b.take_completed_file_bytes(&sid, &tid).unwrap();
        assert_eq!(name, "notes.bin");
        assert_eq!(received, payload);
    }

    #[test]
    fn corrupted_file_chunk_is_rejected() {
        let (mut a, mut b, sid) = pair_two_peers();
        let payload = vec![7u8; 70_000];
        let offer = a
            .create_file_offer(&sid, "check.bin", "application/octet-stream", &payload, Some(65_536))
            .unwrap();
        let ev = b.receive_wire_envelope(&offer.wire_envelope_json, 4000).unwrap();
        let tid = match ev {
            IncomingEvent::FileOffer { transfer, .. } => transfer.transfer_id,
            _ => panic!("expected offer"),
        };

        let (_, answer_wire) = b.answer_file_offer(&sid, &tid, true).unwrap();
        a.receive_wire_envelope(&answer_wire, 4001).unwrap();

        let (idx, data_b64, _hash) = a.next_outgoing_chunk(&sid, &tid).unwrap().wire_envelope_json.map(|_| {
            // Re-run a separate fresh check directly on FileTransferState for hash mismatch.
            (0u32, base64::engine::general_purpose::STANDARD.encode(b"tampered"), "0000".to_string())
        }).unwrap();
        let mut incoming = FileTransferState::new_incoming(
            "t_corrupt".into(),
            sid,
            "check.bin".into(),
            "application/octet-stream".into(),
            8,
            65_536,
            1,
            "abcd".into(),
        );
        incoming.snapshot.status = TransferStatus::Accepted;
        let err = incoming.receive_chunk(idx, &data_b64, &_hash).unwrap_err();
        assert!(matches!(err, CoreError::ChunkIntegrityFailed { index: 0 }));
    }

    #[test]
    fn ttl_and_burn_wipe_messages_and_sessions() {
        let (mut a, mut b, sid) = pair_two_peers();
        let mut s = PrivacySettings::default();
        s.default_ttl_seconds = Some(5);
        a.update_settings(s);

        let out = a.encrypt_text_message(&sid, "ephemeral", 10_000).unwrap();
        b.receive_wire_envelope(&out.wire_envelope_json, 10_000).unwrap();
        assert_eq!(a.prune_expired_messages(14_999), 0);
        assert_eq!(a.prune_expired_messages(15_001), 1);

        let notice = a.burn_session(&sid).expect("burn notice created");
        assert!(a.snapshot().sessions.is_empty());

        let ev = b.receive_wire_envelope(&notice, 16_000).unwrap();
        assert!(matches!(ev, IncomingEvent::BurnNotice { .. }));
        assert!(b.snapshot().sessions.is_empty());
    }
}
