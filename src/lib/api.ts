import { Browser } from '@capacitor/browser';
import { Clipboard } from '@capacitor/clipboard';
import type {
  AppSettings,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
  MediaInfo,
  Subscription,
} from '../types';
import { detectPlatformFromUrl } from './format';
import {
  cancelBackendDownload,
  fetchFeedViaBackend,
  inspectViaBackend,
  isAndroidNative,
  isCapacitorNative,
  isIosNative,
  MomoEngine,
  parseFeedXml,
  parseYtDlpJsonToMediaInfo,
  pollBackendDownload,
  startBackendDownload,
  testBackendHealth,
} from './mobile';
import {
  isSafeExternalUrl,
  sanitizeContainer,
  sanitizeFormatId,
  sanitizeSubtitleLang,
  validateBackendApiUrl,
  validateSafeMediaUrl,
} from './security';
import { checkForAppUpdate } from './updater';
import type { AppUpdateInfo } from '../types';

export const GITHUB_REPO_URL = 'https://github.com/2platemomo/momo';
export const GITHUB_RELEASES_URL = 'https://github.com/2platemomo/momo/releases/latest';
export const GITHUB_ORG_URL = 'https://github.com/2platemomo';
export const APP_VERSION = '1.3.1';

export async function lookupAppUpdate(): Promise<AppUpdateInfo | null> {
  let abi: string | undefined;
  if (isAndroidNative()) {
    try {
      const res = await MomoEngine.getDeviceAbi();
      abi = res.abi;
    } catch {
      abi = undefined;
    }
  }
  return checkForAppUpdate(APP_VERSION, abi);
}

export async function installAppUpdate(info: AppUpdateInfo): Promise<void> {
  if (!isAndroidNative() || !info.apkUrl) {
    await openExternalUrl(info.releaseUrl);
    return;
  }
  if (!info.apkSha256) {
    throw new Error('Release is missing SHA-256 digest verification.');
  }
  await MomoEngine.downloadAndInstallUpdate({
    url: info.apkUrl,
    expectedSha256: info.apkSha256,
    version: info.version,
  });
}

const INSPECT_CACHE_TTL_MS = 5 * 60 * 1000;
const INSPECT_CACHE_MAX = 50;
const pendingInspections = new Map<string, Promise<MediaInfo>>();
const inspectCache = new Map<string, { at: number; info: MediaInfo }>();

function readInspectCache(url: string): MediaInfo | null {
  const hit = inspectCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > INSPECT_CACHE_TTL_MS) {
    inspectCache.delete(url);
    return null;
  }
  return hit.info;
}

