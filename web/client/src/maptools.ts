// Map tools (MRK-56) for both layouts: planning layers (going, cover, slope, line of sight) with
// their colour keys, the 1 km grid, the ruler with travel times and the elevation profile, map
// markings (objectives, phase lines, target reference points, notes, no-fire areas) and the
// terrain intelligence of a tapped hex. The answers come from the simulation (the rules' own
// figures); this module keeps them, builds the pages and the cards, and turns taps into picks.

import { HEX_SIZE, HEX_WIDTH, ROW_SPACING, hexCenterX, hexCenterY, type Hex } from '../../shared/hex.ts';
import {
  EYES, MARK, MARK_NAMES, PLAN, type HexInfo, type Mark, type PlanKeyData, type Profile, type RulerData, type ServerMessage,
} from '../../shared/protocol.ts';
import { escapeHtml, send, state, unitById } from './app.ts';
import type { MapRenderer as Renderer } from './render.ts';

const LAYERS: { mode: number; name: string }[] = [
  { mode: PLAN.Off, name: 'Off' },
  { mode: PLAN.GoingTracked, name: 'Going: tracked' },
  { mode: PLAN.GoingWheeled, name: 'Going: wheeled' },
  { mode: PLAN.GoingFoot, name: 'Going: on foot' },
  { mode: PLAN.Cover, name: 'Cover' },
  { mode: PLAN.Slope, name: 'Slope' },
  { mode: PLAN.Sight, name: 'Line of sight' },
];
const RULER_MODES = [{ v: 0, name: 'Move' }, { v: 1, name: 'Road march' }, { v: 2, name: 'Deliberate' }];
const SLOPES = ['level', 'gentle', 'moderate', 'steep', 'very steep'];
const MARK_PREFIX = ['OBJ', 'PL', 'TRP', '', 'NFA'];
const MOB_COLOURS = ['#ffd04a', '#7fd1ff', '#9be07a'];

// A layer image: one cell per hex (or per `step` hexes), drawn as bricks so odd rows sit half a
// hex over, as the hexes do.
export interface Brick { col: number; row: number; step: number; canvas: HTMLCanvasElement }

export const tools = {
  layer: 0 as number,                 // PLAN mode shown
  eye: 3,                             // eye height for line of sight and the ruler's sight line
  grid: false,                        // 1 km grid with grid references
  box: null as (Brick & { mode: number; w: number; h: number }) | null,
  boxAsked: '',                       // the request on its way (key), and when
  boxAt: 0,
  keys: new Map<number, PlanKeyData>(),
  sight: null as (Brick & { from: Hex; eye: number; seen: number; total: number }) | null,
  sightFrom: null as Hex | null,
  sightAsked: '',
  origin: null as { e0: number; n0: number } | null,
  marks: [] as Mark[],
  marksAsked: false,
  hex: null as HexInfo | null,        // terrain intelligence of the hex last asked for
  hexAsked: '',
  // The ruler: tap the start, then the end; the answer shows in the card until put away.
  ruler: null as { a: Hex; b: Hex | null; mode: number; mob: number; data: RulerData | null } | null,
  rulerArmed: false,                  // the ruler is out with no start yet: the next tap is it
  // A marking being placed: its kind, its points (world metres), then its name.
  mark: null as { kind: number; pts: number[]; naming: boolean; name: string } | null,
  renaming: -1,                       // the marking whose name is being edited in the Map page
};

export function toolActive(): boolean {
  return tools.rulerArmed || !!tools.ruler || !!tools.mark;
}

export function stopTools(): void {
  tools.rulerArmed = false;
  tools.ruler = null;
  tools.mark = null;
}

// ---- keeping the answers fresh -----------------------------------------------------------

