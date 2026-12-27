//! Stateless, zero-storage, zero-logging WebSocket signaling relay.
//!
//! Security guarantees:
//! - Strictly in-memory room routing map (dropped automatically when peers disconnect).
//! - No database, no disk writes, no message queues, no IP or payload logging.
//! - Relays opaque `SignalFrame::Relay` payloads without parsing inner E2EE envelopes.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use hidetalk_core::SignalFrame;
use tokio::sync::{mpsc, RwLock};

type PeerId = u64;
type PeerTx = mpsc::UnboundedSender<String>;
type Rooms = HashMap<String, HashMap<PeerId, PeerTx>>;

#[derive(Clone, Default)]
struct AppState {
    next_peer_id: Arc<std::sync::atomic::AtomicU64>,
    rooms: Arc<RwLock<Rooms>>,
}

const MAX_ROOM_PEERS: usize = 2;
const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024; // 2 MB cap for chunked fallback relay

#[tokio::main]
async fn main() {
    let bind_addr: SocketAddr = std::env::var("HIDETALK_SIGNAL_BIND")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| SocketAddr::from(([127, 0, 0, 1], 8787)));

    let state = AppState::default();
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/ws", get(ws_handler))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("failed to bind signaling port");

    #[cfg(debug_assertions)]
    eprintln!("hidetalk-signal listening on ws://{bind_addr}/ws (in-memory only, zero storage)");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("signaling server error");
}

async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    ws.max_message_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let peer_id = state
        .next_peer_id
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    let writer = tokio::spawn(async move {
        while let Some(text) = rx.recv().await {
            if ws_tx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    let mut joined_rooms: Vec<String> = Vec::new();

    while let Some(Ok(msg)) = ws_rx.next().await {
        let text = match msg {
            Message::Text(t) => t.to_string(),
            Message::Close(_) => break,
            _ => continue,
        };

        if text.len() > MAX_FRAME_BYTES {
            let _ = send_frame(&tx, &SignalFrame::Error {
                message: "frame exceeds relay size cap".into(),
            });
            continue;
        }

        let Ok(frame) = serde_json::from_str::<SignalFrame>(&text) else {
            let _ = send_frame(&tx, &SignalFrame::Error {
                message: "invalid signal frame".into(),
            });
            continue;
        };

        match frame {
            SignalFrame::Join { room_id } => {
                if !is_valid_room_id(&room_id) {
                    let _ = send_frame(&tx, &SignalFrame::Error {
                        message: "invalid room id".into(),
                    });
                    continue;
                }

                let peers_snapshot = {
                    let mut rooms = state.rooms.write().await;
                    let room = rooms.entry(room_id.clone()).or_default();
                    if !room.contains_key(&peer_id) && room.len() >= MAX_ROOM_PEERS {
                        let _ = send_frame(&tx, &SignalFrame::Error {
                            message: "room is full (1-on-1 only)".into(),
                        });
                        continue;
                    }
                    room.insert(peer_id, tx.clone());
                    if !joined_rooms.contains(&room_id) {
                        joined_rooms.push(room_id.clone());
                    }
                    (room.len(), room.values().cloned().collect::<Vec<_>>())
                };

                let (count, txs) = peers_snapshot;
                let notice = SignalFrame::PeerJoined {
                    room_id,
                    peer_count: count,
                };
                for peer_tx in txs {
                    let _ = send_frame(&peer_tx, &notice);
                }
            }
            SignalFrame::Leave { room_id } => {
                leave_room(&state, peer_id, &room_id).await;
                joined_rooms.retain(|r| r != &room_id);
            }
            SignalFrame::Relay {
                room_id,
                payload_json,
            } => {
                let recipients: Vec<PeerTx> = {
                    let rooms = state.rooms.read().await;
                    match rooms.get(&room_id) {
                        Some(room) if room.contains_key(&peer_id) => room
                            .iter()
                            .filter(|(id, _)| **id != peer_id)
                            .map(|(_, ptx)| ptx.clone())
                            .collect(),
                        _ => Vec::new(),
                    }
                };
                let outbound = SignalFrame::Relay {
                    room_id,
                    payload_json,
                };
                for peer_tx in recipients {
                    let _ = send_frame(&peer_tx, &outbound);
                }
            }
            SignalFrame::PeerJoined { .. }
            | SignalFrame::PeerLeft { .. }
            | SignalFrame::Error { .. } => {}
        }
    }

    for room_id in joined_rooms {
        leave_room(&state, peer_id, &room_id).await;
    }
    writer.abort();
}

async fn leave_room(state: &AppState, peer_id: PeerId, room_id: &str) {
    let remaining: Option<(usize, Vec<PeerTx>)> = {
        let mut rooms = state.rooms.write().await;
        if let Some(room) = rooms.get_mut(room_id) {
            room.remove(&peer_id);
            if room.is_empty() {
                rooms.remove(room_id);
                None
            } else {
                Some((room.len(), room.values().cloned().collect()))
            }
        } else {
            None
        }
    };

    if let Some((count, txs)) = remaining {
        let notice = SignalFrame::PeerLeft {
            room_id: room_id.to_string(),
            peer_count: count,
        };
        for peer_tx in txs {
            let _ = send_frame(&peer_tx, &notice);
        }
    }
}

fn send_frame(tx: &PeerTx, frame: &SignalFrame) -> Result<(), ()> {
    let json = serde_json::to_string(frame).map_err(|_| ())?;
    tx.send(json).map_err(|_| ())
}

fn is_valid_room_id(room_id: &str) -> bool {
    !room_id.is_empty()
        && room_id.len() <= 64
        && room_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