function writeInspectCache(url: string, info: MediaInfo): void {
  if (inspectCache.size >= INSPECT_CACHE_MAX) {
    const oldestKey = inspectCache.keys().next().value;
    if (oldestKey) inspectCache.delete(oldestKey);
  }
  inspectCache.set(url, { at: Date.now(), info });
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isMobileNative(): boolean {
  return isCapacitorNative();
}

export function canOpenFiles(): boolean {
  return isTauriRuntime() || isAndroidNative();
}

export function getRuntimeLabel(): 'desktop' | 'android' | 'ios' | 'web' {
  if (isTauriRuntime()) return 'desktop';
  if (isAndroidNative()) return 'android';
  if (isIosNative()) return 'ios';
  return 'web';
}

const DEFAULT_SETTINGS: AppSettings = {
  downloadDir: isAndroidNative() ? 'Movies/MOMO' : isIosNative() ? 'Files/MOMO' : 'Downloads/MOMO',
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

const STORAGE_KEYS = {
  settings: 'momo.settings.v2',
  history: 'momo.history.v1',
  subs: 'momo.subs.v1',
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
    // Ignore storage quota errors.
  }
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

// Local queue & listener registry for Android native, Backend API (iOS/Web), and browser preview.
type TaskListener = (task: DownloadTask) => void;
const listeners = new Set<TaskListener>();
const pollTimers = new Map<string, number>();
const pollGenerations = new Map<string, number>();
const backendJobSettings = new Map<string, AppSettings>();
let localQueue: DownloadTask[] = [];
let nativeProgressSubscribed = false;

function nextGeneration(id: string): number {
  const next = (pollGenerations.get(id) ?? 0) + 1;
  pollGenerations.set(id, next);
  return next;
}

function stopPolling(id: string): void {
  nextGeneration(id);
  const timer = pollTimers.get(id);
  if (timer) window.clearTimeout(timer);
  pollTimers.delete(id);
}

function emitTask(task: DownloadTask): void {
  localQueue = localQueue.some((t) => t.id === task.id)
    ? localQueue.map((t) => (t.id === task.id ? task : t))
    : [task, ...localQueue];
  // Persist before notifying listeners so immediate getHistory() reads include this item.
  if (task.status === 'completed') {
    const hist = readLocal<DownloadTask[]>(STORAGE_KEYS.history, []);
    writeLocal(STORAGE_KEYS.history, [task, ...hist.filter((h) => h.id !== task.id)].slice(0, 250));
  }
  listeners.forEach((fn) => fn(task));
}

function formatTaskLabel(request: DownloadRequest): string {
  const container = sanitizeContainer(request.kind, request.container);
  const formatId = sanitizeFormatId(request.kind, request.formatId);
  if (request.kind === 'audio') return `Audio · ${container.toUpperCase()}`;
  if (formatId === 'best') return `Best · ${container.toUpperCase()}`;
  if (formatId.startsWith('height:')) return `${formatId.replace('height:', '')}p · ${container.toUpperCase()}`;
  return `${formatId} · ${container.toUpperCase()}`;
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

  listeners.add(onUpdate);

  if (isAndroidNative() && !nativeProgressSubscribed) {
    nativeProgressSubscribed = true;
    void MomoEngine.addListener('downloadProgress', (ev) => {
      const existing = localQueue.find((t) => t.id === ev.id);
      if (!existing) return;
      const updated: DownloadTask = {
        ...existing,
        status: ev.status,
        progress: Number.isFinite(ev.progress) ? Math.min(100, Math.max(0, ev.progress)) : existing.progress,
        speed: ev.speed ?? existing.speed,
        eta: ev.eta ?? existing.eta,
        downloadedBytes: ev.downloadedBytes ?? existing.downloadedBytes,
        totalBytes: ev.totalBytes ?? existing.totalBytes,
        outputPath: ev.outputPath ?? existing.outputPath,
        error: ev.error ?? (ev.status === 'failed' ? existing.error : null),
        completedAt: ev.status === 'completed' ? new Date().toISOString() : existing.completedAt,
      };
      emitTask(updated);
    });
  }

  return () => {
    listeners.delete(onUpdate);
  };
}

function readCurrentSettingsSync(): AppSettings {
  return { ...DEFAULT_SETTINGS, ...readLocal<Partial<AppSettings>>(STORAGE_KEYS.settings, {}) };
}

function hasConfiguredBackend(settings: AppSettings): boolean {
  return Boolean(settings.backendApiUrl?.trim()) && validateBackendApiUrl(settings.backendApiUrl ?? '').ok;
}

export async function getEngineStatus(): Promise<EngineStatus> {
  if (isTauriRuntime()) {
    return tauriInvoke<EngineStatus>('engine_status');
  }
  const settings = readCurrentSettingsSync();
  if (isAndroidNative() && !hasConfiguredBackend(settings)) {
    try {
      return await MomoEngine.engineStatus();
    } catch {
      return {
        ytDlp: { name: 'yt-dlp', available: false },
        ffmpeg: { name: 'ffmpeg', available: false },
        aria2c: { name: 'aria2c', available: false },
        appVersion: APP_VERSION,
        platform: 'android',
      };
    }
  }
  if (hasConfiguredBackend(settings)) {
    try {
      return await testBackendHealth(settings);
    } catch {
      return {
        ytDlp: { name: 'yt-dlp', available: false },
        ffmpeg: { name: 'ffmpeg', available: false },
        aria2c: { name: 'aria2c', available: false },
        appVersion: APP_VERSION,
        platform: isIosNative() ? 'ios-remote-api' : 'remote-api',
      };
    }
  }
  return {
    ytDlp: { name: 'yt-dlp', available: false, path: null, version: null },
    ffmpeg: { name: 'ffmpeg', available: false, path: null, version: null },
    aria2c: { name: 'aria2c', available: false, path: null, version: null },
    appVersion: APP_VERSION,
    platform: isIosNative() ? 'ios' : 'browser-preview',
  };
}

export async function upgradeYtDlp(): Promise<string> {
  if (isTauriRuntime()) {
    return tauriInvoke<string>('upgrade_yt_dlp');
  }
  if (isAndroidNative()) {
    const res = await MomoEngine.updateYtDlp();
    return res.message;
  }
  const settings = readCurrentSettingsSync();
  if (hasConfiguredBackend(settings)) {
    const status = await testBackendHealth(settings);
    return status.ytDlp.version
      ? `Connected to backend API (yt-dlp ${status.ytDlp.version}).`
      : 'Connected to backend API.';
  }
  if (isIosNative()) {
    throw new Error('Configure your HTTPS Backend API URL in Settings first.');
  }
  return 'Component updates run inside the MOMO desktop and Android apps.';
}

export async function getSettings(): Promise<AppSettings> {
  if (isTauriRuntime()) {
    return tauriInvoke<AppSettings>('get_settings');
  }
  return readCurrentSettingsSync();
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  if (isTauriRuntime()) {
    return tauriInvoke<AppSettings>('save_settings', { settings });
  }
  const normalized: AppSettings = {
    ...settings,
    concurrentFragments: Math.min(16, Math.max(1, settings.concurrentFragments)),
    maxConcurrentDownloads: Math.min(6, Math.max(1, settings.maxConcurrentDownloads)),
    subtitleLang: sanitizeSubtitleLang(settings.subtitleLang),
    backendApiUrl: (settings.backendApiUrl ?? '').trim(),
    backendApiKey: (settings.backendApiKey ?? '').trim(),
  };
  writeLocal(STORAGE_KEYS.settings, normalized);
  pendingInspections.clear();
  inspectCache.clear();
  return normalized;
}

export async function inspectUrl(rawUrl: string, browser = false): Promise<MediaInfo> {
  const checked = validateSafeMediaUrl(rawUrl);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const url = checked.url;
  const cached = browser ? null : readInspectCache(url);
  if (cached) {
    return cached;
  }

  const settings = readCurrentSettingsSync();
  const isNativeAndroid = isAndroidNative() && !hasConfiguredBackend(settings);
  const runInspect = async (): Promise<MediaInfo> => {
    if (isTauriRuntime()) {
      return tauriInvoke<MediaInfo>('inspect_url', { url });
    }
    if (isNativeAndroid) {
      const { json } = await MomoEngine.inspectUrl({ url, browser });
      return parseYtDlpJsonToMediaInfo(url, json);
    }
    if (hasConfiguredBackend(settings)) {
      return inspectViaBackend(url, settings);
    }
    return null as unknown as MediaInfo;
  };

  if (isTauriRuntime() || isNativeAndroid || hasConfiguredBackend(settings)) {
    // Only deduplicate standard inspections so user-opened player flows never mix with cached ones.
    if (browser) {
      const info = await runInspect();
      writeInspectCache(url, info);
      return info;
    }
    const pending = pendingInspections.get(url);
    if (pending) return pending;
    const request = runInspect();
    pendingInspections.set(url, request);
    try {
      const info = await request;
      if (pendingInspections.get(url) === request) writeInspectCache(url, info);
      return info;
    } finally {
      if (pendingInspections.get(url) === request) pendingInspections.delete(url);
    }
  }

  // iOS requires a backend API URL — never pretend to download locally on iOS.
  if (isIosNative()) {
    throw new Error(
      'Set your HTTPS MOMO Backend API URL in Settings (04 / Settings → Mobile Backend API) to inspect and download on iOS.'
    );
  }

  // Browser Preview Mode — illustrative inspection for web UI demo.
  const trimmed = checked.url;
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
      { formatId: 'best', label: 'Best available', ext: 'mp4', kind: 'video', height: 2160, fps: 60, filesize: 184_549_376, vcodec: 'vp9', note: 'Highest video + best audio' },
      { formatId: 'height:2160', label: '2160p 4K', ext: 'mp4', kind: 'video', height: 2160, fps: 60, filesize: 184_549_376, vcodec: 'vp9' },
      { formatId: 'height:1440', label: '1440p QHD', ext: 'mp4', kind: 'video', height: 1440, fps: 60, filesize: 98_566_144, vcodec: 'av01' },
      { formatId: 'height:1080', label: '1080p HD', ext: 'mp4', kind: 'video', height: 1080, fps: 60, filesize: 54_525_952, vcodec: 'avc1' },
      { formatId: 'height:720', label: '720p', ext: 'mp4', kind: 'video', height: 720, fps: 30, filesize: 26_214_400, vcodec: 'avc1' },
    ],
    audioFormats: [
      { formatId: 'id:251', label: '160 kbps OPUS', ext: 'opus', kind: 'audio', abr: 160, filesize: 5_033_164, acodec: 'opus' },
      { formatId: 'id:140', label: '128 kbps M4A', ext: 'm4a', kind: 'audio', abr: 128, filesize: 4_194_304, acodec: 'mp4a' },
      { formatId: 'bestaudio', label: '320 kbps MP3', ext: 'mp3', kind: 'audio', abr: 320, filesize: 9_961_472, acodec: 'mp3' },
    ],
    subtitles: ['en', 'hi'],
  };
}

