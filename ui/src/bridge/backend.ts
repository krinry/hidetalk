import { invoke } from '@tauri-apps/api/core';
import type {
  AppStateSnapshot,
  CompletedFileOutput,
  ConnectionMode,
  CreatedInvite,
  FileAnswerOutput,
  IncomingEvent,
  JoinedInvite,
  OutgoingEncrypted,
  OutgoingFileChunk,
  OutgoingFileOffer,
  PrivacySettings,
  PublicIdentity,
  SessionSnapshot,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(
      'Tauri backend runtime not detected. Launch via "cargo tauri dev" (or add a WASM adapter for standalone browser mode).'
    );
  }
  return invoke<T>(cmd, args);
}

/**
 * Single typed frontend adapter over the shared Rust `HideTalkService`.
 * Zero crypto or session state is stored in JS/localStorage/IndexedDB.
 */
export const backend = {
  getSnapshot: () => call<AppStateSnapshot>('get_snapshot'),
  initIdentity: (label: string, ephemeral: boolean) =>
    call<PublicIdentity>('init_identity', { label, ephemeral }),
  resetIdentity: (label: string, ephemeral: boolean) =>
    call<PublicIdentity>('reset_identity', { label, ephemeral }),
  updateSettings: (settings: PrivacySettings) =>
    call<PrivacySettings>('update_settings', { settings }),
  createInvite: () => call<CreatedInvite>('create_invite'),
  joinInvite: (inviteCode: string) =>
    call<JoinedInvite>('join_invite', { inviteCode }),
  completeHandshake: (sessionId: string, acceptCode: string) =>
    call<SessionSnapshot>('complete_handshake', { sessionId, acceptCode }),
  setPeerVerified: (sessionId: string, verified: boolean) =>
    call<SessionSnapshot>('set_peer_verified', { sessionId, verified }),
  setConnectionMode: (sessionId: string, mode: ConnectionMode) =>
    call<SessionSnapshot>('set_connection_mode', { sessionId, mode }),
  encryptTextMessage: (sessionId: string, body: string) =>
    call<OutgoingEncrypted>('encrypt_text_message', { sessionId, body }),
  encryptTyping: (sessionId: string, isTyping: boolean) =>
    call<string | null>('encrypt_typing', { sessionId, isTyping }),
  encryptReadReceipt: (sessionId: string, messageId: string) =>
    call<string | null>('encrypt_read_receipt', { sessionId, messageId }),
  encryptCallSignal: (
    sessionId: string,
    callId: string,
    kind: string,
    payloadJson: string
  ) =>
    call<string>('encrypt_call_signal', {
      sessionId,
      callId,
      kind,
      payloadJson,
    }),
  receiveWireEnvelope: (wireEnvelopeJson: string) =>
    call<IncomingEvent>('receive_wire_envelope', { wireEnvelopeJson }),
  createFileOffer: (
    sessionId: string,
    fileName: string,
    mimeType: string,
    dataB64: string,
    chunkSize?: number
  ) =>
    call<OutgoingFileOffer>('create_file_offer', {
      sessionId,
      fileName,
      mimeType,
      dataB64,
      chunkSize: chunkSize ?? null,
    }),
  answerFileOffer: (sessionId: string, transferId: string, accepted: boolean) =>
    call<FileAnswerOutput>('answer_file_offer', {
      sessionId,
      transferId,
      accepted,
    }),
  nextOutgoingChunk: (sessionId: string, transferId: string) =>
    call<OutgoingFileChunk>('next_outgoing_chunk', { sessionId, transferId }),
  cancelFileTransfer: (sessionId: string, transferId: string) =>
    call<FileAnswerOutput>('cancel_file_transfer', { sessionId, transferId }),
  takeCompletedFile: (sessionId: string, transferId: string) =>
    call<CompletedFileOutput>('take_completed_file', { sessionId, transferId }),
  burnSession: (sessionId: string) =>
    call<string | null>('burn_session', { sessionId }),
  burnAllSessions: () => call<[string, string][]>('burn_all_sessions'),
  pruneExpiredMessages: () => call<number>('prune_expired_messages'),
};
