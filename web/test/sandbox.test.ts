// The sandbox in the browser (MRK-57): the game room's sandbox messages on the real simulation,
// as the single-player game in the page uses them: placing and removing units on both sides,
// the start time, the hostile AI, the weather, showing every hostile, and saving. And civilians
// in the browser (MRK-75): seen by the company only, their details, placing and removing them.
//   npm test   (runs after the two-player test)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { MurksSim, Scenario, murkzStream } from '../shared/murks.ts';
import { CIV_KINDS, SBX, type CivilianInfo, type ClientMessage, type SandboxState, type ServerMessage, type View } from '../shared/protocol.ts';
import { Room } from '../shared/room.ts';

const webDir = fileURLToPath(new URL('..', import.meta.url));
const HOSTILE_BANDS = 24; // as in client/src/local.ts
let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

const sim = await MurksSim.create(await WebAssembly.compile(readFileSync(join(webDir, 'server', 'murks.wasm'))), () => {});
const { size, zlib } = murkzStream(new Uint8Array(readFileSync(join(webDir, '..', 'game', 'data', 'poland_1989.murkz'))));
const raw = new Uint8Array(inflateSync(zlib));
if (raw.length !== size || !sim.loadMap(raw)) throw new Error('could not load the map');
const info = sim.mapInfo();

// A game room with a player in a seat; the room's clock is not started (the test ticks it).
function seated(room: Room, seat: number) {
  const inbox: ServerMessage[] = [];
  const p = room.connect({ send: (text) => inbox.push(JSON.parse(text) as ServerMessage), isOpen: () => true });
  room.handle(p, { t: 'join', seat, name: `Seat ${seat}`, version: 1 });
  return {
    inbox,
    send(m: ClientMessage) {
      inbox.length = 0;
      room.handle(p, m);
    },
    // The answer to a sandbox op.
    op(op: number, a = 0, b = 0, c = 0, d = 0) {
      this.send({ t: 'sandbox', op, a, b, c, d });
      const m = inbox.find((x) => x.t === 'sandbox');
      if (!m || m.t !== 'sandbox') throw new Error('no sandbox answer');
      return m;
    },
    // What the seat is told about a civilian.
    civ(id: number): CivilianInfo {
      this.send({ t: 'civinfo', id });
      const m = inbox.find((x) => x.t === 'civinfo');
      if (!m || m.t !== 'civinfo') throw new Error('no civilian info');
      return m.data;
    },
    state(): SandboxState {
      this.send({ t: 'sbstate' });
      const m = inbox.find((x) => x.t === 'sbstate');
      if (!m || m.t !== 'sbstate') throw new Error('no sandbox state');
      return m.data;
    },
  };
}
const view = (): View => sim.view(0);
const near = (v: View, id: number) => v.units.find((u) => u.id === id && !u.ghost);
const civ = (v: View, id: number) => v.civilians?.find((c) => c.id === id);
const CV_BUS = CIV_KINDS.indexOf('bus'), CV_POLICE = CIV_KINDS.indexOf('police car');

// ---- not a sandbox: the contract ---------------------------------------------------------
sim.setup(Scenario.Contract, HOSTILE_BANDS);
{
  const room = new Room(sim, 'test', 'contract');
  const me = seated(room, 0);
  const r = me.op(SBX.Place, 0, 0, 100, 100);
  check(r.result === -2 && r.why === 'Only in a sandbox.', `the contract has no sandbox tools (${r.result}, ${r.why})`);
  check(me.state().sandbox === false, 'the contract says it is no sandbox');
  check(!view().sandbox && !view().reveal, 'the contract\'s view is no sandbox and hides the hostiles');
  check(me.op(SBX.PlaceCivilian, CV_BUS, 0, 100, 100).result === -2, 'the contract has no civilians to place');
  check(Array.isArray(view().civilians), 'the contract\'s view lists the civilians the company sees');
}

// ---- the sandbox --------------------------------------------------------------------------
sim.setup(Scenario.Contract, HOSTILE_BANDS);
sim.setSandbox(true);
const room = new Room(sim, 'test', 'sandbox');
const me = seated(room, 0);

