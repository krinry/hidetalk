import { useState } from 'react';
import type { PrivacyMode, PrivacySettings } from '../bridge/types';

interface SettingsModalProps {
  settings: PrivacySettings;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onSaveSettings: (next: PrivacySettings) => Promise<void>;
  onResetIdentity: (label: string, ephemeral: boolean) => Promise<void>;
  onClose: () => void;
}

export function SettingsModal({
  settings,
  theme,
  onToggleTheme,
  onSaveSettings,
  onResetIdentity,
  onClose,
}: SettingsModalProps) {
  const [draft, setDraft] = useState<PrivacySettings>(settings);
  const [stunText, setStunText] = useState(settings.stun_urls.join('\n'));
  const [resetLabel, setResetLabel] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await onSaveSettings({
        ...draft,
        stun_urls: stunText
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
      onClick={onClose}
    >
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="session-meta-row">
          <h2 id="settings-title" style={{ margin: 0, fontSize: 18 }}>
            Privacy & Security Settings
          </h2>
          <button type="button" className="btn btn-compact" onClick={onClose}>
            Close
          </button>
        </div>

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="field">
            <label htmlFor="privacy-mode-select">Network Privacy Mode</label>
            <select
              id="privacy-mode-select"
              className="select"
              value={draft.privacy_mode}
              onChange={(e) =>
                setDraft({ ...draft, privacy_mode: e.target.value as PrivacyMode })
              }
            >
              <option value="direct_p2p">Direct P2P (lowest latency, peer sees public IP)</option>
              <option value="relay_only">Relay-Only (hides peer IP via TURN relay)</option>
              <option value="multi_hop_planned" disabled>
                Multi-Hop Anonymity (planned P2 milestone)
              </option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="ttl-select">Default Disappearing Timer (TTL)</label>
            <select
              id="ttl-select"
              className="select"
              value={draft.default_ttl_seconds === null ? 'none' : String(draft.default_ttl_seconds)}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  default_ttl_seconds: e.target.value === 'none' ? null : Number(e.target.value),
                })
              }
            >
              <option value="none">Off (RAM only until session burn)</option>
              <option value="15">15 seconds</option>
              <option value="60">1 minute</option>
              <option value="300">5 minutes</option>
              <option value="3600">1 hour</option>
            </select>
          </div>

          <label className="toggle-row" htmlFor="typing-toggle">
            <span>
              <strong style={{ display: 'block' }}>Send typing indicators</strong>
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Default off to avoid leaking typing timing metadata.
              </span>
            </span>
            <input
              id="typing-toggle"
              type="checkbox"
              checked={draft.send_typing_indicators}
              onChange={(e) =>
                setDraft({ ...draft, send_typing_indicators: e.target.checked })
              }
              style={{ width: 20, height: 20 }}
            />
          </label>

          <label className="toggle-row" htmlFor="receipt-toggle">
            <span>
              <strong style={{ display: 'block' }}>Send read receipts</strong>
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Default off to avoid transmitting read confirmations.
              </span>
            </span>
            <input
              id="receipt-toggle"
              type="checkbox"
              checked={draft.send_read_receipts}
              onChange={(e) =>
                setDraft({ ...draft, send_read_receipts: e.target.checked })
              }
              style={{ width: 20, height: 20 }}
            />
          </label>

          <div className="toggle-row">
            <span>
              <strong style={{ display: 'block' }}>Appearance Theme</strong>
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Current: {theme === 'dark' ? 'Dark' : 'Light'}
              </span>
            </span>
            <button type="button" className="btn btn-compact" onClick={onToggleTheme}>
              Switch to {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
          </div>

          <div className="field">
            <label htmlFor="signal-url">Stateless Signaling Endpoint (WebSocket)</label>
            <input
              id="signal-url"
              className="input mono"
              type="text"
              value={draft.signaling_url}
              onChange={(e) => setDraft({ ...draft, signaling_url: e.target.value })}
            />
          </div>

          <div className="field">
            <label htmlFor="stun-urls">STUN / TURN Servers (one per line)</label>
            <textarea
              id="stun-urls"
              className="textarea mono"
              value={stunText}
              onChange={(e) => setStunText(e.target.value)}
            />
          </div>

          <div className="notice-bar">
            <strong>Platform hardening note:</strong> Desktop/Web builds cannot fully block OS
            screenshots or external cameras. Android <span className="mono">FLAG_SECURE</span> /
            cloud backup opt-out and iOS capture blur apply via native mobile packaging.
          </div>

          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </form>

        <div
          style={{
            borderTop: '1px solid var(--border)',
            paddingTop: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div className="field">
            <label htmlFor="reset-id-label">Reset Identity (wipes all active sessions)</label>
            <input
              id="reset-id-label"
              className="input"
              placeholder="New optional alias"
              value={resetLabel}
              onChange={(e) => setResetLabel(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              void onResetIdentity(resetLabel.trim(), true).then(onClose);
            }}
          >
            Rotate Keypair & Wipe Sessions
          </button>
        </div>
      </div>
    </div>
  );
}
