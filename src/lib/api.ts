import { BLOB_LIMIT, directOptions, inspectDirect, saveDirect } from './direct';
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
  sanitizeDisplayFilename,
  sanitizeFormatId,
  sanitizeSubtitleLang,
  validateBackendApiUrl,
  validateSafeMediaUrl,
} from './security';

export const GITHUB_REPO_URL = 'https://github.com/2platemomo/momo';
export const APP_VERSION = '2.0.0';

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
  theme: 'obsidian',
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
const transfers = new Map<string,AbortController>();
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
  if (task.status === 'completed' && isCapacitorNative()) {
    const hist = readLocal<DownloadTask[]>(STORAGE_KEYS.history, []);
    writeLocal(STORAGE_KEYS.history, [task, ...hist.filter((h) => h.id !== task.id)].slice(0, 250));
  }
  listeners.forEach((fn) => fn(task));
}

function triggerBrowserFileDownload(fileUrl: string, title: string, container: string): boolean {
  if (typeof document === 'undefined' || !isSafeExternalUrl(fileUrl)) return false;
  const link = document.createElement('a');
  link.href = fileUrl;
  link.download = `${sanitizeDisplayFilename(title)}.${container}`;
  link.rel = 'noopener noreferrer';
  // Prevent cross-origin responses without Content-Disposition: attachment from replacing this tab.
  if (typeof window !== 'undefined' && new URL(fileUrl).origin !== window.location.origin) {
    link.target = '_blank';
  }
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  return true;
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

let webBackendKey = '';
let webBackendKeyUrl = '';
function readCurrentSettingsSync(): AppSettings {
  const stored = readLocal<Partial<AppSettings>>(STORAGE_KEYS.settings, {});
  if (getRuntimeLabel() !== 'web') return { ...DEFAULT_SETTINGS, ...stored };
  const url = (stored.backendApiUrl ?? '').trim();
  if (stored.backendApiKey) {
    webBackendKey = stored.backendApiKey;
    webBackendKeyUrl = url;
    writeLocal(STORAGE_KEYS.settings, { ...stored, backendApiKey: '' });
  }
  if (webBackendKeyUrl !== url) webBackendKey = '';
  return { ...DEFAULT_SETTINGS, ...stored, defaultVideoContainer: 'mp4', defaultAudioFormat: 'mp3', backendApiKey: webBackendKey };
}

const DEFAULT_BACKEND_API_URL = String(import.meta.env?.VITE_DEFAULT_BACKEND_URL ||
  (import.meta.env?.PROD ? 'https://momo-api-kzcu.onrender.com' : '')).trim();

function getEffectiveBackendSettings(settings: AppSettings): AppSettings {
  const userUrl = (settings.backendApiUrl ?? '').trim();
  if (userUrl) return settings;
  // Keep Android on its embedded standalone engine unless the user explicitly sets a backend URL.
  if (!DEFAULT_BACKEND_API_URL || isAndroidNative()) return settings;
  // Never forward a user's personal API key to the build-time default backend.
  return { ...settings, backendApiUrl: DEFAULT_BACKEND_API_URL, backendApiKey: '' };
}

export function getGuardianBackendUrl(): string {
  return getEffectiveBackendSettings(readCurrentSettingsSync()).backendApiUrl ?? '';
}

function hasConfiguredBackend(settings: AppSettings): boolean {
  const effective = getEffectiveBackendSettings(settings);
  return Boolean(effective.backendApiUrl?.trim()) && validateBackendApiUrl(effective.backendApiUrl ?? '').ok;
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
    const effective = getEffectiveBackendSettings(settings);
    try {
      return await testBackendHealth(effective);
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
    const status = await testBackendHealth(getEffectiveBackendSettings(settings));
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
  if (getRuntimeLabel() === 'web') {
    webBackendKey = normalized.backendApiKey ?? '';
    webBackendKeyUrl = normalized.backendApiUrl ?? '';
    writeLocal(STORAGE_KEYS.settings, { ...normalized, backendApiKey: '' });
  } else {
    writeLocal(STORAGE_KEYS.settings, normalized);
  }
  pendingInspections.clear();
  inspectCache.clear();
  return normalized;
}

export async function inspectUrl(rawUrl: string, browser = false, signal?: AbortSignal): Promise<MediaInfo> {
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
    if (!isCapacitorNative()) {
      const direct = await inspectDirect(url,signal);
      if (direct) return direct;
    }
    if (hasConfiguredBackend(settings)) {
      return inspectViaBackend(url, getEffectiveBackendSettings(settings),signal);
    }
    throw new Error('The MOMO backend is unavailable for this source.');
  };

  if (!isCapacitorNative() || isTauriRuntime() || isNativeAndroid || hasConfiguredBackend(settings)) {
    // Only deduplicate standard inspections so user-opened player flows never mix with cached ones.
    if (browser) {
      const info = await runInspect();
      writeInspectCache(url, info);
      return info;
    }
    if (signal?.aborted) throw new Error("Cancelled");
    const pending = pendingInspections.get(url);
    if (pending) return pending;
    const request = runInspect();
    pendingInspections.set(url, request);
    const discard = () => {
      if (pendingInspections.get(url) === request) pendingInspections.delete(url);
    };
    signal?.addEventListener('abort', discard);
    try {
      const info = await request;
      if (pendingInspections.get(url) === request) writeInspectCache(url, info);
      return info;
    } finally {
      signal?.removeEventListener("abort", discard);
      if (pendingInspections.get(url) === request) pendingInspections.delete(url);
    }
  }

  // iOS requires a backend API URL — never pretend to download locally on iOS.
  if (isIosNative()) {
    throw new Error(
      'Set your HTTPS MOMO Backend API URL in Settings (04 / Settings → Mobile Backend API) to inspect and download on iOS.'
    );
  }

  throw new Error(
    'The MOMO backend is unavailable. Configure an HTTPS backend in Settings or use the desktop or Android app.'
  );
}

export async function getQueue(): Promise<DownloadTask[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask[]>('get_queue');
  }
  return [...localQueue];
}

