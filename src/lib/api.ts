import type {
  AppSettings,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
  MediaInfo,
  Subscription,
} from '../types';
import { detectPlatformFromUrl, isValidHttpUrl } from './format';

export const GITHUB_REPO_URL = 'https://github.com/2platemomo/momo';
export const GITHUB_ORG_URL = 'https://github.com/2platemomo';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

const DEFAULT_SETTINGS: AppSettings = {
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

const STORAGE_KEYS = {
  settings: 'momo.preview.settings',
  history: 'momo.preview.history',
  subs: 'momo.preview.subs',
};

function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocal<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in preview mode.
  }
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

// Preview-mode simulation listeners so browser inspection works cleanly without claiming live Rust downloads.
type TaskListener = (task: DownloadTask) => void;
const previewListeners = new Set<TaskListener>();
const previewTimers = new Map<string, number>();
let previewQueue: DownloadTask[] = [];

function emitPreview(task: DownloadTask): void {
  previewListeners.forEach((fn) => fn(task));
}

export async function subscribeDownloadEvents(
  onUpdate: (task: DownloadTask) => void,
  onRemoved?: (id: string) => void
): Promise<() => void> {
  if (isTauriRuntime()) {
    const { listen } = await import('@tauri-apps/api/event');
    const un1 = await listen<DownloadTask>('download-updated', (e) => onUpdate(e.payload));
    const un2 = await listen<string>('download-removed', (e) => onRemoved?.(e.payload));
    return () => {
      un1();
      un2();
    };
  }
  previewListeners.add(onUpdate);
  return () => {
    previewListeners.delete(onUpdate);
  };
}

export async function getEngineStatus(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return tauriInvoke<EngineStatus>('engine_status');
  }
  return {
    ytDlp: {
      name: 'yt-dlp',
      available: false,
      path: null,
      version: null,
    },
    ffmpeg: {
      name: 'ffmpeg',
      available: false,
      path: null,
      version: null,
    },
    aria2c: {
      name: 'aria2c',
      available: false,
      path: null,
      version: null,
    },
    appVersion: '1.0.0',
    platform: 'browser-preview',
  };
}

export async function upgradeYtDlp(): Promise<string> {
  if (isTauriRuntime()) {
    return tauriInvoke<string>('upgrade_yt_dlp');
  }
  return 'Preview mode: yt-dlp updates run inside the native MOMO desktop app.';
}

export async function getSettings(): Promise<AppSettings> {
  if (isTauriRuntime()) {
    return tauriInvoke<AppSettings>('get_settings');
  }
  return { ...DEFAULT_SETTINGS, ...readLocal<Partial<AppSettings>>(STORAGE_KEYS.settings, {}) };
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  if (isTauriRuntime()) {
    return tauriInvoke<AppSettings>('save_settings', { settings });
  }
  const normalized: AppSettings = {
    ...settings,
    concurrentFragments: Math.min(16, Math.max(1, settings.concurrentFragments)),
    maxConcurrentDownloads: Math.min(6, Math.max(1, settings.maxConcurrentDownloads)),
  };
  writeLocal(STORAGE_KEYS.settings, normalized);
  return normalized;
}

