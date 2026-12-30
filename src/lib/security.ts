import type { MediaKind } from '../types';

export const ALLOWED_VIDEO_CONTAINERS = ['mp4', 'mkv', 'webm'] as const;
export const ALLOWED_AUDIO_CONTAINERS = ['mp3', 'm4a', 'flac', 'opus', 'wav'] as const;
export const ALLOWED_SUBTITLE_LANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?(?:,[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?)*$/;
export const ALLOWED_FORMAT_ID_RE = /^(?:best|bestaudio|height:\d{3,4}|id:[a-zA-Z0-9._-]+)$/;

/**
 * Validates that a media or feed URL uses http/https, has no embedded credentials,
 * does not begin with `-` (prevents yt-dlp flag injection), and contains no control chars.
 */
export function validateSafeMediaUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a video, audio, or playlist URL.' };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: 'URL is too long.' };
  }
  if (trimmed.startsWith('-') || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: 'URL contains invalid characters.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid URL starting with https:// or http://.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are supported.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL must include a valid hostname.' };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Validates a user-configured MOMO backend API URL.
 * Requires HTTPS in general; permits HTTP only for explicit localhost/LAN dev hosts.
 */
export function validateBackendApiUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: 'Enter your MOMO backend API URL.' };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, error: 'Backend URL contains invalid characters.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid backend URL starting with https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Backend URL cannot include embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalDev =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalDev)) {
    return {
      ok: false,
      error: 'Use HTTPS for remote backend servers (HTTP is only allowed for local LAN/localhost testing).',
    };
  }
  // Return origin + normalized path without query or fragment.
  const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.origin}${normalizedPath}` };
}

export function sanitizeContainer(kind: MediaKind, container: string): string {
  const normalized = container.trim().toLowerCase();
  if (kind === 'audio') {
    return (ALLOWED_AUDIO_CONTAINERS as readonly string[]).includes(normalized) ? normalized : 'mp3';
  }
  return (ALLOWED_VIDEO_CONTAINERS as readonly string[]).includes(normalized) ? normalized : 'mp4';
}

export function sanitizeFormatId(kind: MediaKind, formatId: string): string {
  const trimmed = formatId.trim();
  if (ALLOWED_FORMAT_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return kind === 'audio' ? 'bestaudio' : 'best';
}

export function sanitizeSubtitleLang(raw?: string | null): string {
  const trimmed = (raw ?? 'en').trim();
  if (trimmed && ALLOWED_SUBTITLE_LANG_RE.test(trimmed)) {
    return trimmed;
  }
  return 'en';
}

/**
 * Only allows opening http/https URLs externally (blocks javascript:, file:, intent:, etc.).
 */
export function isSafeExternalUrl(raw: string): boolean {
  const result = validateSafeMediaUrl(raw);
  return result.ok;
}

/**
 * Strips filesystem-unsafe characters and caps length for display/filenames.
 */
export function sanitizeDisplayFilename(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, '_')
    .replace(/\.{2,}/g, '_')
    .trim();
  return cleaned.slice(0, 120) || 'momo-media';
}
