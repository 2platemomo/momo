import type { AppUpdateInfo } from '../types';

export const TRUSTED_RELEASE_API =
  'https://api.github.com/repos/2platemomo/momo/releases/latest';
export const TRUSTED_RELEASE_PREFIX =
  'https://github.com/2platemomo/momo/releases/download/';

export function compareSemver(remote: string, current: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(remote);
  const b = parse(current);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isTrustedApkDownloadUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      raw.startsWith(TRUSTED_RELEASE_PREFIX) &&
      raw.endsWith('.apk')
    );
  } catch {
    return false;
  }
}

interface GitHubAsset {
  name?: string;
  size?: number;
  digest?: string | null;
  browser_download_url?: string;
}

interface GitHubRelease {
  tag_name?: string;
  body?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubAsset[];
}

export function pickMatchingApkAsset(
  assets: GitHubAsset[],
  deviceAbi?: string
): { url: string; name: string; size: number | null; sha256: string | null } | null {
  const safeApks = assets.filter(
    (a) =>
      typeof a.browser_download_url === 'string' &&
      typeof a.name === 'string' &&
      isTrustedApkDownloadUrl(a.browser_download_url)
  );
  if (safeApks.length === 0) return null;

  const abi = (deviceAbi ?? '').toLowerCase();
  const preferred =
    (abi.includes('arm64') && safeApks.find((a) => a.name!.toLowerCase().includes('arm64'))) ||
    (abi.includes('armeabi') && safeApks.find((a) => a.name!.toLowerCase().includes('armv7'))) ||
    safeApks.find((a) => a.name!.toLowerCase().includes('arm64')) ||
    safeApks.find((a) => a.name!.toLowerCase().includes('universal')) ||
    safeApks[0];

  const rawDigest = (preferred.digest ?? '').trim().toLowerCase();
  const sha256 = rawDigest.startsWith('sha256:') && /^[a-f0-9]{64}$/.test(rawDigest.slice(7))
    ? rawDigest.slice(7)
    : null;

  return {
    url: preferred.browser_download_url!,
    name: preferred.name!,
    size: typeof preferred.size === 'number' ? preferred.size : null,
    sha256,
  };
}

export async function checkForAppUpdate(
  currentVersion: string,
  deviceAbi?: string
): Promise<AppUpdateInfo | null> {
  const res = await fetch(TRUSTED_RELEASE_API, {
    method: 'GET',
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) return null;
  const release = (await res.json()) as GitHubRelease;
  if (release.draft || release.prerelease || !release.tag_name) return null;

  const remoteVersion = release.tag_name.replace(/^v/i, '').trim();
  if (compareSemver(remoteVersion, currentVersion) <= 0) {
    return null;
  }

  const apk = pickMatchingApkAsset(release.assets ?? [], deviceAbi);
  const releaseUrl =
    release.html_url && release.html_url.startsWith('https://github.com/2platemomo/momo/releases/')
      ? release.html_url
      : 'https://github.com/2platemomo/momo/releases/latest';

  return {
    version: remoteVersion,
    tagName: release.tag_name,
    notes: (release.body ?? '').trim().slice(0, 400),
    releaseUrl,
    apkUrl: apk?.url ?? null,
    apkName: apk?.name ?? null,
    apkSize: apk?.size ?? null,
    apkSha256: apk?.sha256 ?? null,
  };
}
