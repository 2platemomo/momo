import { parseYtDlpJsonToMediaInfo } from './mobile';
import { sanitizeDisplayFilename } from './security';
import type { DownloadRequest, MediaInfo } from '../types';

export const BLOB_LIMIT = 16 * 1024 * 1024;
const types: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
};
const verified = new Map<string, { ext: string; size: number; expires: number }>();

function normalizeMime(raw: string | null): string {
  return raw?.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isIdentityEncoded(res: Response): boolean {
  const enc = res.headers.get('content-encoding')?.trim().toLowerCase();
  return !enc || enc === 'identity';
}

function validHeader(header: Uint8Array, ext: string): boolean {
  if (header.length < 12) return false;
  const prefix = String.fromCharCode(...header.subarray(0, 12));
  return ext === 'webm'
    ? header[0] === 26 && header[1] === 69 && header[2] === 223 && header[3] === 163
    : ext === 'mp3'
    ? prefix.startsWith('ID3') || (header[0] === 255 && (header[1] & 224) === 224)
    : ['ftyp', 'moov', 'mdat', 'free', 'wide'].includes(prefix.slice(4, 8));
}

async function hasMediaPrefix(url: string, ext: string, size: number, signal: AbortSignal): Promise<boolean> {
  const res = await fetch(url, { headers: { Range: 'bytes=0-31' }, credentials: 'omit',
    redirect: 'error', referrerPolicy: 'no-referrer', signal });
  const range = res.headers.get('content-range');
  if (!res.body || !isIdentityEncoded(res) || normalizeMime(res.headers.get('content-type')) !== types[ext] ||
      (res.status !== 200 && res.status !== 206) ||
      (res.status === 206 && range !== `bytes 0-${Math.min(31, size - 1)}/${size}`) ||
      (res.status === 200 && Number(res.headers.get('content-length')) !== size)) {
    await res.body?.cancel();
    return false;
  }
  const reader = res.body.getReader();
  const header = new Uint8Array(12);
  let count = 0;
  try {
    while (count < header.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, header.length - count);
      header.set(part, count);
      count += part.length;
    }
    return count === header.length && validHeader(header, ext);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function safeBaseName(segment: string, ext: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Keep raw path segment when percent-encoding is malformed.
  }
  return decoded.slice(0, -ext.length - 1) || 'media';
}

export async function inspectDirect(url: string, signal?: AbortSignal): Promise<MediaInfo | null> {
  const u = new URL(url);
  const canonicalUrl = u.toString();
  const ext = u.pathname.split('.').pop()?.toLowerCase() ?? '';
  if (
    u.protocol !== 'https:' ||
    !Object.prototype.hasOwnProperty.call(types, ext) ||
    u.port ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ||
    /\.(local|internal|localhost)$/i.test(u.hostname)
  ) {
    return null;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel);
  const timer = setTimeout(cancel, 2400);
  try {
    const response = await fetch(canonicalUrl, {
      method: 'HEAD',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    const size = Number(response.headers.get('content-length'));
    if (
      response.status !== 200 ||
      !isIdentityEncoded(response) ||
      normalizeMime(response.headers.get('content-type')) !== types[ext] ||
      !Number.isSafeInteger(size) ||
      size <= 0
    ) {
      return null;
    }
    if (!(await hasMediaPrefix(canonicalUrl, ext, size, controller.signal))) return null;
    const title = safeBaseName(u.pathname.split('/').pop()!, ext);
    if (verified.size >= 50) verified.delete(verified.keys().next().value!);
    verified.set(canonicalUrl, { ext, size, expires: Date.now() + 300000 });
    const kind = types[ext].startsWith('audio/') ? 'audio' : 'video';
    const info = parseYtDlpJsonToMediaInfo(canonicalUrl, {
      title,
      extractor_key: 'Direct',
      formats: [{ ext, filesize: size, vcodec: kind === 'video' ? 'unknown' : 'none',
        acodec: kind === 'audio' ? 'unknown' : undefined }],
    });
    info.direct = { kind, ext };
    const original = kind === 'audio' ? info.audioFormats[0] : info.videoFormats[0];
    Object.assign(original, { ext, filesize: size, label: 'Original', note: 'Unmodified source' });
    if (kind === 'audio') info.videoFormats = [];
    return info;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

type Picker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;

export function directOptions(req: DownloadRequest) {
  let key: string;
  try {
    key = new URL(req.url).toString();
  } catch {
    return null;
  }
  const item = verified.get(key);
  if (
    !item ||
    item.expires < Date.now() ||
    req.embedMetadata ||
    req.embedThumbnail ||
    req.embedSubtitles ||
    item.ext !== req.container ||
    !['best', 'bestaudio'].includes(req.formatId)
  ) {
    return null;
  }
  return item;
}

export async function saveDirect(
  req: DownloadRequest,
  item: NonNullable<ReturnType<typeof directOptions>>,
  signal: AbortSignal,
  progress: (n: number) => void
): Promise<'saved' | 'handoff'> {
  const name = `${sanitizeDisplayFilename(req.title)}.${item.ext}`;
  const picker = (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker;
  const stream = item.size > BLOB_LIMIT;
  if (!picker && stream) throw new Error('Browser streaming unavailable.');
  const handle = stream && picker ? await picker.call(window, { suggestedName: name }) : null;
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  const res = await fetch(req.url, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  });
  if (
    res.status !== 200 ||
    !res.body ||
    !isIdentityEncoded(res) ||
    normalizeMime(res.headers.get('content-type')) !== types[item.ext] ||
    Number(res.headers.get('content-length')) !== item.size
  ) {
    await res.body?.cancel();
    throw new Error('Source changed. Fetch the link again.');
  }
  const reader = res.body.getReader();
  let count = 0;
  const header = new Uint8Array(12);
  const chunks: BlobPart[] = [];
  let writer: FileSystemWritableFileStream | undefined;
  try {
    writer = await handle?.createWritable();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (count < header.length) {
        header.set(value.subarray(0, header.length - count), count);
        if (count + value.length >= header.length) {
          if (!validHeader(header, item.ext)) throw new Error('Invalid media header.');
        }
      }
      count += value.byteLength;
      if (count > item.size) throw new Error('Unexpected file length.');
      if (writer) await writer.write(value);
      else chunks.push(value);
      progress(count);
    }
    if (count < header.length || count !== item.size || signal.aborted) {
      throw new Error('Transfer incomplete.');
    }
    if (writer && handle) {
      await writer.close();
      if ((await handle.getFile()).size !== count) throw new Error('Saved file size mismatch.');
      return 'saved';
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(chunks, { type: types[item.ext] }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return 'handoff';
  } catch (err) {
    await reader.cancel().catch(() => {});
    await writer?.abort().catch(() => {});
    throw err;
  }
}
