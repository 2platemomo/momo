import { afterEach, expect, it, vi } from 'vitest';
import { inspectUrl } from '../src/lib/api';
import { BLOB_LIMIT, directOptions, inspectDirect, saveDirect } from '../src/lib/direct';
import { isActiveStatus, statusLabel } from '../src/lib/format';
import type { DownloadRequest } from '../src/types';

const url = 'https://example.org/source.mp4';
const req: DownloadRequest = {url,title:'clip',platform:'Direct',kind:'video',container:'mp4',formatId:'best',
  embedMetadata:false,embedSubtitles:false,embedThumbnail:false};
const item = {size:16,ext:'mp4',expires:Date.now()+10000};
const media = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]);
afterEach(()=>vi.unstubAllGlobals());

it('inspects original files without a backend and keeps conversion opt-in',async()=>{
  vi.stubGlobal('window',{localStorage:{getItem:()=>null}});
  const fetcher=vi.fn(async (_url: string, options: RequestInit)=>new Response(options.method === 'HEAD' ? null : media,
    {headers:{'Content-Type':'video/mp4','Content-Length':'16'}}));
  vi.stubGlobal('fetch',fetcher);
  expect((await inspectUrl(url)).direct).toEqual({kind:'video',ext:'mp4'});
  await inspectUrl(url);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(directOptions(req)?.size).toBe(16);
  expect(directOptions({...req,embedMetadata:true})).toBeNull();
  expect(directOptions({...req,container:'webm'})).toBeNull();
});

it.each(['0000ftyp0000','<html>bad</html>'])('rejects incomplete or invalid data %s',async body=>{
  const picker=vi.fn();
  vi.stubGlobal('window',{showSaveFilePicker:picker});
  vi.stubGlobal('fetch',async()=>new Response(body,{headers:{'Content-Type':'video/mp4','Content-Length':'16'}}));
  await expect(saveDirect(req,item,new AbortController().signal,()=>{})).rejects.toThrow(/incomplete|header/);
  expect(picker).not.toHaveBeenCalled();
});

it('never buffers oversized files without streaming support',async()=>{
  vi.stubGlobal('window',{});
  const fetcher=vi.fn();
  vi.stubGlobal('fetch',fetcher);
  await expect(saveDirect(req,{...item,size:BLOB_LIMIT+1},new AbortController().signal,()=>{})).rejects.toThrow(/streaming/);
  expect(fetcher).not.toHaveBeenCalled();
});

it('keeps browser handoff distinct from verified completion', () => {
  expect(statusLabel('handedOff')).toBe('Sent to browser');
  expect(isActiveStatus('handedOff')).toBe(false);
});

it('handles malformed percent-encoding, MIME casing, canonical URLs, and rejects gzip lengths', async () => {
  vi.stubGlobal('window', { localStorage: { getItem: () => null } });
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(null, {
        headers: { 'Content-Type': 'video/mp4', 'Content-Length': '16', 'Content-Encoding': 'gzip' },
      })
  );
  expect(await inspectDirect('https://MEDIA.example.org:443/gzip.mp4')).toBeNull();

  vi.stubGlobal(
    'fetch',
    async (_url: string, options: RequestInit) => new Response(options.method === 'HEAD' ? null : media,
      { headers: { 'Content-Type': 'VIDEO/MP4; charset=binary', 'Content-Length': '16' } })
  );
  const info = await inspectDirect('https://MEDIA.example.org:443/100%.mp4');
  expect(info?.url).toBe('https://media.example.org/100%.mp4');
  expect(info?.title).toBe('100%');
  expect(directOptions({ ...req, url: 'https://media.example.org/100%.mp4' })?.size).toBe(16);
});

it('falls back when a direct URL serves a disguised manifest', async () => {
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => new Response(
    options.method === 'HEAD' ? null : '#EXTM3U\n#EXT-X-ENDLIST',
    { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '16' } }
  ));
  expect(await inspectDirect('https://media.example.org/disguised.mp4')).toBeNull();
});
