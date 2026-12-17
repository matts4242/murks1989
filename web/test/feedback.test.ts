// The feedback foundation (work board card to be assigned): client/src/feedback.ts, the one
// pipeline from reports, order answers and views to alerts, the map, sound, vibration and the
// event history. Runs under Node with no browser: a fake clock, a fake storage, a fake
// navigator.vibrate and a fake AudioContext.
//   npm test   (runs after the vehicles test)

import {
  EV, FeedbackAudio, FeedbackManager, HAPTIC_PATTERNS, Haptics, PREFS_KEY, SEVERITY_RANK, alertOrder, classify, cueGain, defaultPrefs, loadPrefs,
  type FeedbackEvent, type HapticCue, type KnownUnit, type StorageLike,
} from '../client/src/feedback.ts';

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

class FakeStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string): string | null { return this.data.get(k) ?? null; }
  setItem(k: string, v: string): void { this.data.set(k, v); }
}

let clock = 1_000_000;
const now = () => clock;
const make = (storage: StorageLike | null = new FakeStorage()) => new FeedbackManager({ storage, now, cooldownMs: 30000 });

// The company: an HQ (0), a tank platoon (1) and a mech platoon (2). Hostiles: 50 seen, 51 a "?".
// `extra` adds units, or replaces the one with the same id (an order on its way, say).
const view = (extra: Partial<KnownUnit>[] = [], time = 600) => ({
  time, clock: 'Sat 15 Apr 1989 10:00',
  units: [...baseUnits().filter((u) => !extra.some((x) => x.id === u.id)), ...extra] as KnownUnit[],
});
const baseUnits = (): KnownUnit[] => [
    { id: 0, own: true, type: 0, col: 100, row: 100, name: 'Company HQ' },
    { id: 1, own: true, type: 1, col: 110, row: 104, name: '1st Tank Platoon' },
    { id: 2, own: true, type: 2, col: 112, row: 98, name: '2nd Mech Platoon' },
    { id: 50, own: false, type: 1, col: 130, row: 100 },
    { id: 51, own: false, type: 3, col: 140, row: 90, ghost: true },
];

