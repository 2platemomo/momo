import { parseYtDlpJsonToMediaInfo } from './mobile';
import { sanitizeDisplayFilename } from './security';
import type { DownloadRequest, MediaInfo } from '../types';

const types: Record<string,string> = { mp4:'video/mp4', webm:'video/webm', mp3:'audio/mpeg', m4a:'audio/mp4' };
const verified = new Map<string,{ ext:string; size:number; expires:number }>();

export async function inspectDirect(url:string, signal?:AbortSignal):Promise<MediaInfo|null> {
  const u = new URL(url);
  const ext = u.pathname.split('.').pop()?.toLowerCase() ?? '';
  if (u.protocol !== 'https:' || !Object.prototype.hasOwnProperty.call(types,ext) || u.port ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /\.(local|internal|localhost)$/i.test(u.hostname)) return null;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort',cancel);
  const timer = setTimeout(cancel, 2400);
  try {
    const response = await fetch(url, {method:'HEAD', credentials:'omit', redirect:'error',
      referrerPolicy:'no-referrer', signal:controller.signal});
    const size = Number(response.headers.get('content-length'));
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== types[ext] ||
        !Number.isSafeInteger(size) || size <= 0) return null;
    const title = decodeURIComponent(u.pathname.split('/').pop()!).slice(0,-ext.length-1);
    if (verified.size >= 50) verified.delete(verified.keys().next().value!);
    verified.set(url,{ext,size,expires:Date.now()+300000});
    const info = parseYtDlpJsonToMediaInfo(url,{title, extractor_key:'Direct',formats:[{ext,filesize:size}]});
    info.videoFormats[0].filesize = size;
    return info;
  } catch { return null; }
  finally { clearTimeout(timer); signal?.removeEventListener('abort',cancel); }
}

type Picker = (options:{suggestedName:string})=>Promise<FileSystemFileHandle>;
export function directOptions(req:DownloadRequest) {
  const item = verified.get(req.url);
  if (!item || item.expires<Date.now() || req.embedMetadata || req.embedThumbnail || req.embedSubtitles ||
      item.ext!==req.container || !['best','bestaudio'].includes(req.formatId)) return null;
  return item;
}

export async function saveDirect(req:DownloadRequest, item:NonNullable<ReturnType<typeof directOptions>>,
  signal:AbortSignal, progress:(n:number)=>void):Promise<'saved'|'handoff'> {
  const name = sanitizeDisplayFilename(req.title)+'.'+item.ext;
  const picker = (window as Window & {showSaveFilePicker?:Picker}).showSaveFilePicker;
  if (!picker && item.size > 16*1024*1024) throw new Error("Browser streaming unavailable.");
  const handle = picker ? await picker.call(window,{suggestedName:name}) : null;
  const res = await fetch(req.url,{signal,credentials:'omit',redirect:'error',referrerPolicy:'no-referrer'});
  if (res.status!==200 || !res.body || res.headers.get('content-type')?.split(';')[0]!==types[item.ext] ||
      Number(res.headers.get('content-length'))!==item.size) {
    await res.body?.cancel();
    throw new Error('Source changed. Fetch the link again.');
  }
  const reader = res.body.getReader();
  let count=0;
  const chunks:BlobPart[]=[];
  let writer:FileSystemWritableFileStream|undefined;
  try {
    writer=await handle?.createWritable();
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      count+=value.byteLength;
      if (count>item.size) throw new Error('Unexpected file length.');
      if (writer) await writer.write(value);
      else chunks.push(value);
      progress(count);
    }
    if (count!==item.size || signal.aborted) throw new Error('Transfer incomplete.');
    if (writer && handle) {
      await writer.close();
      if ((await handle.getFile()).size!==count) throw new Error('Saved file size mismatch.');
      return 'saved';
    }
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob(chunks,{type:types[item.ext]}));
    a.download=name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(()=>URL.revokeObjectURL(a.href),60000);
    return 'handoff';
  } catch (err) {
    await reader.cancel().catch(()=>{});
    await writer?.abort().catch(()=>{});
    throw err;
  }
}
