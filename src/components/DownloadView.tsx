import { useEffect, useRef, useState } from 'react';
import {
  ClipboardPaste,
  AudioLines,
  Copy,
  Download,
  Film,
  FolderOpen,
  Link2,
  Loader2,
  Music,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  canOpenFiles,
  getRuntimeLabel,
  isTauriRuntime,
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
import { isAndroidNative } from '../lib/mobile';
import { outputSize } from '../lib/mediaSize';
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
  onInspect: (url: string, browser?: boolean, signal?: AbortSignal) => Promise<MediaInfo>;
  onStartDownload: (request: DownloadRequest) => Promise<void>;
  onCancel: (id: string) => Promise<void>;
  onRetry: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onClearFinished: () => Promise<void>;
  onOpenSettings: () => void;
}

const VIDEO_CONTAINERS = ['mp4'] as const;
const AUDIO_CONTAINERS = ['mp3'] as const;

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
}: DownloadViewProps) {
  const [url, setUrl] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspected, setInspected] = useState<MediaInfo | null>(null);
  const [failedThumbnail, setFailedThumbnail] = useState<string | null>(null);
  const [kind, setKind] = useState<MediaKind>('video');
  const [selectedFormatId, setSelectedFormatId] = useState('best');
  const [container, setContainer] = useState('mp4');
  const [embedThumbnail, setEmbedThumbnail] = useState(settings.embedThumbnail);
  const [embedMetadata, setEmbedMetadata] = useState(settings.embedMetadata);
  const [embedSubtitles, setEmbedSubtitles] = useState(settings.embedSubtitles);
  const [starting, setStarting] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<Set<string>>(new Set());
  const submittedRef = useRef(new Set<string>());
  const startingRef = useRef(false);
  const web = getRuntimeLabel() === 'web';
  const statusRegionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setEmbedThumbnail(settings.embedThumbnail);
    setEmbedMetadata(settings.embedMetadata);
    setEmbedSubtitles(settings.embedSubtitles);
  }, [settings.embedThumbnail, settings.embedMetadata, settings.embedSubtitles]);

  useEffect(() => {
    setContainer(web ? (kind === 'audio' ? 'mp3' : 'mp4') : inspected?.direct?.kind === kind ? inspected.direct.ext :
      kind === 'video' ? settings.defaultVideoContainer : settings.defaultAudioFormat);
    if (inspected) {
      const list = kind === 'video' ? inspected.videoFormats : inspected.audioFormats;
      setSelectedFormatId(web && kind === 'audio' ? 'bestaudio' : list[0]?.formatId ?? (kind === 'video' ? 'best' : 'bestaudio'));
    }
  }, [kind, inspected, settings.defaultVideoContainer, settings.defaultAudioFormat, web]);

  const inDesktop = isTauriRuntime();
  const canOpenLocal = canOpenFiles();
  const hasFinished = queue.some((t) => !isActiveStatus(t.status));

  const inspection = useRef<AbortController | null>(null);
  const inspectionTarget = useRef('');
  const attemptedTarget = useRef('');
  const inspectedTarget = useRef('');
  const revision = useRef(0);
  const [slow, setSlow] = useState(false);
  const [playerPending, setPlayerPending] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!inspecting) return;
    const timer = window.setTimeout(() => setSlow(true), 2200);
    return () => window.clearTimeout(timer);
  }, [inspecting, url]);
  const canTryPlayer = isAndroidNative() && !settings.backendApiUrl?.trim() &&
    /^https:\/\//i.test(url.trim()) && isValidHttpUrl(url) && !inspected && (urlError || slow);


  function changeLink(value: string) {
    if (value === url) return;
    inspection.current?.abort();
    inspectionTarget.current = '';
    attemptedTarget.current = '';
    inspectedTarget.current = '';
    submittedRef.current = new Set();
    setSubmitted(new Set());
    revision.current++;
    setUrl(value);
    setUrlError(null);
    setInspected(null);
    setInspecting(false);
    setPlayerPending(false);
  }

  useEffect(() => {
    const target = url.trim();
    if (!isValidHttpUrl(target)) return;
    const timer = window.setTimeout(() => {
      if (attemptedTarget.current !== target) void handleInspect(undefined, target);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [url]);

  useEffect(() => () => { inspection.current?.abort(); revision.current++; }, []);

  async function handleInspect(e?: React.FormEvent, explicitUrl?: string, browser = false) {
    e?.preventDefault();
    if (inspecting && !explicitUrl && !browser) return;
    const target = (explicitUrl ?? url).trim();
    if (!isValidHttpUrl(target)) {
      setUrlError('Enter a valid video, audio, or playlist URL starting with https:// or http://.');
      urlInputRef.current?.focus();
      return;
    }
    if (!browser && (inspectionTarget.current === target || inspectedTarget.current === target)) return;
    attemptedTarget.current = target;
    inspectionTarget.current = target;
    setUrlError(null);
    const current = ++revision.current;
    setInspected(null);
    setInspecting(true);
    setPlayerPending(browser);
    try {
      inspection.current?.abort();
      inspection.current = new AbortController();
      const info = await onInspect(target, browser, inspection.current.signal);
      if (current !== revision.current) return;
      inspectedTarget.current = target;
      if (info.direct) {
        setKind(info.direct.kind);
        setEmbedMetadata(false);
        setEmbedSubtitles(false);
        setEmbedThumbnail(false);
      } else {
        if (!info.videoFormats.length && info.audioFormats.length) setKind('audio');
        setEmbedMetadata(settings.embedMetadata);
        setEmbedSubtitles(settings.embedSubtitles);
        setEmbedThumbnail(settings.embedThumbnail);
      }
      setInspected(info);
      // Always default to highest possible quality available ('best') first.
      const preferred =
        kind === 'video'
          ? (settings.defaultVideoQuality === 'best'
              ? info.videoFormats[0]
              : info.videoFormats.find((f) => f.formatId === `height:${settings.defaultVideoQuality}`) ??
                info.videoFormats[0])
          : info.audioFormats[0];
      setSelectedFormatId(preferred?.formatId ?? (kind === 'video' ? 'best' : 'bestaudio'));
    } catch (err) {
      if (current !== revision.current) return;
      setUrlError(err instanceof Error ? err.message : 'Could not inspect this URL.');
    } finally {
      if (current === revision.current) {
        inspectionTarget.current = '';
        setInspecting(false);
        setPlayerPending(false);
      }
    }
  }

  function handleInputPaste(e: React.ClipboardEvent<HTMLInputElement>) {
    const pasted = e.clipboardData?.getData('text')?.trim() ?? '';
    if (isValidHttpUrl(pasted)) {
      e.preventDefault();
      changeLink(pasted);
      void handleInspect(undefined, pasted);
    }
  }

  async function handlePaste() {
    const before = revision.current;
    try {
      const text = (await readClipboardText()).trim();
      if (before !== revision.current) return;
      if (!text) {
        setUrlError('Clipboard is empty.');
        return;
      }
      changeLink(text);
      if (isValidHttpUrl(text)) {
        await handleInspect(undefined, text);
      }
    } catch {
      if (before !== revision.current) return;
      setUrlError('Clipboard access was denied. Paste directly with Ctrl+V.');
    }
  }

  function downloadRequest(overrideUrl?: string, overrideTitle?: string, overrideDuration?: number | null): DownloadRequest {
    return {
      url: overrideUrl ?? inspected!.url,
      title: overrideTitle ?? inspected!.title,
      uploader: inspected!.uploader,
      platform: inspected!.platform,
      thumbnail: inspected!.thumbnail,
      duration: overrideDuration ?? inspected!.duration,
      kind, formatId: selectedFormatId, container,
      outputDir: settings.downloadDir,
      embedThumbnail, embedMetadata, embedSubtitles,
      subtitleLang: settings.subtitleLang || 'en',
    };
  }

  async function handleQueueDownload(overrideUrl?: string, overrideTitle?: string, overrideDuration?: number | null) {
    if (!inspected || startingRef.current) return;
    const req = downloadRequest(overrideUrl, overrideTitle, overrideDuration);
    const key = JSON.stringify(req);
    if (submittedRef.current.has(key)) return;
    startingRef.current = true;
    setStarting(true);
    setUrlError(null);
    try {
      await onStartDownload(req);
      submittedRef.current.add(key);
      setSubmitted(new Set(submittedRef.current));
      statusRegionRef.current?.focus?.();
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : 'Could not start download.');
    } finally {
      startingRef.current = false;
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
  const selectedSize = inspected ? outputSize(inspected,
    activeFormats.find(f => f.formatId === selectedFormatId) ?? activeFormats[0], kind, container,
    !embedThumbnail && !embedMetadata && !embedSubtitles) : null;

  return (
    <div className="space-y-8">
      {/* Opening workspace bar */}
      <section aria-labelledby="download-heading" className="space-y-5 pt-2">
        <div className="workspace-hero">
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
            <p className="workspace-intro">Inspect a source, choose your quality, and save the finished file.</p>
          </div>

          <div className="hero-art" aria-hidden="true">
            <div className="hero-art-tile hero-art-video"><Film size={25} strokeWidth={1.5} /><span>VIDEO</span></div>
            <div className="hero-art-tile hero-art-audio"><AudioLines size={24} strokeWidth={1.5} /><span>AUDIO</span></div>
          </div>
        </div>
        <div className="workspace-status" aria-label="Download settings summary">
            {engine && (
              <span
                className="status-chip"
                data-tone={
                  engine.ytDlp.available && (inDesktop || engine.platform === 'android' ? engine.ffmpeg.available : true)
                    ? 'ok'
                    : engine.platform === 'ios' || inDesktop
                    ? 'warn'
                    : 'neutral'
                }
              >
                {engine.ytDlp.available && (inDesktop || engine.platform === 'android' ? engine.ffmpeg.available : true)
                  ? 'Ready'
                  : engine.platform === 'ios'
                  ? 'API URL needed'
                  : engine.platform === 'browser-preview'
                  ? 'Web preview'
                  : 'Setup required'}
              </span>
            )}
            <span className="status-chip" data-tone="neutral">
            Up to {settings.concurrentFragments} fragments
            </span>
        </div>

        {/* Primary URL command bar */}
        {engine?.platform === 'browser-preview' && (
          <div
            role="note"
            className="surface-panel p-3.5 flex flex-wrap items-center justify-between gap-3"
            style={{ borderColor: 'var(--status-warn)', background: 'var(--status-warn-bg)' }}
          >
            <p className="text-xs sm:text-sm" style={{ color: 'var(--ink)' }}>
              <strong>Web preview mode:</strong> browsers cannot save video files directly without a backend server.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn-secondary"
                style={{ minHeight: '32px', fontSize: '12.5px' }}
                onClick={onOpenSettings}
              >
                <span>Connect Backend API</span>
              </button>
            </div>
          </div>
        )}

        <form onSubmit={handleInspect} noValidate className="space-y-2">
          <label htmlFor="momo-url-input" className="sr-only">
            Video, audio, or playlist URL
          </label>
          <div
            className="surface-panel url-bar"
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
                onChange={(e) => changeLink(e.target.value)}
                onPaste={handleInputPaste}
                placeholder="Paste video link…"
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
              {url.trim() && (
                <button
                  type="button"
                  className="btn-secondary"
                  aria-label="Clear link"
                  title="Clear link"
                  style={{ paddingInline: 0, width: 38 }}
                  onClick={() => {
                    changeLink('');
                    urlInputRef.current?.focus();
                  }}
                >
                  <X size={17} aria-hidden="true" />
                </button>
              )}
              <button
                type="submit"
                className="btn-primary"
                disabled={inspecting || starting}
              >
                {inspecting ? (
                  <>
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    <span>Fetching…</span>
                  </>
                ) : (
                  <>
                    <Link2 size={16} aria-hidden="true" />
                    <span>Inspect</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {inspecting && (
            <div className="inspection-status" role="status">
              <Loader2 size={16} className="animate-spin" aria-hidden="true" />
              <span>Link detected · Identifying source · Inspecting media</span>
              <button type="button" className="btn-ghost" onClick={() => {
                    inspection.current?.abort(); revision.current++; inspectionTarget.current = '';
                    setInspecting(false); setPlayerPending(false);
              }}>Cancel</button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            {canTryPlayer && (
              <button type="button" className="btn-secondary"
                disabled={playerPending}
                onClick={() => void handleInspect(undefined, url, true)}>
                <Film size={15} aria-hidden="true" /> Open player
              </button>
            )}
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
                Inspection and conversion may use the MOMO server. Your browser saves the finished file.
              </p>
            )}
            <button
              type="button"
              className="btn-ghost text-xs"
              style={{ minHeight: '28px', padding: '0 6px' }}
              onClick={onOpenSettings}
            >
              <FolderOpen size={13} aria-hidden="true" />
              <span className="font-mono">{web ? 'Browser downloads' : settings.downloadDir}</span>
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
              {inspected.thumbnail && failedThumbnail !== inspected.thumbnail ? (
                <img
                  src={inspected.thumbnail}
                  onError={() => setFailedThumbnail(inspected.thumbnail ?? null)}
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
                  onClick={() => { setInspected(null); inspectedTarget.current = ''; attemptedTarget.current = ''; }}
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
                    disabled={inspected.direct?.kind === 'audio' || (!inspected.isPlaylist && !inspected.videoFormats.length)}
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
                    {(kind === 'video' ? VIDEO_CONTAINERS : web ? ['mp3'] : AUDIO_CONTAINERS).map((ext) => (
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
                  {web && kind === 'audio' ? <span className="pill-btn">Best source · MP3 · {selectedSize}</span> : activeFormats.map((fmt) => (
                    <button
                      key={fmt.formatId}
                      type="button"
                      className="pill-btn tabular"
                      aria-pressed={selectedFormatId === fmt.formatId}
                      onClick={() => setSelectedFormatId(fmt.formatId)}
                    >
                      <span>{fmt.label}</span>
                      <span style={{ color: 'var(--ink-muted)', fontFamily: 'var(--font-mono)', fontSize: '11px' }}>
                        {outputSize(inspected, fmt, kind, container, !embedThumbnail && !embedMetadata && !embedSubtitles)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {inspected.direct && (
                <p className="text-xs">Original files save directly where supported. Conversion and added metadata use the server.</p>
              )}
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

                <div className="download-action">
                <span className="text-xs" style={{ color: 'var(--ink-muted)' }}>{selectedSize}</span>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleQueueDownload()}
                  disabled={starting || submitted.has(JSON.stringify(downloadRequest()))}
                >
                  <Download size={16} aria-hidden="true" />
                  <span>{starting ? 'Adding…' : submitted.has(JSON.stringify(downloadRequest())) ? 'Added to queue' : 'Download now'}</span>
                </button>
                </div>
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
                      disabled={starting || submitted.has(JSON.stringify(downloadRequest(entry.url, entry.title, entry.duration)))}
                      onClick={() => void handleQueueDownload(entry.url, entry.title, entry.duration)}
                    >
                      <Download size={14} aria-hidden="true" />
                      <span>{submitted.has(JSON.stringify(downloadRequest(entry.url, entry.title, entry.duration))) ? 'Added' : 'Queue'}</span>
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

        <div className="queue-summary" role="group" aria-label="Current queue statistics">
          <div><span>Active downloads</span><strong>{queue.filter(t => isActiveStatus(t.status)).length}</strong></div>
          <div><span>Transferred in queue</span><strong>{queue.length && !queue.some(t => t.downloadedBytes != null) ? '—' :
            formatBytes(queue.reduce((sum, t) => sum + (t.downloadedBytes ?? 0), 0))}</strong></div>
          <div><span>Latest transfer speed</span><strong>{queue.find(t => t.status === 'downloading' && t.speed)?.speed ?? '—'}</strong></div>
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
                          <span>{task.error?.includes('Inspect again') ? 'Refresh & retry' : 'Retry'}</span>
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
                      {(task.status === 'completed' || task.status === 'handedOff') && task.outputPath && (canOpenLocal || task.outputPath.startsWith('https://') || task.outputPath.startsWith('http://')) && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => void openPath(task.outputPath!)}
                        >
                          {task.outputPath.startsWith('http') ? 'Save' : 'Open'}
                        </button>
                      )}
                      {<button
                        type="button"
                        className="btn-icon"
                        onClick={() => handleCopyUrl(task)}
                        aria-label={`Copy URL for ${task.title}`}
                        title={copiedId === task.id ? 'Copied' : 'Copy source URL'}
                      >
                        <Copy size={14} aria-hidden="true" />
                      </button>}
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

                  {!['failed', 'cancelled', 'handedOff'].includes(task.status) && <>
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
                      {task.downloadedBytes != null && task.downloadedBytes > 0 ? (
                        <>
                          {' '}· {formatBytes(task.downloadedBytes)}
                          {task.totalBytes != null && task.totalBytes > 0 ? ` / ${formatBytes(task.totalBytes)}` : ''}
                        </>
                      ) : null}
                    </span>
                    <span>
                      {task.speed ? `${task.outputDir === 'Backend API' ? 'Server transfer' : 'Transfer'} · ${task.speed}` : ''}
                      {task.status === 'downloading' && !task.downloadedBytes && !task.speed && 'Waiting for first byte'}
                      {task.speed && task.eta ? ' · ' : ''}
                      {task.eta ? `ETA ${task.eta}` : ''}
                    </span>
                  </div>

                  </>}
                  {task.timings && task.status === 'completed' && (
                    <p className="text-xs font-mono" style={{ color: 'var(--ink-muted)' }}>
                      {task.timings.firstByteMs != null && `First byte ${task.timings.firstByteMs} ms · `}
                      {task.timings.processingMs != null && `Processing ${task.timings.processingMs} ms · `}
                      Total {task.timings.totalMs} ms
                    </p>
                  )}
                  {task.status === 'handedOff' && (
                    <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                      {task.outputPath?.startsWith('http')
                        ? 'Check your browser downloads, or click Save if your browser blocked the tab.'
                        : 'Check your browser downloads to confirm the file was saved.'}
                    </p>
                  )}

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
    </div>
  );
}
