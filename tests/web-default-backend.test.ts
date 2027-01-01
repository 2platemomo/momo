import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('uses the public backend in production without a build override', async () => {
  vi.stubEnv('PROD', true);
  vi.stubEnv('VITE_DEFAULT_BACKEND_URL', '');
  vi.stubGlobal('window', { localStorage: { getItem: () => null } });
  const fetcher = vi.fn(async () => Response.json({ json: { title: 'Sample', formats: [] } }));
  vi.stubGlobal('fetch', fetcher);
  const { inspectUrl } = await import('../src/lib/api');
  await inspectUrl('https://example.org/video');
  expect(fetcher).toHaveBeenCalledWith('https://momo-api-kzcu.onrender.com/api/inspect', expect.anything());
});