export async function inspectUrl(rawUrl: string): Promise<MediaInfo> {
  if (!isValidHttpUrl(rawUrl)) {
    throw new Error('Enter a valid URL starting with https:// or http://.');
  }
  if (isTauriRuntime()) {
    return tauriInvoke<MediaInfo>('inspect_url', { url: rawUrl.trim() });
  }

  // Browser Preview Mode — clearly labeled illustrative format inspection for UI testing.
  const trimmed = rawUrl.trim();
  const platform = detectPlatformFromUrl(trimmed);
  const parsed = new URL(trimmed);
  const slug =
    parsed.searchParams.get('v') ||
    parsed.pathname.split('/').filter(Boolean).pop() ||
    'sample-media';
  const prettyTitle =
    slug.length <= 14 && !slug.includes('-')
      ? `${platform} Video · ${slug}`
      : slug
          .replace(/[-_]+/g, ' ')
          .replace(/\b\w/g, (c) => c.toUpperCase())
          .slice(0, 72);

  await new Promise((r) => setTimeout(r, 220));
  return {
    url: trimmed,
    id: slug.slice(0, 24),
    title: prettyTitle,
    uploader: `${platform} Creator`,
    platform,
    duration: 248,
    thumbnail: null,
    viewCount: null,
    isPlaylist: parsed.searchParams.has('list'),
    entries: parsed.searchParams.has('list')
      ? [
          { id: '1', title: 'Part 01 — Opening Sequence', url: trimmed, duration: 248 },
          { id: '2', title: 'Part 02 — Main Breakdown', url: trimmed, duration: 412 },
          { id: '3', title: 'Part 03 — Final Export', url: trimmed, duration: 196 },
        ]
      : [],
    videoFormats: [
      {
        formatId: 'best',
        label: 'Best available',
        ext: 'mp4',
        kind: 'video',
        height: 2160,
        fps: 60,
        filesize: 184_549_376,
        vcodec: 'vp9',
        note: 'Highest video + best audio',
      },
      {
        formatId: 'height:2160',
        label: '2160p 4K',
        ext: 'mp4',
        kind: 'video',
        height: 2160,
        fps: 60,
        filesize: 184_549_376,
        vcodec: 'vp9',
      },
      {
        formatId: 'height:1440',
        label: '1440p QHD',
        ext: 'mp4',
        kind: 'video',
        height: 1440,
        fps: 60,
        filesize: 98_566_144,
        vcodec: 'av01',
      },
      {
        formatId: 'height:1080',
        label: '1080p HD',
        ext: 'mp4',
        kind: 'video',
        height: 1080,
        fps: 60,
        filesize: 54_525_952,
        vcodec: 'avc1',
      },
      {
        formatId: 'height:720',
        label: '720p',
        ext: 'mp4',
        kind: 'video',
        height: 720,
        fps: 30,
        filesize: 26_214_400,
        vcodec: 'avc1',
      },
    ],
    audioFormats: [
      {
        formatId: 'id:251',
        label: '160 kbps OPUS',
        ext: 'opus',
        kind: 'audio',
        abr: 160,
        filesize: 5_033_164,
        acodec: 'opus',
      },
      {
        formatId: 'id:140',
        label: '128 kbps M4A',
        ext: 'm4a',
        kind: 'audio',
        abr: 128,
        filesize: 4_194_304,
        acodec: 'mp4a',
      },
      {
        formatId: 'bestaudio',
        label: '320 kbps MP3',
        ext: 'mp3',
        kind: 'audio',
        abr: 320,
        filesize: 9_961_472,
        acodec: 'mp3',
      },
    ],
    subtitles: ['en', 'hi'],
  };
}

export async function getQueue(): Promise<DownloadTask[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask[]>('get_queue');
  }
  return [...previewQueue];
}

