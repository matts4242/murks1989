// The single-player alpha (MRK-50): the whole game in the page. The simulation runs here in
// WebAssembly and the same game room as on the server keeps its clock; the page talks to it
// with the same messages it would send a server. The computer plays the opposing force.

import { Scenario } from '../../shared/murks.ts';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { Room } from '../../shared/room.ts';
import { loadMapInto, loadSim, type LoadedMap, type Status } from './mapdata.ts';

// The map: the .murkz, or the same as base64 JSON where the host serves only known file types.
export const MAP_FILES = ['poland_1989.murkz', 'poland_1989.map.json'];
export const HOSTILE_BANDS = 24; // as in the Godot game

export interface LocalGame {
  map: LoadedMap;
  room: Room;
  send(msg: ClientMessage): void;
}

export async function startLocal(onMessage: (m: ServerMessage) => void, status: Status): Promise<LocalGame> {
  // Relative paths: the alpha is a folder of static files that can live anywhere.
  // The version keeps an installed app's cache from serving an older simulation or map.
  const v = __FILES_V__ ? `?v=${__FILES_V__}` : '';
  const sim = await loadSim(`murks.wasm${v}`, status);
  let map: LoadedMap | null = null;
  for (const file of MAP_FILES) {
    try {
      map = await loadMapInto(sim, file.endsWith('.murkz') ? file + v : file, status);
      break;
    } catch (err) {
      if (file === MAP_FILES[MAP_FILES.length - 1]) throw err;
    }
  }
  status('Setting up the contract');
  sim.setup(Scenario.Contract, HOSTILE_BANDS);
  const room = new Room(sim, map!.info.name, 'contract');
  room.start();
  // Messages arrive a moment later, as they would from a server, never inside the caller.
  const player = room.connect({
    send: (text) => queueMicrotask(() => onMessage(JSON.parse(text) as ServerMessage)),
    isOpen: () => true,
  });
  return { map: map!, room, send: (msg) => room.handle(player, msg) };
}