// Called every frame: asks for what the shown tools need when it changed.
export function toolsPoll(r: Renderer): void {
  if (state.seat < 0 || !state.view) return;
  if (!tools.marksAsked && state.seat === 0) {
    tools.marksAsked = true;
    send({ t: 'marks' });
  }
  if (tools.grid && !tools.origin) {
    tools.origin = { e0: NaN, n0: NaN };
    send({ t: 'grid' });
  }
  const mode = tools.layer;
  if (mode > PLAN.Off && mode < PLAN.Sight) {
    if (!tools.keys.has(mode)) {
      tools.keys.set(mode, {});
      send({ t: 'plankey', mode });
    }
    // The visible hexes, and a box twice as wide and high round them, at most 320 cells a side.
    const c0 = Math.floor(r.toWorldX(0) / HEX_WIDTH), c1 = Math.ceil(r.toWorldX(r.width) / HEX_WIDTH);
    const r0 = Math.floor((r.toWorldY(0) - HEX_SIZE) / ROW_SPACING), r1 = Math.ceil((r.toWorldY(r.height) - HEX_SIZE) / ROW_SPACING);
    const vw = c1 - c0, vh = r1 - r0;
    const step = Math.max(1, Math.ceil((Math.max(vw, vh) * 2) / 320));
    const b = tools.box;
    const covers = b && b.mode === mode && c0 >= b.col && r0 >= b.row && c1 <= b.col + b.w * b.step && r1 <= b.row + b.h * b.step;
    const fineEnough = b && b.step <= step * 1.5 + 0.01 && b.step * 3 >= step;
    if (!covers || !fineEnough) {
      const col = Math.max(0, c0 - Math.ceil(vw / 2)), row = Math.max(0, r0 - Math.ceil(vh / 2));
      const w = Math.ceil((vw * 2) / step) + 2, h = Math.ceil((vh * 2) / step) + 2;
      const key = `${mode}:${col}:${row}:${step}`;
      const t = performance.now();
      if (key !== tools.boxAsked && t - tools.boxAt > 250) {
        tools.boxAsked = key;
        tools.boxAt = t;
        send({ t: 'planbox', mode, col, row, w, h, step });
      }
    }
  }
  if (mode === PLAN.Sight) {
    if (!tools.keys.has(mode)) {
      tools.keys.set(mode, {});
      send({ t: 'plankey', mode });
    }
    const sel = unitById(state.selected);
    const from = sel ? { col: sel.col, row: sel.row } : tools.sightFrom ?? r.hexAt(r.width / 2, r.height / 2);
    if (from) {
      const key = `${from.col}:${from.row}:${tools.eye}`;
      if (key !== tools.sightAsked) {
        tools.sightAsked = key;
        send({ t: 'sight', col: from.col, row: from.row, eye: tools.eye });
      }
    }
  }
}

function brick(col: number, row: number, step: number, w: number, h: number, colour: (i: number) => number[] | null): Brick {
  const canvas = document.createElement('canvas');
  canvas.width = w * 2 + 1;
  canvas.height = h;
  const c = canvas.getContext('2d')!;
  const img = c.createImageData(canvas.width, canvas.height);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    const shift = step === 1 ? (row + y) & 1 : 0;
    for (let x = 0; x < w; x++) {
      const rgba = colour(y * w + x);
      if (!rgba) continue;
      for (let k = 0; k < 2; k++) {
        const o = (y * canvas.width + x * 2 + shift + k) * 4;
        d[o] = rgba[0]; d[o + 1] = rgba[1]; d[o + 2] = rgba[2]; d[o + 3] = rgba[3];
      }
    }
  }
  c.putImageData(img, 0, 0);
  return { col, row, step, canvas };
}

