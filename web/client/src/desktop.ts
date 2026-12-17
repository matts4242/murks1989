// The desktop layout (MRK-46/50, kept for big screens with a mouse by the user's choice in
// MRK-51): a bar along the top, the unit list on the left, the unit panel on the right,
// reports bottom left. Left-click selects, right-click orders: a move to a hex, or, on another
// of your units, follow it in formation. In a sandbox (MRK-57) the bar's Sandbox button opens
// the sandbox tools in the side panel.

import type { Hex } from '../../shared/hex.ts';
import { MoveMode } from '../../shared/murks.ts';
import { CIV_KINDS, CIV_STATES, CONTACT_CAP, MODE_NAMES, ORDER_NAMES, SEAT_NAMES, SPEEDS, UNIT_TYPE_NAMES, type UnitView } from '../../shared/protocol.ts';
import {
  civilianText, civiliansShown, showCivilian, escapeHtml, nearestTown, ordersModel, pickTap, placeAt, placeById, requestInfo, selectUnit, selectedGun, selectionIds, send,
  sendCmd, sendFollow, sendHold, sendMove, spotter, state, teamOf, unitById, type Report,
} from './app.ts';
import { companyButton, companyHtml, fireHtml, pickHtml, placeHtml, type CompanyHooks } from './company.ts';
import { hexIntelHtml, mapSheetHtml, toolActive, toolCardHtml, tools, toolsButton, toolsTap, type ToolHooks } from './maptools.ts';
import { detailsHtml, ordersHtml, vehicleFigure } from './details.ts';
import { sandboxButton, sandboxHtml, type SandboxHooks } from './sandbox.ts';
import { SEVERITY_RANK } from './feedback.ts';
import { alertMs, eventClass, eventHtml, filterChange, historyFilterHtml, orderStatus, passesFilter, settingsButton, settingsHtml, settingsInput, stageText } from './feedbackui.ts';
import type { Ui } from './ui.ts';

const WEATHER = ['clear', 'overcast', 'rain', 'fog', 'snow', 'mist'];
const TERRAIN = ['water', 'open', 'fields', 'forest', 'wetland', 'town', 'farmland with hedges'];
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// What a unit is doing, and where its latest order stands (feedback foundation): on its way
// (orange), received by the unit (a tick), carried out (two ticks), failed or halted (a cross).
// The sign and the words tell them apart, not the colour alone.
export type OrderClass = '' | 'pend' | 'ack' | 'done' | 'fail';
export function unitState(u: UnitView): { text: string; pending: boolean; cls: OrderClass } {
  if (u.order_in !== undefined) return { text: `order in ${u.order_in} min`, pending: true, cls: 'pend' };
  const base = unitActivity(u);
  const o = u.own ? orderStatus(u.id) : undefined;
  if (o?.stage === 'acknowledged') return { text: `\u2713 received, ${base}`, pending: false, cls: 'ack' };
  if (o?.stage === 'completed') return { text: '\u2713\u2713 carried out', pending: false, cls: 'done' };
  if (o?.stage === 'failed') return { text: `\u2715 ${stageText(o)}`, pending: false, cls: 'fail' };
  return { text: base, pending: false, cls: '' };
}

function unitActivity(u: UnitView): string {
  if (u.militia) return 'garrison';
  if (u.moving) return MODE_NAMES[u.mode ?? 0].toLowerCase();
  if (teamOf(u) && !u.leader && u.follow) return 'in formation';
  return ORDER_NAMES[u.order ?? 0].toLowerCase();
}

