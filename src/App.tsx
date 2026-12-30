import { useEffect, useRef, useState } from 'react';
import { DownloadView } from './components/DownloadView';
import { GamesView } from './components/GamesView';
import { Header } from './components/Header';
import { LibraryView } from './components/LibraryView';
import { SettingsView } from './components/SettingsView';
import { SubscriptionsView } from './components/SubscriptionsView';
import {
  addSubscription,
  cancelDownload,
  clearFinished,
  clearHistory,
  getEngineStatus,
  getHistory,
  getQueue,
  getSettings,
  getSubscriptions,
  GITHUB_ORG_URL,
  GITHUB_REPO_URL,
  inspectUrl,
  openExternalUrl,
  refreshSubscription,
  removeHistoryItem,
  removeSubscription,
  removeTask,
  retryDownload,
  saveSettings,
  startDownload,
  subscribeDownloadEvents,
} from './lib/api';
import { detectPlatformFromUrl, isActiveStatus } from './lib/format';
import type {
  AppSettings,
  AppView,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
  Subscription,
} from './types';

const INITIAL_SETTINGS: AppSettings = {
  downloadDir: 'Downloads/MOMO',
  defaultVideoQuality: '1080',
  defaultVideoContainer: 'mp4',
  defaultAudioFormat: 'mp3',
  concurrentFragments: 8,
  maxConcurrentDownloads: 3,
  useAria2cIfAvailable: true,
  embedThumbnail: true,
  embedMetadata: true,
  embedSubtitles: false,
  subtitleLang: 'en',
  cookiesFromBrowser: 'none',
  theme: 'paper',
};

export function App() {
  const [view, setView] = useState<AppView>('download');
  const [settings, setSettings] = useState<AppSettings>(INITIAL_SETTINGS);
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  const [queue, setQueue] = useState<DownloadTask[]>([]);
  const [history, setHistory] = useState<DownloadTask[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      const [loadedSettings, loadedEngine, loadedQueue, loadedHistory, loadedSubs] =
        await Promise.all([
          getSettings(),
          getEngineStatus(),
          getQueue(),
          getHistory(),
          getSubscriptions(),
        ]);
      if (disposed) return;
      setSettings(loadedSettings);
      setEngine(loadedEngine);
      setQueue(loadedQueue);
      setHistory(loadedHistory);
      setSubscriptions(loadedSubs);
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

  // Keyboard shortcuts: Ctrl/Cmd+K focuses URL input, Alt+1..4 switches views.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setView('download');
        window.setTimeout(() => urlInputRef.current?.focus(), 0);
      } else if (e.altKey) {
        if (e.key === '1') setView('download');
        else if (e.key === '2') setView('games');
        else if (e.key === '3') setView('library');
        else if (e.key === '4') setView('feeds');
        else if (e.key === '5') setView('settings');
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

  async function handleQuickFeedDownload(url: string, title: string) {
    const request: DownloadRequest = {
      url,
      title,
      platform: detectPlatformFromUrl(url),
      kind: 'video',
      formatId: `height:${settings.defaultVideoQuality}`,
      container: settings.defaultVideoContainer,
      outputDir: settings.downloadDir,
      embedThumbnail: settings.embedThumbnail,
      embedMetadata: settings.embedMetadata,
      embedSubtitles: settings.embedSubtitles,
      subtitleLang: settings.subtitleLang,
    };
    await handleStartDownload(request);
    setView('download');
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

      <main className="app-container flex-1 py-7">
        {view === 'download' && (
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
            onOpenGames={() => setView('games')}
          />
        )}

        {view === 'games' && <GamesView />}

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

        {view === 'feeds' && (
          <SubscriptionsView
            subscriptions={subscriptions}
            onAdd={async (feedUrl) => {
              const sub = await addSubscription(feedUrl);
              setSubscriptions((prev) => [sub, ...prev.filter((s) => s.id !== sub.id)]);
            }}
            onRefresh={async (id) => {
              const updated = await refreshSubscription(id);
              setSubscriptions((prev) => prev.map((s) => (s.id === id ? updated : s)));
            }}
            onRemove={async (id) => {
              await removeSubscription(id);
              setSubscriptions((prev) => prev.filter((s) => s.id !== id));
            }}
            onQuickDownload={handleQuickFeedDownload}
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

      <footer
        className="app-container py-5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono"
        style={{ borderTop: '1px solid var(--border)', color: 'var(--ink-muted)' }}
      >
        <span>
          MOMO ·{' '}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void openExternalUrl(GITHUB_ORG_URL)}
          >
            2platemomo
          </button>
        </span>
        <div className="flex items-center gap-4">
          <span>Rust · Tauri v2 · yt-dlp · FFmpeg</span>
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void openExternalUrl(GITHUB_REPO_URL)}
          >
            Source
          </button>
        </div>
      </footer>
    </div>
  );
}
