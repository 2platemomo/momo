import { useRef, useState } from 'react';
import { FolderOpen, Github, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  APP_VERSION,
  GITHUB_ORG_URL,
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  getRuntimeLabel,
  isTauriRuntime,
  openExternalUrl,
  pickDirectory,
  upgradeYtDlp,
} from '../lib/api';
import { testBackendHealth } from '../lib/mobile';
import { validateBackendApiUrl } from '../lib/security';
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
  const [testingApi, setTestingApi] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [apiMessage, setApiMessage] = useState<string | null>(null);
  const apiTestReqId = useRef(0);
  const inDesktop = isTauriRuntime();
  const runtime = getRuntimeLabel();

  function update<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    if (key === 'backendApiUrl' || key === 'backendApiKey') {
      apiTestReqId.current += 1;
      setApiMessage(null);
      setTestingApi(false);
    }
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

  async function handleTestBackend() {
    const check = validateBackendApiUrl(settings.backendApiUrl ?? '');
    if (!check.ok) {
      setApiMessage(check.error);
      return;
    }
    const reqId = (apiTestReqId.current += 1);
    setTestingApi(true);
    setApiMessage(null);
    try {
      const status = await testBackendHealth(settings);
      if (apiTestReqId.current !== reqId) return;
      setApiMessage(
        status.ytDlp.available
          ? `Connected securely${status.ytDlp.version ? ` · yt-dlp ${status.ytDlp.version}` : ''}.`
          : 'Reached server, but downloader engine reported unavailable.'
      );
      await onRefreshEngine();
    } catch (err) {
      if (apiTestReqId.current !== reqId) return;
      setApiMessage(err instanceof Error ? err.message : 'Could not reach backend API.');
    } finally {
      if (apiTestReqId.current === reqId) setTestingApi(false);
    }
  }

  const componentLabels =
    runtime === 'android'
      ? ['Embedded yt-dlp', 'Embedded FFmpeg', 'Embedded aria2c']
      : runtime === 'ios'
      ? ['Backend yt-dlp API', 'Backend FFmpeg', 'Backend aria2c']
      : ['Downloader Core', 'Media Processor', 'Speed Accelerator'];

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
                readOnly={runtime === 'android' || runtime === 'ios'}
              />
              {inDesktop && (
                <button type="button" className="btn-secondary" onClick={() => void handleChooseDir()}>
                  <FolderOpen size={15} aria-hidden="true" />
                  <span>Browse</span>
                </button>
              )}
            </div>
            {runtime === 'android' && (
              <span className="block text-xs" style={{ color: 'var(--ink-muted)' }}>
                Saved safely to your phone&apos;s public Downloads/MOMO folder via Android MediaStore.
              </span>
            )}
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

        {/* Auth, Mobile API, Appearance & Binary Status */}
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

            {inDesktop && (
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
            )}
          </div>

          {!inDesktop && (
            <div className="surface-panel p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
                  Mobile Backend API {runtime === 'ios' ? '(Required on iOS)' : '(Optional)'}
                </h2>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handleTestBackend()}
                  disabled={testingApi}
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>{testingApi ? 'Testing…' : 'Test API'}</span>
                </button>
              </div>

              <label className="block space-y-1">
                <span className="text-sm font-medium">HTTPS Server URL</span>
                <input
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  className="field-input font-mono text-xs"
                  value={settings.backendApiUrl ?? ''}
                  onChange={(e) => update('backendApiUrl', e.target.value)}
                  placeholder="https://momo-api.yourdomain.com"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-sm font-medium">API Bearer Key (optional)</span>
                <input
                  type="password"
                  autoComplete="off"
                  className="field-input font-mono text-xs"
                  value={settings.backendApiKey ?? ''}
                  onChange={(e) => update('backendApiKey', e.target.value)}
                  placeholder="Matches MOMO_API_KEY on server"
                />
              </label>

              <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                {runtime === 'android'
                  ? 'Leave empty to use Android on-device yt-dlp + FFmpeg directly.'
                  : 'iOS blocks embedded yt-dlp binaries. Point to your self-hosted MOMO server (server/ folder in repo). HTTPS required for remote hosts.'}
              </p>

              {apiMessage && (
                <p role="status" className="text-xs font-mono" style={{ color: 'var(--ink-secondary)' }}>
                  {apiMessage}
                </p>
              )}
            </div>
          )}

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
                const label = componentLabels[idx];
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
                      <span className="status-chip" data-tone={ok ? 'ok' : runtime === 'ios' ? 'warn' : 'neutral'}>
                        {ok ? 'Ready' : inDesktop || runtime === 'android' ? 'Missing' : runtime === 'ios' ? 'Set API' : 'App only'}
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

      {/* Pre-configured Repository & Attribution */}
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
              MOMO v{engine?.appVersion ?? APP_VERSION} · Built by{' '}
              <button
                type="button"
                className="underline underline-offset-2"
                onClick={() => void openExternalUrl(GITHUB_ORG_URL)}
              >
                2platemomo
              </button>
            </p>
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              Repository pre-configured · Zero manual repo setup · MIT License.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void openExternalUrl(GITHUB_RELEASES_URL)}
          >
            <span>Releases</span>
          </button>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
          >
            <Github size={15} aria-hidden="true" />
            <span>github.com/2platemomo/momo</span>
          </button>
        </div>
      </div>
    </section>
  );
}
