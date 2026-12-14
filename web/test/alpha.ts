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
// Pixels in the colour of a civilian counter (MRK-75) around a civilian's spot on the map.
async function civPixels(page: Page, id: number): Promise<number> {
  return page.evaluate((id) => {
    const m = (window as any).murks;
    const r = m.renderer;
    const at = r.civilianScreen(m.view.civilians ?? [], id);
    if (!at) return -1;
    const cv = document.getElementById('map') as HTMLCanvasElement;
    const k = cv.width / cv.clientWidth, half = Math.ceil(r.civSize() * 0.6 * k);
    const box = cv.getContext('2d')!.getImageData(Math.round(at.x * k) - half, Math.round(at.y * k) - half, half * 2, half * 2).data;
    let n = 0;
    for (let i = 0; i < box.length; i += 4) if (Math.abs(box[i] - 0xb9) < 12 && Math.abs(box[i + 1] - 0xdc) < 12 && Math.abs(box[i + 2] - 0xaa) < 12) n++;
    return n;
  }, id);
}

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
  check(await page.evaluate(() => document.getElementById('btn-sandbox')!.classList.contains('hidden')), 'desktop: no Sandbox button in the contract');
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

  // Insist (MRK-74): the panel offers it for the order on its way; I sends it.
  await page.waitForFunction(() => { const b = document.querySelector('#detail [data-cmd="13"]') as HTMLButtonElement | null; return !!b && !b.disabled; }, { timeout: 8000 });
  const officerLine = await page.evaluate(() => [...document.querySelectorAll('#detail .d-t tr')].map((r) => r.textContent ?? '').find((t) => t.startsWith('Officer')) ?? '');
  check(/Officer(Lt|Capt|Sgt)\./.test(officerLine), `the panel names the officer and offers Insist (${officerLine.replace(/^Officer/, '')})`);
  await page.keyboard.press('i');
  await page.waitForFunction(() => /Insist: at once/.test(document.getElementById('report-list')!.textContent ?? ''), { timeout: 5000 });
  check(true, 'I insists: the officer carries out the order as given');

  // Vehicle profiles (MRK-77): the panel draws what the platoon actually drives, to scale.
  const veh = await page.evaluate(() => {
    const f = document.querySelector('#detail .d-veh');
    const svg = f?.querySelector('svg.veh') as SVGSVGElement | null;
    return {
      caption: f?.querySelector('figcaption')?.textContent ?? '',
      box: svg?.getAttribute('viewBox') ?? '',
      label: svg?.getAttribute('aria-label') ?? '',
      shapes: svg ? svg.querySelectorAll('path, circle').length : 0,
      width: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
      height: svg ? Math.round(svg.getBoundingClientRect().height) : 0,
    };
  });
  check(/T-55A medium tank/.test(veh.caption) && /9 m long/.test(veh.caption),
    `desktop: the tank platoon's panel names its vehicle (${veh.caption.slice(0, 54).trim()}...)`);
  check(/drawn to scale/.test(veh.label), 'the drawing names itself for a screen reader');
  check(veh.shapes > 12, `the T-55A is drawn, not a placeholder (${veh.shapes} shapes)`);
  check(veh.width > 120 && veh.height > 30, `and laid out in the panel (${veh.width}x${veh.height} px)`);
  check(/Bar: 5 m/.test(veh.caption), 'the caption carries the scale bar, which SVG text could not do legibly');
  // Every platoon's drawing shares one box, so two vehicles' sizes can be compared honestly.
  const mech = await unitPos(page, 2);
  await page.mouse.click(mech.x, mech.y);
  await sleep(400);
  const m = await page.evaluate(() => ({
    caption: document.querySelector('#detail .d-veh figcaption')?.textContent ?? '',
    box: document.querySelector('#detail svg.veh')?.getAttribute('viewBox') ?? '',
  }));
  check(m.box === veh.box && veh.box !== '',
    `a mech platoon's drawing shares the tank's box (${veh.box}), so the two sizes compare`);
  check(/BMP|BWP|OT-64|BTR|MT-LB/.test(m.caption), `and names its own vehicle (${m.caption.slice(0, 44).trim()}...)`);

  // Every platoon's panel has to work, drawing or no drawing: nothing in the company is
  // allowed to lose its details because no profile has been drawn for what it rides in.
  const spots: { id: number; x: number; y: number }[] = await page.evaluate(() => {
    const mk = (window as any).murks;
    const r = mk.renderer;
    return mk.view.units.filter((u: any) => u.own).map((u: any) => {
      const x = 500 * (u.col + 0.5 * (u.row & 1)) + 250, y = (500 / Math.sqrt(3)) * (1.5 * u.row + 1);
      return { id: u.id, x: r.toScreenX(x), y: r.toScreenY(y) };
    });
  });
  const vp = page.viewport()!;
  let drew = 0;
  let shown = 0;
  let tried = 0;
  for (const sp of spots) {
    if (sp.x < 10 || sp.y < 50 || sp.x > vp.width - 10 || sp.y > vp.height - 10) continue;
    tried++;
    await page.mouse.click(sp.x, sp.y);
    await sleep(220);
    const seen = await page.evaluate(() => ({
      status: /Status/.test(document.getElementById('detail')!.textContent ?? ''),
      veh: !!document.querySelector('#detail .d-veh svg.veh'),
    }));
    if (seen.status) shown++;
    if (seen.veh) drew++;
  }
  check(tried > 4 && shown === tried, `all ${tried} platoons on screen still show their details`);
  check(drew > 0 && drew < tried,
    `${drew} of ${tried} have a profile drawn; the other ${tried - drew} fall through to the text, as intended`);
  await page.mouse.click(tank.x, tank.y);
  await sleep(300);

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
  check(await phone.evaluate(() => (document.querySelector('#m-sheet [data-cmd="13"]') as HTMLButtonElement | null)?.disabled === true),
    'Insist is there but greyed out: no order to insist on yet');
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
  check(/Officer(Lt|Capt|Sgt)\./.test(det) && det.includes('Trust in you'), 'and the officer in command, with his trust in you');
  const pveh = await phone.evaluate(() => {
    const svg = document.querySelector('#m-sheet .d-veh svg.veh') as SVGSVGElement | null;
    return {
      caption: document.querySelector('#m-sheet .d-veh figcaption')?.textContent ?? '',
      width: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
      height: svg ? Math.round(svg.getBoundingClientRect().height) : 0,
      shapes: svg ? svg.querySelectorAll('path, circle').length : 0,
    };
  });
  check(pveh.shapes > 12 && pveh.width > 200 && pveh.height > 60,
    `phone: the details sheet draws the vehicle too (${pveh.shapes} shapes, ${pveh.width}x${pveh.height} px)`);
  check(/m long, .* m wide, .* m high/.test(pveh.caption),
    `with its real size (${pveh.caption.slice(0, 56).trim()}...)`);
  await sleep(400);
  await phone.screenshot({ path: OUT + PREFIX + '15_phone_details.png' });
  // With the dismount on its way, Insist is open: the officer carries it out as given.
  await phone.tap('#m-sheet-close');
  await sleep(250);
  await phone.tap('#m-card [data-act=orders]');
  await phone.waitForFunction(() => { const b = document.querySelector('#m-sheet [data-cmd="13"]') as HTMLButtonElement | null; return !!b && !b.disabled; }, { timeout: 6000 });
  await phone.tap('#m-sheet [data-cmd="13"]');
  await phone.waitForFunction(() => [...document.querySelectorAll('.m-toast')].some((t) => /Insist: at once/.test(t.textContent ?? '')), { timeout: 5000 });
  await phone.waitForFunction(() => /already carrying out/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 6000 });
  check(true, 'Insist from the orders sheet: sent at once, then greyed out as already carried out as given');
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
  check(await cp.evaluate(() => document.querySelector('#m-dock [data-act=sandbox]')!.classList.contains('hidden')), 'phone: no Sandbox in the dock in the contract');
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

  // ---- map tools on a phone (MRK-56) ----
  const mp = await open({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await mp.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
  await mp.tap('#start');
  await mp.waitForFunction(() => document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
  await settle(mp);
  {
    // A route with a waypoint, its time shown before Send.
    await mp.evaluate(() => { const m = (window as any).murks; const u = m.view.units.find((u: any) => u.own && u.type === 1); m.renderer.centerOn(u.col + 3, u.row - 2); m.dirty = true; });
    await settle(mp);
    const tk = await unitPos(mp, 1);
    await mp.touchscreen.tap(Math.round(tk.x), Math.round(tk.y));
    await sleep(250);
    if (await mp.evaluate(() => (window as any).murks.team)) await mp.tap('#m-card [data-act=platoon]').catch(() => undefined);
    await mp.touchscreen.tap(Math.round(tk.x + 70), Math.round(tk.y - 120));
    await mp.waitForFunction(() => /About .* on the move/.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 8000 });
    const first = await mp.evaluate(() => document.querySelector('#m-card .m-note')!.textContent);
    check(true, `the move card gives the route before Send: ${first}`);
    await mp.tap('#m-card [data-act=waypoint]');
    await mp.touchscreen.tap(Math.round(tk.x + 150), Math.round(tk.y - 60));
    await mp.waitForFunction(() => /2 legs/.test(document.getElementById('m-card')!.textContent ?? '') && /About/.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 8000 });
    const legs = await mp.evaluate(() => (window as any).murks.plan);
    check(legs.legs.length === 2 && legs.path.length > 4, `a waypoint makes it two legs: ${legs.legs.map((l: any) => l.min).join(' + ')} min, path of ${legs.path.length / 2} hexes drawn`);
    await settle(mp);
    await mp.screenshot({ path: OUT + PREFIX + '24_phone_route.png' });
    await mp.tap('#m-card [data-act=send]');
    await mp.waitForFunction((id) => { const u = (window as any).murks.view.units.find((x: any) => x.id === id); return u.order_in !== undefined || u.moving; }, { timeout: 8000 }, tk.id);
    check(true, `${tk.name} takes the two-leg route`);
    await mp.tap('#m-card [data-act=deselect]').catch(() => undefined);
    // The Map sheet: a planning layer with its key.
    await mp.tap('#m-dock [data-act=map]');
    await mp.waitForFunction(() => !!document.querySelector('#m-sheet [data-layer="1"]'), { timeout: 5000 });
    await mp.tap('#m-sheet [data-layer="1"]');
    await mp.waitForFunction(() => document.querySelectorAll('#m-sheet .t-key > div').length > 3, { timeout: 15000 });
    check(true, `going layer with its key: ${await mp.evaluate(() => document.querySelectorAll('#m-sheet .t-key > div').length)} rows`);
    await mp.screenshot({ path: OUT + PREFIX + '25_phone_map_sheet.png' });
    await mp.tap('#m-sheet-close');
    await mp.waitForFunction(() => !!(window as any).murksTools.box, { timeout: 20000 });
    await settle(mp);
    await mp.screenshot({ path: OUT + PREFIX + '26_phone_going_layer.png' });
    // Line of sight from the tapped hex.
    await mp.tap('#m-dock [data-act=map]');
    await mp.tap('#m-sheet [data-layer="6"]');
    await mp.waitForFunction(() => /hexes within 12 km/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 15000 });
    check(true, (await mp.evaluate(() => document.querySelector('#m-sheet .o-note')!.textContent!.split('.')[0])) ?? '');
    await mp.tap('#m-sheet-close');
    await settle(mp);
    await mp.screenshot({ path: OUT + PREFIX + '27_phone_sight.png' });
    await mp.tap('#m-dock [data-act=map]');
    await mp.tap('#m-sheet [data-layer="0"]');
    // The ruler: start, end, the answer with a profile.
    await mp.tap('#m-sheet [data-tool=ruler]');
    await mp.waitForFunction(() => (window as any).murksTools.rulerArmed, { timeout: 5000 });
    await mp.touchscreen.tap(110, 260);
    await sleep(200);
    await mp.touchscreen.tap(290, 330);
    await mp.waitForFunction(() => !!document.querySelector('#m-card .t-profile'), { timeout: 10000 });
    const ruler = await mp.evaluate(() => document.querySelector('#m-card .m-head')!.textContent);
    check(true, `Measure: ${ruler}`);
    await mp.tap('#m-card [data-mob="1"]');
    await settle(mp);
    await mp.screenshot({ path: OUT + PREFIX + '28_phone_ruler.png' });
    await mp.tap('#m-card [data-act=tool-close]');
    // Markings: an objective and a phase line; rename, delete.
    await mp.evaluate(() => document.getElementById('m-toasts')!.replaceChildren());
    await mp.tap('#m-dock [data-act=map]');
    await mp.tap('#m-sheet [data-tool=mark][data-kind="0"]');
    await mp.touchscreen.tap(200, 260);
    await mp.waitForSelector('#t-mark-name', { timeout: 5000 });
    await mp.$eval('#t-mark-name', (el) => ((el as HTMLInputElement).value = 'OBJ WOLF'));
    await mp.tap('#m-card [data-act=mark-add]');
    await mp.waitForFunction(() => (window as any).murksTools.marks.some((m: any) => m.name === 'OBJ WOLF'), { timeout: 8000 });
    await mp.tap('#m-dock [data-act=map]');
    await mp.tap('#m-sheet [data-tool=mark][data-kind="1"]');
    for (const [x, y] of [[80, 300], [190, 250], [300, 290]]) {
      await mp.touchscreen.tap(x, y);
      await sleep(150);
    }
    await mp.tap('#m-card [data-act=mark-finish]');
    await mp.waitForSelector('#t-mark-name', { timeout: 5000 });
    await mp.tap('#m-card [data-act=mark-add]');
    await mp.waitForFunction(() => (window as any).murksTools.marks.length === 2, { timeout: 8000 });
    const marks = await mp.evaluate(() => (window as any).murksTools.marks.map((m: any) => `${m.kind_name || 'Phase line'} ${m.name}`));
    check(true, `markings added: ${marks.join(', ')}`);
    await settle(mp);
    await mp.screenshot({ path: OUT + PREFIX + '29_phone_marks.png' });
    await mp.tap('#m-dock [data-act=map]');
    await mp.waitForSelector('#m-sheet [data-mark-rename="0"]', { timeout: 5000 });
    await mp.tap('#m-sheet [data-mark-rename="0"]');
    await mp.waitForSelector('#m-sheet [data-rename-input="0"]', { timeout: 5000 });
    await mp.$eval('#m-sheet [data-rename-input="0"]', (el) => ((el as HTMLInputElement).value = 'OBJ BEAR'));
    await mp.tap('#m-sheet [data-mark-save="0"]');
    await mp.waitForFunction(() => (window as any).murksTools.marks[0]?.name === 'OBJ BEAR', { timeout: 8000 });
    await mp.waitForSelector('#m-sheet [data-mark-delete="1"]', { timeout: 5000 });
    await mp.tap('#m-sheet [data-mark-delete="1"]');
    await mp.waitForFunction(() => (window as any).murksTools.marks.length === 1, { timeout: 8000 });
    check(true, 'a marking renamed (OBJ BEAR) and one deleted');
    await mp.tap('#m-sheet-close');
    // Terrain intelligence of a tapped hex.
    const open_ = await mp.evaluate(() => {
      const m = (window as any).murks;
      const r = m.renderer;
      const busy = [...m.view.units, ...(m.company?.places ?? [])];
      for (let sy = 330; sy < 560; sy += 23) {
        for (let sx = 60; sx < 340; sx += 23) {
          const h = r.hexAt(sx, sy);
          if (h && busy.every((u: any) => Math.abs(u.col - h.col) + Math.abs(u.row - h.row) > 3)) return { x: sx, y: sy };
        }
      }
      return { x: 200, y: 420 };
    });
    await mp.touchscreen.tap(open_.x, open_.y);
    await mp.waitForFunction(() => !!document.querySelector('#m-card .t-intel'), { timeout: 8000 });
    const intel = await mp.evaluate(() => [...document.querySelectorAll('#m-card .t-intel tr')].map((r) => r.textContent).slice(0, 4).join(' | '));
    check(/Grid ref/.test(intel) && /Off-road/.test(intel), `hex card: ${intel}`);
    await mp.screenshot({ path: OUT + PREFIX + '30_phone_hex_intel.png' });
  }
  await mp.close();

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
  // A field garage's workshop (MRK-73): the engineers build a garage, its page offers tanks and mech vehicles.
  {
    const eng = await sp.evaluate(() => (window as any).murks.view.units.find((u: any) => u.own && u.type === 7).id);
    await sp.evaluate((id) => (window as any).murks.send({ t: 'cmd', units: [id], kind: 8, arg: 4 }), eng);
    await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 4 }));
    await sp.waitForFunction(() => ((window as any).murks.company?.places ?? []).some((p: any) => p.kind === 4 && p.own), { timeout: 90000 });
    await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 0 }));
    await sp.tap('#m-dock [data-act=company]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet .c-place.o0'), { timeout: 8000 });
    const gid = await sp.evaluate(() => (window as any).murks.company.places.find((p: any) => p.kind === 4 && p.own).id);
    await sp.tap(`#m-sheet [data-place="${gid}"]`);
    await sp.waitForFunction(() => /Workshop/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 8000 });
    const shop = await sp.evaluate(() => [...document.querySelectorAll('#m-sheet .c-shop .o-btn')].map((b) => b.textContent).join(' | '));
    check(/New tank platoon/.test(shop) && /New mech platoon/.test(shop) && /DM 800,000/.test(shop) && /costs DM/.test(shop),
      `the garage's workshop: ${shop.slice(0, 160)}`);
    await sp.evaluate(() => { const b = [...document.querySelectorAll('#m-sheet .o-h')].find((h) => /Workshop/.test(h.textContent ?? '')); b?.scrollIntoView(); });
    await sleep(300);
    await sp.screenshot({ path: OUT + PREFIX + '31_phone_garage.png' });
    await sp.tap('#m-sheet-close');
  }
  await sp.tap('#m-dock [data-act=menu]');
  await sleep(400);
  await sp.screenshot({ path: OUT + PREFIX + '17_influence_menu.png' });

  // ---- the sandbox on a phone (MRK-57): place and remove units, start time, hostile AI ----
  {
    // The sphere of influence is a sandbox in the rules (its opening report says to add hostiles with the tools).
    check(await sp.evaluate(() => !document.querySelector('#m-dock [data-act=sandbox]')!.classList.contains('hidden') && /Sphere of influence/.test(document.getElementById('m-sheet-body')!.textContent ?? '')),
      'the sphere of influence has Sandbox in the dock, and its menu still shows the score');
    await sp.goto(`http://127.0.0.1:${PORT}/`);
    await sp.waitForFunction(() => !(document.getElementById('start') as HTMLButtonElement).disabled, { timeout: 60000 });
    check(await sp.evaluate(() => /Sandbox/.test(document.querySelector('#scenarios [data-scn=sandbox]')?.textContent ?? '')), 'the title offers the sandbox');
    await sp.tap('#scenarios [data-scn=sandbox]');
    await sp.tap('#start');
    await sp.waitForFunction(() => (window as any).murks.view?.sandbox === true && document.getElementById('overlay')!.classList.contains('hidden'), { timeout: 20000 });
    await settle(sp);
    check(await sp.evaluate(() => !document.querySelector('#m-dock [data-act=sandbox]')!.classList.contains('hidden')), 'a sandbox game has Sandbox in the dock');
    await sp.tap('#m-dock [data-act=sandbox]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-sbx-place]'), { timeout: 8000 });
    const sheet = await sp.evaluate(() => ({
      text: document.getElementById('m-sheet-body')!.textContent!,
      kinds: document.querySelectorAll('#m-sheet [data-sbx-place]').length,
      hours: document.querySelectorAll('#m-sheet [data-sbx-hour]').length,
    }));
    check(sheet.kinds === 8 && sheet.hours === 24 && /Starts on Fri 14 April 1989 at 06:00/.test(sheet.text), `the Sandbox sheet: 8 kinds of unit, 24 start hours, ${sheet.text.match(/Starts on [^.]*/)?.[0]}`);
    // Hostiles: the supply column and engineers are not for them.
    await sp.tap('#m-sheet [data-sbx-side="1"]');
    await sp.waitForFunction(() => document.querySelector('#m-sheet [data-sbx-side="1"]')!.classList.contains('on'), { timeout: 3000 });
    const off = await sp.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('#m-sheet [data-sbx-place]')].filter((b) => b.disabled).map((b) => b.querySelector('b')!.textContent).join(', '));
    check(off === 'Supply column, Engineers', `for the hostiles, not: ${off}`);
    await sp.evaluate(() => document.querySelector('#m-sheet [data-sbx-place="0"]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-sbx-place="0"]');
    await sp.waitForFunction(() => /Place: hostile tank platoon/.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 3000 });
    check(await sp.evaluate(() => document.getElementById('m-sheet')!.classList.contains('hidden')), 'picking a unit closes the sheet; the card guides the placing');
    // Tap the map five hexes north-east of the HQ: a hostile tank platoon appears there.
    const spot = await sp.evaluate(() => {
      const m = (window as any).murks;
      const hq = m.view.units.find((u: any) => u.own && u.type === 0);
      const col = hq.col + 5, row = hq.row - 6;
      m.renderer.centerOn(col, row);
      m.dirty = true;
      return { col, row };
    });
    await settle(sp);
    const at = await sp.evaluate((h) => { const r = (window as any).murks.renderer; return { x: r.toScreenX(500 * (h.col + 0.5 * (h.row & 1)) + 250), y: r.toScreenY((500 / Math.sqrt(3)) * (1.5 * h.row + 1)) }; }, spot);
    await sp.touchscreen.tap(Math.round(at.x), Math.round(at.y));
    await sp.waitForFunction(() => /Placed SH Tank/.test([...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join('|')), { timeout: 5000 });
    await sp.waitForFunction(() => (window as any).murks.view.units.some((u: any) => !u.own && !u.ghost && /^SH Tank/.test(u.name ?? '')), { timeout: 5000 });
    const foe = await sp.evaluate(() => (window as any).murks.view.units.find((u: any) => !u.own && !u.ghost && /^SH Tank/.test(u.name ?? '')));
    check(Math.abs(foe.col - spot.col) + Math.abs(foe.row - spot.row) <= 3, `${foe.name} placed where tapped (${foe.col},${foe.row} for ${spot.col},${spot.row}), and shown: every hostile is`);
    check(await sp.evaluate(() => /1 placed/.test(document.getElementById('m-card')!.textContent ?? '')), 'the card counts the units placed');
    await settle(sp);
    await sp.screenshot({ path: OUT + PREFIX + '32_phone_sandbox_place.png' });
    await sp.tap('#m-card [data-act=pick-cancel]');
    // Remove it: Remove units…, tap it.
    await sp.tap('#m-dock [data-act=sandbox]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-act=sbx-remove]'), { timeout: 5000 });
    await sp.evaluate(() => document.querySelector('#m-sheet [data-act=sbx-remove]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-act=sbx-remove]');
    await sp.waitForFunction(() => /Remove units/.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 3000 });
    const fpos = await sp.evaluate((u) => { const r = (window as any).murks.renderer; return { x: r.toScreenX(500 * (u.col + 0.5 * (u.row & 1)) + 250), y: r.toScreenY((500 / Math.sqrt(3)) * (1.5 * u.row + 1)) }; }, foe);
    await sp.touchscreen.tap(Math.round(fpos.x), Math.round(fpos.y));
    await sp.waitForFunction((n) => [...document.querySelectorAll('.m-toast')].some((t) => t.textContent!.includes(`Removed ${n}.`)), { timeout: 5000 }, foe.name);
    await sp.waitForFunction((id) => !(window as any).murks.view.units.some((u: any) => u.id === id && !u.ghost), { timeout: 5000 }, foe.id);
    check(true, `${foe.name} removed by tapping it`);
    await sp.tap('#m-card [data-act=pick-cancel]');
    // Civilians (MRK-75): place a bus by tapping the map, it is drawn, tap it for its card,
    // the Map sheet hides and shows them, remove it from its card.
    await sp.tap('#m-dock [data-act=sandbox]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-sbx-side="2"]'), { timeout: 5000 });
    await sp.tap('#m-sheet [data-sbx-side="2"]');
    await sp.waitForFunction(() => document.querySelector('#m-sheet [data-sbx-side="2"]')!.classList.contains('on'), { timeout: 3000 });
    const civKinds = await sp.evaluate(() => [...document.querySelectorAll('#m-sheet [data-sbx-place]')].map((b) => b.querySelector('b')!.textContent).join(', '));
    check(civKinds === 'Car, Bus, Tractor, Lorry, Police car, Fire engine, Ambulance', `the sheet's civilians: ${civKinds}`);
    await sp.evaluate(() => document.querySelector('#m-sheet [data-sbx-place="1"]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-sbx-place="1"]');
    await sp.waitForFunction(() => /Place: civilian bus/.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 3000 });
    // A spot clear of the company's units, so the tap on the bus later finds the bus.
    const cspot = await sp.evaluate(() => {
      const m = (window as any).murks;
      const own = m.view.units.filter((u: any) => u.own && !u.ghost);
      const hq = own.find((u: any) => u.type === 0);
      const tries = [[-6, 6], [6, 6], [-6, -6], [8, 0], [-8, 0], [0, 10], [10, 10], [-10, -10]];
      const [dc, dr] = tries.find(([dc, dr]) => own.every((u: any) => Math.abs(u.col - hq.col - dc) + Math.abs(u.row - hq.row - dr) >= 5)) ?? tries[0];
      const col = hq.col + dc, row = hq.row + dr;
      m.renderer.centerOn(col, row);
      m.dirty = true;
      return { col, row };
    });
    await settle(sp);
    const cat = await sp.evaluate((h) => { const r = (window as any).murks.renderer; return { x: r.toScreenX(500 * (h.col + 0.5 * (h.row & 1)) + 250), y: r.toScreenY((500 / Math.sqrt(3)) * (1.5 * h.row + 1)) }; }, cspot);
    await sp.touchscreen.tap(Math.round(cat.x), Math.round(cat.y));
    await sp.waitForFunction(() => /Placed a civilian bus/.test([...document.querySelectorAll('.m-toast')].map((t) => t.textContent).join('|')), { timeout: 5000 });
    await sp.waitForFunction(() => (window as any).murks.view.civilians?.some((c: any) => c.kind === 1), { timeout: 5000 });
    const bus = await sp.evaluate(() => (window as any).murks.view.civilians.find((c: any) => c.kind === 1));
    check(Math.abs(bus.col - cspot.col) + Math.abs(bus.row - cspot.row) <= 3, `a civilian bus placed where tapped (${bus.col},${bus.row} for ${cspot.col},${cspot.row})`);
    await sp.tap('#m-card [data-act=pick-cancel]');
    await settle(sp);
    const drawn = await civPixels(sp, bus.id);
    check(drawn > 20, `the bus is drawn on the map as a green civilian counter (${drawn} px)`);
    const bpos = await sp.evaluate((id) => { const m = (window as any).murks; return m.renderer.civilianScreen(m.view.civilians, id); }, bus.id);
    await sp.touchscreen.tap(Math.round(bpos.x), Math.round(bpos.y));
    await sp.waitForFunction(() => /Civilian bus/.test(document.getElementById('m-card')!.textContent ?? '') && /from /.test(document.getElementById('m-card')!.textContent ?? ''), { timeout: 5000 });
    const civCard = await sp.evaluate(() => document.querySelector('#m-card .m-head')!.textContent!.replace('×', '').trim());
    check(/^Civilian bus/.test(civCard), `tapping the bus shows it on the card: "${civCard}"`);
    await settle(sp);
    await sp.screenshot({ path: OUT + PREFIX + '36_phone_civilian.png' });
    // The Map sheet turns civilians off and on.
    await sp.tap('#m-dock [data-act=map]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-tool=civilians]'), { timeout: 5000 });
    await sp.evaluate(() => document.querySelector('#m-sheet [data-tool=civilians]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-tool=civilians]');
    await sp.waitForFunction(() => (window as any).murks.layers.civilians === false && /Civilians: off/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 3000 });
    await sp.tap('#m-sheet-close');
    await settle(sp);
    const hidden = await civPixels(sp, bus.id);
    check(hidden === 0, `Map sheet, Civilians off: the bus is no longer drawn (${hidden} px)`);
    await sp.tap('#m-dock [data-act=map]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-tool=civilians]'), { timeout: 5000 });
    await sp.evaluate(() => document.querySelector('#m-sheet [data-tool=civilians]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-tool=civilians]');
    await sp.waitForFunction(() => (window as any).murks.layers.civilians === true, { timeout: 3000 });
    await sp.tap('#m-sheet-close');
    await settle(sp);
    check((await civPixels(sp, bus.id)) > 20, 'and on again');
    // Remove it from its card.
    if (!(await sp.evaluate(() => /Civilian bus/.test(document.getElementById('m-card')!.textContent ?? '')))) await sp.touchscreen.tap(Math.round(bpos.x), Math.round(bpos.y));
    await sp.waitForFunction(() => !!document.querySelector('#m-card [data-act=sbx-remove-sel]'), { timeout: 5000 });
    await sp.tap('#m-card [data-act=sbx-remove-sel]');
    await sp.waitForFunction(() => [...document.querySelectorAll('.m-toast')].some((t) => t.textContent!.includes('Removed the civilian bus.')), { timeout: 5000 });
    await sp.waitForFunction((id) => !(window as any).murks.view.civilians?.some((c: any) => c.id === id), { timeout: 5000 }, bus.id);
    check(true, 'the bus removed from its card');
    // The start time and the hostile AI, before the clock runs.
    await sp.tap('#m-dock [data-act=sandbox]');
    await sp.waitForFunction(() => !!document.querySelector('#m-sheet [data-sbx-hour="4"]'), { timeout: 5000 });
    await sp.evaluate(() => document.querySelector('#m-sheet [data-sbx-hour="4"]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-sbx-hour="4"]');
    await sp.waitForFunction(() => (window as any).murks.view.clock.endsWith('04:00'), { timeout: 5000 });
    await sp.tap('#m-sheet [data-sbx-day="17"]');
    await sp.waitForFunction(() => /17 Apr 1989\s+04:00/.test((window as any).murks.view.clock), { timeout: 5000 });
    check(true, `the start time set from the sheet: ${await sp.evaluate(() => (window as any).murks.view.clock)}`);
    await sp.evaluate(() => document.querySelector('#m-sheet [data-sbx-ai="0"]')!.scrollIntoView());
    await sp.tap('#m-sheet [data-sbx-ai="0"]');
    await sp.waitForFunction(() => (window as any).murks.sandbox?.hostile_ai === false && document.querySelector('#m-sheet [data-sbx-ai="0"]')!.classList.contains('on'), { timeout: 5000 });
    check(true, 'hostile AI turned off from the sheet');
    await sp.tap('#m-sheet [data-sbx-weather="3"]');
    await sp.waitForFunction(() => (window as any).murks.view.weather === 3, { timeout: 5000 });
    check(true, 'the weather set to fog from the sheet');
    await sleep(300);
    await sp.screenshot({ path: OUT + PREFIX + '33_phone_sandbox_sheet.png' });
    await sp.tap('#m-sheet-close');
    // Once the clock has run, the start time is fixed.
    await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 2 }));
    await sp.waitForFunction(() => (window as any).murks.view.clock.endsWith('04:30'), { timeout: 20000 });
    await sp.evaluate(() => (window as any).murks.send({ t: 'speed', index: 0 }));
    await sp.tap('#m-dock [data-act=sandbox]');
    await sp.waitForFunction(() => /can only be set before the clock first runs/.test(document.getElementById('m-sheet-body')!.textContent ?? ''), { timeout: 8000 });
    check(await sp.evaluate(() => !document.querySelector('#m-sheet [data-sbx-hour]')), 'once the clock has run, the sheet no longer offers the start time');
    await sp.tap('#m-sheet-close');
    // Landscape: the rail holds all eight buttons.
    await sp.setViewport({ width: 844, height: 390, isMobile: true, hasTouch: true });
    await sleep(500);
    const rail = await sp.evaluate(() => [...document.querySelectorAll('#m-dock button')].filter((b) => !b.classList.contains('hidden')).map((b) => b.getBoundingClientRect().bottom));
    check(rail.length === 8 && Math.max(...rail) <= 390, `landscape: the rail fits its ${rail.length} buttons (lowest ends at ${Math.round(Math.max(...rail))} px of 390)`);
    await settle(sp);
    await sp.screenshot({ path: OUT + PREFIX + '34_landscape_sandbox.png' });
  }
  await ctx.close();

  // ---- the sandbox on a desktop (MRK-57) ----
  {
    const dp = await open({ width: 1600, height: 900 });
    await dp.goto(`http://127.0.0.1:${PORT}/?start=sandbox`);
    await dp.waitForFunction(() => (window as any).murks.view?.sandbox === true, { timeout: 60000 });
    await settle(dp);
    const bar = await dp.evaluate(() => ({ btn: !document.getElementById('btn-sandbox')!.classList.contains('hidden'), obj: document.getElementById('objective')!.textContent }));
    check(bar.btn && bar.obj === 'Sandbox: no victory or defeat', `desktop: Sandbox in the bar, "${bar.obj}"`);
    await dp.click('#btn-sandbox');
    await dp.waitForFunction(() => document.querySelectorAll('#company-body [data-sbx-place]').length === 8, { timeout: 8000 });
    await dp.click('#company-body [data-sbx-place="2"]');
    await dp.waitForFunction(() => /Place: your rifle platoon/.test(document.getElementById('company-body')!.textContent ?? '') && /Click the map/.test(document.getElementById('company-body')!.textContent ?? ''), { timeout: 3000 });
    const n0 = await dp.evaluate(() => (window as any).murks.view.units.filter((u: any) => u.own).length);
    const hqd = await unitPos(dp, 0);
    await dp.mouse.click(Math.round(hqd.x + 120), Math.round(hqd.y - 90));
    await dp.waitForFunction((n) => (window as any).murks.view.units.filter((u: any) => u.own).length > n, { timeout: 5000 }, n0);
    const placed = await dp.evaluate(() => [...document.querySelectorAll('#report-list li')].map((l) => l.textContent).find((t) => /Placed/.test(t ?? '')));
    check(/Placed S Rifle 1\./.test(placed ?? ''), `desktop: a click places a rifle platoon (${placed})`);
    await settle(dp);
    await dp.screenshot({ path: OUT + PREFIX + '35_desktop_sandbox.png' });
    // Ins turns placing off; select the new platoon and Del removes it; Ins arms the last kind again.
    await dp.keyboard.press('Insert');
    await dp.waitForFunction(() => !(window as any).murks.pick, { timeout: 3000 });
    const rifle = await dp.evaluate(() => {
      const m = (window as any).murks;
      const u = m.view.units.find((u: any) => u.own && u.name === 'S Rifle 1');
      const r = m.renderer;
      return { id: u.id, x: r.toScreenX(500 * (u.col + 0.5 * (u.row & 1)) + 250), y: r.toScreenY((500 / Math.sqrt(3)) * (1.5 * u.row + 1)) };
    });
    await dp.mouse.click(Math.round(rifle.x), Math.round(rifle.y));
    await dp.waitForFunction((id) => (window as any).murks.selected === id, { timeout: 3000 }, rifle.id);
    await dp.keyboard.press('Delete');
    await dp.waitForFunction((id) => !(window as any).murks.view.units.some((u: any) => u.id === id && !u.ghost), { timeout: 5000 }, rifle.id);
    check(true, 'desktop: Del removes the selected platoon');
    await dp.keyboard.press('Insert');
    await dp.waitForFunction(() => /Place: your rifle platoon/.test(document.getElementById('company-body')!.textContent ?? ''), { timeout: 3000 });
    check(true, 'desktop: Ins arms placing again, with the kind last picked');
    // Civilians (MRK-75): place a car, the status bar names it under the mouse, a click shows it.
    await dp.keyboard.press('Insert');
    await dp.waitForFunction(() => !(window as any).murks.pick, { timeout: 3000 });
    // The Sandbox panel is still open from placing (the button toggles it).
    if (!(await dp.evaluate(() => document.getElementById('btn-sandbox')!.classList.contains('on')))) await dp.click('#btn-sandbox');
    await dp.waitForFunction(() => !!document.querySelector('#company-body [data-sbx-side="2"]') && !document.getElementById('company')!.classList.contains('hidden'), { timeout: 5000 });
    await dp.click('#company-body [data-sbx-side="2"]');
    await dp.waitForFunction(() => document.querySelectorAll('#company-body [data-sbx-place]').length === 7, { timeout: 3000 });
    await dp.click('#company-body [data-sbx-place="0"]');
    await dp.waitForFunction(() => /Place: civilian car/.test(document.getElementById('company-body')!.textContent ?? ''), { timeout: 3000 });
    const hq2 = await unitPos(dp, 0);
    await dp.mouse.click(Math.round(hq2.x - 160), Math.round(hq2.y + 120));
    await dp.waitForFunction(() => (window as any).murks.view.civilians?.some((c: any) => c.kind === 0), { timeout: 5000 });
    await dp.keyboard.press('Insert');
    await dp.waitForFunction(() => !(window as any).murks.pick, { timeout: 3000 });
    await settle(dp);
    const car = await dp.evaluate(() => { const m = (window as any).murks; const c = m.view.civilians.find((c: any) => c.kind === 0); return { id: c.id, ...m.renderer.civilianScreen(m.view.civilians, c.id) }; });
    await dp.mouse.move(Math.round(car.x), Math.round(car.y));
    await dp.waitForFunction(() => /civilian car, /.test(document.getElementById('status')!.textContent ?? ''), { timeout: 3000 });
    check(true, `desktop: the status bar names the car under the mouse (${await dp.evaluate(() => document.getElementById('status')!.textContent!.match(/civilian car, [a-z ]+/)?.[0])})`);
    await dp.mouse.click(Math.round(car.x), Math.round(car.y));
    await dp.waitForFunction(() => /Civilian car/.test(document.querySelector('#detail h3')?.textContent ?? '') && /Del removes it/.test(document.getElementById('detail')!.textContent ?? ''), { timeout: 5000 });
    check(true, `desktop: a click on it shows "${await dp.evaluate(() => document.querySelector('#detail h3')!.textContent)}"`);
    await settle(dp);
    await dp.screenshot({ path: OUT + PREFIX + '37_desktop_civilian.png' });
    await dp.keyboard.press('Delete');
    await dp.waitForFunction((id) => !(window as any).murks.view.civilians?.some((c: any) => c.id === id), { timeout: 5000 }, car.id);
    check(true, 'desktop: Del removes the civilian shown');
    await dp.close();
  }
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
