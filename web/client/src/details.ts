// The orders sheet and the details sheet (MRK-52), as HTML both layouts use. Buttons carry
// data-cmd (an mk_command kind) and data-arg, or data-act="hold"; the layout sends them.

import {
  BREAKS, CMD, HK_DEPOT, HK_GARAGE, MODE_NAMES, ORDER_NAMES, ROES, STANDOFFS, UNIT_TYPE_NAMES, type UnitInfo,
} from '../../shared/protocol.ts';
import { escapeHtml, type OrdersModel } from './app.ts';
import { SCALE_BAR_M, vehicleFor, vehicleSvg } from './vehicles.ts';

/**
 * A platoon's vehicle drawn to scale (MRK-77), with what it is underneath. Every drawing
 * shares one box, so two platoons' vehicles can be held up against each other. A vehicle
 * with no drawing yet gives nothing back, and the panel reads as it did before.
 */
export function vehicleFigure(equipment: string | undefined): string {
  const v = vehicleFor(equipment);
  if (!v) return '';
  return `<figure class="d-veh">${vehicleSvg(v)}<figcaption><b>${escapeHtml(v.name)}</b> — ${v.length} m long, ${v.width} m wide, ${v.height} m high. ${escapeHtml(v.note)} <i>Bar: ${SCALE_BAR_M} m.</i></figcaption></figure>`;
}

