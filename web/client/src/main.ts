// Murks 1989 in the browser. Two ways to play, one page:
//  - with a game server (MRK-46): it runs the simulation; the page draws what your side knows
//    and sends your orders;
//  - the single-player alpha (MRK-50, `npm run build:alpha` / `build:site`): the simulation
//    runs in the page and the computer plays the opposing force.
// Two layouts (MRK-51): phones and tablets get the mobile one (mobile.ts), desktops keep theirs
// (desktop.ts). Both share the state and orders in app.ts; this file starts the game, carries
// the messages, and turns pointer and keys into map moves, taps and orders.
//
// URL: ?seat=0&name=Anna joins at once (server tests); ?start starts the alpha at once;
//      &zoom=32 pixels per hex; &at=col,row; &ui=mobile or desktop forces a layout.

import {
  BREAKS, CCMD, CMD, CMD_NAMES, FIRE, PROTOCOL_VERSION, ROES, SEAT_NAMES, SPEEDS, STANDOFFS, type ServerMessage,
} from '../../shared/protocol.ts';
import {
  TEAM_COLOURS, civiliansShown, decodeInfluence, escapeHtml, orderUnit, placeById, poll, requestInfo, selectionIds, send, sendCmd, sendHold, state, teamOf, togglePause,
  unitById, type Report,
} from './app.ts';
import { onToolsMessage, stopTools, tools, toolsOverlay, toolsPoll } from './maptools.ts';
import { desktopUi } from './desktop.ts';
import { audio, feedback, startFeedback } from './feedbackui.ts';
import type { FeedbackEvent } from './feedback.ts';
import { registerWorker, watchInstall } from './install.ts';
import { prepareLocal, type LocalGame, type ScenarioName } from './local.ts';
import { removeSelection, sandboxNotice, togglePlace } from './sandbox.ts';
import { clearSave, readSave, writeSave } from './saves.ts';
import { loadServerMap } from './mapdata.ts';
import { mobileUi } from './mobile.ts';
import { MapRenderer } from './render.ts';
import type { Ui } from './ui.ts';

const SITE = import.meta.env.MODE === 'site'; // the alpha on spiralnet.io
const LOCAL = import.meta.env.MODE === 'alpha' || SITE;
const VERSION = 'alpha 0.11';
const LEVY_NAMES = ['Food', 'Fuel', 'Cash', 'Men'];
const AUTOSAVE_MIN = 15; // game minutes between autosaves while the clock runs (MRK-53)
const OUT_VICTORY = 1;
const params = new URLSearchParams(location.search);
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const touchScreen = matchMedia('(pointer: coarse)').matches;
const MOBILE = params.get('ui') === 'mobile' || (params.get('ui') !== 'desktop' && (touchScreen || Math.min(innerWidth, innerHeight) < 600));
const ui: Ui = MOBILE ? mobileUi({ local: LOCAL, site: SITE, version: VERSION }) : desktopUi();
(window as unknown as { murks: typeof state }).murks = state; // for tests and the console
(window as unknown as { murksTools: typeof tools }).murksTools = tools;
startFeedback();