export function desktopUi(): Ui {
  let lastUnitList = '';
  let lastAsk = 0;
  let detailsOpen = false;
  let lastDetail = '';
  // The company/fire panel: what it shows ('' closed), and the place on its place page.
  let panel: '' | 'company' | 'place' | 'fire' | 'map' | 'sandbox' | 'feedback' = '';
  const reports: Report[] = []; // the event history, newest first
  let lastHex: Hex | null = null; // the hex last clicked on open map: its terrain in the Map panel
  let placeId = -1;
  let lastPanel = '';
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
    $('btn-sandbox').classList.toggle('hidden', !v?.sandbox || state.seat !== 0);
    $('objective').textContent = v?.sandbox && o?.points === undefined ? 'Sandbox: no victory or defeat' : !o ? '' : o.points !== undefined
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
        return `<li data-id="${u.id}" class="${sel.has(u.id) ? 'sel' : ''}"><span class="ty">${UNIT_TYPE_NAMES[u.type]}</span><span>${escapeHtml(u.name ?? '')}${t ? ` <small class="tm">${escapeHtml(t.name)}</small>` : ''}</span><span class="st${s.cls ? ` ${s.cls}` : ''}">${escapeHtml(s.text)}</span></li>`;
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
    if (!u && state.civ >= 0) { // a civilian (MRK-75)
      const c = state.view?.civilians?.find((x) => x.id === state.civ);
      lastDetail = '';
      el.innerHTML = `<h3 class="civ">${escapeHtml(civilianText(state.civInfo) || `Civilian ${CIV_KINDS[c?.kind ?? -1] ?? 'vehicle'}`)}</h3>
        <div class="eq">${c ? '' : 'Out of sight now.'}</div>
        <div class="hint">${state.civInfo?.fleeing ? 'Turned away from the fighting. ' : ''}Civilians are no side: nobody orders or fires at them, and they take no damage. They slow columns on the roads they share and get out of the way of fighting.</div>
        ${state.view?.sandbox && state.seat === 0 && c ? '<div class="hint">Del removes it.</div>' : ''}`;
      return;
    }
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
      ${vehicleFigure(u.equipment)}
      <table>
        <tr><td>Elements</td><td>${u.elements} of ${u.elements_max}</td></tr>
        <tr><td>Strength</td><td>${pct(u.strength)}</td></tr>
        <tr><td>Morale</td><td>${pct(u.morale)}</td></tr>
        <tr><td>Fuel / ammo</td><td>${pct(u.fuel)} / ${pct(u.ammo)}</td></tr>
        <tr><td>Doing</td><td>${s.text}</td></tr>
        <tr><td>Command delay now</td><td>${u.delay} min</td></tr>
      </table>
      <div class="hint">${u.militia ? 'Militia hold their town and take no orders.' : 'Right-click to move: Shift careful, Ctrl assault, Alt road march. Hold W and right-click to lay waypoints; the next right-click sends the route. Right-click one of your units to follow it in formation. H holds; I insists (the officers carry out the orders as given).'}</div>
      ${state.waypoints.length ? `<div class="hint"><b>Route:</b> ${state.waypoints.length} waypoint${state.waypoints.length === 1 ? '' : 's'} laid${state.plan?.min !== undefined ? `, about ${Math.round(state.plan.min)} min so far` : ''}. Right-click the destination to send it; Esc clears.</div>` : ''}
      ${u.militia || !m ? '' : `<div class="o-h">Orders${state.team ? ' for the team' : ''}</div>${ordersHtml(m)}`}
      ${u.militia ? '' : `<div class="o-h">Fire support</div><div class="o-grid">${selectedGun()
        ? '<button class="o-btn" data-act="pick-blind"><b>Fire blind…</b><small>then click the target</small></button>'
        : spotter() ? '<button class="o-btn" data-act="pick-call"><b>Call for fire…</b><small>then click what it sees</small></button>' : ''}</div>`}
      ${info ? `<details${detailsOpen ? ' open' : ''}><summary>More details</summary>${detailsHtml(info, { noVehicle: true })}</details>` : ''}`;
    if (html === lastDetail) return; // unchanged: keep the buttons under the mouse
    lastDetail = html;
    el.innerHTML = html;
    el.querySelector('details')?.addEventListener('toggle', (e) => { detailsOpen = (e.target as HTMLDetailsElement).open; });
  };

  // W held: right-clicks lay waypoints.
  let wHeld = false;
  window.addEventListener('keydown', (e) => {
    if (e.key === 'w' || e.key === 'W') wHeld = true;
  });
  window.addEventListener('keyup', (e) => {
    if (e.key === 'w' || e.key === 'W') wHeld = false;
  });
  window.addEventListener('blur', () => (wHeld = false));

  // ---- the company and fire support panel --------------------------------------------------

  const toolHooks: ToolHooks = {
    close() {
      showPanel();
    },
    render() {
      lastPanel = '';
      showPanel();
      state.dirty = true;
    },
    show(col, row) {
      state.renderer?.centerOn(col, row);
      state.dirty = true;
    },
  };

  const hooks: CompanyHooks = {
    openPlace(id) {
      placeId = id;
      openPanel('place');
    },
    close() {
      showPanel();
    },
    show(col, row) {
      state.renderer?.centerOn(col, row);
      state.dirty = true;
    },
    render() {
      showPanel();
      state.dirty = true;
    },
  };

  const sandboxHooks: SandboxHooks = {
    open() {
      openPanel('sandbox');
    },
    close() {
      showPanel();
    },
    render() {
      showPanel();
      state.dirty = true;
    },
  };

  const openPanel = (which: typeof panel) => {
    panel = which;
    lastPanel = '';
    state.companyOpen = !!which;
    if (which === 'company' || which === 'place') send({ t: 'company' });
    if (which === 'fire') send({ t: 'firestate' });
    if (which === 'sandbox') send({ t: 'sbstate' });
    showPanel();
  };

  const showPanel = () => {
    const el = $('company');
    const open = !!panel || !!state.pick || toolActive();
    el.classList.toggle('hidden', !open);
    document.body.classList.toggle('picking', !!state.pick);
    $('btn-company').classList.toggle('on', panel === 'company' || panel === 'place');
    $('btn-fire').classList.toggle('on', panel === 'fire');
    $('btn-map').classList.toggle('on', panel === 'map');
    $('btn-sandbox').classList.toggle('on', panel === 'sandbox');
    $('btn-feedback').classList.toggle('on', panel === 'feedback');
    document.body.classList.toggle('picking', !!state.pick || toolActive());
    if (!open) return;
    let title = '', html = '';
    if (toolActive()) {
      title = 'Map tools';
      html = toolCardHtml().replace(/Tap /g, 'Click ').replace(/tap /g, 'click ');
    } else if (state.pick) {
      const k = state.pick.kind;
      title = k === 'route' ? 'New supply route' : k === 'plan' ? 'New fire plan' : k === 'fire' ? 'Fire support' : 'Sandbox';
      html = pickHtml().replace('Tap the map', 'Click the map').replace(/Tap /g, 'Click ').replace(/tap /g, 'click ');
    } else if (panel === 'company') {
      title = 'The company';
      html = companyHtml().replace('Tap a place on the map', 'Click a place on the map');
    } else if (panel === 'map') {
      title = 'Map';
      html = mapSheetHtml().replace(/Tap /g, 'Click ').replace(/tap /g, 'click ').replace(/tapped/g, 'clicked')
        + (lastHex ? `<div class="o-h">Terrain at hex ${lastHex.col},${lastHex.row}</div>${hexIntelHtml(lastHex)}
          <div class="o-grid"><button class="o-btn" data-tool="ruler" data-col="${lastHex.col}" data-row="${lastHex.row}"><b>Measure from here</b></button><button class="o-btn" data-tool="sight" data-col="${lastHex.col}" data-row="${lastHex.row}"><b>Sight from here</b></button></div>` : '<p class="o-note">Click open map to read the ground there.</p>');
    } else if (panel === 'feedback') {
      title = 'Alerts, sound and vibration';
      html = settingsHtml().replace('first tap or key', 'first click or key');
    } else if (panel === 'sandbox') {
      title = 'Sandbox';
      html = sandboxHtml().replace(/tap the map/g, 'click the map').replace(/each tap/g, 'each click').replace(/tap them/g, 'click them');
    } else if (panel === 'place') {
      title = placeById(placeId)?.name ?? 'Place';
      html = `<button class="back" data-act="to-company">← The company</button>${placeHtml(placeId)}`;
    } else {
      title = 'Fire support';
      html = fireHtml().replace('tap the map', 'right-click the map').replace('Select a platoon, right-click the map, then <b>Call for fire</b>', 'Select a platoon, then <b>Call for fire</b> in its panel and click the target');
    }
    $('company-title').textContent = title;
    if (html === lastPanel) return;
    lastPanel = html;
    $('company-body').innerHTML = html;
  };

  // The event history in the Reports panel, as filtered (feedback foundation).
  const showReports = () => {
    $('report-list').innerHTML = reports
      .map((r, i) => (passesFilter(r.fb) ? `<li class="${eventClass(r.fb, r.notice, r.pause)}${r.unit !== undefined || r.fb?.location ? ' go' : ''}" data-r="${i}">${eventHtml(r.text, r.clock, r.fb)}</li>` : ''))
      .join('');
  };

  // Alerts under the bar: the severity written on each, the most severe first, three at most;
  // a critical one stays until clicked (or 30 s). Click one to go where it happened.
  const alert = (r: Report) => {
    const box = $('alerts');
    const e = r.fb;
    const el = document.createElement('button');
    el.className = `alert ${eventClass(e, false, r.pause)}`;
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
    setTimeout(() => el.remove(), alertMs(e, 4500));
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
        } else if (b.dataset.act === 'pick-call' || b.dataset.act === 'pick-blind') {
          state.pick = { kind: 'fire', blind: b.dataset.act === 'pick-blind' };
          showPanel();
        }
      });
      $('company-body').addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest('button');
        if (!b) return;
        if (b.dataset.act === 'to-company') return openPanel('company');
        if (panel === 'feedback' && settingsButton(b)) {
          lastPanel = '';
          return showPanel();
        }
        if (toolsButton(b, toolHooks)) return showPanel();
        if (sandboxButton(b, sandboxHooks)) return showPanel();
        if (companyButton(b, hooks)) showPanel();
      });
      $('company-close').onclick = () => {
        tools.rulerArmed = false;
        tools.ruler = null;
        tools.mark = null;
        state.pick = null;
        openPanel('');
        state.dirty = true;
      };
      $('btn-company').onclick = () => openPanel(panel === 'company' || panel === 'place' ? '' : 'company');
      $('btn-fire').onclick = () => openPanel(panel === 'fire' ? '' : 'fire');
      $('btn-map').onclick = () => openPanel(panel === 'map' ? '' : 'map');
      $('btn-sandbox').onclick = () => openPanel(panel === 'sandbox' ? '' : 'sandbox');
      $('btn-feedback').onclick = () => openPanel(panel === 'feedback' ? '' : 'feedback');
      $('company-body').addEventListener('input', (e) => settingsInput(e.target as HTMLElement));
      $('company-body').addEventListener('change', (e) => settingsInput(e.target as HTMLElement));
      $('report-filter').innerHTML = historyFilterHtml();
      $('report-filter').addEventListener('change', (e) => {
        if (filterChange(e.target as HTMLElement)) showReports();
      });
      // A line of the history: go where it happened (as far as the company knows).
      $('report-list').addEventListener('click', (e) => {
        const li = (e.target as HTMLElement).closest('li[data-r]') as HTMLElement | null;
        const r = li ? reports[Number(li.dataset.r)] : undefined;
        const u = r?.unit !== undefined ? unitById(r.unit) : undefined;
        const at = u ?? r?.fb?.location;
        if (at && state.renderer) {
          state.renderer.centerOn(at.col, at.row);
          state.dirty = true;
        }
      });
      if (state.seat !== 0) $('btn-company').classList.add('hidden');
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
      showPanel();
    },
    onInfo() {
      showDetail();
    },
    onCompany() {
      if (panel || state.pick) showPanel();
    },
    onMapTools() {
      if (panel === 'map' || toolActive()) showPanel();
    },
    onCivilian() {
      showDetail();
    },
    onPlan() {
      showDetail();
    },
    report(e: Report) {
      if (!(e.fb && reports.slice(0, 20).some((x) => x.fb === e.fb))) { // a repeat folded in: its count changes
        reports.unshift(e);
        if (reports.length > 200) reports.pop();
        if (e.fb?.channels.visual) alert(e);
      }
      showReports();
    },
    tap(sx, sy) {
      const r = state.renderer!;
      if (toolActive()) {
        const h = r.hexAt(sx, sy);
        if (h) toolsTap(h);
        showPanel();
        state.dirty = true;
        return;
      }
      if (state.pick) {
        const h = r.hexAt(sx, sy);
        const p = state.pick;
        const place = h ? placeAt(h) : undefined;
        if (p.kind === 'sbx-remove') {
          const hit = r.unitAt(state.view?.units ?? [], sx, sy);
          const civ = hit && !hit.ghost ? null : r.civilianAt(civiliansShown(), sx, sy);
          if (h && hit && !hit.ghost) pickTap(h, hit.id);
          else if (h && civ) pickTap(h, -1, civ.id);
          else ui.report({ text: 'Nothing there: click the unit or civilian to remove.', notice: true });
        } else if (h && p.kind === 'route' && (!place || !place.own)) {
          ui.report({ text: !place ? 'Not a place: click a town, a farm or a depot.' : `${place.name} is not yours.`, notice: true });
        } else if (h) {
          pickTap(h);
        }
        showPanel();
        state.dirty = true;
        return;
      }
      const u = r.unitAt(state.view?.units ?? [], sx, sy);
      // A civilian under the mouse, with no unit there, shows in the unit panel (MRK-75).
      const civ = u ? null : r.civilianAt(civiliansShown(), sx, sy);
      // A click on a place, with nothing selected before and no unit there, opens its page.
      const h = !u && !civ && state.selected < 0 ? r.hexAt(sx, sy) : null;
      const place = h ? placeAt(h) : undefined;
      if (h && !place) {
        lastHex = h;
        if (tools.layer === 6) tools.sightFrom = h;
        if (panel === 'map') showPanel();
      }
      if (place) {
        placeId = place.id;
        openPanel('place');
      }
      selectUnit(u ? u.id : -1, !u?.leader);
      if (u && !u.own) state.inspect = u.id;
      if (civ) showCivilian(civ.id);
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
      // Holding W lays a waypoint (MRK-56); the next plain right-click sends the whole route.
      if (wHeld && state.waypoints.length < 15) {
        state.waypoints.push([h.col, h.row, mode, 0]);
        state.dirty = true;
        showDetail();
        return;
      }
      sendMove({ col: h.col, row: h.row, mode });
      showDetail();
    },
    hover(h: Hex | null, civId: number) {
      const m = state.map;
      if (!h || !m) return;
      const g = m.grid;
      const t = g.terrain(h.col, h.row);
      const town = nearestTown(h);
      // The civilian under the mouse (MRK-75): "civilian bus, driving".
      const c = civId >= 0 ? civiliansShown().find((x) => x.id === civId) : undefined;
      const civ = c ? `   civilian ${CIV_KINDS[c.kind] ?? 'vehicle'}, ${CIV_STATES[c.state] ?? ''}` : '';
      $('status').textContent = `${TERRAIN[t] ?? ''}${t === 0 ? '' : `, ${g.elev(h.col, h.row)} m`}   hex ${h.col},${h.row}${town ? `   ${town}` : ''}${civ}`;
    },
  };
  return ui;
}
