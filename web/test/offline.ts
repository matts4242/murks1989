// The installable app (MRK-51): the spiralnet.io build's manifest and service worker. Serves
// client/dist-site from a plain file server, loads it in headless Chrome, waits for the service
// worker to keep every file, then goes offline and reloads: the game must still start.
//   npm run build:site && CHROME=/usr/bin/google-chrome npx tsx test/offline.ts

import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const DIST = fileURLToPath(new URL('../client/dist-site/', import.meta.url));
const PORT = 18900 + Math.floor(Math.random() * 90);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

const files = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: DIST, stdio: 'ignore' });
await sleep(800);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument('globalThis.__name = (f) => f;');
  await page.setRequestInterception(true);
  page.on('request', (r) => (r.url().startsWith('https://stats.spiralnet.io/') ? r.respond({ status: 200, contentType: 'text/javascript', body: '' }) : r.continue()));
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  const url = `http://127.0.0.1:${PORT}/`;
  await page.goto(url);

  const manifest = await page.evaluate(async () => {
    const link = document.querySelector('link[rel=manifest]') as HTMLLinkElement | null;
    if (!link) return null;
    return (await fetch(link.href)).json();
  });
  check(!!manifest && manifest.display === 'fullscreen' && manifest.icons?.length >= 3, `web manifest: ${manifest?.name}, ${manifest?.display}, ${manifest?.icons?.length} icons`);
  const icons = await page.evaluate(async (list: { src: string }[]) => Promise.all(list.map(async (i) => (await fetch(i.src)).ok)), manifest?.icons ?? []);
  check(icons.length > 0 && icons.every(Boolean), 'every icon loads');

  await page.waitForFunction(() => navigator.serviceWorker?.controller !== undefined && navigator.serviceWorker.ready, { timeout: 30000 });
  await page.evaluate(() => navigator.serviceWorker.ready);
  const cached = await page.waitForFunction(async () => {
    const keys = await caches.keys();
    const k = keys.find((k) => k.startsWith('murks-'));
    if (!k) return null;
    const reqs = await (await caches.open(k)).keys();
    const names = reqs.map((r) => r.url.split('/').pop()!);
    return names.some((n) => n.startsWith('murks.wasm?v=')) && names.some((n) => n.startsWith('poland_1989.murkz?v=')) ? names : null;
  }, { timeout: 60000, polling: 500 });
  const names = (await cached.jsonValue()) as string[];
  check(names.length >= 10, `the service worker keeps ${names.length} files, the simulation and the map among them`);

  // Offline: the page, the simulation and the map all come from the cache.
  await page.setOfflineMode(true);
  await page.reload();
  await page.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  check(true, 'offline, the game still loads and offers the contract');
  await page.tap('#start');
  await page.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  check(await page.evaluate(() => (window as any).murks.view.units.filter((u: any) => u.own).length) === 12, 'and the contract starts offline');
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await browser.close();
  files.kill();
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
