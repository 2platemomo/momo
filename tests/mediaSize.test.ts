import { describe, expect, it } from 'vitest';
import { parseYtDlpJsonToMediaInfo } from '../src/lib/mobile';
import { outputSize } from '../src/lib/mediaSize';

describe('media size estimates', () => {
  it('labels approximate sizes and combines separate audio and video', () => {
    const info = parseYtDlpJsonToMediaInfo('https://example.org/video', { duration: 100, formats: [
      { format_id: 'v', height: 720, ext: 'mp4', vcodec: 'avc1', acodec: 'none', filesize: 20_000_000 },
      { format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'aac', filesize_approx: 2_000_000, abr: 160 },
    ] });
    expect(info.videoFormats[1]).toMatchObject({ filesize: null, filesizeApprox: 22_000_000 });
    expect(info.audioFormats[0]).toMatchObject({ filesize: null, filesizeApprox: 2_000_000 });
    expect(outputSize(info, info.videoFormats[1], 'video', 'mp4')).toMatch(/^≈ /);
    expect(outputSize(info, info.audioFormats[0], 'audio', 'mp3')).toMatch(/^≈ /);
  });

  it('reports unknown sizes and only claims exact sizes for unchanged direct files', () => {
    const info = parseYtDlpJsonToMediaInfo('https://example.org/video', { formats: [
      { format_id: 'v', height: 720, ext: 'mp4', vcodec: 'avc1', acodec: 'aac', filesize: 1024 },
    ] });
    expect(outputSize(info, undefined, 'video', 'mp4')).toBe('Size unavailable');
    expect(outputSize(info, info.videoFormats[0], 'video', 'mp4')).toBe('≈ 1.0 KB');
    expect(outputSize({ ...info, direct: { kind: 'video', ext: 'mp4' } }, info.videoFormats[0], 'video', 'mp4', true)).toBe('1.0 KB');
  });
});
