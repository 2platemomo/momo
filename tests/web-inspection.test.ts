import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectUrl } from '../src/lib/api';

describe('web inspection without a backend', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports unavailable instead of inventing media metadata', async () => {
    vi.stubGlobal('window', {
      localStorage: { getItem: () => null },
    });
    await expect(inspectUrl('https://example.com/video')).rejects.toThrow('backend is unavailable');
  });
});
