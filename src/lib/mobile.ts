import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type {
  AppSettings,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
  FormatOption,
  MediaInfo,
  MediaKind,
  PlaylistEntry,
  Subscription,
  SubscriptionItem,
} from '../types';
import {
  sanitizeContainer,
  sanitizeFormatId,
  sanitizeSubtitleLang,
  validateBackendApiUrl,
  validateSafeMediaUrl,
} from './security';

export interface MomoProgressEvent {
  id: string;
  status: DownloadTask['status'];
  progress: number;
  speed?: string | null;
  eta?: string | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  timings?: { firstByteMs: number | null; processingMs: number | null; totalMs: number };
  outputPath?: string | null;
  error?: string | null;
}

export interface MomoEnginePlugin {
  engineStatus(): Promise<EngineStatus>;
  updateYtDlp(): Promise<{ message: string }>;
  inspectUrl(options: { url: string; browser?: boolean }): Promise<{ json: string }>;
  startDownload(options: {
    id: string;
    url: string;
    title: string;
    kind: MediaKind;
    formatId: string;
    container: string;
    concurrentFragments: number;
    useAria2c: boolean;
    embedThumbnail: boolean;
    embedMetadata: boolean;
    embedSubtitles: boolean;
    subtitleLang: string;
  }): Promise<{ started: boolean; outputDir: string }>;
  cancelDownload(options: { id: string }): Promise<void>;
  openFile(options: { path: string }): Promise<void>;
  fetchFeed(options: { url: string }): Promise<{ xml: string }>;
  getDeviceAbi(): Promise<{ abi: string }>;
  downloadAndInstallUpdate(options: {
    url: string;
    expectedSha256: string;
    version: string;
  }): Promise<{ installed: boolean }>;
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: MomoProgressEvent) => void
  ): Promise<PluginListenerHandle>;
}

export const MomoEngine = registerPlugin<MomoEnginePlugin>('MomoEngine');

export function isCapacitorNative(): boolean {
  return typeof window !== 'undefined' && Capacitor.isNativePlatform();
}

export function isAndroidNative(): boolean {
  return isCapacitorNative() && Capacitor.getPlatform() === 'android';
}

export function isIosNative(): boolean {
  return isCapacitorNative() && Capacitor.getPlatform() === 'ios';
}

export function isLikelyPlaylistUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.searchParams.has('list') ||
      u.pathname.includes('/playlist') ||
      u.pathname.includes('/channel/') ||
      u.pathname.includes('/@')
    );
  } catch {
    return false;
  }
}

export interface ParsedProgress {
  progress: number;
  speed: string | null;
  eta: string | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
}

function cleanMetric(raw?: string): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed === 'NA' || trimmed === 'Unknown' || trimmed === 'None') {
    return null;
  }
  return trimmed;
}

export function parseYtDlpProgressLine(line: string): ParsedProgress | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('MOMO|')) return null;
  const parts = trimmed.slice(5).split('|');
  if (parts.length < 6) return null;
  const pct = Number.parseFloat(parts[0].trim().replace(/%$/, ''));
  if (!Number.isFinite(pct)) return null;
  const dl = Number.parseInt(parts[3].trim(), 10);
  const tot = Number.parseInt(parts[4].trim(), 10);
  const est = Number.parseInt(parts[5].trim(), 10);
  return {
    progress: Math.min(100, Math.max(0, pct)),
    speed: cleanMetric(parts[1]),
    eta: cleanMetric(parts[2]),
    downloadedBytes: Number.isFinite(dl) ? dl : null,
    totalBytes: Number.isFinite(tot) ? tot : Number.isFinite(est) ? est : null,
  };
}

interface RawYtDlpFormat {
  format_id?: string;
  ext?: string;
  height?: number;
  fps?: number;
  abr?: number;
  filesize?: number;
  filesize_approx?: number;
  vcodec?: string;
  acodec?: string;
  format_note?: string;
}

interface RawYtDlpEntry {
  id?: string;
  title?: string;
  url?: string;
  webpage_url?: string;
  duration?: number;
}

interface RawYtDlpInfo {
  _type?: string;
  id?: string;
  title?: string;
  uploader?: string;
  channel?: string;
  extractor_key?: string;
  extractor?: string;
  webpage_url?: string;
  duration?: number;
  thumbnail?: string;
  view_count?: number;
  entries?: RawYtDlpEntry[];
  formats?: RawYtDlpFormat[];
  subtitles?: Record<string, unknown>;
}

/**
 * Shared yt-dlp `--dump-single-json` normalizer used by Android native and backend API modes.
 */
