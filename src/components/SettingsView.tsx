import { useState } from 'react';
import { FolderOpen, Github, RefreshCw } from 'lucide-react';
import {
  GITHUB_ORG_URL,
  GITHUB_REPO_URL,
  isTauriRuntime,
  openExternalUrl,
  pickDirectory,
  upgradeYtDlp,
} from '../lib/api';
import type { AppSettings, EngineStatus } from '../types';

interface SettingsViewProps {
  settings: AppSettings;
  engine: EngineStatus | null;
  onSave: (next: AppSettings) => Promise<void>;
  onRefreshEngine: () => Promise<void>;
}

export function SettingsView({
  settings,
  engine,
  onSave,
  onRefreshEngine,
}: SettingsViewProps) {
  const [upgrading, setUpgrading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const inDesktop = isTauriRuntime();

  function update<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    void onSave({ ...settings, [key]: value });
  }

  async function handleChooseDir() {
    const selected = await pickDirectory(settings.downloadDir);
    if (selected) {
      update('downloadDir', selected);
    }
  }

  async function handleUpgradeYtDlp() {
    setUpgrading(true);
    setStatusMessage(null);
    try {
      const msg = await upgradeYtDlp();
      setStatusMessage(msg);
      await onRefreshEngine();
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setUpgrading(false);
    }
  }

  return (
    <section aria-labelledby="settings-heading" className="space-y-6 pt-2">
      <div className="space-y-1.5">
        <p className="mono-label" style={{ color: 'var(--accent)' }}>
          04 / Preferences & Engine
        </p>
        <h1
          id="settings-heading"
          className="font-display"
          style={{ fontSize: 'clamp(2rem, 3.8vw, 2.85rem)', lineHeight: 1.05 }}
        >
          Settings
        </h1>
      </div>

      <div className="grid gap-5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))' }}>
        {/* Download Speed & Output */}
        <div className="surface-panel p-5 space-y-4">
          <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
            Downloads & speed
          </h2>

          <div className="space-y-1.5">
            <label htmlFor="setting-dir" className="text-sm font-medium">
              Output folder
            </label>
            <div className="flex gap-2">
              <input
                id="setting-dir"
                type="text"
                className="field-input font-mono text-xs"
                value={settings.downloadDir}
                onChange={(e) => update('downloadDir', e.target.value)}
              />
              {inDesktop && (
                <button type="button" className="btn-secondary" onClick={() => void handleChooseDir()}>
                  <FolderOpen size={15} aria-hidden="true" />
                  <span>Browse</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Default video</span>
              <select
                className="field-select"
                value={settings.defaultVideoQuality}
                onChange={(e) => update('defaultVideoQuality', e.target.value)}
              >
                <option value="2160">2160p 4K</option>
                <option value="1440">1440p QHD</option>
                <option value="1080">1080p HD</option>
                <option value="720">720p</option>
                <option value="best">Best available</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Video container</span>
              <select
                className="field-select"
                value={settings.defaultVideoContainer}
                onChange={(e) => update('defaultVideoContainer', e.target.value)}
              >
                <option value="mp4">MP4</option>
                <option value="mkv">MKV</option>
                <option value="webm">WebM</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Audio format</span>
              <select
                className="field-select"
                value={settings.defaultAudioFormat}
                onChange={(e) => update('defaultAudioFormat', e.target.value)}
              >
                <option value="mp3">MP3</option>
                <option value="m4a">M4A</option>
                <option value="flac">FLAC</option>
                <option value="opus">OPUS</option>
                <option value="wav">WAV</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Subtitle lang</span>
              <input
                type="text"
                className="field-input font-mono text-xs"
                value={settings.subtitleLang}
                onChange={(e) => update('subtitleLang', e.target.value)}
                placeholder="en"
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <label htmlFor="setting-frags" className="font-medium">
                Parallel fragments
              </label>
              <span className="font-mono tabular text-xs" style={{ color: 'var(--accent)' }}>
                {settings.concurrentFragments}x
              </span>
            </div>
            <input
              id="setting-frags"
              type="range"
              min={1}
              max={16}
              value={settings.concurrentFragments}
              onChange={(e) => update('concurrentFragments', Number(e.target.value))}
              className="w-full"
              style={{ accentColor: 'var(--accent)' }}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <label htmlFor="setting-jobs" className="font-medium">
                Simultaneous downloads
              </label>
              <span className="font-mono tabular text-xs" style={{ color: 'var(--accent)' }}>
                {settings.maxConcurrentDownloads}
              </span>
            </div>
            <input
              id="setting-jobs"
              type="range"
              min={1}
              max={6}
              value={settings.maxConcurrentDownloads}
              onChange={(e) => update('maxConcurrentDownloads', Number(e.target.value))}
              className="w-full"
              style={{ accentColor: 'var(--accent)' }}
            />
          </div>

          <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={settings.useAria2cIfAvailable}
              onChange={(e) => update('useAria2cIfAvailable', e.target.checked)}
              style={{ accentColor: 'var(--accent)', width: '15px', height: '15px' }}
            />
            <span>Multi-connection speed boost (when available)</span>
          </label>
        </div>

        {/* Auth, Appearance & Binary Status */}
        <div className="space-y-5">
          <div className="surface-panel p-5 space-y-4">
            <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
              Appearance & auth
            </h2>

            <div className="flex items-center gap-2" role="group" aria-label="Theme selection">
              <button
                type="button"
                className="pill-btn"
                aria-pressed={settings.theme === 'paper'}
                onClick={() => update('theme', 'paper')}
              >
                Rice Paper (Light)
              </button>
              <button
                type="button"
                className="pill-btn"
                aria-pressed={settings.theme === 'obsidian'}
                onClick={() => update('theme', 'obsidian')}
              >
                Obsidian (Dark)
              </button>
            </div>

            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Browser cookies</span>
              <select
                className="field-select"
                value={settings.cookiesFromBrowser}
                onChange={(e) => update('cookiesFromBrowser', e.target.value)}
              >
                <option value="none">None</option>
                <option value="chrome">Chrome</option>
                <option value="edge">Microsoft Edge</option>
                <option value="firefox">Firefox</option>
                <option value="brave">Brave</option>
              </select>
              <span className="block text-xs" style={{ color: 'var(--ink-muted)' }}>
                Helps download age-gated or member videos you already have access to.
              </span>
            </label>
          </div>

          <div className="surface-panel p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
                Download components
              </h2>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleUpgradeYtDlp()}
                disabled={upgrading}
              >
                <RefreshCw size={13} className={upgrading ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{upgrading ? 'Updating…' : 'Check updates'}</span>
              </button>
            </div>

            <div className="space-y-2 text-sm">
              {[engine?.ytDlp, engine?.ffmpeg, engine?.aria2c].map((bin, idx) => {
                const label = ['Downloader Core', 'Media Processor', 'Speed Accelerator'][idx];
                const ok = Boolean(bin?.available);
                return (
                  <div
                    key={label}
                    className="flex items-center justify-between gap-3 py-1.5"
                    style={{ borderBottom: idx < 2 ? '1px solid var(--border)' : 0 }}
                  >
                    <span className="text-sm">{label}</span>
                    <div className="flex items-center gap-2 min-w-0">
                      {bin?.version && (
                        <span className="text-xs font-mono truncate max-w-[160px]" style={{ color: 'var(--ink-muted)' }}>
                          {bin.version}
                        </span>
                      )}
                      <span className="status-chip" data-tone={ok ? 'ok' : 'neutral'}>
                        {ok ? 'Ready' : inDesktop ? 'Missing' : 'App only'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            {statusMessage && (
              <p role="status" className="text-xs font-mono" style={{ color: 'var(--ink-secondary)' }}>
                {statusMessage}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* 2platemomo Attribution */}
      <div className="surface-panel p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <img
            src="/momo-logo.png"
            alt=""
            width={36}
            height={36}
            style={{ borderRadius: '8px', flexShrink: 0, display: 'block' }}
            aria-hidden="true"
          />
          <div>
            <p className="font-semibold text-sm">
              MOMO v{engine?.appVersion ?? '1.0.0'} · Built by{' '}
              <button
                type="button"
                className="underline underline-offset-2"
                onClick={() => void openExternalUrl(GITHUB_ORG_URL)}
              >
                2platemomo
              </button>
            </p>
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              Fast, free, open-source video and audio downloader. MIT License.
            </p>
          </div>
        </div>

        <button
          type="button"
          className="btn-secondary"
          onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
        >
          <Github size={15} aria-hidden="true" />
          <span>github.com/2platemomo/momo</span>
        </button>
      </div>
    </section>
  );
}
