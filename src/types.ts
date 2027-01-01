export type MediaKind = 'video' | 'audio';

export type DownloadStatus =
  | 'queued'
  | 'fetching'
  | 'downloading'
  | 'merging'
  | 'validating'
  | 'handedOff'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface FormatOption {
  formatId: string;
  label: string;
  ext: string;
  kind: MediaKind;
  height?: number | null;
  fps?: number | null;
  abr?: number | null;
  filesize?: number | null;
  filesizeApprox?: number | null;
  vcodec?: string | null;
  acodec?: string | null;
  note?: string | null;
}

export interface PlaylistEntry {
  id: string;
  title: string;
  url: string;
  duration?: number | null;
}

export interface MediaInfo {
  direct?: { kind: MediaKind; ext: string };
  url: string;
  id: string;
  title: string;
  uploader?: string | null;
  platform: string;
  duration?: number | null;
  thumbnail?: string | null;
  viewCount?: number | null;
  isPlaylist: boolean;
  entries: PlaylistEntry[];
  videoFormats: FormatOption[];
  audioFormats: FormatOption[];
  subtitles: string[];
}

export interface DownloadRequest {
  url: string;
  title: string;
  uploader?: string | null;
  platform: string;
  thumbnail?: string | null;
  duration?: number | null;
  kind: MediaKind;
  formatId: string;
  container: string;
  outputDir?: string | null;
  embedThumbnail: boolean;
  embedMetadata: boolean;
  embedSubtitles: boolean;
  subtitleLang?: string | null;
}

export interface DownloadTask {
  id: string;
  url: string;
  title: string;
  uploader?: string | null;
  platform: string;
  thumbnail?: string | null;
  duration?: number | null;
  kind: MediaKind;
  formatLabel: string;
  container: string;
  outputDir: string;
  outputPath?: string | null;
  status: DownloadStatus;
  progress: number;
  speed?: string | null;
  eta?: string | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  timings?: { firstByteMs: number | null; processingMs: number | null; totalMs: number;
    sourceTransferMs?: number | null; sourceBytes?: number; measuredBytes?: number };
  error?: string | null;
  createdAt: string;
  completedAt?: string | null;
  request: DownloadRequest;
  sampleRate?: number;
  bitDepth?: number;
}

export interface SubscriptionItem {
  id: string;
  title: string;
  url: string;
  publishedAt?: string | null;
  thumbnail?: string | null;
  downloaded: boolean;
}

export interface Subscription {
  id: string;
  title: string;
  feedUrl: string;
  siteUrl?: string | null;
  lastChecked?: string | null;
  lastError?: string | null;
  items: SubscriptionItem[];
}

export interface AppSettings {
  downloadDir: string;
  defaultVideoQuality: string;
  defaultVideoContainer: string;
  defaultAudioFormat: string;
  concurrentFragments: number;
  maxConcurrentDownloads: number;
  useAria2cIfAvailable: boolean;
  embedThumbnail: boolean;
  embedMetadata: boolean;
  embedSubtitles: boolean;
  subtitleLang: string;
  cookiesFromBrowser: string;
  theme: 'paper' | 'obsidian';
  backendApiUrl?: string;
  backendApiKey?: string;
}

export interface BinaryInfo {
  name: string;
  available: boolean;
  path?: string | null;
  version?: string | null;
}

export interface EngineStatus {
  ytDlp: BinaryInfo;
  ffmpeg: BinaryInfo;
  aria2c: BinaryInfo;
  appVersion: string;
  platform: string;
}

export type AppView = 'download' | 'library' | 'activity' | 'settings';

export interface AppUpdateInfo {
  version: string;
  tagName: string;
  notes: string;
  releaseUrl: string;
  apkUrl?: string | null;
  apkName?: string | null;
  apkSize?: number | null;
  apkSha256?: string | null;
}
