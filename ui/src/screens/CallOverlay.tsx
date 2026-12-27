import { useEffect, useRef } from 'react';
import type { ConnectionMode } from '../bridge/types';
import { connectionBadgeLabel } from '../utils/format';

interface CallOverlayProps {
  peerLabel: string;
  connectionMode: ConnectionMode;
  withVideo: boolean;
  muted: boolean;
  cameraOff: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  error: string | null;
  onToggleMute: () => void;
  onToggleCamera: () => void;
  onHangup: () => Promise<void>;
}

export function CallOverlay({
  peerLabel,
  connectionMode,
  withVideo,
  muted,
  cameraOff,
  localStream,
  remoteStream,
  error,
  onToggleMute,
  onToggleCamera,
  onHangup,
}: CallOverlayProps) {
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream]);

  useEffect(() => {
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
    }
  }, [remoteStream]);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="call-title">
      <div className="modal-panel" style={{ maxWidth: 680 }}>
        <div className="session-meta-row">
          <div>
            <h2 id="call-title" style={{ margin: 0, fontSize: 18 }}>
              {withVideo ? 'Encrypted Video Call' : 'Encrypted Voice Call'}: {peerLabel}
            </h2>
          </div>
          <span
            className={
              connectionMode === 'direct_p2p'
                ? 'badge badge-ok'
                : connectionMode === 'relayed'
                ? 'badge badge-warn'
                : 'badge'
            }
          >
            {connectionBadgeLabel(connectionMode)}
          </span>
        </div>

        {error && (
          <div className="error-bar" role="alert">
            {error}
          </div>
        )}

        <div className="video-grid">
          <video
            ref={remoteVideoRef}
            className="video-box"
            autoPlay
            playsInline
            aria-label="Remote peer video stream"
          />
          <video
            ref={localVideoRef}
            className="video-box"
            autoPlay
            playsInline
            muted
            aria-label="Local camera preview"
          />
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
          <button type="button" className="btn" onClick={onToggleMute}>
            {muted ? 'Unmute Mic' : 'Mute Mic'}
          </button>
          {withVideo && (
            <button type="button" className="btn" onClick={onToggleCamera}>
              {cameraOff ? 'Enable Camera' : 'Disable Camera'}
            </button>
          )}
          <button type="button" className="btn btn-danger" onClick={() => void onHangup()}>
            End Call
          </button>
        </div>
      </div>
    </div>
  );
}
