// The single-player alpha (MRK-50): the whole game in the page. The simulation runs here in
// WebAssembly and the same game room as on the server keeps its clock; the page talks to it
// with the same messages it would send a server. The computer plays the opposing force.

import { Scenario } from '../../shared/murks.ts';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { Room } from '../../shared/room.ts';
import { loadMapInto, loadSim, type LoadedMap, type Status } from './mapdata.ts';

export const MAP_FILE = 'poland_1989.map.json'; // the .murkz as base64 JSON (see mapdata.ts)
export const HOSTILE_BANDS = 24; // as in the Godot game

export interface LocalGame {
  map: LoadedMap;
  room: Room;
  send(msg: ClientMessage): void;
}

export async function startLocal(onMessage: (m: ServerMessage) => void, status: Status): Promise<LocalGame> {
  // Relative paths: the alpha is a folder of static files that can live anywhere.
  const sim = await loadSim('murks.wasm', status);
  const map = await loadMapInto(sim, MAP_FILE, status);
  status('Setting up the contract');
  sim.setup(Scenario.Contract, HOSTILE_BANDS);
  const room = new Room(sim, MAP_FILE, 'contract');
  room.start();
  // Messages arrive a moment later, as they would from a server, never inside the caller.
  const player = room.connect({
    send: (text) => queueMicrotask(() => onMessage(JSON.parse(text) as ServerMessage)),
    isOpen: () => true,
  });
  return { map, room, send: (msg) => room.handle(player, msg) };
}
