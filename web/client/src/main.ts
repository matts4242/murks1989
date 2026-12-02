// Murks 1989 in the browser. Two ways to play, one page:
//  - with a game server (MRK-46): it runs the simulation; the page draws what your side knows
//    and sends your orders;
//  - the single-player alpha (MRK-50, `npm run build:alpha`): the simulation runs in the page
//    and the computer plays the opposing force.
//
// Mouse: left-click a unit to select it, drag to pan, wheel to zoom.
//        Right-click: move the selected unit there. Shift: careful. Ctrl: assault. Alt: road march.
// Touch: tap selects, drag pans, pinch zooms, press and hold moves the selected unit there.
// Keys:  H hold, Space pause/resume, 1-4 speed, arrows/WASD pan, +/- zoom, C centre on selection.
// URL:   ?seat=0&name=Anna joins at once (tests); &zoom=32 pixels per hex; &at=col,row.
//        In the alpha, ?start begins at once.

import { hexCenterX, hexCenterY, Terrain, type Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import {
  CONTACT_CAP, MODE_NAMES, ORDER_NAMES, PROTOCOL_VERSION, SEAT_NAMES, SPEEDS, UNIT_TYPE_NAMES,
  type ClientMessage, type GameEvent, type SeatInfo, type ServerMessage, type UnitView, type View,
} from '../../shared/protocol.ts';
import { startLocal } from './local.ts';
import { loadServerMap, type LoadedMap } from './mapdata.ts';
import { MapRenderer } from './render.ts';

const SITE = import.meta.env.MODE === 'site'; // the alpha on spiralnet.io
const LOCAL = import.meta.env.MODE === 'alpha' || SITE;
const VERSION = 'alpha 0.1';
const WEATHER = ['clear', 'overcast', 'rain', 'fog', 'snow', 'mist'];
const TERRAIN = ['water', 'open', 'fields', 'forest', 'wetland', 'town', 'farmland with hedges'];
const HOLD_MS = 450;          // press and hold on a touch screen gives the move order
const OUT_VICTORY = 1;
const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const touchScreen = matchMedia('(pointer: coarse)').matches;

const state = {
  send: (_m: ClientMessage) => {},
  seats: [] as SeatInfo[],
  seat: -1,
  side: -1,
  mapFile: '',
  map: null as LoadedMap | null,
  renderer: null as MapRenderer | null,
  view: null as View | null,
  speed: 0,
  pace: 0,
  capped: false,
  selected: -1,
  hover: null as Hex | null,
  dirty: true,
  lastSpeed: 2,
  centred: false,
  outcomeShown: false,
  game: null as Awaited<ReturnType<typeof startLocal>> | null, // the alpha's local game (tests)
};
(window as unknown as { murks: typeof state }).murks = state; // for tests and the console

function send(msg: ClientMessage): void {
  state.send(msg);
}

// ---- server mode -------------------------------------------------------------------------

function connect(): void {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.send = (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
  ws.onopen = () => setConn(true, 'connected');
  ws.onclose = () => {
    setConn(false, 'offline');
    report({ text: 'Connection to the server lost. Reload to rejoin.', notice: true });
  };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data) as ServerMessage);
}

function setConn(ok: boolean, text: string): void {
  const el = $('conn');
  el.textContent = text;
  el.className = ok ? 'good' : 'bad';
}

// ---- alpha: the game in the page ---------------------------------------------------------

async function startAlpha(): Promise<void> {
  $('subtitle').textContent = `${VERSION} · single player · the simulation runs in your browser`;
  $('briefing').classList.remove('hidden');
  for (const el of document.querySelectorAll<HTMLElement>('.touch')) el.classList.toggle('hidden', !touchScreen);
  setConn(true, VERSION);
  $('home-link').classList.toggle('hidden', !SITE);
  const loading = $('loading');
  const start = $<HTMLButtonElement>('start');
  try {
    const game = await startLocal(onMessage, (t) => (loading.textContent = t));
    state.map = game.map;
    state.send = game.send;
    state.game = game;
  } catch (err) {
    loading.textContent = `Could not start: ${err}`;
    return;
  }
  loading.textContent = '';
  start.disabled = false;
  start.textContent = 'Take the contract';
  start.onclick = () => {
    start.disabled = true;
    send({ t: 'join', seat: 0, name: 'You', version: PROTOCOL_VERSION });
  };
  if (params.has('start')) start.click();
}

// ---- messages ----------------------------------------------------------------------------

