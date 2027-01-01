// Optional browser smoke test. Install Playwright separately and set PLAYWRIGHT_MODULE if needed.
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
const base = process.env.MOMO_WEB_URL || 'http://127.0.0.1:5174/';
await mkdir('docs/screenshots', { recursive: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const cspErrors = [];
  page.on("console", msg => { if (msg.type() === "error" && /content security policy|violates.*directive/i.test(msg.text())) cspErrors.push(msg.text()); });
  let inspections = 0;
  let downloads = 0;
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization' };
  await page.route('**/api/inspect', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    inspections++;
    return route.fulfill({ headers, json: { json: { id: 'fixture', title: 'Generated test video',
      extractor_key: 'Fixture', formats: [{ format_id: '1', ext: 'mp4', height: 720,
        vcodec: 'avc1', acodec: 'mp4a' }] } } });
  });
  await page.route('**/api/downloads', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    downloads++;
    return route.fulfill({ headers, json: { id: '00000000-0000-0000-0000-000000000001' } });
  });
  await page.route('**/health', route => route.fulfill({ headers, json: { status: 'ok', version: '2.0.0', ytDlpVersion: 'fixture', ffmpegAvailable: true } }));
  await page.goto(base, { waitUntil: 'networkidle' });
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'obsidian');
  await page.screenshot({ path: 'docs/screenshots/web-desktop.png', fullPage: true });
  await page.locator('#momo-url-input').evaluate(input => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://example.com/watch/fixture');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.getByRole('button', { name: 'Download now' }).waitFor();
  assert.equal(inspections, 1);
  assert.equal(downloads, 0, 'Paste must never start a download');
  await page.getByRole('button', { name: 'Download now' }).click();
  await page.waitForFunction(() => document.body.textContent.includes('Added to queue'));
  assert.equal(downloads, 1);
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'Activity', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  assert.deepEqual(cspErrors, [], "Unexpected CSP errors");
  await context.close();
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const mobilePage = await mobile.newPage();
  await mobilePage.goto(base, { waitUntil: 'networkidle' });
  assert.equal(await mobilePage.locator('html').getAttribute('data-theme'), 'obsidian');
  await mobilePage.screenshot({ path: 'docs/screenshots/web-mobile.png', fullPage: true });
  await mobile.close();
  console.log('Browser smoke passed. Inspection and download initiation used intercepted fixtures.');
} finally {
  await browser.close();
}