export async function startDownload(request: DownloadRequest): Promise<DownloadTask> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask>('start_download', { request });
  }
  const settings = await getSettings();
  const formatLabel =
    request.kind === 'audio'
      ? `Audio · ${request.container.toUpperCase()}`
      : request.formatId === 'best'
      ? `Best · ${request.container.toUpperCase()}`
      : request.formatId.startsWith('height:')
      ? `${request.formatId.replace('height:', '')}p · ${request.container.toUpperCase()}`
      : `${request.formatId} · ${request.container.toUpperCase()}`;

  const totalBytes =
    request.kind === 'audio'
      ? request.formatId === 'id:251'
        ? 5_033_164
        : request.formatId === 'id:140'
        ? 4_194_304
        : 9_961_472
      : request.formatId === 'best' || request.formatId === 'height:2160'
      ? 184_549_376
      : request.formatId === 'height:1440'
      ? 98_566_144
      : request.formatId === 'height:720'
      ? 26_214_400
      : 54_525_952;
  const task: DownloadTask = {
    id: `preview-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    url: request.url,
    title: request.title || request.url,
    uploader: request.uploader,
    platform: request.platform,
    thumbnail: request.thumbnail,
    duration: request.duration,
    kind: request.kind,
    formatLabel,
    container: request.container,
    outputDir: request.outputDir || settings.downloadDir,
    outputPath: null,
    status: 'downloading',
    progress: 14,
    speed: 'Preview',
    eta: '—',
    downloadedBytes: Math.round(totalBytes * 0.14),
    totalBytes,
    error: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    request,
  };
  previewQueue = [task, ...previewQueue];
  emitPreview(task);

  const timer = window.setInterval(() => {
    const idx = previewQueue.findIndex((t) => t.id === task.id);
    if (idx === -1) {
      window.clearInterval(timer);
      previewTimers.delete(task.id);
      return;
    }
    const cur = previewQueue[idx];
    if (cur.status === 'cancelled' || cur.status === 'completed' || cur.status === 'failed') {
      window.clearInterval(timer);
      previewTimers.delete(task.id);
      return;
    }
    const nextProgress = Math.min(100, cur.progress + 22);
    const updated: DownloadTask =
      nextProgress >= 100
        ? {
            ...cur,
            status: 'completed',
            progress: 100,
            speed: null,
            eta: null,
            downloadedBytes: totalBytes,
            outputPath: `${cur.outputDir}/${cur.title}.${cur.container}`,
            completedAt: new Date().toISOString(),
          }
        : {
            ...cur,
            status: nextProgress >= 92 ? 'merging' : 'downloading',
            progress: nextProgress,
            downloadedBytes: Math.round((totalBytes * nextProgress) / 100),
          };
    previewQueue[idx] = updated;
    emitPreview(updated);
    if (updated.status === 'completed') {
      window.clearInterval(timer);
      previewTimers.delete(task.id);
      const hist = readLocal<DownloadTask[]>(STORAGE_KEYS.history, []);
      writeLocal(STORAGE_KEYS.history, [updated, ...hist.filter((h) => h.id !== updated.id)]);
    }
  }, 550);
  previewTimers.set(task.id, timer);
  return task;
}

export async function cancelDownload(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('cancel_download', { id });
  }
  const timer = previewTimers.get(id);
  if (timer) window.clearInterval(timer);
  previewTimers.delete(id);
  const idx = previewQueue.findIndex((t) => t.id === id);
  if (idx !== -1) {
    const updated: DownloadTask = {
      ...previewQueue[idx],
      status: 'cancelled',
      speed: null,
      eta: null,
    };
    previewQueue[idx] = updated;
    emitPreview(updated);
  }
}

export async function retryDownload(id: string): Promise<DownloadTask> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask>('retry_download', { id });
  }
  const existing = previewQueue.find((t) => t.id === id);
  if (!existing) throw new Error('Task not found.');
  previewQueue = previewQueue.filter((t) => t.id !== id);
  return startDownload(existing.request);
}

export async function removeTask(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('remove_task', { id });
  }
  const timer = previewTimers.get(id);
  if (timer) window.clearInterval(timer);
  previewTimers.delete(id);
  previewQueue = previewQueue.filter((t) => t.id !== id);
}

export async function clearFinished(): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('clear_finished');
  }
  previewQueue = previewQueue.filter(
    (t) => t.status === 'queued' || t.status === 'downloading' || t.status === 'merging'
  );
}

export async function getHistory(): Promise<DownloadTask[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask[]>('get_history');
  }
  return readLocal<DownloadTask[]>(STORAGE_KEYS.history, []);
}

export async function removeHistoryItem(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('remove_history_item', { id });
  }
  const next = readLocal<DownloadTask[]>(STORAGE_KEYS.history, []).filter((h) => h.id !== id);
  writeLocal(STORAGE_KEYS.history, next);
}

export async function clearHistory(): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('clear_history');
  }
  writeLocal(STORAGE_KEYS.history, []);
}

export async function openPath(path: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('open_path', { path });
  }
}

export async function revealInFolder(path: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('reveal_in_folder', { path });
  }
}

export async function pickDirectory(currentDir: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({
    directory: true,
    multiple: false,
    defaultPath: currentDir || undefined,
    title: 'Choose MOMO download folder',
  });
  return typeof selected === 'string' ? selected : null;
}

export async function readClipboardText(): Promise<string> {
  if (isTauriRuntime()) {
    const { readText } = await import('@tauri-apps/plugin-clipboard-manager');
    return (await readText()) || '';
  }
  if (navigator.clipboard?.readText) {
    return navigator.clipboard.readText();
  }
  return '';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function getSubscriptions(): Promise<Subscription[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<Subscription[]>('get_subscriptions');
  }
  return readLocal<Subscription[]>(STORAGE_KEYS.subs, []);
}

export async function addSubscription(feedUrl: string): Promise<Subscription> {
  if (!isValidHttpUrl(feedUrl)) {
    throw new Error('Enter a valid RSS or Atom feed URL starting with https://.');
  }
  if (isTauriRuntime()) {
    return tauriInvoke<Subscription>('add_subscription', { feedUrl: feedUrl.trim() });
  }
  const sub: Subscription = {
    id: `sub-${Date.now()}`,
    title: `Preview Feed (${new URL(feedUrl.trim()).hostname})`,
    feedUrl: feedUrl.trim(),
    siteUrl: new URL(feedUrl.trim()).origin,
    lastChecked: new Date().toISOString(),
    lastError: null,
    items: [
      {
        id: 'preview-ep-1',
        title: 'Live RSS parsing runs in the Rust desktop app',
        url: feedUrl.trim(),
        publishedAt: new Date().toISOString(),
        thumbnail: null,
        downloaded: false,
      },
    ],
  };
  const next = [sub, ...readLocal<Subscription[]>(STORAGE_KEYS.subs, [])];
  writeLocal(STORAGE_KEYS.subs, next);
  return sub;
}

export async function refreshSubscription(id: string): Promise<Subscription> {
  if (isTauriRuntime()) {
    return tauriInvoke<Subscription>('refresh_subscription', { id });
  }
  const subs = readLocal<Subscription[]>(STORAGE_KEYS.subs, []);
  const target = subs.find((s) => s.id === id);
  if (!target) throw new Error('Subscription not found.');
  const updated = { ...target, lastChecked: new Date().toISOString() };
  writeLocal(
    STORAGE_KEYS.subs,
    subs.map((s) => (s.id === id ? updated : s))
  );
  return updated;
}

export async function removeSubscription(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('remove_subscription', { id });
  }
  const next = readLocal<Subscription[]>(STORAGE_KEYS.subs, []).filter((s) => s.id !== id);
  writeLocal(STORAGE_KEYS.subs, next);
}