export async function getQueue(): Promise<DownloadTask[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask[]>('get_queue');
  }
  return [...localQueue];
}

export async function startDownload(request: DownloadRequest): Promise<DownloadTask> {
  const checked = validateSafeMediaUrl(request.url);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const safeRequest: DownloadRequest = {
    ...request,
    url: checked.url,
    container: sanitizeContainer(request.kind, request.container),
    formatId: sanitizeFormatId(request.kind, request.formatId),
    subtitleLang: sanitizeSubtitleLang(request.subtitleLang),
  };

  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask>('start_download', { request: safeRequest });
  }

  const settings = readCurrentSettingsSync();
  const formatLabel = formatTaskLabel(safeRequest);

  // Android native standalone download via embedded yt-dlp + FFmpeg + aria2c.
  if (isAndroidNative() && !hasConfiguredBackend(settings)) {
    const id = `android-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const task: DownloadTask = {
      id,
      url: safeRequest.url,
      title: safeRequest.title || safeRequest.url,
      uploader: safeRequest.uploader,
      platform: safeRequest.platform,
      thumbnail: safeRequest.thumbnail,
      duration: safeRequest.duration,
      kind: safeRequest.kind,
      formatLabel,
      container: safeRequest.container,
      outputDir: settings.downloadDir || 'Downloads/MOMO',
      outputPath: null,
      status: 'queued',
      progress: 0,
      speed: null,
      eta: null,
      downloadedBytes: null,
      totalBytes: null,
      error: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
      request: safeRequest,
    };
    emitTask(task);
    try {
      const res = await MomoEngine.startDownload({
        id,
        url: safeRequest.url,
        title: safeRequest.title,
        kind: safeRequest.kind,
        formatId: safeRequest.formatId,
        container: safeRequest.container,
        concurrentFragments: settings.concurrentFragments,
        useAria2c: settings.useAria2cIfAvailable,
        embedThumbnail: safeRequest.embedThumbnail,
        embedMetadata: safeRequest.embedMetadata,
        embedSubtitles: safeRequest.embedSubtitles,
        subtitleLang: safeRequest.subtitleLang || 'en',
      });
      const cur = localQueue.find((t) => t.id === id) ?? task;
      const updated =
        cur.status === 'queued'
          ? { ...cur, status: 'downloading' as const, outputDir: res.outputDir || cur.outputDir }
          : { ...cur, outputDir: res.outputDir || cur.outputDir };
      emitTask(updated);
      return updated;
    } catch (err) {
      const failed = {
        ...task,
        status: 'failed' as const,
        error: err instanceof Error ? err.message : 'Failed to start Android download.',
      };
      emitTask(failed);
      return failed;
    }
  }

  // Configured backend API (iOS, Web, or optional Android remote mode).
  if (hasConfiguredBackend(settings)) {
    const boundSettings: AppSettings = { ...settings };
    const { jobId } = await startBackendDownload(safeRequest, boundSettings);
    backendJobSettings.set(jobId, boundSettings);
    const task: DownloadTask = {
      id: jobId,
      url: safeRequest.url,
      title: safeRequest.title || safeRequest.url,
      uploader: safeRequest.uploader,
      platform: safeRequest.platform,
      thumbnail: safeRequest.thumbnail,
      duration: safeRequest.duration,
      kind: safeRequest.kind,
      formatLabel,
      container: safeRequest.container,
      outputDir: isIosNative() ? 'Files / Safari' : 'Backend API',
      outputPath: null,
      status: 'queued',
      progress: 0,
      speed: null,
      eta: null,
      downloadedBytes: null,
      totalBytes: null,
      error: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
      request: safeRequest,
    };
    emitTask(task);

    // Serialized polling guarded by generation token prevents stale responses overwriting newer states.
    const gen = nextGeneration(jobId);
    const runPoll = async () => {
      if (pollGenerations.get(jobId) !== gen) return;
      const curBefore = localQueue.find((t) => t.id === jobId);
      if (
        !curBefore ||
        curBefore.status === 'cancelled' ||
        curBefore.status === 'completed' ||
        curBefore.status === 'failed'
      ) {
        stopPolling(jobId);
        return;
      }
      try {
        const state = await pollBackendDownload(jobId, boundSettings);
        if (pollGenerations.get(jobId) !== gen) return;
        const cur = localQueue.find((t) => t.id === jobId);
        if (
          !cur ||
          cur.status === 'cancelled' ||
          cur.status === 'completed' ||
          cur.status === 'failed'
        ) {
          stopPolling(jobId);
          return;
        }
        const updated: DownloadTask = {
          ...cur,
          status: state.status,
          progress: state.progress,
          speed: state.speed ?? null,
          eta: state.eta ?? null,
          downloadedBytes: state.downloadedBytes ?? null,
          totalBytes: state.totalBytes ?? null,
          outputPath: state.fileUrl ?? cur.outputPath,
          error: state.error ?? null,
          completedAt: state.status === 'completed' ? new Date().toISOString() : null,
        };
        emitTask(updated);
        if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
          stopPolling(jobId);
          backendJobSettings.delete(jobId);
          return;
        }
        const timer = window.setTimeout(() => void runPoll(), 1000);
        pollTimers.set(jobId, timer);
      } catch (err) {
        if (pollGenerations.get(jobId) !== gen) return;
        const cur = localQueue.find((t) => t.id === jobId);
        if (cur && cur.status !== 'cancelled' && cur.status !== 'completed') {
          emitTask({
            ...cur,
            status: 'failed',
            error: err instanceof Error ? err.message : 'Lost connection to backend API.',
          });
        }
        stopPolling(jobId);
      }
    };
    const initialTimer = window.setTimeout(() => void runPoll(), 1000);
    pollTimers.set(jobId, initialTimer);
    return task;
  }

  if (isIosNative()) {
    throw new Error('Configure your HTTPS MOMO Backend API URL in Settings to download on iOS.');
  }

  // Browser preview simulation (only when no backend URL is set on pure web).
  const totalBytes =
    safeRequest.kind === 'audio'
      ? safeRequest.formatId === 'id:251'
        ? 5_033_164
        : safeRequest.formatId === 'id:140'
        ? 4_194_304
        : 9_961_472
      : safeRequest.formatId === 'best' || safeRequest.formatId === 'height:2160'
      ? 184_549_376
      : safeRequest.formatId === 'height:1440'
      ? 98_566_144
      : safeRequest.formatId === 'height:720'
      ? 26_214_400
      : 54_525_952;

  const task: DownloadTask = {
    id: `preview-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    url: safeRequest.url,
    title: safeRequest.title || safeRequest.url,
    uploader: safeRequest.uploader,
    platform: safeRequest.platform,
    thumbnail: safeRequest.thumbnail,
    duration: safeRequest.duration,
    kind: safeRequest.kind,
    formatLabel,
    container: safeRequest.container,
    outputDir: safeRequest.outputDir || settings.downloadDir,
    outputPath: null,
    status: 'downloading',
    progress: 14,
    speed: '—',
    eta: '—',
    downloadedBytes: Math.round(totalBytes * 0.14),
    totalBytes,
    error: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    request: safeRequest,
  };
  emitTask(task);

  const gen = nextGeneration(task.id);
  const timer = window.setInterval(() => {
    if (pollGenerations.get(task.id) !== gen) {
      window.clearInterval(timer);
      return;
    }
    const cur = localQueue.find((t) => t.id === task.id);
    if (!cur || cur.status === 'cancelled' || cur.status === 'completed' || cur.status === 'failed') {
      window.clearInterval(timer);
      pollTimers.delete(task.id);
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
            outputPath: null,
            completedAt: new Date().toISOString(),
          }
        : {
            ...cur,
            status: nextProgress >= 92 ? 'merging' : 'downloading',
            progress: nextProgress,
            downloadedBytes: Math.round((totalBytes * nextProgress) / 100),
          };
    emitTask(updated);
    if (updated.status === 'completed') {
      window.clearInterval(timer);
      pollTimers.delete(task.id);
    }
  }, 550);
  pollTimers.set(task.id, timer);
  return task;
}