if (SITE) {
  watchInstall();
  registerWorker();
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
  for (const el of document.querySelectorAll<HTMLElement>('.touch')) el.classList.toggle('hidden', !MOBILE);
  for (const el of document.querySelectorAll<HTMLElement>('.mouse')) el.classList.toggle('hidden', MOBILE);
  setConn(true, VERSION);
  $('home-link').classList.toggle('hidden', !SITE);
  const loading = $('loading');
  const start = $<HTMLButtonElement>('start');
  let scenario: ScenarioName = 'contract';
  document.querySelectorAll<HTMLButtonElement>('#scenarios .scn').forEach((b) => {
    b.onclick = () => {
      scenario = b.dataset.scn as ScenarioName;
      document.querySelectorAll<HTMLButtonElement>('#scenarios .scn').forEach((x) => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-checked', String(x === b));
      });
    };
  });
  let game: LocalGame;
  const [save] = await Promise.all([
    readSave(),
    prepareLocal(onMessage, (t) => (loading.textContent = t)).then((g) => (game = g)).catch((err) => {
      loading.textContent = `Could not start: ${err}`;
    }),
  ]);
  if (!game!) return;
  state.map = game.map;
  state.game = game;
  loading.textContent = '';
  const begin = (name: ScenarioName, bytes?: Uint8Array) => {
    start.disabled = true;
    ($('continue') as HTMLButtonElement).disabled = true;
    if (!game.begin(name, bytes)) {
      report({ text: 'The saved game is from an older version of the game and could not be loaded. Starting a new one.', notice: true });
    }
    state.send = game.send;
    autosave(game);
    send({ t: 'join', seat: 0, name: 'You', version: PROTOCOL_VERSION });
  };
  if (save) {
    $('continue-box').classList.remove('hidden');
    const saved: ScenarioName = save.scenario === 'influence' || save.scenario === 'sandbox' ? save.scenario : 'contract';
    const label = saved === 'influence' ? 'Sphere of influence' : saved === 'sandbox' ? 'Sandbox' : 'The contract';
    $('continue-note').textContent = `${label}, ${save.clock}${save.version !== __FILES_V__ ? ' (saved by an older version: it may not load)' : ''}.`;
    $('continue').onclick = () => begin(saved, save.bytes);
    $('start-note').classList.remove('hidden');
  }
  start.disabled = false;
  start.textContent = 'Start';
  start.onclick = () => begin(scenario);
  if (params.has('continue') && save) $('continue').click();
  else if (params.has('start')) {
    const pick = params.get('start');
    if (pick === 'influence' || pick === 'sandbox') scenario = pick;
    start.click();
  }
}

// Saves the game in the browser every AUTOSAVE_MIN game minutes while the clock runs, and
// whenever the page is put away (a phone may close it then).
function autosave(game: LocalGame): void {
  let lastTime = -1;
  let busy = false;
  const save = async (why: string) => {
    const v = state.view;
    if (!v || busy || v.time === lastTime || state.outcomeShown) return;
    busy = true;
    lastTime = v.time;
    const ok = await writeSave({ version: __FILES_V__, scenario: game.scenario, time: v.time, clock: v.clock, saved: Date.now(), bytes: game.sim.save() });
    busy = false;
    (state as { lastSave?: { time: number; why: string; ok: boolean } }).lastSave = { time: v.time, why, ok };
  };
  setInterval(() => {
    const v = state.view;
    if (v && state.speed > 0 && v.time - Math.max(lastTime, 0) >= AUTOSAVE_MIN && v.outcome === 0) void save('timer');
  }, 2000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void save('hidden'); });
  window.addEventListener('pagehide', () => void save('pagehide'));
  (window as unknown as { murksSave: () => Promise<void> }).murksSave = () => save('menu');
}

// ---- messages ----------------------------------------------------------------------------

