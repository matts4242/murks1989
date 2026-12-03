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