export async function cancelDownload(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('cancel_download', { id });
  }
  stopPolling(id);

  if (isAndroidNative() && id.startsWith('android-')) {
    await MomoEngine.cancelDownload({ id }).catch(() => {});
  } else {
    const bound = backendJobSettings.get(id);
    if (bound) {
      await cancelBackendDownload(id, bound);
      backendJobSettings.delete(id);
    }
  }
  const cur = localQueue.find((t) => t.id === id);
  if (cur) {
    emitTask({ ...cur, status: 'cancelled', speed: null, eta: null });
  }
}

export async function retryDownload(id: string): Promise<DownloadTask> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask>('retry_download', { id });
  }
  const existing = localQueue.find((t) => t.id === id);
  if (!existing) throw new Error('Task not found.');
  // Keep original task until replacement starts successfully.
  const started = await startDownload(existing.request);
  localQueue = localQueue.filter((t) => t.id !== id);
  return started;
}

export async function removeTask(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('remove_task', { id });
  }
  stopPolling(id);
  backendJobSettings.delete(id);
  localQueue = localQueue.filter((t) => t.id !== id);
}

export async function clearFinished(): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('clear_finished');
  }
  localQueue = localQueue.filter(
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
  if (isAndroidNative()) {
    if (path.startsWith('https://') || path.startsWith('http://')) {
      await openExternalUrl(path);
      return;
    }
    await MomoEngine.openFile({ path });
    return;
  }
  if (isSafeExternalUrl(path)) {
    await openExternalUrl(path);
  }
}

