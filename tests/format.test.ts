import { describe, expect, it } from 'vitest';
import {
  detectPlatformFromUrl,
  formatBytes,
  formatDuration,
  isActiveStatus,
  isValidHttpUrl,
} from '../src/lib/format';

describe('format helpers', () => {
  it('validates http and https URLs only', () => {
    expect(isValidHttpUrl('https://www.youtube.com/watch?v=abc')).toBe(true);
    expect(isValidHttpUrl('http://example.com/clip')).toBe(true);
    expect(isValidHttpUrl('')).toBe(false);
    expect(isValidHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isValidHttpUrl('not a url')).toBe(false);
  });

  it('formats durations with hours when needed', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(125)).toBe('2:05');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(null)).toBe('—');
  });

  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(54_525_952)).toBe('52.0 MB');
    expect(formatBytes(null)).toBe('—');
  });

  it('detects common media platforms from URLs', () => {
    expect(detectPlatformFromUrl('https://youtu.be/dQw4w9WgXcQ')).toBe('YouTube');
    expect(detectPlatformFromUrl('https://www.instagram.com/reel/abc/')).toBe('Instagram');
    expect(detectPlatformFromUrl('https://x.com/user/status/123')).toBe('X');
  });

  it('identifies active queue statuses', () => {
    expect(isActiveStatus('queued')).toBe(true);
    expect(isActiveStatus('downloading')).toBe(true);
    expect(isActiveStatus('merging')).toBe(true);
    expect(isActiveStatus('completed')).toBe(false);
    expect(isActiveStatus('failed')).toBe(false);
    expect(isActiveStatus('cancelled')).toBe(false);
  });
});