// ---- classification: the rules' own report texts (core/src/sim.cpp) -----------------------
{
  const own = (id: number) => id < 10;
  const units = new Map(view().units.map((u) => [u.id, u]));
  const unit = (id: number) => units.get(id);
  const cases: [string, Parameters<typeof classify>[0], string, string, string][] = [
    ['own HQ destroyed', { kind: EV.Destroyed, unit: 0, pause: true, text: 'Company HQ has been destroyed near Sulechów. Orders will be slow, and the trains need about 60 minutes to report to a new commander.' }, 'hq-destroyed', 'command', 'critical'],
    ['own platoon destroyed', { kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Sulechów.' }, 'own-destroyed', 'combat', 'critical'],
    ['enemy destroyed', { kind: EV.Destroyed, unit: 50, pause: false, text: 'Hostile tank destroyed by 1st Tank Platoon.' }, 'enemy-destroyed', 'combat', 'important'],
    ['officer killed', { kind: EV.Destroyed, unit: 1, pause: true, text: 'Lt Nowak, leading 1st Tank Platoon, is killed. Sgt Wolf takes command, cautious and slower to act, until a replacement comes (about a day).' }, 'officer-killed', 'personnel', 'critical'],
    ['friendly fire', { kind: EV.Destroyed, unit: 2, pause: true, text: "Friendly fire: 2nd Mech Platoon loses one of its squads to Battery's danger-close fire." }, 'friendly-fire', 'combat', 'critical'],
    ['HQ under fire', { kind: EV.UnderFire, unit: 0, pause: true, text: 'Company HQ under fire from a hostile tank.' }, 'hq-under-fire', 'combat', 'critical'],
    ['platoon under fire', { kind: EV.UnderFire, unit: 2, pause: true, text: '2nd Mech Platoon under fire from a hostile tank.' }, 'under-fire', 'combat', 'urgent'],
    ['pinned down', { kind: EV.UnderFire, unit: 2, pause: false, text: '2nd Mech Platoon is pinned down.' }, 'pinned', 'combat', 'urgent'],
    ['contact', { kind: EV.Contact, unit: 50, pause: true, text: 'Contact: hostile tank near Kalsk, spotted by 1st Tank Platoon.' }, 'contact', 'combat', 'urgent'],
    ['falling back', { kind: EV.Retreat, unit: 1, pause: true, text: '1st Tank Platoon is falling back (strength 28%, morale 31).' }, 'retreat', 'combat', 'urgent'],
    ['out of fuel', { kind: EV.Supply, unit: 1, pause: true, text: '1st Tank Platoon is out of fuel near Kalsk.' }, 'supply-critical', 'logistics', 'urgent'],
    ['diesel low', { kind: EV.Supply, unit: -1, pause: true, text: 'Diesel is running low: 900 litres left.' }, 'supply-critical', 'logistics', 'urgent'],
    ['reinforcements', { kind: EV.Supply, unit: 1, pause: false, text: 'Reinforcements reach 1st Tank Platoon: 2 T-72M.' }, 'reinforcements', 'personnel', 'important'],
    ['supplies delivered', { kind: EV.Supply, unit: 2, pause: false, text: 'Convoy delivered 4.0 t of ammunition to Sulechów.' }, 'supply', 'logistics', 'important'],
    ['arrived', { kind: EV.Arrived, unit: 1, pause: false, text: '1st Tank Platoon has arrived near Kalsk.' }, 'arrived', 'command', 'routine'],
    ['officer halts', { kind: EV.Order, unit: 1, pause: true, text: 'Lt Nowak (cautious) halts 1st Tank Platoon near Kalsk, 1.2 km short: known enemy fire ahead, 2.1 times its own. Insist to go on.' }, 'order-halted', 'command', 'urgent'],
    ['no route', { kind: EV.Info, unit: 2, pause: false, text: '2nd Mech Platoon: no route to the objective.' }, 'order-failed', 'command', 'urgent'],
    ['takes command', { kind: EV.Info, unit: 1, pause: true, text: '1st Tank Platoon takes command of Team Anna.' }, 'command', 'personnel', 'important'],
    ['squads lost', { kind: EV.Info, unit: 2, pause: false, text: '1 squad aboard 2nd Mech lost with the vehicles.' }, 'losses', 'personnel', 'urgent'],
    ['contract lost', { kind: EV.Info, unit: -1, pause: true, text: 'Company Murks is no longer combat effective, and its HQ is gone.' }, 'outcome', 'objective', 'critical'],
    ['contract fulfilled', { kind: EV.Info, unit: -1, pause: true, text: '7th Guards Remnant is broken. The contract is fulfilled.' }, 'outcome', 'objective', 'critical'],
    ['connection lost', { text: 'Connection to the server lost. Reload to rejoin.', notice: true }, 'notice', 'command', 'urgent'],
    ['weather', { kind: EV.Info, unit: -1, pause: false, text: 'The weather turns: rain, visibility 4 km.' }, 'weather', 'environment', 'info'],
    ['town lost', { kind: EV.Holding, unit: -1, pause: true, text: 'The engineer course in Kalsk is broken up: the town is lost.' }, 'holding-lost', 'objective', 'urgent'],
    ['order sent notice', { text: '1st Tank Platoon: order sent, arrives in 12 min.', notice: true }, 'notice', 'command', 'routine'],
    ['refused notice', { text: 'Fall back: not possible for this unit.', notice: true }, 'order-failed', 'command', 'urgent'],
  ];
  for (const [what, r, type, category, severity] of cases) {
    const c = classify(r, own, unit);
    check(c.type === type && c.category === category && c.severity === severity, `classify ${what}: ${c.type}/${c.category}/${c.severity} (want ${type}/${category}/${severity})`);
  }
}

// ---- events: fields, location, confidence, fog of war --------------------------------------
{
  const fb = make();
  check(fb.observeView(view()).length === 0, 'a first view makes no events');
  const e = fb.report({ kind: EV.UnderFire, unit: 0, pause: true, time: 601, clock: 'Sat 15 Apr 1989 10:01', text: 'Company HQ under fire from a hostile tank.' });
  check(e.id > 0 && e.severity === 'critical' && e.category === 'combat', 'the HQ under fire is a critical combat event');
  check(e.location?.col === 100 && e.location.row === 100, 'it is located at the HQ, from the view');
  check(e.time === 601 && e.clock === 'Sat 15 Apr 1989 10:01', 'it keeps the game time');
  check(e.confidence === 'confirmed', 'an own unit is confirmed');
  check(e.channels.visual && e.channels.audio && e.channels.haptic && e.channels.report, 'critical: on screen, heard, felt and in the history');
  check(e.audio === 'critical' && e.haptic === 'critical' && e.pulse === 'critical', 'critical sound, vibration and map pulse');
  const ghost = fb.report({ kind: EV.Contact, unit: 51, pause: true, text: 'Contact: hostile infantry near Kalsk, spotted by 2nd Mech Platoon.' });
  check(ghost.confidence === 'stale' && ghost.location?.col === 140, 'an enemy only known as a "?" is located there and marked stale');
  // Fog of war: what the view shows of the enemy never makes an event or a sound by itself, even
  // when the sandbox shows every hostile (reveal): only the side's own reports do.
  const before = fb.history.length;
  const reveal = fb.observeView(view([{ id: 60, own: false, type: 1, col: 101, row: 101 }, { id: 61, own: false, type: 0, col: 99, row: 100 }]));
  check(reveal.length === 0 && fb.history.length === before, 'enemies appearing in the view make no event and no sound');
  const unknown = fb.report({ kind: EV.Info, unit: 999, pause: false, text: 'Something about a unit the side never saw.' });
  check(unknown.location === undefined && unknown.confidence === undefined, 'a unit the side never saw is not located');
  // An own unit destroyed is gone from the next view; the report still finds where it was.
  fb.observeView({ ...view(), units: view().units.filter((u) => u.id !== 1) });
  const lost = fb.report({ kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Kalsk.' });
  check(lost.type === 'own-destroyed' && lost.location?.col === 110, 'an own unit destroyed is located at its last known position');
  // Destroyed with pause off but the unit was ours: still critical (own ids are remembered).
  const lost2 = fb.report({ kind: EV.Destroyed, unit: 2, pause: false, text: '2nd Mech Platoon has been destroyed near Kalsk.' });
  check(lost2.severity === 'critical', 'an own unit lost is critical whatever the pause flag says');
}

// ---- severity filter and intensity -------------------------------------------------------
{
  const fb = make();
  fb.observeView(view());
  fb.setPrefs({ intensity: 'critical' });
  const urgent = fb.report({ kind: EV.Contact, unit: 50, pause: true, text: 'Contact: hostile tank near Kalsk, spotted by 1st Tank Platoon.' });
  check(!urgent.channels.visual && !urgent.channels.audio && !urgent.channels.haptic && urgent.channels.report, 'critical only: contact is kept in the history, not alerted');
  check(urgent.pulse === null, 'critical only: no map pulse for contact');
  const crit = fb.report({ kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Kalsk.' });
  check(crit.channels.visual && crit.channels.audio, 'critical only: an own loss is still alerted');
  fb.setPrefs({ intensity: 'important' });
  const imp = fb.report({ kind: EV.Supply, unit: 2, pause: false, text: 'Convoy delivered 4.0 t of ammunition to Sulechów.' });
  const rou = fb.report({ kind: EV.Arrived, unit: 2, pause: false, text: '2nd Mech Platoon has arrived near Kalsk.' });
  check(imp.channels.visual && !rou.channels.visual, 'important and critical: supplies delivered shown, an arrival not');
  fb.setPrefs({ intensity: 'all' });
  const info = fb.report({ kind: EV.Info, unit: -1, pause: false, text: 'The weather turns: fog, visibility 0.8 km.' });
  check(!info.channels.visual && !info.channels.audio, 'everything: info still only goes to the history');
  const note = fb.report({ text: '2nd Mech Platoon: told to hold, arrives in 4 min.', notice: true });
  check(note.channels.visual && note.severity === 'routine', 'everything: a notice answering the player is shown');
  check(fb.filtered({ category: 'all', min: 'urgent' }).every((e) => SEVERITY_RANK[e.severity] >= SEVERITY_RANK.urgent), 'filter by severity: urgent and up only');
  check(fb.filtered({ category: 'all', min: 'urgent' }).length === 2, 'filter by severity: the contact and the loss');
  check(fb.filtered({ category: 'logistics', min: 'info' }).length === 1, 'filter by category: logistics only');
  check(fb.filtered({ category: 'all', min: 'info' }).length === fb.history.length, 'no filter: everything');
  fb.setPrefs({ visual: false });
  const noVis = fb.report({ kind: EV.Retreat, unit: 2, pause: true, text: '2nd Mech Platoon is falling back (strength 28%, morale 31).' });
  check(!noVis.channels.visual && noVis.pulse === null && noVis.channels.audio, 'alerts on screen off: no alert or pulse, the sound stays');
}

// ---- repeats: folded, and held back within the cooldown -----------------------------------
{
  const fb = make();
  fb.observeView(view());
  const text = '2nd Mech Platoon under fire from a hostile tank.';
  const a = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text });
  clock += 500;
  const b = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text });
  check(a === b && a.count === 2 && fb.history.length === 1, 'the same report within 2 s is folded into one line (x2)');
  clock += 5000;
  const c = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text: '2nd Mech Platoon under fire from a hostile mech.' });
  check(c.repeat && !c.channels.visual && !c.channels.audio && !c.channels.haptic, 'the same kind for the same unit within the cooldown: kept, not alerted');
  check(fb.history.length === 2, 'the repeat is still in the history');
  const other = fb.report({ kind: EV.UnderFire, unit: 1, pause: true, text: '1st Tank Platoon under fire from a hostile tank.' });
  check(!other.repeat && other.channels.visual, 'another unit under fire is alerted');
  clock += 31000;
  const d = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text: '2nd Mech Platoon under fire from a hostile infantry.' });
  check(!d.repeat && d.channels.audio, 'after the cooldown it is alerted again');
  fb.setPrefs({ reduceRepeats: false });
  clock += 3000;
  const e = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text: '2nd Mech Platoon under fire from a hostile tank.' });
  check(!e.repeat && e.channels.visual, 'fewer repeats off: alerted each time');
  fb.setPrefs({ reduceRepeats: true });
  const k1 = fb.report({ kind: EV.UnderFire, unit: 0, pause: true, text: 'Company HQ under fire from a hostile tank.' });
  clock += 3000;
  const k2 = fb.report({ kind: EV.UnderFire, unit: 0, pause: true, text: 'Company HQ under fire from a hostile mech.' });
  check(k1 !== k2 && !k2.repeat && k2.channels.audio, 'critical events are never held back by the cooldown');
  clock += 3000;
  const o1 = fb.report({ text: 'Hold: not possible for this unit.', notice: true });
  clock += 3000;
  const o2 = fb.report({ text: 'Fall back: not possible for this unit.', notice: true });
  check(!o1.repeat && !o2.repeat && o2.channels.audio, "the player's own refused orders are never held back");
}

