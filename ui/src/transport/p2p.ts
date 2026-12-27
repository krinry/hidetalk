import type { ConnectionMode, PrivacySettings, SignalFrame } from '../bridge/types';

export interface RoomTransportHandlers {
  onPeerCount: (roomId: string, count: number) => void;
  onPayload: (roomId: string, payloadJson: string) => void;
  onError: (roomId: string, message: string) => void;
  onSocketState: (roomId: string, connected: boolean) => void;
}

/**
 * Normalize a user-provided Worker/server URL into a WebSocket signaling URL.
 * Accepts `https://...`, `http://...`, `wss://...`, or `ws://...` and defaults
 * empty paths to `/ws`.
 */
export function normalizeSignalingUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Signaling URL cannot be empty.');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:';
  } else if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:';
  } else if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('Signaling URL must start with ws://, wss://, http://, or https://');
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/ws';
  }
  parsed.searchParams.delete('room');
  return parsed.toString();
}

function deriveHttpOrigin(signalingUrl: string): string | null {
  try {
    const parsed = new URL(normalizeSignalingUrl(signalingUrl));
    const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    return `${protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * Derive the WebSocket URL with `?room=<roomId>` so Cloudflare Worker routes
 * each 1-on-1 room directly to its own hibernatable Durable Object.
 */
export function buildSignalingWsUrl(baseUrl: string, roomId: string): string {
  const parsed = new URL(normalizeSignalingUrl(baseUrl));
  parsed.searchParams.set('room', roomId);
  return parsed.toString();
}

/**
 * Derive the Worker HTTP origin from the configured WebSocket signaling URL
 * so desktop, mobile, and web clients can fetch short-TTL Cloudflare TURN creds.
 */
export function deriveIceServersEndpoint(signalingUrl: string): string | null {
  const origin = deriveHttpOrigin(signalingUrl);
  return origin ? `${origin}/api/ice-servers` : null;
}

export function deriveHealthEndpoint(signalingUrl: string): string | null {
  const origin = deriveHttpOrigin(signalingUrl);
  return origin ? `${origin}/health` : null;
}

export interface EndpointProbeResult {
  ok: boolean;
  normalizedUrl: string;
  message: string;
  turnEnabled?: boolean;
}

export async function probeSignalingEndpoint(rawUrl: string): Promise<EndpointProbeResult> {
  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeSignalingUrl(rawUrl);
  } catch (err) {
    return {
      ok: false,
      normalizedUrl: rawUrl.trim(),
      message: err instanceof Error ? err.message : 'Invalid signaling URL.',
    };
  }

  const healthUrl = deriveHealthEndpoint(normalizedUrl);
  const iceUrl = deriveIceServersEndpoint(normalizedUrl);
  if (!healthUrl) {
    return { ok: false, normalizedUrl, message: 'Could not derive /health endpoint from URL.' };
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 6000);
  try {
    const healthRes = await fetch(healthUrl, { method: 'GET', signal: controller.signal });
    if (!healthRes.ok) {
      return {
        ok: false,
        normalizedUrl,
        message: `Server responded HTTP ${healthRes.status} on /health.`,
      };
    }

    let turnEnabled: boolean | undefined;
    if (iceUrl) {
      try {
        const iceRes = await fetch(iceUrl, { method: 'GET', signal: controller.signal });
        if (iceRes.ok) {
          const iceData = (await iceRes.json()) as { turnEnabled?: boolean };
          turnEnabled = Boolean(iceData.turnEnabled);
        }
      } catch {
        // Optional endpoint for custom signaling servers like hidetalk-signal.
      }
    }

    const modeNote =
      turnEnabled === undefined
        ? 'server healthy'
        : turnEnabled
        ? 'TURN relay enabled'
        : 'STUN only (TURN secrets not set)';
    return {
      ok: true,
      normalizedUrl,
      turnEnabled,
      message: `Connected: ${normalizedUrl} (${modeNote}).`,
    };
  } catch (err) {
    const detail =
      err instanceof Error && err.name === 'AbortError'
        ? 'Request timed out after 6s.'
        : 'Could not reach server (check URL, HTTPS/CORS, or that the server is running).';
    return { ok: false, normalizedUrl, message: detail };
  } finally {
    window.clearTimeout(timeout);
  }
}

export function defaultSignalingUrlForRuntime(): string {
  if (typeof window !== 'undefined' && (window.location.protocol === 'https:' || window.location.protocol === 'http:')) {
    const isLocalVite = window.location.hostname === 'localhost' && window.location.port === '1420';
    if (!isLocalVite && !('__TAURI_INTERNALS__' in window)) {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${window.location.host}/ws`;
    }
  }
  return 'ws://127.0.0.1:8787/ws';
}