export function parseYtDlpJsonToMediaInfo(originalUrl: string, rawJson: string | Record<string, unknown>): MediaInfo {
  const json: RawYtDlpInfo =
    typeof rawJson === 'string' ? (JSON.parse(rawJson) as RawYtDlpInfo) : (rawJson as RawYtDlpInfo);

  const isPlaylist = json._type === 'playlist';
  const platform = json.extractor_key || json.extractor || 'Web';

  const entries: PlaylistEntry[] = [];
  for (const [idx, item] of (json.entries ?? []).slice(0, 100).entries()) {
    const url = item.url || item.webpage_url || '';
    if (!item.title || !url) continue;
    entries.push({
      id: item.id || String(idx),
      title: item.title,
      url,
      duration: typeof item.duration === 'number' ? item.duration : null,
    });
  }

  const heights = new Map<number, { size: number | null; approx: number | null; needsAudio: boolean; fps: number | null; vcodec: string | null }>();
  const audioFormats: FormatOption[] = [];
  let hasVideo = false;

  for (const f of json.formats ?? []) {
    const rawVcodec = f.vcodec;
    const rawAcodec = f.acodec;
    const ext = (f.ext || 'mp4').toLowerCase();
    const isVideoExt = ['mp4', 'webm', 'mkv', 'mov', 'flv', 'ts', 'm3u8'].includes(ext);
    const hasHeight = typeof f.height === 'number' && f.height >= 144;
    // Many non-YouTube / generic / adult sites omit vcodec or set it null.
    const isVideo =
      (rawVcodec && rawVcodec !== 'none') ||
      hasHeight ||
      ((rawVcodec == null || rawVcodec === 'unknown') && (!rawAcodec || rawAcodec === 'none') && isVideoExt);
    const isAudioOnly = !isVideo && rawAcodec != null && rawAcodec !== 'none';
    if (isVideo) hasVideo = true;
    const filesize = typeof f.filesize === 'number' && f.filesize > 0 ? f.filesize : null;
    const approx = typeof f.filesize_approx === 'number' && f.filesize_approx > 0 ? f.filesize_approx : null;

    if (isVideo && hasHeight) {
      const h = Math.round(f.height!);
      const prev = heights.get(h);
      if (!prev || (filesize ?? approx ?? 0) > (prev.size ?? prev.approx ?? 0)) {
        heights.set(h, {
          size: filesize,
          approx,
          needsAudio: rawAcodec === 'none',
          fps: typeof f.fps === 'number' ? f.fps : null,
          vcodec: rawVcodec && rawVcodec !== 'none' ? rawVcodec : null,
        });
      }
    } else if (isAudioOnly) {
      const abr = typeof f.abr === 'number' ? f.abr : null;
      const id = f.format_id || 'bestaudio';
      audioFormats.push({
        formatId: `id:${id}`,
        label: abr != null ? `${Math.round(abr)} kbps ${ext.toUpperCase()}` : `Audio ${ext.toUpperCase()}`,
        ext,
        kind: 'audio',
        abr,
        filesize,
        filesizeApprox: approx,
        acodec: rawAcodec,
        note: f.format_note ?? null,
      });
    }
  }

  audioFormats.sort((a, b) => (b.abr ?? 0) - (a.abr ?? 0));
  const audioSize = audioFormats[0]?.filesize ?? audioFormats[0]?.filesizeApprox;
  const videoSize = (meta: { size: number | null; approx: number | null; needsAudio: boolean }) => {
    const size = meta.size ?? meta.approx;
    if (meta.needsAudio) return { filesize: null, filesizeApprox: size && audioSize ? size + audioSize : null };
    return { filesize: meta.size, filesizeApprox: meta.approx };
  };
  const sortedHeights = Array.from(heights.entries()).sort((a, b) => b[0] - a[0]);
  const top = sortedHeights[0];
  const videoFormats: FormatOption[] = hasVideo || isPlaylist ? [
    {
      formatId: 'best',
      label: 'Best available',
      ext: 'mp4',
      kind: 'video',
      height: top?.[0] ?? null,
      fps: top?.[1].fps ?? null,
      ...(top ? videoSize(top[1]) : {}),
      vcodec: top?.[1].vcodec ?? null,
      note: 'Highest quality + best audio',
    },
    ...sortedHeights.map(([h, meta]): FormatOption => ({
      formatId: `height:${h}`,
      label: h >= 2160 ? `${h}p 4K` : h >= 1440 ? `${h}p QHD` : h >= 1080 ? `${h}p HD` : `${h}p`,
      ext: 'mp4',
      kind: 'video',
      height: h,
      fps: meta.fps,
      ...videoSize(meta),
      vcodec: meta.vcodec,
    })),
  ] : [];

  const cappedAudio = audioFormats.slice(0, 6);
  if (cappedAudio.length === 0) {
    cappedAudio.push({
      formatId: 'bestaudio',
      label: 'Best audio',
      ext: 'mp3',
      kind: 'audio',
      note: 'Extracted via FFmpeg',
    });
  }

  const subtitles = json.subtitles ? Object.keys(json.subtitles).slice(0, 12) : [];

  return {
    url: json.webpage_url || originalUrl,
    id: json.id || 'media',
    title: json.title || 'Untitled media',
    uploader: json.uploader || json.channel || null,
    platform,
    duration: typeof json.duration === 'number' ? json.duration : null,
    thumbnail: typeof json.thumbnail === 'string' && json.thumbnail.startsWith('http') ? json.thumbnail : null,
    viewCount: typeof json.view_count === 'number' ? json.view_count : null,
    isPlaylist,
    entries,
    videoFormats,
    audioFormats: cappedAudio,
    subtitles,
  };
}

