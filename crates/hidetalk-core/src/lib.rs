//! `hidetalk-core` is the single UI-agnostic backend for HideTalk.
//!
//! It compiles cleanly with zero UI or Tauri dependencies, so the same backend powers:
//! - Tauri v2 desktop & mobile (`src-tauri`)
//! - Future CraftUI native UI (`crates/hidetalk-craftui` calling `HideTalkService` directly)
//! - Pure Web/WASM deployments

pub mod error;
pub mod file_transfer;
pub mod identity;
pub mod protocol;
pub mod ratchet;
pub mod safety;
pub mod service;
pub mod session;

pub use error::{CoreError, CoreResult};
pub use file_transfer::{
    FileTransferSnapshot, TransferDirection, TransferStatus, DEFAULT_CHUNK_SIZE, MAX_CHUNK_SIZE,
    MIN_CHUNK_SIZE, RAM_WARNING_BYTES,
};
pub use identity::{derive_user_id, render_qr_svg, LocalIdentity, PublicIdentity};
pub use protocol::{HandshakeAccept, PlainPacket, SessionInvite, SignalFrame, WireEnvelope};
pub use ratchet::{RatchetFrame, SessionRatchet};
pub use safety::{compute_safety_number, short_fingerprint};
pub use service::{
    AppStateSnapshot, CreatedInvite, HideTalkService, IncomingEvent, JoinedInvite,
    OutgoingEncrypted, OutgoingFileChunk, OutgoingFileOffer,
};
pub use session::{
    ChatMessage, ConnectionMode, HandshakeState, MessageSender, PeerSession, PrivacyMode,
    PrivacySettings, SessionSnapshot,
};
