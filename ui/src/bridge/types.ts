// Exact TypeScript mirror of `hidetalk-core` Rust types.
// Keeping this mirror strictly aligned means the same API contract maps 1:1
// to Tauri IPC today and CraftUI signals tomorrow.

export type ConnectionMode = 'offline' | 'connecting' | 'direct_p2p' | 'relayed';
export type PrivacyMode = 'direct_p2p' | 'relay_only' | 'multi_hop_planned';
export type HandshakeState = 'awaiting_peer_accept' | 'ready';
export type MessageSender = 'self_peer' | 'remote_peer' | 'system';
export type TransferDirection = 'outgoing' | 'incoming';
export type TransferStatus =
  | 'awaiting_consent'
  | 'accepted'
  | 'transferring'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'integrity_failed';

export interface PublicIdentity {
  user_id: string;
  label: string;
  sign_pub_b64: string;
  dh_pub_b64: string;
  ephemeral: boolean;
}

export interface PrivacySettings {
  privacy_mode: PrivacyMode;
  send_typing_indicators: boolean;
  send_read_receipts: boolean;
  default_ttl_seconds: number | null;
  ram_only_mode: boolean;
  signaling_url: string;
  stun_urls: string[];
}

export interface ChatMessage {
  id: string;
  sender: MessageSender;
  body: string;
  sent_at_ms: number;
  expires_at_ms: number | null;
  read_by_peer: boolean;
  ratchet_epoch: number | null;
  ratchet_index: number | null;
}

export interface FileTransferSnapshot {
  transfer_id: string;
  session_id: string;
  direction: TransferDirection;
  status: TransferStatus;
  file_name: string;
  mime_type: string;
  total_size: number;
  chunk_size: number;
  total_chunks: number;
  completed_chunks: number;
  verified_chunks: number;
  file_hash_hex: string;
  integrity_ok: boolean;
  ram_warning: boolean;
  error: string | null;
}

export interface SessionSnapshot {
  session_id: string;
  room_id: string;
  role_initiator: boolean;
  handshake_state: HandshakeState;
  peer: PublicIdentity | null;
  safety_number: string | null;
  short_fingerprint: string | null;
  verified: boolean;
  connection_mode: ConnectionMode;
  peer_typing: boolean;
  ratchet_epoch: number;
  send_index: number;
  recv_index: number;
  messages: ChatMessage[];
  transfers: FileTransferSnapshot[];
  pending_invite_code: string | null;
  pending_invite_qr_svg: string | null;
}

export interface AppStateSnapshot {
  identity: PublicIdentity | null;
  settings: PrivacySettings;
  sessions: SessionSnapshot[];
}

export interface CreatedInvite {
  session_id: string;
  room_id: string;
  invite_code: string;
  invite_json: string;
  qr_svg: string;
}

export interface JoinedInvite {
  session_id: string;
  room_id: string;
  accept_code: string;
  accept_json: string;
  peer: PublicIdentity;
  safety_number: string;
  short_fingerprint: string;
}

export interface OutgoingEncrypted {
  session_id: string;
  wire_envelope_json: string;
  message: ChatMessage | null;
}

export interface OutgoingFileOffer {
  session_id: string;
  transfer: FileTransferSnapshot;
  wire_envelope_json: string;
}

export interface OutgoingFileChunk {
  session_id: string;
  transfer: FileTransferSnapshot;
  wire_envelope_json: string | null;
}

export interface FileAnswerOutput {
  transfer: FileTransferSnapshot;
  wire_envelope_json: string;
}

export interface CompletedFileOutput {
  file_name: string;
  mime_type: string;
  data_b64: string;
}

export type IncomingEvent =
  | { kind: 'message'; session_id: string; message: ChatMessage }
  | { kind: 'typing'; session_id: string; is_typing: boolean }
  | { kind: 'read_receipt'; session_id: string; message_id: string }
  | { kind: 'file_offer'; session_id: string; transfer: FileTransferSnapshot }
  | { kind: 'file_answer'; session_id: string; transfer_id: string; accepted: boolean }
  | { kind: 'file_chunk'; session_id: string; transfer: FileTransferSnapshot }
  | { kind: 'file_cancel'; session_id: string; transfer_id: string }
  | { kind: 'burn_notice'; session_id: string }
  | { kind: 'presence_ping'; session_id: string; sent_at_ms: number }
  | {
      kind: 'call_signal';
      session_id: string;
      call_id: string;
      signal_kind: string;
      payload_json: string;
    };

export type SignalFrame =
  | { type: 'join'; room_id: string }
  | { type: 'leave'; room_id: string }
  | { type: 'peer_joined'; room_id: string; peer_count: number }
  | { type: 'peer_left'; room_id: string; peer_count: number }
  | { type: 'relay'; room_id: string; payload_json: string }
  | { type: 'error'; message: string };