const tint = (hex: string) => [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2), 16));
function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// The answers. True when the message was one of the map tools'.
export function onToolsMessage(m: ServerMessage): boolean {
  switch (m.t) {
    case 'planbox': {
      const d = m.data;
      if (d.mode === undefined || !d.idx || !d.palette || !d.w || !d.h) return true;
      if (d.mode !== tools.layer) return true;
      const pal = d.palette.map(tint);
      const idx = b64(d.idx);
      tools.box = { ...brick(d.col ?? 0, d.row ?? 0, d.step ?? 1, d.w, d.h, (i) => (idx[i] ? pal[idx[i]] : null)), mode: d.mode, w: d.w, h: d.h };
      tools.boxAsked = '';
      break;
    }
    case 'plankey':
      tools.keys.set(m.mode, m.data);
      break;
    case 'sight': {
      const d = m.data;
      if (!d.mask || !d.w || !d.h) {
        tools.sight = null;
        break;
      }
      const mask = b64(d.mask);
      const seen = [255, 232, 120, 105], dead = [8, 12, 40, 135];
      tools.sight = {
        ...brick(d.col ?? 0, d.row ?? 0, 1, d.w, d.h, (i) => (mask[i] === 2 ? seen : mask[i] === 1 ? dead : null)),
        from: { col: d.from_col ?? 0, row: d.from_row ?? 0 }, eye: d.eye ?? 3, seen: d.seen ?? 0, total: d.total ?? 0,
      };
      break;
    }
    case 'ruler':
      if (tools.ruler) tools.ruler.data = m.data;
      break;
    case 'hexinfo':
      tools.hex = m.data;
      break;
    case 'marks':
      tools.marks = m.data.marks ?? [];
      break;
    case 'grid':
      tools.origin = m.data;
      break;
    case 'mark':
      break;
    default:
      return false;
  }
  state.dirty = true;
  return true;
}

export function askHex(h: Hex): void {
  const key = `${h.col}:${h.row}`;
  if (key === tools.hexAsked) return;
  tools.hexAsked = key;
  tools.hex = null;
  send({ t: 'hexinfo', col: h.col, row: h.row });
}

function askRuler(): void {
  const r = tools.ruler;
  if (!r?.b) return;
  r.data = null;
  send({ t: 'ruler', a: [r.a.col, r.a.row], b: [r.b.col, r.b.row], mode: r.mode, eye: tools.eye });
}

// ---- taps during a tool ------------------------------------------------------------------

// A tap on the map while the ruler or a marking is out. True when it was the tool's.
export function toolsTap(h: Hex): boolean {
  if (tools.rulerArmed) {
    rulerStart(h);
    return true;
  }
  const r = tools.ruler;
  if (r) {
    if (!r.b && (h.col !== r.a.col || h.row !== r.a.row)) {
      r.b = { col: h.col, row: h.row };
      askRuler();
    } else if (r.b) {
      tools.ruler = { a: { col: h.col, row: h.row }, b: null, mode: r.mode, mob: r.mob, data: null };
    }
    state.dirty = true;
    return true;
  }
  const m = tools.mark;
  if (m && !m.naming) {
    m.pts.push(Math.round(hexCenterX(h.col, h.row)), Math.round(hexCenterY(h.row)));
    if (m.kind !== MARK.PhaseLine) startNaming(m);
    state.dirty = true;
    return true;
  }
  return false;
}

function nextNumber(kind: number): number {
  let n = 0;
  for (const mk of tools.marks) {
    if (mk.kind !== kind) continue;
    const parts = mk.name.split(' ');
    if (parts.length === 2 && /^\d+$/.test(parts[1])) n = Math.max(n, Number(parts[1]));
  }
  return n + 1;
}

function startNaming(m: NonNullable<typeof tools.mark>): void {
  m.naming = true;
  const n = nextNumber(m.kind);
  m.name = m.kind === MARK.Note ? '' : m.kind === MARK.Trp ? `TRP ${String(n).padStart(2, '0')}` : `${MARK_PREFIX[m.kind]} ${n}`;
}

// ---- pages and cards ---------------------------------------------------------------------

const seg = (attr: string, list: { v: number; name: string }[], cur: number) =>
  `<div class="o-seg-row">${list.map((o) => `<button data-${attr}="${o.v}" class="${o.v === cur ? 'on' : ''}">${o.name}</button>`).join('')}</div>`;
