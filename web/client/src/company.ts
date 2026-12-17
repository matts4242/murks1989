// The company (MRK-55) and fire support (MRK-54) for both layouts: the HTML of the Company
// sheet (stores, the seat of the company, supply routes, places), a place's own page, the Fire
// sheet (missions, plans, guns), the card while a supply route or fire plan is being picked on
// the map, and what their buttons do. Everything comes from the company and fire state that
// app.ts keeps fresh; the buttons send orders and the answers arrive as notices.

import { hexDistance } from '../../shared/hex.ts';
import { CCMD, FIRE, GARAGE, PLACE_KINDS, type Place, type Route, type Workshop } from '../../shared/protocol.ts';
import { escapeHtml, placeById, savePlan, send, state, unitById } from './app.ts';
import { sandboxPickHtml } from './sandbox.ts';
import { haptic } from './feedbackui.ts';

const OWNER_NAMES: Record<number, string> = { 0: 'yours', 1: 'held by the hostiles', 2: 'held by a rival band', [-1]: 'nobody holds it, as far as you know' };
const FS_POOLS = 3;
const CYCLES = [1, 2, 3, 5];
const WHEN = [{ v: -1, name: 'On call' }, { v: 15, name: 'In 15 min' }, { v: 30, name: 'In 30 min' }, { v: 60, name: 'In 1 h' }];