async function onMessage(m: ServerMessage): Promise<void> {
  switch (m.t) {
    case 'hello':
      state.seats = m.seats;
      state.mapFile = m.map;
      if (LOCAL) break;
      showJoin();
      if (params.has('seat')) join(Number(params.get('seat')), params.get('name') ?? 'Player');
      break;
    case 'welcome':
      state.seat = m.seat;
      state.side = m.side;
      if (!state.map) {
        $('join').classList.add('hidden');
        try {
          state.map = await loadServerMap(state.mapFile, (t) => ($('loading').textContent = t));
        } catch (err) {
          $('loading').textContent = `Could not load the map: ${err}`;
          return;
        }
      }
      startMap();
      break;
    case 'seats':
      state.seats = m.seats;
      showJoin();
      showSeats();
      break;
    case 'clock':
      state.speed = m.speed;
      state.pace = m.pace;
      state.capped = m.capped;
      if (!LOCAL && m.by !== 'server' && state.seat >= 0) {
        report({ text: m.speed === 0 ? `${m.by} paused the game.` : `${m.by} set the speed to ${SPEEDS[m.speed]} min/s.`, notice: true });
      }
      showClock();
      break;
    case 'view':
      state.view = m.view;
      state.speed = m.speed;
      state.pace = m.pace;
      state.capped = m.capped;
      if (!state.centred && state.renderer) centreOnOwn();
      showClock();
      showUnits();
      showDetail();
      showOutcome();
      state.dirty = true;
      break;
    case 'events':
      for (const e of m.events) report(e);
      break;
    case 'order':
      if (m.error) report({ text: m.error, notice: true });
      else {
        const u = unitById(m.unit);
        report({ text: `${u?.name ?? 'Unit'}: order sent, arrives in ${m.delay} min.`, notice: true });
      }
      break;
    case 'notice':
      if (!LOCAL) report({ text: m.text, notice: true });
      break;
    case 'error':
      report({ text: m.text, notice: true });
      $('loading').textContent = m.text;
      break;
  }
}

// ---- joining (server mode) ---------------------------------------------------------------

function showJoin(): void {
  if (state.seat >= 0 || LOCAL) return;
  $('loading').textContent = '';
  $('join').classList.remove('hidden');
  const box = $('seat-buttons');
  box.innerHTML = '';
  state.seats.forEach((s, i) => {
    const b = document.createElement('button');
    b.disabled = s.taken;
    b.innerHTML = `${SEAT_NAMES[i]}<small>${s.taken ? `taken by ${escapeHtml(s.name)}` : i === 0 ? 'The mercenary company: HQ, tanks, mechs, engineers' : 'The 7th Guards Remnant and the bands hunting the company'}</small>`;
    b.onclick = () => join(i, ($('name') as HTMLInputElement).value);
    box.appendChild(b);
  });
}

function join(seat: number, name: string): void {
  send({ t: 'join', seat, name, version: PROTOCOL_VERSION });
  $('join').classList.add('hidden');
  $('loading').textContent = 'Joining';
}

function showSeats(): void {
  if (LOCAL) return;
  $('seats').innerHTML = state.seats
    .map((s, i) => `<span class="${i === state.seat ? 'me' : ''}">${SEAT_NAMES[i]}: ${s.taken ? escapeHtml(s.name) : 'computer'}</span>`)
    .join('');
}

// ---- the map -----------------------------------------------------------------------------

function startMap(): void {
  const map = state.map!;
  const canvas = $<HTMLCanvasElement>('map');
  const r = new MapRenderer(canvas, map.grid, map.info);
  state.renderer = r;
  const fit = () => {
    r.resize(window.innerWidth, window.innerHeight, window.devicePixelRatio || 1);
    document.documentElement.style.setProperty('--bar-h', `${$('bar').offsetHeight}px`);
    state.dirty = true;
  };
  window.addEventListener('resize', fit);
  fit();
  r.setPxPerHex(Number(params.get('zoom') ?? 32));
  const at = params.get('at');
  if (at) {
    const [c, rr] = at.split(',').map(Number);
    r.centerOn(c, rr);
    state.centred = true;
  } else if (state.view) {
    centreOnOwn();
  }
  $('overlay').classList.add('hidden');
  $('briefing').classList.add('hidden');
  for (const id of ['units', 'detail', 'reports']) $(id).classList.remove('hidden');
  $('side-name').textContent = SEAT_NAMES[state.seat];
  if (state.seat !== 0) $('reports').querySelector('h2')!.textContent = 'Messages';
  for (const [btn, panel] of [['btn-units', 'units'], ['btn-reports', 'reports']]) {
    $(btn).onclick = () => {
      $(btn).classList.remove('news');
      const open = !$(panel).classList.contains('open');
      for (const p of ['units', 'reports']) $(p).classList.remove('open');
      $(panel).classList.toggle('open', open);
    };
  }
  showSeats();
  showSpeedButtons();
  bindInput(canvas, r);
  if (LOCAL) report({ text: 'The clock is paused. Give your first orders, then press Space or a speed button.', notice: true });
  requestAnimationFrame(frame);
}

