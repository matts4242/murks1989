// The desktop layout (MRK-46/50, kept for big screens with a mouse by the user's choice in
// MRK-51): a bar along the top, the unit list on the left, the unit panel on the right,
// reports bottom left. Left-click selects, right-click orders: a move to a hex, or, on another
// of your units, follow it in formation.

import type { Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import { CONTACT_CAP, MODE_NAMES, ORDER_NAMES, SEAT_NAMES, SPEEDS, UNIT_TYPE_NAMES, type UnitView } from '../../shared/protocol.ts';
import {
  escapeHtml, nearestTown, selectUnit, send, sendFollow, sendMove, state, teamOf, unitById, type Report,
} from './app.ts';
import type { Ui } from './ui.ts';

const WEATHER = ['clear', 'overcast', 'rain', 'fog', 'snow', 'mist'];
const TERRAIN = ['water', 'open', 'fields', 'forest', 'wetland', 'town', 'farmland with hedges'];
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function unitState(u: UnitView): { text: string; pending: boolean } {
  if (u.order_in !== undefined) return { text: `order in ${u.order_in} min`, pending: true };
  if (u.militia) return { text: 'garrison', pending: false };
  if (u.moving) return { text: MODE_NAMES[u.mode ?? 0].toLowerCase(), pending: false };
  if (teamOf(u) && !u.leader && u.follow) return { text: 'in formation', pending: false };
  return { text: ORDER_NAMES[u.order ?? 0].toLowerCase(), pending: false };
}

export function desktopUi(): Ui {
  let lastUnitList = '';

  const showClock = () => {
    const v = state.view;
    if (v) {
      $('clock').textContent = v.clock + (v.night ? '  night' : '');
      $('weather').textContent = `${WEATHER[v.weather] ?? ''}, visibility ${(v.visibility_m / 1000).toFixed(1)} km`;
    }
    $('contact').classList.toggle('hidden', !state.capped);
    $('contact').textContent = `Contact: held at ${SPEEDS[CONTACT_CAP]} min/s`;
    document.querySelectorAll<HTMLButtonElement>('#speeds button').forEach((b, i) => b.classList.toggle('on', i === state.speed));
  };

  const showUnits = () => {
    const own = (state.view?.units ?? []).filter((u) => u.own);
    const sel = new Set(state.team ? [state.selected, ...(teamOf(unitById(state.selected))?.members ?? []), teamOf(unitById(state.selected))?.leader ?? -1] : [state.selected]);
    const html = own
      .map((u) => {
        const s = unitState(u);
        const t = teamOf(u);
        return `<li data-id="${u.id}" class="${sel.has(u.id) ? 'sel' : ''}"><span class="ty">${UNIT_TYPE_NAMES[u.type]}</span><span>${escapeHtml(u.name ?? '')}${t ? ` <small class="tm">${escapeHtml(t.name)}</small>` : ''}</span><span class="st${s.pending ? ' pend' : ''}">${s.text}</span></li>`;
      })
      .join('');
    if (html === lastUnitList) return;
    lastUnitList = html;
    const list = $('unit-list');
    list.innerHTML = html;
    list.querySelectorAll('li').forEach((li) => {
      li.addEventListener('click', () => {
        const id = Number(li.dataset.id);
        const u = unitById(id);
        selectUnit(id, !u?.leader);
        if (u && state.renderer) state.renderer.centerOn(u.col, u.row);
        ui.onSelection();
      });
    });
  };

  const showDetail = () => {
    const el = $('detail');
    const u = unitById(state.selected);
    if (!u) {
      el.innerHTML = `<div class="hint">Left-click a unit to select it. Right-click the map to move it there, or another of your units to follow it in formation. Orders travel down the chain of command, so they arrive after the command delay.</div>`;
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
    const t = teamOf(u);
    el.innerHTML = `<h3>${escapeHtml(u.name ?? '')}</h3>
      <div class="eq">${escapeHtml(u.equipment ?? '')}${t ? ` · ${escapeHtml(t.name)}${u.leader ? ' leader' : ''}` : ''}</div>
      <table>
        <tr><td>Elements</td><td>${u.elements} of ${u.elements_max}</td></tr>
        <tr><td>Strength</td><td>${pct(u.strength)}</td></tr>
        <tr><td>Morale</td><td>${pct(u.morale)}</td></tr>
        <tr><td>Fuel / ammo</td><td>${pct(u.fuel)} / ${pct(u.ammo)}</td></tr>
        <tr><td>Doing</td><td>${s.text}</td></tr>
        <tr><td>Command delay now</td><td>${u.delay} min</td></tr>
      </table>
      <div class="hint">${u.militia ? 'Militia hold their town and take no orders.' : 'Right-click to move: Shift careful, Ctrl assault, Alt road march. Right-click one of your units to follow it in formation. H holds.'}</div>`;
  };

  const showSpeedButtons = () => {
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
  };

  const ui: Ui = {
    start() {
      document.body.classList.add('desktop');
      for (const id of ['bar', 'units', 'detail', 'reports', 'status']) $(id).classList.remove('hidden');
      $('side-name').textContent = SEAT_NAMES[state.seat];
      if (state.seat !== 0) $('reports').querySelector('h2')!.textContent = 'Messages';
      showSpeedButtons();
      showDetail();
    },
    onView() {
      showClock();
      showUnits();
      showDetail();
    },
    onClock: showClock,
    onSelection() {
      lastUnitList = '';
      showUnits();
      showDetail();
    },
    report(e: Report) {
      const list = $('report-list');
      const li = document.createElement('li');
      if (e.notice) li.className = 'notice';
      else if (e.pause) li.className = 'pause';
      li.innerHTML = `${e.clock ? `<span class="t">${escapeHtml(e.clock.slice(-5))}</span>` : ''}${escapeHtml(e.text)}`;
      list.prepend(li);
      while (list.children.length > 200) list.lastChild?.remove();
    },
    tap(sx, sy) {
      const r = state.renderer!;
      const u = r.unitAt(state.view?.units ?? [], sx, sy);
      selectUnit(u ? u.id : -1, !u?.leader);
      if (u && !u.own) state.inspect = u.id;
      ui.onSelection();
    },
    secondary(sx, sy, e) {
      const r = state.renderer!;
      const sel = unitById(state.selected);
      if (!sel || !sel.own) return;
      if (sel.militia) return ui.report({ text: `${sel.name} hold their town and take no orders.`, notice: true });
      const hit = r.unitAt(state.view?.units ?? [], sx, sy);
      if (hit && hit.own && hit.id !== sel.id && !hit.militia) return sendFollow(hit.id);
      const h = r.hexAt(sx, sy);
      if (!h) return;
      const mode = e.shiftKey ? MoveMode.Careful : e.ctrlKey ? MoveMode.Assault : e.altKey ? MoveMode.Road : MoveMode.Hasty;
      sendMove({ col: h.col, row: h.row, mode });
    },
    hover(h: Hex | null) {
      const m = state.map;
      if (!h || !m) return;
      const g = m.grid;
      const t = g.terrain(h.col, h.row);
      const town = nearestTown(h);
      $('status').textContent = `${TERRAIN[t] ?? ''}${t === 0 ? '' : `, ${g.elev(h.col, h.row)} m`}   hex ${h.col},${h.row}${town ? `   ${town}` : ''}`;
    },
  };
  return ui;
}
