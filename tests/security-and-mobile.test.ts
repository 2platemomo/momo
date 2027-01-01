import { describe, expect, it } from 'vitest';
import {
  isSafeExternalUrl,
  sanitizeContainer,
  sanitizeDisplayFilename,
  sanitizeFormatId,
  sanitizeSubtitleLang,
  validateBackendApiUrl,
  validateSafeMediaUrl,
} from '../src/lib/security';
import { isLikelyPlaylistUrl, parseYtDlpJsonToMediaInfo, parseYtDlpProgressLine } from '../src/lib/mobile';

describe('mobile security validators', () => {
  it('blocks flag injection, credentials, control chars, and non-http schemes', () => {
    const blocked = [
      '',
      '--exec=whoami',
      '-f best',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'intent://scan/#Intent;scheme=zxing;end',
      'https://admin:secret@example.com/v',
      'https://example.com/\nnewline',
      'https://example.com/' + 'a'.repeat(2100),
    ];
    for (const url of blocked) {
      expect(validateSafeMediaUrl(url).ok).toBe(false);
      expect(isSafeExternalUrl(url)).toBe(false);
    }
  });

  it('allows clean http and https media URLs', () => {
    const res = validateSafeMediaUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(res.ok).toBe(true);
    expect(isSafeExternalUrl('https://github.com/2platemomo/momo')).toBe(true);
  });

  it('enforces HTTPS for remote backend APIs and allows HTTP only on local LAN/localhost', () => {
    expect(validateBackendApiUrl('https://momo-api.example.com/').ok).toBe(true);
    expect(validateBackendApiUrl('http://momo-api.example.com').ok).toBe(false);
    expect(validateBackendApiUrl('http://localhost:8080').ok).toBe(true);
    expect(validateBackendApiUrl('http://192.168.1.42:8080').ok).toBe(true);
    expect(validateBackendApiUrl('https://user:pass@momo-api.example.com').ok).toBe(false);
    expect(validateBackendApiUrl('ftp://momo-api.example.com').ok).toBe(false);
  });

  it('sanitizes containers, format IDs, subtitle langs, and filenames', () => {
    expect(sanitizeContainer('video', 'MP4')).toBe('mp4');
    expect(sanitizeContainer('video', 'exe')).toBe('mp4');
    expect(sanitizeContainer('audio', 'FLAC')).toBe('mp3');
    expect(sanitizeContainer('audio', 'sh')).toBe('mp3');

    expect(sanitizeFormatId('video', 'height:1080')).toBe('height:1080');
    expect(sanitizeFormatId('video', '--exec id')).toBe('best');
    expect(sanitizeFormatId('audio', 'id:251')).toBe('id:251');
    expect(sanitizeFormatId('audio', '../etc')).toBe('bestaudio');

    expect(sanitizeSubtitleLang('en,hi')).toBe('en,hi');
    expect(sanitizeSubtitleLang(';rm -rf /')).toBe('en');

    expect(sanitizeDisplayFilename('../bad:file*name?.mp4')).toBe('__bad_file_name_.mp4');
  });
});

describe('mobile yt-dlp parsers', () => {
  it('parses yt-dlp structured progress lines', () => {
    const parsed = parseYtDlpProgressLine('MOMO| 63.5%| 14.2MiB/s|00:05|12345|19440|NA');
    expect(parsed).not.toBeNull();
    expect(parsed?.progress).toBeCloseTo(63.5, 1);
    expect(parsed?.speed).toBe('14.2MiB/s');
    expect(parsed?.eta).toBe('00:05');
    expect(parsed?.downloadedBytes).toBe(12345);
    expect(parsed?.totalBytes).toBe(19440);
  });

  it('normalizes yt-dlp metadata JSON across video and audio formats', () => {
    const sample = {
      id: 'vid1',
      title: 'MOMO Sample Track',
      uploader: '2platemomo',
      extractor_key: 'Youtube',
      duration: 210,
      thumbnail: 'https://i.ytimg.com/vi/vid1/hqdefault.jpg',
      formats: [
        { format_id: '137', ext: 'mp4', height: 1080, fps: 60, vcodec: 'avc1', acodec: 'none', filesize: 50_000_000 },
        { format_id: '313', ext: 'webm', height: 2160, fps: 60, vcodec: 'vp9', acodec: 'none', filesize: 190_000_000 },
        { format_id: '251', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 160, filesize: 3_200_000 },
      ],
      subtitles: { en: [], hi: [] },
    };
    const info = parseYtDlpJsonToMediaInfo('https://youtu.be/vid1', sample);
    expect(info.videoFormats[0].formatId).toBe('best');
    expect(info.videoFormats[1].label).toBe('2160p 4K');
    expect(info.videoFormats[2].label).toBe('1080p HD');
    expect(info.audioFormats[0].formatId).toBe('id:251');
    expect(info.subtitles).toEqual(['en', 'hi']);
  });

  it('rejects non-http thumbnail URLs from untrusted metadata', () => {
    const info = parseYtDlpJsonToMediaInfo('https://youtu.be/vid2', {
      id: 'vid2',
      title: 'Test',
      thumbnail: 'javascript:alert(1)',
      formats: [],
    });
    expect(info.thumbnail).toBeNull();
  });

  it('keeps video formats from generic/adult sites that omit vcodec', () => {
    const info = parseYtDlpJsonToMediaInfo('https://example.com/clip/9', {
      id: '9',
      title: 'HLS Video',
      extractor_key: 'Generic',
      formats: [
        { format_id: 'hls-1080', ext: 'mp4', height: 1080 },
        { format_id: 'hls-480', ext: 'mp4', height: 480, vcodec: undefined },
      ],
    });
    expect(info.videoFormats.map((f) => f.formatId)).toEqual(['best', 'height:1080', 'height:480']);
    expect(isLikelyPlaylistUrl('https://youtube.com/watch?v=abc')).toBe(false);
    expect(isLikelyPlaylistUrl('https://youtube.com/watch?v=abc&list=PL123')).toBe(true);
  });
});

describe('web preview download guard', () => {
  it('refuses fake completed downloads when no backend API is configured', async () => {
    const { startDownload } = await import('../src/lib/api');
    await expect(
      startDownload({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Test Video',
        uploader: 'Channel',
        platform: 'YouTube',
        thumbnail: null,
        duration: 120,
        kind: 'video',
        formatId: 'best',
        container: 'mp4',
        outputDir: 'Downloads/MOMO',
        embedThumbnail: false,
        embedMetadata: true,
        embedSubtitles: false,
        subtitleLang: 'en',
      })
    ).rejects.toThrow(/connect your HTTPS MOMO Backend API/i);
  });
});