function centreOnOwn(): void {
  const own = state.view?.units.filter((u) => u.own && !u.militia) ?? [];
  if (!own.length || !state.renderer) return;
  const hq = own.find((u) => u.type === 0) ?? own[0];
  state.renderer.centerOn(hq.col, hq.row);
  state.centred = true;
  state.dirty = true;
}

function frame(): void {
  const r = state.renderer!;
  if (state.dirty || r.busy()) {
    state.dirty = false;
    r.draw(state.view?.units ?? [], state.selected, state.hover, state.side);
  }
  requestAnimationFrame(frame);
}

function unitById(id: number): UnitView | undefined {
  return state.view?.units.find((u) => u.id === id && !u.ghost);
}

// ---- input: mouse, touch and pen through pointer events -----------------------------------

function bindInput(canvas: HTMLCanvasElement, r: MapRenderer): void {
  const pointers = new Map<number, { x: number; y: number }>();
  let press: { id: number; x: number; y: number; camX: number; camY: number; moved: boolean; done: boolean; timer: number } | null = null;
  let pinch: { d0: number; pp0: number; wx: number; wy: number } | null = null;

  const endPress = () => {
    if (press) clearTimeout(press.timer);
    press = null;
  };
  const midpoint = () => {
    const [a, b] = [...pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button === 2) {
      orderAt(e.clientX, e.clientY, e);
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, camX: r.camera.x, camY: r.camera.y, moved: false, done: false, timer: 0 };
      if (e.pointerType !== 'mouse') {
        const p = press;
        p.timer = window.setTimeout(() => {
          if (press !== p || p.moved) return;
          p.done = true;
          if (orderAt(p.x, p.y, null)) navigator.vibrate?.(25);
        }, HOLD_MS);
      }
    } else if (pointers.size === 2) {
      endPress();
      const m = midpoint();
      pinch = { d0: Math.max(10, m.d), pp0: r.pxPerHex(), wx: r.toWorldX(m.x), wy: r.toWorldY(m.y) };
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const m = midpoint();
      r.setPxPerHex(pinch.pp0 * (m.d / pinch.d0));
      r.camera.x = pinch.wx - (m.x - r.width / 2) / r.camera.scale;
      r.camera.y = pinch.wy - (m.y - r.height / 2) / r.camera.scale;
      state.dirty = true;
    } else if (press && e.pointerId === press.id) {
      const dx = e.clientX - press.x, dy = e.clientY - press.y;
      if (!press.moved && Math.abs(dx) + Math.abs(dy) > (e.pointerType === 'mouse' ? 4 : 10)) {
        press.moved = true;
        clearTimeout(press.timer);
      }
      if (press.moved) {
        r.camera.x = press.camX - dx / r.camera.scale;
        r.camera.y = press.camY - dy / r.camera.scale;
        state.dirty = true;
      }
    }
    if (e.pointerType === 'mouse') {
      const h = r.hexAt(e.clientX, e.clientY);
      if (h?.col !== state.hover?.col || h?.row !== state.hover?.row) {
        state.hover = h;
        state.dirty = true;
        showStatus();
      }
    }
  });
  const up = (e: PointerEvent) => {
    if (press && e.pointerId === press.id && !press.moved && !press.done && e.type === 'pointerup') {
      const u = r.unitAt(state.view?.units ?? [], e.clientX, e.clientY);
      select(u ? u.id : -1);
      if (e.pointerType !== 'mouse') {
        state.hover = r.hexAt(e.clientX, e.clientY);
        showStatus();
      }
    }
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!press || e.pointerId === press.id || pointers.size === 0) endPress();
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    r.zoomAt(e.clientX, e.clientY, Math.pow(1.0015, -e.deltaY));
    state.dirty = true;
  }, { passive: false });
  window.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).tagName === 'INPUT') return;
    const step = 120 / r.camera.scale;
    switch (e.key) {
      case 'ArrowLeft': case 'a': case 'A': r.camera.x -= step; break;
      case 'ArrowRight': case 'd': case 'D': r.camera.x += step; break;
      case 'ArrowUp': case 'w': case 'W': r.camera.y -= step; break;
      case 'ArrowDown': case 's': case 'S': r.camera.y += step; break;
      case '+': case '=': r.zoomAt(r.width / 2, r.height / 2, 1.25); break;
      case '-': r.zoomAt(r.width / 2, r.height / 2, 0.8); break;
      case 'h': case 'H':
        if (state.selected >= 0) send({ t: 'hold', unit: state.selected });
        break;
      case 'c': case 'C': {
        const u = unitById(state.selected);
        if (u) r.centerOn(u.col, u.row);
        break;
      }
      case ' ':
        e.preventDefault();
        togglePause();
        break;
      case '1': case '2': case '3': case '4':
        send({ t: 'speed', index: Number(e.key) });
        break;
      case 'Escape': select(-1); break;
      default: return;
    }
    state.dirty = true;
  });
}