export async function revealInFolder(path: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('reveal_in_folder', { path });
  }
  await openPath(path);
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
  if (isCapacitorNative()) {
    const { value } = await Clipboard.read();
    return value || '';
  }
  if (navigator.clipboard?.readText) {
    return navigator.clipboard.readText();
  }
  return '';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isSafeExternalUrl(url)) {
    throw new Error('Blocked unsafe external URL.');
  }
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-shell');
    await open(url);
    return;
  }
  if (isCapacitorNative()) {
    await Browser.open({ url });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function fetchSubscriptionXml(feedUrl: string, existingId?: string): Promise<Subscription> {
  const checked = validateSafeMediaUrl(feedUrl);
  if (!checked.ok) throw new Error(checked.error);
  const settings = readCurrentSettingsSync();

  let xml = '';
  if (isAndroidNative()) {
    const res = await MomoEngine.fetchFeed({ url: checked.url });
    xml = res.xml;
  } else if (hasConfiguredBackend(settings)) {
    xml = await fetchFeedViaBackend(checked.url, settings);
  } else {
    const res = await fetch(checked.url);
    if (!res.ok) throw new Error(`Feed returned HTTP ${res.status}.`);
    xml = await res.text();
  }
  return parseFeedXml(xml, checked.url, existingId);
}

export async function getSubscriptions(): Promise<Subscription[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<Subscription[]>('get_subscriptions');
  }
  return readLocal<Subscription[]>(STORAGE_KEYS.subs, []);
}

