//! Thin Tauri v2 adapter over `hidetalk_core::HideTalkService`.
//!
//! ZERO cryptography, session state, or business logic lives in this crate.
//! Swapping to CraftUI later only requires replacing this shell and `ui/`
//! with a thin CraftUI crate calling the exact same `HideTalkService` API.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use hidetalk_core::{
    AppStateSnapshot, ConnectionMode, CoreError, CreatedInvite, FileTransferSnapshot,
    HideTalkService, IncomingEvent, JoinedInvite, OutgoingEncrypted, OutgoingFileChunk,
    OutgoingFileOffer, PrivacySettings, PublicIdentity, SessionSnapshot,
};
use serde::Serialize;
use tauri::State;

struct SharedBackend(Mutex<HideTalkService>);

#[derive(Debug, Serialize)]
struct FileAnswerOutput {
    transfer: FileTransferSnapshot,
    wire_envelope_json: String,
}

#[derive(Debug, Serialize)]
struct CompletedFileOutput {
    file_name: String,
    mime_type: String,
    data_b64: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn map_err(err: CoreError) -> String {
    err.to_string()
}

fn lock_backend<'a>(state: &'a State<'_, SharedBackend>) -> Result<std::sync::MutexGuard<'a, HideTalkService>, String> {
    state.0.lock().map_err(|_| "backend state lock failed".to_string())
}

#[tauri::command]
fn get_snapshot(state: State<'_, SharedBackend>) -> Result<AppStateSnapshot, String> {
    Ok(lock_backend(&state)?.snapshot())
}

#[tauri::command]
fn init_identity(
    state: State<'_, SharedBackend>,
    label: String,
    ephemeral: bool,
) -> Result<PublicIdentity, String> {
    Ok(lock_backend(&state)?.init_identity(&label, ephemeral))
}

#[tauri::command]
fn reset_identity(
    state: State<'_, SharedBackend>,
    label: String,
    ephemeral: bool,
) -> Result<PublicIdentity, String> {
    Ok(lock_backend(&state)?.reset_identity(&label, ephemeral))
}

#[tauri::command]
fn update_settings(
    state: State<'_, SharedBackend>,
    settings: PrivacySettings,
) -> Result<PrivacySettings, String> {
    Ok(lock_backend(&state)?.update_settings(settings))
}

#[tauri::command]
fn create_invite(state: State<'_, SharedBackend>) -> Result<CreatedInvite, String> {
    lock_backend(&state)?.create_invite(now_ms()).map_err(map_err)
}

#[tauri::command]
fn join_invite(
    state: State<'_, SharedBackend>,
    invite_code: String,
) -> Result<JoinedInvite, String> {
    lock_backend(&state)?
        .join_invite(&invite_code, now_ms())
        .map_err(map_err)
}

#[tauri::command]
fn complete_handshake(
    state: State<'_, SharedBackend>,
    session_id: String,
    accept_code: String,
) -> Result<SessionSnapshot, String> {
    lock_backend(&state)?
        .complete_handshake(&session_id, &accept_code, now_ms())
        .map_err(map_err)
}

#[tauri::command]
fn set_peer_verified(
    state: State<'_, SharedBackend>,
    session_id: String,
    verified: bool,
) -> Result<SessionSnapshot, String> {
    lock_backend(&state)?
        .set_peer_verified(&session_id, verified)
        .map_err(map_err)
}

#[tauri::command]
fn set_connection_mode(
    state: State<'_, SharedBackend>,
    session_id: String,
    mode: ConnectionMode,
) -> Result<SessionSnapshot, String> {
    lock_backend(&state)?
        .set_connection_mode(&session_id, mode)
        .map_err(map_err)
}

#[tauri::command]
fn encrypt_text_message(
    state: State<'_, SharedBackend>,
    session_id: String,
    body: String,
) -> Result<OutgoingEncrypted, String> {
    lock_backend(&state)?
        .encrypt_text_message(&session_id, &body, now_ms())
        .map_err(map_err)
}

#[tauri::command]
fn encrypt_typing(
    state: State<'_, SharedBackend>,
    session_id: String,
    is_typing: bool,
) -> Result<Option<String>, String> {
    lock_backend(&state)?
        .encrypt_typing(&session_id, is_typing)
        .map_err(map_err)
}

#[tauri::command]
fn encrypt_read_receipt(
    state: State<'_, SharedBackend>,
    session_id: String,
    message_id: String,
) -> Result<Option<String>, String> {
    lock_backend(&state)?
        .encrypt_read_receipt(&session_id, &message_id)
        .map_err(map_err)
}

#[tauri::command]
fn encrypt_call_signal(
    state: State<'_, SharedBackend>,
    session_id: String,
    call_id: String,
    kind: String,
    payload_json: String,
) -> Result<String, String> {
    lock_backend(&state)?
        .encrypt_call_signal(&session_id, &call_id, &kind, &payload_json)
        .map_err(map_err)
}

#[tauri::command]
fn receive_wire_envelope(
    state: State<'_, SharedBackend>,
    wire_envelope_json: String,
) -> Result<IncomingEvent, String> {
    lock_backend(&state)?
        .receive_wire_envelope(&wire_envelope_json, now_ms())
        .map_err(map_err)
}

#[tauri::command]
fn create_file_offer(
    state: State<'_, SharedBackend>,
    session_id: String,
    file_name: String,
    mime_type: String,
    data_b64: String,
    chunk_size: Option<usize>,
) -> Result<OutgoingFileOffer, String> {
    let bytes = STANDARD
        .decode(&data_b64)
        .map_err(|_| "invalid base64 file payload".to_string())?;
    lock_backend(&state)?
        .create_file_offer(&session_id, &file_name, &mime_type, &bytes, chunk_size)
        .map_err(map_err)
}

#[tauri::command]
fn answer_file_offer(
    state: State<'_, SharedBackend>,
    session_id: String,
    transfer_id: String,
    accepted: bool,
) -> Result<FileAnswerOutput, String> {
    let (transfer, wire_envelope_json) = lock_backend(&state)?
        .answer_file_offer(&session_id, &transfer_id, accepted)
        .map_err(map_err)?;
    Ok(FileAnswerOutput {
        transfer,
        wire_envelope_json,
    })
}

#[tauri::command]
fn next_outgoing_chunk(
    state: State<'_, SharedBackend>,
    session_id: String,
    transfer_id: String,
) -> Result<OutgoingFileChunk, String> {
    lock_backend(&state)?
        .next_outgoing_chunk(&session_id, &transfer_id)
        .map_err(map_err)
}

#[tauri::command]
fn cancel_file_transfer(
    state: State<'_, SharedBackend>,
    session_id: String,
    transfer_id: String,
) -> Result<FileAnswerOutput, String> {
    let (transfer, wire_envelope_json) = lock_backend(&state)?
        .cancel_file_transfer(&session_id, &transfer_id)
        .map_err(map_err)?;
    Ok(FileAnswerOutput {
        transfer,
        wire_envelope_json,
    })
}

#[tauri::command]
fn take_completed_file(
    state: State<'_, SharedBackend>,
    session_id: String,
    transfer_id: String,
) -> Result<CompletedFileOutput, String> {
    let (file_name, mime_type, bytes) = lock_backend(&state)?
        .take_completed_file_bytes(&session_id, &transfer_id)
        .map_err(map_err)?;
    Ok(CompletedFileOutput {
        file_name,
        mime_type,
        data_b64: STANDARD.encode(bytes),
    })
}

#[tauri::command]
fn burn_session(
    state: State<'_, SharedBackend>,
    session_id: String,
) -> Result<Option<String>, String> {
    Ok(lock_backend(&state)?.burn_session(&session_id))
}

#[tauri::command]
fn burn_all_sessions(state: State<'_, SharedBackend>) -> Result<Vec<(String, String)>, String> {
    Ok(lock_backend(&state)?.burn_all_sessions())
}

#[tauri::command]
fn prune_expired_messages(state: State<'_, SharedBackend>) -> Result<usize, String> {
    Ok(lock_backend(&state)?.prune_expired_messages(now_ms()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(SharedBackend(Mutex::new(HideTalkService::new())))
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            init_identity,
            reset_identity,
            update_settings,
            create_invite,
            join_invite,
            complete_handshake,
            set_peer_verified,
            set_connection_mode,
            encrypt_text_message,
            encrypt_typing,
            encrypt_read_receipt,
            encrypt_call_signal,
            receive_wire_envelope,
            create_file_offer,
            answer_file_offer,
            next_outgoing_chunk,
            cancel_file_transfer,
            take_completed_file,
            burn_session,
            burn_all_sessions,
            prune_expired_messages,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HideTalk Tauri shell");
}
