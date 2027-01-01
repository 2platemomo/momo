import { formatBytes } from './format';
import type { FormatOption, MediaInfo, MediaKind } from '../types';

export function outputSize(info: MediaInfo, format: FormatOption | undefined, kind: MediaKind,
  container: string, preservesOriginal = false): string {
  if (info.isPlaylist || !format) return 'Size unavailable';
  if (info.direct?.kind === kind && info.direct.ext === container && preservesOriginal && format.filesize) {
    return formatBytes(format.filesize);
  }
  // MP3 is encoded by the server at 320 kb/s. Its final size can vary.
  if (kind === 'audio' && container === 'mp3' && info.duration && info.duration > 0) {
    return `≈ ${formatBytes(info.duration * 320_000 / 8)}`;
  }
  const source = format.filesize ?? format.filesizeApprox;
  return source && source > 0 ? `≈ ${formatBytes(source)}` : 'Size unavailable';
}