const btn = (attrs: string, label: string, hint = '', disabled = false) =>
  `<button class="o-btn" ${attrs}${disabled ? ' disabled' : ''}><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</button>`;

function keyHtml(mode: number): string {
  const k = tools.keys.get(mode);
  if (!k?.key) return '';
  return `<div class="t-key">${k.key.map((row) => {
    const [r, g, b, a] = tint(row.tint);
    const sw = a ? `<i style="background:rgba(${r},${g},${b},${Math.max(0.35, a / 255).toFixed(2)})"></i>` : '<i class="none"></i>';
    return `<div>${sw}<span><b>${escapeHtml(row.label)}</b>${row.note ? `<small>${escapeHtml(row.note)}</small>` : ''}</span></div>`;
  }).join('')}</div>`;
}

export function mapSheetHtml(): string {
  const s = tools.sight;
  const sel = unitById(state.selected);
  const sightNote = tools.layer === PLAN.Sight
    ? `<p class="o-note">From ${sel ? escapeHtml(sel.name ?? 'the selected unit') : 'the hex you last tapped (or the middle of the map)'} at ${tools.eye} m${s ? `: <b>${s.seen}</b> of ${s.total} hexes within 12 km in sight of a vehicle-high target` : ''}. Tap the map to look from elsewhere.</p>
      <div class="o-seg"><div class="o-seg-label">Eye height</div>${seg('eye', EYES.map(([v, n]) => ({ v, name: n })), tools.eye)}</div>`
    : '';
  const marks = state.seat === 0
    ? `<div class="o-h">Markings (${tools.marks.length})</div>
      ${tools.marks.map((m) => tools.renaming === m.i
        ? `<div class="t-mark"><input class="t-name" data-rename-input="${m.i}" value="${escapeHtml(m.name)}" maxlength="80"><div class="o-grid">${btn(`data-mark-save="${m.i}"`, 'Save')}${btn('data-mark-cancel="1"', 'Cancel')}</div></div>`
        : `<div class="t-mark"><div><span class="t-kind k${m.kind}">${MARK_NAMES[m.kind] ?? ''}</span> <b>${escapeHtml(m.name || '(no text)')}</b></div>
          <div class="o-grid t3">${btn(`data-mark-show="${m.i}"`, 'Show')}${btn(`data-mark-rename="${m.i}"`, 'Rename')}${btn(`data-mark-delete="${m.i}"`, 'Delete')}</div></div>`).join('') || '<p class="o-note">None yet. They are your own notes on the map and are kept with the game; a no-fire area also keeps the company’s guns off the ground within 1 km of it.</p>'}
      ${tools.marks.length ? `<div class="o-grid">${btn('data-mark-clear="1"', 'Clear all markings')}</div>` : ''}`
    : '';
  return `<div class="o-h">Planning layer</div>
    ${seg('layer', LAYERS.map((l) => ({ v: l.mode, name: l.name })), tools.layer)}
    ${sightNote}
    ${keyHtml(tools.layer)}
    <div class="o-h">On the map</div>
    <div class="o-grid">
      ${btn('data-tool="grid"', tools.grid ? '1 km grid: on' : '1 km grid: off', 'grid squares with references')}
      ${state.view?.objective?.points !== undefined ? btn('data-tool="influence"', state.layers.influence ? 'Influence: on' : 'Influence: off', 'the sphere of influence') : ''}
      ${state.seat === 0 ? btn('data-tool="civilians"', state.layers.civilians ? 'Civilians: on' : 'Civilians: off', 'the traffic and services you see') : ''}
    </div>
    <div class="o-h">Tools</div>
    <div class="o-grid">
      ${btn('data-tool="ruler"', 'Measure', 'distance, bearing, travel times, profile')}
      ${state.seat === 0 ? `${btn(`data-tool="mark" data-kind="${MARK.Objective}"`, 'Objective')}
      ${btn(`data-tool="mark" data-kind="${MARK.PhaseLine}"`, 'Phase line')}
      ${btn(`data-tool="mark" data-kind="${MARK.Trp}"`, 'Target ref. point')}
      ${btn(`data-tool="mark" data-kind="${MARK.Note}"`, 'Note')}
      ${btn(`data-tool="mark" data-kind="${MARK.Nfa}"`, 'No-fire area', 'your guns keep 1 km off')}` : ''}
    </div>
    ${marks}`;
}

