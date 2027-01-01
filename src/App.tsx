import { useEffect, useRef, useState } from 'react';
import { DownloadView } from './components/DownloadView';
import { ActivityView } from './components/ActivityView';
import { Header } from './components/Header';
import { LibraryView } from './components/LibraryView';
import { SettingsView } from './components/SettingsView';
import {
  cancelDownload,
  clearFinished,
  clearHistory,
  getRuntimeLabel,
  getEngineStatus,
  getHistory,
  getQueue,
  getSettings,
  inspectUrl,
  removeHistoryItem,
  removeTask,
  retryDownload,
  saveSettings,
  startDownload,
  subscribeDownloadEvents,
} from './lib/api';
import { isActiveStatus } from './lib/format';
import type {
  AppSettings,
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
  concurrentFragments: 8,
  maxConcurrentDownloads: 3,
  useAria2cIfAvailable: false,
  embedThumbnail: false,
  embedMetadata: true,
  embedSubtitles: false,
  subtitleLang: 'en',
  cookiesFromBrowser: 'none',
  theme: document.documentElement.dataset.theme === 'paper' ? 'paper' : 'obsidian',
  backendApiUrl: '',
  backendApiKey: '',
};

export function App() {
  const [view, setView] = useState<AppView>('download');
  const [settings, setSettings] = useState<AppSettings>(INITIAL_SETTINGS);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [queue, setQueue] = useState<DownloadTask[]>([]);
  const [history, setHistory] = useState<DownloadTask[]>([]);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (view !== 'settings' || engine || getRuntimeLabel() !== 'web') return;
    let active = true;
    void getEngineStatus().then(value => { if (active) setEngine(value); }).catch(() => {});
    return () => { active = false; };
  }, [view, engine]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute(
      'content', settings.theme === 'paper' ? '#F5F3EE' : '#0E0E0D');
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
      setQueue(loadedQueue);
      setHistory(loadedHistory);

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

  // Keyboard shortcuts: Ctrl/Cmd+K focuses URL input.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setView('download');
        window.setTimeout(() => urlInputRef.current?.focus(), 0);
      } else if (e.altKey) {
        if (e.key === '1') setView('download');
        else if (e.key === '2') setView('library');
        else if (e.key === '3') setView('activity');
        else if (e.key === '4') setView('settings');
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

  const activeCount = queue.filter((t) => isActiveStatus(t.status)).length;

  return (
    <div className="app-shell app-shell-web">
      <Header
        activeView={view}
        onNavigate={setView}
        activeCount={activeCount}
        theme={settings.theme}
        onToggleTheme={() => void handleToggleTheme()}
      />

      <main className="app-container flex-1 py-6 space-y-4">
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
              setQueue((prev) => [retried, ...prev.filter((t) => t.id !== id && t.id !== retried.id)]);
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

        {view === 'activity' && <ActivityView queue={queue} />}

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
