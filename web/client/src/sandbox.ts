// The sandbox (MRK-57) for both layouts: the HTML of the Sandbox sheet (place and remove units
// and civilians (MRK-75), the start time, the hostile AI, show all hostiles, the weather), the card while units are
// being placed or removed on the map, and what their buttons do. The state comes from the
// sandbox state that main.ts keeps (state.sandbox); the buttons send sandbox messages and the
// answers arrive as notices. Only the company's seat has the tools, and only in a sandbox.

import { CIV_KINDS, SBX, type SandboxState } from '../../shared/protocol.ts';
import { SANDBOX_CIVILIANS, clearSelection, escapeHtml, selectionIds, selectionName, send, state, unitById } from './app.ts';

// 14 April 1989 was a Friday.
const DAYS = ['Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu'];
export const SIDES = ['Your company', 'Hostiles', 'Civilians'];
// What each kind of civilian is (traffic heads for a town nearby, services park in the nearest).
const CIV_HINTS = ['traffic between towns', 'traffic between towns', 'farm traffic', 'goods traffic', 'parks in the nearest town', 'parks in the nearest town', 'parks in the nearest town'];
// The kinds of unit by World::SandboxKind, in full (the rules' labels name the units: "S Tank 2").
const KIND_NAMES = ['Tank platoon', 'Mechanised platoon', 'Rifle platoon', 'Recon section', 'Artillery battery', 'Headquarters', 'Supply column', 'Engineers'];
const kindName = (kind: number, label?: string) => KIND_NAMES[kind] ?? label ?? 'Unit';

// The side and kind units are placed as, as last chosen in the sheet (Ins on a desktop).
let side = 0;
let lastKind = 0;
const lastKinds = [0, 0, 0]; // the kind last picked on each side
const sandboxOn = () => !!state.view?.sandbox && state.seat === 0;

const btn = (attrs: string, label: string, hint = '', disabled = false) =>
  `<button class="o-btn" ${attrs}${disabled ? ' disabled' : ''}><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</button>`;
const seg = (attr: string, list: { v: number; name: string }[], cur: number, cls = '') =>
  `<div class="o-seg-row ${cls}">${list.map((o) => `<button data-${attr}="${o.v}" class="${o.v === cur ? 'on' : ''}">${o.name}</button>`).join('')}</div>`;
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

export function dayName(day: number): string {
  return `${DAYS[(day - 14 + 7 * 10) % 7]} ${day} April 1989`;
}

// What the sheet offers to remove: the selection (the whole team when a team is selected), the
// enemy shown on the card, or the civilian shown on it.
function removable(): { ids: number[]; name: string; civ?: boolean } | undefined {
  const ids = selectionIds();
  if (ids.length) return { ids, name: selectionName() };
  const e = state.inspect >= 0 ? state.view?.units.find((u) => u.id === state.inspect && !u.ghost) : undefined;
  if (e) return { ids: [e.id], name: e.name ?? 'this hostile' };
  const c = state.civ >= 0 ? state.view?.civilians?.find((x) => x.id === state.civ) : undefined;
  return c ? { ids: [c.id], name: `the civilian ${CIV_KINDS[c.kind] ?? 'vehicle'}`, civ: true } : undefined;
}

