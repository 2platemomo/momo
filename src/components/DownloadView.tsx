import { useEffect, useRef, useState } from 'react';
import {
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  Gamepad2,
  Link2,
  Loader2,
  Music,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { MOMO_GAMES } from '../data/games';
import {
  isTauriRuntime,
  openExternalUrl,
  openPath,
  readClipboardText,
  revealInFolder,
} from '../lib/api';
import {
  formatBytes,
  formatDuration,
  isActiveStatus,
  isValidHttpUrl,
  statusLabel,
} from '../lib/format';
import type {
  AppSettings,
  DownloadRequest,
  DownloadTask,
  EngineStatus,
  MediaInfo,
  MediaKind,
} from '../types';

interface DownloadViewProps {
  settings: AppSettings;
  engine: EngineStatus | null;
  queue: DownloadTask[];
  urlInputRef: React.RefObject<HTMLInputElement | null>;
  onInspect: (url: string) => Promise<MediaInfo>;
  onStartDownload: (request: DownloadRequest) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onRetry: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onClearFinished: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenGames: () => void;
}

const VIDEO_CONTAINERS = ['mp4', 'mkv', 'webm'] as const;
const AUDIO_CONTAINERS = ['mp3', 'm4a', 'flac', 'opus', 'wav'] as const;

export function DownloadView({
  settings,
  engine,
  queue,
  urlInputRef,
  onInspect,
  onStartDownload,
  onCancel,
  onRetry,
  onRemove,
  onClearFinished,
  onOpenSettings,
  onOpenGames,
}: DownloadViewProps) {
  const [url, setUrl] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<MediaInfo | null>(null);
  const [kind, setKind] = useState<MediaKind>('video');
  const [selectedFormatId, setSelectedFormatId] = useState('best');
  const [container, setContainer] = useState(settings.defaultVideoContainer || 'mp4');
  const [embedThumbnail, setEmbedThumbnail] = useState(settings.embedThumbnail);
  const [embedMetadata, setEmbedMetadata] = useState(settings.embedMetadata);
  const [embedSubtitles, setEmbedSubtitles] = useState(settings.embedSubtitles);
  const [starting, setStarting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const statusRegionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEmbedThumbnail(settings.embedThumbnail);
    setEmbedMetadata(settings.embedMetadata);
    setEmbedSubtitles(settings.embedSubtitles);
  }, [settings.embedThumbnail, settings.embedMetadata, settings.embedSubtitles]);

  useEffect(() => {
    setContainer(kind === 'video' ? settings.defaultVideoContainer : settings.defaultAudioFormat);
    if (inspected) {
      const list = kind === 'video' ? inspected.videoFormats : inspected.audioFormats;
      setSelectedFormatId(list[0]?.formatId ?? (kind === 'video' ? 'best' : 'bestaudio'));
    }
  }, [kind, inspected, settings.defaultVideoContainer, settings.defaultAudioFormat]);

  const inDesktop = isTauriRuntime();
  const hasFinished = queue.some((t) => !isActiveStatus(t.status));

  async function handleInspect(e?: React.FormEvent, explicitUrl?: string) {
    e?.preventDefault();
    const target = (explicitUrl ?? url).trim();
    if (!isValidHttpUrl(target)) {
      setUrlError('Enter a valid video, audio, or playlist URL starting with https:// or http://.');
      urlInputRef.current?.focus();
      return;
    }
    setUrlError(null);
    setInspecting(true);
    try {
      const info = await onInspect(target);
      setInspected(info);
      const preferred =
        kind === 'video'
          ? info.videoFormats.find((f) => f.formatId === `height:${settings.defaultVideoQuality}`) ??
            info.videoFormats[0]
          : info.audioFormats[0];
      setSelectedFormatId(preferred?.formatId ?? (kind === 'video' ? 'best' : 'bestaudio'));
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : 'Could not inspect this URL.');
    } finally {
      setInspecting(false);
    }
  }

  async function handlePaste() {
    try {
      const text = (await readClipboardText()).trim();
      if (!text) {
        setUrlError('Clipboard is empty.');
        return;
      }
      setUrl(text);
      setUrlError(null);
      if (isValidHttpUrl(text)) {
        await handleInspect(undefined, text);
      }
    } catch {
      setUrlError('Clipboard access was denied. Paste directly with Ctrl+V.');
    }
  }

  async function handleQueueDownload(overrideUrl?: string, overrideTitle?: string, overrideDuration?: number | null) {
    if (!inspected) return;
    setStarting(true);
    setUrlError(null);
    try {
      const req: DownloadRequest = {
        url: overrideUrl ?? inspected.url,
        title: overrideTitle ?? inspected.title,
        uploader: inspected.uploader,
        platform: inspected.platform,
        thumbnail: inspected.thumbnail,
        duration: overrideDuration ?? inspected.duration,
        kind,
        formatId: selectedFormatId,
        container,
        outputDir: settings.downloadDir,
        embedThumbnail,
        embedMetadata,
        embedSubtitles,
        subtitleLang: settings.subtitleLang || 'en',
      };
      await onStartDownload(req);
      statusRegionRef.current?.focus?.();
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : 'Could not start download.');
    } finally {
      setStarting(false);
    }
  }

  function handleCopyUrl(task: DownloadTask) {
    void navigator.clipboard?.writeText(task.url);
    setCopiedId(task.id);
    window.setTimeout(() => setCopiedId((cur) => (cur === task.id ? null : cur)), 1600);
  }

  const activeFormats = inspected
    ? kind === 'video'
      ? inspected.videoFormats
      : inspected.audioFormats
    : [];

  return (
    <div className="space-y-8">
      {/* Opening workspace bar */}
      <section aria-labelledby="download-heading" className="space-y-5 pt-2">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1.5">
            <p className="mono-label" style={{ color: 'var(--accent)' }}>
              01 / Universal Downloader
            </p>
            <h1
              id="download-heading"
              className="font-display"
              style={{ fontSize: 'clamp(2.2rem, 4.4vw, 3.35rem)', lineHeight: 1.02 }}
            >
              Paste a link, keep it local.
            </h1>
          </div>

          <div
            className="flex flex-wrap items-center gap-2"
            aria-label="Engine readiness"
          >
            <span className="status-chip" data-tone={inDesktop && engine?.ytDlp.available ? 'ok' : 'neutral'}>
              yt-dlp {inDesktop ? (engine?.ytDlp.available ? 'Ready' : 'Missing') : 'Preview'}
            </span>
            <span className="status-chip" data-tone={inDesktop && engine?.ffmpeg.available ? 'ok' : 'neutral'}>
              FFmpeg {inDesktop ? (engine?.ffmpeg.available ? 'Ready' : 'Missing') : 'Preview'}
            </span>
            <span className="status-chip" data-tone="neutral">
              {settings.concurrentFragments}x parallel
            </span>
          </div>
        </div>

        {!inDesktop && (
          <div
            role="note"
            className="surface-panel px-4 py-3 text-sm"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
              borderColor: 'var(--border-strong)',
            }}
          >
            <span style={{ color: 'var(--ink-secondary)' }}>
              <strong style={{ color: 'var(--ink)' }}>Browser Preview Mode.</strong> Interface
              inspection and simulated queue run locally here; real downloads execute inside the
              Rust desktop app (<code className="font-mono text-xs">npm run tauri dev</code>).
            </span>
            <button type="button" className="btn-secondary" onClick={onOpenSettings}>
              Engine setup
            </button>
          </div>
        )}

        {/* Primary URL command bar */}
        <form onSubmit={handleInspect} noValidate className="space-y-2">
          <label htmlFor="momo-url-input" className="sr-only">
            Video, audio, or playlist URL
          </label>
          <div
            className="surface-panel"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '8px',
              padding: '8px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                flex: '1 1 280px',
                minWidth: 0,
                paddingLeft: '8px',
              }}
            >
              <Link2 size={18} style={{ color: 'var(--ink-muted)', flexShrink: 0 }} aria-hidden="true" />
              <input
                ref={urlInputRef}
                id="momo-url-input"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  if (urlError) setUrlError(null);
                }}
                placeholder="https://youtube.com/watch?v=... or any supported media link"
                aria-invalid={urlError ? 'true' : undefined}
                aria-describedby={urlError ? 'momo-url-error' : 'momo-url-hint'}
                style={{
                  width: '100%',
                  border: 0,
                  background: 'transparent',
                  fontSize: '15px',
                  minHeight: '38px',
                  outlineOffset: '4px',
                }}
              />
            </div>

            <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={handlePaste}
                disabled={inspecting}
              >
                <ClipboardPaste size={15} aria-hidden="true" />
                <span>Paste</span>
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={inspecting}
              >
                {inspecting ? (
                  <>
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    <span>Inspecting</span>
                  </>
                ) : (
                  <>
                    <Download size={16} aria-hidden="true" />
                    <span>Inspect link</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            {urlError ? (
              <p
                id="momo-url-error"
                role="alert"
                className="text-sm font-medium"
                style={{ color: 'var(--status-err)' }}
              >
                {urlError}
              </p>
            ) : (
              <p id="momo-url-hint" className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                Supports YouTube, Instagram, TikTok, X, Reddit, Vimeo, SoundCloud, Bilibili, and 1000+ sites via yt-dlp. Press{' '}
                <kbd className="font-mono">Ctrl+K</kbd> to focus.
              </p>
            )}
            <button
              type="button"
              className="btn-ghost text-xs"
              style={{ minHeight: '28px', padding: '0 6px' }}
              onClick={onOpenSettings}
            >
              <FolderOpen size={13} aria-hidden="true" />
              <span className="font-mono">{settings.downloadDir}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Inspected Media Composer */}
      {inspected && (
        <section
          aria-labelledby="inspected-title"
          className="surface-panel p-5 space-y-5"
        >
          <div className="preview-grid">
            <div
              style={{
                position: 'relative',
                aspectRatio: '16 / 9',
                borderRadius: '8px',
                overflow: 'hidden',
                background: 'var(--surface-sunk)',
                border: '1px solid var(--border)',
                display: 'grid',
                placeItems: 'center',
              }}
            >
              {inspected.thumbnail ? (
                <img
                  src={inspected.thumbnail}
                  alt={inspected.title}
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : (
                <div className="text-center space-y-1 p-3">
                  <span className="hanko-seal" style={{ marginInline: 'auto' }} aria-hidden="true">
                    M
                  </span>
                  <p className="mono-label" style={{ color: 'var(--ink-muted)' }}>
                    {inspected.platform}
                  </p>
                </div>
              )}
              {inspected.duration != null && (
                <span
                  className="font-mono tabular"
                  style={{
                    position: 'absolute',
                    right: '8px',
                    bottom: '8px',
                    padding: '2px 6px',
                    borderRadius: '4px',
                    background: 'rgba(14, 14, 13, 0.86)',
                    color: '#F5F3EE',
                    fontSize: '11px',
                  }}
                >
                  {formatDuration(inspected.duration)}
                </span>
              )}
            </div>

            <div className="space-y-4 min-w-0">
              <div className="flex items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="status-chip" data-tone="accent">
                      {inspected.platform}
                    </span>
                    {inspected.isPlaylist && (
                      <span className="status-chip" data-tone="neutral">
                        Playlist · {inspected.entries.length} items
                      </span>
                    )}
                    {!inDesktop && (
                      <span className="status-chip" data-tone="warn">
                        Illustrative formats
                      </span>
                    )}
                  </div>
                  <h2
                    id="inspected-title"
                    className="font-semibold"
                    style={{ fontSize: '19px', lineHeight: 1.25, wordBreak: 'break-word' }}
                  >
                    {inspected.title}
                  </h2>
                  {inspected.uploader && (
                    <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>
                      {inspected.uploader}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  className="btn-icon"
                  onClick={() => setInspected(null)}
                  aria-label="Close media preview"
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>

              {/* Mode switch & containers */}
              <div className="flex flex-wrap items-center gap-3">
                <div
                  role="group"
                  aria-label="Output media type"
                  style={{
                    display: 'inline-flex',
                    padding: '3px',
                    borderRadius: '7px',
                    background: 'var(--surface-sunk)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={kind === 'video'}
                    onClick={() => setKind('video')}
                    className="btn-ghost"
                    style={{
                      minHeight: '32px',
                      background: kind === 'video' ? 'var(--surface)' : 'transparent',
                      color: kind === 'video' ? 'var(--ink)' : 'var(--ink-muted)',
                      boxShadow: kind === 'video' ? 'var(--shadow-subtle)' : 'none',
                    }}
                  >
                    <Film size={14} aria-hidden="true" />
                    <span>Video</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={kind === 'audio'}
                    onClick={() => setKind('audio')}
                    className="btn-ghost"
                    style={{
                      minHeight: '32px',
                      background: kind === 'audio' ? 'var(--surface)' : 'transparent',
                      color: kind === 'audio' ? 'var(--ink)' : 'var(--ink-muted)',
                      boxShadow: kind === 'audio' ? 'var(--shadow-subtle)' : 'none',
                    }}
                  >
                    <Music size={14} aria-hidden="true" />
                    <span>Audio</span>
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-xs font-mono uppercase" style={{ color: 'var(--ink-muted)' }}>
                  <span>Format</span>
                  <select
                    aria-label="Output container format"
                    className="field-select"
                    value={container}
                    onChange={(e) => setContainer(e.target.value)}
                    style={{ minHeight: '36px', width: 'auto', minWidth: '88px', paddingBlock: '4px' }}
                  >
                    {(kind === 'video' ? VIDEO_CONTAINERS : AUDIO_CONTAINERS).map((ext) => (
                      <option key={ext} value={ext}>
                        {ext.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {/* Quality options */}
              <div className="space-y-2">
                <p className="mono-label" style={{ color: 'var(--ink-muted)' }}>
                  Quality
                </p>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Select quality">
                  {activeFormats.map((fmt) => (
                    <button
                      key={fmt.formatId}
                      type="button"
                      className="pill-btn tabular"
                      aria-pressed={selectedFormatId === fmt.formatId}
                      onClick={() => setSelectedFormatId(fmt.formatId)}
                    >
                      <span>{fmt.label}</span>
                      {fmt.filesize != null && (
                        <span style={{ color: 'var(--ink-muted)', fontFamily: 'var(--font-mono)', fontSize: '11px' }}>
                          {formatBytes(fmt.filesize)}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>

              {/* Post-processing toggles */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div className="flex flex-wrap items-center gap-4 text-sm" style={{ color: 'var(--ink-secondary)' }}>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={embedThumbnail}
                      onChange={(e) => setEmbedThumbnail(e.target.checked)}
                      style={{ accentColor: 'var(--accent)', width: '15px', height: '15px' }}
                    />
                    <span>Cover art</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={embedMetadata}
                      onChange={(e) => setEmbedMetadata(e.target.checked)}
                      style={{ accentColor: 'var(--accent)', width: '15px', height: '15px' }}
                    />
                    <span>Metadata</span>
                  </label>
                  {kind === 'video' && (
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={embedSubtitles}
                        onChange={(e) => setEmbedSubtitles(e.target.checked)}
                        style={{ accentColor: 'var(--accent)', width: '15px', height: '15px' }}
                      />
                      <span>Subtitles ({settings.subtitleLang || 'en'})</span>
                    </label>
                  )}
                </div>

                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleQueueDownload()}
                  disabled={starting}
                >
                  <Download size={16} aria-hidden="true" />
                  <span>{starting ? 'Adding…' : 'Download now'}</span>
                </button>
              </div>
            </div>
          </div>

          {/* Playlist items disclosure */}
          {inspected.isPlaylist && inspected.entries.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: '14px' }}>
              <p className="mono-label mb-2.5" style={{ color: 'var(--ink-muted)' }}>
                Playlist items ({inspected.entries.length})
              </p>
              <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
                {inspected.entries.slice(0, 10).map((entry) => (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-3 py-2"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{entry.title}</p>
                      <p className="text-xs font-mono tabular" style={{ color: 'var(--ink-muted)' }}>
                        {formatDuration(entry.duration)}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void handleQueueDownload(entry.url, entry.title, entry.duration)}
                    >
                      <Download size={14} aria-hidden="true" />
                      <span>Queue</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Active Download Queue */}
      <section aria-labelledby="queue-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <h2
              id="queue-heading"
              className="mono-label"
              style={{ color: 'var(--ink-secondary)' }}
            >
              Active queue ({queue.length})
            </h2>
            <div ref={statusRegionRef} tabIndex={-1} aria-live="polite" className="sr-only">
              {queue.length > 0
                ? `${queue[0].title} is ${statusLabel(queue[0].status)}`
                : 'Queue is empty'}
            </div>
          </div>

          {hasFinished && (
            <button type="button" className="btn-ghost text-xs" onClick={() => void onClearFinished()}>
              <Trash2 size={13} aria-hidden="true" />
              <span>Clear finished</span>
            </button>
          )}
        </div>

        {queue.length === 0 ? (
          <div
            className="surface-panel px-5 py-8 text-center"
            style={{ borderStyle: 'dashed', boxShadow: 'none' }}
          >
            <p className="font-medium" style={{ color: 'var(--ink)' }}>
              No downloads in queue
            </p>
            <p className="text-sm mt-1" style={{ color: 'var(--ink-muted)' }}>
              Paste a link above to inspect available resolutions or audio bitrates.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {queue.map((task) => {
              const active = isActiveStatus(task.status);
              const tone =
                task.status === 'completed'
                  ? 'ok'
                  : task.status === 'failed'
                  ? 'err'
                  : task.status === 'cancelled'
                  ? 'neutral'
                  : 'accent';

              return (
                <article
                  key={task.id}
                  className="surface-panel p-4 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="status-chip" data-tone={tone}>
                          {statusLabel(task.status)}
                        </span>
                        <span className="font-mono text-xs" style={{ color: 'var(--ink-muted)' }}>
                          {task.platform} · {task.formatLabel}
                        </span>
                      </div>
                      <h3 className="font-medium text-sm" style={{ wordBreak: 'break-word' }}>
                        {task.title}
                      </h3>
                    </div>

                    <div className="flex items-center gap-1.5" style={{ flexShrink: 0 }}>
                      {active && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void onCancel(task.id)}
                          aria-label={`Cancel ${task.title}`}
                        >
                          <X size={14} aria-hidden="true" />
                          <span>Cancel</span>
                        </button>
                      )}
                      {(task.status === 'failed' || task.status === 'cancelled') && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void onRetry(task.id)}
                          aria-label={`Retry ${task.title}`}
                        >
                          <RefreshCw size={14} aria-hidden="true" />
                          <span>Retry</span>
                        </button>
                      )}
                      {task.status === 'completed' && task.outputPath && inDesktop && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void revealInFolder(task.outputPath!)}
                          aria-label={`Show ${task.title} in folder`}
                        >
                          <FolderOpen size={14} aria-hidden="true" />
                          <span>Folder</span>
                        </button>
                      )}
                      {task.status === 'completed' && task.outputPath && inDesktop && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void openPath(task.outputPath!)}
                        >
                          Open
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-icon"
                        onClick={() => handleCopyUrl(task)}
                        aria-label={`Copy URL for ${task.title}`}
                        title={copiedId === task.id ? 'Copied' : 'Copy source URL'}
                      >
                        <Copy size={14} aria-hidden="true" />
                      </button>
                      {!active && (
                        <button
                          type="button"
                          className="btn-icon"
                          onClick={() => void onRemove(task.id)}
                          aria-label={`Remove ${task.title} from queue`}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(task.progress)} aria-label={`${task.title} progress`}>
                    <div
                      className="progress-fill"
                      data-status={task.status}
                      style={{ width: `${Math.min(100, Math.max(0, task.progress))}%` }}
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular" style={{ color: 'var(--ink-muted)' }}>
                    <span>
                      {task.progress.toFixed(1)}%
                      {task.downloadedBytes != null && (
                        <>
                          {' '}· {formatBytes(task.downloadedBytes)}
                          {task.totalBytes != null ? ` / ${formatBytes(task.totalBytes)}` : ''}
                        </>
                      )}
                    </span>
                    <span>
                      {task.speed ? `${task.speed}` : ''}
                      {task.speed && task.eta ? ' · ' : ''}
                      {task.eta ? `ETA ${task.eta}` : ''}
                    </span>
                  </div>

                  {task.error && (
                    <p
                      role="alert"
                      className="text-xs rounded-md px-3 py-2"
                      style={{ color: 'var(--status-err)', background: 'var(--status-err-bg)' }}
                    >
                      {task.error}
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Featured 2platemomo Games Hub Strip */}
      <section aria-labelledby="front-games-heading" className="space-y-3 pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            id="front-games-heading"
            className="mono-label flex items-center gap-2"
            style={{ color: 'var(--ink-secondary)' }}
          >
            <Gamepad2 size={14} style={{ color: 'var(--accent)' }} aria-hidden="true" />
            <span>2platemomo games ({MOMO_GAMES.length})</span>
          </h2>
          <button type="button" className="btn-secondary" onClick={onOpenGames}>
            View all games
          </button>
        </div>

        <div
          className="grid gap-3"
          style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}
        >
          {MOMO_GAMES.slice(0, 4).map((game) => (
            <article key={game.id} className="surface-panel p-3.5 space-y-2.5">
              <div className="space-y-0.5">
                <p className="font-medium text-sm">{game.name}</p>
                <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                  {game.tagline}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ minHeight: '30px', padding: '0 10px', fontSize: '12px' }}
                  onClick={() => void openExternalUrl(game.webUrl)}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>Play</span>
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ minHeight: '30px', padding: '0 8px', fontSize: '12px' }}
                  onClick={() => void openExternalUrl(game.apkReleaseUrl)}
                >
                  <Download size={12} aria-hidden="true" />
                  <span>APK</span>
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
