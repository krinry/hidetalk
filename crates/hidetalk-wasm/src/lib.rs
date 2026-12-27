//! Thin WebAssembly adapter over `hidetalk_core::HideTalkService`.
//!
//! Exposes the exact same API surface as `src-tauri/src/lib.rs`, letting Web (Cloudflare),
//! Desktop (Tauri v2), Mobile (Tauri v2 Android/iOS), and future CraftUI all share one backend.

use base64::{engine::general_purpose::STANDARD, Engine};
use hidetalk_core::{
    ConnectionMode, CoreError, HideTalkService, PrivacySettings,
};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
struct FileAnswerOutput {
    transfer: hidetalk_core::FileTransferSnapshot,
    wire_envelope_json: String,
}

#[derive(Serialize)]
struct CompletedFileOutput {
    file_name: String,
    mime_type: String,
    data_b64: String,
}

fn now_ms() -> u64 {
    js_sys::Date::now() as u64
}

fn to_js_err(err: CoreError) -> JsValue {
    JsValue::from_str(&err.to_string())
}

fn to_json<T: Serialize>(value: &T) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub struct WasmBackend {
    inner: HideTalkService,
}

#[wasm_bindgen]
impl WasmBackend {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            inner: HideTalkService::new(),
        }
    }

    pub fn get_snapshot(&self) -> Result<String, JsValue> {
        to_json(&self.inner.snapshot())
    }

    pub fn init_identity(&mut self, label: &str, ephemeral: bool) -> Result<String, JsValue> {
        to_json(&self.inner.init_identity(label, ephemeral))
    }

    pub fn reset_identity(&mut self, label: &str, ephemeral: bool) -> Result<String, JsValue> {
        to_json(&self.inner.reset_identity(label, ephemeral))
    }

    pub fn update_settings(&mut self, settings_json: &str) -> Result<String, JsValue> {
        let settings: PrivacySettings = serde_json::from_str(settings_json)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        to_json(&self.inner.update_settings(settings))
    }

    pub fn create_invite(&mut self) -> Result<String, JsValue> {
        let invite = self.inner.create_invite(now_ms()).map_err(to_js_err)?;
        to_json(&invite)
    }

    pub fn join_invite(&mut self, invite_code: &str) -> Result<String, JsValue> {
        let joined = self
            .inner
            .join_invite(invite_code, now_ms())
            .map_err(to_js_err)?;
        to_json(&joined)
    }

    pub fn complete_handshake(
        &mut self,
        session_id: &str,
        accept_code: &str,
    ) -> Result<String, JsValue> {
        let snap = self
            .inner
            .complete_handshake(session_id, accept_code, now_ms())
            .map_err(to_js_err)?;
        to_json(&snap)
    }

    pub fn set_peer_verified(&mut self, session_id: &str, verified: bool) -> Result<String, JsValue> {
        let snap = self
            .inner
            .set_peer_verified(session_id, verified)
            .map_err(to_js_err)?;
        to_json(&snap)
    }

    pub fn set_connection_mode(&mut self, session_id: &str, mode_json: &str) -> Result<String, JsValue> {
        let mode: ConnectionMode = serde_json::from_str(mode_json)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        let snap = self
            .inner
            .set_connection_mode(session_id, mode)
            .map_err(to_js_err)?;
        to_json(&snap)
    }

    pub fn encrypt_text_message(&mut self, session_id: &str, body: &str) -> Result<String, JsValue> {
        let out = self
            .inner
            .encrypt_text_message(session_id, body, now_ms())
            .map_err(to_js_err)?;
        to_json(&out)
    }

    pub fn encrypt_typing(&mut self, session_id: &str, is_typing: bool) -> Result<String, JsValue> {
        let out = self
            .inner
            .encrypt_typing(session_id, is_typing)
            .map_err(to_js_err)?;
        to_json(&out)
    }

    pub fn encrypt_read_receipt(
        &mut self,
        session_id: &str,
        message_id: &str,
    ) -> Result<String, JsValue> {
        let out = self
            .inner
            .encrypt_read_receipt(session_id, message_id)
            .map_err(to_js_err)?;
        to_json(&out)
    }

    pub fn encrypt_call_signal(
        &mut self,
        session_id: &str,
        call_id: &str,
        kind: &str,
        payload_json: &str,
    ) -> Result<String, JsValue> {
        self.inner
            .encrypt_call_signal(session_id, call_id, kind, payload_json)
            .map_err(to_js_err)
    }

    pub fn receive_wire_envelope(&mut self, wire_envelope_json: &str) -> Result<String, JsValue> {
        let ev = self
            .inner
            .receive_wire_envelope(wire_envelope_json, now_ms())
            .map_err(to_js_err)?;
        to_json(&ev)
    }

    pub fn create_file_offer(
        &mut self,
        session_id: &str,
        file_name: &str,
        mime_type: &str,
        data_b64: &str,
        chunk_size: Option<usize>,
    ) -> Result<String, JsValue> {
        let bytes = STANDARD
            .decode(data_b64)
            .map_err(|_| JsValue::from_str("invalid base64 file payload"))?;
        let out = self
            .inner
            .create_file_offer(session_id, file_name, mime_type, &bytes, chunk_size)
            .map_err(to_js_err)?;
        to_json(&out)
    }

    pub fn answer_file_offer(
        &mut self,
        session_id: &str,
        transfer_id: &str,
        accepted: bool,
    ) -> Result<String, JsValue> {
        let (transfer, wire_envelope_json) = self
            .inner
            .answer_file_offer(session_id, transfer_id, accepted)
            .map_err(to_js_err)?;
        to_json(&FileAnswerOutput {
            transfer,
            wire_envelope_json,
        })
    }

    pub fn next_outgoing_chunk(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> Result<String, JsValue> {
        let out = self
            .inner
            .next_outgoing_chunk(session_id, transfer_id)
            .map_err(to_js_err)?;
        to_json(&out)
    }

    pub fn cancel_file_transfer(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> Result<String, JsValue> {
        let (transfer, wire_envelope_json) = self
            .inner
            .cancel_file_transfer(session_id, transfer_id)
            .map_err(to_js_err)?;
        to_json(&FileAnswerOutput {
            transfer,
            wire_envelope_json,
        })
    }

    pub fn take_completed_file(
        &mut self,
        session_id: &str,
        transfer_id: &str,
    ) -> Result<String, JsValue> {
        let (file_name, mime_type, bytes) = self
            .inner
            .take_completed_file_bytes(session_id, transfer_id)
            .map_err(to_js_err)?;
        to_json(&CompletedFileOutput {
            file_name,
            mime_type,
            data_b64: STANDARD.encode(bytes),
        })
    }

    pub fn burn_session(&mut self, session_id: &str) -> Result<String, JsValue> {
        to_json(&self.inner.burn_session(session_id))
    }

    pub fn burn_all_sessions(&mut self) -> Result<String, JsValue> {
        to_json(&self.inner.burn_all_sessions())
    }

    pub fn prune_expired_messages(&mut self) -> Result<usize, JsValue> {
        Ok(self.inner.prune_expired_messages(now_ms()))
    }
}