export function sandboxHtml(): string {
  const s: SandboxState | null = state.sandbox;
  if (!s) return '<p class="o-note">Getting the sandbox…</p>';
  const kinds = side === SANDBOX_CIVILIANS
    ? (s.civ_kinds ?? CIV_KINDS).map((n, k) => btn(`data-sbx-place="${k}"`, cap(escapeHtml(n)), CIV_HINTS[k] ?? '')).join('')
    : s.kinds.map((k) => {
      const equip = side === 0 ? k.own : k.hostile;
      return btn(`data-sbx-place="${k.kind}"`, kindName(k.kind, k.label), equip ? escapeHtml(equip) : 'not for the hostiles yet', !equip);
    }).join('');
  const rm = removable();
  const start = s.clock_started
    ? `<p class="o-note">The game started on <b>${dayName(s.day)}</b> at ${hh(s.hour)}. The start time can only be set before the clock first runs.</p>`
    : `<p class="o-note">Starts on <b>${dayName(s.day)}</b> at <b>${hh(s.hour)}</b>. Set it before you run the clock.</p>
      <div class="o-seg"><div class="o-seg-label">Day</div>${seg('sbx-day', Array.from({ length: 7 }, (_, i) => ({ v: 14 + i, name: `${DAYS[i]} ${14 + i}` })), s.day, 'sbx-days')}</div>
      <div class="o-seg"><div class="o-seg-label">Hour</div>${seg('sbx-hour', Array.from({ length: 24 }, (_, h) => ({ v: h, name: String(h).padStart(2, '0') })), s.hour, 'sbx-hours')}</div>`;
  return `<p class="o-note">No victory or defeat. Set up what you want to try, then run the clock.</p>
    <div class="o-h">Place units</div>
    <div class="o-seg"><div class="o-seg-label">For</div>${seg('sbx-side', SIDES.map((n, i) => ({ v: i, name: n })), side)}</div>
    <div class="o-grid">${kinds}</div>
    <p class="o-note">${side === SANDBOX_CIVILIANS
    ? 'Pick a vehicle, then tap the map: each tap places one. Civilians are no side: nobody orders or fires at them, they take no damage, they slow columns on the roads they share and they get out of the way of fighting.'
    : 'Pick a unit, then tap the map: each tap places one, on the nearest free land.'}</p>
    <div class="o-h">Remove units</div>
    <div class="o-grid">${btn('data-act="sbx-remove"', 'Remove units…', 'tap units or civilians on the map')}${rm ? btn('data-act="sbx-remove-sel"', `Remove ${escapeHtml(rm.name)}`, rm.ids.length > 1 ? `${rm.ids.length} platoons` : '') : ''}</div>
    <div class="o-h">Start time</div>
    ${start}
    <div class="o-h">The hostiles</div>
    <div class="o-seg"><div class="o-seg-label">Hostile AI</div>${seg('sbx-ai', [{ v: 1, name: 'On' }, { v: 0, name: 'Off' }], s.hostile_ai ? 1 : 0)}</div>
    <p class="o-note">${s.hostile_ai ? 'The hostiles move and attack on their own.' : 'The hostiles stay where they are. They still fire at what they see.'}</p>
    <div class="o-seg"><div class="o-seg-label">Show all hostiles</div>${seg('sbx-reveal', [{ v: 1, name: 'On' }, { v: 0, name: 'Off' }], s.reveal ? 1 : 0)}</div>
    <p class="o-note">${s.reveal ? 'Every hostile is drawn where it is. Your platoons still only know what they see.' : 'Only the hostiles your company has seen are drawn, as in a real game.'}</p>
    <div class="o-h">Weather</div>
    ${seg('sbx-weather', s.weathers.map((n, i) => ({ v: i, name: escapeHtml(cap(n)) })), s.weather)}
    <p class="o-note">The weather goes on changing by itself from here. Rain and snow wet the ground.</p>`;
}

// The card while units are placed or removed on the map.
export function sandboxPickHtml(): string {
  const p = state.pick;
  if (p?.kind === 'sbx-place') {
    const k = state.sandbox?.kinds.find((x) => x.kind === p.type);
    const what = p.side === SANDBOX_CIVILIANS ? `civilian ${CIV_KINDS[p.type] ?? 'vehicle'}` : `${p.side === 1 ? 'hostile' : 'your'} ${kindName(p.type, k?.label).toLowerCase()}`;
    return `<div class="m-head"><b>Place: ${escapeHtml(what)}</b><span>Tap the map: each tap places one${p.placed ? ` (${p.placed} placed)` : ''}.</span></div>
      <div class="m-row"><button class="m-plain" data-act="sbx-open">Other unit</button><button class="m-go" data-act="pick-cancel">Done</button></div>`;
  }
  if (p?.kind === 'sbx-remove') {
    return `<div class="m-head"><b>Remove units</b><span>Tap a unit or a civilian on the map to take it off${p.removed ? ` (${p.removed} removed)` : ''}. Squads go with their vehicles.</span></div>
      <div class="m-row"><button class="m-go" data-act="pick-cancel">Done</button></div>`;
  }
  return '';
}

export interface SandboxHooks {
  open(): void;    // open the Sandbox sheet or panel
  close(): void;   // close it (a map pick starts)
  render(): void;  // redraw after a change
}