function togglePause(): void {
  if (state.speed > 0) {
    state.lastSpeed = state.speed;
    send({ t: 'speed', index: 0 });
  } else {
    send({ t: 'speed', index: state.lastSpeed });
  }
}

// A move order for the selected unit to the hex under a screen point. True if one was sent.
function orderAt(sx: number, sy: number, e: MouseEvent | null): boolean {
  const r = state.renderer!;
  const u = unitById(state.selected);
  if (!u || !u.own) return false;
  if (u.militia) {
    report({ text: `${u.name} hold their town and take no orders.`, notice: true });
    return false;
  }
  const h = r.hexAt(sx, sy);
  if (!h) return false;
  const mode = !e ? MoveMode.Hasty : e.shiftKey ? MoveMode.Careful : e.ctrlKey ? MoveMode.Assault : e.altKey ? MoveMode.Road : MoveMode.Hasty;
  send({ t: 'move', unit: u.id, col: h.col, row: h.row, mode });
  return true;
}

function select(id: number): void {
  state.selected = id;
  state.dirty = true;
  showUnits();
  showDetail();
}

// ---- panels ------------------------------------------------------------------------------

function showClock(): void {
  const v = state.view;
  if (v) {
    $('clock').textContent = v.clock + (v.night ? '  night' : '');
    $('weather').textContent = `${WEATHER[v.weather] ?? ''}, visibility ${(v.visibility_m / 1000).toFixed(1)} km`;
  }
  $('contact').classList.toggle('hidden', !state.capped);
  $('contact').textContent = `Contact: held at ${SPEEDS[CONTACT_CAP]} min/s`;
  document.querySelectorAll<HTMLButtonElement>('#speeds button').forEach((b, i) => b.classList.toggle('on', i === state.speed));
}

function showSpeedButtons(): void {
  const box = $('speeds');
  box.innerHTML = '';
  SPEEDS.forEach((s, i) => {
    const b = document.createElement('button');
    b.innerHTML = i === 0 ? 'Pause' : `${s}<span class="u"> min/s</span>`;
    b.title = i === 0 ? 'Pause (Space)' : `${s} game minutes a second (key ${i})`;
    b.onclick = () => send({ t: 'speed', index: i });
    box.appendChild(b);
  });
  showClock();
}

function unitState(u: UnitView): { text: string; pending: boolean } {
  if (u.order_in !== undefined) return { text: `order in ${u.order_in} min`, pending: true };
  if (u.militia) return { text: 'garrison', pending: false };
  if (u.moving) return { text: MODE_NAMES[u.mode ?? 0].toLowerCase(), pending: false };
  return { text: ORDER_NAMES[u.order ?? 0].toLowerCase(), pending: false };
}

let lastUnitList = '';
function showUnits(): void {
  const own = (state.view?.units ?? []).filter((u) => u.own);
  const html = own
    .map((u) => {
      const s = unitState(u);
      return `<li data-id="${u.id}" class="${u.id === state.selected ? 'sel' : ''}"><span class="ty">${UNIT_TYPE_NAMES[u.type]}</span><span>${escapeHtml(u.name ?? '')}</span><span class="st${s.pending ? ' pend' : ''}">${s.text}</span></li>`;
    })
    .join('');
  if (html === lastUnitList) return;
  lastUnitList = html;
  const list = $('unit-list');
  list.innerHTML = html;
  list.querySelectorAll('li').forEach((li) => {
    li.addEventListener('click', () => {
      const id = Number(li.dataset.id);
      select(id);
      const u = unitById(id);
      if (u && state.renderer) state.renderer.centerOn(u.col, u.row);
      $('units').classList.remove('open');
    });
  });
}

