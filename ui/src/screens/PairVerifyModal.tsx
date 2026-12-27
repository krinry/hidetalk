import { useState } from 'react';
import type { SessionSnapshot } from '../bridge/types';

interface PairVerifyModalProps {
  session: SessionSnapshot | null;
  pendingAcceptCode: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onCreateInvite: () => Promise<void>;
  onJoinInvite: (code: string) => Promise<void>;
  onCompleteHandshake: (sessionId: string, acceptCode: string) => Promise<void>;
  onToggleVerified: (sessionId: string, verified: boolean) => Promise<void>;
}

export function PairVerifyModal({
  session,
  pendingAcceptCode,
  busy,
  error,
  onClose,
  onCreateInvite,
  onJoinInvite,
  onCompleteHandshake,
  onToggleVerified,
}: PairVerifyModalProps) {
  const [inviteInput, setInviteInput] = useState('');
  const [acceptInput, setAcceptInput] = useState('');
  const [copied, setCopied] = useState<string | null>(null);

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      setCopied('Copy blocked by OS');
    }
  };

  const safetyGroups = session?.safety_number?.split(/\s+/) ?? [];

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-modal-title"
      onClick={onClose}
    >
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="session-meta-row">
          <h2 id="pair-modal-title" style={{ margin: 0, fontSize: 18 }}>
            Pair & Verify Peer
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        {error && (
          <div className="error-bar" role="alert">
            {error}
          </div>
        )}

        {session?.handshake_state === 'ready' && session.safety_number ? (
          <>
            <div className="session-meta-row">
              <span className="badge badge-ok">E2EE Keys Derived</span>
              <span className={session.verified ? 'badge badge-ok' : 'badge badge-warn'}>
                {session.verified ? 'Verified' : 'Unverified'}
              </span>
            </div>

            {pendingAcceptCode && (
              <div className="field">
                <label htmlFor="accept-code-out">
                  Send this Accept Code back to Peer A (auto-relayed if connected)
                </label>
                <textarea
                  id="accept-code-out"
                  className="textarea mono"
                  readOnly
                  value={pendingAcceptCode}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => void copyText('Accept code copied', pendingAcceptCode)}
                >
                  {copied === 'Accept code copied' ? 'Copied' : 'Copy Accept Code'}
                </button>
              </div>
            )}

            <div className="field">
              <label>Safety Number (compare all 12 groups out-of-band)</label>
              <div className="safety-grid mono" aria-label="60-digit Safety Number">
                {safetyGroups.map((group, idx) => (
                  <span key={`${group}-${idx}`}>{group}</span>
                ))}
              </div>
            </div>

            <button
              type="button"
              className={session.verified ? 'btn' : 'btn btn-primary'}
              disabled={busy}
              onClick={() => void onToggleVerified(session.session_id, !session.verified)}
            >
              {session.verified ? 'Mark as Unverified' : 'Mark Peer as Verified'}
            </button>
          </>
        ) : session?.pending_invite_code ? (
          <>
            <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 14 }}>
              Share this one-time invite code or QR with your peer. Only public keys and room
              metadata are included.
            </p>

            {session.pending_invite_qr_svg && (
              <div
                className="qr-frame"
                style={{ alignSelf: 'center' }}
                aria-label="Invite QR Code"
                dangerouslySetInnerHTML={{ __html: session.pending_invite_qr_svg }}
              />
            )}

            <div className="field">
              <label htmlFor="invite-code-out">One-time Invite Code</label>
              <textarea
                id="invite-code-out"
                className="textarea mono"
                readOnly
                value={session.pending_invite_code}
              />
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void copyText('Invite code copied', session.pending_invite_code ?? '')
                }
              >
                {copied === 'Invite code copied' ? 'Copied' : 'Copy Invite Code'}
              </button>
            </div>

            <div className="field">
              <label htmlFor="accept-code-in">
                Paste Peer Accept Code (if signaling relay is offline)
              </label>
              <textarea
                id="accept-code-in"
                className="textarea mono"
                placeholder="hta1:..."
                value={acceptInput}
                onChange={(e) => setAcceptInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !acceptInput.trim()}
                onClick={() =>
                  void onCompleteHandshake(session.session_id, acceptInput.trim())
                }
              >
                Complete Handshake
              </button>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void onCreateInvite()}
            >
              Create One-Time Session Invite
            </button>

            <div
              style={{
                borderTop: '1px solid var(--border)',
                paddingTop: 14,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div className="field">
                <label htmlFor="invite-code-in">Or paste a peer invite code</label>
                <textarea
                  id="invite-code-in"
                  className="textarea mono"
                  placeholder="htk1:..."
                  value={inviteInput}
                  onChange={(e) => setInviteInput(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="btn"
                disabled={busy || !inviteInput.trim()}
                onClick={() => void onJoinInvite(inviteInput.trim())}
              >
                Join Session
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
