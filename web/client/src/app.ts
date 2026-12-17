// What both layouts share: the game state as this player knows it, the selection, sending
// orders, and small helpers. main.ts wires it to the server or the in-page game; desktop.ts
// and mobile.ts draw it (MRK-51: phones and tablets get the mobile layout, desktops keep theirs).

import { hexCenterX, hexCenterY, type Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import {
  CMD, SBX, type CivilianInfo, type CivilianView, type ClientMessage, type CompanyData, type FireState, type GameEvent, type Place, type SeatInfo, type TeamView,
  type UnitInfo, type UnitView, type View, type RoutePlan, type SandboxState, type Wp,
} from '../../shared/protocol.ts';
import { hexDistance } from '../../shared/hex.ts';
import type { FeedbackEvent } from './feedback.ts';
import type { LoadedMap } from './mapdata.ts';
import type { MapRenderer } from './render.ts';

export interface PendingMove { col: number; row: number; mode: MoveMode; enemy?: number }

export const state = {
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
  // The selection: a unit, and whether its whole team is meant (orders then go to the leader).
  selected: -1,
  team: false,
  // Mobile order flow: a destination waiting for Send, or a unit offered to follow.
  pending: null as PendingMove | null,
  followTarget: -1,
  inspect: -1,            // an enemy (or other) unit shown in the card without being selected
  lastMode: MoveMode.Hasty,
  hover: null as Hex | null,
  dirty: true,
  lastSpeed: 2,
  centred: false,
  outcomeShown: false,
  game: null as unknown,  // the alpha's local game (tests)
  info: new Map<number, UnitInfo>(), // unit details as last asked for (MRK-52)
  company: null as CompanyData | null, // stores, places, supply routes (MRK-55)
  fire: null as FireState | null,      // fire requests, plans, guns (MRK-54)
  sandbox: null as SandboxState | null, // the sandbox's tools and settings (MRK-57)
  influence: null as { col: number; row: number; w: number; h: number; mask: Uint8Array } | null,
  layers: { influence: true, civilians: true },
  // A civilian shown on the card (phone) or the status line (desktop), and what is known of it.
  civ: -1,
  civInfo: null as CivilianInfo | null,
  // A map pick under way: a supply route (source, then destination), a fire plan's targets,
  // (desktop) the next click calls for fire / fires blind, or the sandbox places or removes
  // units with each tap.
  pick: null as Pick | null,
  companyOpen: false,                  // a company or fire sheet/panel is open: refresh faster
  // Routes (MRK-56): waypoints laid before the destination waiting for Send, and the route the
  // rules would take through them, asked for whenever the route changes.
  waypoints: [] as Wp[],
  plan: null as RoutePlan | null,
  planSeq: 0,
  planFor: '',
};

export type Pick =
  | { kind: 'route'; source: number }
  | { kind: 'plan'; targets: [number, number][]; pool: number; cycles: number; at: number }
  | { kind: 'fire'; blind: boolean }
  | { kind: 'sbx-place'; side: number; type: number; placed: number }
  | { kind: 'sbx-remove'; removed: number };

export function send(msg: ClientMessage): void {
  state.send(msg);
}

export function unitById(id: number): UnitView | undefined {
  return state.view?.units.find((u) => u.id === id && !u.ghost);
}

export function teamOf(u: UnitView | undefined): TeamView | undefined {
  if (!u || u.group === undefined || u.group < 0) return undefined;
  return state.view?.teams?.find((t) => t.id === u.group);
}

// Whether a unit moves with its team when its team is ordered: the leader, or a member in formation.
export function inFormation(u: UnitView): boolean {
  return !!teamOf(u) && (!!u.leader || !!u.follow);
}

// The units the selection stands for (the whole team, or one platoon).
export function selectionIds(): number[] {
  const u = unitById(state.selected);
  if (!u) return [];
  const t = state.team ? teamOf(u) : undefined;
  if (!t) return [u.id];
  return [t.leader, ...t.members.filter((id) => unitById(id)?.follow)];
}

// Who gets an order for the selection: the team's leader (the team comes along), or the platoon.
export function orderUnit(): UnitView | undefined {
  const u = unitById(state.selected);
  if (!u) return undefined;
  const t = state.team ? teamOf(u) : undefined;
  return t ? unitById(t.leader) ?? u : u;
}

export function selectionName(): string {
  const u = unitById(state.selected);
  if (!u) return '';
  const t = state.team ? teamOf(u) : undefined;
  return t ? t.name : u.name ?? '';
}

// Select a unit: its whole team when it moves with one, unless `platoon` asks for it alone.
export function selectUnit(id: number, platoon = false): void {
  const u = unitById(id);
  state.selected = u ? id : -1;
  state.team = !!u && !platoon && inFormation(u);
  state.pending = null;
  state.waypoints = [];
  state.followTarget = -1;
  state.inspect = -1;
  state.civ = -1;
  state.civInfo = null;
  state.dirty = true;
}

export function clearSelection(): void {
  selectUnit(-1);
}

export function sendMove(p: PendingMove): void {
  const u = orderUnit();
  if (!u) return;
  state.lastMode = p.mode;
  if (state.waypoints.length) send({ t: 'route', unit: u.id, wps: [...state.waypoints, [p.col, p.row, p.mode, 0]] });
  else send({ t: 'move', unit: u.id, col: p.col, row: p.row, mode: p.mode });
  state.waypoints = [];
}

// The route waiting for Send: the waypoints, then the destination.
export function currentRoute(): Wp[] {
  const p = state.pending;
  return p ? [...state.waypoints, [p.col, p.row, p.mode, 0]] : [...state.waypoints];
}

// The destination becomes a waypoint; the next tap on the map adds the next leg.
export function addWaypoint(): boolean {
  const p = state.pending;
  if (!p || state.waypoints.length >= 15) return false;
  state.waypoints.push([p.col, p.row, p.mode, 0]);
  state.pending = null;
  state.dirty = true;
  return true;
}

// Takes the last waypoint off: it becomes the destination again.
export function undoWaypoint(): void {
  const w = state.waypoints.pop();
  if (w) state.pending = { col: w[0], row: w[1], mode: w[2] as PendingMove['mode'] };
  state.dirty = true;
}

// The plan of the route waiting for Send, or null while the one for this route is on its way.
export function currentPlan(): RoutePlan | null {
  askPlan();
  return state.plan;
}

// Asks for the plan of the route waiting for Send when it changed.
function askPlan(): void {
  const u = orderUnit();
  const route = currentRoute();
  const key = u && route.length ? `${u.id}:${JSON.stringify(route)}` : '';
  if (key === state.planFor) return;
  state.planFor = key;
  state.plan = null;
  if (key) send({ t: 'plan', unit: u!.id, wps: route, seq: ++state.planSeq });
}

export function sendFollow(target: number): void {
  const u = orderUnit();
  if (!u) return;
  send({ t: 'follow', unit: u.id, target });
}

export function sendHold(): void {
  const u = orderUnit();
  if (u) send({ t: 'hold', unit: u.id });
}

export function togglePause(): void {
  if (state.speed > 0) {
    state.lastSpeed = state.speed;
    send({ t: 'speed', index: 0 });
  } else {
    send({ t: 'speed', index: state.lastSpeed });
  }
}

// Distance and compass direction between two hexes, for "3.2 km NE".
export function bearing(from: Hex, to: Hex): string {
  const dx = hexCenterX(to.col, to.row) - hexCenterX(from.col, from.row);
  const dy = hexCenterY(to.row) - hexCenterY(from.row);
  const km = Math.hypot(dx, dy) / 1000;
  if (km < 0.25) return 'here';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const a = (Math.atan2(dx, -dy) * 180) / Math.PI;
  const dir = dirs[(Math.round(((a + 360) % 360) / 45)) % 8];
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km ${dir}`;
}

export function nearestTown(h: Hex): string {
  const m = state.map;
  if (!m) return '';
  const x = hexCenterX(h.col, h.row), y = hexCenterY(h.row);
  let best = '', bd = Infinity;
  for (const t of m.info.towns) {
    const d = Math.hypot(hexCenterX(t.col, t.row) - x, hexCenterY(t.row) - y);
    if (d < bd) { bd = d; best = t.name; }
  }
  if (bd > 15000) return '';
  return bd < 1000 ? `in ${best}` : `${(bd / 1000).toFixed(0)} km from ${best}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// fb: what the feedback manager made of it (feedback.ts): severity, category, where, repeats.
export type Report = Partial<GameEvent> & { text: string; notice?: boolean; fb?: FeedbackEvent };

// Team colours on the counters and in the lists (index = TeamView.color).
export const TEAM_COLOURS = ['#ffd24a', '#5fd3c4', '#ff8fd0', '#a6e05a', '#ffa14a', '#b59cff', '#6fb6ff', '#e0e0e0'];

// ---- the other orders and the details (MRK-52) -------------------------------------------

// Ask for the details of some units; they arrive in state.info.
export function requestInfo(ids: number[]): void {
  for (const id of ids) send({ t: 'info', unit: id });
}

// An order for every platoon the selection stands for (as the Godot game does for a selection).
export function sendCmd(kind: number, arg = 0): void {
  const ids = selectionIds();
  if (ids.length) send({ t: 'cmd', units: ids, kind, arg });
}

// What the orders sheet offers for the selection, from the units' details.
export interface OrdersModel {
  ids: number[];
  infos: UnitInfo[];
  lead?: UnitInfo;
  canDismount: boolean;
  canMount: boolean;
  detached: boolean;
  reinforce: number;       // vehicles short, with no request on the way
  engineer?: UnitInfo;
  militia: boolean;
  officers: boolean;        // any of them led by an officer (Insist applies)
  canInsist: boolean;       // an order under way or on its way, not yet insisted on
  insisted: boolean;        // every officer is already carrying out his orders as given
  halted: UnitInfo[];       // officers who stopped short of known enemy fire
}

export function ordersModel(): OrdersModel | null {
  const ids = selectionIds();
  if (!ids.length) return null;
  const infos = ids.map((id) => state.info.get(id)).filter((i): i is UnitInfo => !!i && i.own);
  const lead = state.info.get(orderUnit()?.id ?? -1) ?? infos[0];
  const sel = unitById(state.selected);
  return {
    ids, infos, lead,
    canDismount: infos.some((i) => i.can_dismount),
    canMount: infos.some((i) => i.can_mount),
    detached: !!sel && !!teamOf(sel) && !sel.leader && !sel.follow && !state.team,
    reinforce: infos.reduce((n, i) => n + (i.vehicles_short && !i.reinf_count ? i.vehicles_short : 0), 0),
    engineer: infos.find((i) => i.engineer),
    militia: !!sel?.militia,
    officers: infos.some((i) => i.officer !== undefined),
    canInsist: infos.some((i) => i.can_insist),
    insisted: infos.some((i) => i.officer !== undefined) && infos.every((i) => i.officer === undefined || i.insist),
    halted: infos.filter((i) => i.officer_halt && !i.insist),
  };
}

export const ORDER_KINDS = CMD;

// ---- the company and fire support (MRK-55, MRK-54) ----------------------------------------

// The place a hex belongs to (within its radius), nearest first.
export function placeAt(h: { col: number; row: number }): Place | undefined {
  let best: Place | undefined, bd = Infinity;
  for (const p of state.company?.places ?? []) {
    const d = hexDistance(h, p);
    if (d <= Math.max(1, p.radius) && d < bd) { best = p; bd = d; }
  }
  return best;
}

export function placeById(id: number): Place | undefined {
  return state.company?.places?.find((p) => p.id === id);
}

// Who spots for a call for fire: the selected platoon itself (not its team's leader).
export function spotter(): UnitView | undefined {
  const u = unitById(state.selected);
  return u && u.own && !u.militia ? u : undefined;
}

// The selection's guns, for blind fire: the selected unit if it is artillery.
export function selectedGun(): UnitView | undefined {
  const u = unitById(state.selected);
  return u && u.own && (state.fire?.guns.some((g) => g.id === u.id) ?? u.type === 5) ? u : undefined;
}

export function callFire(col: number, row: number, blind: boolean): void {
  const u = blind ? selectedGun() : spotter();
  if (u) send({ t: 'fire', kind: blind ? 2 : 1, a: u.id, col, row });
}

// A tap on the map during a pick (`unit` or `civ`: the unit or civilian tapped, for removing
// it in the sandbox). Returns true when the tap was the pick's.
export function pickTap(h: { col: number; row: number }, unit = -1, civ = -1): boolean {
  const p = state.pick;
  if (!p) return false;
  if (p.kind === 'sbx-place') {
    if (p.side === SANDBOX_CIVILIANS) send({ t: 'sandbox', op: SBX.PlaceCivilian, a: p.type, c: h.col, d: h.row });
    else send({ t: 'sandbox', op: SBX.Place, a: p.side, b: p.type, c: h.col, d: h.row });
    return true;
  }
  if (p.kind === 'sbx-remove') {
    if (unit >= 0) send({ t: 'sandbox', op: SBX.Remove, a: unit });
    else if (civ >= 0) send({ t: 'sandbox', op: SBX.RemoveCivilian, a: civ });
    return true;
  }
  if (p.kind === 'route') {
    const place = placeAt(h);
    if (p.source < 0) {
      if (place && place.own) p.source = place.id;
    } else if (place && place.id !== p.source) {
      send({ t: 'ccmd', kind: 4, a: p.source, b: place.id });
      state.pick = null;
    }
    return true;
  }
  if (p.kind === 'plan') {
    const i = p.targets.findIndex((t) => hexDistance({ col: t[0], row: t[1] }, h) <= 1);
    if (i >= 0) p.targets.splice(i, 1);
    else if (p.targets.length < 8) p.targets.push([h.col, h.row]);
    return true;
  }
  callFire(h.col, h.row, p.blind);
  state.pick = null;
  return true;
}

export function savePlan(): void {
  const p = state.pick;
  if (!p || p.kind !== 'plan' || !p.targets.length) return;
  const n = (state.fire?.plans.length ?? 0) + 1;
  const now = state.view?.time ?? 0;
  send({ t: 'fireplan', name: `Plan ${String.fromCharCode(64 + ((n - 1) % 26) + 1)}`, pool: p.pool, targets: p.targets, cycles: p.cycles, at: p.at < 0 ? -1 : now + p.at });
  state.pick = null;
}

// ---- civilians (MRK-75) ------------------------------------------------------------------

// The sandbox sheet's third side: civilians (placed with their own op).
export const SANDBOX_CIVILIANS = 2;

// The civilians to draw: those the company sees, unless the layer is off.
export function civiliansShown(): CivilianView[] {
  return state.layers.civilians ? state.view?.civilians ?? [] : [];
}

// Show a civilian (and ask what is known of it); -1 stops.
export function showCivilian(id: number): void {
  state.civ = id;
  state.civInfo = null;
  lastCiv = -1e9;
  state.dirty = true;
}

// "Civilian bus from Sulechów to Zielona Góra, driving", as the Godot game named them.
export function civilianText(i: CivilianInfo | null): string {
  if (!i?.name) return '';
  let t = `Civilian ${i.name}`;
  if (i.home) t += ` from ${i.home}`;
  if (i.dest && i.state === 'driving') t += `${i.fleeing ? ', turned back to ' : ' to '}${i.dest}`;
  return `${t}, ${i.state}`;
}

// Keeps the company and fire support data fresh (more often while their sheet is open).
let lastCiv = -1e9;
let lastCompany = -1e9, lastFire = -1e9, lastInfluence = -1e9, lastSandbox = -1e9;
export function poll(): void {
  if (state.seat < 0 || !state.view) return;
  askPlan();
  const t = performance.now();
  if (state.seat === 0 && t - lastCompany > (state.companyOpen || state.pick ? 2000 : 6000)) {
    lastCompany = t;
    send({ t: 'company' });
  }
  if (state.civ >= 0 && t - lastCiv > 3000) {
    lastCiv = t;
    send({ t: 'civinfo', id: state.civ });
  }
  if (state.seat === 0 && state.view.sandbox && t - lastSandbox > (state.companyOpen || !state.sandbox ? 2000 : 10000)) {
    lastSandbox = t;
    send({ t: 'sbstate' });
  }
  if (t - lastFire > (state.companyOpen ? 1500 : 4000)) {
    lastFire = t;
    send({ t: 'firestate' });
  }
  if (state.layers.influence && state.view.objective?.points !== undefined && t - lastInfluence > 5000) {
    lastInfluence = t;
    send({ t: 'influence' });
  }
}

export function decodeInfluence(d: { col?: number; row?: number; w?: number; h?: number; mask?: string }): void {
  if (!d.mask || !d.w || !d.h) {
    state.influence = null;
    return;
  }
  const bin = atob(d.mask);
  const mask = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) mask[i] = bin.charCodeAt(i);
  state.influence = { col: d.col ?? 0, row: d.row ?? 0, w: d.w, h: d.h, mask };
}
