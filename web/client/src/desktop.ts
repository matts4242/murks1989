// The desktop layout (MRK-46/50, kept for big screens with a mouse by the user's choice in
// MRK-51): a bar along the top, the unit list on the left, the unit panel on the right,
// reports bottom left. Left-click selects, right-click orders: a move to a hex, or, on another
// of your units, follow it in formation.

import type { Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import { CONTACT_CAP, MODE_NAMES, ORDER_NAMES, SEAT_NAMES, SPEEDS, UNIT_TYPE_NAMES, type UnitView } from '../../shared/protocol.ts';
import {
  escapeHtml, nearestTown, ordersModel, requestInfo, selectUnit, selectionIds, send, sendCmd, sendFollow, sendHold, sendMove,
  state, teamOf, unitById, type Report,
} from './app.ts';
import { detailsHtml, ordersHtml } from './details.ts';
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
  let lastAsk = 0;
  let detailsOpen = false;
  let lastDetail = '';
  const askInfo = (now = false) => {
    const t = performance.now();
    if (!now && t - lastAsk < 2000) return;
    lastAsk = t;
    requestInfo(selectionIds());
  };

  const showClock = () => {
    const v = state.view;
    if (v) {
      $('clock').textContent = v.clock + (v.night ? '  night' : '');
      $('weather').textContent = `${WEATHER[v.weather] ?? ''}, visibility ${(v.visibility_m / 1000).toFixed(1)} km`;
    }
    const o = v?.objective;
    $('objective').textContent = !o ? '' : o.points !== undefined
      ? `Influence ${Math.round(o.influence_km2 ?? 0)} km\u00b2 · score ${Math.round(o.points).toLocaleString('en')}`
      : `${o.enemy ?? 'Enemy'}: ${o.enemy_effective}/${o.enemy_start} · yours ${o.own_effective}/${o.own_start}`;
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
      lastDetail = '';
      el.innerHTML = `<div class="hint">Left-click a unit to select it. Right-click the map to move it there, or another of your units to follow it in formation. Orders travel down the chain of command, so they arrive after the command delay.</div>`;
      return;
    }
    const pct = (v?: number) => (v === undefined ? '-' : `${Math.round(v)}%`);
    if (u.own) askInfo();
    if (!u.own) {
      lastDetail = '';
      el.innerHTML = `<h3 class="foe">${escapeHtml(u.name ?? 'Enemy')}</h3>
        <div class="eq">${UNIT_TYPE_NAMES[u.type]}, ${u.moving ? 'moving' : 'stationary'}${u.firing ? ', firing' : ''}</div>
        <div class="hint">Seen now. Strength and orders are not known.</div>`;
      return;
    }
    const s = unitState(u);
    const t = teamOf(u);
    const info = state.info.get(u.id);
    const m = ordersModel();
    const html = `<h3>${escapeHtml(u.name ?? '')}</h3>
      <div class="eq">${escapeHtml(u.equipment ?? '')}${t ? ` · ${escapeHtml(t.name)}${u.leader ? ' leader' : ''}` : ''}</div>
      <table>
        <tr><td>Elements</td><td>${u.elements} of ${u.elements_max}</td></tr>
        <tr><td>Strength</td><td>${pct(u.strength)}</td></tr>
        <tr><td>Morale</td><td>${pct(u.morale)}</td></tr>
        <tr><td>Fuel / ammo</td><td>${pct(u.fuel)} / ${pct(u.ammo)}</td></tr>
        <tr><td>Doing</td><td>${s.text}</td></tr>
        <tr><td>Command delay now</td><td>${u.delay} min</td></tr>
      </table>
      <div class="hint">${u.militia ? 'Militia hold their town and take no orders.' : 'Right-click to move: Shift careful, Ctrl assault, Alt road march. Right-click one of your units to follow it in formation. H holds.'}</div>
      ${u.militia || !m ? '' : `<div class="o-h">Orders${state.team ? ' for the team' : ''}</div>${ordersHtml(m)}`}
      ${info ? `<details${detailsOpen ? ' open' : ''}><summary>More details</summary>${detailsHtml(info)}</details>` : ''}`;
    if (html === lastDetail) return; // unchanged: keep the buttons under the mouse
    lastDetail = html;
    el.innerHTML = html;
    el.querySelector('details')?.addEventListener('toggle', (e) => { detailsOpen = (e.target as HTMLDetailsElement).open; });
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
      $('detail').addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest('button');
        if (!b) return;
        if (b.dataset.cmd !== undefined) {
          sendCmd(Number(b.dataset.cmd), Number(b.dataset.arg ?? 0));
          setTimeout(() => askInfo(true), 150);
        } else if (b.dataset.act === 'hold') {
          sendHold();
        }
      });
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
      askInfo(true);
      showUnits();
      showDetail();
    },
    onInfo() {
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
