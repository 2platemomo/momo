import { useRef, useState } from 'react';
import { Download, FolderOpen, Github, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  APP_VERSION,
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  getRuntimeLabel,
  installAppUpdate,
  isTauriRuntime,
  lookupAppUpdate,
  openExternalUrl,
  pickDirectory,
  upgradeYtDlp,
} from '../lib/api';
import { isAndroidNative, testBackendHealth } from '../lib/mobile';
import { validateBackendApiUrl } from '../lib/security';
import type { AppSettings, AppUpdateInfo, EngineStatus } from '../types';

interface SettingsViewProps {
  settings: AppSettings;
  engine: EngineStatus | null;
  updateInfo: AppUpdateInfo | null;
  onUpdateFound: (info: AppUpdateInfo | null) => void;
  onSave: (next: AppSettings) => Promise<void>;
  onRefreshEngine: () => Promise<void>;
}

export function SettingsView({
  settings,
  engine,
  updateInfo,
  onUpdateFound,
  onSave,
  onRefreshEngine,
}: SettingsViewProps) {
  const [upgrading, setUpgrading] = useState(false);
  const [checkingApp, setCheckingApp] = useState(false);
  const [installingApp, setInstallingApp] = useState(false);
  const [testingApi, setTestingApi] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [appUpdateMessage, setAppUpdateMessage] = useState<string | null>(null);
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
    if (selected) update('downloadDir', selected);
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

  async function handleCheckAppUpdate() {
    setCheckingApp(true);
    setAppUpdateMessage(null);
    try {
      const found = await lookupAppUpdate();
      onUpdateFound(found);
      setAppUpdateMessage(
        found
          ? `New version v${found.version} ready (SHA-256 verified).`
          : `You are on the latest version (v${APP_VERSION}).`
      );
    } catch {
      setAppUpdateMessage('Could not check GitHub Releases right now.');
    } finally {
      setCheckingApp(false);
    }
  }

  async function handleInstallAppUpdate() {
    if (!updateInfo) return;
    setInstallingApp(true);
    setAppUpdateMessage(null);
    try {
      await installAppUpdate(updateInfo);
    } catch (err) {
      setAppUpdateMessage(err instanceof Error ? err.message : 'Install failed.');
    } finally {
      setInstallingApp(false);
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
          03 / Preferences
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
        {/* Download Preferences */}
        <div className="surface-panel p-5 space-y-4">
          <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
            Downloads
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
                Saved directly to Movies/MOMO (visible in Gallery &amp; Files).
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Default quality</span>
              <select
                className="field-select"
                value={settings.defaultVideoQuality}
                onChange={(e) => update('defaultVideoQuality', e.target.value)}
              >
                <option value="best">Best available</option>
                <option value="2160">2160p 4K</option>
                <option value="1440">1440p QHD</option>
                <option value="1080">1080p HD</option>
                <option value="720">720p</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="text-sm font-medium">Container</span>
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

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <label htmlFor="setting-frags" className="font-medium">
                Parallel speed streams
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
        </div>

        {/* Appearance, Updates, API & Engine */}
        <div className="space-y-5">
          <div className="surface-panel p-5 space-y-4">
            <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
              Theme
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
          </div>

          <div className="surface-panel p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
                App updates (v{APP_VERSION})
              </h2>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleCheckAppUpdate()}
                disabled={checkingApp}
              >
                <RefreshCw size={13} className={checkingApp ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{checkingApp ? 'Checking…' : 'Check update'}</span>
              </button>
            </div>

            {updateInfo && (
              <button
                type="button"
                className="btn-primary w-full"
                disabled={installingApp}
                onClick={() => void handleInstallAppUpdate()}
              >
                <Download size={15} aria-hidden="true" />
                <span>
                  {installingApp
                    ? 'Downloading & verifying SHA-256…'
                    : isAndroidNative() && updateInfo.apkUrl
                    ? `Install v${updateInfo.version}`
                    : `Open v${updateInfo.version}`}
                </span>
              </button>
            )}

            {appUpdateMessage && (
              <p role="status" className="text-xs font-mono" style={{ color: 'var(--ink-secondary)' }}>
                {appUpdateMessage}
              </p>
            )}
          </div>

          {!inDesktop && (
            <div className="surface-panel p-5 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
                  Backend API {runtime === 'ios' ? '(Required on iOS)' : '(Optional)'}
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
              <input
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                className="field-input font-mono text-xs"
                value={settings.backendApiUrl ?? ''}
                onChange={(e) => update('backendApiUrl', e.target.value)}
                placeholder="https://momo-api.yourdomain.com"
                aria-label="HTTPS Server URL"
              />
              <input
                type="password"
                autoComplete="off"
                className="field-input font-mono text-xs"
                value={settings.backendApiKey ?? ''}
                onChange={(e) => update('backendApiKey', e.target.value)}
                placeholder="API Bearer Key (optional)"
                aria-label="API Bearer Key"
              />
              {apiMessage && (
                <p role="status" className="text-xs font-mono" style={{ color: 'var(--ink-secondary)' }}>
                  {apiMessage}
                </p>
              )}
            </div>
          )}

          <div className="surface-panel p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="mono-label" style={{ color: 'var(--ink-secondary)' }}>
                Engine
              </h2>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleUpgradeYtDlp()}
                disabled={upgrading}
              >
                <RefreshCw size={13} className={upgrading ? 'animate-spin' : ''} aria-hidden="true" />
                <span>{upgrading ? 'Updating…' : 'Refresh engine'}</span>
              </button>
            </div>
            <div className="space-y-1.5 text-sm">
              {[engine?.ytDlp, engine?.ffmpeg, engine?.aria2c].map((bin, idx) => {
                const label = componentLabels[idx];
                const ok = Boolean(bin?.available);
                return (
                  <div
                    key={label}
                    className="flex items-center justify-between gap-3 py-1"
                    style={{ borderBottom: idx < 2 ? '1px solid var(--border)' : 0 }}
                  >
                    <span className="text-sm">{label}</span>
                    <div className="flex items-center gap-2 min-w-0">
                      {bin?.version && (
                        <span className="text-xs font-mono truncate max-w-[140px]" style={{ color: 'var(--ink-muted)' }}>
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

      <div className="flex flex-wrap items-center gap-2 pt-1">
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
          <Github size={14} aria-hidden="true" />
          <span>2platemomo/momo</span>
        </button>
      </div>
    </section>
  );
}
