// The single-player alpha (MRK-50) played in headless Chrome from plain static files:
// title, start, select and order with the mouse, the clock, a contract to its end, and a
// phone with touch (tap to select, press and hold to move, the folded panels).
//   npm run build:alpha && CHROME=/usr/bin/google-chrome npm run test:alpha
// Writes test/shots/alpha_*.png. DIST=client/dist-site tests the spiralnet.io build instead
// (SHOTS=site_ names its screenshots).

import puppeteer, { type Page } from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const PORT = 18500 + Math.floor(Math.random() * 400);
const OUT = fileURLToPath(new URL('./shots/', import.meta.url));
const DIST = process.env.DIST ?? fileURLToPath(new URL('../client/dist-alpha/', import.meta.url));
const PREFIX = process.env.SHOTS ?? 'alpha_';
mkdirSync(OUT, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

// Any plain file server will do: the alpha needs nothing from it but the files.
const files = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: DIST, stdio: 'ignore' });
await sleep(800);
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
const errors: string[] = [];

async function open(viewport: { width: number; height: number; isMobile?: boolean; hasTouch?: boolean }): Promise<Page> {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument('globalThis.__name = (f) => f;');
  // The spiralnet build loads the site's Matomo; answer it with nothing here.
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    if (r.url().startsWith('https://stats.spiralnet.io/')) r.respond({ status: 200, contentType: 'text/javascript', body: '' });
    else r.continue();
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  // Failed files are checked by response, so a missing .murkz (hosts that only have the
  // JSON copy, where the page falls back) is not an error.
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text()); });
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/poland_1989.murkz')) errors.push(`${r.status()} ${r.url()}`); });
  await page.setViewport({ deviceScaleFactor: 1, ...viewport });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  return page;
}
async function settle(page: Page): Promise<void> {
  // Ask for a frame, then wait for it and for every terrain tile.
  const from = await page.evaluate(() => {
    const m = (window as any).murks;
    m.dirty = true;
    return m.renderer?.frame ?? 0;
  });
  await page.waitForFunction((from) => {
    const m = (window as any).murks;
    return m.renderer && m.renderer.frame > from && !m.renderer.busy();
  }, { timeout: 60000 }, from);
  await sleep(250);
}
// Screen position of one of our units by type.
async function unitPos(page: Page, type: number): Promise<{ id: number; x: number; y: number; name: string }> {
  return page.evaluate((type) => {
    const m = (window as any).murks;
    const u = m.view.units.find((u: any) => u.own && u.type === type);
    const r = m.renderer;
    const x = 500 * (u.col + 0.5 * (u.row & 1)) + 250, y = (500 / Math.sqrt(3)) * (1.5 * u.row + 1);
    return { id: u.id, name: u.name, x: r.toScreenX(x), y: r.toScreenY(y) };
  }, type);
}
const view = (page: Page) => page.evaluate(() => (window as any).murks.view);

