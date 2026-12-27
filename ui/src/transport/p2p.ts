import type { ConnectionMode, PrivacySettings, SignalFrame } from '../bridge/types';

export interface RoomTransportHandlers {
  onPeerCount: (roomId: string, count: number) => void;
  onPayload: (roomId: string, payloadJson: string) => void;
  onError: (roomId: string, message: string) => void;
  onSocketState: (roomId: string, connected: boolean) => void;
}

/**
 * Stateless WebSocket signaling client.
 * Routes opaque encrypted handshake and WireEnvelope payloads without reading or storing them.
 */
export class SignalingClient {
  private sockets = new Map<string, WebSocket>();
  private handlers: RoomTransportHandlers;

  constructor(handlers: RoomTransportHandlers) {
    this.handlers = handlers;
  }

  join(roomId: string, url: string): void {
    this.leave(roomId);
    const trimmed = url.trim();
    if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
      this.handlers.onError(roomId, 'Signaling URL must start with ws:// or wss://');
      return;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(trimmed);
    } catch {
      this.handlers.onError(roomId, 'Could not open signaling socket.');
      return;
    }

    this.sockets.set(roomId, ws);

    ws.onopen = () => {
      this.handlers.onSocketState(roomId, true);
      const joinFrame: SignalFrame = { type: 'join', room_id: roomId };
      ws.send(JSON.stringify(joinFrame));
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let frame: SignalFrame;
      try {
        frame = JSON.parse(event.data) as SignalFrame;
      } catch {
        return;
      }

      if (frame.type === 'peer_joined' || frame.type === 'peer_left') {
        this.handlers.onPeerCount(frame.room_id, frame.peer_count);
      } else if (frame.type === 'relay') {
        this.handlers.onPayload(frame.room_id, frame.payload_json);
      } else if (frame.type === 'error') {
        this.handlers.onError(roomId, frame.message);
      }
    };

    ws.onerror = () => {
      this.handlers.onError(roomId, 'Signaling relay unreachable. Check URL or local server.');
    };

    ws.onclose = () => {
      if (this.sockets.get(roomId) === ws) {
        this.sockets.delete(roomId);
        this.handlers.onSocketState(roomId, false);
      }
    };
  }

  sendRelay(roomId: string, payloadJson: string): boolean {
    const ws = this.sockets.get(roomId);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const frame: SignalFrame = {
      type: 'relay',
      room_id: roomId,
      payload_json: payloadJson,
    };
    ws.send(JSON.stringify(frame));
    return true;
  }

  leave(roomId: string): void {
    const ws = this.sockets.get(roomId);
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      const frame: SignalFrame = { type: 'leave', room_id: roomId };
      ws.send(JSON.stringify(frame));
    }
    ws.close();
    this.sockets.delete(roomId);
  }

  closeAll(): void {
    for (const roomId of Array.from(this.sockets.keys())) {
      this.leave(roomId);
    }
  }
}

export interface CallManagerCallbacks {
  onSendSignal: (callId: string, kind: string, payloadJson: string) => Promise<void>;
  onRemoteStream: (stream: MediaStream | null) => void;
  onConnectionMode: (mode: ConnectionMode) => void;
  onEnded: () => void;
  onError: (message: string) => void;
}

/**
 * WebRTC 1-on-1 encrypted call helper.
 * SDP and ICE messages are always wrapped in `hidetalk-core` E2EE ratchet envelopes
 * before crossing the signaling layer.
 */
export class CallManager {
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private activeCallId: string | null = null;
  private callbacks: CallManagerCallbacks;

  constructor(callbacks: CallManagerCallbacks) {
    this.callbacks = callbacks;
  }

