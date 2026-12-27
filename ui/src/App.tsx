import { useCallback, useEffect, useRef, useState } from 'react';
import { backend, isTauriRuntime } from './bridge/backend';
import type { AppStateSnapshot, PrivacySettings, SessionSnapshot } from './bridge/types';
import { CallOverlay } from './screens/CallOverlay';
import { FileTransferSheet, type TransferMetric } from './screens/FileTransferSheet';
import { OnboardingScreen } from './screens/OnboardingScreen';
import { PairVerifyModal } from './screens/PairVerifyModal';
import { SettingsModal } from './screens/SettingsModal';
import {
  CallManager,
  DataChannelManager,
  defaultSignalingUrlForRuntime,
  normalizeSignalingUrl,
  SignalingClient,
} from './transport/p2p';
import {
  base64ToUint8Array,
  bytesToBase64,
  connectionBadgeLabel,
  formatTime,
} from './utils/format';

export default function App() {
  const [backendReady, setBackendReady] = useState(isTauriRuntime());
  const [runtimeLabel, setRuntimeLabel] = useState(
    isTauriRuntime() ? 'tauri-native (hidetalk-core)' : 'loading wasm...'
  );
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [snapshot, setSnapshot] = useState<AppStateSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [pairModalOpen, setPairModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [filesModalOpen, setFilesModalOpen] = useState(false);
  const [pendingAcceptCodes, setPendingAcceptCodes] = useState<Record<string, string>>({});
  const [transferMetrics, setTransferMetrics] = useState<Record<string, TransferMetric>>({});

  const [draftMessage, setDraftMessage] = useState('');
  const [activeCallSessionId, setActiveCallSessionId] = useState<string | null>(null);
  const [callWithVideo, setCallWithVideo] = useState(false);
  const [callMuted, setCallMuted] = useState(false);
  const [callCameraOff, setCallCameraOff] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [callError, setCallError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const snapshotRef = useRef<AppStateSnapshot | null>(null);
  const signalRef = useRef<SignalingClient | null>(null);
  const dataChannelRef = useRef<DataChannelManager | null>(null);
  const callManagerRef = useRef<CallManager | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const transferTimingRef = useRef<Map<string, { startMs: number; lastUiMs: number }>>(new Map());
  const snapshotRefreshTimerRef = useRef<number | null>(null);

  snapshotRef.current = snapshot;

  // Prefer direct WebRTC DataChannel whenever open; fall back to encrypted signaling relay only
  // while DataChannel negotiation is still in progress.
  const sendEncryptedPayload = useCallback(
    (sessionId: string, roomId: string, wireEnvelopeJson: string) => {
      if (dataChannelRef.current?.send(sessionId, wireEnvelopeJson)) {
        return true;
      }
      return signalRef.current?.sendRelay(roomId, wireEnvelopeJson) ?? false;
    },
    []
  );

  // Backpressure-aware sender for chunked file transfers so SCTP/WebSocket queues never overflow.
  const sendEncryptedPayloadBackpressure = useCallback(
    async (
      sessionId: string,
      roomId: string,
      wireEnvelopeJson: string
    ): Promise<'direct_p2p' | 'relayed' | 'signal_relay' | null> => {
      if (dataChannelRef.current?.isOpen(sessionId)) {
        const sent = await dataChannelRef.current.sendWithBackpressure(sessionId, wireEnvelopeJson);
        if (sent) {
          const mode = snapshotRef.current?.sessions.find((s) => s.session_id === sessionId)?.connection_mode;
          return mode === 'relayed' ? 'relayed' : 'direct_p2p';
        }
      }
      const relayed = await signalRef.current?.sendRelayWithBackpressure(roomId, wireEnvelopeJson);
      return relayed ? 'signal_relay' : null;
    },
    []
  );

  const refreshSnapshot = useCallback(async () => {
    if (!backendReady) return;
    const next = await backend.getSnapshot();
    setSnapshot(next);
    setActiveSessionId((prev) => {
      if (prev && next.sessions.some((s) => s.session_id === prev)) return prev;
      return next.sessions[0]?.session_id ?? null;
    });
  }, [backendReady]);

  // Apply theme attribute to document root (both modes verified for WCAG AA contrast).
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Escape key closes open dialogs (keyboard accessibility).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (pairModalOpen) setPairModalOpen(false);
      else if (settingsModalOpen) setSettingsModalOpen(false);
      else if (filesModalOpen) setFilesModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pairModalOpen, settingsModalOpen, filesModalOpen]);

  // Coalesce rapid snapshot refreshes (e.g. during chunked file transfers) to avoid 100+ full
  // WASM->JSON->React re-renders per file while keeping progress bars responsive.
  const scheduleRefreshSnapshot = useCallback(() => {
    if (snapshotRefreshTimerRef.current !== null) return;
    snapshotRefreshTimerRef.current = window.setTimeout(() => {
      snapshotRefreshTimerRef.current = null;
      void refreshSnapshot();
    }, 120);
  }, [refreshSnapshot]);

  const recordTransferProgress = useCallback(
    (
      transferId: string,
      completedChunks: number,
      totalChunks: number,
      totalSize: number,
      via: TransferMetric['via'],
      force = false
    ) => {
      const now = performance.now();
      let timing = transferTimingRef.current.get(transferId);
      if (!timing || completedChunks <= 1) {
        timing = { startMs: now, lastUiMs: 0 };
        transferTimingRef.current.set(transferId, timing);
      }
      if (!force && now - timing.lastUiMs < 120 && completedChunks < totalChunks) {
        return;
      }
      timing.lastUiMs = now;
      const elapsedSec = Math.max(0.05, (now - timing.startMs) / 1000);
      const ratio = totalChunks > 0 ? Math.min(1, completedChunks / totalChunks) : 0;
      const doneBytes = totalSize * ratio;
      const speedBps = doneBytes / elapsedSec;
      const remainingBytes = Math.max(0, totalSize - doneBytes);
      const etaSeconds = speedBps > 0 ? remainingBytes / speedBps : -1;

      setTransferMetrics((prev) => ({
        ...prev,
        [transferId]: { speedBps, etaSeconds, via },
      }));
    },
    []
  );

  // Helper to send an encrypted file's remaining chunks with backpressure and throttled progress.
  const pumpOutgoingChunks = useCallback(
    async (sessionId: string, roomId: string, transferId: string) => {
      try {
        while (true) {
          const res = await backend.nextOutgoingChunk(sessionId, transferId);
          if (!res.wire_envelope_json) break;
          const via = await sendEncryptedPayloadBackpressure(
            sessionId,
            roomId,
            res.wire_envelope_json
          );
          if (!via) {
            setError('Connection dropped while sending file chunk. Transfer paused.');
            break;
          }
          const t = res.transfer;
          const isLast = t.completed_chunks >= t.total_chunks || t.status === 'completed';
          recordTransferProgress(
            transferId,
            t.completed_chunks,
            t.total_chunks,
            t.total_size,
            via,
            isLast || t.completed_chunks === 1
          );
          if (isLast) {
            await refreshSnapshot();
          } else {
            scheduleRefreshSnapshot();
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'File transfer failed while sending.');
      } finally {
        await refreshSnapshot();
      }
    },
    [recordTransferProgress, refreshSnapshot, scheduleRefreshSnapshot, sendEncryptedPayloadBackpressure]
  );

  // Decrypt and process an incoming encrypted WireEnvelope from either DataChannel or signaling.
  const handleIncomingEnvelope = useCallback(
    async (roomId: string, payloadJson: string) => {
      try {
        const event = await backend.receiveWireEnvelope(payloadJson);
        if (event.kind === 'file_chunk') {
          const t = event.transfer;
          const mode = snapshotRef.current?.sessions.find(
            (s) => s.session_id === event.session_id
          )?.connection_mode;
          const via: TransferMetric['via'] =
            dataChannelRef.current?.isOpen(event.session_id)
              ? mode === 'relayed'
                ? 'relayed'
                : 'direct_p2p'
              : 'signal_relay';
          const isFinal =
            t.status === 'completed' ||
            t.status === 'integrity_failed' ||
            t.status === 'cancelled';
          recordTransferProgress(
            t.transfer_id,
            t.completed_chunks,
            t.total_chunks,
            t.total_size,
            via,
            isFinal || t.completed_chunks === 1
          );
          if (isFinal) {
            await refreshSnapshot();
          } else {
            scheduleRefreshSnapshot();
          }
          return;
        }
        if (event.kind === 'message') {
          const receipt = await backend.encryptReadReceipt(event.session_id, event.message.id);
          if (receipt) {
            sendEncryptedPayload(event.session_id, roomId, receipt);
          }
        } else if (event.kind === 'file_offer') {
          setFilesModalOpen(true);
          setNotice(`Incoming file offer: ${event.transfer.file_name}`);
        } else if (event.kind === 'file_answer' && event.accepted) {
          void pumpOutgoingChunks(event.session_id, roomId, event.transfer_id);
        } else if (event.kind === 'burn_notice') {
          dataChannelRef.current?.close(event.session_id);
          signalRef.current?.leave(roomId);
          setNotice('Session burned and wiped from RAM.');
        } else if (event.kind === 'call_signal') {
          const settings = snapshotRef.current?.settings;
          if (!settings) return;
          if (
            event.signal_kind === 'dc_offer' ||
            event.signal_kind === 'dc_answer' ||
            event.signal_kind === 'dc_ice'
          ) {
            await dataChannelRef.current?.handleSignal(
              event.session_id,
              settings,
              event.signal_kind,
              event.payload_json
            );
            return;
          }
          if (event.signal_kind === 'offer') {
            setActiveCallSessionId(event.session_id);
            const wantsVideo = event.payload_json.includes('m=video');
            setCallWithVideo(wantsVideo);
            setCallError(null);
          }
          await callManagerRef.current?.handleSignal(
            settings,
            event.call_id,
            event.signal_kind,
            event.payload_json,
            (stream) => setLocalStream(stream)
          );
        }
        await refreshSnapshot();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to decrypt incoming frame.');
      }
    },
    [
      pumpOutgoingChunks,
      recordTransferProgress,
      refreshSnapshot,
      scheduleRefreshSnapshot,
      sendEncryptedPayload,
    ]
  );

  // Initialize stateless signaling client, WebRTC DataChannel manager, and call manager.
  useEffect(() => {
    if (!backendReady) return;

    const signal = new SignalingClient({
      onSocketState: () => {},
      onError: (_roomId, message) => {
        setNotice(message);
      },
      onPeerCount: async (roomId, count) => {
        const session = snapshotRef.current?.sessions.find((s) => s.room_id === roomId);
        if (!session) return;
        if (count < 2 && !dataChannelRef.current?.isOpen(session.session_id)) {
          await backend.setConnectionMode(session.session_id, 'offline');
          await refreshSnapshot();
        } else if (count >= 2 && session.connection_mode === 'offline') {
          await backend.setConnectionMode(session.session_id, 'connecting');
          await refreshSnapshot();
        }
      },
      onPayload: async (roomId, payloadJson) => {
        const session = snapshotRef.current?.sessions.find((s) => s.room_id === roomId);
        if (!session) return;

        // Signed HandshakeAccept finishes the X25519 exchange, then initiator starts WebRTC DataChannel.
        if (payloadJson.startsWith('hta1:') && session.handshake_state === 'awaiting_peer_accept') {
          try {
            await backend.completeHandshake(session.session_id, payloadJson);
            await backend.setConnectionMode(session.session_id, 'connecting');
            await refreshSnapshot();
            const settings = snapshotRef.current?.settings;
            if (settings) {
              await dataChannelRef.current?.connectInitiator(session.session_id, settings);
            }
            setNotice('Handshake complete. Opening direct encrypted WebRTC channel...');
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Handshake completion failed.');
          }
          return;
        }

        await handleIncomingEnvelope(roomId, payloadJson);
      },
    });
    signalRef.current = signal;

    const dataChannel = new DataChannelManager({
      onSendSignal: async (sessionId, kind, payloadJson) => {
        const session = snapshotRef.current?.sessions.find((s) => s.session_id === sessionId);
        if (!session) return;
        const wire = await backend.encryptCallSignal(sessionId, 'dc', kind, payloadJson);
        signal.sendRelay(session.room_id, wire);
      },
      onMessage: (sessionId, payloadJson) => {
        const session = snapshotRef.current?.sessions.find((s) => s.session_id === sessionId);
        if (!session) return;
        void handleIncomingEnvelope(session.room_id, payloadJson);
      },
      onConnectionMode: async (sessionId, mode) => {
        await backend.setConnectionMode(sessionId, mode).catch(() => {});
        await refreshSnapshot();
      },
    });
    dataChannelRef.current = dataChannel;

    const callManager = new CallManager({
      onSendSignal: async (callId, kind, payloadJson) => {
        const sid = activeCallSessionId;
        const session =
          snapshotRef.current?.sessions.find((s) => s.session_id === sid) ??
          snapshotRef.current?.sessions[0];
        if (!session) return;
        const wire = await backend.encryptCallSignal(
          session.session_id,
          callId,
          kind,
          payloadJson
        );
        signal.sendRelay(session.room_id, wire);
      },
      onRemoteStream: (stream) => setRemoteStream(stream),
      onConnectionMode: async (mode) => {
        const sid = activeCallSessionId;
        if (!sid) return;
        await backend.setConnectionMode(sid, mode).catch(() => {});
        await refreshSnapshot();
      },
      onEnded: () => {
        setActiveCallSessionId(null);
        setLocalStream(null);
        setRemoteStream(null);
      },
      onError: (message) => setCallError(message),
    });
    callManagerRef.current = callManager;

    return () => {
      if (snapshotRefreshTimerRef.current !== null) {
        window.clearTimeout(snapshotRefreshTimerRef.current);
        snapshotRefreshTimerRef.current = null;
      }
      callManager.stop();
      dataChannel.closeAll();
      signal.closeAll();
    };
  }, [backendReady, refreshSnapshot, handleIncomingEnvelope, activeCallSessionId]);

  // Boot either Tauri IPC or browser WASM backend and load initial snapshot.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const mode = await backend.ensureReady();
        if (!active) return;
        setBackendReady(true);
        setRuntimeLabel(
          mode === 'tauri' ? 'tauri-native (hidetalk-core)' : 'web-wasm (hidetalk-core)'
        );
        const initial = await backend.getSnapshot();
        const autoUrl = defaultSignalingUrlForRuntime();
        if (initial.settings.signaling_url === 'ws://127.0.0.1:8787/ws' && autoUrl !== initial.settings.signaling_url) {
          await backend.updateSettings({ ...initial.settings, signaling_url: autoUrl });
          setSnapshot(await backend.getSnapshot());
        } else {
          setSnapshot(initial);
        }
      } catch (err) {
        if (!active) return;
        setBackendReady(false);
        setRuntimeLabel('backend unavailable');
        setError(err instanceof Error ? err.message : 'Failed to initialize backend.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Disappearing message TTL pruning loop (every 1s when sessions exist).
  useEffect(() => {
    if (!backendReady || !snapshot || snapshot.sessions.length === 0) return;
    const id = window.setInterval(() => {
      void backend.pruneExpiredMessages().then((removed) => {
        if (removed > 0) void refreshSnapshot();
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [backendReady, snapshot, refreshSnapshot]);

  const activeSession: SessionSnapshot | null =
    snapshot?.sessions.find((s) => s.session_id === activeSessionId) ?? null;

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [activeSession?.messages.length]);

  const handleCreateIdentity = async (
    label: string,
    ephemeral: boolean,
    signalingUrlInput: string
  ) => {
    setBusy(true);
    setError(null);
    try {
      if (snapshot && signalingUrlInput.trim()) {
        const normalizedUrl = normalizeSignalingUrl(signalingUrlInput);
        if (normalizedUrl !== snapshot.settings.signaling_url) {
          await backend.updateSettings({
            ...snapshot.settings,
            signaling_url: normalizedUrl,
          });
        }
      }
      await backend.initIdentity(label, ephemeral);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Keypair generation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleResetIdentity = async (label: string, ephemeral: boolean) => {
    setBusy(true);
    setError(null);
    try {
      signalRef.current?.closeAll();
      callManagerRef.current?.stop();
      setActiveCallSessionId(null);
      setPendingAcceptCodes({});
      await backend.resetIdentity(label, ephemeral);
      await refreshSnapshot();
      setNotice('Identity rotated and all previous sessions wiped from RAM.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Identity reset failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettings = async (next: PrivacySettings) => {
    setError(null);
    try {
      const prevUrl = snapshot?.settings.signaling_url;
      await backend.updateSettings(next);
      await refreshSnapshot();
      if (prevUrl && prevUrl !== next.signaling_url && snapshot) {
        for (const s of snapshot.sessions) {
          signalRef.current?.join(s.room_id, next.signaling_url);
        }
      }
      setNotice('Privacy settings updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings.');
    }
  };

  const handleCreateInvite = async () => {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const invite = await backend.createInvite();
      signalRef.current?.join(invite.room_id, snapshot.settings.signaling_url);
      await refreshSnapshot();
      setActiveSessionId(invite.session_id);
      setPairModalOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session invite.');
    } finally {
      setBusy(false);
    }
  };

  const handleJoinInvite = async (code: string) => {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const joined = await backend.joinInvite(code);
      setPendingAcceptCodes((prev) => ({ ...prev, [joined.session_id]: joined.accept_code }));
      signalRef.current?.join(joined.room_id, snapshot.settings.signaling_url);
      // Queued automatically while WebSocket connects, flushed on open.
      signalRef.current?.sendRelay(joined.room_id, joined.accept_code);
      await refreshSnapshot();
      setActiveSessionId(joined.session_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid invite code.');
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteHandshake = async (sessionId: string, acceptCode: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await backend.completeHandshake(sessionId, acceptCode);
      await backend.setConnectionMode(
        sessionId,
        snapshot?.settings.privacy_mode === 'relay_only' ? 'relayed' : 'direct_p2p'
      );
      if (next.room_id && snapshot) {
        signalRef.current?.join(next.room_id, snapshot.settings.signaling_url);
      }
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Handshake completion failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleVerified = async (sessionId: string, verified: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await backend.setPeerVerified(sessionId, verified);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Verification update failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession || !draftMessage.trim()) return;
    setError(null);
    try {
      const out = await backend.encryptTextMessage(activeSession.session_id, draftMessage);
      sendEncryptedPayload(activeSession.session_id, activeSession.room_id, out.wire_envelope_json);
      setDraftMessage('');
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message.');
    }
  };

  const handleDraftChange = (val: string) => {
    setDraftMessage(val);
    if (!activeSession || !snapshot?.settings.send_typing_indicators) return;
    if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    void backend.encryptTyping(activeSession.session_id, val.length > 0).then((wire) => {
      if (wire) sendEncryptedPayload(activeSession.session_id, activeSession.room_id, wire);
    });
    typingTimerRef.current = window.setTimeout(() => {
      void backend.encryptTyping(activeSession.session_id, false).then((wire) => {
        if (wire) sendEncryptedPayload(activeSession.session_id, activeSession.room_id, wire);
      });
    }, 1500);
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeSession) return;
    setError(null);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const b64 = bytesToBase64(buf);
      const offer = await backend.createFileOffer(
        activeSession.session_id,
        file.name,
        file.type || 'application/octet-stream',
        b64
      );
      sendEncryptedPayload(activeSession.session_id, activeSession.room_id, offer.wire_envelope_json);
      await refreshSnapshot();
      setFilesModalOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to prepare encrypted file offer.');
    }
  };

  const handleAnswerTransfer = async (transferId: string, accepted: boolean) => {
    if (!activeSession) return;
    setError(null);
    try {
      const res = await backend.answerFileOffer(activeSession.session_id, transferId, accepted);
      sendEncryptedPayload(activeSession.session_id, activeSession.room_id, res.wire_envelope_json);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to answer transfer.');
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    if (!activeSession) return;
    setError(null);
    try {
      const res = await backend.cancelFileTransfer(activeSession.session_id, transferId);
      sendEncryptedPayload(activeSession.session_id, activeSession.room_id, res.wire_envelope_json);
      await refreshSnapshot();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel transfer.');
    }
  };

  const handleSaveCompletedFile = async (transferId: string) => {
    if (!activeSession) return;
    setError(null);
    try {
      const file = await backend.takeCompletedFile(activeSession.session_id, transferId);
      const bytes = base64ToUint8Array(file.data_b64);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: file.mime_type });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.file_name;
      link.click();
      URL.revokeObjectURL(url);
      await refreshSnapshot();
      setNotice(`Saved verified file "${file.file_name}" and cleared RAM buffers.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save verified file.');
    }
  };

  const handleStartCall = async (withVideo: boolean) => {
    if (!activeSession || !snapshot || !callManagerRef.current) return;
    setCallError(null);
    setCallWithVideo(withVideo);
    setCallMuted(false);
    setCallCameraOff(false);
    setActiveCallSessionId(activeSession.session_id);
    try {
      const started = await callManagerRef.current.startCall(snapshot.settings, withVideo);
      setLocalStream(started.localStream);
    } catch (err) {
      setCallError(
        err instanceof Error ? err.message : 'Camera or microphone permission denied.'
      );
    }
  };

  const handleBurnSession = async (session: SessionSnapshot) => {
    const noticeWire = await backend.burnSession(session.session_id);
    if (noticeWire) {
      sendEncryptedPayload(session.session_id, session.room_id, noticeWire);
    }
    dataChannelRef.current?.close(session.session_id);
    signalRef.current?.leave(session.room_id);
    if (activeCallSessionId === session.session_id) {
      callManagerRef.current?.stop();
      setActiveCallSessionId(null);
    }
    await refreshSnapshot();
    setNotice('Session burned. Keys, messages, and buffers wiped from RAM.');
  };

  const handleEmergencyWipe = async () => {
    const notices = await backend.burnAllSessions();
    for (const [sid, wire] of notices) {
      const s = snapshot?.sessions.find((item) => item.session_id === sid);
      if (s) sendEncryptedPayload(sid, s.room_id, wire);
    }
    dataChannelRef.current?.closeAll();
    signalRef.current?.closeAll();
    callManagerRef.current?.stop();
    setActiveCallSessionId(null);
    setPendingAcceptCodes({});
    await refreshSnapshot();
    setNotice('Emergency exit complete: all active sessions wiped from RAM.');
  };

  if (loading) {
    return (
      <div className="onboarding-wrap">
        <div className="card" role="status">
          Initializing HideTalk core...
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand-group">
          <h1 className="brand-title">HideTalk</h1>
          <span className="badge badge-ok">RAM-Only</span>
          {snapshot?.identity && (
            <span className="badge mono" title={snapshot.identity.user_id}>
              ID: {snapshot.identity.user_id.slice(0, 10)}
            </span>
          )}
        </div>

        <nav className="top-actions" aria-label="Primary actions">
          {snapshot?.identity && (
            <button
              type="button"
              className="btn btn-compact"
              onClick={() => setPairModalOpen(true)}
            >
              New / Join Session
            </button>
          )}
          {snapshot && (
            <button
              type="button"
              className="btn btn-compact"
              onClick={() => setSettingsModalOpen(true)}
            >
              Settings
            </button>
          )}
          {snapshot?.identity && (
            <button
              type="button"
              className="btn btn-danger btn-compact"
              onClick={() => void handleEmergencyWipe()}
            >
              Burn All
            </button>
          )}
          <button
            type="button"
            className="btn btn-compact"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          >
            {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
          </button>
        </nav>
      </header>

      {!snapshot?.identity ? (
        <OnboardingScreen
          busy={busy}
          error={error}
          runtimeLabel={runtimeLabel}
          backendReady={backendReady}
          signalingUrl={snapshot?.settings.signaling_url ?? defaultSignalingUrlForRuntime()}
          onCreateIdentity={handleCreateIdentity}
        />
      ) : (
        <div className="main-layout">
          <aside className="sidebar" aria-label="Active sessions">
            <div className="session-meta-row">
              <strong>Sessions ({snapshot.sessions.length})</strong>
              <button
                type="button"
                className="btn btn-primary btn-compact"
                onClick={() => void handleCreateInvite()}
                disabled={busy}
              >
                New
              </button>
            </div>

            {snapshot.sessions.length === 0 ? (
              <div className="card" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                No active sessions. Create a one-time invite or paste a peer code to start.
              </div>
            ) : (
              snapshot.sessions.map((s) => (
                <button
                  key={s.session_id}
                  type="button"
                  className={
                    s.session_id === activeSessionId
                      ? 'session-item session-item-active'
                      : 'session-item'
                  }
                  onClick={() => setActiveSessionId(s.session_id)}
                >
                  <div className="session-meta-row">
                    <strong>{s.peer?.label ?? 'Pending invite'}</strong>
                    <span className={s.verified ? 'badge badge-ok' : 'badge badge-warn'}>
                      {s.verified ? 'Verified' : 'Unverified'}
                    </span>
                  </div>
                  <div className="session-meta-row" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    <span className="mono">Room {s.room_id.slice(0, 6)}</span>
                    <span>{connectionBadgeLabel(s.connection_mode)}</span>
                  </div>
                </button>
              ))
            )}
          </aside>

          <main className="workspace">
            {notice && (
              <div className="notice-bar" style={{ margin: '10px 16px 0' }} role="status">
                {notice}{' '}
                <button
                  type="button"
                  className="btn btn-compact"
                  style={{ marginLeft: 8, minHeight: 28, padding: '2px 8px' }}
                  onClick={() => setNotice(null)}
                >
                  Dismiss
                </button>
              </div>
            )}

            {error && (
              <div className="error-bar" style={{ margin: '10px 16px 0' }} role="alert">
                {error}{' '}
                <button
                  type="button"
                  className="btn btn-compact"
                  style={{ marginLeft: 8, minHeight: 28, padding: '2px 8px' }}
                  onClick={() => setError(null)}
                >
                  Dismiss
                </button>
              </div>
            )}

            {!activeSession ? (
              <div className="onboarding-wrap" style={{ minHeight: 'auto', flex: 1 }}>
                <div className="card onboarding-card">
                  <h2 style={{ margin: 0, fontSize: 20 }}>Start a Zero-Storage Session</h2>
                  <p style={{ margin: 0, color: 'var(--text-muted)' }}>
                    Create a one-time invite link with QR verification, or join using a code
                    from your peer.
                  </p>
                  <div
                    className="notice-bar"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <span style={{ fontSize: 13, wordBreak: 'break-all' }}>
                      Signaling:{' '}
                      <strong className="mono">{snapshot.settings.signaling_url}</strong>
                    </span>
                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => setSettingsModalOpen(true)}
                    >
                      Change URL
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleCreateInvite()}
                      disabled={busy}
                    >
                      Create One-Time Invite
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setPairModalOpen(true)}
                    >
                      Join with Code
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <section className="chat-container" aria-label="Active encrypted chat">
                <div className="chat-header">
                  <div>
                    <strong style={{ fontSize: 16 }}>
                      {activeSession.peer?.label ?? 'Awaiting Peer Handshake'}
                    </strong>
                    <div style={{ display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <span
                        className={
                          activeSession.verified ? 'badge badge-ok' : 'badge badge-warn'
                        }
                      >
                        {activeSession.verified ? 'Verified' : 'Unverified'}
                      </span>
                      <span
                        className={
                          activeSession.connection_mode === 'direct_p2p'
                            ? 'badge badge-ok'
                            : activeSession.connection_mode === 'relayed' ||
                              activeSession.connection_mode === 'connecting'
                            ? 'badge badge-warn'
                            : 'badge'
                        }
                      >
                        <span
                          className={
                            activeSession.connection_mode === 'connecting'
                              ? 'status-dot status-dot-pulse'
                              : 'status-dot'
                          }
                        />
                        {connectionBadgeLabel(activeSession.connection_mode)}
                      </span>
                      <span className="badge mono">
                        Ratchet e{activeSession.ratchet_epoch}:#{activeSession.send_index}/
                        {activeSession.recv_index}
                      </span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => setPairModalOpen(true)}
                    >
                      {activeSession.handshake_state === 'ready' ? 'Verify' : 'Invite / Pair'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={activeSession.handshake_state !== 'ready'}
                      onClick={() => setFilesModalOpen(true)}
                    >
                      Files ({activeSession.transfers.length})
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={activeSession.handshake_state !== 'ready'}
                      onClick={() => void handleStartCall(false)}
                    >
                      Voice Call
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={activeSession.handshake_state !== 'ready'}
                      onClick={() => void handleStartCall(true)}
                    >
                      Video Call
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-compact"
                      onClick={() => void handleBurnSession(activeSession)}
                    >
                      Burn
                    </button>
                  </div>
                </div>

                <div className="messages-list" role="log" aria-live="polite">
                  {activeSession.messages.length === 0 ? (
                    <div className="card" style={{ color: 'var(--text-muted)', alignSelf: 'center' }}>
                      {activeSession.handshake_state === 'ready'
                        ? 'No messages yet. Messages exist only in RAM and rotate keys per send.'
                        : 'Share the invite code or QR to complete the encrypted handshake.'}
                    </div>
                  ) : (
                    activeSession.messages.map((msg) => {
                      const rowClass =
                        msg.sender === 'self_peer'
                          ? 'msg-row msg-row-self'
                          : msg.sender === 'remote_peer'
                          ? 'msg-row msg-row-peer'
                          : 'msg-row msg-row-system';
                      const bubbleClass =
                        msg.sender === 'self_peer'
                          ? 'msg-bubble msg-bubble-self'
                          : msg.sender === 'remote_peer'
                          ? 'msg-bubble msg-bubble-peer'
                          : 'msg-bubble msg-bubble-system';
                      return (
                        <div key={msg.id} className={rowClass}>
                          <div className={bubbleClass}>{msg.body}</div>
                          {msg.sender !== 'system' && (
                            <span className="msg-meta">
                              {formatTime(msg.sent_at_ms)}
                              {msg.expires_at_ms ? ' | TTL' : ''}
                              {msg.sender === 'self_peer' && msg.read_by_peer ? ' | Read' : ''}
                            </span>
                          )}
                        </div>
                      );
                    })
                  )}
                  {activeSession.peer_typing && (
                    <div className="msg-meta" style={{ fontStyle: 'italic' }}>
                      Peer is typing...
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </div>

                <form className="composer" onSubmit={handleSendMessage}>
                  {activeSession.connection_mode === 'offline' && (
                    <div className="notice-bar">
                      Peer is offline. Messages are not queued or uploaded to any server.
                    </div>
                  )}
                  <div className="composer-row">
                    <input
                      ref={fileInputRef}
                      type="file"
                      className="sr-only"
                      aria-label="Choose file to send"
                      onChange={(e) => void handleFileSelected(e)}
                    />
                    <button
                      type="button"
                      className="btn"
                      disabled={activeSession.handshake_state !== 'ready'}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      Attach
                    </button>
                    <label htmlFor="chat-input" className="sr-only">
                      Encrypted message
                    </label>
                    <input
                      id="chat-input"
                      className="input"
                      type="text"
                      placeholder={
                        activeSession.handshake_state === 'ready'
                          ? 'Type an end-to-end encrypted message...'
                          : 'Complete handshake to send messages'
                      }
                      value={draftMessage}
                      disabled={
                        activeSession.handshake_state !== 'ready' ||
                        activeSession.connection_mode === 'offline'
                      }
                      onChange={(e) => handleDraftChange(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={
                        !draftMessage.trim() ||
                        activeSession.handshake_state !== 'ready' ||
                        activeSession.connection_mode === 'offline'
                      }
                    >
                      Send
                    </button>
                  </div>
                </form>
              </section>
            )}
          </main>
        </div>
      )}

      {pairModalOpen && snapshot?.identity && (
        <PairVerifyModal
          session={activeSession}
          pendingAcceptCode={
            activeSession ? pendingAcceptCodes[activeSession.session_id] ?? null : null
          }
          busy={busy}
          error={error}
          onClose={() => setPairModalOpen(false)}
          onCreateInvite={handleCreateInvite}
          onJoinInvite={handleJoinInvite}
          onCompleteHandshake={handleCompleteHandshake}
          onToggleVerified={handleToggleVerified}
        />
      )}

      {filesModalOpen && activeSession && (
        <FileTransferSheet
          transfers={activeSession.transfers}
          connectionMode={activeSession.connection_mode}
          metrics={transferMetrics}
          onClose={() => setFilesModalOpen(false)}
          onAnswer={handleAnswerTransfer}
          onCancel={handleCancelTransfer}
          onSaveFile={handleSaveCompletedFile}
        />
      )}

      {settingsModalOpen && snapshot && (
        <SettingsModal
          settings={snapshot.settings}
          hasIdentity={Boolean(snapshot.identity)}
          theme={theme}
          onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          onSaveSettings={handleSaveSettings}
          onResetIdentity={handleResetIdentity}
          onClose={() => setSettingsModalOpen(false)}
        />
      )}

      {activeCallSessionId && activeSession && (
        <CallOverlay
          peerLabel={activeSession.peer?.label ?? 'Peer'}
          connectionMode={activeSession.connection_mode}
          withVideo={callWithVideo}
          muted={callMuted}
          cameraOff={callCameraOff}
          localStream={localStream}
          remoteStream={remoteStream}
          error={callError}
          onToggleMute={() => {
            const next = !callMuted;
            setCallMuted(next);
            callManagerRef.current?.toggleAudio(next);
          }}
          onToggleCamera={() => {
            const next = !callCameraOff;
            setCallCameraOff(next);
            callManagerRef.current?.toggleVideo(next);
          }}
          onHangup={async () => {
            await callManagerRef.current?.hangup();
          }}
        />
      )}
    </div>
  );
}