/**
 * Parses an RSS or Atom XML string using the browser's safe DOMParser (no HTML injection).
 */
export function parseFeedXml(xml: string, feedUrl: string, existingId?: string): Subscription {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'text/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Could not parse RSS or Atom feed.');
  }

  const feedTitle =
    doc.querySelector('channel > title, feed > title')?.textContent?.trim() || feedUrl;
  const siteLinkEl = doc.querySelector('channel > link, feed > link[rel="alternate"], feed > link');
  const rawSiteUrl = siteLinkEl?.getAttribute('href') || siteLinkEl?.textContent?.trim() || null;
  const siteUrl = rawSiteUrl && validateSafeMediaUrl(rawSiteUrl).ok ? rawSiteUrl : null;

  const nodes = Array.from(doc.querySelectorAll('item, entry')).slice(0, 25);
  const items: SubscriptionItem[] = [];

  for (const node of nodes) {
    const title = node.querySelector('title')?.textContent?.trim() || '';
    const linkEl = node.querySelector('link[rel="alternate"], link');
    const url = (linkEl?.getAttribute('href') || linkEl?.textContent || '').trim();
    if (!title || !validateSafeMediaUrl(url).ok) continue;

    const id =
      node.querySelector('guid, id')?.textContent?.trim() ||
      node.getElementsByTagNameNS('*', 'videoId')[0]?.textContent?.trim() ||
      url;
    const publishedAt =
      node.querySelector('published, pubDate, updated')?.textContent?.trim() || null;
    const thumbEl = node.getElementsByTagNameNS('*', 'thumbnail')[0];
    const rawThumb = thumbEl?.getAttribute('url') || null;
    const thumbnail = rawThumb && validateSafeMediaUrl(rawThumb).ok ? rawThumb : null;

    items.push({ id, title, url, publishedAt, thumbnail, downloaded: false });
  }

  if (!items.length && !doc.querySelector('channel, feed')) {
    throw new Error('No valid RSS or Atom entries found at that URL.');
  }

  return {
    id: existingId || `sub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: feedTitle,
    feedUrl,
    siteUrl,
    lastChecked: new Date().toISOString(),
    lastError: null,
    items,
  };
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const key = (apiKey ?? '').trim();
  if (key) {
    headers['Authorization'] = `Bearer ${key}`;
  }
  return headers;
}

export async function testBackendHealth(settings: AppSettings): Promise<EngineStatus> {
  const validated = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!validated.ok) throw new Error(validated.error);

  const res = await fetch(`${validated.url}/health`, {
    method: 'GET',
    headers: settings.backendApiKey ? buildAuthHeaders(settings.backendApiKey) : {},
  });
  if (!res.ok) {
    throw new Error(`Backend returned HTTP ${res.status}.`);
  }
  const data = (await res.json()) as {
    status?: string;
    ytDlpVersion?: string | null;
    ffmpegAvailable?: boolean;
    aria2cAvailable?: boolean;
  };
  return {
    ytDlp: {
      name: 'yt-dlp',
      available: data.status === 'ok',
      version: data.ytDlpVersion ?? null,
    },
    ffmpeg: {
      name: 'ffmpeg',
      available: Boolean(data.ffmpegAvailable),
    },
    aria2c: {
      name: 'aria2c',
      available: Boolean(data.aria2cAvailable),
    },
    appVersion: '1.3.1',
    platform: isIosNative() ? 'ios-remote-api' : 'remote-api',
  };
}

let inspectionSession: string | undefined;
function sessionId() {
  return inspectionSession ??= globalThis.crypto?.randomUUID?.() ?? '';
}

export async function inspectViaBackend(rawUrl: string, settings: AppSettings, signal?:AbortSignal): Promise<MediaInfo> {
  const urlCheck = validateSafeMediaUrl(rawUrl);
  if (!urlCheck.ok) throw new Error(urlCheck.error);
  const apiCheck = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!apiCheck.ok) throw new Error(apiCheck.error);

  const res = await fetch(`${apiCheck.url}/api/inspect`, {
    method: 'POST',
    headers: buildAuthHeaders(settings.backendApiKey),
    signal,
    body: JSON.stringify({ url: urlCheck.url, session: sessionId() }),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
    throw new Error(errBody.detail || errBody.error || `Inspect failed (HTTP ${res.status}).`);
  }
  const payload = (await res.json()) as MediaInfo | { json: Record<string, unknown> };
  if ('json' in payload && payload.json) {
    return {...parseYtDlpJsonToMediaInfo(urlCheck.url, payload.json),url:urlCheck.url};
  }
  return payload as MediaInfo;
}

export async function startBackendDownload(
  request: DownloadRequest,
  settings: AppSettings
): Promise<{ jobId: string; downloadUrlBase: string }> {
  const urlCheck = validateSafeMediaUrl(request.url);
  if (!urlCheck.ok) throw new Error(urlCheck.error);
  const apiCheck = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!apiCheck.ok) throw new Error(apiCheck.error);

  const sanitizedPayload = {
    session: sessionId(),
    url: urlCheck.url,
    title: request.title,
    kind: request.kind,
    formatId: sanitizeFormatId(request.kind, request.formatId),
    container: sanitizeContainer(request.kind, request.container),
    embedThumbnail: request.embedThumbnail,
    embedMetadata: request.embedMetadata,
    embedSubtitles: request.embedSubtitles,
    subtitleLang: sanitizeSubtitleLang(request.subtitleLang),
    concurrentFragments: Math.min(16, Math.max(1, Math.round(settings.concurrentFragments || 4))),
  };

  const res = await fetch(`${apiCheck.url}/api/downloads`, {
    method: 'POST',
    headers: buildAuthHeaders(settings.backendApiKey),
    body: JSON.stringify(sanitizedPayload),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
    throw new Error(errBody.detail || errBody.error || `Download failed (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as { id: string };
  return { jobId: data.id, downloadUrlBase: apiCheck.url };
}

export async function pollBackendDownload(
  jobId: string,
  settings: AppSettings
): Promise<{
  status: DownloadTask['status'];
  progress: number;
  speed?: string | null;
  eta?: string | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  timings?: { firstByteMs: number | null; processingMs: number | null; totalMs: number;
    sourceTransferMs?: number | null; sourceBytes?: number; measuredBytes?: number };
  error?: string | null;
  fileUrl?: string | null;
  streamReady?: boolean;
  fileDelivered?: boolean;
}> {
  const apiCheck = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!apiCheck.ok) throw new Error(apiCheck.error);

  const res = await fetch(`${apiCheck.url}/api/downloads/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    headers: settings.backendApiKey ? buildAuthHeaders(settings.backendApiKey) : {},
  });
  if (!res.ok) {
    throw new Error(`Status check failed (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as {
    status: DownloadTask['status'];
    progress: number;
    speed?: string | null;
    eta?: string | null;
    downloadedBytes?: number | null;
    totalBytes?: number | null;
    timings?: { firstByteMs: number | null; processingMs: number | null; totalMs: number };
    error?: string | null;
    fileReady?: boolean;
    streamReady?: boolean;
    fileDelivered?: boolean;
    downloadToken?: string | null;
  };
  const fileUrl = data.streamReady || data.fileReady
    ? `${apiCheck.url}/api/downloads/${encodeURIComponent(jobId)}/${data.streamReady ? 'stream' : 'file'}${
        data.downloadToken ? `?token=${encodeURIComponent(data.downloadToken)}` : ''
      }`
    : null;
  return {
    ...data,
    streamReady: data.streamReady,
    fileDelivered: data.fileDelivered,
    fileUrl,
  };
}

export async function cancelBackendDownload(jobId: string, settings: AppSettings): Promise<void> {
  const apiCheck = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!apiCheck.ok) return;
  await fetch(`${apiCheck.url}/api/downloads/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: buildAuthHeaders(settings.backendApiKey),
  }).catch(() => {});
}

export async function fetchFeedViaBackend(feedUrl: string, settings: AppSettings): Promise<string> {
  const apiCheck = validateBackendApiUrl(settings.backendApiUrl ?? '');
  if (!apiCheck.ok) throw new Error(apiCheck.error);
  const res = await fetch(`${apiCheck.url}/api/feed?url=${encodeURIComponent(feedUrl)}`, {
    method: 'GET',
    headers: settings.backendApiKey ? buildAuthHeaders(settings.backendApiKey) : {},
  });
  if (!res.ok) {
    throw new Error(`Feed fetch failed (HTTP ${res.status}).`);
  }
  const data = (await res.json()) as { xml: string };
  return data.xml;
}