// A steady stream of reports: the cooldown runs from the last alert, so one goes out every 30 s.
{
  const fb = make();
  fb.observeView(view());
  let alerts = 0;
  for (let i = 0; i < 10; i++) {
    const e = fb.report({ kind: EV.UnderFire, unit: 2, pause: true, text: `2nd Mech Platoon under fire (${i}).` });
    if (!e.repeat && e.channels.visual) alerts++;
    clock += 20000;
  }
  check(alerts === 5, `under fire every 20 s for 200 s: alerted every other time (${alerts} of 10, want 5)`);
}

// ---- ordering ----------------------------------------------------------------------------
{
  const fb = make();
  fb.observeView(view());
  const r1 = fb.report({ kind: EV.Supply, unit: 2, text: 'Convoy delivered 4.0 t of ammunition to Sulechów.' });
  clock += 10;
  const c1 = fb.report({ kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Kalsk.' });
  clock += 10;
  const u1 = fb.report({ kind: EV.Contact, unit: 50, pause: true, text: 'Contact: hostile tank near Kalsk, spotted by 2nd Mech Platoon.' });
  clock += 10;
  const u2 = fb.report({ kind: EV.Retreat, unit: 2, pause: true, text: '2nd Mech Platoon is falling back (strength 28%, morale 31).' });
  const sorted = [r1, u1, c1, u2].sort(alertOrder);
  check(sorted.map((e) => e.id).join() === [c1, u2, u1, r1].map((e) => e.id).join(), 'alerts stand most severe first, then newest');
  check(fb.history[0] === u2 && fb.history[3] === r1, 'the history stays newest first');
  check(new Set(fb.history.map((e) => e.id)).size === fb.history.length, 'every event has its own id');
}

// ---- order lifecycle: issued -> pending -> acknowledged -> completed / failed ----------------
{
  const fb = make();
  fb.observeView(view());
  const sent = fb.orderSent(1, 12, '1st Tank Platoon: order sent, arrives in 12 min.');
  check(sent.type === 'order-sent' && fb.orderStatus(1)?.stage === 'pending', 'an order sent is pending');
  check(fb.observeView(view([{ id: 1, own: true, type: 1, col: 110, row: 104, order_in: 12, name: '1st Tank Platoon' }])).length === 0, 'on its way: nothing new');
  clock += 2000;
  const acks = fb.observeView(view());
  check(acks.length === 1 && acks[0].type === 'order-ack' && acks[0].unit === 1, 'the order reaching the unit is acknowledged');
  check(fb.orderStatus(1)?.stage === 'acknowledged', 'the unit shows the order received');
  check(acks[0].haptic === 'ack' && acks[0].audio === 'ack' && acks[0].pulse === 'ack', 'acknowledged: a double tap, a radio double beep and a tick on the map');
  const done = fb.report({ kind: EV.Arrived, unit: 1, pause: false, text: '1st Tank Platoon has arrived near Kalsk.' });
  check(done.type === 'order-done' && done.severity === 'important' && fb.orderStatus(1)?.stage === 'completed', 'arriving completes a move order (important)');
  check(done.pulse === 'done' && done.channels.visual, 'carried out: shown, and two ticks on the map');
  const fail = fb.orderFailed(2, 'No route there.');
  check(fail.severity === 'urgent' && fb.orderStatus(2)?.stage === 'failed' && fail.haptic === 'reject' && fail.audio === 'reject', 'a refused order failed: urgent, a short buzz and a low tone');
  const halt = fb.report({ kind: EV.Order, unit: 0, pause: true, text: 'Capt Lis (steady) halts Company HQ near Kalsk, 0.8 km short: known enemy fire ahead, 1.4 times its own. Insist to go on.' });
  check(halt.type === 'order-halted' && fb.orderStatus(0)?.stage === 'failed', 'an officer halting short marks the order failed (halted)');
  const stages = new Set([sent.type, acks[0].type, done.type, fail.type]);
  check(stages.size === 4, 'each stage of the order is its own kind of event');
  clock += 25000;
  check(fb.orderStatus(1) === undefined, 'received / carried out fade from the unit after a while');
  // A hold has nowhere to arrive: acknowledged is its end.
  fb.orderSent(2, 3, '2nd Mech Platoon: told to hold, arrives in 3 min.', false);
  fb.observeView(view([{ id: 2, own: true, type: 2, col: 112, row: 98, order_in: 3, name: '2nd Mech Platoon' }]));
  clock += 2000;
  fb.observeView(view());
  const arr = fb.report({ kind: EV.Arrived, unit: 2, text: '2nd Mech Platoon has arrived near Kalsk.' });
  check(arr.type === 'arrived', 'an arrival after a hold is not taken for the hold being carried out');
  // A new order still on its way: the unit arriving on its old order has not carried it out.
  fb.orderSent(1, 5, '1st Tank Platoon: order sent, arrives in 5 min.');
  fb.observeView(view([{ id: 1, own: true, type: 1, col: 110, row: 104, order_in: 4, name: '1st Tank Platoon' }]));
  const early = fb.report({ kind: EV.Arrived, unit: 1, text: '1st Tank Platoon has arrived near Kalsk.' });
  check(early.type === 'arrived' && fb.orderStatus(1)?.stage === 'pending', 'an arrival before the new order reaches the unit is not that order carried out');
  // An order carried out long ago: a later arrival is no fresh "carried out".
  fb.observeView(view());
  fb.report({ kind: EV.Arrived, unit: 1, text: '1st Tank Platoon has arrived near Kalsk.' });
  clock += 60000;
  const later = fb.report({ kind: EV.Arrived, unit: 1, text: '1st Tank Platoon has arrived near Lisow.' });
  check(later.type === 'arrived', 'an arrival after the order was carried out is a plain arrival');
  // An order given by the other player of the side is followed too.
  fb.observeView(view([{ id: 0, own: true, type: 0, col: 100, row: 100, order_in: 5, name: 'Company HQ' }]));
  clock += 100;
  const ack2 = fb.observeView(view());
  check(ack2.length === 1 && ack2[0].unit === 0, 'an order seen on its way, then gone, is acknowledged');
}

// An order overtaken: the platoon falls back before the order reaches it. Its order going is
// then no acknowledgement; the unit shows the order failed.
{
  const fb = make();
  fb.observeView(view());
  fb.orderSent(1, 10, '1st Tank Platoon: order sent, arrives in 10 min.');
  fb.observeView(view([{ id: 1, own: true, type: 1, col: 110, row: 104, order_in: 8, name: '1st Tank Platoon' }]));
  fb.report({ kind: EV.Retreat, unit: 1, pause: true, text: '1st Tank Platoon is falling back (strength 25%, morale 27).' });
  clock += 2000;
  const acks = fb.observeView(view());
  check(acks.length === 0 && fb.orderStatus(1)?.stage === 'failed' && fb.orderStatus(1)?.why === 'falling back', 'an order overtaken by falling back is not acknowledged: failed');
}

// ---- map pulses ----------------------------------------------------------------------------
{
  const fb = make();
  fb.observeView(view());
  fb.report({ kind: EV.Contact, unit: 50, pause: true, text: 'Contact: hostile tank near Kalsk, spotted by 1st Tank Platoon.' });
  fb.report({ kind: EV.Info, unit: -1, text: 'The weather turns: rain.' });
  const p = fb.pulses();
  check(p.length === 1 && p[0].kind === 'urgent' && p[0].col === 130 && p[0].t >= 0 && p[0].t < 0.1, 'a located contact pulses on the map where it was seen; unlocated info does not');
  clock += 4000;
  check(fb.pulses().length === 0, 'the pulse is gone after a few seconds');
}

// ---- preferences persist -------------------------------------------------------------------
{
  const store = new FakeStorage();
  const fb = make(store);
  check(JSON.stringify(fb.prefs) === JSON.stringify(defaultPrefs()), 'no saved settings: the defaults');
  fb.setPrefs({ audio: false, intensity: 'important', reduceRepeats: false, volume: { radio: 0.2 } });
  check(store.data.has(PREFS_KEY), 'settings are saved in the browser');
  const again = make(store);
  check(!again.prefs.audio && again.prefs.intensity === 'important' && !again.prefs.reduceRepeats, 'a new visit reads them back');
  check(again.prefs.volume.radio === 0.2 && again.prefs.volume.master === defaultPrefs().volume.master, 'one volume changed, the others kept');
  store.setItem(PREFS_KEY, '{not json');
  check(JSON.stringify(loadPrefs(store)) === JSON.stringify(defaultPrefs()), 'broken saved settings fall back to the defaults');
  store.setItem(PREFS_KEY, JSON.stringify({ intensity: 'loud', visual: 'yes', volume: { master: 7, combat: -1, alerts: 'x' } }));
  const odd = loadPrefs(store);
  check(odd.intensity === 'all' && odd.visual === true && odd.volume.master === 1 && odd.volume.combat === 0 && odd.volume.alerts === defaultPrefs().volume.alerts, 'bad values are refused or clamped');
  const throwing: StorageLike = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const blocked = make(throwing);
  blocked.setPrefs({ mute: true });
  check(blocked.prefs.mute, 'with storage blocked the settings still hold for the visit');
  check(make(null).prefs.audio, 'no storage at all: the defaults');
}

// ---- haptics -------------------------------------------------------------------------------
{
  const cues = Object.keys(HAPTIC_PATTERNS) as HapticCue[];
  check(cues.join() === 'select,order,ack,contact,critical,reject', 'six vibrations: select, order, ack, contact, critical, reject');
  check(new Set(cues.map((c) => HAPTIC_PATTERNS[c].join())).size === cues.length, 'every vibration is a different pattern');
  check(HAPTIC_PATTERNS.select[0] < HAPTIC_PATTERNS.order[0], 'a selection is a lighter tap than an order');
  check(HAPTIC_PATTERNS.ack.length === 3 && HAPTIC_PATTERNS.contact.length === 3, 'acknowledged and contact are double pulses');
  check(HAPTIC_PATTERNS.critical.reduce((a, b) => a + b, 0) > 600, 'critical is the strongest pattern');
  const sum = (c: HapticCue) => HAPTIC_PATTERNS[c].filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0);
  check(cues.every((c) => c === 'critical' || sum(c) < sum('critical')), 'nothing vibrates longer than critical');
  const calls: number[][] = [];
  const prefs = defaultPrefs();
  const h = new Haptics(() => prefs, (p) => { calls.push(p); return true; });
  check(h.play('contact') && calls[0]?.join() === HAPTIC_PATTERNS.contact.join(), 'contact vibrates the contact pattern');
  prefs.haptic = false;
  check(!h.play('critical') && calls.length === 1, 'vibration off: nothing');
  check(!new Haptics(() => defaultPrefs(), null).play('order'), 'no vibration on this device: nothing, and no error');
  // The manager picks the vibration for each event; the screen always has it too.
  const fb = make();
  fb.observeView(view());
  const evs: FeedbackEvent[] = [
    fb.report({ kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Kalsk.' }),
    fb.report({ kind: EV.Contact, unit: 50, pause: true, text: 'Contact: hostile tank near Kalsk, spotted by 2nd Mech Platoon.' }),
    fb.orderFailed(2, 'Fall back: not possible for this unit.'),
  ];
  check(evs.map((e) => e.haptic).join() === 'critical,contact,reject', 'events vibrate: loss critical, contact double pulse, refusal short');
  check(evs.every((e) => !e.channels.haptic || e.channels.visual), 'nothing only vibrates: whatever vibrates is also on screen');
}

// ---- sound -----------------------------------------------------------------------------------
{
  // A fake AudioContext: every node method chains and records nothing but that it was made.
  let made = 0;
  const node = (): unknown => new Proxy(function () {}, {
    get: (_t, k) => (k === 'connect' ? () => node() : k === 'value' ? 0 : node()),
    apply: () => node(),
    set: () => true,
  });
  const fakeCtx = () => {
    made++;
    return {
      currentTime: 0, sampleRate: 8000, state: 'running', destination: node(),
      createOscillator: node, createGain: node, createBiquadFilter: node, createBufferSource: node,
      createBuffer: (_c: number, n: number) => ({ getChannelData: () => new Float32Array(n) }),
      resume: async () => {},
    } as unknown as AudioContext;
  };
  const prefs = defaultPrefs();
  prefs.audio = false;
  const a = new FeedbackAudio(() => prefs, fakeCtx);
  a.unlock();
  check(made === 0 && !a.available(), 'sound off: no audio context is even made');
  check(!a.play('critical') && a.played === 0, 'sound off: nothing plays');
  prefs.audio = true;
  check(!a.play('critical'), 'before a gesture unlocks it, nothing plays');
  a.unlock();
  check(made === 1 && a.play('critical') && a.play('ack') && a.play('contact') && a.played === 3, 'sound on: cues play once unlocked');
  prefs.mute = true;
  check(!a.play('critical') && a.played === 3, 'muted: nothing plays');
  prefs.mute = false;
  prefs.volume.alerts = 0;
  check(!a.play('critical') && a.play('ack'), 'alerts volume at 0: alerts silent, the radio still plays');
  prefs.volume.master = 0;
  check(!a.play('ack') && cueGain(prefs, 'click') === 0, 'master at 0: nothing plays');
  const none = new FeedbackAudio(() => defaultPrefs(), () => null);
  none.unlock();
  check(!none.available() && !none.play('critical'), 'no WebAudio in this browser: silent, no error');
  const broken = new FeedbackAudio(() => defaultPrefs(), () => { throw new Error('no audio'); });
  broken.unlock();
  check(!broken.play('ack'), 'an audio context that fails to start: silent, no error');
  // The manager never asks for a sound with sound off.
  const fb = make();
  fb.setPrefs({ audio: false });
  fb.observeView(view());
  const e = fb.report({ kind: EV.Destroyed, unit: 1, pause: true, text: '1st Tank Platoon has been destroyed near Kalsk.' });
  check(!e.channels.audio && e.channels.visual, 'sound off: a loss is shown, not heard');
}

console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
