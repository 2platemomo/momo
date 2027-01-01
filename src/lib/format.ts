import type { DownloadStatus } from '../types';

export function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 100 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

export function formatCompactCount(count?: number | null): string {
  if (count == null || !Number.isFinite(count) || count < 0) return '';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

export function formatRelativeDate(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 604_800) return `${Math.floor(diffSec / 86_400)}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function detectPlatformFromUrl(raw: string): string {
  try {
    const host = new URL(raw.trim()).hostname.replace(/^www\./, '').toLowerCase();
    if (host.includes('youtube.') || host === 'youtu.be') return 'YouTube';
    if (host.includes('instagram.')) return 'Instagram';
    if (host.includes('tiktok.')) return 'TikTok';
    if (host === 'x.com' || host.includes('twitter.')) return 'X';
    if (host.includes('reddit.')) return 'Reddit';
    if (host.includes('vimeo.')) return 'Vimeo';
    if (host.includes('soundcloud.')) return 'SoundCloud';
    if (host.includes('bilibili.')) return 'Bilibili';
    if (host.includes('twitch.')) return 'Twitch';
    return host.split('.')[0].charAt(0).toUpperCase() + host.split('.')[0].slice(1);
  } catch {
    return 'Web';
  }
}

export function statusLabel(status: DownloadStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'fetching':
      return 'Fetching';
    case 'downloading':
      return 'Transferring';
    case 'merging':
      return 'Processing';
    case 'validating':
      return 'Validating';
    case 'handedOff':
      return 'Sent to browser';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}

export function isActiveStatus(status: DownloadStatus): boolean {
  return status === 'queued' || status === 'fetching' || status === 'downloading' || status === 'merging' || status === 'validating';
}
