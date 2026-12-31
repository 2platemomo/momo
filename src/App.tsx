import { useEffect, useRef, useState } from 'react';
import { Download, X } from 'lucide-react';
import { DownloadView } from './components/DownloadView';
import { Header } from './components/Header';
import { LibraryView } from './components/LibraryView';
import { SettingsView } from './components/SettingsView';
import {
  APP_VERSION,
  cancelDownload,
  clearFinished,
  clearHistory,
  getRuntimeLabel,
  getEngineStatus,
  getHistory,
  getQueue,
  getSettings,
  inspectUrl,
  installAppUpdate,
  lookupAppUpdate,
  openExternalUrl,
  removeHistoryItem,
  removeTask,
  retryDownload,
  saveSettings,
  startDownload,
  subscribeDownloadEvents,
} from './lib/api';
import { isActiveStatus } from './lib/format';
import { isAndroidNative } from './lib/mobile';
import type {
  AppSettings,
  AppUpdateInfo,
  AppView,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
} from './types';

const INITIAL_SETTINGS: AppSettings = {
  downloadDir: 'Downloads/MOMO',
  defaultVideoQuality: 'best',
  defaultVideoContainer: 'mp4',
  defaultAudioFormat: 'mp3',
  concurrentFragments: isAndroidNative() ? 4 : 8,
  maxConcurrentDownloads: isAndroidNative() ? 2 : 3,
  useAria2cIfAvailable: false,
  embedThumbnail: false,
  embedMetadata: true,
  embedSubtitles: false,
  subtitleLang: 'en',
  cookiesFromBrowser: 'none',
  theme: 'paper',
  backendApiUrl: '',
  backendApiKey: '',
};

