// Murks 1989 in the browser (MRK-46): connects to the game server, draws what your side
// knows and sends your orders. The simulation runs on the server only.
//
// Mouse: left-click a unit to select it, drag to pan, wheel to zoom.
//        Right-click: move the selected unit there. Shift: careful. Ctrl: assault. Alt: road march.
// Keys:  H hold, Space pause/resume, 1-4 speed, arrows/WASD pan, +/- zoom, C centre on selection.
// URL:   ?seat=0&name=Anna joins at once (tests); &zoom=32 pixels per hex; &at=col,row.

import { hexCenterX, hexCenterY, Terrain, type Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import {
  CONTACT_CAP, MODE_NAMES, ORDER_NAMES, PROTOCOL_VERSION, SEAT_NAMES, SPEEDS, UNIT_TYPE_NAMES,
  type ClientMessage, type GameEvent, type SeatInfo, type ServerMessage, type UnitView, type View,
} from '../../shared/protocol.ts';
import { loadMap, type LoadedMap } from './mapdata.ts';
import { MapRenderer } from './render.ts';

const WEATHER = ['clear', 'overcast', 'rain', 'fog', 'snow', 'mist'];
const TERRAIN = ['water', 'open', 'fields', 'forest', 'wetland', 'town', 'farmland with hedges'];
const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const state = {
  ws: null as WebSocket | null,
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
  lastSpeed: 1,
  centred: false,
};
(window as unknown as { murks: typeof state }).murks = state; // for tests and the console

// ---- connection --------------------------------------------------------------------------

function send(msg: ClientMessage): void {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function connect(): void {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => setConn(true);
  ws.onclose = () => {
    setConn(false);
    report({ text: 'Connection to the server lost. Reload to rejoin.', notice: true });
  };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data) as ServerMessage);
}

function setConn(ok: boolean): void {
  const el = $('conn');
  el.textContent = ok ? 'connected' : 'offline';
  el.className = ok ? 'good' : 'bad';
}

async function onMessage(m: ServerMessage): Promise<void> {
  switch (m.t) {
    case 'hello':
      state.seats = m.seats;
      state.mapFile = m.map;
      showJoin();
      if (params.has('seat')) join(Number(params.get('seat')), params.get('name') ?? 'Player');
      break;
    case 'welcome':
      state.seat = m.seat;
      state.side = m.side;
      $('overlay').classList.remove('hidden');
      $('join').classList.add('hidden');
      try {
        state.map = await loadMap(state.mapFile, (t) => ($('loading').textContent = t));
      } catch (err) {
        $('loading').textContent = `Could not load the map: ${err}`;
        return;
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
      if (m.by !== 'server' && state.seat >= 0) report({ text: m.speed === 0 ? `${m.by} paused the game.` : `${m.by} set the speed to ${SPEEDS[m.speed]} min/s.`, notice: true });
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
      report({ text: m.text, notice: true });
      break;
    case 'error':
      report({ text: m.text, notice: true });
      $('loading').textContent = m.text;
      break;
  }
}

// ---- joining -----------------------------------------------------------------------------

function showJoin(): void {
  if (state.seat >= 0) return;
  $('loading').classList.add('hidden');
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
  $('loading').classList.remove('hidden');
  $('loading').textContent = 'Joining';
}

function showSeats(): void {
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
  for (const id of ['units', 'detail', 'reports']) $(id).classList.remove('hidden');
  $('side-name').textContent = SEAT_NAMES[state.seat];
  if (state.seat !== 0) $('reports').querySelector('h2')!.textContent = 'Messages';
  showSeats();
  showSpeedButtons();
  bindInput(canvas, r);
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

// ---- input -------------------------------------------------------------------------------

function bindInput(canvas: HTMLCanvasElement, r: MapRenderer): void {
  let drag: { x: number; y: number; cx: number; cy: number; moved: boolean } | null = null;
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('mousedown', (e) => {
    if (e.button === 0) drag = { x: e.clientX, y: e.clientY, cx: r.camera.x, cy: r.camera.y, moved: false };
    if (e.button === 2) orderAt(e.clientX, e.clientY, e);
  });
  window.addEventListener('mousemove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) {
        r.camera.x = drag.cx - dx / r.camera.scale;
        r.camera.y = drag.cy - dy / r.camera.scale;
        state.dirty = true;
      }
    }
    if (e.target === canvas) {
      const h = r.hexAt(e.clientX, e.clientY);
      if (h?.col !== state.hover?.col || h?.row !== state.hover?.row) {
        state.hover = h;
        state.dirty = true;
        showStatus();
      }
    }
  });
  window.addEventListener('mouseup', (e) => {
    if (e.button === 0 && drag && !drag.moved && e.target === canvas) {
      const u = r.unitAt(state.view?.units ?? [], e.clientX, e.clientY);
      select(u ? u.id : -1);
    }
    drag = null;
  });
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
        if (state.speed > 0) {
          state.lastSpeed = state.speed;
          send({ t: 'speed', index: 0 });
        } else send({ t: 'speed', index: state.lastSpeed });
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

function orderAt(sx: number, sy: number, e: MouseEvent): void {
  const r = state.renderer!;
  const u = unitById(state.selected);
  if (!u || !u.own) return;
  if (u.militia) return report({ text: `${u.name} hold their town and take no orders.`, notice: true });
  const h = r.hexAt(sx, sy);
  if (!h) return;
  const mode = e.shiftKey ? MoveMode.Careful : e.ctrlKey ? MoveMode.Assault : e.altKey ? MoveMode.Road : MoveMode.Hasty;
  send({ t: 'move', unit: u.id, col: h.col, row: h.row, mode });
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
  $('contact').textContent = `CONTACT: speed held at ${SPEEDS[CONTACT_CAP]} min/s`;
  document.querySelectorAll<HTMLButtonElement>('#speeds button').forEach((b, i) => b.classList.toggle('on', i === state.speed));
}

function showSpeedButtons(): void {
  const box = $('speeds');
  box.innerHTML = '';
  SPEEDS.forEach((s, i) => {
    const b = document.createElement('button');
    b.textContent = i === 0 ? 'Pause' : `${s} min/s`;
    b.title = i === 0 ? 'Space' : `Key ${i}`;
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
    });
  });
}

function showDetail(): void {
  const el = $('detail');
  const u = unitById(state.selected);
  if (!u) {
    el.innerHTML = `<div class="hint">Left-click a unit to select it. Right-click the map to move it there:
      Shift careful, Ctrl assault, Alt road march. H holds. Orders travel down the chain of command, so they arrive after the command delay.</div>`;
    return;
  }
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
    <div class="hint">${u.militia ? 'Militia hold their town and take no orders.' : 'Right-click to move. Shift careful, Ctrl assault, Alt road march. H holds.'}</div>`;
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
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

connect();
