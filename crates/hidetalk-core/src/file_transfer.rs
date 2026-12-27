use std::collections::HashMap;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use crate::error::{CoreError, CoreResult};

pub const MIN_CHUNK_SIZE: usize = 64 * 1024; // 64 KB
pub const MAX_CHUNK_SIZE: usize = 1024 * 1024; // 1 MB
// 120 KB raw fits safely under both Chrome's 256 KB SCTP limit and the Worker's
// 256 KB frame cap even after double base64 + XChaCha20-Poly1305 JSON wrapping (~214 KB).
pub const DEFAULT_CHUNK_SIZE: usize = 120 * 1024;
/// Soft web/RAM warning threshold (25 MB) per PRD open decision guidance.
pub const RAM_WARNING_BYTES: u64 = 25 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    Outgoing,
    Incoming,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransferStatus {
    AwaitingConsent,
    Accepted,
    Transferring,
    Completed,
    Rejected,
    Cancelled,
    IntegrityFailed,
}

/// UI-ready view of an in-memory file transfer (never stores raw bytes).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileTransferSnapshot {
    pub transfer_id: String,
    pub session_id: String,
    pub direction: TransferDirection,
    pub status: TransferStatus,
    pub file_name: String,
    pub mime_type: String,
    pub total_size: u64,
    pub chunk_size: usize,
    pub total_chunks: u32,
    pub completed_chunks: u32,
    pub verified_chunks: u32,
    pub file_hash_hex: String,
    pub integrity_ok: bool,
    pub ram_warning: bool,
    pub error: Option<String>,
}

/// Internal in-memory state for a chunked file transfer.
/// All plaintext buffers are explicitly zeroized on cancel, rejection, completion read, or drop.
pub struct FileTransferState {
    pub snapshot: FileTransferSnapshot,
    pub outgoing_chunks: Vec<Vec<u8>>,
    pub next_send_index: u32,
    pub incoming_chunks: HashMap<u32, Vec<u8>>,
}

impl FileTransferState {
    pub fn new_outgoing(
        transfer_id: String,
        session_id: String,
        file_name: String,
        mime_type: String,
        data: &[u8],
        requested_chunk_size: usize,
    ) -> Self {
        let chunk_size = requested_chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
        let total_size = data.len() as u64;
        let file_hash_hex = hex::encode(blake3::hash(data).as_bytes());

        let outgoing_chunks: Vec<Vec<u8>> = if data.is_empty() {
            vec![Vec::new()]
        } else {
            data.chunks(chunk_size).map(|c| c.to_vec()).collect()
        };
        let total_chunks = outgoing_chunks.len() as u32;

        Self {
            snapshot: FileTransferSnapshot {
                transfer_id,
                session_id,
                direction: TransferDirection::Outgoing,
                status: TransferStatus::AwaitingConsent,
                file_name: sanitize_file_name(&file_name),
                mime_type: sanitize_mime(&mime_type),
                total_size,
                chunk_size,
                total_chunks,
                completed_chunks: 0,
                verified_chunks: total_chunks,
                file_hash_hex,
                integrity_ok: true,
                ram_warning: total_size > RAM_WARNING_BYTES,
                error: None,
            },
            outgoing_chunks,
            next_send_index: 0,
            incoming_chunks: HashMap::new(),
        }
    }