let s = me.state();
check(s.sandbox && !s.clock_started && s.hostile_ai && s.reveal, 'a new sandbox: tools on, clock not started, hostile AI on, every hostile shown');
check(s.day === 14 && s.weathers.length === 6, `it starts on 14 April with six kinds of weather (day ${s.day})`);
check(s.kinds.length === 8 && s.kinds.every((k) => k.label && k.own), 'eight kinds of unit to place, each with its equipment');
check(s.kinds.filter((k) => !k.hostile).map((k) => k.label).join(',') === 'Supply Col,Engineers', `the hostiles have no supply columns or engineers (${s.kinds.filter((k) => !k.hostile).map((k) => k.label)})`);
// A player in the hostile seat takes over from the hostile AI (as in any game).
const them = seated(room, 1);
check(!me.state().hostile_ai, 'a player in the hostile seat turns the hostile AI off');
let v = view();
check(!!v.sandbox && !!v.reveal, 'the company\'s view says sandbox and shows every hostile');
check(!!sim.view(1).sandbox && !sim.view(1).reveal, 'the hostile seat\'s view is not revealed');

const hq = v.units.find((u) => u.own && u.type === 0)!;
const tank = s.kinds.find((k) => k.label.startsWith('Tank'))!;
let r = me.op(SBX.Place, 0, tank.kind, hq.col + 3, hq.row);
check(r.result >= 0 && (r.name ?? '').startsWith('S Tank'), `a tank platoon placed for the company (${r.result}, ${r.name})`);
check(me.inbox.some((m) => m.t === 'sbstate'), 'the seat is sent the sandbox state after a change');
const own = r.result;
v = view();
check(!!near(v, own)?.own, 'the placed tank is in the company\'s view, as its own');

// A hostile far from the company: shown only while every hostile is shown.
const far = { col: hq.col > info.cols / 2 ? hq.col - 60 : hq.col + 60, row: hq.row };
r = me.op(SBX.Place, 1, tank.kind, far.col, far.row);
check(r.result >= 0 && (r.name ?? '').startsWith('SH Tank'), `a hostile tank platoon placed far off (${r.result}, ${r.name})`);
const foe = r.result;
check(!!near(view(), foe) && !near(view(), foe)!.own, 'the far hostile is shown while every hostile is shown');
check(me.op(SBX.Reveal, 0).result === 0 && !me.state().reveal, 'show all hostiles turned off');
check(!near(view(), foe) && !view().reveal, 'the far hostile is hidden again: the company has not seen it');
me.op(SBX.Reveal, 1);
check(!!near(view(), foe), 'and shown again');

r = me.op(SBX.Place, 1, s.kinds.find((k) => !k.hostile)!.kind, far.col, far.row);
check(r.result === -1 && /no supply columns/.test(r.why), `no hostile supply columns (${r.why})`);
r = me.op(SBX.Place, 0, tank.kind, -5, 3);
check(r.result === -1 && r.why === 'Off the map.', `not off the map (${r.why})`);
r = me.op(SBX.Place, 0, 99, hq.col, hq.row);
check(r.result === -1 && r.why === 'No such unit.', `not an unknown kind (${r.why})`);
r = them.op(SBX.Place, 1, tank.kind, far.col, far.row);
check(r.result === -2, 'the hostile seat has no sandbox tools');

r = me.op(SBX.Remove, foe);
check(r.result === 0 && !near(view(), foe), 'the hostile removed');
r = me.op(SBX.Remove, foe);
check(r.result === -1 && r.why === 'Nothing to remove.', `a removed unit cannot be removed again (${r.why})`);

// The start time, only before the clock first moves.
r = me.op(SBX.Start, 16, 5);
s = me.state();
check(r.result === 0 && s.day === 16 && s.hour === 5, `the start moved to 16 April, 05:00 (${s.day}, ${s.hour})`);
check(view().clock.includes('05:00'), `the clock shows it (${view().clock})`);
r = me.op(SBX.Start, 21, 5);
check(r.result === -1 && /14 to 20 April/.test(r.why), `not after 20 April (${r.why})`);

check(me.op(SBX.Ai, 0).result === 0 && !me.state().hostile_ai, 'hostile AI off');
r = me.op(SBX.Weather, 2);
check(r.result === 0 && me.state().weather === 2 && view().weather === 2, 'the weather set to rain');

