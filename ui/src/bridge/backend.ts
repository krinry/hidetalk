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

interface WasmBackendInstance {
  get_snapshot(): string;
  init_identity(label: string, ephemeral: boolean): string;
  reset_identity(label: string, ephemeral: boolean): string;
  update_settings(settingsJson: string): string;
  create_invite(): string;
  join_invite(inviteCode: string): string;
  complete_handshake(sessionId: string, acceptCode: string): string;
  set_peer_verified(sessionId: string, verified: boolean): string;
  set_connection_mode(sessionId: string, modeJson: string): string;
  encrypt_text_message(sessionId: string, body: string): string;
  encrypt_typing(sessionId: string, isTyping: boolean): string;
  encrypt_read_receipt(sessionId: string, messageId: string): string;
  encrypt_call_signal(
    sessionId: string,
    callId: string,
    kind: string,
    payloadJson: string
  ): string;
  receive_wire_envelope(wireEnvelopeJson: string): string;
  create_file_offer(
    sessionId: string,
    fileName: string,
    mimeType: string,
    dataB64: string,
    chunkSize?: number | null
  ): string;
  answer_file_offer(sessionId: string, transferId: string, accepted: boolean): string;
  next_outgoing_chunk(sessionId: string, transferId: string): string;
  cancel_file_transfer(sessionId: string, transferId: string): string;
  take_completed_file(sessionId: string, transferId: string): string;
  burn_session(sessionId: string): string;
  burn_all_sessions(): string;
  prune_expired_messages(): number;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

let wasmPromise: Promise<WasmBackendInstance> | null = null;

async function getWasmBackend(): Promise<WasmBackendInstance> {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const modUrl = '/wasm/hidetalk_wasm.js';
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        default: () => Promise<unknown>;
        WasmBackend: new () => WasmBackendInstance;
      };
      await mod.default();
      return new mod.WasmBackend();
    })();
  }
  return wasmPromise;
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

/**
 * Unified backend adapter:
 * - Inside Tauri v2 (Windows/macOS/Linux/Android/iOS): calls Rust `src-tauri` IPC.
 * - Inside Web browsers (Cloudflare Workers Static Assets): calls `hidetalk-wasm`.
 *
 * Both run the exact same `hidetalk-core` Rust backend with zero JS crypto or storage.
 */