const HOW = touchScreen
  ? 'Tap a unit to select it. Press and hold the map to move it there. Drag to pan, pinch to zoom.'
  : 'Right-click to move. Shift careful, Ctrl assault, Alt road march. H holds.';

function showDetail(): void {
  const el = $('detail');
  const u = unitById(state.selected);
  if (!u) {
    el.classList.add('empty');
    el.innerHTML = `<div class="hint">${touchScreen ? 'Tap a unit to select it.' : 'Left-click a unit to select it.'} Orders travel down the chain of command, so they arrive after the command delay.</div>`;
    return;
  }
  el.classList.remove('empty');
  const pct = (v?: number) => (v === undefined ? '-' : `${Math.round(v)}%`);
  if (!u.own) {
    el.innerHTML = `<h3 class="foe">${escapeHtml(u.name ?? 'Enemy')}</h3>
      <div class="eq">${UNIT_TYPE_NAMES[u.type]}, ${u.moving ? 'moving' : 'stationary'}${u.firing ? ', firing' : ''}</div>
      <div class="hint">Seen now. Strength and orders are not known.</div>`;
    return;
  }
  const s = unitState(u);
  el.innerHTML = `<h3>${escapeHtml(u.name ?? '')}</h3>
    <div class="eq">${escapeHtml(u.equipment ?? '')}</div>
    <table>
      <tr><td>Elements</td><td>${u.elements} of ${u.elements_max}</td></tr>
      <tr><td>Strength</td><td>${pct(u.strength)}</td></tr>
      <tr><td>Morale</td><td>${pct(u.morale)}</td></tr>
      <tr><td>Fuel / ammo</td><td>${pct(u.fuel)} / ${pct(u.ammo)}</td></tr>
      <tr><td>Doing</td><td>${s.text}</td></tr>
      <tr><td>Command delay now</td><td>${u.delay} min</td></tr>
    </table>
    <div class="hint">${u.militia ? 'Militia hold their town and take no orders.' : HOW}</div>`;
}

// The contract is won or lost: say so once, and stop the clock in the alpha.
function showOutcome(): void {
  const v = state.view;
  if (!v || v.outcome === 0 || state.outcomeShown || state.seat !== 0) return;
  state.outcomeShown = true;
  if (LOCAL) send({ t: 'speed', index: 0 });
  const won = v.outcome === OUT_VICTORY;
  $('overlay').classList.remove('hidden');
  $('outcome').classList.remove('hidden');
  $('overlay').querySelector('h1')!.textContent = won ? 'Contract fulfilled' : 'Contract lost';
  $('subtitle').textContent = v.clock;
  $('outcome-text').textContent = v.outcome_text;
  $('loading').textContent = '';
  $('again').classList.toggle('hidden', !LOCAL);
  $('again').onclick = () => location.reload();
  $('look').onclick = () => $('overlay').classList.add('hidden');
  report({ text: v.outcome_text, notice: true });
}

function showStatus(): void {
  const h = state.hover;
  const m = state.map;
  if (!h || !m) return;
  const g = m.grid;
  const t = g.terrain(h.col, h.row);
  const town = nearestTown(h);
  $('status').textContent = `${TERRAIN[t] ?? ''}${t === Terrain.Water ? '' : `, ${g.elev(h.col, h.row)} m`}` +
    `   hex ${h.col},${h.row}${town ? `   ${town}` : ''}`;
}

function nearestTown(h: Hex): string {
  const m = state.map!;
  const x = hexCenterX(h.col, h.row), y = hexCenterY(h.row);
  let best = '', bd = Infinity;
  for (const t of m.info.towns) {
    const d = Math.hypot(hexCenterX(t.col, t.row) - x, hexCenterY(t.row) - y);
    if (d < bd) { bd = d; best = t.name; }
  }
  if (bd > 15000) return '';
  return bd < 1000 ? `in ${best}` : `${(bd / 1000).toFixed(0)} km from ${best}`;
}

function report(e: Partial<GameEvent> & { text: string; notice?: boolean }): void {
  const list = $('report-list');
  const li = document.createElement('li');
  if (e.notice) li.className = 'notice';
  else if (e.pause) li.className = 'pause';
  li.innerHTML = `${e.clock ? `<span class="t">${escapeHtml(e.clock.slice(-5))}</span>` : ''}${escapeHtml(e.text)}`;
  list.prepend(li);
  while (list.children.length > 200) list.lastChild?.remove();
  if (e.pause) $('btn-reports').classList.add('news');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

if (LOCAL) startAlpha();
else connect();
