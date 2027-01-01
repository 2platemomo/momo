import type { AppSettings, DownloadRequest, MediaInfo, MediaKind } from '../types';

export function quickDownloadPlan(info: MediaInfo, settings: AppSettings): DownloadRequest | null {
  // Collections need an explicit selection in the preview.
  if (info.isPlaylist) return null;
  const kind: MediaKind = info.direct?.kind ?? (info.videoFormats.length ? 'video' : 'audio');
  const formats = kind === 'video' ? info.videoFormats : info.audioFormats;
  if (!info.direct && !formats.length) return null;
  const preferred = kind === 'video' && settings.defaultVideoQuality !== 'best'
    ? formats.find(f => f.formatId === `height:${settings.defaultVideoQuality}`) : undefined;
  return {
    url: info.url, title: info.title, uploader: info.uploader, platform: info.platform,
    thumbnail: info.thumbnail, duration: info.duration, kind,
    formatId: kind === 'audio' ? 'bestaudio' : preferred?.formatId ?? formats[0]?.formatId ?? 'best',
    container: kind === 'audio' ? 'mp3' : info.direct?.ext ?? settings.defaultVideoContainer,
    outputDir: settings.downloadDir, embedThumbnail: info.direct ? false : settings.embedThumbnail,
    embedMetadata: info.direct ? false : settings.embedMetadata,
    embedSubtitles: kind === 'video' && !info.direct && settings.embedSubtitles,
    subtitleLang: settings.subtitleLang || 'en',
  };
}
