import type { FileTransferSnapshot } from '../bridge/types';
import { formatBytes } from '../utils/format';

interface FileTransferSheetProps {
  transfers: FileTransferSnapshot[];
  onClose: () => void;
  onAnswer: (transferId: string, accepted: boolean) => Promise<void>;
  onCancel: (transferId: string) => Promise<void>;
  onSaveFile: (transferId: string) => Promise<void>;
}

export function FileTransferSheet({
  transfers,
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
          <h2 id="file-sheet-title" style={{ margin: 0, fontSize: 18 }}>
            Encrypted File Transfers
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
          Files stream peer-to-peer in encrypted chunks with per-chunk BLAKE3 integrity checks.
          Nothing is saved to disk without receiver approval.
        </p>

        {transfers.length === 0 ? (
          <div className="card" style={{ color: 'var(--text-muted)' }}>
            No active or pending transfers in this session.
          </div>
        ) : (
          transfers.map((t) => {
            const pct =
              t.total_chunks > 0
                ? Math.round((t.completed_chunks / t.total_chunks) * 100)
                : 0;
            return (
              <article key={t.transfer_id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div className="session-meta-row">
                  <strong style={{ wordBreak: 'break-all' }}>{t.file_name}</strong>
                  <span
                    className={
                      t.status === 'integrity_failed'
                        ? 'badge badge-danger'
                        : t.status === 'completed'
                        ? 'badge badge-ok'
                        : 'badge'
                    }
                  >
                    {t.status.replace('_', ' ')}
                  </span>
                </div>

                <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                  {t.direction === 'incoming' ? 'Incoming' : 'Outgoing'} | {formatBytes(t.total_size)} |{' '}
                  {t.mime_type} | {t.completed_chunks}/{t.total_chunks} chunks verified
                </div>

                <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', wordBreak: 'break-all' }}>
                  BLAKE3: {t.file_hash_hex.slice(0, 24)}...
                </div>

                {t.ram_warning && (
                  <div className="notice-bar">
                    Large file ({formatBytes(t.total_size)}): RAM buffer usage will be elevated
                    until transfer finishes or is cancelled.
                  </div>
                )}

                {t.error && (
                  <div className="error-bar" role="alert">
                    {t.error}
                  </div>
                )}

                <div className="progress-track" aria-label={`Transfer progress ${pct}%`}>
                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                </div>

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

                  {(t.status === 'accepted' || t.status === 'transferring') && (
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