try {
  // ---- desktop ----
  const t0 = Date.now();
  const page = await open({ width: 1600, height: 900 });
  await page.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  const via = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => n!.startsWith('poland_1989')).join(', '));
  check(true, `loaded from static files in ${Date.now() - t0} ms (map: ${via})`);
  await page.screenshot({ path: OUT + PREFIX + '01_title.png' });
  await page.click('#start');
  await page.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  await settle(page);
  const v0 = await view(page);
  check(v0.units.filter((u: any) => u.own).length === 12 && v0.clock.endsWith('06:00'), `the contract starts paused at ${v0.clock} with the 12 platoons`);
  await page.screenshot({ path: OUT + PREFIX + '02_start.png' });

  // Select the first tank platoon with the mouse, then right-click 6 hexes east.
  const tank = await unitPos(page, 1);
  await page.mouse.click(tank.x, tank.y);
  check(await page.evaluate(() => (window as any).murks.selected) === tank.id, `left-click selects ${tank.name}`);
  const hexW = await page.evaluate(() => (window as any).murks.renderer.pxPerHex());
  await page.mouse.click(tank.x + 6 * hexW, tank.y, { button: 'right' });
  await sleep(500);
  const ordered = (await view(page)).units.find((u: any) => u.id === tank.id);
  check(ordered.order_in > 0, `right-click sends the order; it arrives in ${ordered.order_in} min`);
  await settle(page);
  await page.screenshot({ path: OUT + PREFIX + '03_order.png' });

  // The clock in the page: 30 game minutes a second.
  const tStart = (await view(page)).time;
  await page.keyboard.press('3');
  const wall = Date.now();
  await sleep(3000);
  await page.keyboard.press(' ');
  await sleep(300);
  const v1 = await view(page);
  const secs = (Date.now() - wall) / 1000;
  check(Math.abs(v1.time - tStart - secs * 30) <= 20, `clock ran ${v1.time - tStart} game minutes in ${secs.toFixed(1)} s at 30 min/s`);
  const moved = v1.units.find((u: any) => u.id === tank.id);
  check(moved.col !== tank.x && (moved.moving || moved.col > ordered.col), `${tank.name} under way or arrived (hex ${moved.col},${moved.row})`);
  await settle(page);
  await page.screenshot({ path: OUT + PREFIX + '04_moving.png' });

  // Fast-forward the simulation to the end of the contract, then let the clock tick once.
  const end = await page.evaluate(async () => {
    const m = (window as any).murks;
    const sim = m.game.room.sim;
    for (let i = 0; i < 12 && sim.view(0).outcome === 0; i++) sim.tick(720);
    return sim.view(0).clock;
  });
  await page.keyboard.press('1');
  await page.waitForFunction(() => !document.getElementById('outcome')!.classList.contains('hidden'), { timeout: 20000 });
  const outcome = await page.evaluate(() => ({ title: document.querySelector('#overlay h1')!.textContent, text: document.getElementById('outcome-text')!.textContent, speed: (window as any).murks.speed }));
  check(!!outcome.text, `contract ended ${end}: ${outcome.title}: ${outcome.text}`);
  await sleep(300);
  check(await page.evaluate(() => (window as any).murks.speed) === 0, 'the clock stops at the end');
  await page.screenshot({ path: OUT + PREFIX + '05_outcome.png' });
  await page.close();

  // ---- phone with touch ----
  const phone = await open({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await phone.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  await phone.screenshot({ path: OUT + PREFIX + '06_phone_title.png' });
  await phone.tap('#start');
  await phone.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  await settle(phone);
  const ptank = await unitPos(phone, 1);
  await phone.touchscreen.tap(ptank.x, ptank.y);
  await sleep(200);
  check(await phone.evaluate(() => (window as any).murks.selected) === ptank.id, `tap selects ${ptank.name}`);
  const pw = await phone.evaluate(() => (window as any).murks.renderer.pxPerHex());
  // Hold a point a few hexes away that is still on the phone's screen.
  const hx = Math.min(350, Math.max(40, ptank.x - 3 * pw)), hy = Math.min(500, Math.max(120, ptank.y - 3 * pw));
  await phone.touchscreen.touchStart(hx, hy);
  await sleep(700);
  await phone.touchscreen.touchEnd();
  await sleep(400);
  const pu = (await view(phone)).units.find((u: any) => u.id === ptank.id);
  const reports = await phone.evaluate(() => [...document.querySelectorAll('#report-list li')].slice(0, 3).map((li) => li.textContent).join(' | '));
  check(pu.order_in > 0, `press and hold sends the order (arrives in ${pu.order_in} min; reports: ${reports})`);
  check(await phone.evaluate(() => (window as any).murks.selected) === ptank.id, 'the unit stays selected after the order');
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '07_phone_order.png' });
  await phone.tap('#btn-units');
  await sleep(300);
  check(await phone.evaluate(() => document.getElementById('units')!.classList.contains('open')), 'the Units button opens the unit list');
  await phone.screenshot({ path: OUT + PREFIX + '08_phone_units.png' });
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await browser.close();
  files.kill();
}
if (errors.length) {
  console.error('page errors:\n' + errors.join('\n'));
  failures++;
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