const startingDownloads = new Map<string, Promise<DownloadTask>>();
function downloadKey(r: DownloadRequest): string {
  return JSON.stringify([r.url.trim(), r.kind, r.formatId, r.container, r.embedThumbnail,
    r.embedMetadata, r.embedSubtitles, r.subtitleLang || 'en']);
}

export async function startDownload(request: DownloadRequest): Promise<DownloadTask> {
  const key = downloadKey(request);
  const active = localQueue.find(t => ['queued', 'fetching', 'downloading', 'merging', 'validating'].includes(t.status)
    && downloadKey(t.request) === key);
  if (active) return active;
  const pending = startingDownloads.get(key);
  if (pending) return pending;
  const operation = startDownloadInternal(request);
  startingDownloads.set(key, operation);
  try { return await operation; }
  finally { if (startingDownloads.get(key) === operation) startingDownloads.delete(key); }
}

async function startDownloadInternal(request: DownloadRequest): Promise<DownloadTask> {
  const checked = validateSafeMediaUrl(request.url);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const safeRequest: DownloadRequest = {
    ...request,
    url: checked.url,
    container: getRuntimeLabel() === 'web' ? (request.kind === 'audio' ? 'mp3' : 'mp4') : sanitizeContainer(request.kind, request.container),
    formatId: getRuntimeLabel() === 'web' && request.kind === 'audio' ? 'bestaudio' : sanitizeFormatId(request.kind, request.formatId),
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

  const direct = !isCapacitorNative() && directOptions(safeRequest);
  if (direct && (typeof (window as Window & {showSaveFilePicker?:unknown}).showSaveFilePicker === 'function' || direct.size <= BLOB_LIMIT)) {
    const id = 'direct-'+Date.now()+'-'+Math.random().toString(36).slice(2);
    const controller = new AbortController();
    transfers.set(id,controller);
    const task:DownloadTask = { ...safeRequest,id,formatLabel,request:safeRequest,
      outputDir:'Browser',status:'queued',progress:0,totalBytes:direct.size,createdAt:new Date().toISOString() };
    emitTask(task);
    let last = 0;
    const startedAt = performance.now();
    void saveDirect(safeRequest,direct,controller.signal,n=>{
      if (controller.signal.aborted || performance.now()-last<120) return;
      last=performance.now();
      emitTask({...task,status:'downloading',downloadedBytes:n,progress:Math.min(99,n*100/direct.size),
        speed: (n / Math.max(1,last-startedAt) / 1000).toFixed(2)+' MB/s'});
    }).then(result=>{
      if (!controller.signal.aborted) emitTask({...task,status:result==='handoff'?'handedOff':'completed',
        downloadedBytes:direct.size,progress:100,completedAt:result==='saved'?new Date().toISOString():null});
    }).catch(err=>{
      if (!controller.signal.aborted) emitTask({...task,status:err.name==='AbortError'?'cancelled':'failed',
        error:err.name==='AbortError'?null:'Could not save the file. Fetch again or enable metadata for server processing.'});
    }).finally(()=>transfers.delete(id));
    return task;
  }

  // Configured backend API (iOS, Web, or optional Android remote mode).
  if (hasConfiguredBackend(settings)) {
    const boundSettings: AppSettings = { ...getEffectiveBackendSettings(settings) };
    const { jobId } = await startBackendDownload(safeRequest, boundSettings);
    return trackBackendDownload(jobId, safeRequest, boundSettings, formatLabel);
  }

  if (isIosNative()) {
    throw new Error('Configure your HTTPS MOMO Backend API URL in Settings to download on iOS.');
  }

  throw new Error(
    'Connect your HTTPS MOMO Backend API in Settings to download this media.'
  );
}

function trackBackendDownload(jobId: string, safeRequest: DownloadRequest, boundSettings: AppSettings, formatLabel: string): DownloadTask {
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
        if (state.status === 'completed' && !state.fileUrl && cur.status !== 'handedOff') {
          throw new Error('The backend completed the job without a downloadable file. Please retry.');
        }
        const browserHandoff = Boolean(state.fileUrl) && (state.streamReady || state.status === 'completed') &&
          cur.status !== 'handedOff' && !isTauriRuntime() && !isCapacitorNative();
        if (browserHandoff && !triggerBrowserFileDownload(state.fileUrl!, cur.title, cur.container)) {
          throw new Error('The browser could not open the download URL.');
        }
        const browserPending = !isTauriRuntime() && !isCapacitorNative() && cur.status === 'handedOff' &&
          state.status === 'completed' && !state.fileDelivered;
        const updated: DownloadTask = {
          ...cur,
          status: browserHandoff || browserPending || (cur.status === 'handedOff' && state.status === 'downloading')
            ? 'handedOff' : state.status,
          progress: state.progress,
          speed: state.speed ?? null,
          eta: state.eta ?? null,
          downloadedBytes: state.downloadedBytes ?? null,
          totalBytes: state.totalBytes ?? null,
          timings: state.timings,
          outputPath: state.fileUrl ?? cur.outputPath,
          error: state.error ?? null,
          completedAt: !browserHandoff && !browserPending && state.status === 'completed' &&
            (state.fileDelivered || isTauriRuntime() || isCapacitorNative()) ? new Date().toISOString() : null,
        };
        emitTask(updated);
        if ((state.status === 'completed' && (state.fileDelivered || isTauriRuntime() || isCapacitorNative())) ||
            state.status === 'failed' || state.status === 'cancelled') {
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
    const initialTimer = window.setTimeout(() => void runPoll(), 0);
    pollTimers.set(jobId, initialTimer);
    return task;
}

export async function cancelDownload(id: string): Promise<void> {
  if (isTauriRuntime()) {
    return tauriInvoke<void>('cancel_download', { id });
  }
  stopPolling(id);
  transfers.get(id)?.abort();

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
  if (getRuntimeLabel() === 'web' && existing.error?.includes('Inspect again')) {
    try { await inspectUrl(existing.url, true); }
    catch (error) {
      const failed = { ...existing, status: 'failed' as const,
        error: error instanceof Error ? error.message : 'Could not refresh the source.' };
      emitTask(failed); return failed;
    }
  }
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
    (t) => t.status === 'queued' || t.status === 'fetching' || t.status === 'downloading' || t.status === 'merging' || t.status === 'validating'
  );
}

export async function getHistory(): Promise<DownloadTask[]> {
  if (isTauriRuntime()) {
    return tauriInvoke<DownloadTask[]>('get_history');
  }
  return isCapacitorNative() ? readLocal<DownloadTask[]>(STORAGE_KEYS.history, []) : [];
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
    xml = await fetchFeedViaBackend(checked.url, getEffectiveBackendSettings(settings));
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
