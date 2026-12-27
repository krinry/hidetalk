import { DurableObject } from 'cloudflare:workers';

export interface Env {
  ASSETS: Fetcher;
  SIGNAL_ROOM: DurableObjectNamespace<SignalRoom>;
  /** Optional Cloudflare Realtime TURN secrets (set via `wrangler secret put`). */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

type SignalFrame =
  | { type: 'join'; room_id: string }
  | { type: 'leave'; room_id: string }
  | { type: 'peer_joined'; room_id: string; peer_count: number }
  | { type: 'peer_left'; room_id: string; peer_count: number }
  | { type: 'relay'; room_id: string; payload_json: string }
  | { type: 'error'; message: string };

interface SocketAttachment {
  roomId: string;
}

const MAX_ROOM_PEERS = 2;
const MAX_FRAME_BYTES = 256 * 1024; // Signaling carries only handshake/SDP/ICE ciphertext.
const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function isValidRoomId(roomId: string): boolean {
  return roomId.length > 0 && roomId.length <= 64 && /^[A-Za-z0-9_-]+$/.test(roomId);
}

/**
 * Per-room Durable Object using the WebSocket Hibernation API.
 * Strictly zero-storage: never writes messages, payloads, keys, or peer IPs to SQLite/KV.
 */
export class SignalRoom extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const url = new URL(request.url);
    const roomId = url.searchParams.get('room') ?? '';
    if (!isValidRoomId(roomId)) {
      return new Response('Invalid room id', { status: 400 });
    }

    const existing = this.ctx.getWebSockets();
    if (existing.length >= MAX_ROOM_PEERS) {
      return new Response('Room is full (1-on-1 only)', { status: 409 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const attachment: SocketAttachment = { roomId };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);

    const peerCount = this.ctx.getWebSockets().length;
    this.broadcast(roomId, {
      type: 'peer_joined',
      room_id: roomId,
      peer_count: peerCount,
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
    if (text.length > MAX_FRAME_BYTES) {
      this.safeSend(ws, { type: 'error', message: 'signaling frame exceeds size limit' });
      return;
    }

    let frame: SignalFrame;
    try {
      frame = JSON.parse(text) as SignalFrame;
    } catch {
      this.safeSend(ws, { type: 'error', message: 'invalid signal frame' });
      return;
    }

    const meta = ws.deserializeAttachment() as SocketAttachment | null;
    const activeRoom = meta?.roomId ?? '';

    if (frame.type === 'join') {
      if (!isValidRoomId(frame.room_id)) {
        this.safeSend(ws, { type: 'error', message: 'invalid room id' });
        return;
      }
      ws.serializeAttachment({ roomId: frame.room_id } satisfies SocketAttachment);
      const count = this.ctx.getWebSockets().length;
      this.broadcast(frame.room_id, {
        type: 'peer_joined',
        room_id: frame.room_id,
        peer_count: count,
      });
      return;
    }

    if (frame.type === 'leave') {
      ws.close(1000, 'left');
      return;
    }

    if (frame.type === 'relay') {
      const targetRoom = activeRoom || frame.room_id;
      if (!isValidRoomId(targetRoom)) return;
      const outbound: SignalFrame = {
        type: 'relay',
        room_id: targetRoom,
        payload_json: frame.payload_json,
      };
      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== ws) {
          this.safeSend(peer, outbound);
        }
      }
    }
  }

  webSocketClose(ws: WebSocket): void {
    const meta = ws.deserializeAttachment() as SocketAttachment | null;
    const roomId = meta?.roomId ?? '';
    const remaining = this.ctx.getWebSockets().filter((peer) => peer !== ws);
    if (roomId && remaining.length > 0) {
      const notice: SignalFrame = {
        type: 'peer_left',
        room_id: roomId,
        peer_count: remaining.length,
      };
      for (const peer of remaining) {
        this.safeSend(peer, notice);
      }
    }
  }

  webSocketError(ws: WebSocket): void {
    try {
      ws.close(1011, 'socket error');
    } catch {
      // Ignore already-closed socket.
    }
  }

  private broadcast(roomId: string, frame: SignalFrame): void {
    for (const peer of this.ctx.getWebSockets()) {
      const meta = peer.deserializeAttachment() as SocketAttachment | null;
      if (!meta || meta.roomId === roomId) {
        this.safeSend(peer, frame);
      }
    }
  }

  private safeSend(ws: WebSocket, frame: SignalFrame): void {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // Ignore disconnected peer during broadcast.
    }
  }
}

async function handleIceServers(env: Env): Promise<Response> {
  // If Cloudflare Realtime TURN secrets are not configured, return free Cloudflare STUN servers.
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
    return Response.json(
      { iceServers: DEFAULT_STUN_SERVERS, turnEnabled: false },
      { headers: CORS_HEADERS }
    );
  }

  try {
    const upstream = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 3600 }),
      }
    );

    if (!upstream.ok) {
      return Response.json(
        { iceServers: DEFAULT_STUN_SERVERS, turnEnabled: false },
        { status: 200, headers: CORS_HEADERS }
      );
    }

    const data = (await upstream.json()) as { iceServers: RTCIceServer[] };
    return Response.json(
      { iceServers: data.iceServers, turnEnabled: true },
      { headers: CORS_HEADERS }
    );
  } catch {
    return Response.json(
      { iceServers: DEFAULT_STUN_SERVERS, turnEnabled: false },
      { status: 200, headers: CORS_HEADERS }
    );
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === '/health') {
      return Response.json(
        { ok: true, mode: 'zero-storage-ephemeral' },
        { headers: CORS_HEADERS }
      );
    }

    if (url.pathname === '/api/ice-servers') {
      return handleIceServers(env);
    }

    if (url.pathname === '/ws') {
      const roomId = url.searchParams.get('room') ?? '';
      if (!isValidRoomId(roomId)) {
        return new Response('Missing or invalid ?room=<id> query parameter', {
          status: 400,
          headers: CORS_HEADERS,
        });
      }
      const stub = env.SIGNAL_ROOM.getByName(roomId);
      return stub.fetch(request);
    }

    // Serve the shared Web/PWA UI directly from Cloudflare Workers Static Assets.
    return env.ASSETS.fetch(request);
  },
};