function duration(min: number): string {
  const m = Math.round(min);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

const TERRAIN_WORD: Record<number, string> = { 3: 'forest', 4: 'reeds', 5: 'buildings' };

// The elevation profile as an SVG: the ground, trees and buildings on it, and the sight line.
export function profileSvg(p: Profile, w = 340, h = 120): string {
  const n = p.km.length;
  if (n < 2) return '';
  const top = Math.max(...p.ground.map((g, i) => g + p.cover[i]), p.ground[0] + p.eye, p.ground[n - 1] + p.target);
  const bottom = Math.min(...p.ground);
  const span = Math.max(20, top - bottom);
  const lo = bottom - span * 0.15, hi = top + span * 0.1;
  const kmMax = p.km[n - 1] || 1;
  const X = (km: number) => 30 + (km / kmMax) * (w - 38);
  const Y = (m: number) => h - 16 - ((m - lo) / (hi - lo)) * (h - 24);
  const ground = p.km.map((k, i) => `${X(k).toFixed(1)},${Y(p.ground[i]).toFixed(1)}`).join(' ');
  const cover = p.km.map((k, i) => `${X(k).toFixed(1)},${Y(p.ground[i] + p.cover[i]).toFixed(1)}`).join(' ');
  let sight = '';
  if (p.block !== -3) {
    const x0 = X(0), y0 = Y(p.ground[0] + p.eye), x1 = X(kmMax), y1 = Y(p.ground[n - 1] + p.target);
    if (p.block >= 0 && p.block < n) {
      const t = p.km[p.block] / kmMax;
      const xb = x0 + (x1 - x0) * t, yb = y0 + (y1 - y0) * t;
      sight = `<line x1="${x0}" y1="${y0}" x2="${xb}" y2="${yb}" stroke="#7fe07f" stroke-width="2"/><line x1="${xb}" y1="${yb}" x2="${x1}" y2="${y1}" stroke="#ff6a5a" stroke-width="2" stroke-dasharray="5 4"/><circle cx="${xb}" cy="${yb}" r="3.5" fill="#ff6a5a"/>`;
    } else {
      sight = `<line x1="${x0}" y1="${y0}" x2="${x1}" y2="${y1}" stroke="#7fe07f" stroke-width="2"/>`;
    }
  }
  return `<svg class="t-profile" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Elevation profile">
    <polygon points="30,${h - 16} ${cover} ${w - 8},${h - 16}" fill="#3f6b3a"/>
    <polygon points="30,${h - 16} ${ground} ${w - 8},${h - 16}" fill="#8a7a5c"/>
    ${sight}
    <text x="2" y="${Y(top) + 4}" fill="#aab" font-size="10">${Math.round(top)} m</text>
    <text x="2" y="${Y(bottom) + 4}" fill="#aab" font-size="10">${Math.round(bottom)} m</text>
    <text x="${w - 8}" y="${h - 3}" fill="#aab" font-size="10" text-anchor="end">${kmMax.toFixed(1)} km</text>
  </svg>`;
}

function sightVerdict(p: Profile): string {
  if (p.block === -1) return `In sight: the end can be seen from the start (eye ${Math.round(p.eye)} m, target ${p.target} m).`;
  if (p.block === -2) return 'The line leaves the map.';
  if (p.block >= 0 && p.block < p.km.length) {
    const what = p.cover[p.block] > 0 ? `${TERRAIN_WORD[p.terrain[p.block]] ?? 'trees and hedges'} ${Math.round(p.cover[p.block])} m tall` : 'the ground';
    return `<em class="warn">Out of sight:</em> blocked ${p.km[p.block].toFixed(1)} km out by ${what} (eye ${Math.round(p.eye)} m).`;
  }
  return '';
}

// The card while a map tool is out (the ruler, a marking being placed).
export function toolCardHtml(): string {
  if (tools.rulerArmed) {
    return `<div class="m-head"><b>Measure</b><span>Tap the start.</span><button class="m-x" data-act="tool-close" aria-label="Put the ruler away">×</button></div>`;
  }
  const r = tools.ruler;
  if (r) {
    if (!r.b) {
      return `<div class="m-head"><b>Measure</b><span>Tap the end.</span><button class="m-x" data-act="tool-close" aria-label="Put the ruler away">×</button></div>`;
    }
    const d = r.data;
    if (!d?.km) return `<div class="m-head"><b>Measure</b><span>Working it out…</span><button class="m-x" data-act="tool-close" aria-label="Put the ruler away">×</button></div>`;
    const deg = Math.round(d.bearing ?? 0) % 360, mils = Math.round(((d.bearing ?? 0) / 360) * 6400) % 6400;
    const rows = (d.routes ?? []).map((x, i) => `<button class="t-mob ${i === r.mob ? 'on' : ''}" data-mob="${i}"><i style="background:${MOB_COLOURS[i]}"></i><b>${x.mobility}</b><span>${x.found ? `${duration(x.min ?? 0)} · ${(x.km ?? 0).toFixed(1)} km, ${(x.road_km ?? 0).toFixed(1)} on roads` : 'no way through'}</span></button>`).join('');
    const p = d.profile;
    return `<div class="m-head"><b>${d.km.toFixed(2)} km · ${String(deg).padStart(3, '0')}° grid</b><span>${String(mils).padStart(4, '0')} mils · GR ${escapeHtml(d.gr_a ?? '')} → ${escapeHtml(d.gr_b ?? '')}</span><button class="m-x" data-act="tool-close" aria-label="Put the ruler away">×</button></div>
      ${seg('rmode', RULER_MODES, r.mode)}
      <div class="t-mobs">${rows}</div>
      ${p ? `${profileSvg(p)}<p class="m-note">Climb ${Math.round(p.climb)} m, descent ${Math.round(p.descent)} m, steepest ${Math.round(p.steepest)}%. ${sightVerdict(p)}</p>` : ''}
      <p class="m-hint">Tap the map to measure again from there. Times are at full readiness; a tired unit is slower.</p>`;
  }
  const m = tools.mark;
  if (m) {
    const kind = MARK_NAMES[m.kind] ?? 'Marking';
    if (!m.naming) {
      if (m.kind === MARK.PhaseLine) {
        const n = m.pts.length / 2;
        return `<div class="m-head"><b>${kind}</b><span>${n ? `${n} point${n === 1 ? '' : 's'}: tap more, then Finish.` : 'Tap its points along the ground.'}</span></div>
          <div class="m-row"><button class="m-ghost" data-act="tool-close">Cancel</button>${n ? '<button class="m-plain" data-act="mark-undo">Undo point</button>' : ''}<button class="m-go" data-act="mark-finish"${n >= 2 ? '' : ' disabled'}>Finish</button></div>`;
      }
      return `<div class="m-head"><b>${kind}</b><span>Tap where it goes.</span></div>
        <div class="m-row"><button class="m-ghost" data-act="tool-close">Cancel</button></div>`;
    }
    return `<div class="m-head"><b>${kind}</b><span>${m.kind === MARK.Note ? 'The text of the note' : 'Its name on the map'}</span></div>
      <input class="t-name" id="t-mark-name" value="${escapeHtml(m.name)}" maxlength="80" placeholder="${m.kind === MARK.Note ? 'What to remember here' : 'Name'}">
      ${m.kind === MARK.Nfa ? '<p class="m-hint">The company’s guns will fire on nothing within 1 km of it, whoever calls.</p>' : ''}
      <div class="m-row"><button class="m-ghost" data-act="tool-close">Cancel</button><button class="m-go" data-act="mark-add">Add to the map</button></div>`;
  }
  return '';
}

// Terrain intelligence of a hex, for its card.
export function hexIntelHtml(h: Hex): string {
  askHex(h);
  const x = tools.hex;
  if (!x || x.col !== h.col || x.row !== h.row) return '<p class="m-note">Reading the ground…</p>';
  const kmh = (min?: number) => (min === undefined || min < 0 ? 'no way' : `${(30 / min).toFixed(min > 6 ? 1 : 0)} km/h`);
  const feats = [x.major_road ? 'main road' : x.road ? 'road' : '', x.rail ? 'railway' : '', x.river ? 'river' : '', x.bridge ? 'bridge' : ''].filter(Boolean);
  return `<table class="d-t t-intel">
      <tr><td>Grid ref.</td><td>${escapeHtml(x.gr ?? '')}</td></tr>
      <tr><td>Ground</td><td>${escapeHtml(x.terrain ?? '')}, ${x.elevation} m${x.cover ? `, cover ${x.cover} m tall` : ''}</td></tr>
      <tr><td>Slope</td><td>${(x.slope_pct ?? 0).toFixed(0)}%, ${SLOPES[x.slope_class ?? 0]}${x.slope_down && (x.slope_pct ?? 0) >= 3 ? `, falling ${x.slope_down}` : ''}</td></tr>
      <tr><td>Off-road</td><td>tracked ${kmh(x.going_tracked)}, wheeled ${kmh(x.going_wheeled)}, on foot ${kmh(x.going_foot)}</td></tr>
      <tr><td>Cover</td><td>hit chance ×${(x.cover_vehicles ?? 1).toFixed(2)} vehicles, ×${(x.cover_infantry ?? 1).toFixed(2)} infantry${x.conceals ? '; hides a unit at rest' : ''}</td></tr>
      ${feats.length ? `<tr><td>Also</td><td>${feats.join(', ')}</td></tr>` : ''}
      <tr><td>Place</td><td>${escapeHtml(x.settlement ? `${x.settlement} (${(x.population ?? 0).toLocaleString('en')})` : x.place ?? '')}</td></tr>
    </table>`;
}

// Buttons of the Map page, the tool card and the hex card. True when one was ours.
export interface ToolHooks {
  close(): void;   // close the sheet/panel: a tool goes to the map
  render(): void;  // redraw the card and sheet
  show(col: number, row: number): void;
}

export function toolsButton(b: HTMLElement, hooks: ToolHooks): boolean {
  const d = b.dataset;
  if (d.layer !== undefined) {
    tools.layer = Number(d.layer);
    tools.box = null;
    tools.boxAsked = '';
    tools.sightAsked = '';
    if (tools.layer !== PLAN.Sight) tools.sight = null;
    hooks.render();
    return true;
  }
  if (d.eye !== undefined) {
    tools.eye = Number(d.eye);
    if (tools.ruler?.b) askRuler();
    hooks.render();
    return true;
  }
  if (d.rmode !== undefined && tools.ruler) {
    tools.ruler.mode = Number(d.rmode);
    askRuler();
    hooks.render();
    return true;
  }
  if (d.mob !== undefined && tools.ruler) {
    tools.ruler.mob = Number(d.mob);
    hooks.render();
    return true;
  }
  if (d.markShow !== undefined) {
    const m = tools.marks.find((x) => x.i === Number(d.markShow));
    if (m && m.pts.length >= 2) {
      const hx = Math.round((m.pts[0] - HEX_WIDTH / 2) / HEX_WIDTH), hr = Math.round((m.pts[1] - HEX_SIZE) / ROW_SPACING);
      hooks.show(hx, hr);
    }
    return true;
  }
  if (d.markRename !== undefined) {
    tools.renaming = Number(d.markRename);
    hooks.render();
    return true;
  }
  if (d.markSave !== undefined) {
    const input = document.querySelector<HTMLInputElement>(`[data-rename-input="${d.markSave}"]`);
    const name = input?.value.trim() ?? '';
    if (name) send({ t: 'mark', op: 2, i: Number(d.markSave), name });
    tools.renaming = -1;
    hooks.render();
    return true;
  }
  if (d.markCancel !== undefined) {
    tools.renaming = -1;
    hooks.render();
    return true;
  }
  if (d.markDelete !== undefined) {
    send({ t: 'mark', op: 3, i: Number(d.markDelete) });
    return true;
  }
  if (d.markClear !== undefined) {
    if (confirm(`Delete all ${tools.marks.length} markings from the map?`)) send({ t: 'mark', op: 4, i: 0 });
    return true;
  }
  if (d.tool !== undefined) {
    switch (d.tool) {
      case 'grid':
        tools.grid = !tools.grid;
        hooks.render();
        return true;
      case 'influence':
        state.layers.influence = !state.layers.influence;
        hooks.render();
        return true;
      case 'civilians':
        state.layers.civilians = !state.layers.civilians;
        hooks.render();
        return true;
      case 'ruler':
        state.pick = null;
        tools.mark = null;
        tools.ruler = null;
        tools.rulerArmed = true;
        if (d.col !== undefined) rulerStart({ col: Number(d.col), row: Number(d.row) });
        hooks.close();
        return true;
      case 'mark':
        state.pick = null;
        tools.ruler = null;
        tools.mark = { kind: Number(d.kind), pts: [], naming: false, name: '' };
        if (d.col !== undefined) {
          tools.mark.pts.push(Math.round(hexCenterX(Number(d.col), Number(d.row))), Math.round(hexCenterY(Number(d.row))));
          if (tools.mark.kind !== MARK.PhaseLine) startNaming(tools.mark);
        }
        hooks.close();
        return true;
      case 'sight':
        tools.layer = PLAN.Sight;
        tools.sightFrom = { col: Number(d.col), row: Number(d.row) };
        tools.sightAsked = '';
        hooks.render();
        return true;
    }
  }
  switch (d.act) {
    case 'tool-close':
      stopTools();
      hooks.render();
      return true;
    case 'mark-undo':
      tools.mark?.pts.splice(-2, 2);
      hooks.render();
      return true;
    case 'mark-finish':
      if (tools.mark && tools.mark.pts.length >= 4) startNaming(tools.mark);
      hooks.render();
      return true;
    case 'mark-add': {
      const m = tools.mark;
      const input = document.getElementById('t-mark-name') as HTMLInputElement | null;
      const name = (input?.value ?? m?.name ?? '').trim();
      if (m && (name || m.kind !== MARK.Note)) send({ t: 'mark', op: 1, i: m.kind, name: name || MARK_NAMES[m.kind], xy: m.pts });
      tools.mark = null;
      hooks.render();
      return true;
    }
  }
  return false;
}

function rulerStart(h: Hex): void {
  tools.rulerArmed = false;
  tools.ruler = { a: { col: h.col, row: h.row }, b: null, mode: 0, mob: 0, data: null };
  state.dirty = true;
}

// What the renderer draws for the tools.
export function toolsOverlay() {
  const r = tools.ruler;
  const path = r?.data?.routes?.[r.mob]?.path;
  return {
    plan: tools.layer > PLAN.Off && tools.layer < PLAN.Sight && tools.box?.mode === tools.layer ? tools.box : null,
    sight: tools.layer === PLAN.Sight ? tools.sight : null,
    grid: tools.grid && tools.origin && !Number.isNaN(tools.origin.e0) ? tools.origin : null,
    marks: state.seat === 0 ? tools.marks : [],
    markDraft: tools.mark ? { kind: tools.mark.kind, pts: tools.mark.pts } : null,
    ruler: r ? { a: r.a, b: r.b, path: path ?? null, colour: MOB_COLOURS[r.mob] } : null,
  };
}
