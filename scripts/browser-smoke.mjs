// Local end-to-end test using a generated video and Chrome DevTools Protocol.
// Set CHROME_PATH, OPENSSL_PATH and FFMPEG_PATH to installed executables.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = path.join(root, '.cache');
fs.mkdirSync(cache, { recursive: true });
const temp = fs.mkdtempSync(path.join(cache, 'momo-browser-test-'));
const children = [];
let server;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const wait = async (fn, description, interval = 200) => {
  for (let i = 0; i < Math.ceil(30000 / interval); i++) {
    try { const value = await fn(); if (value) return value; } catch { /* retry startup */ }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${description}`);
};
const start = (exe, args) => {
  const child = spawn(exe, args, { cwd: root, stdio: 'ignore', windowsHide: true });
  children.push(child);
  return child;
};
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const freePort = () => new Promise((resolve, reject) => {
  const socket = net.createServer();
  socket.once('error', reject);
  socket.listen(0, '127.0.0.1', () => {
    const port = socket.address().port;
    socket.close(() => resolve(port));
  });
});

try {
  for (const key of ['CHROME_PATH', 'OPENSSL_PATH', 'FFMPEG_PATH']) {
    if (!process.env[key] || !fs.existsSync(process.env[key])) throw new Error(`Set ${key}`);
  }
  const video = path.join(temp, 'clip.mp4');
  execFileSync(process.env.FFMPEG_PATH, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=640x360:rate=30', '-t', '5', '-c:v', 'mpeg4', '-q:v', '2', '-movflags', '+faststart', video]);
  execFileSync(process.env.OPENSSL_PATH, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=momo-fixture.test', '-keyout', path.join(temp, 'key.pem'), '-out', path.join(temp, 'cert.pem')], { stdio: 'ignore' });
  const bytes = fs.readFileSync(video);
  server = https.createServer({ key: fs.readFileSync(path.join(temp, 'key.pem')),
    cert: fs.readFileSync(path.join(temp, 'cert.pem')) }, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': bytes.length,
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true' });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const fixturePort = server.address().port;
  const vitePort = await freePort();
  const site = `http://127.0.0.1:${vitePort}`;
  start(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(vitePort), '--strictPort']);
  await wait(async () => (await fetch(site)).ok, 'Vite');
  const profile = path.join(temp, 'profile');
  start(process.env.CHROME_PATH, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--ignore-certificate-errors', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--host-resolver-rules=MAP momo-fixture.test 127.0.0.1:${fixturePort}`, site]);
  const activePort = path.join(profile, 'DevToolsActivePort');
  await wait(() => fs.existsSync(activePort), 'Chrome');
  const port = Number(fs.readFileSync(activePort, 'utf8').split('\n')[0]);
  const page = await wait(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
    .find(p => p.type === 'page' && p.url.startsWith(site)), 'MOMO page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.text);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push(msg.params.entry.text);
    if (!pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const next = ++id; pending.set(next, { resolve, reject }); ws.send(JSON.stringify({ id: next, method, params }));
  });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true })).result.value;
  await send('Runtime.enable');
  await send('Log.enable');
  if (process.argv.includes('--mobile')) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true
    });
  }
  const downloads = path.join(temp, 'downloads');
  fs.mkdirSync(downloads);
  await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  try {
    await wait(() => evaluate(`!!document.querySelector('#momo-url-input')`), 'input');
  } catch (error) {
    console.error('Page diagnostics', await evaluate('document.body.innerText.slice(0, 500)'), errors.slice(-5));
    throw error;
  }
  const started = performance.now();
  await evaluate(`(() => { const el = document.querySelector('#momo-url-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'https://momo-fixture.test/clip.mp4');
    el.dispatchEvent(new Event('input', { bubbles: true })); el.form.requestSubmit(); })()`);
  await wait(() => evaluate(`document.body.innerText.includes('Original files save directly')`), 'inspection');
  const inspectedMs = Math.round(performance.now() - started);
  const downloadStarted = performance.now();
  const clicked = await evaluate(`(() => { const b = [...document.querySelectorAll('button[type=button]')]
    .find(x => x.innerText.trim() === 'Download now'); if (!b) return false; b.click(); return true; })()`);
  if (!clicked) throw new Error('Download button missing');
  const saved = await wait(() => {
    const file = fs.readdirSync(downloads).find(name => name.endsWith('.mp4'));
    return file && path.join(downloads, file);
  }, 'saved video', 25);
  const downloadMs = performance.now() - downloadStarted;
  if (digest(saved) !== digest(video)) throw new Error('Saved video differs from source');
  execFileSync(process.env.FFMPEG_PATH, ['-v', 'error', '-i', saved, '-f', 'null', '-'], { stdio: 'ignore' });
  const elapsedMs = Math.round(performance.now() - started);
  const report = { result: 'passed', viewport: process.argv.includes('--mobile') ? 'mobile-emulated' : 'desktop',
    bytes: bytes.length, inspectedMs, downloadMs: Math.round(downloadMs),
    effectiveMBps: +(bytes.length / 1e6 / (downloadMs / 1000)).toFixed(2), elapsedMs, sha256: digest(saved) };
  const outputIndex = process.argv.indexOf('--output');
  if (outputIndex >= 0 && process.argv[outputIndex + 1]) fs.writeFileSync(process.argv[outputIndex + 1], JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  ws.close();
} finally {
  for (const child of children) child.kill();
  server?.close();
  // Only remove the unique temporary directory created by this process.
  if (path.dirname(temp) === cache && path.basename(temp).startsWith('momo-browser-test-')) {
    await sleep(500);
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* Windows may still hold Chrome files */ }
  }
}