// Every report and notice goes through the feedback manager (feedback.ts): classified, given
// a severity, folded when repeated, then shown by the layout and heard and felt by the
// presenters. `fb`: an event the manager already made (orders sent or refused).
function report(r: Report, fb?: FeedbackEvent): void {
  const e = fb ?? feedback.report(r);
  ui.report({ ...r, fb: e });
}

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
      audio.ambience(m.speed > 0);
      if (!LOCAL && m.by !== 'server' && state.seat >= 0) {
        report({ text: m.speed === 0 ? `${m.by} paused the game.` : `${m.by} set the speed to ${SPEEDS[m.speed]} min/s.`, notice: true });
      }
      if (state.renderer) ui.onClock();
      break;
    case 'view':
      state.view = m.view;
      state.speed = m.speed;
      state.pace = m.pace;
      state.capped = m.capped;
      audio.ambience(m.speed > 0);
      // Orders reaching their units (feedback.ts): "order received" on the unit and the map.
      if (state.seat >= 0) for (const e of feedback.observeView(m.view)) ui.report({ text: e.message, unit: e.unit, clock: e.clock, fb: e });
      if (!state.centred && state.renderer) centreOnOwn();
      if (state.renderer) ui.onView();
      showOutcome();
      state.dirty = true;
      break;
    case 'events':
      for (const e of m.events) report(e);
      break;
    case 'order': {
      if (m.error) {
        report({ text: m.error, notice: true, unit: m.unit }, feedback.orderFailed(m.unit, m.error));
        break;
      }
      const u = unitById(m.unit);
      const t = teamOf(u);
      const who = u && t && u.leader && m.kind !== 'follow' ? t.name : u?.name ?? 'Unit';
      const what = m.kind === 'follow' ? `will follow ${unitById(m.target ?? -1)?.name ?? 'them'}` : m.kind === 'hold' ? 'told to hold' : 'order sent';
      const text = `${who}: ${what}, arrives in ${m.delay} min.`;
      report({ text, notice: true, unit: m.unit }, feedback.orderSent(m.unit, m.delay, text, m.kind !== 'hold'));
      requestInfo(selectionIds()); // the order on its way: Insist opens up even while paused
      break;
    }
    case 'cmd': {
      const what = m.kind === CMD.Fire ? `Fire: ${ROES[m.arg]?.name}` : m.kind === CMD.Break ? `Break contact: ${BREAKS[m.arg]?.name.toLowerCase()}`
        : m.kind === CMD.Standoff ? `Stand-off: ${STANDOFFS.find((s) => s.value === m.arg)?.name ?? m.arg}` : m.kind === CMD.Pool ? `Fire support pool ${m.arg}`
        : CMD_NAMES[m.kind] ?? 'Order';
      if (m.count === 0) {
        const text = `${what}: ${m.failed[0]?.why || 'not possible for this unit.'}`;
        report({ text, notice: true }, feedback.orderFailed(m.failed[0]?.unit ?? -1, text));
      } else {
        // Orders that move the platoons are followed to the end; the standing orders only to the unit.
        if (m.kind < CMD.Reinforce) {
          const failed = new Set(m.failed.map((f) => f.unit));
          for (const id of selectionIds()) if (!failed.has(id)) feedback.trackOrder(id, m.hi, m.kind !== CMD.Dismount && m.kind !== CMD.Mount);
        }
        const n = m.count + m.failed.length > 1 ? `${m.count} platoon${m.count === 1 ? '' : 's'}, ` : '';
        const when = m.kind === CMD.Build ? 'work starts now (24 hours if they stay)' : m.hi <= 0 ? 'at once' : m.lo === m.hi ? `arrives in ${m.lo} min` : `arrives in ${m.lo}-${m.hi} min`;
        report({ text: `${what}: ${n}${when}.`, notice: true });
        requestInfo(selectionIds());
      }
      break;
    }
    case 'info':
      state.info.set(m.unit, m.info);
      ui.onInfo?.(m.unit);
      break;
    case 'planbox':
    case 'plankey':
    case 'sight':
    case 'ruler':
    case 'hexinfo':
    case 'marks':
    case 'grid':
    case 'mark':
      onToolsMessage(m);
      if (m.t === 'mark') report({ text: m.result >= 0 ? (m.op === 1 ? 'Marking added.' : m.op === 3 ? 'Marking deleted.' : m.op === 4 ? 'All markings cleared.' : 'Marking renamed.') : m.result === -2 ? 'Markings are the company\u2019s.' : 'Could not change the markings (off the map, or 500 already).', notice: true });
      ui.onMapTools?.();
      break;
    case 'plan':
      if (m.seq === state.planSeq) {
        state.plan = m.data;
        ui.onPlan?.();
        state.dirty = true;
      }
      break;
    case 'company':
      state.company = m.data;
      ui.onCompany?.();
      state.dirty = true;
      break;
    case 'firestate':
      state.fire = m.data;
      ui.onCompany?.();
      state.dirty = true;
      break;
    case 'sbstate':
      state.sandbox = m.data;
      ui.onCompany?.();
      break;
    case 'civinfo':
      if (m.data.id === state.civ) {
        state.civInfo = m.data;
        ui.onCivilian?.();
      }
      break;
    case 'sandbox':
      report({ text: sandboxNotice(m), notice: true });
      ui.onCompany?.();
      break;
    case 'influence':
      decodeInfluence(m.data);
      state.dirty = true;
      break;
    case 'ccmd': {
      const place = placeById(m.a)?.name ?? '';
      const ok = m.result >= 0;
      const what = m.kind === CCMD.Training ? (m.b ? `Militia training in ${place}` : `Training stopped in ${place}`)
        : m.kind === CCMD.Engineers ? `Engineers training in ${place}` : m.kind === CCMD.Levy ? `${LEVY_NAMES[m.b] ?? 'Levy'} levied in ${place}`
        : m.kind === CCMD.Route ? `Supply route from ${place}` : 'Supply route cancelled';
      report({ text: ok ? `${what}.` : `${what.split(' in ')[0].split(' from ')[0]}: ${m.why || 'not possible.'}`, notice: true });
      send({ t: 'company' });
      break;
    }
    case 'fire': {
      const ok = m.result >= 0;
      const what = m.kind === FIRE.Call ? 'Call for fire' : m.kind === FIRE.Blind ? 'Blind fire' : m.kind === FIRE.Cancel ? 'Fire mission cancelled'
        : m.kind === FIRE.Prioritise ? 'Fire mission moved to the front' : m.kind === FIRE.FirePlan ? 'Fire plan' : 'Fire plan deleted';
      report({ text: ok ? (m.kind === FIRE.FirePlan ? `${what}: ${m.result} call${m.result === 1 ? '' : 's'} for fire made.` : m.kind <= 2 ? `${what}: sent to the guns.` : `${what}.`) : `${what}: ${m.why || 'not possible.'}`, notice: true });
      send({ t: 'firestate' });
      break;
    }
    case 'garage': {
      const what = m.op === 2 ? 'Garage work cancelled' : m.kind === 1 ? 'A new tank platoon ordered' : m.kind === 2 ? 'A new mech platoon ordered' : 'Vehicles ordered';
      report({ text: m.result >= 0 ? `${what}.` : `${m.op === 2 ? 'Cancel' : 'Garage'}: ${m.why || 'not possible.'}`, notice: true });
      send({ t: 'company' });
      break;
    }
    case 'fireplan':
      report({ text: m.result >= 0 ? 'Fire plan saved.' : `Fire plan: ${m.why || 'not possible.'}`, notice: true });
      send({ t: 'firestate' });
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
  if (LOCAL || MOBILE) return;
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
  window.visualViewport?.addEventListener('resize', fit);
  ui.start();
  fit();
  r.setPxPerHex(Number(params.get('zoom') ?? (MOBILE ? 40 : 32)));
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
  showSeats();
  bindInput(canvas, r);
  if (state.view) ui.onView();
  if (LOCAL) report({ text: MOBILE ? 'The clock is paused. Give your first orders, then press play.' : 'The clock is paused. Give your first orders, then press Space or a speed button.', notice: true });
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

