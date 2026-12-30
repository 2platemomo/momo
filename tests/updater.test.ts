import { describe, expect, it } from 'vitest';
import {
  compareSemver,
  isTrustedApkDownloadUrl,
  pickMatchingApkAsset,
} from '../src/lib/updater';

describe('secure GitHub auto-updater', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('v1.3.0', '1.2.1')).toBe(1);
    expect(compareSemver('1.2.1', 'v1.2.1')).toBe(0);
    expect(compareSemver('1.2.0', '1.2.1')).toBe(-1);
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
  });

  it('rejects untrusted or non-HTTPS APK URLs', () => {
    expect(
      isTrustedApkDownloadUrl(
        'https://github.com/2platemomo/momo/releases/download/v1.3.0/MOMO-v1.3.0-android-arm64.apk'
      )
    ).toBe(true);
    expect(
      isTrustedApkDownloadUrl(
        'http://github.com/2platemomo/momo/releases/download/v1.3.0/MOMO.apk'
      )
    ).toBe(false);
    expect(
      isTrustedApkDownloadUrl(
        'https://evil.example.com/2platemomo/momo/releases/download/v1.3.0/MOMO.apk'
      )
    ).toBe(false);
    expect(
      isTrustedApkDownloadUrl(
        'https://github.com/attacker/momo/releases/download/v1.3.0/MOMO.apk'
      )
    ).toBe(false);
  });

  it('picks matching ABI APK and extracts verified SHA-256 digest', () => {
    const sha = 'a'.repeat(64);
    const assets = [
      {
        name: 'MOMO-v1.3.0-android-armv7.apk',
        size: 55_000_000,
        digest: `sha256:${'b'.repeat(64)}`,
        browser_download_url:
          'https://github.com/2platemomo/momo/releases/download/v1.3.0/MOMO-v1.3.0-android-armv7.apk',
      },
      {
        name: 'MOMO-v1.3.0-android-arm64.apk',
        size: 62_000_000,
        digest: `sha256:${sha}`,
        browser_download_url:
          'https://github.com/2platemomo/momo/releases/download/v1.3.0/MOMO-v1.3.0-android-arm64.apk',
      },
      {
        name: 'fake.apk',
        browser_download_url: 'https://attacker.invalid/fake.apk',
      },
    ];
    const picked = pickMatchingApkAsset(assets, 'arm64-v8a');
    expect(picked?.name).toBe('MOMO-v1.3.0-android-arm64.apk');
    expect(picked?.sha256).toBe(sha);
  });
});
