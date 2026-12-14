// Two players on the real server (MRK-46): seats, fog of war, orders through the command
// delay, the real-time clock, and the AI taking over a seat that is left.
//   npm test          (starts its own server on a free port)

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { ServerMessage, View } from '../shared/protocol.ts';

const webDir = fileURLToPath(new URL('..', import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 1000);
let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// node itself (not npx) so that stopping it stops the server.
const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/main.ts'], {
  cwd: webDir, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise<void>((resolve, reject) => {
  server.stdout!.on('data', (d) => { if (String(d).includes('server on')) resolve(); });
  server.on('exit', (c) => reject(new Error(`server exited ${c}`)));
});

class Client {
  ws: WebSocket;
  view: View | null = null;
  views = 0; // views received so far
  messages: ServerMessage[] = [];
  constructor(readonly name: string) {
    this.ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    this.ws.on('message', (d) => {
      const m = JSON.parse(String(d)) as ServerMessage;
      if (m.t === 'view') {
        this.view = m.view;
        this.views++;
      } else {
        this.messages.push(m);
      }
    });
  }
  open(): Promise<void> {
    return new Promise((r) => this.ws.once('open', () => r()));
  }
  send(m: object): void {
    this.ws.send(JSON.stringify(m));
  }
  async waitFor(pred: (m: ServerMessage) => boolean, ms = 10000): Promise<ServerMessage> {
    const t = Date.now();
    for (;;) {
      const m = this.messages.find(pred);
      if (m) {
        this.messages.splice(this.messages.indexOf(m), 1);
        return m;
      }
      if (Date.now() - t > ms) throw new Error(`${this.name}: timed out`);
      await sleep(20);
    }
  }
  // The latest view (while paused, views only come after a change).
  async currentView(): Promise<View> {
    return this.viewAfter(0);
  }
  // The first view after `mark` views (take the mark before sending what should change it).
  async viewAfter(mark: number, ms = 10000): Promise<View> {
    const t = Date.now();
    while (this.views <= mark) {
      if (Date.now() - t > ms) throw new Error(`${this.name}: no view`);
      await sleep(20);
    }
    return this.view!;
  }
  freshView(): Promise<View> {
    return this.viewAfter(this.views);
  }
}

try {
  const a = new Client('company'), b = new Client('opposing');
  await Promise.all([a.open(), b.open()]);
  await a.waitFor((m) => m.t === 'hello');
  a.send({ t: 'join', seat: 0, name: 'Anna', version: 1 });
  await a.waitFor((m) => m.t === 'welcome');
  b.send({ t: 'join', seat: 0, name: 'Boris', version: 1 });
  const taken = await b.waitFor((m) => m.t === 'error');
  check((taken as { text: string }).text.includes('taken'), 'a taken seat cannot be joined');
  b.send({ t: 'join', seat: 1, name: 'Boris', version: 1 });
  await b.waitFor((m) => m.t === 'welcome');

  // Fog of war: each side gets its own units, and of the enemy only what it has seen.
  const va = await a.currentView(), vb = await b.currentView();
  const ownA = va.units.filter((u) => u.own), ownB = vb.units.filter((u) => u.own);
  check(ownA.length > 0 && ownA.every((u) => u.side === 0), `company sees its own ${ownA.length} units`);
  check(ownB.length > 0 && ownB.every((u) => u.side === 1), `opposing force sees its own ${ownB.length} units`);
  check(va.units.filter((u) => !u.own).length === 0, 'at the start the company sees no enemy (they are far off)');
  check(vb.units.filter((u) => !u.own).length === 0, 'at the start the opposing force sees no company unit');
  check(va.units.every((u) => u.own || (u.strength === undefined && u.equipment === undefined)), 'no enemy strength or equipment in a view');
  // Civilians (MRK-75): the rules keep only what the company sees of them.
  check(Array.isArray(va.civilians) && vb.civilians === undefined, `the company's view lists the civilians it sees (${va.civilians?.length}), the opposing force's has none`);
  a.send({ t: 'civinfo', id: va.civilians?.[0]?.id ?? 0 });
  b.send({ t: 'civinfo', id: va.civilians?.[0]?.id ?? 0 });
  const bciv = (await b.waitFor((m) => m.t === 'civinfo')) as { data: { id?: number } };
  check(bciv.data.id === undefined, 'the opposing force is told nothing about a civilian');
  const aciv = (await a.waitFor((m) => m.t === 'civinfo')) as { data: { id?: number; name?: string } };
  check(!va.civilians?.length || aciv.data.id === va.civilians[0].id, `the company is told about one it sees (${aciv.data.name ?? 'none seen yet'})`);

  // Orders: only your own units, and they arrive after the command delay.
  const tank = ownA.find((u) => u.type === 1)!;
  b.send({ t: 'move', unit: tank.id, col: tank.col + 2, row: tank.row, mode: 0 });
  const refused = (await b.waitFor((m) => m.t === 'order')) as { error?: string };
  check(refused.error === 'Not your unit.', "the opposing force cannot order the company's tank");
  const mark = a.views;
  a.send({ t: 'move', unit: tank.id, col: tank.col + 6, row: tank.row, mode: 0 });
  const order = (await a.waitFor((m) => m.t === 'order')) as { delay: number; error?: string };
  check(!order.error && order.delay > 0, `move order accepted, command delay ${order.delay} min`);
  // A view sent for an earlier change may still be in flight: wait for one showing the order.
  let v1 = await a.viewAfter(mark);
  for (let i = 0; i < 20 && v1.units.find((u) => u.id === tank.id)!.order_in === undefined; i++) v1 = await a.freshView();
  const t1 = v1.units.find((u) => u.id === tank.id)!;
  check(t1.order_in !== undefined && t1.order_in > 0 && t1.col === tank.col, `the order is on its way (${t1.order_in} min), the tank has not moved`);

  // Follow in formation (MRK-51): one of the company's platoons joins another's team.
  const mech = ownA.find((u) => u.type === 2 && u.id !== tank.id)!;
  b.send({ t: 'follow', unit: mech.id, target: tank.id });
  const fRefused = (await b.waitFor((m) => m.t === 'order')) as { error?: string };
  check(fRefused.error === 'Not your unit.', "the opposing force cannot make the company's units follow");
  const fmark = a.views;
  a.send({ t: 'follow', unit: mech.id, target: tank.id });
  const fol = (await a.waitFor((m) => m.t === 'order')) as { delay: number; kind?: string; error?: string };
  check(!fol.error && fol.kind === 'follow' && fol.delay > 0, `follow order accepted, arrives in ${fol.delay} min`);
  const vf = await a.viewAfter(fmark);
  const team = vf.teams.find((t) => t.leader === tank.id || t.members.includes(tank.id));
  check(!!team && team.members.includes(mech.id), `the view shows ${mech.name} in ${team?.name}`);

  // The other orders and the details (MRK-52).
  const recon = ownA.find((u) => u.type === 4) ?? ownA.find((u) => u.type === 3)!;
  b.send({ t: 'cmd', units: [recon.id], kind: 1 });
  const cRefused = (await b.waitFor((m) => m.t === 'cmd')) as { count: number; failed: { why: string }[] };
  check(cRefused.count === 0 && cRefused.failed[0]?.why === 'Not your unit.', "the opposing force cannot order the company's units to fall back");
  a.send({ t: 'cmd', units: [recon.id], kind: 9, arg: 1 });
  const roe = (await a.waitFor((m) => m.t === 'cmd')) as { count: number; lo: number };
  check(roe.count === 1 && roe.lo >= 0, `fire orders to "return fire" reach ${recon.name} in ${roe.lo} min`);
  a.send({ t: 'cmd', units: [recon.id], kind: 3 });
  const rest = (await a.waitFor((m) => m.t === 'cmd')) as { count: number; lo: number };
  check(rest.count === 1 && rest.lo > 0, `rest & resupply ordered, arrives in ${rest.lo} min`);
  a.send({ t: 'cmd', units: [tank.id], kind: 4 });
  const dis = (await a.waitFor((m) => m.t === 'cmd')) as { count: number; failed: unknown[] };
  check(dis.count === 0 && dis.failed.length === 1, 'a tank platoon has no squads to dismount');
  a.send({ t: 'info', unit: tank.id });
  const info = (await a.waitFor((m) => m.t === 'info')) as { info: { own: boolean; name?: string; equipment?: string; elements?: number; delay?: number } };
  check(info.info.own && info.info.name === tank.name && !!info.info.equipment && (info.info.elements ?? 0) > 0, `details of ${tank.name}: ${info.info.equipment}, ${info.info.elements} vehicles, orders take ${info.info.delay} min`);
  b.send({ t: 'info', unit: tank.id });
  const binfo = (await b.waitFor((m) => m.t === 'info')) as { info: { own: boolean; name?: string; equipment?: string } };
  check(!binfo.info.own && binfo.info.name === undefined && binfo.info.equipment === undefined, 'the opposing force gets no details of the company');

  // Insist (MRK-74): the officer carries out the move on its way as given, at a cost.
  type OfficerInfo = { officer?: string; temperament?: string; trust?: number; morale?: number; insist?: boolean; can_insist?: boolean };
  const offBefore = info.info as OfficerInfo;
  check(!!offBefore.officer && !!offBefore.temperament && offBefore.can_insist === true,
    `${tank.name} is led by ${offBefore.officer} (${offBefore.temperament}), trust ${Math.round(offBefore.trust ?? 0)}; the move on its way can be insisted on`);
  b.send({ t: 'cmd', units: [tank.id], kind: 13 });
  const bInsist = (await b.waitFor((m) => m.t === 'cmd')) as { count: number; failed: { why: string }[] };
  check(bInsist.count === 0 && bInsist.failed[0]?.why === 'Not your unit.', "the opposing force cannot insist on the company's orders");
  a.send({ t: 'cmd', units: [tank.id], kind: 13 });
  const insist = (await a.waitFor((m) => m.t === 'cmd')) as { kind: number; count: number; hi: number };
  check(insist.kind === 13 && insist.count === 1 && insist.hi === 0, 'Insist: accepted, at once');
  a.send({ t: 'info', unit: tank.id });
  const offAfter = ((await a.waitFor((m) => m.t === 'info')) as { info: OfficerInfo }).info;
  check(offAfter.insist === true && offAfter.can_insist === false && (offAfter.trust ?? 0) <= (offBefore.trust ?? 0) - 9 &&
    (offAfter.morale ?? 0) <= (offBefore.morale ?? 0) - 4,
    `the order is insisted on: trust ${Math.round(offBefore.trust ?? 0)} -> ${Math.round(offAfter.trust ?? 0)}, morale ${Math.round(offBefore.morale ?? 0)} -> ${Math.round(offAfter.morale ?? 0)}`);
  a.send({ t: 'cmd', units: [tank.id], kind: 13 });
  const again = (await a.waitFor((m) => m.t === 'cmd')) as { count: number; failed: { why: string }[] };
  check(again.count === 0 && /already/.test(again.failed[0]?.why ?? ''), `insisting twice costs nothing more: "${again.failed[0]?.why}"`);
  const idle = ownA.find((u) => ![tank.id, mech.id, recon.id].includes(u.id) && !u.militia && u.type !== 6);
  if (idle) {
    a.send({ t: 'cmd', units: [idle.id], kind: 13 });
    const none = (await a.waitFor((m) => m.t === 'cmd')) as { count: number; failed: { why: string }[] };
    check(none.count === 0 && /Nothing to insist on/.test(none.failed[0]?.why ?? ''), `${idle.name} has no order to insist on: "${none.failed[0]?.why}"`);
  }

  // The sandbox tools (MRK-57) are only in a sandbox: not in the server's contract.
  a.send({ t: 'sandbox', op: 1, a: 1, b: 0, c: 100, d: 100 });
  const sbx = (await a.waitFor((m) => m.t === 'sandbox')) as { result: number; why: string };
  check(sbx.result === -2, `no sandbox tools in the contract: "${sbx.why}"`);
  a.send({ t: 'sbstate' });
  const sbs = (await a.waitFor((m) => m.t === 'sbstate')) as { data: { sandbox: boolean } };
  check(!sbs.data.sandbox && !a.view?.sandbox, 'the contract says it is no sandbox');

  // The company and fire support (MRK-55, MRK-54).
  a.send({ t: 'company' });
  const comp = (await a.waitFor((m) => m.t === 'company')) as { data: { stores?: { cash: number }; places?: { id: number; own: boolean; name: string }[] } };
  const home = comp.data.places?.find((p) => p.own);
  check(!!comp.data.stores && !!home, `the company sees its stores (${comp.data.stores?.cash} cash) and ${comp.data.places?.length} places, ${home?.name} its own`);
  b.send({ t: 'company' });
  const bcomp = (await b.waitFor((m) => m.t === 'company')) as { data: { stores?: unknown } };
  check(!bcomp.data.stores, 'the opposing force gets nothing of the company');
  b.send({ t: 'ccmd', kind: 3, a: home!.id, b: 0 });
  const blevy = (await b.waitFor((m) => m.t === 'ccmd')) as { result: number };
  check(blevy.result < 0, "the opposing force cannot levy in the company's town");
  a.send({ t: 'ccmd', kind: 1, a: home!.id, b: 1 });
  const train = (await a.waitFor((m) => m.t === 'ccmd')) as { result: number; why: string };
  check(train.result === 0, `militia training started in ${home!.name}`);
  // Field garages (MRK-73): the company's own only, and only at a garage.
  b.send({ t: 'garage', op: 1, hid: home!.id, kind: 1 });
  const bgar = (await b.waitFor((m) => m.t === 'garage')) as { result: number };
  check(bgar.result === -2, "the opposing force cannot order work at the company's garages");
  a.send({ t: 'garage', op: 1, hid: home!.id, kind: 1 });
  const agar = (await a.waitFor((m) => m.t === 'garage')) as { result: number; why: string };
  check(agar.result === -1 && /field garage/.test(agar.why), `a town is no garage: ${agar.why}`);
  a.send({ t: 'firestate' });
  const fs = (await a.waitFor((m) => m.t === 'firestate')) as { data: { guns: { id: number; name: string }[] } };
  const gun = fs.data.guns[0];
  check(!!gun, `the company's guns: ${fs.data.guns.map((g) => g.name).join(', ')}`);
  const gv = (await a.currentView()).units.find((u) => u.id === gun.id)!;
  b.send({ t: 'fire', kind: 2, a: gun.id, col: gv.col + 10, row: gv.row });
  const bfire = (await b.waitFor((m) => m.t === 'fire')) as { result: number };
  check(bfire.result === -2, "the opposing force cannot fire the company's guns");
  a.send({ t: 'fire', kind: 2, a: gun.id, col: gv.col + 10, row: gv.row });
  const fire = (await a.waitFor((m) => m.t === 'fire')) as { result: number; why: string };
  check(fire.result > 0, `blind fire ordered (request ${fire.result}${fire.why ? ', ' + fire.why : ''})`);
  a.send({ t: 'firestate' });
  const fs2 = (await a.waitFor((m) => m.t === 'firestate')) as { data: { requests: { id: number; state: string }[] } };
  check(fs2.data.requests.some((r) => r.id === fire.result), `the request is listed: ${fs2.data.requests[0]?.state}`);
  a.send({ t: 'fire', kind: 3, a: fire.result });
  const cancel = (await a.waitFor((m) => m.t === 'fire')) as { result: number };
  check(cancel.result === 0, 'and cancelled');

  // Map tools (MRK-56).
  {
    const own = (await a.currentView()).units.find((u) => u.own && !u.militia && u.type === 1)!;
    const wps: [number, number, number, number][] = [[own.col + 6, own.row - 4, 0, 0], [own.col + 10, own.row - 8, 1, 0]];
    a.send({ t: 'plan', unit: own.id, wps, seq: 7 });
    const plan = (await a.waitFor((m) => m.t === 'plan')) as { seq: number; data: { legs?: { min: number }[]; min?: number; delay?: number; path?: number[] } };
    check(plan.seq === 7 && plan.data.legs?.length === 2 && (plan.data.path?.length ?? 0) > 4, `route plan for ${own.name}: ${plan.data.legs?.map((l) => l.min).join(' + ')} min, order delay ${plan.data.delay} min`);
    b.send({ t: 'plan', unit: own.id, wps, seq: 8 });
    const bplan = (await b.waitFor((m) => m.t === 'plan')) as { data: { legs?: unknown } };
    check(!bplan.data.legs, "the opposing force can't plan the company's routes");
    b.send({ t: 'route', unit: own.id, wps });
    const broute = (await b.waitFor((m) => m.t === 'order')) as { delay: number };
    check(broute.delay === -2, "nor order them");
    a.send({ t: 'route', unit: own.id, wps });
    const route = (await a.waitFor((m) => m.t === 'order' && (m as { kind?: string }).kind === 'route')) as { delay: number; legs: number };
    check(route.delay >= 0 && route.legs === 2, `a two-leg route ordered (arrives in ${route.delay} min)`);
    a.send({ t: 'planbox', mode: 1, col: own.col - 40, row: own.row - 40, w: 80, h: 80, step: 1 });
    const box = (await a.waitFor((m) => m.t === 'planbox', 20000)) as { data: { w?: number; palette?: string[]; idx?: string } };
    check(box.data.w === 80 && (box.data.palette?.length ?? 0) > 2 && !!box.data.idx, `going layer: 80x80 hexes, ${box.data.palette?.length} tints`);
    a.send({ t: 'sight', col: own.col, row: own.row, eye: 10 });
    const sight = (await a.waitFor((m) => m.t === 'sight')) as { data: { seen?: number; total?: number } };
    check((sight.data.total ?? 0) > 0, `line of sight from 10 m: ${sight.data.seen} of ${sight.data.total} hexes seen`);
    a.send({ t: 'ruler', a: [own.col, own.row], b: [own.col + 12, own.row - 8], mode: 0, eye: 3 });
    const ruler = (await a.waitFor((m) => m.t === 'ruler')) as { data: { km?: number; routes?: { min?: number }[]; profile?: { km: number[] } } };
    check((ruler.data.km ?? 0) > 5 && ruler.data.routes?.length === 3 && (ruler.data.profile?.km.length ?? 0) > 5, `ruler: ${ruler.data.km?.toFixed(1)} km, tracked ${ruler.data.routes?.[0].min} min`);
    a.send({ t: 'hexinfo', col: own.col, row: own.row });
    const hex = (await a.waitFor((m) => m.t === 'hexinfo')) as { data: { gr?: string; terrain?: string } };
    check(!!hex.data.gr && !!hex.data.terrain, `hex: ${hex.data.terrain}, GR ${hex.data.gr}`);
    a.send({ t: 'mark', op: 1, i: 0, name: 'OBJ WOLF', xy: [own.col * 500, own.row * 433] });
    const mark = (await a.waitFor((m) => m.t === 'mark')) as { result: number };
    const marks = (await a.waitFor((m) => m.t === 'marks')) as { data: { marks: { name: string }[] } };
    check(mark.result >= 0 && marks.data.marks.some((m) => m.name === 'OBJ WOLF'), 'the company marks OBJ WOLF on the map');
    b.send({ t: 'mark', op: 4, i: 0 });
    const bmark = (await b.waitFor((m) => m.t === 'mark')) as { result: number };
    b.send({ t: 'marks' });
    const bmarks = (await b.waitFor((m) => m.t === 'marks')) as { data: { marks: unknown[] } };
    check(bmark.result === -2 && bmarks.data.marks.length === 0, "the opposing force neither clears nor sees the company's markings");
  }

  // The real-time clock: 5 game minutes per real second.
  const before = (await a.currentView()).time;
  a.send({ t: 'speed', index: 2 });
  const clockMsg = (await b.waitFor((m) => m.t === 'clock' && m.by !== 'server')) as { speed: number; by: string };
  check(clockMsg.speed === 2 && clockMsg.by === 'Anna', 'the other player is told who changed the speed');
  const wallStart = Date.now();
  await sleep(4000);
  const after = (await a.freshView()).time;
  const expected = ((Date.now() - wallStart) / 1000) * 5;
  check(Math.abs(after - before - expected) <= 4, `clock kept real time: ${after - before} game minutes in ${((Date.now() - wallStart) / 1000).toFixed(1)} s (expected ~${expected.toFixed(0)})`);

  // Faster until the order has arrived and the tank is under way.
  a.send({ t: 'speed', index: 4 });
  let moved = false;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const v = await a.freshView();
    const t = v.units.find((u) => u.id === tank.id)!;
    if (t.col !== tank.col || t.row !== tank.row) {
      moved = true;
      check(v.time - before >= order.delay, `the tank moved only after the delay (${v.time - before} min after the order)`);
      break;
    }
  }
  check(moved, 'the tank moves once the order arrives');
  a.send({ t: 'speed', index: 0 });

  // Leaving a seat hands it to the AI.
  b.ws.close();
  const left = (await a.waitFor((m) => m.t === 'notice' && m.text.includes('AI takes over'))) as { text: string };
  check(!!left, `seat left: "${left.text}"`);
  a.ws.close();
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill('SIGTERM');
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
