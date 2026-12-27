use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Unified error type returned by `HideTalkService` and all core primitives.
/// Kept completely UI-agnostic so Tauri, CraftUI, or WASM shells can map it directly.
#[derive(Debug, Error, Clone, Serialize, Deserialize)]
pub enum CoreError {
    #[error("No active identity. Initialize identity first.")]
    NoIdentity,
    #[error("Session not found: {0}")]
    SessionNotFound(String),
    #[error("Session handshake is not complete yet.")]
    HandshakeIncomplete,
    #[error("Invalid invite link or session code: {0}")]
    InvalidInvite(String),
    #[error("Cryptographic verification or decryption failed.")]
    CryptoFailure,
    #[error("File transfer not found: {0}")]
    TransferNotFound(String),
    #[error("Chunk integrity check failed at index {index}.")]
    ChunkIntegrityFailed { index: u32 },
    #[error("File transfer has not been accepted by receiver yet.")]
    TransferNotAccepted,
    #[error("Peer is offline. Messages are not queued or uploaded.")]
    PeerOffline,
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("Serialization error: {0}")]
    Serialization(String),
}

impl From<serde_json::Error> for CoreError {
    fn from(value: serde_json::Error) -> Self {
        Self::Serialization(value.to_string())
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