const pct = (v?: number) => (v === undefined ? '-' : `${Math.round(v)}%`);
const km = (v?: number) => (v === undefined ? '-' : `${v < 10 ? v.toFixed(1) : Math.round(v)} km`);
const min = (v?: number) => (v === undefined ? '-' : v < 1 ? 'under a minute' : `${v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)} min`);
const hours = (m: number) => (m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`);

function segmented(label: string, kind: number, current: number | undefined, pending: number | undefined,
                    options: { name: string; hint?: string; value?: number }[]): string {
  return `<div class="o-seg"><div class="o-seg-label">${label}${pending !== undefined && pending !== current ? ` <em>changing to ${escapeHtml(options.find((o, i) => (o.value ?? i) === pending)?.name ?? '')}</em>` : ''}</div>
    <div class="o-seg-row">${options.map((o, i) => {
      const v = o.value ?? i;
      return `<button data-cmd="${kind}" data-arg="${v}" class="${v === current ? 'on' : ''}" aria-pressed="${v === current}"${o.hint ? ` title="${escapeHtml(o.hint)}"` : ''}>${escapeHtml(o.name)}</button>`;
    }).join('')}</div>
    ${options[options.findIndex((o, i) => (o.value ?? i) === current)]?.hint ? `<div class="o-seg-hint">${escapeHtml(options[options.findIndex((o, i) => (o.value ?? i) === current)].hint!)}</div>` : ''}</div>`;
}

// Every order for the selection: one tap each, then standing orders as segmented choices.
export function ordersHtml(m: OrdersModel): string {
  const lead = m.lead;
  if (m.militia) return '<p class="o-note">Militia hold their town and take no orders.</p>';
  if (!lead) return '<p class="o-note">Getting the unit’s details…</p>';
  const n = m.ids.length;
  const who = n > 1 ? `all ${n} platoons` : 'it';
  const btn = (cmd: number | 'hold', label: string, hint: string, arg = 0, disabled = false) =>
    `<button class="o-btn" ${cmd === 'hold' ? 'data-act="hold"' : `data-cmd="${cmd}" data-arg="${arg}"`}${disabled ? ' disabled' : ''}><b>${label}</b><small>${hint}</small></button>`;
  const halted = m.halted.map((i) => `<p class="o-note o-halt"><b>${escapeHtml(i.officer ?? '')}</b> has halted ${escapeHtml(i.name ?? '')} short of known enemy fire. Insist to go on.</p>`).join('');
  const insistHint = m.canInsist ? 'carry out the orders as given, even into known enemy fire: morale −5, the officer’s trust −10'
    : m.insisted ? 'already carrying out the orders as given' : 'nothing to insist on: give an order first';
  let html = `${halted}<p class="o-note">Move: close this and tap the map. Orders reach ${who} in about <b>${lead.delay ?? '?'} min</b>.</p>
    <div class="o-grid">
      ${btn('hold', 'Hold', 'stop and hold; a team halts together')}
      ${btn(CMD.FallBack, 'Fall back', 'withdraw about 6 km from known enemies, or to the HQ')}
      ${btn(CMD.Regroup, 'Regroup on the HQ', 'form up around the company HQ')}
      ${btn(CMD.Rest, 'Rest & resupply', 'at the HQ: faster refill, replacements, recovery')}
      ${m.canDismount ? btn(CMD.Dismount, 'Dismount', 'the squads get out to move and fight on foot') : ''}
      ${m.canMount ? btn(CMD.Mount, 'Mount up', 'the squads climb back aboard') : ''}
      ${m.detached ? btn(CMD.Rejoin, 'Rejoin team', 'take its place by the leader again') : ''}
      ${m.reinforce > 0 ? btn(CMD.Reinforce, 'Request reinforcements', `${m.reinforce} vehicles short; they reach the trains in 2-3 days`) : ''}
      ${m.officers ? btn(CMD.Insist, 'Insist', insistHint, 0, !m.canInsist) : ''}
    </div>`;
  const e = m.engineer;
  if (e) {
    if (e.build_name) {
      html += `<p class="o-note">Engineers building a ${escapeHtml(e.build_name.toLowerCase())}: <b>${hours(e.build_left ?? 0)}</b> left if they stay.</p>`;
    } else if (e.build_why) {
      html += `<p class="o-note">Engineers can’t build here: ${escapeHtml(e.build_why)}.</p>`;
    } else {
      html += `<div class="o-grid">
        ${btn(CMD.Build, 'Build a field garage here', 'where they stand, 24 h; reinforcements join there', HK_GARAGE)}
        ${btn(CMD.Build, 'Build a supply depot here', 'where they stand, 24 h; supply routes can reach it', HK_DEPOT)}
      </div>`;
    }
  }
  html += `<h3 class="o-h">Standing orders${n > 1 ? ` <small>(for all ${n})</small>` : ''}</h3>
    ${segmented('Fire', CMD.Fire, lead.roe, lead.stance_in !== undefined ? lead.pending_roe : undefined, ROES)}
    ${segmented('Break contact', CMD.Break, lead.brk, lead.stance_in !== undefined ? lead.pending_brk : undefined, BREAKS)}
    ${segmented('Stand-off', CMD.Standoff, lead.standoff, lead.stance_in !== undefined ? lead.pending_standoff : undefined, STANDOFFS)}
    ${segmented('Fire support pool', CMD.Pool, lead.fs_pool, undefined, [{ name: '1', value: 1 }, { name: '2', value: 2 }, { name: '3', value: 3 }])}
    ${lead.stance_in !== undefined ? `<p class="o-note">The change reaches them in ${lead.stance_in} min.</p>` : ''}`;
  return html;
}

const row = (k: string, v: string) => `<tr><td>${k}</td><td>${v}</td></tr>`;

// The officer in command: who he is, how he bends orders, whether he trusts yours, and what he
// is doing with them (halted short of enemy fire, gone to ground, or carrying them out as given).
function officerRows(i: UnitInfo): string {
  if (i.officer === undefined) return '';
  const exp = Math.round(i.experience ?? 0);
  const seasoned = exp < 25 ? 'green' : exp < 60 ? 'seasoned' : 'veteran';
  let who = `${escapeHtml(i.officer)}, ${escapeHtml(i.temperament ?? '')}, ${seasoned} (${exp})`;
  if (!i.officer_alive) who = `${escapeHtml(i.officer)} <em class="warn">stands in: the officer was killed; a replacement in about ${Math.max(1, Math.ceil((i.officer_in ?? 0) / 60))} h</em>`;
  else if (i.acting && i.acting !== i.temperament) who += ` <em class="warn">acting ${escapeHtml(i.acting)}: trust is low</em>`;
  let html = row('Officer', who) + row('Trust in you', pct(i.trust));
  if (i.insist) html += row('Orders', '<em class="warn">insisted on: carried out as given</em>');
  else if (i.officer_halt) html += row('Halted', '<em class="warn">short of known enemy fire: Insist to go on</em>');
  if (i.gone_to_ground) html += row('Under fire', '<em class="warn">gone to ground; goes on when the fire eases</em>');
  return html;
}

// What the commander knows about one unit.
export function detailsHtml(i: UnitInfo, opts?: { noVehicle?: boolean }): string {
  if (!i.own) {
    return `<div class="d-head"><b class="foe">Enemy ${escapeHtml(i.type_name)}</b><span>${i.seen ? 'seen now' : `last seen ${i.seen_min} min ago`}${i.location ? `, ${escapeHtml(i.location)}` : ''}</span></div>
      <p class="o-note">Strength, equipment and orders are not known.</p>`;
  }
  const order = i.moving && i.order === 1 ? MODE_NAMES[i.mode ?? 0] : ORDER_NAMES[i.order ?? 0];
  let html = `<div class="d-head"><b>${escapeHtml(i.name ?? '')}</b><span>${escapeHtml(i.equipment ?? '')} · ${UNIT_TYPE_NAMES[i.type]} · ${escapeHtml(i.formation ?? '')}</span><span>${escapeHtml(i.location ?? '')}</span></div>
    ${opts?.noVehicle ? '' : vehicleFigure(i.equipment)}
    <h3 class="o-h">Status</h3><table class="d-t">
      ${row('In the fight', `${i.elements} of ${i.elements_max} ${i.element_noun}${i.crew ? `, ${i.crew} men` : ''}`)}
      ${row('Strength', pct(i.strength))}${row('Morale', pct(i.morale))}${row('Readiness', pct(i.readiness))}
      ${row('Fuel / ammo', `${pct(i.fuel)} / ${pct(i.ammo)}`)}
      ${i.suppression && i.suppression > 1 ? row('Suppression', `${Math.round(i.suppression)}${i.pinned ? ', pinned' : ''}`) : ''}
      ${row('Doing', `${escapeHtml(order)}${i.resting ? ', resting' : ''}${i.engaged ? ', in action' : ''}${i.order_in !== undefined ? `; an order arrives in ${i.order_in} min` : ''}`)}
    </table>
    <h3 class="o-h">Fighting</h3><table class="d-t">
      ${row('Time to engage', `${min(i.acquire_min)} to acquire, ${min(i.cycle_min)} a fire cycle`)}
      ${row('Spots out to', km(i.spot_km))}${row('Weapons reach', km(i.weapon_km))}
      ${i.gun ? row('Guns', `${escapeHtml(i.gun)}, ${km(i.gun_km)}`) : ''}
      ${row('Fire / break contact', `${ROES[i.roe ?? 0].name} / ${BREAKS[i.brk ?? 0].name.toLowerCase()}`)}
      ${row('Stand-off', `${escapeHtml(STANDOFFS.find((s) => s.value === i.standoff)?.name ?? `${(i.standoff ?? 0) / 2} km`)}${i.standoff_hexes !== undefined && i.standoff === 255 ? ` (${i.standoff_hexes / 2} km)` : ''}`)}
      ${row('Fire support pool', String(i.fs_pool ?? '-'))}
    </table>
    <h3 class="o-h">Command</h3><table class="d-t">
      ${officerRows(i)}
      ${row('Orders take', `${i.delay ?? '?'} min`)}
      ${i.hq ? row('HQ', `${escapeHtml(i.hq)}, ${km(i.hq_km)} away${i.in_zone ? '' : ` <em class="warn">outside its ${km(i.hq_zone_km)} zone</em>`}`) : row('HQ', '<em class="warn">none</em>')}
      ${row('Radio', km(i.radio_km))}
      ${i.team ? row('Team', `${escapeHtml(i.team)}, ${escapeHtml(i.team_role ?? '')}; ${escapeHtml((i.team_shape ?? '').toLowerCase())}, ${km(i.team_spacing_km)} apart`) : ''}
    </table>`;
  const extra: string[] = [];
  if (i.squads_max !== undefined) extra.push(row('Squads', `${i.squads_aboard ? `${i.squads_aboard} aboard` : 'none aboard'}${i.squads_out ? `, ${i.squads_out} on foot ${km(i.squads_km)} away` : ''} (of ${i.squads_max})`));
  if (i.carrier) extra.push(row('Vehicles', `${escapeHtml(i.carrier)}${i.carrier_alive ? `, ${km(i.carrier_km)} away` : ', lost'}`));
  if (i.squads_short) extra.push(row('Replacements', `${i.squads_short} squads short; ${i.replacements_pool ?? 0} men in the pool${i.at_trains ? ', at the trains' : ''}`));
  if (i.vehicles_short) extra.push(row('Reinforcements', i.reinf_count ? `${i.reinf_count} on the way, ${hours(i.reinf_in ?? 0)}` : `${i.vehicles_short} short, none asked for`));
  if (i.engineer) extra.push(row('Engineers', i.build_name ? `building a ${escapeHtml(i.build_name.toLowerCase())}, ${hours(i.build_left ?? 0)} left` : i.build_why ? `can't build here: ${escapeHtml(i.build_why)}` : 'can build a garage or depot where they stand'));
  if (extra.length) html += `<h3 class="o-h">Company</h3><table class="d-t">${extra.join('')}</table>`;
  return html;
}
