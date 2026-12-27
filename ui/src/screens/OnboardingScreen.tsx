import { useEffect, useState } from 'react';

interface OnboardingScreenProps {
  busy: boolean;
  error: string | null;
  runtimeLabel: string;
  backendReady: boolean;
  signalingUrl: string;
  onCreateIdentity: (label: string, ephemeral: boolean, signalingUrl: string) => Promise<void>;
}

export function OnboardingScreen({
  busy,
  error,
  runtimeLabel,
  backendReady,
  signalingUrl,
  onCreateIdentity,
}: OnboardingScreenProps) {
  const [label, setLabel] = useState('');
  const [ephemeral, setEphemeral] = useState(true);
  const [serverUrl, setServerUrl] = useState(signalingUrl);

  useEffect(() => {
    setServerUrl(signalingUrl);
  }, [signalingUrl]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void onCreateIdentity(label.trim(), ephemeral, serverUrl.trim());
  };

  return (
    <main className="onboarding-wrap">
      <section className="card onboarding-card" aria-labelledby="onboarding-title">
        <div>
          <h1 id="onboarding-title" className="brand-title">
            HideTalk: Local Identity Setup
          </h1>
          <p style={{ color: 'var(--text-muted)', margin: '8px 0 0' }}>
            Generate an Ed25519 + X25519 keypair directly on this device. No phone number,
            email, password, or central account database is used.
          </p>
        </div>

        <div className="notice-bar" role="note">
          <strong>Realistic limits:</strong> Delivery is online-only (no server queue).
          Sessions live in RAM by default and wipe when closed. OS malware, rooted devices,
          or external cameras remain outside cryptographic protection.
        </div>

        {!backendReady && (
          <div className="error-bar" role="alert">
            Rust WASM backend (<span className="mono">/wasm/hidetalk_wasm.js</span>) is not
            built yet. Run <span className="mono">npm --prefix ui run build:wasm</span> for
            browser hosting, or launch via <span className="mono">cargo tauri dev</span>.
          </div>
        )}

        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          Runtime backend: <strong className="mono">{runtimeLabel}</strong>
        </div>

        {error && (
          <div className="error-bar" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="field">
            <label htmlFor="identity-label">Optional local display alias</label>
            <input
              id="identity-label"
              className="input"
              type="text"
              maxLength={32}
              placeholder="Leave blank for random peer ID"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="onboarding-signal-url">Signaling Server URL (Cloudflare Worker or local)</label>
            <input
              id="onboarding-signal-url"
              className="input mono"
              type="text"
              placeholder="wss://your-worker.workers.dev/ws"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
            />
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Accepts <span className="mono">https://...</span> or{' '}
              <span className="mono">wss://.../ws</span>. You can test or change STUN/TURN URLs
              anytime in <strong>Settings</strong>.
            </span>
          </div>

          <label className="toggle-row" htmlFor="ephemeral-mode" style={{ borderBottom: 'none', padding: 0 }}>
            <span>
              <strong style={{ display: 'block' }}>Ephemeral session identity</strong>
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Creates a single-use keypair kept only in memory for this launch.
              </span>
            </span>
            <input
              id="ephemeral-mode"
              type="checkbox"
              checked={ephemeral}
              onChange={(e) => setEphemeral(e.target.checked)}
              style={{ width: 20, height: 20 }}
            />
          </label>

          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !backendReady}
          >
            {busy ? 'Generating keys...' : 'Generate Local Keypair'}
          </button>
        </form>
      </section>
    </main>
  );
}