const n0 = (v?: number) => Math.round(v ?? 0).toLocaleString('en');
const n1 = (v?: number) => (v ?? 0).toLocaleString('en', { maximumFractionDigits: 1 });
const days = (d?: number) => (d === undefined ? '' : d >= 999 ? 'not being used' : d < 1 ? `<em class="warn">${n1(d * 24)} h left</em>` : `${n1(d)} days`);
const hhmm = (min: number) => `${String(Math.floor((min % 1440) / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const row = (k: string, v: string) => `<tr><td>${k}</td><td>${v}</td></tr>`;
const btn = (attrs: string, label: string, hint = '', disabled = false) =>
  `<button class="o-btn" ${attrs}${disabled ? ' disabled' : ''}><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</button>`;

function trains(): { col: number; row: number } | undefined {
  const s = state.company?.stores;
  return s?.trains_col !== undefined ? { col: s.trains_col, row: s.trains_row ?? 0 } : undefined;
}

// ---- the company sheet -------------------------------------------------------------------

export function seatHtml(p?: Place): string {
  const seat = p?.seat;
  if (!seat) return '';
  const next = seat.next.length
    ? `<ul class="c-checks">${seat.next.map((n) => `<li class="${n.done ? 'done' : ''}">${escapeHtml(n.text)}</li>`).join('')}</ul>`
    : '';
  return `<div class="o-h">Seat of the company · ${escapeHtml(p!.name)}</div>
    <p class="o-note"><b>${escapeHtml(seat.name.charAt(0).toUpperCase() + seat.name.slice(1))}</b>${seat.cp_here ? ' · the HQ runs its command post here' : ''}.${next ? ' For the next stage:' : ''}</p>${next}`;
}

function routeHtml(r: Route): string {
  const state_ = r.under_fire ? `<em class="warn">${escapeHtml(r.state)}, under fire</em>` : escapeHtml(r.state);
  const convoy = r.convoy !== undefined
    ? `${escapeHtml(r.convoy_name ?? 'Convoy')}: ${state_} · ${r.trucks} trucks, ${n1(r.cargo_t)} of ${n1(r.capacity_t)} t${r.t_day ? ` · about ${n1(r.t_day)} t a day` : ''}`
    : state_;
  const delivered = [r.delivered_l ? `${n0(r.delivered_l)} l diesel` : '', r.delivered_t ? `${n1(r.delivered_t)} t ammunition` : '', r.delivered_kg ? `${n0(r.delivered_kg)} kg food` : '']
    .filter(Boolean).join(', ');
  return `<div class="c-route">
    <div><b>${escapeHtml(r.source_name)} → ${escapeHtml(r.dest_name)}</b> <span>${n1(r.km)} km</span></div>
    <p class="o-note">${convoy}. ${r.trips} trip${r.trips === 1 ? '' : 's'}${delivered ? `, delivered ${delivered}` : ''}.</p>
    <div class="o-grid">${btn(`data-show="${r.src_col},${r.src_row}"`, 'Show')}${r.active ? btn(`data-ccmd="${CCMD.CancelRoute}" data-a="${r.id}"`, 'Cancel route', 'the column comes home') : ''}</div>
  </div>`;
}

function placeRow(p: Place): string {
  const bits: string[] = [PLACE_KINDS[p.kind] ?? ''];
  if (p.own) {
    if (p.loyalty !== undefined) bits.push(`loyalty ${Math.round(p.loyalty)}`);
    if (p.militia_max) bits.push(`militia ${p.militia ?? 0}/${p.militia_max}`);
    if (p.training) bits.push('training');
    if (p.contested_min !== undefined) bits.push(`<em class="warn">contested ${Math.round(p.contested_min / 60)} h</em>`);
  } else {
    bits.push(escapeHtml(OWNER_NAMES[p.owner] ?? ''));
  }
  if (p.fighting) bits.push('<em class="warn">fighting</em>');
  return `<button class="c-place o${p.owner}" data-place="${p.id}"><i></i><span class="n">${escapeHtml(p.name)}</span><span class="s">${bits.join(' · ')}</span></button>`;
}

export function companyHtml(): string {
  const c = state.company;
  if (!c?.stores) return `<p class="o-note">${state.seat === 0 ? 'Getting the company’s books…' : 'The company’s affairs are not yours to see.'}</p>`;
  const s = c.stores;
  const places = c.places ?? [];
  const own = places.filter((p) => p.own);
  const from = trains() ?? own[0];
  const others = places.filter((p) => !p.own && p.owner !== 0).sort((a, b) => (from ? hexDistance(a, from) - hexDistance(b, from) : 0));
  const routes = c.routes ?? [];
  return `<div class="o-h">Stores</div>
    <table class="d-t">
      ${row('Cash', `${n0(s.cash)} · ${days(s.days_cash)} of wages (${n0(s.wage_day)} a day)`)}
      ${row('Diesel', `${n0(s.diesel_l)} l · ${days(s.days_diesel)}`)}
      ${row('Ammunition', `${n1(s.ammo_t)} t · ${days(s.days_ammo)}`)}
      ${row('Food', `${n0(s.food_kg)} kg · ${days(s.days_food)}`)}
      ${row('Personnel', `${n0(s.personnel)}${s.replacements ? ` · ${s.replacements} replacements waiting` : ''}`)}
      ${row('Trucks', `${s.trucks} · field trains with ${escapeHtml(s.trains)}`)}
    </table>
    ${seatHtml(places.find((p) => p.seat))}
    <div class="o-h">Supply routes</div>
    ${routes.length ? routes.map(routeHtml).join('') : '<p class="o-note">None. A supply column carries diesel, ammunition and food from a place you hold to another, or to the field trains.</p>'}
    <div class="o-grid">${btn('data-act="new-route"', 'New supply route', 'tap the place to send from, then where to')}</div>
    <div class="o-h">Your places (${own.length})</div>
    <div class="c-places">${own.map(placeRow).join('') || '<p class="o-note">None.</p>'}</div>
    <div class="o-h">Other places known <small>(nearest first)</small></div>
    <div class="c-places">${others.slice(0, 30).map(placeRow).join('')}</div>
    ${others.length > 30 ? `<p class="o-note">And ${others.length - 30} more further off. Tap a place on the map to open it.</p>` : ''}
    <p class="o-note">On the map: a pennant for a town, a badge for the rest (F farm, P fuel, A ammunition, G field garage, D supply depot), in the holder’s colour. Blue shading is the sphere of influence.</p>`;
}

// ---- a field garage's workshop (MRK-73) ----------------------------------------------------

const days_ = (h: number) => (h < 48 ? `${h} h` : `${n1(h / 24)} days`);

function workshopHtml(p: Place, ws: Workshop): string {
  const jobs = ws.jobs.map((j, k) => {
    const what = j.kind === GARAGE.MakeUp ? `${j.count}x ${escapeHtml(j.model)} for ${escapeHtml(j.unit_name)}` : `New ${j.kind === GARAGE.TankPlatoon ? 'tank' : 'mech'} platoon, ${j.count}x ${escapeHtml(j.model)}`;
    const inWork = j.minutes_left >= 0 ? `vehicle ${j.built + 1} of ${j.count} ready in ${days_(Math.ceil(j.minutes_left / 60))}` : '';
    const state_ = j.built >= j.count
      ? (j.kind === GARAGE.MakeUp ? `<em class="warn">all built: ${escapeHtml(j.unit_name)} must come to the garage (halted, out of the fight)</em>` : 'joining the company')
      : inWork || (k === 0 ? 'starting' : 'waiting its turn');
    const ready = j.kind === GARAGE.MakeUp && j.built > j.handed && j.built < j.count ? ` · ${j.built - j.handed} ready for collection` : '';
    return `<div class="c-route">
      <div><b>${what}</b> <span>${j.built} of ${j.count} built</span></div>
      <p class="o-note">${state_}${ready}.</p>
      <div class="o-grid">${btn(`data-garage-cancel="${j.index}"`, 'Cancel', 'cash back for vehicles not begun')}</div>
    </div>`;
  }).join('');
  const opts = ws.options.map((o) => {
    const title = o.kind === GARAGE.MakeUp ? `Make up ${escapeHtml(o.unit_name)}` : o.kind === GARAGE.TankPlatoon ? 'New tank platoon' : 'New mech platoon';
    const hint = o.count > 0 ? `${o.count}x ${escapeHtml(o.model)} · DM ${n0(o.dm)} · ${o.men} men · ${days_(o.hours)}` : '';
    const why = escapeHtml(o.why).replace(/\d{4,}/g, (n) => Number(n).toLocaleString('en'));
    return btn(`data-garage-order="${o.kind}" data-hid="${p.id}" data-unit="${o.unit}"`, title, o.why ? `${hint}${hint ? '<br>' : ''}${why}` : hint, !!o.why);
  }).join('');
  return `<div class="o-h">Workshop <small>one vehicle at a time</small></div>
    ${jobs || '<p class="o-note">Nothing in hand.</p>'}
    <div class="o-grid c-shop">${opts}</div>
    <p class="o-note">Paid in cash when ordered; the crews come from the replacement pool (${ws.replacements} men now: levy men in a town). A new platoon joins at the garage; vehicles to make up losses wait here for their platoon.</p>`;
}

// ---- a place -----------------------------------------------------------------------------

export function placeHtml(id: number): string {
  const p = placeById(id);
  if (!p) return '<p class="o-note">Not known.</p>';
  const head = `<div class="d-head"><b>${escapeHtml(p.name)}</b><span>${PLACE_KINDS[p.kind] ?? ''}${p.population ? ` · ${n0(p.population)} people` : ''} · ${escapeHtml(OWNER_NAMES[p.owner] ?? '')}</span></div>`;
  const show = btn(`data-show="${p.col},${p.row}"`, 'Show on the map');
  if (!p.own) {
    return `${head}<table class="d-t">
        ${p.militia !== undefined ? row('Militia seen', `${p.militia} squads`) : ''}
        ${row('Your platoons there', String(p.present))}
        ${p.fighting ? row('Fighting', '<em class="warn">in the last hour</em>') : ''}
      </table>
      <p class="o-note">Take it by holding it with your platoons when no enemy is there; a town’s militia fight for whoever holds it.</p>
      <div class="o-grid">${show}</div>`;
  }
  const routes = (state.company?.routes ?? []).filter((r) => r.source === p.id || r.dest === p.id);
  const town = p.kind === 0;
  let training = '';
  if (town && p.militia_max) {
    const prog = p.training ? ` · next squad ${Math.round((p.training_progress ?? 0) * 100)}%` : '';
    training = `<div class="o-h">Militia <small>${p.militia ?? 0} of ${p.militia_max} squads${prog}</small></div>
      <div class="o-grid">
        ${p.training
          ? btn(`data-ccmd="${CCMD.Training}" data-a="${p.id}" data-b="0"`, 'Stop training')
          : btn(`data-ccmd="${CCMD.Training}" data-a="${p.id}" data-b="1"`, 'Train militia', `a squad every ${p.train_days} days; needs loyalty 25`, !p.can_train)}
        ${p.engineers_in !== undefined
          ? btn('', 'Engineers', `ready in ${Math.ceil(p.engineers_in / 60)} h`, true)
          : btn(`data-ccmd="${CCMD.Engineers}" data-a="${p.id}"`, 'Train engineers', `${p.engineer_squads} militia squads, ${p.engineer_hours} h`, !p.can_train_engineers)}
      </div>`;
  }
  let levies = '';
  if (p.levies && (town || p.kind === 1)) {
    const units = ['kg', 'l', '', 'men'];
    levies = `<div class="o-h">Requisition <small>${p.can_levy ? '' : '(a platoon must be halted there)'}</small></div>
      <div class="o-grid">${p.levies.filter((l) => l.possible).map((l) => btn(
        `data-ccmd="${CCMD.Levy}" data-a="${p.id}" data-b="${l.kind}"`,
        l.name,
        l.hours > 0 ? `again in ${l.hours} h` : `${n0(l.amount)}${units[l.kind] ? ' ' + units[l.kind] : ''} · loyalty −${l.loyalty_cost}`,
        !p.can_levy || l.hours > 0,
      )).join('')}</div>`;
  }
  return `${head}
    <table class="d-t">
      ${p.loyalty !== undefined ? row('Loyalty', `${Math.round(p.loyalty)}${p.loyalty < 25 ? ' <em class="warn">restless</em>' : ''}`) : ''}
      ${row('Your platoons there', String(p.present))}
      ${p.contested_min !== undefined ? row('Contested', `<em class="warn">for ${Math.round(p.contested_min / 60)} h</em>`) : ''}
      ${p.fighting ? row('Fighting', '<em class="warn">in the last hour</em>') : ''}
      ${row('Stocks', [p.diesel_l ? `${n0(p.diesel_l)} l diesel` : '', p.ammo_t ? `${n1(p.ammo_t)} t ammunition` : '', p.food_kg ? `${n0(p.food_kg)} kg food` : '', p.cash ? `${n0(p.cash)} cash` : ''].filter(Boolean).join('<br>') || 'none')}
      ${p.cash_day || p.food_day ? row('Yields a day', [p.cash_day ? `${n0(p.cash_day)} cash` : '', p.food_day ? `${n0(p.food_day)} kg food` : ''].filter(Boolean).join(', ')) : ''}
      ${p.manpower ? row('Willing to serve', `${p.manpower} men`) : ''}
      ${p.trains_here ? row('Field trains', 'here') : ''}
    </table>
    ${seatHtml(p)}
    ${p.workshop ? workshopHtml(p, p.workshop) : ''}
    ${training}${levies}
    <div class="o-h">Supply routes</div>
    ${routes.map(routeHtml).join('') || '<p class="o-note">None from or to here.</p>'}
    <div class="o-grid">${btn(`data-act="route-from" data-a="${p.id}"`, 'Supply route from here', 'then tap where it goes')}${show}</div>`;
}

// ---- fire support ------------------------------------------------------------------------

export function fireHtml(): string {
  const f = state.fire;
  if (!f) return '<p class="o-note">Getting the fire net…</p>';
  const now = state.view?.time ?? 0;
  const reqs = f.requests.map((r) => `<div class="c-route">
      <div><b>${escapeHtml(r.caller_name)}${r.blind ? ' · blind' : ''}</b> <span>${escapeHtml(r.place)}</span></div>
      <p class="o-note">On ${escapeHtml(r.target_name)} · ${escapeHtml(r.state)}${r.gun_name && !r.blind ? ` (${escapeHtml(r.gun_name)})` : ''} · ${r.cycles_left} cycle${r.cycles_left === 1 ? '' : 's'} left · pool ${r.pool}${r.danger_close ? ' · <em class="warn">danger close</em>' : ''}</p>
      <div class="o-grid">${btn(`data-show="${r.col},${r.row}"`, 'Show')}${btn(`data-fire="${FIRE.Prioritise}" data-a="${r.id}"`, 'First', 'move it to the front')}${btn(`data-fire="${FIRE.Cancel}" data-a="${r.id}"`, 'Cancel', 'check fire')}</div>
    </div>`).join('');
  const plans = f.plans.map((p) => {
    const when = p.fired_at >= 0 ? `fired at ${hhmm(p.fired_at)}` : p.at < 0 ? 'on call' : p.at > now ? `fires at ${hhmm(p.at)}` : 'due now';
    const t = p.targets.length / 2;
    return `<div class="c-route">
      <div><b>${escapeHtml(p.name)}</b> <span>pool ${p.pool} · ${t} target${t === 1 ? '' : 's'} · ${p.cycles} cycle${p.cycles === 1 ? '' : 's'} each</span></div>
      <p class="o-note">${when}.</p>
      <div class="o-grid">${btn(`data-show="${p.targets[0]},${p.targets[1]}"`, 'Show')}${p.fired_at < 0 ? btn(`data-fire="${FIRE.FirePlan}" data-a="${p.id}"`, 'Fire now') : ''}${btn(`data-fire="${FIRE.DeletePlan}" data-a="${p.id}"`, 'Delete')}</div>
    </div>`;
  }).join('');
  const guns = f.guns.map((g) => `<tr><td>${escapeHtml(g.name)}</td><td>pool ${g.pool} · ${g.busy ? 'on a mission' : 'ready'}</td></tr>`).join('');
  return `<div class="o-h">Fire missions</div>
    ${reqs || '<p class="o-note">None. Select a platoon, tap the map, then <b>Call for fire</b>: the guns of its pool fire on what it sees there. Select the guns themselves to fire blind.</p>'}
    ${state.seat === 0 ? `<div class="o-h">Fire plans</div>
    ${plans || '<p class="o-note">None. A plan lays targets ready for the guns of a pool, to fire on call or at a set time.</p>'}
    <div class="o-grid">${btn('data-act="new-plan"', 'New fire plan', 'tap up to 8 targets on the map')}</div>` : ''}
    <div class="o-h">Guns</div>
    ${guns ? `<table class="d-t">${guns}</table>` : '<p class="o-note">No guns left.</p>'}
    <p class="o-note">A platoon’s fire support pool is set in its Orders. Rounds landing near your own troops are danger close.</p>`;
}

// ---- the card while picking on the map ---------------------------------------------------

export function pickHtml(): string {
  const p = state.pick;
  if (!p) return '';
  if (p.kind === 'sbx-place' || p.kind === 'sbx-remove') return sandboxPickHtml();
  if (p.kind === 'route') {
    const src = placeById(p.source);
    if (!src) {
      return `<div class="m-head"><b>New supply route</b><span>Tap one of your places to send from.</span></div>
        <div class="m-row"><button class="m-ghost" data-act="pick-cancel">Cancel</button></div>`;
    }
    return `<div class="m-head"><b>Supply route from ${escapeHtml(src.name)}</b><span>Tap the place to deliver to, or send it to the field trains (${escapeHtml(state.company?.stores?.trains ?? 'the HQ')}).</span></div>
      <div class="m-row"><button class="m-ghost" data-act="pick-cancel">Cancel</button><button class="m-go" data-act="to-trains">To the field trains</button></div>`;
  }
  if (p.kind === 'plan') {
    const seg = (name: string, list: { v: number; name: string }[], cur: number) =>
      `<div class="o-seg-row">${list.map((o) => `<button data-${name}="${o.v}" class="${o.v === cur ? 'on' : ''}">${o.name}</button>`).join('')}</div>`;
    return `<div class="m-head"><b>New fire plan</b><span>${p.targets.length ? `${p.targets.length} of 8 targets: tap more, or tap one again to take it off.` : 'Tap the map to lay targets (up to 8).'}</span></div>
      <div class="o-seg"><div class="o-seg-label">Guns of pool</div>${seg('pool', Array.from({ length: FS_POOLS }, (_, i) => ({ v: i + 1, name: String(i + 1) })), p.pool)}</div>
      <div class="o-seg"><div class="o-seg-label">Cycles on each target</div>${seg('cycles', CYCLES.map((c) => ({ v: c, name: String(c) })), p.cycles)}</div>
      <div class="o-seg"><div class="o-seg-label">When</div>${seg('when', WHEN, p.at)}</div>
      <div class="m-row"><button class="m-ghost" data-act="pick-cancel">Cancel</button><button class="m-go" data-act="plan-save"${p.targets.length ? '' : ' disabled'}>Save plan</button></div>`;
  }
  return `<div class="m-head"><b>${p.blind ? 'Fire blind' : 'Call for fire'}</b><span>Click the target on the map.</span></div>
    <div class="m-row"><button class="m-ghost" data-act="pick-cancel">Cancel</button></div>`;
}

// ---- the buttons -------------------------------------------------------------------------

export interface CompanyHooks {
  openPlace(id: number): void;  // show a place's page
  close(): void;                // close the sheet or panel (a map pick starts)
  show(col: number, row: number): void;
  render(): void;               // redraw the card/sheet after a change
}

// A button of the Company or Fire sheet, a place, or the pick card. True when it was one.
export function companyButton(b: HTMLElement, hooks: CompanyHooks): boolean {
  const d = b.dataset;
  if (d.place !== undefined) {
    hooks.openPlace(Number(d.place));
    return true;
  }
  if (d.show !== undefined) {
    const [c, r] = d.show.split(',').map(Number);
    hooks.show(c, r);
    return true;
  }
  if (d.ccmd !== undefined) {
    send({ t: 'ccmd', kind: Number(d.ccmd), a: Number(d.a ?? -1), b: Number(d.b ?? 0) });
    haptic('order');
    return true;
  }
  if (d.garageOrder !== undefined) {
    send({ t: 'garage', op: 1, hid: Number(d.hid), kind: Number(d.garageOrder), unit: Number(d.unit ?? -1) });
    haptic('order');
    return true;
  }
  if (d.garageCancel !== undefined) {
    send({ t: 'garage', op: 2, hid: -1, kind: Number(d.garageCancel) });
    return true;
  }
  if (d.fire !== undefined) {
    send({ t: 'fire', kind: Number(d.fire), a: Number(d.a ?? -1) });
    haptic('order');
    return true;
  }
  const p = state.pick;
  if (p?.kind === 'plan' && (d.pool !== undefined || d.cycles !== undefined || d.when !== undefined)) {
    if (d.pool !== undefined) p.pool = Number(d.pool);
    if (d.cycles !== undefined) p.cycles = Number(d.cycles);
    if (d.when !== undefined) p.at = Number(d.when);
    hooks.render();
    return true;
  }
  switch (d.act) {
    case 'new-route':
      state.pick = { kind: 'route', source: -1 };
      hooks.close();
      return true;
    case 'route-from':
      state.pick = { kind: 'route', source: Number(d.a) };
      hooks.close();
      return true;
    case 'new-plan': {
      const sel = unitById(state.selected);
      state.pick = { kind: 'plan', targets: [], pool: sel?.own ? (state.info.get(sel.id)?.fs_pool ?? 1) : 1, cycles: 2, at: -1 };
      hooks.close();
      return true;
    }
    case 'to-trains':
      if (p?.kind === 'route' && p.source >= 0) send({ t: 'ccmd', kind: CCMD.Route, a: p.source, b: -1 });
      state.pick = null;
      hooks.render();
      return true;
    case 'plan-save':
      savePlan();
      hooks.render();
      return true;
    case 'pick-cancel':
      state.pick = null;
      hooks.render();
      return true;
  }
  return false;
}