export async function fetchIceServers(settings: PrivacySettings): Promise<RTCIceServer[]> {
  const fallback: RTCIceServer[] = settings.stun_urls
    .filter((u) => u.trim().length > 0)
    .map((urls) => ({ urls: urls.trim() }));

  const endpoint = deriveIceServersEndpoint(settings.signaling_url);
  if (!endpoint) return fallback;

  try {
    const res = await fetch(endpoint, { method: 'GET' });
    if (!res.ok) return fallback;
    const data = (await res.json()) as { iceServers?: RTCIceServer[] };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      return data.iceServers;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

/**
 * Stateless WebSocket signaling client (Cloudflare Durable Objects compatible).
 * Used ONLY for session handshake + encrypted WebRTC SDP/ICE exchange.
 */
export class SignalingClient {
  private sockets = new Map<string, WebSocket>();
  private outbox = new Map<string, string[]>();
  private handlers: RoomTransportHandlers;

  constructor(handlers: RoomTransportHandlers) {
    this.handlers = handlers;
  }

  join(roomId: string, url: string): void {
    this.leave(roomId);
    let wsUrl: string;
    try {
      wsUrl = buildSignalingWsUrl(url, roomId);
    } catch (err) {
      this.handlers.onError(
        roomId,
        err instanceof Error ? err.message : 'Invalid signaling WebSocket URL.'
      );
      return;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.handlers.onError(roomId, 'Could not open signaling socket.');
      return;
    }

    this.sockets.set(roomId, ws);

    ws.onopen = () => {
      this.handlers.onSocketState(roomId, true);
      const joinFrame: SignalFrame = { type: 'join', room_id: roomId };
      ws.send(JSON.stringify(joinFrame));
      const queued = this.outbox.get(roomId);
      if (queued && queued.length > 0) {
        for (const payloadJson of queued) {
          const frame: SignalFrame = {
            type: 'relay',
            room_id: roomId,
            payload_json: payloadJson,
          };
          ws.send(JSON.stringify(frame));
        }
        this.outbox.delete(roomId);
      }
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
      this.handlers.onError(roomId, 'Signaling relay unreachable. Check URL or worker deploy.');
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
    if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      return false;
    }
    if (ws.readyState === WebSocket.CONNECTING) {
      const queued = this.outbox.get(roomId) ?? [];
      queued.push(payloadJson);
      this.outbox.set(roomId, queued);
      return true;
    }
    const frame: SignalFrame = {
      type: 'relay',
      room_id: roomId,
      payload_json: payloadJson,
    };
    ws.send(JSON.stringify(frame));
    return true;
  }

  async sendRelayWithBackpressure(roomId: string, payloadJson: string): Promise<boolean> {
    const ws = this.sockets.get(roomId);
    if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      return false;
    }
    // Pace relay fallback frames so the browser WebSocket buffer never spikes or stalls.
    let spins = 0;
    while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > 512 * 1024 && spins < 200) {
      await new Promise((resolve) => window.setTimeout(resolve, 15));
      spins += 1;
    }
    return this.sendRelay(roomId, payloadJson);
  }

  leave(roomId: string): void {
    this.outbox.delete(roomId);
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

export interface PeerDataChannelCallbacks {
  onSendSignal: (sessionId: string, kind: string, payloadJson: string) => Promise<void>;
  onMessage: (sessionId: string, payloadJson: string) => void;
  onConnectionMode: (sessionId: string, mode: ConnectionMode) => void;
}

/**
 * Real WebRTC peer-to-peer `RTCDataChannel` manager.
 *
 * Once connected, ALL encrypted chat messages, typing/read flags, file offers,
 * file chunks, and burn notices travel directly peer-to-peer (or via TURN relay
 * in Relay-Only / strict CGNAT mode) without crossing the signaling Worker.
 */
export class DataChannelManager {
  private peers = new Map<string, RTCPeerConnection>();
  private channels = new Map<string, RTCDataChannel>();
  private callbacks: PeerDataChannelCallbacks;

  constructor(callbacks: PeerDataChannelCallbacks) {
    this.callbacks = callbacks;
  }

  isOpen(sessionId: string): boolean {
    const ch = this.channels.get(sessionId);
    return Boolean(ch && ch.readyState === 'open');
  }

  send(sessionId: string, payloadJson: string): boolean {
    const ch = this.channels.get(sessionId);
    if (!ch || ch.readyState !== 'open') return false;
    try {
      ch.send(payloadJson);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Send large streams (file chunks) with SCTP backpressure via `bufferedamountlow`
   * so Chrome/Firefox/Safari never overflow the send queue or stall at 0%.
   */
  async sendWithBackpressure(sessionId: string, payloadJson: string): Promise<boolean> {
    const ch = this.channels.get(sessionId);
    if (!ch || ch.readyState !== 'open') return false;

    const highWaterMark = 1024 * 1024; // 1 MB queued
    if (ch.bufferedAmount > highWaterMark) {
      await new Promise<void>((resolve) => {
        const done = () => {
          ch.removeEventListener('bufferedamountlow', onLow);
          ch.removeEventListener('close', done);
          window.clearTimeout(timer);
          resolve();
        };
        const onLow = () => done();
        const timer = window.setTimeout(done, 1500);
        ch.addEventListener('bufferedamountlow', onLow);
        ch.addEventListener('close', done);
      });
    }

    if (ch.readyState !== 'open') return false;
    try {
      ch.send(payloadJson);
      return true;
    } catch {
      // One brief retry after yielding if the browser send queue hit a transient spike.
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      if (ch.readyState !== 'open') return false;
      try {
        ch.send(payloadJson);
        return true;
      } catch {
        return false;
      }
    }
  }

  async connectInitiator(sessionId: string, settings: PrivacySettings): Promise<void> {
    this.close(sessionId);
    const pc = await this.createPeerConnection(sessionId, settings);
    const channel = pc.createDataChannel('hidetalk-e2ee', { ordered: true });
    this.bindChannel(sessionId, pc, channel);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.callbacks.onSendSignal(sessionId, 'dc_offer', JSON.stringify(offer));
  }

  async handleSignal(
    sessionId: string,
    settings: PrivacySettings,
    kind: string,
    payloadJson: string
  ): Promise<void> {
    if (kind === 'dc_offer') {
      this.close(sessionId);
      const pc = await this.createPeerConnection(sessionId, settings);
      pc.ondatachannel = (ev) => {
        this.bindChannel(sessionId, pc, ev.channel);
      };
      const offer = JSON.parse(payloadJson) as RTCSessionDescriptionInit;
      await pc.setRemoteDescription(offer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.callbacks.onSendSignal(sessionId, 'dc_answer', JSON.stringify(answer));
      return;
    }

    const pc = this.peers.get(sessionId);
    if (!pc) return;

    if (kind === 'dc_answer') {
      const answer = JSON.parse(payloadJson) as RTCSessionDescriptionInit;
      await pc.setRemoteDescription(answer);
    } else if (kind === 'dc_ice') {
      const candidate = JSON.parse(payloadJson) as RTCIceCandidateInit;
      await pc.addIceCandidate(candidate);
    }
  }

  close(sessionId: string): void {
    const ch = this.channels.get(sessionId);
    if (ch) {
      ch.onopen = null;
      ch.onmessage = null;
      ch.onclose = null;
      ch.close();
      this.channels.delete(sessionId);
    }
    const pc = this.peers.get(sessionId);
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.ondatachannel = null;
      pc.close();
      this.peers.delete(sessionId);
    }
  }

  closeAll(): void {
    for (const sid of Array.from(this.peers.keys())) {
      this.close(sid);
    }
  }

  private async createPeerConnection(
    sessionId: string,
    settings: PrivacySettings
  ): Promise<RTCPeerConnection> {
    const iceServers = await fetchIceServers(settings);
    const pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: settings.privacy_mode === 'relay_only' ? 'relay' : 'all',
    });

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        void this.callbacks.onSendSignal(sessionId, 'dc_ice', JSON.stringify(ev.candidate));
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        void detectRouteMode(pc).then((mode) => {
          this.callbacks.onConnectionMode(sessionId, mode);
        });
      } else if (pc.connectionState === 'connecting') {
        this.callbacks.onConnectionMode(sessionId, 'connecting');
      } else if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'disconnected' ||
        pc.connectionState === 'closed'
      ) {
        this.callbacks.onConnectionMode(sessionId, 'offline');
      }
    };

    this.peers.set(sessionId, pc);
    return pc;
  }

  private bindChannel(
    sessionId: string,
    pc: RTCPeerConnection,
    channel: RTCDataChannel
  ): void {
    channel.bufferedAmountLowThreshold = 256 * 1024;
    this.channels.set(sessionId, channel);
    channel.onopen = () => {
      void detectRouteMode(pc).then((mode) => {
        this.callbacks.onConnectionMode(sessionId, mode);
      });
    };
    channel.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        this.callbacks.onMessage(sessionId, ev.data);
      }
    };
    channel.onclose = () => {
      if (this.channels.get(sessionId) === channel) {
        this.channels.delete(sessionId);
        this.callbacks.onConnectionMode(sessionId, 'offline');
      }
    };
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
 * WebRTC 1-on-1 encrypted voice & video call helper.
 * SDP and ICE messages are wrapped in `hidetalk-core` E2EE ratchet envelopes.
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
    const pc = await this.createPeerConnection(settings, callId);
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

        const pc = await this.createPeerConnection(settings, callId);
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

  private async createPeerConnection(
    settings: PrivacySettings,
    callId: string
  ): Promise<RTCPeerConnection> {
    const iceServers = await fetchIceServers(settings);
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
        void detectRouteMode(pc).then((mode) => this.callbacks.onConnectionMode(mode));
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
}

async function detectRouteMode(pc: RTCPeerConnection): Promise<ConnectionMode> {
  try {
    const stats = await pc.getStats();
    for (const report of stats.values()) {
      if (report.type === 'candidate-pair' && report.state === 'succeeded') {
        const local = stats.get(report.localCandidateId);
        const remote = stats.get(report.remoteCandidateId);
        const isRelayed =
          local?.candidateType === 'relay' || remote?.candidateType === 'relay';
        return isRelayed ? 'relayed' : 'direct_p2p';
      }
    }
  } catch {
    // Ignore stats errors.
  }
  return 'direct_p2p';
}