export const backend = {
  async ensureReady(): Promise<'tauri' | 'wasm'> {
    if (isTauriRuntime()) return 'tauri';
    await getWasmBackend();
    return 'wasm';
  },

  async getSnapshot(): Promise<AppStateSnapshot> {
    if (isTauriRuntime()) return invoke<AppStateSnapshot>('get_snapshot');
    return parseJson(await (await getWasmBackend()).get_snapshot());
  },

  async initIdentity(label: string, ephemeral: boolean): Promise<PublicIdentity> {
    if (isTauriRuntime()) return invoke<PublicIdentity>('init_identity', { label, ephemeral });
    return parseJson(await (await getWasmBackend()).init_identity(label, ephemeral));
  },

  async resetIdentity(label: string, ephemeral: boolean): Promise<PublicIdentity> {
    if (isTauriRuntime()) return invoke<PublicIdentity>('reset_identity', { label, ephemeral });
    return parseJson(await (await getWasmBackend()).reset_identity(label, ephemeral));
  },

  async updateSettings(settings: PrivacySettings): Promise<PrivacySettings> {
    if (isTauriRuntime()) return invoke<PrivacySettings>('update_settings', { settings });
    return parseJson(await (await getWasmBackend()).update_settings(JSON.stringify(settings)));
  },

  async createInvite(): Promise<CreatedInvite> {
    if (isTauriRuntime()) return invoke<CreatedInvite>('create_invite');
    return parseJson(await (await getWasmBackend()).create_invite());
  },

  async joinInvite(inviteCode: string): Promise<JoinedInvite> {
    if (isTauriRuntime()) return invoke<JoinedInvite>('join_invite', { inviteCode });
    return parseJson(await (await getWasmBackend()).join_invite(inviteCode));
  },

  async completeHandshake(sessionId: string, acceptCode: string): Promise<SessionSnapshot> {
    if (isTauriRuntime()) {
      return invoke<SessionSnapshot>('complete_handshake', { sessionId, acceptCode });
    }
    return parseJson(
      await (await getWasmBackend()).complete_handshake(sessionId, acceptCode)
    );
  },

  async setPeerVerified(sessionId: string, verified: boolean): Promise<SessionSnapshot> {
    if (isTauriRuntime()) {
      return invoke<SessionSnapshot>('set_peer_verified', { sessionId, verified });
    }
    return parseJson(await (await getWasmBackend()).set_peer_verified(sessionId, verified));
  },

  async setConnectionMode(sessionId: string, mode: ConnectionMode): Promise<SessionSnapshot> {
    if (isTauriRuntime()) {
      return invoke<SessionSnapshot>('set_connection_mode', { sessionId, mode });
    }
    return parseJson(
      await (await getWasmBackend()).set_connection_mode(sessionId, JSON.stringify(mode))
    );
  },

  async encryptTextMessage(sessionId: string, body: string): Promise<OutgoingEncrypted> {
    if (isTauriRuntime()) {
      return invoke<OutgoingEncrypted>('encrypt_text_message', { sessionId, body });
    }
    return parseJson(await (await getWasmBackend()).encrypt_text_message(sessionId, body));
  },

  async encryptTyping(sessionId: string, isTyping: boolean): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('encrypt_typing', { sessionId, isTyping });
    }
    return parseJson(await (await getWasmBackend()).encrypt_typing(sessionId, isTyping));
  },

  async encryptReadReceipt(sessionId: string, messageId: string): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('encrypt_read_receipt', { sessionId, messageId });
    }
    return parseJson(
      await (await getWasmBackend()).encrypt_read_receipt(sessionId, messageId)
    );
  },

  async encryptCallSignal(
    sessionId: string,
    callId: string,
    kind: string,
    payloadJson: string
  ): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>('encrypt_call_signal', {
        sessionId,
        callId,
        kind,
        payloadJson,
      });
    }
    return (await getWasmBackend()).encrypt_call_signal(
      sessionId,
      callId,
      kind,
      payloadJson
    );
  },

  async receiveWireEnvelope(wireEnvelopeJson: string): Promise<IncomingEvent> {
    if (isTauriRuntime()) {
      return invoke<IncomingEvent>('receive_wire_envelope', { wireEnvelopeJson });
    }
    return parseJson(
      await (await getWasmBackend()).receive_wire_envelope(wireEnvelopeJson)
    );
  },

  async createFileOffer(
    sessionId: string,
    fileName: string,
    mimeType: string,
    dataB64: string,
    chunkSize?: number
  ): Promise<OutgoingFileOffer> {
    if (isTauriRuntime()) {
      return invoke<OutgoingFileOffer>('create_file_offer', {
        sessionId,
        fileName,
        mimeType,
        dataB64,
        chunkSize: chunkSize ?? null,
      });
    }
    return parseJson(
      await (await getWasmBackend()).create_file_offer(
        sessionId,
        fileName,
        mimeType,
        dataB64,
        chunkSize ?? null
      )
    );
  },

  async answerFileOffer(
    sessionId: string,
    transferId: string,
    accepted: boolean
  ): Promise<FileAnswerOutput> {
    if (isTauriRuntime()) {
      return invoke<FileAnswerOutput>('answer_file_offer', {
        sessionId,
        transferId,
        accepted,
      });
    }
    return parseJson(
      await (await getWasmBackend()).answer_file_offer(sessionId, transferId, accepted)
    );
  },

  async nextOutgoingChunk(sessionId: string, transferId: string): Promise<OutgoingFileChunk> {
    if (isTauriRuntime()) {
      return invoke<OutgoingFileChunk>('next_outgoing_chunk', { sessionId, transferId });
    }
    return parseJson(
      await (await getWasmBackend()).next_outgoing_chunk(sessionId, transferId)
    );
  },

  async cancelFileTransfer(sessionId: string, transferId: string): Promise<FileAnswerOutput> {
    if (isTauriRuntime()) {
      return invoke<FileAnswerOutput>('cancel_file_transfer', { sessionId, transferId });
    }
    return parseJson(
      await (await getWasmBackend()).cancel_file_transfer(sessionId, transferId)
    );
  },

  async takeCompletedFile(
    sessionId: string,
    transferId: string
  ): Promise<CompletedFileOutput> {
    if (isTauriRuntime()) {
      return invoke<CompletedFileOutput>('take_completed_file', { sessionId, transferId });
    }
    return parseJson(
      await (await getWasmBackend()).take_completed_file(sessionId, transferId)
    );
  },

  async burnSession(sessionId: string): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('burn_session', { sessionId });
    }
    return parseJson(await (await getWasmBackend()).burn_session(sessionId));
  },

  async burnAllSessions(): Promise<[string, string][]> {
    if (isTauriRuntime()) return invoke<[string, string][]>('burn_all_sessions');
    return parseJson(await (await getWasmBackend()).burn_all_sessions());
  },

  async pruneExpiredMessages(): Promise<number> {
    if (isTauriRuntime()) return invoke<number>('prune_expired_messages');
    return (await getWasmBackend()).prune_expired_messages();
  },
};
