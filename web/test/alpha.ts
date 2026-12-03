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
  page.on('response', (r) => { if (r.status() >= 400 && !/\/poland_1989\.murkz(\?|$)/.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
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
  await page.click('#btn-company');
  await page.waitForFunction(() => /Cash/.test(document.getElementById('company-body')!.textContent ?? ''), { timeout: 8000 });
  check(true, 'desktop: Company opens the company panel with the stores');
  await page.screenshot({ path: OUT + PREFIX + '02b_company.png' });
  await page.click('#company-close');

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

  // ---- phone with touch, portrait (MRK-51: tap a unit, tap the map, pick a mode, Send) ----
  const phone = await open({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await phone.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  await phone.screenshot({ path: OUT + PREFIX + '06_phone_title.png' });
  await phone.tap('#start');
  await phone.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  check(await phone.evaluate(() => document.body.classList.contains('mobile') && !!document.getElementById('m-dock')), 'a phone gets the mobile layout');
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '07_phone_start.png' });
  const ptank = await unitPos(phone, 1);
  await phone.touchscreen.tap(ptank.x, ptank.y);
  await sleep(250);
  const psel = await phone.evaluate(() => { const m = (window as any).murks; return { sel: m.selected, team: m.team }; });
  check(psel.sel === ptank.id, `tap selects ${ptank.name}${psel.team ? ' and its team' : ''}`);
  check(await phone.evaluate(() => !document.getElementById('m-card')!.classList.contains('hidden')), 'the card shows the selection');
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '08_phone_selected.png' });
  // Tap a place a few hexes north-west, still above the card.
  const pw = await phone.evaluate(() => (window as any).murks.renderer.pxPerHex());
  const tx = Math.min(330, Math.max(60, ptank.x - 3 * pw)), ty = Math.max(130, Math.min(380, ptank.y - 4 * pw));
  await phone.touchscreen.tap(tx, ty);
  await sleep(250);
  check(await phone.evaluate(() => !!(window as any).murks.pending && !!document.querySelector('#m-card [data-act=send]')), 'tapping the map offers the move with Send');
  await phone.tap('#m-card [data-mode="2"]');
  await sleep(150);
  check(await phone.evaluate(() => (window as any).murks.pending?.mode) === 2, 'Careful picked');
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '09_phone_send.png' });
  check((await view(phone)).units.every((u: any) => u.order_in === undefined), 'nothing is sent before Send');
  await phone.tap('#m-card [data-act=send]');
  await sleep(500);
  const orderTo = await phone.evaluate(() => { const m = (window as any).murks; const t = m.view.teams.find((t: any) => t.leader === m.selected || t.members.includes(m.selected)); return m.team && t ? t.leader : m.selected; });
  const pu = (await view(phone)).units.find((u: any) => u.id === orderTo);
  check(pu.order_in > 0 && pu.order_in !== undefined, `Send gives the order (arrives in ${pu.order_in} min)`);
  check(await phone.evaluate(() => !!document.querySelector('.m-toast')), 'a toast confirms it');
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '10_phone_sent.png' });

  // Follow in formation: with the tank selected, tap a mech, Follow.
  const pmech = await phone.evaluate(() => {
    const m = (window as any).murks;
    const team = m.view.teams.find((t: any) => t.leader === m.selected || t.members.includes(m.selected));
    const inTeam = new Set(team ? [team.leader, ...team.members] : [m.selected]);
    const u = m.view.units.find((u: any) => u.own && u.type === 2 && !inTeam.has(u.id));
    const r = m.renderer;
    return { id: u.id, name: u.name, x: r.toScreenX(500 * (u.col + 0.5 * (u.row & 1)) + 250), y: r.toScreenY((500 / Math.sqrt(3)) * (1.5 * u.row + 1)) };
  });
  if (pmech.y > 560 || pmech.y < 80 || pmech.x < 10 || pmech.x > 380) {
    await phone.evaluate((id: number) => { const m = (window as any).murks; const u = m.view.units.find((u: any) => u.id === id); m.renderer.centerOn(u.col, u.row - 3); m.dirty = true; }, pmech.id);
    await settle(phone);
  }
  const pm = await unitPos(phone, 2);
  const target = pm.id === pmech.id ? pm : pmech;
  await phone.touchscreen.tap(target.x, target.y);
  await sleep(250);
  const offered = await phone.evaluate(() => (window as any).murks.followTarget);
  check(offered === target.id && await phone.evaluate(() => !!document.querySelector('#m-card [data-act=follow]')), `tapping ${target.name} offers Follow`);
  await settle(phone);
  await phone.screenshot({ path: OUT + PREFIX + '11_phone_follow.png' });
  await phone.tap('#m-card [data-act=follow]');
  await sleep(500);
  const joined = await phone.evaluate((tid: number) => { const m = (window as any).murks; const t = m.view.teams.find((t: any) => t.leader === tid || t.members.includes(tid)); return t ? [t.leader, ...t.members].length : 0; }, target.id);
  check(joined >= 2, `Follow puts the selection into ${target.name}'s team (${joined} platoons)`);

  // The unit sheet.
  await phone.tap('#m-dock [data-act=units]');
  await sleep(300);
  check(await phone.evaluate(() => !document.getElementById('m-sheet')!.classList.contains('hidden') && document.querySelectorAll('#m-sheet .m-unit').length >= 8), 'Units opens the unit sheet, grouped by team');
  await phone.screenshot({ path: OUT + PREFIX + '12_phone_units.png' });
  await phone.tap('#m-sheet-close');

  // Orders and details (MRK-52): pick a mech from the unit sheet, dismount it, change its fire
  // orders, read its details.
  await phone.tap('#m-dock [data-act=units]');
  await sleep(250);
  const mechRow = await phone.evaluate(() => {
    const m = (window as any).murks;
    const mech = m.view.units.find((u: any) => u.own && u.type === 2 && !u.order_in);
    return mech ? mech.id : -1;
  });
  await phone.tap(`#m-sheet [data-unit="${mechRow}"]`);
  await sleep(300);
  await phone.tap('#m-card [data-act=orders]');
  await phone.waitForFunction(() => !!document.querySelector('#m-sheet .o-grid'), { timeout: 5000 });
  check(await phone.evaluate(() => [...document.querySelectorAll('#m-sheet .o-btn b')].map((b) => b.textContent).join(',')).then((t) => t.includes('Fall back') && t.includes('Dismount')), 'the orders sheet offers Fall back, Dismount and the rest');
  await settle(phone);
  await sleep(300);
  await phone.screenshot({ path: OUT + PREFIX + '14_phone_orders.png' });
  await phone.tap('#m-sheet [data-cmd="9"][data-arg="2"]'); // fire: hold fire
  await phone.waitForFunction(() => !!document.querySelector('#m-sheet .o-seg-label em'), { timeout: 5000 });
  check(true, 'hold fire is on its way (shown in the sheet)');
  await phone.tap('#m-sheet [data-cmd="4"]'); // dismount
  await sleep(400);
  const toastText = await phone.evaluate(() => [...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join(' | '));
  check(/Dismount: arrives in \d+ min/.test(toastText), `dismount ordered (${toastText.split(' | ')[0]})`);
  await phone.tap('#m-card [data-act=details]');
  await phone.waitForFunction(() => document.querySelector('#m-sheet .d-t') !== null, { timeout: 5000 });
  const det = await phone.evaluate(() => document.getElementById('m-sheet-body')!.textContent!);
  check(det.includes('Time to engage') && det.includes('Orders take'), 'the details sheet shows engagement time and command');
  await sleep(400);
  await phone.screenshot({ path: OUT + PREFIX + '15_phone_details.png' });
  await phone.tap('#m-sheet-close');
  await phone.tap('#m-play');
  await sleep(1500);
  check(await phone.evaluate(() => (window as any).murks.speed) > 0, 'play starts the clock');
  await phone.tap('#m-play');
  await sleep(300);
  await phone.close();

  // ---- phone, landscape ----
  const land = await open({ width: 844, height: 390, isMobile: true, hasTouch: true });
  await land.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  await land.tap('#start');
  await land.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  await settle(land);
  const ltank = await unitPos(land, 1);
  await land.touchscreen.tap(ltank.x, ltank.y);
  await sleep(250);
  // Tap open map between the rail and the card.
  const cardLeft = await land.evaluate(() => document.getElementById('m-card')!.getBoundingClientRect().left);
  const lsel = await unitPos(land, 1);
  check(lsel.x < cardLeft - 10, `landscape: the selected tank is kept clear of the card (x ${Math.round(lsel.x)} < ${Math.round(cardLeft)})`);
  await land.touchscreen.tap(Math.round(90 + (cardLeft - 90) * 0.3), 300);
  await sleep(250);
  const card = await land.evaluate(() => { const r = document.getElementById('m-card')!.getBoundingClientRect(); return { left: r.left, width: r.width, send: !!document.querySelector('#m-card [data-act=send]') }; });
  check(card.send && card.left > 380, `landscape: the card sits at the side (x ${Math.round(card.left)}, ${Math.round(card.width)} px wide) with Send`);
  await settle(land);
  await land.screenshot({ path: OUT + PREFIX + '13_landscape.png' });

  await land.close();

  // ---- the company and fire support on a phone (MRK-55, MRK-54) ----
  const cp = await open({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await cp.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  await cp.tap('#start');
  await cp.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  await settle(cp);
  await cp.tap('#m-dock [data-act=company]');
  await cp.waitForFunction(() => /Cash/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 8000 });
  const books = await cp.evaluate(() => ({ text: document.getElementById('m-sheet-body')!.textContent!, own: document.querySelectorAll('#m-sheet .c-place.o0').length, others: document.querySelectorAll('#m-sheet .c-place:not(.o0)').length }));
  check(/Diesel/.test(books.text) && /Seat of the company/.test(books.text) && books.own >= 1 && books.others > 5, `Company shows the stores, the seat and ${books.own} own / ${books.others} other places`);
  await cp.screenshot({ path: OUT + PREFIX + '18_phone_company.png' });
  await cp.tap('#m-sheet .c-place.o0');
  await cp.waitForFunction(() => !!document.querySelector('#m-sheet [data-ccmd="1"]'), { timeout: 5000 });
  const home = await cp.evaluate(() => document.getElementById('m-sheet-title')!.textContent);
  await cp.tap('#m-sheet [data-ccmd="1"][data-b="1"]');
  await cp.waitForFunction(() => /Militia training in/.test([...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join('|')), { timeout: 5000 });
  check(true, `${home}: militia training started from its page`);
  await cp.waitForFunction(() => !!document.querySelector('#m-sheet [data-ccmd="1"][data-b="0"]'), { timeout: 8000 });
  await cp.tap('#m-sheet [data-ccmd="3"][data-b="0"]');
  await cp.waitForFunction(() => /Food levied|Food:|Requisition|levied/.test([...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join('|')), { timeout: 5000 });
  const levy = await cp.evaluate(() => document.querySelector('.m-toast')!.textContent);
  check(/Food levied in/.test(levy ?? ''), `requisition of food: ${levy}`);
  await sleep(500);
  await cp.screenshot({ path: OUT + PREFIX + '19_phone_place.png' });
  await cp.tap('#m-sheet [data-act=route-from]');
  await cp.waitForFunction(() => !!document.querySelector('#m-card [data-act=to-trains]'), { timeout: 5000 });
  check(await cp.evaluate(() => document.getElementById('m-sheet')!.classList.contains('hidden')), 'a new supply route is picked on the map, with the card guiding');
  await cp.tap('#m-card [data-act=to-trains]');
  await cp.waitForFunction(() => ((window as any).murks.company?.routes ?? []).length > 0, { timeout: 8000 });
  const route = await cp.evaluate(() => (window as any).murks.company.routes[0]);
  check(route.dest === -1, `supply route ${route.source_name} → ${route.dest_name}: ${route.state}`);
  // A place tapped on open map shows on the card.
  const other = await cp.evaluate(() => {
    const m = (window as any).murks;
    const own = m.view.units.filter((u: any) => u.own);
    const p = m.company.places.find((p: any) => !p.own && own.every((u: any) => Math.abs(u.col - p.col) + Math.abs(u.row - p.row) > 3));
    m.renderer.centerOn(p.col, p.row);
    m.dirty = true;
    const x = 500 * (p.col + 0.5 * (p.row & 1)) + 250, y = (500 / Math.sqrt(3)) * (1.5 * p.row + 1);
    return { name: p.name, x: m.renderer.toScreenX(x), y: m.renderer.toScreenY(y) };
  });
  await settle(cp);
  await cp.touchscreen.tap(Math.round(other.x), Math.round(other.y));
  await cp.waitForFunction(() => !!document.querySelector('#m-card [data-place]'), { timeout: 5000 });
  check(await cp.evaluate((n) => document.getElementById('m-card')!.textContent!.includes(n), other.name), `tapping ${other.name} on the map shows it on the card`);
  await cp.screenshot({ path: OUT + PREFIX + '20_phone_place_card.png' });
  await cp.tap('#m-card [data-act=deselect]');
  // Fire support: the recon calls for fire, the guns fire blind.
  await cp.evaluate(() => { const m = (window as any).murks; const u = m.view.units.find((u: any) => u.own && u.type === 4); m.renderer.centerOn(u.col, u.row - 3); m.dirty = true; });
  await settle(cp);
  const recon = await unitPos(cp, 4);
  await cp.touchscreen.tap(Math.round(recon.x), Math.round(recon.y));
  await sleep(250);
  await cp.touchscreen.tap(Math.round(recon.x), Math.round(recon.y - 90));
  await cp.waitForFunction(() => !!document.querySelector('#m-card [data-act=call-fire]'), { timeout: 5000 });
  check(true, `with ${recon.name} selected, the move card offers Call for fire`);
  await cp.tap('#m-card [data-act=call-fire]');
  await cp.waitForFunction(() => /Call for fire/.test([...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join('|')), { timeout: 5000 });
  const callText = await cp.evaluate(() => [...document.querySelectorAll('.m-toast')].map((t) => t.textContent).find((t) => /Call for fire/.test(t ?? '')));
  check(true, `the call for fire is answered: ${callText}`);
  await cp.tap('#m-card [data-act=deselect]');
  await cp.evaluate(() => { const m = (window as any).murks; const u = m.view.units.find((u: any) => u.own && u.type === 5); m.renderer.centerOn(u.col, u.row - 4); m.dirty = true; });
  await settle(cp);
  const guns = await unitPos(cp, 5);
  await cp.touchscreen.tap(Math.round(guns.x), Math.round(guns.y));
  await sleep(250);
  if (!(await cp.evaluate((id) => (window as any).murks.selected === id, guns.id))) {
    await cp.tap('#m-card [data-act=platoon]').catch(() => undefined);
  }
  await cp.touchscreen.tap(Math.round(guns.x + 40), Math.round(guns.y - 260));
  await cp.waitForFunction(() => !!document.querySelector('#m-card [data-act=blind-fire]'), { timeout: 5000 });
  await cp.tap('#m-card [data-act=blind-fire]');
  await cp.waitForFunction(() => ((window as any).murks.fire?.requests ?? []).some((r: any) => r.blind), { timeout: 8000 });
  const req = await cp.evaluate(() => (window as any).murks.fire.requests.find((r: any) => r.blind));
  check(!!req, `${guns.name} fires blind on ${req.place}: ${req.state}`);
  await cp.tap('#m-card [data-act=deselect]').catch(() => undefined);
  await cp.tap('#m-dock [data-act=fire]');
  await cp.waitForFunction(() => !!document.querySelector('#m-sheet [data-fire="3"]'), { timeout: 5000 });
  await settle(cp);
  await cp.screenshot({ path: OUT + PREFIX + '21_phone_fire.png' });
  // A fire plan with two targets.
  await cp.tap('#m-sheet [data-act=new-plan]');
  await cp.waitForFunction(() => (window as any).murks.pick?.kind === 'plan', { timeout: 5000 });
  await cp.evaluate(() => document.getElementById('m-toasts')!.replaceChildren()); // keep the toasts out of the way
  await cp.touchscreen.tap(120, 290);
  await sleep(400);
  await cp.touchscreen.tap(270, 320);
  await sleep(150);
  await cp.tap('#m-card [data-cycles="3"]');
  check(await cp.evaluate(() => { const p = (window as any).murks.pick; return p.targets.length === 2 && p.cycles === 3; }), 'two targets laid on the map, 3 cycles each');
  await settle(cp);
  await cp.screenshot({ path: OUT + PREFIX + '22_phone_fire_plan.png' });
  await cp.tap('#m-card [data-act=plan-save]');
  await cp.waitForFunction(() => ((window as any).murks.fire?.plans ?? []).length > 0, { timeout: 8000 });
  const plan = await cp.evaluate(() => (window as any).murks.fire.plans[0]);
  check(plan.targets.length === 4 && plan.cycles === 3, `${plan.name} saved: ${plan.targets.length / 2} targets, pool ${plan.pool}, ${plan.at < 0 ? 'on call' : 'timed'}`);
  await cp.close();

  // ---- saves (MRK-53): play, reload, Continue; and the sphere of influence ----
  const ctx = await browser.createBrowserContext();
  const sp = await ctx.newPage();
  await sp.evaluateOnNewDocument('globalThis.__name = (f) => f;');
  await sp.setRequestInterception(true);
  sp.on('request', (r) => (r.url().startsWith('https://stats.spiralnet.io/') ? r.respond({ status: 200, contentType: 'text/javascript', body: '' }) : r.continue()));
  sp.on('pageerror', (e) => errors.push(String(e)));
  await sp.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sp.goto(`http://127.0.0.1:${PORT}/?start`);
  await sp.waitForFunction(() => (window as any).murks.view?.time !== undefined, { timeout: 60000 });
  await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 3 }));
  await sp.waitForFunction(() => (window as any).murks.lastSave?.ok === true, { timeout: 20000 });
  const saved = await sp.evaluate(() => (window as any).murks.lastSave.time);
  await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 0 }));
  await sleep(300);
  check(saved > 360, `the game saved itself while running (at minute ${saved})`);
  await sp.goto(`http://127.0.0.1:${PORT}/`);
  await sp.waitForFunction(() => !document.getElementById('continue-box')!.classList.contains('hidden') && !(document.getElementById('continue') as HTMLButtonElement).disabled, { timeout: 60000 });
  const note = await sp.evaluate(() => document.getElementById('continue-note')!.textContent);
  check(/The contract, 14 Apr 1989/.test(note ?? ''), `the title offers Continue: ${note}`);
  await sp.screenshot({ path: OUT + PREFIX + '16_continue.png' });
  await sp.tap('#continue');
  await sp.waitForFunction(() => (window as any).murks.view?.time !== undefined && document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  const resumed = await sp.evaluate(() => (window as any).murks.view.time);
  check(resumed >= saved && resumed <= saved + 30, `Continue resumes the game at minute ${resumed}`);
  await sp.goto(`http://127.0.0.1:${PORT}/?start=influence`);
  await sp.waitForFunction(() => (window as any).murks.view?.objective !== undefined, { timeout: 60000 });
  const inf = await sp.evaluate(() => { const v = (window as any).murks.view; return { scenario: v.scenario, own: v.units.filter((u: any) => u.own).length, km2: v.objective.influence_km2, chip: !document.getElementById('m-score')!.classList.contains('hidden') }; });
  check(inf.scenario === 2 && inf.own >= 4 && inf.km2 > 0 && inf.chip, `sphere of influence: ${inf.own} units, ${Math.round(inf.km2)} km\u00b2 under influence, score shown`);
  await sp.waitForFunction(() => !!(window as any).murks.influence, { timeout: 15000 });
  await settle(sp);
  await sp.screenshot({ path: OUT + PREFIX + '23_influence_map.png' });
  check(true, 'the sphere of influence is shaded on the map');
  await sp.tap('#m-dock [data-act=menu]');
  await sleep(400);
  await sp.screenshot({ path: OUT + PREFIX + '17_influence_menu.png' });
  await ctx.close();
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