    pub fn new_incoming(
        transfer_id: String,
        session_id: String,
        file_name: String,
        mime_type: String,
        total_size: u64,
        chunk_size: usize,
        total_chunks: u32,
        file_hash_hex: String,
    ) -> Self {
        Self {
            snapshot: FileTransferSnapshot {
                transfer_id,
                session_id,
                direction: TransferDirection::Incoming,
                status: TransferStatus::AwaitingConsent,
                file_name: sanitize_file_name(&file_name),
                mime_type: sanitize_mime(&mime_type),
                total_size,
                chunk_size: chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE),
                total_chunks,
                completed_chunks: 0,
                verified_chunks: 0,
                file_hash_hex,
                integrity_ok: true,
                ram_warning: total_size > RAM_WARNING_BYTES,
                error: None,
            },
            outgoing_chunks: Vec::new(),
            next_send_index: 0,
            incoming_chunks: HashMap::new(),
        }
    }

    /// Pop the next outgoing chunk along with its BLAKE3 hash (base64 payload).
    pub fn next_outgoing_chunk(&mut self) -> CoreResult<Option<(u32, String, String)>> {
        if self.snapshot.status == TransferStatus::Completed {
            return Ok(None);
        }
        if !matches!(
            self.snapshot.status,
            TransferStatus::Accepted | TransferStatus::Transferring
        ) {
            return Err(CoreError::TransferNotAccepted);
        }

        let idx = self.next_send_index;
        if idx >= self.snapshot.total_chunks {
            self.snapshot.status = TransferStatus::Completed;
            return Ok(None);
        }

        self.snapshot.status = TransferStatus::Transferring;
        let bytes = &self.outgoing_chunks[idx as usize];
        let hash_hex = hex::encode(blake3::hash(bytes).as_bytes());
        let data_b64 = STANDARD.encode(bytes);

        self.next_send_index += 1;
        self.snapshot.completed_chunks = self.next_send_index;
        if self.next_send_index >= self.snapshot.total_chunks {
            self.snapshot.status = TransferStatus::Completed;
        }

        Ok(Some((idx, data_b64, hash_hex)))
    }

    /// Verify and store a single incoming chunk. Rejects any tampered or corrupted chunk.
    pub fn receive_chunk(
        &mut self,
        index: u32,
        data_b64: &str,
        expected_chunk_hash_hex: &str,
    ) -> CoreResult<()> {
        if !matches!(
            self.snapshot.status,
            TransferStatus::Accepted | TransferStatus::Transferring
        ) {
            return Err(CoreError::TransferNotAccepted);
        }
        if index >= self.snapshot.total_chunks {
            return Err(CoreError::ChunkIntegrityFailed { index });
        }

        let bytes = STANDARD.decode(data_b64).map_err(|_| {
            self.snapshot.status = TransferStatus::IntegrityFailed;
            self.snapshot.integrity_ok = false;
            self.snapshot.error = Some(format!("Invalid chunk encoding at index {index}"));
            CoreError::ChunkIntegrityFailed { index }
        })?;

        let actual_hash = hex::encode(blake3::hash(&bytes).as_bytes());
        if !constant_time_eq_hex(&actual_hash, expected_chunk_hash_hex) {
            self.snapshot.status = TransferStatus::IntegrityFailed;
            self.snapshot.integrity_ok = false;
            self.snapshot.error = Some(format!("Corrupted or modified chunk rejected at index {index}"));
            return Err(CoreError::ChunkIntegrityFailed { index });
        }

        self.snapshot.status = TransferStatus::Transferring;
        self.incoming_chunks.insert(index, bytes);
        let received = self.incoming_chunks.len() as u32;
        self.snapshot.completed_chunks = received;
        self.snapshot.verified_chunks = received;

        if received == self.snapshot.total_chunks {
            // Verify whole-file BLAKE3 digest once all chunks arrive.
            let mut hasher = blake3::Hasher::new();
            for i in 0..self.snapshot.total_chunks {
                if let Some(chunk) = self.incoming_chunks.get(&i) {
                    hasher.update(chunk);
                }
            }
            let full_hash = hex::encode(hasher.finalize().as_bytes());
            if constant_time_eq_hex(&full_hash, &self.snapshot.file_hash_hex) {
                self.snapshot.status = TransferStatus::Completed;
                self.snapshot.integrity_ok = true;
            } else {
                self.snapshot.status = TransferStatus::IntegrityFailed;
                self.snapshot.integrity_ok = false;
                self.snapshot.error = Some("Final file hash mismatch. Transfer rejected.".into());
                self.wipe_buffers();
                return Err(CoreError::ChunkIntegrityFailed { index });
            }
        }

        Ok(())
    }

    /// Assemble and return verified incoming bytes, then wipe RAM buffers.
    pub fn take_completed_bytes(&mut self) -> CoreResult<Vec<u8>> {
        if self.snapshot.direction != TransferDirection::Incoming
            || self.snapshot.status != TransferStatus::Completed
            || !self.snapshot.integrity_ok
        {
            return Err(CoreError::TransferNotAccepted);
        }

        let mut out = Vec::with_capacity(self.snapshot.total_size as usize);
        for i in 0..self.snapshot.total_chunks {
            let chunk = self
                .incoming_chunks
                .remove(&i)
                .ok_or(CoreError::ChunkIntegrityFailed { index: i })?;
            out.extend_from_slice(&chunk);
        }
        self.wipe_buffers();
        Ok(out)
    }

    /// Zeroize and clear all raw chunk buffers from RAM.
    pub fn wipe_buffers(&mut self) {
        for chunk in &mut self.outgoing_chunks {
            chunk.zeroize();
        }
        self.outgoing_chunks.clear();
        for (_, mut chunk) in self.incoming_chunks.drain() {
            chunk.zeroize();
        }
    }
}

impl Drop for FileTransferState {
    fn drop(&mut self) {
        self.wipe_buffers();
    }
}

fn sanitize_file_name(name: &str) -> String {
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("file")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "file".into()
    } else {
        cleaned
    }
}

fn sanitize_mime(mime: &str) -> String {
    let cleaned: String = mime
        .trim()
        .chars()
        .filter(|c| c.is_ascii_graphic() && *c != '<' && *c != '>')
        .take(80)
        .collect();
    if cleaned.is_empty() {
        "application/octet-stream".into()
    } else {
        cleaned
    }
}

fn constant_time_eq_hex(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x.to_ascii_lowercase() ^ y.to_ascii_lowercase();
    }
    diff == 0
}
