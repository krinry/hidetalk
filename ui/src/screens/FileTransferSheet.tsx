import type { ConnectionMode, FileTransferSnapshot } from '../bridge/types';
import { formatBytes, formatEta, formatSpeed } from '../utils/format';

export interface TransferMetric {
  speedBps: number;
  etaSeconds: number;
  via: 'direct_p2p' | 'relayed' | 'signal_relay';
}

interface FileTransferSheetProps {
  transfers: FileTransferSnapshot[];
  connectionMode: ConnectionMode;
  metrics: Record<string, TransferMetric>;
  onClose: () => void;
  onAnswer: (transferId: string, accepted: boolean) => Promise<void>;
  onCancel: (transferId: string) => Promise<void>;
  onSaveFile: (transferId: string) => Promise<void>;
}

function statusBadgeClass(status: FileTransferSnapshot['status']): string {
  switch (status) {
    case 'integrity_failed':
    case 'rejected':
    case 'cancelled':
      return 'badge badge-danger';
    case 'completed':
      return 'badge badge-ok';
    case 'transferring':
    case 'accepted':
      return 'badge badge-ok';
    default:
      return 'badge badge-warn';
  }
}

function routeLabel(metric: TransferMetric | undefined, connectionMode: ConnectionMode): string {
  if (metric?.via === 'signal_relay') return 'Signaling Relay';
  if (metric?.via === 'relayed' || connectionMode === 'relayed') return 'TURN Relay';
  if (metric?.via === 'direct_p2p' || connectionMode === 'direct_p2p') return 'Direct P2P';
  return 'Connecting';
}

export function FileTransferSheet({
  transfers,
  connectionMode,
  metrics,
  onClose,
  onAnswer,
  onCancel,
  onSaveFile,
}: FileTransferSheetProps) {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="file-sheet-title"
      onClick={onClose}
    >
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="session-meta-row">
          <h2 id="file-sheet-title" style={{ margin: 0, fontSize: 18, letterSpacing: '-0.02em' }}>
            Encrypted File Transfers
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)', maxWidth: '60ch' }}>
          Streams in 120 KB encrypted chunks with per-chunk BLAKE3 verification and SCTP
          backpressure. Nothing touches disk until the receiver approves.
        </p>

        {transfers.length === 0 ? (
          <div className="transfer-card" style={{ color: 'var(--text-muted)', fontSize: 14 }}>
            No active or pending transfers in this session. Use the Attach button in chat to
            send a file.
          </div>
        ) : (
          transfers.map((t) => {
            const ratio =
              t.total_chunks > 0 ? Math.min(1, t.completed_chunks / t.total_chunks) : 0;
            const pct = Math.round(ratio * 100);
            const metric = metrics[t.transfer_id];
            const isActive = t.status === 'transferring' || t.status === 'accepted';
            const via = routeLabel(metric, connectionMode);

            return (
              <article key={t.transfer_id} className="transfer-card">
                <div className="session-meta-row">
                  <strong style={{ wordBreak: 'break-all', fontSize: 15 }}>
                    {t.file_name}
                  </strong>
                  <span className={statusBadgeClass(t.status)}>
                    {isActive && <span className="status-dot status-dot-pulse" />}
                    {t.status.replace('_', ' ')}
                  </span>
                </div>

                <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                  {t.direction === 'incoming' ? 'Incoming' : 'Outgoing'} ·{' '}
                  {formatBytes(t.total_size)} · {t.mime_type}
                </div>

                <div className="progress-track" aria-label={`Transfer progress ${pct}%`}>
                  <div
                    className="progress-fill"
                    style={{ transform: `scaleX(${ratio})` }}
                  />
                </div>

                <div className="transfer-stats">
                  <div>
                    <span className="transfer-stat-label">Progress</span>
                    <span className="transfer-stat-value mono">
                      {pct}% ({t.completed_chunks}/{t.total_chunks})
                    </span>
                  </div>
                  <div>
                    <span className="transfer-stat-label">Speed</span>
                    <span className="transfer-stat-value mono">
                      {metric ? formatSpeed(metric.speedBps) : '--'}
                    </span>
                  </div>
                  <div>
                    <span className="transfer-stat-label">ETA</span>
                    <span className="transfer-stat-value mono">
                      {t.status === 'completed'
                        ? 'Done'
                        : metric
                        ? formatEta(metric.etaSeconds)
                        : '--'}
                    </span>
                  </div>
                  <div>
                    <span className="transfer-stat-label">Route</span>
                    <span className="transfer-stat-value">{via}</span>
                  </div>
                </div>

                <div
                  className="mono"
                  style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}
                >
                  BLAKE3 {t.file_hash_hex.slice(0, 24)}...
                </div>

                {via === 'Signaling Relay' && isActive && (
                  <div className="notice-bar">
                    Direct WebRTC DataChannel is not open yet — streaming via Worker relay
                    fallback (slower than Direct P2P).
                  </div>
                )}

                {t.ram_warning && (
                  <div className="notice-bar">
                    Large file ({formatBytes(t.total_size)}): RAM buffer usage stays elevated
                    until the transfer finishes or is cancelled.
                  </div>
                )}

                {t.error && (
                  <div className="error-bar" role="alert">
                    {t.error}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {t.direction === 'incoming' && t.status === 'awaiting_consent' && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-compact"
                        onClick={() => void onAnswer(t.transfer_id, true)}
                      >
                        Accept Transfer
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-compact"
                        onClick={() => void onAnswer(t.transfer_id, false)}
                      >
                        Reject
                      </button>
                    </>
                  )}

                  {t.direction === 'incoming' && t.status === 'completed' && t.integrity_ok && (
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      onClick={() => void onSaveFile(t.transfer_id)}
                    >
                      Save Verified File & Wipe RAM
                    </button>
                  )}

                  {isActive && (
                    <button
                      type="button"
                      className="btn btn-danger btn-compact"
                      onClick={() => void onCancel(t.transfer_id)}
                    >
                      Cancel & Clear Buffer
                    </button>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>
    </div>
  );
}
