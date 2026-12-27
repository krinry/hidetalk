# HideTalk: Zero-Storage P2P Secure Communication App

Built with a **single UI-agnostic Rust backend (`hidetalk-core`)** behind a **thin Tauri v2 shell** so you can swap ONLY the UI layer to **CraftUI** (or pure Web/WASM) later without rewriting cryptography, sessions, or protocol logic.

## Architecture

```text
hidetalk/
├── crates/
│   ├── hidetalk-core/      # SINGLE SHARED BACKEND (pure Rust, zero UI/Tauri deps)
│   │   ├── identity.rs     # Ed25519 + X25519 local keys, User ID, QR SVG, zeroize
│   │   ├── safety.rs       # Symmetric 60-digit Safety Number verification
│   │   ├── ratchet.rs      # Forward-secret XChaCha20-Poly1305 ratchet + out-of-order cache
│   │   ├── protocol.rs     # Invite, Accept, WireEnvelope, PlainPacket, SignalFrame
│   │   ├── file_transfer.rs# Chunked streaming (64KB to 1MB), BLAKE3 per-chunk integrity, consent gate
│   │   ├── session.rs      # RAM-only session state, TTL expiry, privacy settings
│   │   └── service.rs      # HideTalkService API (call this from Tauri, CraftUI, or WASM)
│   └── hidetalk-signal/    # Stateless, zero-storage, zero-logging in-memory WebSocket relay
├── src-tauri/              # Thin Tauri v2 adapter (~200 lines of IPC forwarders only)
└── ui/                     # React + TypeScript + Vite frontend + WebRTC call manager
```

## Swapping to CraftUI Later

Because `src-tauri/src/lib.rs` contains zero business logic:
1. Create a new crate `crates/hidetalk-craftui` depending on `hidetalk-core`.
2. Wrap `HideTalkService` in your CraftUI controller (`cx.signal(...)`).
3. Call the exact same methods (`init_identity`, `create_invite`, `join_invite`, `encrypt_text_message`, `receive_wire_envelope`, `create_file_offer`, `burn_session`, etc.) from `.cui` callbacks.
4. No crypto, protocol, session, or signaling server code needs to change.

## Quick Start

```bash
# 1. Run core backend unit tests
cargo test -p hidetalk-core

# 2. Run stateless in-memory signaling server (separate terminal)
cargo run -p hidetalk-signal

# 3. Install UI deps and run Tauri v2 desktop app
npm --prefix ui install
cargo tauri dev
```

## Production & Web Check Commands

```bash
# Typecheck + build frontend bundle
npm --prefix ui run build

# Verify full Rust workspace (core + signal + Tauri shell)
cargo check --workspace
```

## Realistic Security Scope

- No account, phone number, email, cloud backup, or central message database.
- Peer-to-peer messages are encrypted with XChaCha20-Poly1305 using per-message forward-secret derived keys and zeroized buffers.
- Offline peers are clearly blocked instead of silently queuing messages on any server.
- OS-level malware, rooted devices, and external cameras remain outside cryptographic protection.
- Mobile OS hardening (`FLAG_SECURE`, cloud backup opt-out, CallKit/Foreground Service) applies during native Android/iOS packaging.
