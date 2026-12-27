# HideTalk: Zero-Storage P2P Secure Communication App

One shared pure-Rust backend (`hidetalk-core`), real WebRTC peer-to-peer (`RTCDataChannel` + voice/video calls), **100% Cloudflare hostable** (Workers Static Assets + Hibernatable Durable Objects signaling + Cloudflare Realtime TURN), running across **Web, Windows, macOS, Linux, Android, and iOS** — and ready to swap to **CraftUI** later by replacing only the UI layer.

## Architecture

```text
hidetalk/
├── crates/
│   ├── hidetalk-core/       # SINGLE SHARED BACKEND (pure Rust, zero UI/Tauri deps)
│   ├── hidetalk-wasm/       # Thin wasm-bindgen adapter for Web/Browser (Cloudflare)
│   └── hidetalk-signal/     # Optional self-hosted Rust signaling server alternative
├── cloudflare-worker/       # Cloudflare Worker (ALL-IN-ONE hosting):
│   ├── wrangler.jsonc       # Static Assets (../ui/dist) + SignalRoom DO + Observability
│   └── src/index.ts         # /ws?room=<id> (zero-storage DO), /api/ice-servers (TURN), /health
├── src-tauri/               # Thin Tauri v2 shell (Desktop + Android + iOS)
└── ui/                      # Shared React + TypeScript + WebRTC UI (Web + Tauri)
    └── src/
        ├── bridge/backend.ts# Auto-selects Tauri IPC (native) OR hidetalk-wasm (browser)
        └── transport/p2p.ts # SignalingClient + real WebRTC DataChannelManager + CallManager
```

### How Traffic Flows
1. **Handshake:** Peers join the same room over `wss://<worker>/ws?room=<room_id>` (zero-storage Durable Object) to exchange signed `hta1:...` accept codes and E2EE-wrapped WebRTC SDP/ICE.
2. **Direct P2P:** Once `RTCDataChannel` (`hidetalk-e2ee`) opens, chat messages, typing/read flags, file offers, chunked transfers (BLAKE3 verified), and burn notices flow **directly peer-to-peer** (or via Cloudflare TURN in `Relay-Only` / strict CGNAT mode).
3. **Media Calls:** Voice/video calls use `RTCPeerConnection` with short-TTL Cloudflare TURN credentials fetched from `/api/ice-servers`.

## 1. Deploy Everything on Cloudflare (Web + Signaling + TURN)

```bash
# From the repository root:

# 1. Build the shared Rust backend to WebAssembly for browsers
npm --prefix ui run build:wasm

# 2. Build the shared UI bundle (served by Cloudflare Workers Static Assets)
npm --prefix ui run build

# 3. Install Worker deps and deploy
npm --prefix cloudflare-worker install
npm --prefix cloudflare-worker run deploy
```

### Optional: Enable Cloudflare Realtime TURN (Recommended for Jio/Airtel CGNAT & Relay-Only mode)

```bash
# Create a TURN key once via Cloudflare CLI
npx cf realtime turn keys create --name hidetalk-prod

# Store secrets in your Worker (never embedded in client apps!)
cd cloudflare-worker
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

After deploying, open `https://<your-worker>.workers.dev` in **two browser tabs or two devices** (phones/laptops) to test instantly!

## 2. Run on Desktop & Mobile (Tauri v2)

```bash
# Desktop dev (set Settings -> Signaling URL to wss://<your-worker>.workers.dev/ws)
cargo tauri dev

# Android APK (requires Android SDK/NDK)
cargo tauri android init
cargo tauri android build --apk
```

## 3. Swap to CraftUI Later

Because all crypto, identities, Safety Numbers, ratchets, file verification, TTL expiry, and burn/wipe logic live inside `crates/hidetalk-core`:
1. Add `crates/hidetalk-craftui` depending on `hidetalk-core`.
2. Bind `HideTalkService` methods to CraftUI signals (`cx.signal(...)`) and `.cui` callbacks.
3. No backend, protocol, or Cloudflare Worker code needs to change.

## Checks & Tests

```bash
cargo test -p hidetalk-core
cargo check -p hidetalk-core -p hidetalk-signal -p hidetalk-app
npm --prefix ui run typecheck
npm --prefix cloudflare-worker run typecheck
```

## Realistic Security Scope
- No account, phone number, email, cloud backup, or central message database.
- Signaling Durable Object never writes messages, keys, or peer IPs to SQLite/KV.
- OS-level malware, rooted devices, and external cameras remain outside cryptographic protection.
- Mobile OS hardening (`FLAG_SECURE`, cloud backup opt-out, CallKit/Foreground Service) applies during native Android/iOS packaging.