function chunk(a: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < a.length; i += 2) out.push([a[i], a[i + 1]]);
  return out;
}

let pulsing = false;
function frame(): void {
  const r = state.renderer!;
  poll();
  toolsPoll(r);
  const pulses = feedback.pulses(); // located alerts and orders reaching their units, for a few seconds
  if (state.dirty || r.busy() || pulses.length || pulsing) {
    pulsing = pulses.length > 0;
    state.dirty = false;
    const sel = new Set(selectionIds());
    if (state.inspect >= 0) sel.add(state.inspect);
    const ou = orderUnit();
    const follow = state.followTarget >= 0 ? unitById(state.followTarget) : undefined;
    const pick = state.pick;
    let n = 0;
    const planTargets = [
      ...(state.fire?.plans ?? []).flatMap((p) => p.fired_at >= 0 && pick?.kind !== 'plan' ? [] : chunk(p.targets).map((t, i) => ({ col: t[0], row: t[1], label: `${p.name} ${i + 1}`, live: false }))),
      ...(pick?.kind === 'plan' ? pick.targets.map((t) => ({ col: t[0], row: t[1], label: `T${++n}`, live: true })) : []),
    ];
    r.draw(state.view?.units ?? [], sel, state.hover, state.side, {
      places: state.company?.places,
      routes: state.company?.routes,
      influence: state.layers.influence ? state.influence : null,
      fires: state.fire?.requests.map((q) => ({ col: q.col, row: q.row, firing: q.state === 'firing', blind: q.blind })),
      planTargets,
      routePick: pick?.kind === 'route' ? { source: pick.source } : null,
      tools: toolsOverlay(),
      civilians: civiliansShown(),
      civSelected: state.civ,
      pulses,
      dest: state.pending && ou ? { from: ou, col: state.pending.col, row: state.pending.row, mode: state.pending.mode } : undefined,
      waypoints: ou ? state.waypoints.map((w) => ({ col: w[0], row: w[1], mode: w[2] })) : undefined,
      routeFrom: ou ? { col: ou.col, row: ou.row } : undefined,
      routePath: state.plan?.path,
      follow: follow && ou ? { from: ou, to: follow } : undefined,
      teamColour: (u) => {
        const t = teamOf(u);
        return t ? TEAM_COLOURS[t.color % 8] : undefined;
      },
    });
  }
  requestAnimationFrame(frame);
}

