import { describe, expect, it } from 'vitest';
import { quickDownloadPlan } from '../src/lib/downloadPlan';
import { parseYtDlpJsonToMediaInfo } from '../src/lib/mobile';
import { sanitizeContainer } from '../src/lib/security';
import type { AppSettings, MediaInfo } from '../src/types';

const settings = { defaultVideoQuality: '720', defaultVideoContainer: 'mp4', downloadDir: 'Downloads/MOMO',
  embedThumbnail: true, embedMetadata: true, embedSubtitles: true, subtitleLang: 'en' } as AppSettings;
const media = { url: 'https://example.org/video', title: 'Video', platform: 'Example', id: '1',
  isPlaylist: false, entries: [], subtitles: [], audioFormats: [],
  videoFormats: [{ formatId: 'height:1080', label: '1080p', ext: 'mp4', kind: 'video' },
    { formatId: 'height:720', label: '720p', ext: 'mp4', kind: 'video' }] } as MediaInfo;

describe('quick download', () => {
  it('uses the preferred available video quality', () => {
    expect(quickDownloadPlan(media, settings)).toMatchObject({ kind: 'video', formatId: 'height:720', container: 'mp4' });
  });
  it('keeps playlists in review and rejects empty formats', () => {
    expect(quickDownloadPlan({ ...media, isPlaylist: true }, settings)).toBeNull();
    expect(quickDownloadPlan({ ...media, videoFormats: [] }, settings)).toBeNull();
  });
  it('uses MP3 for audio and respects direct media settings', () => {
    expect(quickDownloadPlan({ ...media, direct: { kind: 'audio', ext: 'wav' } }, settings))
      .toMatchObject({ kind: 'audio', container: 'mp3', formatId: 'bestaudio', embedMetadata: false });
  });
  it('does not offer video for an audio-only source', () => {
    const info = parseYtDlpJsonToMediaInfo('https://example.org/audio', {
      id: 'a', title: 'Audio', formats: [{ format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'aac' }],
    });
    expect(info.videoFormats).toEqual([]);
    expect(quickDownloadPlan(info, settings)?.kind).toBe('audio');
    expect(sanitizeContainer('audio', 'flac')).toBe('mp3');
  });
});
