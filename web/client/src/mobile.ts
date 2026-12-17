// The mobile layout (MRK-51): phones and tablets, portrait or landscape.
//
//  - A strip along the top: play/pause, the clock, the weather, contact, the speed.
//  - A dock: Units, Reports, Centre, Menu (along the bottom in portrait, down the left side in
//    landscape).
//  - One card for what you are doing (a bottom sheet in portrait, a side card in landscape):
//    the selected unit or team, a move waiting for Send, a unit offered to follow, an enemy.
//  - Sheets over the map for the unit list, the reports and the menu.
//
// Orders: tap a unit (its team, if it moves with one; tap it again for the platoon alone), tap
// the map, pick Move / Careful / Assault / Road march, Send. Tap another of your units instead
// and the selection can follow it in formation. The same card calls for fire on the place.
//
// The company (MRK-55) and fire support (MRK-54): Company and Fire in the dock open their
// sheets; a place tapped on the map shows on the card and opens its page. A new supply route or
// fire plan is picked on the map with the card guiding it.
//
// The sandbox (MRK-57): in a sandbox game the dock has Sandbox, whose sheet places and removes
// units (each tap on the map places one, or takes the unit tapped off), sets the start time, the
// hostile AI, the weather and whether every hostile is shown.

import type { Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import { CIV_KINDS, CIV_STATES, CONTACT_CAP, PLACE_KINDS, SPEEDS, UNIT_TYPE_NAMES, type UnitView } from '../../shared/protocol.ts';
import {
  TEAM_COLOURS, addWaypoint, bearing, civiliansShown, currentPlan, callFire, clearSelection, showCivilian, undoWaypoint, escapeHtml, inFormation, nearestTown, orderUnit, ordersModel, pickTap,
  placeAt, placeById, requestInfo, selectUnit, selectedGun, selectionIds, selectionName, send, sendCmd, sendFollow, sendHold,
  sendMove, spotter, state, teamOf, togglePause, unitById, type Report,
} from './app.ts';
import { companyButton, companyHtml, fireHtml, pickHtml, placeHtml, type CompanyHooks } from './company.ts';
import { hexIntelHtml, mapSheetHtml, toolActive, toolCardHtml, tools, toolsButton, toolsTap, type ToolHooks } from './maptools.ts';
import { detailsHtml, ordersHtml } from './details.ts';
import { sandboxButton, sandboxHtml, type SandboxHooks } from './sandbox.ts';
import { unitState } from './desktop.ts';
import { install } from './install.ts';
import { eventClass, eventHtml, alertMs, filterChange, haptic, historyFilterHtml, passesFilter, settingsButton, settingsHtml, settingsInput } from './feedbackui.ts';
import { SEVERITY_RANK } from './feedback.ts';
import type { Ui } from './ui.ts';

const WEATHER = ['Clear', 'Overcast', 'Rain', 'Fog', 'Snow', 'Mist'];
const TERRAIN = ['Water', 'Open ground', 'Fields', 'Forest', 'Wetland', 'Town', 'Farmland with hedges'];
// "45 min", "1 h 05".
function duration(min: number): string {
  const m = Math.round(min);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

const PLAN_SIGHT = 6;

const MODES: { mode: MoveMode; name: string; hint: string }[] = [
  { mode: MoveMode.Hasty, name: 'Move', hint: 'fastest off-road, fires on the move' },
  { mode: MoveMode.Careful, name: 'Careful', hint: 'slowest, from cover to cover' },
  { mode: MoveMode.Assault, name: 'Assault', hint: 'fires from short halts' },
  { mode: MoveMode.Road, name: 'Road march', hint: 'keeps to roads, in column' },
];
const ICONS = {
  play: '<path d="M8 5v14l11-7z"/>',
  pause: '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>',
  units: '<path d="M4 6h16v4H4zM4 14h16v4H4z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 6l16 4M20 6L4 10" stroke="currentColor" stroke-width="1.6"/>',
  reports: '<path d="M5 5h14M5 10h14M5 15h10M5 20h7" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>',
  centre: '<circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5" stroke="currentColor" stroke-width="2"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  company: '<path d="M6 21V3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M7 4h11l-3 4 3 4H7z"/>',
  map: '<path d="M12 3 3 7.5l9 4.5 9-4.5z"/><path d="M3 12l9 4.5 9-4.5M3 16.5 12 21l9-4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
  fire: '<circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 2v6M12 16v6M2 12h6M16 12h6" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="1.8"/>',
  sandbox: '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 7.5v9M7.5 12h9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
};
const icon = (name: keyof typeof ICONS) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">${ICONS[name]}</svg>`;
const TOAST_MS = 3800;

export interface MobileOptions {
  local: boolean;   // the alpha: the game runs in the page (Restart is possible)
  site: boolean;    // the spiralnet.io build (installable, link back)
  version: string;
}

export function mobileUi(opts: MobileOptions): Ui {
  const reports: Report[] = [];
  let unread = 0;
  let sheet: '' | 'units' | 'reports' | 'alerts' | 'menu' | 'pick' | 'orders' | 'details' | 'company' | 'place' | 'fire' | 'map' | 'sandbox' = '';
  let detailId = -1;        // the unit the details sheet shows
  let placeId = -1;         // the place the place sheet shows
  let lastInfoAsk = 0;
  let lastCard = '';
  let lastSheet = '';
  let picks: UnitView[] = [];
  let confirmRestart = false;
  let savedNote = '';
  // The scenario's objective and the score, for the menu.
  const objectiveHtml = () => {
    const o = state.view?.objective;
    const tools = state.view?.sandbox ? '<p class="m-note">Sandbox in the dock places and removes units, and sets the start time, the hostiles and the weather.</p>' : '';
    if (o?.points === undefined && state.view?.sandbox) return `<h3>Sandbox</h3><p class="m-note">No victory or defeat.</p>${tools}`;
    if (!o) return '';
    if (o.points !== undefined) {
      return tools + `<h3>Sphere of influence</h3><p class="m-note"><b>${Math.round(o.influence_km2 ?? 0)} km\u00b2</b> under your influence now (${Math.round(o.held_km2 ?? 0)} held, ${Math.round(o.watched_km2 ?? 0)} in sight${o.contested_km2 ? `, ${Math.round(o.contested_km2)} contested` : ''}). Score: <b>${Math.round(o.points).toLocaleString('en')}</b>, a point for each km\u00b2 every hour.</p>`;
    }
    return `<h3>The contract</h3><p class="m-note">Break the <b>${escapeHtml(o.enemy ?? 'enemy')}</b>: ${o.enemy_effective ?? '?'} of its ${o.enemy_start ?? '?'} fighting platoons still above 30%. Yours: <b>${o.own_effective} of ${o.own_start}</b> (keep at least three).</p>`;
  };
  let hexInfo: Hex | null = null;
  let root: HTMLElement | undefined;
  const q = <T extends HTMLElement>(sel: string) => root!.querySelector(sel) as T;

  // ---- building the layout ----------------------------------------------------------------

  const build = () => {
    const el = document.createElement('div');
    root = el;
    el.id = 'm';
    el.innerHTML = `
      <header id="m-strip">
        <button id="m-play" class="m-round" aria-label="Pause or resume"></button>
        <div id="m-clock"><b id="m-time">--:--</b><span id="m-date"></span></div>
        <span id="m-weather"></span>
        <span id="m-contact" class="hidden">Contact</span>
        <span id="m-score" class="hidden"></span>
        <div id="m-speeds" role="group" aria-label="Game speed"></div>
      </header>
      <div id="m-toasts" aria-live="polite"></div>
      <nav id="m-dock">
        <button data-act="units">${icon('units')}<span>Units</span></button>
        <button data-act="reports">${icon('reports')}<span>Reports</span><i id="m-badge" class="hidden"></i></button>
        ${state.seat === 0 ? `<button data-act="company">${icon('company')}<span>Company</span></button>` : ''}
        <button data-act="fire">${icon('fire')}<span>Fire</span></button>
        ${state.seat === 0 ? `<button data-act="sandbox" class="hidden">${icon('sandbox')}<span>Sandbox</span></button>` : ''}
        <button data-act="map">${icon('map')}<span>Map</span></button>
        <button data-act="centre">${icon('centre')}<span>Centre</span></button>
        <button data-act="menu">${icon('menu')}<span>Menu</span></button>
      </nav>
      <section id="m-card" class="hidden" aria-live="polite"></section>
      <section id="m-sheet" class="hidden" role="dialog">
        <header><h2 id="m-sheet-title"></h2><button id="m-sheet-close" class="m-ghost">Close</button></header>
        <div id="m-sheet-body"></div>
      </section>`;
    document.body.appendChild(el);
    const speeds = q('#m-speeds');
    SPEEDS.forEach((s, i) => {
      if (i === 0) return;
      const b = document.createElement('button');
      b.innerHTML = `${s}<small>min/s</small>`;
      b.setAttribute('aria-label', `${s} game minutes a second`);
      b.onclick = () => send({ t: 'speed', index: i });
      speeds.appendChild(b);
    });
    q('#m-play').onclick = togglePause;
    el.querySelectorAll<HTMLButtonElement>('#m-dock button').forEach((b) => {
      b.onclick = () => {
        const act = b.dataset.act!;
        if (act === 'centre') return centre();
        openSheet(sheet === act ? '' : (act as typeof sheet));
      };
    });
    q('#m-sheet-close').onclick = () => openSheet('');
    q('#m-card').addEventListener('click', onCardClick);
    q('#m-sheet-body').addEventListener('click', onSheetClick);
    const onChange = (ev: Event) => {
      const t = ev.target as HTMLElement;
      if (filterChange(t)) renderSheet();
      else settingsInput(t);
    };
    q('#m-sheet-body').addEventListener('change', onChange);
    q('#m-sheet-body').addEventListener('input', (ev) => settingsInput(ev.target as HTMLElement));
    install.onChange(() => { if (sheet === 'menu') renderSheet(); });
  };

  // ---- the strip ----------------------------------------------------------------------------

  const showClock = () => {
    const v = state.view;
    if (v) {
      const parts = v.clock.split(' ');
      q('#m-time').textContent = parts[parts.length - 1] ?? v.clock;
      q('#m-date').textContent = parts.slice(0, -1).join(' ') + (v.night ? ' · night' : '');
      const vis = v.visibility_m < 1000 ? `${Math.max(50, Math.round(v.visibility_m / 50) * 50)} m` : `${(v.visibility_m / 1000).toFixed(0)} km`;
      q('#m-weather').textContent = `${WEATHER[v.weather] ?? ''} · ${vis}`;
    }
    const pts = v?.objective?.points;
    q('#m-score').classList.toggle('hidden', pts === undefined);
    if (pts !== undefined) q('#m-score').textContent = `${Math.round(pts).toLocaleString('en')} pts`;
    q('#m-contact').classList.toggle('hidden', !state.capped);
    q('#m-contact').textContent = `Contact · ${SPEEDS[CONTACT_CAP]} min/s`;
    const play = q('#m-play');
    play.innerHTML = icon(state.speed > 0 ? 'pause' : 'play');
    play.classList.toggle('paused', state.speed === 0);
    q('#m-speeds').querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i + 1 === state.speed));
  };

  // ---- the card -----------------------------------------------------------------------------

  const bar = (label: string, v?: number) => {
    const f = Math.max(0, Math.min(100, Math.round(v ?? 0)));
    const cls = f > 60 ? 'ok' : f > 30 ? 'mid' : 'low';
    return `<div class="m-bar"><span>${label}</span><i><b class="${cls}" style="width:${f}%"></b></i><em>${v === undefined ? '-' : f + '%'}</em></div>`;
  };
  const typeTag = (u: UnitView) => `<span class="m-type">${UNIT_TYPE_NAMES[u.type]}</span>`;
  const teamDot = (u?: UnitView) => {
    const t = teamOf(u);
    return t ? `<i class="m-dot" style="background:${TEAM_COLOURS[t.color % 8]}"></i>` : '';
  };

  // The route waiting for Send: its legs, time and length as the rules path it, and the delay.
  const routeNote = (ou: UnitView) => {
    const pl = currentPlan();
    const n = state.waypoints.length;
    const legs = n ? `<b>${n + 1} legs</b> through ${n} waypoint${n === 1 ? '' : 's'}. ` : '';
    if (!pl) return `${legs}Working out the route…`;
    if (pl.delay !== undefined && pl.delay < 0) return `${legs}<em class="warn">${escapeHtml(pl.why ?? 'No route there.')}</em>`;
    const km = (pl.legs ?? []).reduce((a, l) => a + l.km, 0);
    const bad = (pl.legs ?? []).findIndex((l) => l.min < 0);
    return `${legs}${bad >= 0 ? `<em class="warn">Leg ${bad + 1} has no way through.</em> ` : ''}About <b>${duration(pl.min ?? 0)}</b> on the move, ${km.toFixed(1)} km. The order reaches them in about <b>${pl.delay ?? ou.move_delay ?? '?'} min</b>.`;
  };

  // Fire on the place of a move waiting for Send: the selected platoon calls for fire (the guns
  // of its pool fire on what it sees there), or the selected guns fire blind.
  const fireRow = () => {
    const gun = selectedGun();
    const spot = gun ? undefined : spotter();
    if (!gun && !spot) return '';
    return `<div class="m-row">${spot ? `<button class="m-plain" data-act="call-fire">Call for fire here</button>` : ''}${gun ? `<button class="m-plain" data-act="blind-fire">Fire blind here</button>` : ''}</div>
      <p class="m-hint">${spot ? `${escapeHtml(spot.name ?? '')} calls the guns of its fire support pool onto this place.` : `${escapeHtml(gun!.name ?? '')} fires on the place unobserved.`}</p>`;
  };

  const toolHooks: ToolHooks = {
    close() {
      openSheet('');
      hexInfo = null;
      changed();
    },
    render() {
      renderCard();
      if (sheet) renderSheet();
      state.dirty = true;
    },
    show(col, row) {
      hooks.show(col, row);
    },
  };

  const hooks: CompanyHooks = {
    openPlace(id) {
      placeId = id;
      openSheet('place');
    },
    close() {
      openSheet('');
      clearSelection();
      hexInfo = null;
      changed();
    },
    show(col, row) {
      state.renderer?.centerOn(col, row);
      state.dirty = true;
      openSheet('');
      hexInfo = { col, row };
      changed();
      keepVisible(hexInfo);
    },
    render() {
      renderCard();
      if (sheet) renderSheet();
      state.dirty = true;
    },
  };

  const sandboxHooks: SandboxHooks = {
    open() {
      openSheet('sandbox');
      changed();
    },
    close() {
      openSheet('');
      clearSelection();
      hexInfo = null;
      changed();
    },
    render() {
      renderCard();
      if (sheet) renderSheet();
      state.dirty = true;
    },
  };

  // The Sandbox button shows in a sandbox game only.
  const showSandboxButton = () => {
    const b = root?.querySelector('#m-dock [data-act="sandbox"]');
    b?.classList.toggle('hidden', !state.view?.sandbox);
  };

  const renderCard = () => {
    const card = q('#m-card');
    const sel = unitById(state.selected);
    const ou = orderUnit();
    let html = '';
    if (toolActive()) {
      html = toolCardHtml();
    } else if (state.pick) {
      html = pickHtml();
    } else if (state.pending && ou) {
      const p = state.pending;
      const enemy = p.enemy !== undefined ? state.view?.units.find((u) => u.id === p.enemy) : undefined;
      const where = bearing(ou, p) + (enemy ? `, toward ${enemy.ghost ? 'the last sighting of an enemy' : escapeHtml(enemy.name ?? 'the enemy')}` : '');
      const town = nearestTown(p);
      html = `<div class="m-head">${teamDot(ou)}<b>Move ${escapeHtml(selectionName())}</b><span>${where}${town ? ` · ${escapeHtml(town)}` : ''}</span></div>
        <div class="m-chips" role="radiogroup">${MODES.map((m) => `<button role="radio" aria-checked="${m.mode === p.mode}" data-mode="${m.mode}" class="${m.mode === p.mode ? 'on' : ''}"><b>${m.name}</b><small>${m.hint}</small></button>`).join('')}</div>
        <p class="m-note" id="m-route"></p>
        <div class="m-row"><button class="m-ghost" data-act="cancel">Cancel</button><button class="m-plain" data-act="waypoint"${state.waypoints.length >= 15 ? ' disabled' : ''}>+ Waypoint</button><button class="m-go" data-act="send" id="m-send">Send</button></div>
        ${state.waypoints.length ? '<div class="m-row"><button class="m-plain" data-act="undo-wp">Undo the last waypoint</button></div>' : ''}
        ${fireRow()}`;
    } else if (state.waypoints.length && ou) {
      const n = state.waypoints.length;
      html = `<div class="m-head">${teamDot(ou)}<b>Route for ${escapeHtml(selectionName())}</b><span>${n} waypoint${n === 1 ? '' : 's'} laid</span></div>
        <p class="m-note">Tap the map for the next leg. Each leg keeps the move mode it was laid with.</p>
        <div class="m-row"><button class="m-ghost" data-act="cancel">Cancel</button><button class="m-plain" data-act="undo-wp">Undo</button></div>`;
    } else if (state.followTarget >= 0 && ou) {
      const t = unitById(state.followTarget);
      const team = teamOf(t);
      html = `<div class="m-head">${teamDot(ou)}<b>${escapeHtml(selectionName())}</b><span>${t ? bearing(ou, t) : ''} to ${escapeHtml(t?.name ?? '')}</span></div>
        <button class="m-go m-wide" data-act="follow">Follow ${escapeHtml(t?.name ?? '')} in formation</button>
        <p class="m-note">${state.team && teamOf(ou) ? 'The whole team joins' : 'Joins'} ${team ? escapeHtml(team.name) : `a new team led by ${escapeHtml(t?.name ?? '')}`} and keeps a place beside it. The order reaches them in about <b>${ou.delay ?? '?'} min</b>.</p>
        <div class="m-row"><button class="m-ghost" data-act="cancel">Cancel</button><button class="m-plain" data-act="select-target">Select ${escapeHtml(t?.name ?? '')}</button></div>`;
    } else if (sel && sel.own) {
      const t = teamOf(sel);
      const s = unitState(sel);
      const ids = selectionIds();
      const title = state.team && t ? `${t.name} · ${ids.length} platoon${ids.length === 1 ? '' : 's'}` : sel.name ?? '';
      const sub = state.team && t ? `led by ${escapeHtml(unitById(t.leader)?.name ?? '')}` : `${escapeHtml(sel.equipment ?? '')}${t ? ` · ${escapeHtml(t.name)}${sel.leader ? ' leader' : sel.follow ? '' : ', on its own'}` : ''}`;
      const members = state.team && t
        ? `<div class="m-members">${ids.map((id) => unitById(id)).filter(Boolean).map((u) => `<button data-unit="${u!.id}">${typeTag(u!)}${escapeHtml(u!.name ?? '')}</button>`).join('')}</div>`
        : '';
      const lead = orderUnit()!;
      const ls = unitState(lead);
      const canTeam = inFormation(sel);
      const detached = !!t && !sel.leader && !sel.follow;
      html = `<div class="m-head">${teamDot(sel)}<b>${escapeHtml(title)}</b><span>${sub}</span><button class="m-x" data-act="deselect" aria-label="Deselect">×</button></div>
        ${members}
        <div class="m-bars">${bar('Strength', lead.strength)}${bar('Morale', lead.morale)}${bar('Fuel', lead.fuel)}${bar('Ammo', lead.ammo)}</div>
        <p class="m-state ${ls.cls}">${ls.cls ? escapeHtml(ls.text) : `${escapeHtml(state.team && t ? 'Team ' + ls.text : s.text)} · orders take ${lead.delay ?? '?'} min`}</p>
        ${sel.militia ? '<p class="m-note">Militia hold their town and take no orders.</p><div class="m-row"><button class="m-plain" data-act="details">Details</button></div>' : `<div class="m-row">
          <button class="m-plain" data-act="hold">Hold</button>
          <button class="m-go" data-act="orders">Orders</button>
          <button class="m-plain" data-act="details">Details</button>
        </div>
        ${canTeam || detached ? `<div class="m-row">
          ${canTeam ? `<button class="m-plain" data-act="${state.team ? 'platoon' : 'team'}">${state.team ? 'This platoon only' : 'Whole team'}</button>` : ''}
          ${detached ? '<button class="m-plain" data-act="rejoin">Rejoin team</button>' : ''}
        </div>` : ''}
        <p class="m-hint">Tap the map to move ${state.team && t ? 'the team' : 'it'}. Tap another of your units to follow it.</p>`}`;
    } else {
      const e = state.inspect >= 0 ? state.view?.units.find((u) => u.id === state.inspect) : undefined;
      if (e) {
        html = `<div class="m-head"><b class="foe">${escapeHtml(e.ghost ? 'Enemy, last seen here' : e.name ?? 'Enemy')}</b><span>${UNIT_TYPE_NAMES[e.type]}${e.ghost ? ` · ${e.seen_min} min ago` : e.moving ? ' · moving' : ' · stationary'}${e.firing ? ' · firing' : ''}</span><button class="m-x" data-act="deselect" aria-label="Close">×</button></div>
          <p class="m-note">${e.ghost ? 'Where it was last seen. It may have moved since.' : 'Seen now. Its strength and orders are not known.'}</p>
          ${state.view?.sandbox && state.seat === 0 && !e.ghost ? '<div class="m-row"><button class="m-plain" data-act="sbx-remove-sel">Remove it</button></div>' : ''}`;
      } else if (state.civ >= 0) {
        // A civilian (MRK-75): what it is, where from and to, what it is doing.
        const c = state.view?.civilians?.find((x) => x.id === state.civ);
        const i = state.civInfo;
        const name = i?.name ?? CIV_KINDS[c?.kind ?? -1] ?? 'vehicle';
        const sub = !c ? 'out of sight now'
          : i?.state ? [i.home ? `from ${escapeHtml(i.home)}` : '', i.dest && i.state === 'driving' ? `${i.fleeing ? 'turned back to' : 'to'} ${escapeHtml(i.dest)}` : '', escapeHtml(i.state)].filter(Boolean).join(' · ')
          : CIV_STATES[c.state] ?? '';
        html = `<div class="m-head"><b class="civ">Civilian ${escapeHtml(name)}</b><span>${sub}</span><button class="m-x" data-act="deselect" aria-label="Close">×</button></div>
          <p class="m-note">${i?.fleeing ? 'Turned away from the fighting. ' : ''}Civilians are no side: nobody orders or fires at them, and they take no damage. They slow columns on the roads they share and get out of the way of fighting.</p>
          ${state.view?.sandbox && state.seat === 0 && c ? '<div class="m-row"><button class="m-plain" data-act="sbx-remove-sel">Remove it</button></div>' : ''}`;
      } else if (hexInfo && placeAt(hexInfo)) {
        const p = placeAt(hexInfo)!;
        const owner = p.own ? 'yours' : p.owner === 1 ? 'held by the hostiles' : p.owner === 2 ? 'held by a rival band' : 'nobody holds it, as far as you know';
        html = `<div class="m-head"><b class="${p.owner === 1 || p.owner === 2 ? 'foe' : ''}">${escapeHtml(p.name)}</b><span>${PLACE_KINDS[p.kind] ?? ''} · ${owner}${p.own && p.loyalty !== undefined ? ` · loyalty ${Math.round(p.loyalty)}` : ''}${p.militia_max ? ` · militia ${p.militia ?? '?'}/${p.militia_max}` : ''}</span><button class="m-x" data-act="deselect" aria-label="Close">×</button></div>
          ${p.seat ? `<p class="m-note">Seat of the company: <b>${escapeHtml(p.seat.name)}</b>.</p>` : ''}
          <div class="m-row"><button class="m-plain" data-place="${p.id}">Open ${escapeHtml(p.name)}</button>${p.own ? `<button class="m-plain" data-act="route-from" data-a="${p.id}">Supply route from here</button>` : ''}</div>
          <p class="m-hint">Tap one of your units to give it orders.</p>`;
      } else if (hexInfo && state.map) {
        const g = state.map.grid;
        const t = g.terrain(hexInfo.col, hexInfo.row);
        const town = nearestTown(hexInfo);
        const at = `data-col="${hexInfo.col}" data-row="${hexInfo.row}"`;
        html = `<div class="m-head"><b>${TERRAIN[t] ?? ''}</b><span>${t === 0 ? '' : `${g.elev(hexInfo.col, hexInfo.row)} m`}${town ? ` · ${escapeHtml(town)}` : ''}</span><button class="m-x" data-act="deselect" aria-label="Close">×</button></div>
          ${hexIntelHtml(hexInfo)}
          <div class="m-row"><button class="m-plain" data-tool="ruler" ${at}>Measure from here</button><button class="m-plain" data-tool="sight" ${at}>Sight from here</button></div>
          ${state.seat === 0 ? `<div class="o-seg-row m-marks"><span>Mark here:</span>${['Objective', 'Phase line', 'TRP', 'Note', 'No-fire area'].map((n, k) => `<button data-tool="mark" data-kind="${k}" ${at}>${n}</button>`).join('')}</div>` : ''}
          <p class="m-hint">Tap one of your units to give it orders.</p>`;
      }
    }
    card.classList.toggle('hidden', !html);
    // Only when it changed: replacing the buttons under a finger would lose the tap.
    if (html !== lastCard) card.innerHTML = html;
    lastCard = html;
    // The route's figures change as the plan arrives: only they are rewritten, so a finger on
    // a button of the card never loses it.
    const note = card.querySelector('#m-route');
    if (note && ou) {
      const text = routeNote(ou);
      if (note.innerHTML !== text) note.innerHTML = text;
      const sendBtn = card.querySelector<HTMLButtonElement>('#m-send');
      if (sendBtn) sendBtn.disabled = state.plan?.delay !== undefined && state.plan.delay < 0;
    }
    document.body.classList.toggle('m-card-open', !!html);
  };

  const onCardClick = (ev: Event) => {
    const b = (ev.target as HTMLElement).closest('button');
    if (!b) return;
    if (toolsButton(b, toolHooks)) return changed();
    if (sandboxButton(b, sandboxHooks)) return changed();
    if (companyButton(b, hooks)) return changed();
    if (b.dataset.mode !== undefined && state.pending) {
      state.pending.mode = Number(b.dataset.mode) as MoveMode;
      state.lastMode = state.pending.mode;
      return changed();
    }
    if (b.dataset.unit !== undefined) {
      selectUnit(Number(b.dataset.unit), true);
      return changed();
    }
    switch (b.dataset.act) {
      case 'send':
        if (state.pending) {
          sendMove(state.pending);
          haptic('order');
          state.pending = null;
        }
        break;
      case 'follow':
        sendFollow(state.followTarget);
        haptic('order');
        state.followTarget = -1;
        break;
      case 'select-target':
        selectUnit(state.followTarget);
        break;
      case 'cancel':
        state.pending = null;
        state.waypoints = [];
        state.followTarget = -1;
        break;
      case 'hold':
        sendHold();
        haptic('order');
        break;
      case 'waypoint':
        if (addWaypoint()) haptic('select');
        break;
      case 'undo-wp':
        undoWaypoint();
        break;
      case 'call-fire':
      case 'blind-fire':
        if (state.pending) {
          callFire(state.pending.col, state.pending.row, b.dataset.act === 'blind-fire');
          haptic('order');
          state.pending = null;
        }
        break;
      case 'team':
        selectUnit(state.selected);
        break;
      case 'platoon':
        selectUnit(state.selected, true);
        break;
      case 'rejoin':
        send({ t: 'follow', unit: state.selected, target: teamOf(unitById(state.selected))?.leader ?? -1 });
        break;
      case 'deselect':
        clearSelection();
        hexInfo = null;
        break;
      case 'orders':
        askInfo(true);
        openSheet('orders');
        return;
      case 'details':
        detailId = state.selected;
        askInfo(true);
        openSheet('details');
        return;
    }
    changed();
  };

  // The details of the selection (and the unit the details sheet shows), at most every 2 s.
  const askInfo = (now = false) => {
    const t = performance.now();
    if (!now && t - lastInfoAsk < 2000) return;
    lastInfoAsk = t;
    const ids = new Set(selectionIds());
    if (detailId >= 0) ids.add(detailId);
    requestInfo([...ids]);
  };

  // ---- sheets -------------------------------------------------------------------------------

  const openSheet = (which: typeof sheet) => {
    sheet = which;
    lastSheet = '';
    state.companyOpen = which === 'company' || which === 'place' || which === 'fire' || which === 'sandbox';
    if (which === 'company' || which === 'place') send({ t: 'company' });
    if (which === 'fire') send({ t: 'firestate' });
    if (which === 'sandbox') send({ t: 'sbstate' });
    confirmRestart = false;
    if (which === 'reports') {
      unread = 0;
      showBadge();
    }
    root!.querySelectorAll<HTMLButtonElement>('#m-dock button').forEach((b) => b.classList.toggle('on', b.dataset.act === which || (which === 'place' && b.dataset.act === 'company')));
    renderSheet();
  };

  const unitRow = (u: UnitView) => {
    const s = unitState(u);
    const f = Math.round(u.strength ?? 0);
    return `<button class="m-unit ${selectionIds().includes(u.id) ? 'sel' : ''}" data-unit="${u.id}">${typeTag(u)}<span class="n">${escapeHtml(u.name ?? '')}</span><span class="s ${s.cls}">${escapeHtml(s.text)}</span><i class="m-mini"><b style="width:${f}%"></b></i></button>`;
  };

  const renderSheet = () => {
    const el = q('#m-sheet');
    el.classList.toggle('hidden', !sheet);
    document.body.classList.toggle('m-sheet-open', !!sheet);
    if (!sheet) return;
    const realBody = q('#m-sheet-body');
    const body = { innerHTML: '' };
    const title = q('#m-sheet-title');
    const flush = () => {
      if (body.innerHTML !== lastSheet || realBody.childElementCount === 0) realBody.innerHTML = body.innerHTML;
      lastSheet = body.innerHTML;
    };
    if (sheet === 'units') {
      const own = (state.view?.units ?? []).filter((u) => u.own);
      const teams = state.view?.teams ?? [];
      const inTeam = new Set<number>();
      let html = '';
      for (const t of teams) {
        const ids = [t.leader, ...t.members];
        ids.forEach((id) => inTeam.add(id));
        html += `<div class="m-team"><button class="m-team-head" data-team="${t.leader}"><i class="m-dot" style="background:${TEAM_COLOURS[t.color % 8]}"></i>${escapeHtml(t.name)}<small>${ids.length} platoons · select the team</small></button>${ids.map((id) => unitById(id)).filter(Boolean).map((u) => unitRow(u!)).join('')}</div>`;
      }
      const loose = own.filter((u) => !inTeam.has(u.id));
      if (loose.length) html += `<div class="m-team"><div class="m-team-head plain">Not in a team</div>${loose.map(unitRow).join('')}</div>`;
      title.textContent = `Your units (${own.length})`;
      body.innerHTML = html || '<p class="m-note">No units left.</p>';
    } else if (sheet === 'reports') {
      title.textContent = state.seat === 0 ? 'Reports' : 'Messages';
      // The event history (feedback.ts): filter by kind and severity; tap a line to go there.
      const shown = reports.map((r, i) => [r, i] as const).filter(([r]) => passesFilter(r.fb));
      body.innerHTML = historyFilterHtml() + (shown.length
        ? `<ol class="m-reports">${shown.map(([r, i]) => `<li class="${eventClass(r.fb, r.notice, r.pause)}" data-r="${i}">${eventHtml(r.text, r.clock, r.fb)}</li>`).join('')}</ol>`
        : `<p class="m-note">${reports.length ? 'Nothing of that kind.' : 'Nothing yet.'}</p>`);
    } else if (sheet === 'alerts') {
      title.textContent = 'Alerts, sound and vibration';
      body.innerHTML = `<div class="m-row" style="margin-top:4px"><button class="m-ghost" data-act="to-menu">\u2190 Menu</button></div>${settingsHtml()}`;
    } else if (sheet === 'orders') {
      const m = ordersModel();
      title.textContent = `Orders: ${selectionName()}`;
      body.innerHTML = m ? ordersHtml(m) : '<p class="m-note">Select one of your units first.</p>';
    } else if (sheet === 'details') {
      const u = unitById(detailId);
      const t = state.team ? teamOf(unitById(state.selected)) : undefined;
      const info = state.info.get(detailId);
      title.textContent = u?.name ?? 'Details';
      const members = t ? `<div class="m-members">${selectionIds().map((id) => unitById(id)).filter(Boolean).map((x) => `<button data-detail="${x!.id}" class="${x!.id === detailId ? 'on' : ''}">${typeTag(x!)}${escapeHtml(x!.name ?? '')}</button>`).join('')}</div>` : '';
      body.innerHTML = members + (info ? detailsHtml(info) : '<p class="m-note">Getting the details…</p>');
    } else if (sheet === 'map') {
      title.textContent = 'Map';
      body.innerHTML = mapSheetHtml();
    } else if (sheet === 'company') {
      title.textContent = 'The company';
      body.innerHTML = companyHtml();
    } else if (sheet === 'place') {
      title.textContent = placeById(placeId)?.name ?? 'Place';
      body.innerHTML = `<div class="m-row" style="margin-top:4px"><button class="m-ghost" data-act="to-company">← The company</button></div>${placeHtml(placeId)}`;
    } else if (sheet === 'fire') {
      title.textContent = 'Fire support';
      body.innerHTML = fireHtml();
    } else if (sheet === 'sandbox') {
      title.textContent = 'Sandbox';
      body.innerHTML = sandboxHtml();
    } else if (sheet === 'pick') {
      title.textContent = 'Which one?';
      body.innerHTML = picks.map((u) => (u.own ? unitRow(u) : `<button class="m-unit" data-unit="${u.id}">${typeTag(u)}<span class="n foe">${escapeHtml(u.ghost ? 'Enemy, last seen' : u.name ?? 'Enemy')}</span></button>`)).join('');
    } else if (sheet === 'menu') {
      title.textContent = 'Murks 1989';
      let inst = '';
      if (opts.site && !install.installed()) {
        if (install.canPrompt()) inst = '<button class="m-go m-wide" data-act="install">Install the app</button><p class="m-note">Opens full screen from your home screen, and starts faster.</p>';
        else if (install.ios()) inst = '<p class="m-note"><b>Install the app:</b> in Safari, tap Share, then <b>Add to Home Screen</b>.</p>';
      }
      body.innerHTML = `${objectiveHtml()}${inst}
        <div class="m-row"><button class="m-plain" data-act="alerts">Alerts, sound, vibration</button></div>
        <div class="m-row"><button class="m-plain" data-act="save">Save now</button>${opts.local ? '<button class="m-plain" data-act="restart">Back to the title</button>' : ''}</div>
        ${savedNote ? `<p class="m-note">${escapeHtml(savedNote)}</p>` : ''}
        <h3>How to play</h3>
        <ul class="m-help">
          <li><b>Select:</b> tap a unit. A platoon in a team selects its whole team; tap it again for the platoon alone.</li>
          <li><b>Move:</b> tap the map, choose Move, Careful, Assault or Road march, then Send.</li>
          <li><b>Follow:</b> with a unit selected, tap another of yours, then Follow: it joins that unit's team and keeps a place beside it.</li>
          <li><b>Orders take time:</b> they go down the chain of command and arrive after the command delay shown on the card.</li>
          <li><b>Map:</b> drag to pan, pinch to zoom. Units shows your company; Centre jumps to the selection or the HQ.</li>
          <li><b>Time:</b> the clock runs in real time at the speed you pick; it slows to ${SPEEDS[CONTACT_CAP]} min/s in contact.</li>
          <li><b>Fire support:</b> with a platoon selected, tap the target, then Call for fire. Select the guns to fire blind. Fire shows the missions and fire plans.</li>
          ${state.view?.sandbox ? '<li><b>Sandbox:</b> pick a unit and a side in the Sandbox sheet, then tap the map to place it. Remove units the same way. Set the start time before you run the clock.</li>' : ''}
          ${state.seat === 0 ? '<li><b>The company:</b> stores, supply routes and your places. Tap a town on the map to open it: train militia, requisition, start a supply route.</li>' : ''}
        </ul>
        ${opts.local && confirmRestart ? '<p class="m-note">Go back to the title? The game is saved first, so Continue brings you back here.</p><div class="m-row"><button class="m-ghost" data-act="restart-no">Keep playing</button><button class="m-go" data-act="restart-yes">Back to the title</button></div>' : ''}
        ${opts.site ? '<p class="m-note"><a href="https://spiralnet.io/wargaming/">More on spiralnet.io</a></p>' : ''}
        <p class="m-version">${escapeHtml(opts.version)}</p>`;
    }
    flush();
  };

  const onSheetClick = async (ev: Event) => {
    const t = ev.target as HTMLElement;
    const b = t.closest('button');
    const li = t.closest('li[data-r]') as HTMLElement | null;
    if (li) {
      const r = reports[Number(li.dataset.r)];
      const u = r?.unit !== undefined ? unitById(r.unit) : undefined;
      const at = u ?? r?.fb?.location; // where it happened, as far as the company knows
      if (at) {
        state.renderer?.centerOn(at.col, at.row);
        state.dirty = true;
        openSheet('');
      }
      return;
    }
    if (!b) return;
    if (b.dataset.act === 'to-company') return openSheet('company');
    if (b.dataset.act === 'to-menu') return openSheet('menu');
    if (b.dataset.act === 'alerts') return openSheet('alerts');
    if (sheet === 'alerts' && settingsButton(b)) return renderSheet();
    if (toolsButton(b, toolHooks)) return;
    if (sandboxButton(b, sandboxHooks)) {
      if (sheet) renderSheet();
      return;
    }
    if (companyButton(b, hooks)) {
      if (sheet) renderSheet();
      return;
    }
    if (b.dataset.cmd !== undefined) {
      const kind = Number(b.dataset.cmd);
      sendCmd(kind, Number(b.dataset.arg ?? 0));
      haptic('order');
      if (kind >= 9) {
        setTimeout(() => askInfo(true), 150); // standing orders and Insist: show the change
      } else {
        openSheet('');
      }
      return;
    }
    if (b.dataset.act === 'hold' && sheet === 'orders') {
      sendHold();
      haptic('order');
      openSheet('');
      return;
    }
    if (b.dataset.detail !== undefined) {
      detailId = Number(b.dataset.detail);
      askInfo(true);
      renderSheet();
      return;
    }
    if (b.dataset.team !== undefined) {
      selectUnit(Number(b.dataset.team));
      centre();
      openSheet('');
      return changed();
    }
    if (b.dataset.unit !== undefined) {
      const u = state.view?.units.find((x) => x.id === Number(b.dataset.unit));
      if (sheet === 'pick' && u) {
        openSheet('');
        return handleUnit(u);
      }
      if (u) {
        selectUnit(u.id, !inFormation(u));
        state.renderer?.centerOn(u.col, u.row);
      }
      openSheet('');
      return changed();
    }
    switch (b.dataset.act) {
      case 'install':
        await install.prompt();
        renderSheet();
        break;
      case 'restart':
        confirmRestart = true;
        renderSheet();
        break;
      case 'restart-no':
        confirmRestart = false;
        renderSheet();
        break;
      case 'restart-yes':
        await (window as unknown as { murksSave?: () => Promise<void> }).murksSave?.();
        location.reload();
        break;
      case 'save': {
        await (window as unknown as { murksSave?: () => Promise<void> }).murksSave?.();
        const s = (state as { lastSave?: { ok: boolean } }).lastSave;
        savedNote = s?.ok ? `Saved at ${state.view?.clock ?? ''}.` : 'This browser could not save the game.';
        renderSheet();
        break;
      }
    }
  };

  // ---- toasts and reports -------------------------------------------------------------------

  const showBadge = () => {
    const b = q('#m-badge');
    b.classList.toggle('hidden', unread === 0);
    b.textContent = unread > 9 ? '9+' : String(unread);
  };

  // Alerts (feedback foundation): the severity written on each, the most severe on top, a
  // critical one staying until it is tapped. Tap one to go where it happened.
  const toast = (r: Report) => {
    const box = q('#m-toasts');
    const e = r.fb;
    const el = document.createElement('button');
    el.className = `m-toast ${eventClass(e, false, r.pause)}`;
    if (e?.severity === 'critical') el.setAttribute('role', 'alert');
    el.innerHTML = eventHtml(r.text, r.clock, e);
    const rank = e ? SEVERITY_RANK[e.severity] : 1;
    el.dataset.rank = String(rank);
    el.onclick = () => {
      const u = r.unit !== undefined ? unitById(r.unit) : undefined;
      const at = u ?? e?.location;
      if (at && state.renderer) {
        state.renderer.centerOn(at.col, at.row);
        state.dirty = true;
      }
      el.remove();
    };
    const before = [...box.children].find((c) => Number((c as HTMLElement).dataset.rank ?? 1) <= rank);
    box.insertBefore(el, before ?? null);
    while (box.children.length > 3) box.lastChild?.remove();
    setTimeout(() => el.remove(), alertMs(e, r.pause ? TOAST_MS * 1.6 : TOAST_MS));
  };

  // ---- the map ------------------------------------------------------------------------------

  const centre = () => {
    const r = state.renderer;
    if (!r) return;
    const u = orderUnit() ?? state.view?.units.find((x) => x.own && x.type === 0) ?? state.view?.units.find((x) => x.own);
    if (u) r.centerOn(u.col, u.row);
    state.dirty = true;
  };

  // Keep a place on the map clear of the card (portrait: above it; landscape: left of it).
  const keepVisible = (h: Hex) => {
    const r = state.renderer;
    const card = q('#m-card');
    if (!r || card.classList.contains('hidden')) return;
    const rect = card.getBoundingClientRect();
    const x = r.toScreenX(500 * (h.col + 0.5 * (h.row & 1)) + 250), y = r.toScreenY((500 / Math.sqrt(3)) * (1.5 * h.row + 1));
    const portrait = rect.left < 40;
    if (portrait && y > rect.top - 40) r.camera.y += (y - (rect.top - 40) + 40) / r.camera.scale;
    if (!portrait && x > rect.left - 40) r.camera.x += (x - (rect.left - 40) + 40) / r.camera.scale;
    state.dirty = true;
  };

  const changed = () => {
    renderCard();
    if (sheet === 'units') renderSheet();
    state.dirty = true;
  };

  const canOrder = () => {
    const ou = orderUnit();
    return !!ou && !!ou.own && !ou.militia;
  };

  const handleUnit = (u: UnitView) => {
    hexInfo = null;
    if (!u.own) {
      if (canOrder()) {
        state.pending = { col: u.col, row: u.row, mode: state.lastMode, enemy: u.id };
        state.followTarget = -1;
      } else {
        clearSelection();
        state.inspect = u.id;
      }
      return;
    }
    const sel = unitById(state.selected);
    if (!sel || !sel.own) return selectUnit(u.id);
    if (selectionIds().includes(u.id) || u.id === state.selected) {
      if (state.team) selectUnit(u.id, true);            // the team -> this platoon
      else if (u.id === state.selected && inFormation(u)) selectUnit(u.id); // the platoon -> its team
      else selectUnit(u.id, true);
      return;
    }
    if (!canOrder() || u.militia) return selectUnit(u.id);
    state.followTarget = u.id;                            // offer: follow it, or select it
    state.pending = null;
  };

  const ui: Ui = {
    minHit: 24,
    start() {
      document.body.classList.add('mobile');
      build();
      showClock();
      showSandboxButton();
      renderCard();
    },
    onView() {
      showClock();
      showSandboxButton();
      // A selected unit that is gone (destroyed) ends the selection.
      if (state.selected >= 0 && !unitById(state.selected)) clearSelection();
      renderCard();
      if (sheet === 'units' || sheet === 'reports') renderSheet();
      if (sheet === 'orders' || sheet === 'details') askInfo();
    },
    onInfo() {
      if (sheet === 'orders' || sheet === 'details') renderSheet();
    },
    onPlan() {
      renderCard();
    },
    onMapTools() {
      if (sheet === 'map') renderSheet();
      renderCard();
    },
    onCivilian() {
      renderCard();
    },
    onCompany() {
      if (sheet === 'company' || sheet === 'place' || sheet === 'fire' || sheet === 'sandbox') renderSheet();
      if (state.pick || hexInfo) renderCard();
    },
    onClock: showClock,
    onSelection: changed,
    report(r: Report) {
      // The same report again, folded by the feedback manager: its line shows the count.
      if (r.fb && reports.slice(0, 20).some((x) => x.fb === r.fb)) {
        if (sheet === 'reports') renderSheet();
        return;
      }
      reports.unshift(r);
      if (reports.length > 200) reports.pop();
      if (!root) return; // before the map is up (server mode): kept for the Reports sheet
      if (sheet !== 'reports' && !r.notice && r.fb?.type !== 'order-ack') {
        unread++;
        showBadge();
      }
      if (r.fb ? r.fb.channels.visual : r.notice || r.pause) toast(r);
      if (sheet === 'reports') renderSheet();
    },
    tap(sx, sy) {
      const r = state.renderer!;
      if (sheet) openSheet('');
      if (toolActive()) {
        const h = r.hexAt(sx, sy);
        if (h) toolsTap(h);
        haptic('select');
        return changed();
      }
      if (state.pick?.kind === 'sbx-remove') {
        // The unit under the finger (the top one of a stack: tap again for the next), or else
        // a civilian.
        const hit = r.unitsAt(state.view?.units ?? [], sx, sy, ui.minHit).find((u) => !u.ghost);
        const civ = hit ? null : r.civilianAt(civiliansShown(), sx, sy, ui.minHit);
        const h = r.hexAt(sx, sy);
        if (h && (hit || civ)) {
          pickTap(h, hit?.id ?? -1, civ?.id ?? -1);
          haptic('select');
        } else {
          toast({ text: 'Nothing there: tap the unit or civilian to remove.', notice: true });
        }
        return changed();
      }
      if (state.pick) {
        const h = r.hexAt(sx, sy);
        if (h) {
          const p = state.pick;
          const place = placeAt(h);
          if (p.kind === 'route' && (!place || (p.source < 0 && !place.own))) {
            toast({ text: !place ? 'Not a place: tap a town, a farm or a depot.' : `${place.name} is not yours: send from a place you hold.`, notice: true });
          } else if (p.kind === 'route' && p.source >= 0 && place && !place.own) {
            toast({ text: `${place.name} is not yours: deliver to a place you hold, or to the field trains.`, notice: true });
          } else {
            pickTap(h);
            haptic('select');
          }
        }
        return changed();
      }
      const hits = r.unitsAt(state.view?.units ?? [], sx, sy, ui.minHit);
      // A stack of several units in one hex: ask which.
      if (hits.length > 1 && hits[0].col === hits[1].col && hits[0].row === hits[1].row && !state.pending) {
        picks = hits.filter((u) => u.col === hits[0].col && u.row === hits[0].row);
        return openSheet('pick');
      }
      const hit = hits[0];
      if (hit && !(state.pending && !hit.own)) handleUnit(hit);
      else {
        const h = r.hexAt(sx, sy);
        if (h && canOrder()) {
          state.pending = { col: h.col, row: h.row, mode: state.pending?.mode ?? state.lastMode };
          state.followTarget = -1;
          hexInfo = null;
        } else {
          // A civilian under the finger shows on the card (MRK-75); open map shows the ground.
          const civ = r.civilianAt(civiliansShown(), sx, sy, ui.minHit);
          clearSelection();
          if (civ) {
            showCivilian(civ.id);
            hexInfo = null;
          } else {
            hexInfo = h;
            if (h && tools.layer === PLAN_SIGHT) tools.sightFrom = h; // look from where was tapped
          }
        }
      }
      changed();
      // Keep what the card is about in sight: the destination, or the selection.
      const sel = unitById(state.selected);
      if (state.pending) keepVisible(state.pending);
      else if (state.followTarget < 0 && sel) keepVisible(sel);
    },
  };
  return ui;
}