// ---- input: mouse, touch and pen through pointer events -----------------------------------

function bindInput(canvas: HTMLCanvasElement, r: MapRenderer): void {
  let hoverCiv = -1;
  const pointers = new Map<number, { x: number; y: number }>();
  let press: { id: number; x: number; y: number; camX: number; camY: number; moved: boolean; touch: boolean } | null = null;
  let pinch: { d0: number; pp0: number; wx: number; wy: number } | null = null;
  let lastTap = { t: 0, x: 0, y: 0 };

  const midpoint = () => {
    const [a, b] = [...pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button === 2) {
      ui.secondary?.(e.clientX, e.clientY, e);
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, camX: r.camera.x, camY: r.camera.y, moved: false, touch: e.pointerType !== 'mouse' };
    } else if (pointers.size === 2) {
      press = null;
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
      if (!press.moved && Math.abs(dx) + Math.abs(dy) > (press.touch ? 10 : 4)) press.moved = true;
      if (press.moved) {
        r.camera.x = press.camX - dx / r.camera.scale;
        r.camera.y = press.camY - dy / r.camera.scale;
        state.dirty = true;
      }
    }
    if (e.pointerType === 'mouse') {
      const h = r.hexAt(e.clientX, e.clientY);
      // The civilian counter under the mouse (MRK-75): drawn off the hex centre, so it can
      // sit over the next hex.
      const civ = r.civilianAt(civiliansShown(), e.clientX, e.clientY)?.id ?? -1;
      if (h?.col !== state.hover?.col || h?.row !== state.hover?.row || civ !== hoverCiv) {
        state.hover = h;
        hoverCiv = civ;
        state.dirty = true;
        ui.hover?.(h, civ);
      }
    }
  });
  const up = (e: PointerEvent) => {
    if (press && e.pointerId === press.id && !press.moved && e.type === 'pointerup') {
      // Two quick taps on open map zoom in there (touch); a single tap goes to the layout.
      const now = performance.now();
      const dbl = press.touch && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30 &&
        !state.pending && state.followTarget < 0 && !r.unitAt(state.view?.units ?? [], e.clientX, e.clientY);
      lastTap = { t: dbl ? 0 : now, x: e.clientX, y: e.clientY };
      if (dbl) {
        r.zoomAt(e.clientX, e.clientY, 1.8);
        state.dirty = true;
      } else {
        ui.tap(e.clientX, e.clientY, press.touch);
      }
    }
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!press || e.pointerId === press.id || pointers.size === 0) press = null;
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
      case 'h': case 'H': sendHold(); break;
      case 'i': case 'I': sendCmd(CMD.Insist); break; // the officers carry out the orders as given
      case 'Insert': // the sandbox (MRK-57): placing on or off
        if (togglePlace()) ui.onSelection();
        break;
      case 'Delete': // the sandbox: remove the selection
        if (removeSelection()) ui.onSelection();
        break;
      case 'c': case 'C': {
        const u = orderUnit();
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
      case 'Escape':
        stopTools();
        state.pick = null;
        state.waypoints = [];
        state.selected = -1;
        state.pending = null;
        state.followTarget = -1;
        state.inspect = -1;
        state.civ = -1;
        ui.onSelection();
        break;
      default: return;
    }
    state.dirty = true;
  });
}

// The contract is won or lost: say so once, and stop the clock in the alpha.
function showOutcome(): void {
  const v = state.view;
  if (!v || v.outcome === 0 || state.outcomeShown || state.seat !== 0) return;
  state.outcomeShown = true;
  if (LOCAL) {
    send({ t: 'speed', index: 0 });
    void clearSave(); // a finished contract is not one to continue
  }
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

if (LOCAL) startAlpha();
else connect();