export async function addSubscription(feedUrl: string): Promise<Subscription> {
  const checked = validateSafeMediaUrl(feedUrl);
  if (!checked.ok) throw new Error(checked.error);

  if (isTauriRuntime()) {
    return tauriInvoke<Subscription>('add_subscription', { feedUrl: checked.url });
  }

  const sub = await fetchSubscriptionXml(checked.url);
  const next = [sub, ...readLocal<Subscription[]>(STORAGE_KEYS.subs, []).filter((s) => s.feedUrl !== sub.feedUrl)];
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
  try {
    const updated = await fetchSubscriptionXml(target.feedUrl, id);
    const current = readLocal<Subscription[]>(STORAGE_KEYS.subs, []);
    if (current.some((s) => s.id === id)) {
      writeLocal(
        STORAGE_KEYS.subs,
        current.map((s) => (s.id === id ? updated : s))
      );
    }
    return updated;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to refresh feed.';
    const current = readLocal<Subscription[]>(STORAGE_KEYS.subs, []);
    if (current.some((s) => s.id === id)) {
      writeLocal(
        STORAGE_KEYS.subs,
        current.map((s) => (s.id === id ? { ...s, lastError: msg } : s))
      );
    }
    throw err;
  }
}

export async function removeSubscription(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('remove_subscription', { id });
  }
  const next = readLocal<Subscription[]>(STORAGE_KEYS.subs, []).filter((s) => s.id !== id);
  writeLocal(STORAGE_KEYS.subs, next);
}