sim.tick(1);
s = me.state();
check(s.clock_started, 'the clock has run');
r = me.op(SBX.Start, 18, 12);
check(r.result === -1 && /clock has moved/.test(r.why), `the start time is set once the clock moves (${r.why})`);

// Civilians (MRK-75): placed and removed by the company's seat; only the company sees them.
check(s.civ_kinds.join(',') === CIV_KINDS.join(','), `seven kinds of civilian to place (${s.civ_kinds})`);
r = me.op(SBX.PlaceCivilian, CV_BUS, 0, hq.col + 2, hq.row + 1);
check(r.result >= 0 && r.name === 'bus', `a bus placed by the company (${r.result}, ${r.name})`);
check(me.inbox.some((m) => m.t === 'sbstate'), 'the seat is sent the sandbox state after placing a civilian');
const bus = r.result;
let c = civ(view(), bus);
check(!!c && c.kind === CV_BUS && Math.abs(c.col - hq.col) <= 7, `the bus is in the company's view, near where it was placed (${JSON.stringify(c)})`);
let ci = me.civ(bus);
check(ci.id === bus && ci.name === 'bus' && !!ci.home && !!ci.state, `its details name it, its home town and what it is doing (${ci.name}, ${ci.home}, ${ci.state})`);
r = me.op(SBX.PlaceCivilian, CV_POLICE, 0, far.col, far.row);
check(r.result >= 0 && r.name === 'police car', `a police car placed far off (${r.result}, ${r.name})`);
const police = r.result;
ci = me.civ(police);
check(/^police car \((Milicja Obywatelska|Volkspolizei)\)$/.test(ci.name ?? ''), `the police car says whose police it is (${ci.name})`);
check(ci.state === 'going home', `a placed police car drives back to its town (${ci.state})`);
check(sim.view(1).civilians === undefined, 'the hostile seat\'s view has no civilians');
check(them.civ(bus).id === undefined, 'the hostile seat is told nothing about a civilian');
check(them.op(SBX.PlaceCivilian, CV_BUS, 0, far.col, far.row).result === -2, 'the hostile seat cannot place civilians');
r = me.op(SBX.PlaceCivilian, 99, 0, hq.col, hq.row);
check(r.result === -1 && r.why === 'No such civilian.', `not an unknown kind of civilian (${r.why})`);
r = me.op(SBX.PlaceCivilian, CV_BUS, 0, -5, 3);
check(r.result === -1 && r.why === 'Off the map.', `no civilian off the map (${r.why})`);
// The company's sighting of civilians is checked every 5 minutes.
me.op(SBX.Reveal, 0);
sim.tick(5);
check(!!civ(view(), bus), 'with every hostile hidden, the bus near the company is still seen');
check(!civ(view(), police), 'the far police car is not: the company cannot see it');
check(me.civ(police).id === undefined, 'and its details are not given');
me.op(SBX.Reveal, 1);
check(!!civ(view(), police) && me.civ(police).id === police, 'shown again with every hostile');
r = me.op(SBX.RemoveCivilian, police);
check(r.result === 0 && !civ(view(), police), 'the police car removed');
r = me.op(SBX.RemoveCivilian, police);
check(r.result === -1 && r.why === 'Nothing to remove.', `a removed civilian cannot be removed again (${r.why})`);
check(them.op(SBX.RemoveCivilian, bus).result === -2 && !!civ(view(), bus), 'the hostile seat cannot remove civilians');

// Saved and loaded: still a sandbox, with its settings, the placed unit and the bus.
const save = sim.save();
sim.setup(Scenario.Contract, HOSTILE_BANDS);
check(!me.state().sandbox, 'a new contract is no sandbox');
check(sim.load(save), 'the sandbox game loads');
s = me.state();
check(s.sandbox && !s.hostile_ai && s.day === 16, 'loaded: still a sandbox, hostile AI still off, still 16 April');
check(!!near(view(), own)?.own, 'loaded: the placed tank is still there');
c = civ(view(), bus);
check(!!c && c.kind === CV_BUS, 'loaded: the bus is still there');

console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