// A button of the Sandbox sheet or its pick card. True when it was one.
export function sandboxButton(b: HTMLElement, hooks: SandboxHooks): boolean {
  const d = b.dataset;
  const s = state.sandbox;
  if (d.sbxSide !== undefined) {
    side = Number(d.sbxSide);
    lastKind = lastKinds[side] ?? 0;
    hooks.render();
    return true;
  }
  if (d.sbxPlace !== undefined) {
    lastKind = lastKinds[side] = Number(d.sbxPlace);
    state.pick = { kind: 'sbx-place', side, type: lastKind, placed: 0 };
    hooks.close();
    return true;
  }
  if (d.sbxDay !== undefined || d.sbxHour !== undefined) {
    send({ t: 'sandbox', op: SBX.Start, a: Number(d.sbxDay ?? s?.day ?? 14), b: Number(d.sbxHour ?? s?.hour ?? 0) });
    return true;
  }
  if (d.sbxAi !== undefined) {
    send({ t: 'sandbox', op: SBX.Ai, a: Number(d.sbxAi) });
    return true;
  }
  if (d.sbxReveal !== undefined) {
    send({ t: 'sandbox', op: SBX.Reveal, a: Number(d.sbxReveal) });
    return true;
  }
  if (d.sbxWeather !== undefined) {
    send({ t: 'sandbox', op: SBX.Weather, a: Number(d.sbxWeather) });
    return true;
  }
  switch (d.act) {
    case 'sbx-remove':
      state.pick = { kind: 'sbx-remove', removed: 0 };
      hooks.close();
      return true;
    case 'sbx-remove-sel':
      removeSelection();
      hooks.render();
      return true;
    case 'sbx-open':
      state.pick = null;
      hooks.open();
      return true;
  }
  return false;
}

// Desktop keys (sandbox only). Ins: placing on or off, with the side and kind last picked.
// Del: remove the selection. False when not in a sandbox, or nothing to remove.
export function togglePlace(): boolean {
  if (!sandboxOn()) return false;
  state.pick = state.pick?.kind === 'sbx-place' ? null : { kind: 'sbx-place', side, type: lastKind, placed: 0 };
  return true;
}
export function removeSelection(): boolean {
  const rm = removable();
  if (!sandboxOn() || !rm) return false;
  for (const id of rm.ids) send({ t: 'sandbox', op: rm.civ ? SBX.RemoveCivilian : SBX.Remove, a: id });
  clearSelection();
  return true;
}

// The notice for a sandbox answer; a placing or removing pick counts it.
export function sandboxNotice(m: { op: number; a: number; b: number; result: number; why: string; name?: string }): string {
  const ok = m.result >= 0;
  const p = state.pick;
  switch (m.op) {
    case SBX.Place:
      if (ok && p?.kind === 'sbx-place') p.placed++;
      return ok ? `Placed ${m.name ?? 'the unit'}.` : `Not placed: ${m.why || 'not possible there.'}`;
    case SBX.Remove: {
      if (ok && p?.kind === 'sbx-remove') p.removed++;
      const name = state.view?.units.find((u) => u.id === m.a)?.name ?? unitById(m.a)?.name ?? 'the unit';
      return ok ? `Removed ${name}.` : `Not removed: ${m.why || 'not possible.'}`;
    }
    case SBX.PlaceCivilian:
      if (ok && p?.kind === 'sbx-place') p.placed++;
      return ok ? `Placed a civilian ${m.name ?? 'vehicle'}.` : `Not placed: ${m.why || 'not possible there.'}`;
    case SBX.RemoveCivilian: {
      if (ok && p?.kind === 'sbx-remove') p.removed++;
      const c = state.view?.civilians?.find((x) => x.id === m.a);
      return ok ? `Removed the civilian ${c ? CIV_KINDS[c.kind] : 'vehicle'}.` : `Not removed: ${m.why || 'not possible.'}`;
    }
    case SBX.Start:
      return ok ? `The game now starts on ${dayName(m.a)} at ${hh(m.b)}.` : `Start time: ${m.why || 'not possible.'}`;
    case SBX.Ai:
      return ok ? (m.a ? 'Hostile AI on: the hostiles act on their own.' : 'Hostile AI off: the hostiles stay where they are.') : `Hostile AI: ${m.why || 'not possible.'}`;
    case SBX.Weather:
      return ok ? `Weather: ${cap(state.sandbox?.weathers[m.a] ?? 'changed')}.` : `Weather: ${m.why || 'not possible.'}`;
    case SBX.Reveal:
      return ok ? (m.a ? 'Showing every hostile.' : 'Showing only the hostiles your company has seen.') : `Show all hostiles: ${m.why || 'not possible.'}`;
  }
  return m.why || 'Done.';
}