  async startCall(
    settings: PrivacySettings,
    withVideo: boolean
  ): Promise<{ callId: string; localStream: MediaStream }> {
    this.stop();
    const callId = crypto.randomUUID();
    this.activeCallId = callId;

    const stream = await this.acquireMedia(withVideo);
    this.localStream = stream;
    const pc = this.createPeerConnection(settings, callId);
    for (const track of stream.getTracks()) {
      pc.addTrack(track, stream);
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.callbacks.onSendSignal(callId, 'offer', JSON.stringify(offer));

    return { callId, localStream: stream };
  }

  async handleSignal(
    settings: PrivacySettings,
    callId: string,
    kind: string,
    payloadJson: string,
    onLocalStream?: (stream: MediaStream) => void
  ): Promise<void> {
    if (kind === 'hangup') {
      this.stop();
      this.callbacks.onEnded();
      return;
    }

    if (kind === 'offer') {
      this.stop();
      this.activeCallId = callId;
      const offer = JSON.parse(payloadJson) as RTCSessionDescriptionInit;
      const wantsVideo = Boolean(offer.sdp && offer.sdp.includes('m=video'));

      try {
        const stream = await this.acquireMedia(wantsVideo);
        this.localStream = stream;
        onLocalStream?.(stream);

        const pc = this.createPeerConnection(settings, callId);
        for (const track of stream.getTracks()) {
          pc.addTrack(track, stream);
        }

        await pc.setRemoteDescription(offer);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await this.callbacks.onSendSignal(callId, 'answer', JSON.stringify(answer));
      } catch (err) {
        this.callbacks.onError(
          err instanceof Error ? err.message : 'Unable to start camera or microphone.'
        );
        this.stop();
      }
      return;
    }

    if (!this.pc || this.activeCallId !== callId) return;

    if (kind === 'answer') {
      const answer = JSON.parse(payloadJson) as RTCSessionDescriptionInit;
      await this.pc.setRemoteDescription(answer);
    } else if (kind === 'ice') {
      const candidate = JSON.parse(payloadJson) as RTCIceCandidateInit;
      await this.pc.addIceCandidate(candidate);
    }
  }

  toggleAudio(muted: boolean): void {
    if (!this.localStream) return;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !muted;
    }
  }

  toggleVideo(cameraOff: boolean): void {
    if (!this.localStream) return;
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = !cameraOff;
    }
  }

  async hangup(): Promise<void> {
    const callId = this.activeCallId;
    this.stop();
    if (callId) {
      await this.callbacks.onSendSignal(callId, 'hangup', '{}').catch(() => {});
    }
    this.callbacks.onEnded();
  }

  stop(): void {
    if (this.pc) {
      this.pc.ontrack = null;
      this.pc.onicecandidate = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }
    this.activeCallId = null;
    this.callbacks.onRemoteStream(null);
  }

  private async acquireMedia(withVideo: boolean): Promise<MediaStream> {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Media devices API unavailable in this environment.');
    }
    return navigator.mediaDevices.getUserMedia({
      audio: true,
      video: withVideo,
    });
  }

  private createPeerConnection(settings: PrivacySettings, callId: string): RTCPeerConnection {
    const iceServers: RTCIceServer[] = settings.stun_urls
      .filter((u) => u.trim().length > 0)
      .map((urls) => ({ urls: urls.trim() }));

    const pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: settings.privacy_mode === 'relay_only' ? 'relay' : 'all',
    });

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.callbacks.onSendSignal(callId, 'ice', JSON.stringify(ev.candidate));
      }
    };

    pc.ontrack = (ev) => {
      if (ev.streams[0]) {
        this.callbacks.onRemoteStream(ev.streams[0]);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        void this.detectRouteMode(pc);
      } else if (pc.connectionState === 'connecting') {
        this.callbacks.onConnectionMode('connecting');
      } else if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'disconnected' ||
        pc.connectionState === 'closed'
      ) {
        this.callbacks.onConnectionMode('offline');
      }
    };

    this.pc = pc;
    return pc;
  }

  private async detectRouteMode(pc: RTCPeerConnection): Promise<void> {
    try {
      const stats = await pc.getStats();
      for (const report of stats.values()) {
        if (report.type === 'candidate-pair' && report.state === 'succeeded') {
          const local = stats.get(report.localCandidateId);
          const remote = stats.get(report.remoteCandidateId);
          const isRelayed =
            local?.candidateType === 'relay' || remote?.candidateType === 'relay';
          this.callbacks.onConnectionMode(isRelayed ? 'relayed' : 'direct_p2p');
          return;
        }
      }
    } catch {
      // Ignore stats error and fall back to existing badge state.
    }
  }
}
