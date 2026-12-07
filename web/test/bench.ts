// Speed of the simulation in WebAssembly on the real map: setup, ticks, view size.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { MurksSim, Scenario, murkzStream } from '../shared/murks.ts';

const t0 = performance.now();
const sim = await MurksSim.create(await WebAssembly.compile(readFileSync('server/murks.wasm')));
const { zlib } = murkzStream(new Uint8Array(readFileSync('../game/data/poland_1989.murkz')));
console.log('load', sim.loadMap(new Uint8Array(inflateSync(zlib))), Math.round(performance.now() - t0), 'ms');
const t1 = performance.now();
sim.setup(Scenario.Contract, 24);
console.log('setup', Math.round(performance.now() - t1), 'ms');
const v = sim.view(0);
console.log('company sees', v.units.filter(u => u.own).length, 'own,', v.units.filter(u => !u.own).length, 'others; view', sim.viewText(0).length, 'bytes; hostile view', sim.viewText(1).length);
for (const block of [60, 600]) {
  const t = performance.now();
  sim.tick(block);
  console.log(`${block} ticks: ${((performance.now() - t) / block).toFixed(2)} ms/tick, clock ${sim.view(0).clock}`);
}
console.log('events', sim.events(0).events.slice(-3).map(e => e.clock + ' ' + e.text));