export function App() {
  const [view, setView] = useState<AppView>('download');
  const [settings, setSettings] = useState<AppSettings>(INITIAL_SETTINGS);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [queue, setQueue] = useState<DownloadTask[]>([]);
  const [history, setHistory] = useState<DownloadTask[]>([]);
  const [updateInfo, setUpdateInfo] = useState<AppUpdateInfo | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (view !== 'settings' || engine || getRuntimeLabel() !== 'web') return;
    let active = true;
    void getEngineStatus().then(value => { if (active) setEngine(value); }).catch(() => {});
    return () => { active = false; };
  }, [view, engine]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      const [loadedSettings, loadedQueue, loadedHistory] = await Promise.all([
        getSettings(),

        getQueue(),
        getHistory(),
      ]);
      if (disposed) return;
      setSettings(loadedSettings);
      if (getRuntimeLabel() !== 'web') void getEngineStatus().then(value => { if (!disposed) setEngine(value); }).catch(() => {});
      setQueue(loadedQueue);
      setHistory(loadedHistory);

      // Silently check GitHub Releases for a newer MOMO version on launch.
      if (getRuntimeLabel() === 'web') return;
      const available = await lookupAppUpdate().catch(() => null);
      if (!disposed && available) {
        setUpdateInfo(available);
      }
    })();

    let unsubscribe: (() => void) | undefined;
    void subscribeDownloadEvents(
      (task) => {
        setQueue((prev) => {
          const exists = prev.some((t) => t.id === task.id);
          return exists ? prev.map((t) => (t.id === task.id ? task : t)) : [task, ...prev];
        });
        if (task.status === 'completed') {
          setHistory((prev) => [task, ...prev.filter((h) => h.id !== task.id)]);
        }
      },
      (removedId) => {
        setQueue((prev) => prev.filter((t) => t.id !== removedId));
      }
    ).then((fn) => {
      unsubscribe = fn;
    });

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  // Keyboard shortcuts: Ctrl/Cmd+K focuses URL input, Alt+1..3 switches views.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setView('download');
        window.setTimeout(() => urlInputRef.current?.focus(), 0);
      } else if (e.altKey) {
        if (e.key === '1') setView('download');
        else if (e.key === '2') setView('library');
        else if (e.key === '3') setView('settings');
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  async function handleSaveSettings(next: AppSettings) {
    setSettings(next);
    const saved = await saveSettings(next);
    setSettings(saved);
  }

  async function handleToggleTheme() {
    const nextTheme = settings.theme === 'paper' ? 'obsidian' : 'paper';
    await handleSaveSettings({ ...settings, theme: nextTheme });
  }

  async function handleStartDownload(request: DownloadRequest) {
    const task = await startDownload(request);
    setQueue((prev) => [task, ...prev.filter((t) => t.id !== task.id)]);
  }

  async function handleInstallUpdate() {
    if (!updateInfo) return;
    setInstallingUpdate(true);
    setUpdateError(null);
    try {
      if (isAndroidNative() && updateInfo.apkUrl) {
        await installAppUpdate(updateInfo);
      } else {
        await openExternalUrl(updateInfo.releaseUrl);
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setInstallingUpdate(false);
    }
  }

  const activeCount = queue.filter((t) => isActiveStatus(t.status)).length;

  return (
    <div className="app-shell">
      <Header
        activeView={view}
        onNavigate={setView}
        activeCount={activeCount}
        theme={settings.theme}
        onToggleTheme={() => void handleToggleTheme()}
      />

      <main className="app-container flex-1 py-6 space-y-4">
        {updateInfo && (
          <div
            role="status"
            className="surface-panel p-3.5 flex flex-wrap items-center justify-between gap-3"
            style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-semibold">
                Update available: MOMO v{updateInfo.version}
                <span className="font-mono text-xs ml-2" style={{ color: 'var(--ink-muted)' }}>
                  (current v{APP_VERSION})
                </span>
              </p>
              {updateError ? (
                <p className="text-xs" style={{ color: 'var(--status-err)' }}>
                  {updateError}
                </p>
              ) : (
                <p className="text-xs truncate" style={{ color: 'var(--ink-secondary)' }}>
                  SHA-256 verified release from GitHub.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-primary"
                style={{ minHeight: '34px', padding: '0 12px', fontSize: '13px' }}
                disabled={installingUpdate}
                onClick={() => void handleInstallUpdate()}
              >
                <Download size={14} aria-hidden="true" />
                <span>{installingUpdate ? 'Downloading…' : isAndroidNative() && updateInfo.apkUrl ? 'Update now' : 'View update'}</span>
              </button>
              <button
                type="button"
                className="btn-icon"
                aria-label="Dismiss update notice"
                onClick={() => setUpdateInfo(null)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        <div hidden={view !== 'download'}>
          <DownloadView
            settings={settings}
            engine={engine}
            queue={queue}
            urlInputRef={urlInputRef}
            onInspect={inspectUrl}
            onStartDownload={handleStartDownload}
            onCancel={async (id) => {
              await cancelDownload(id);
            }}
            onRetry={async (id) => {
              const retried = await retryDownload(id);
              setQueue((prev) => [retried, ...prev.filter((t) => t.id !== id)]);
            }}
            onRemove={async (id) => {
              await removeTask(id);
              setQueue((prev) => prev.filter((t) => t.id !== id));
            }}
            onClearFinished={async () => {
              await clearFinished();
              setQueue((prev) => prev.filter((t) => isActiveStatus(t.status)));
            }}
            onOpenSettings={() => setView('settings')}
          />
        </div>

        {view === 'library' && (
          <LibraryView
            history={history}
            onRedownload={async (req) => {
              await handleStartDownload(req);
              setView('download');
            }}
            onRemoveItem={async (id) => {
              await removeHistoryItem(id);
              setHistory((prev) => prev.filter((item) => item.id !== id));
            }}
            onClearAll={async () => {
              await clearHistory();
              setHistory([]);
            }}
          />
        )}

        {view === 'settings' && (
          <SettingsView
            settings={settings}
            engine={engine}
            updateInfo={updateInfo}
            onUpdateFound={setUpdateInfo}
            onSave={handleSaveSettings}
            onRefreshEngine={async () => {
              setEngine(await getEngineStatus());
            }}
          />
        )}
      </main>
    </div>
  );
}
