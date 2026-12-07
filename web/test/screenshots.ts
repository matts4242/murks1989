// Screenshots of the web client in headless Chrome (MRK-46): two players in their seats.
//   npm run build && npm start &   then   CHROME=/usr/bin/google-chrome npm run shots
// Writes test/shots/*.png. Also a smoke test: fails if a page throws or the map never draws.

import puppeteer, { type Page } from 'puppeteer-core';
import { mkdirSync } from 'node:fs';

const BASE = process.env.BASE ?? 'http://localhost:8089';
const CHROME = process.env.CHROME ?? '/usr/bin/google-chrome';
const OUT = new URL('./shots/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--window-size=1600,900'],
});
const errors: string[] = [];

async function open(query: string, phone = false): Promise<Page> {
  const page = await browser.newPage();
  await page.setViewport(phone ? { width: 390, height: 844, isMobile: true, hasTouch: true } : { width: 1600, height: 900 });
  // tsx keeps function names with a __name helper that the page does not have.
  await page.evaluateOnNewDocument('globalThis.__name = (f) => f;');
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${BASE}/?${query}`);
  await page.waitForFunction(() => document.getElementById('overlay')?.classList.contains('hidden'), { timeout: 60000 });
  await settle(page);
  return page;
}

// Waits until the terrain tiles are all drawn.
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
  await new Promise((r) => setTimeout(r, 300));
}

async function zoom(page: Page, pp: number, at?: [number, number]): Promise<void> {
  const t = Date.now();
  await page.bringToFront();
  await page.evaluate((pp, at) => {
    const m = (window as any).murks;
    m.renderer.setPxPerHex(pp);
    if (at) m.renderer.centerOn(at[0], at[1]);
    m.dirty = true;
  }, pp, at ?? null);
  await settle(page);
  console.log(`zoom ${pp} px/hex drawn in ${Date.now() - t} ms`);
}

const company = await open('seat=0&name=Anna');
await company.screenshot({ path: OUT + '01_company_start.png' });

// A move order: select the first tank platoon, right-click 6 hexes east of it.
const order = await company.evaluate(() => {
  const m = (window as any).murks;
  const tank = m.view.units.find((u: any) => u.own && u.type === 1);
  m.selected = tank.id;
  m.dirty = true;
  const r = m.renderer;
  const hexX = (c: number, row: number) => 500 * (c + 0.5 * (row & 1)) + 250;
  const hexY = (row: number) => (500 / Math.sqrt(3)) * 1.5 * row + 500 / Math.sqrt(3);
  return { id: tank.id, name: tank.name, x: r.toScreenX(hexX(tank.col + 6, tank.row)), y: r.toScreenY(hexY(tank.row)) };
});
await company.mouse.click(order.x, order.y, { button: 'right' });
await new Promise((r) => setTimeout(r, 800));
await company.screenshot({ path: OUT + '02_company_order.png' });

// The opposing force plays on a phone (MRK-51: the mobile layout in server mode too).
const hostile = await open('seat=1&name=Boris', true);
await hostile.screenshot({ path: OUT + '03_opposing_force.png' });

// Run the clock: 30 game minutes per second for a few seconds.
await company.bringToFront();
await company.keyboard.press('3');
await new Promise((r) => setTimeout(r, 4000));
await company.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 600));
await company.screenshot({ path: OUT + '04_company_after_move.png' });

await zoom(company, 4);
await company.screenshot({ path: OUT + '05_region.png' });
await zoom(company, 1);
await company.screenshot({ path: OUT + '06_whole_map.png' });
await zoom(company, 40);
await company.screenshot({ path: OUT + '07_close.png' });

const stats = await company.evaluate(() => {
  const m = (window as any).murks;
  return { clock: m.view.clock, own: m.view.units.filter((u: any) => u.own).length, seen: m.view.units.filter((u: any) => !u.own).length };
});
const hostileStats = await hostile.evaluate(() => {
  const m = (window as any).murks;
  return { own: m.view.units.filter((u: any) => u.own).length, seen: m.view.units.filter((u: any) => !u.own).length };
});
console.log('order', order.name, '| company', stats, '| opposing force', hostileStats);
await browser.close();
if (errors.length) {
  console.error('page errors:\n' + errors.join('\n'));
  process.exit(1);
}
console.log('screenshots in', OUT);
