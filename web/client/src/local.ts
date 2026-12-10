// The single-player alpha (MRK-50): the whole game in the page. The simulation runs here in
// WebAssembly and the same game room as on the server keeps its clock; the page talks to it
// with the same messages it would send a server. The computer plays the opposing force.
// prepareLocal loads the simulation and the map; begin() then sets up a scenario, or carries
// on from a saved game (MRK-53).

import { MurksSim, Scenario } from '../../shared/murks.ts';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.ts';
import { Room } from '../../shared/room.ts';
import { loadMapInto, loadSim, type LoadedMap, type Status } from './mapdata.ts';

// The map: the .murkz, or the same as base64 JSON where the host serves only known file types.
export const MAP_FILES = ['poland_1989.murkz', 'poland_1989.map.json'];
export const HOSTILE_BANDS = 24; // as in the Godot game

export type ScenarioName = 'contract' | 'influence' | 'sandbox';
// The sandbox is the contract with the sandbox tools on top (as in the Godot game, MRK-31).
const KINDS: Record<ScenarioName, Scenario> = { contract: Scenario.Contract, influence: Scenario.Test, sandbox: Scenario.Contract };

export interface LocalGame {
  map: LoadedMap;
  sim: MurksSim;
  room: Room | null;
  scenario: ScenarioName;
  send(msg: ClientMessage): void;
  // Sets up the scenario (or loads `save` on top of it) and joins the company's seat. False
  // when the saved game could not be read (it came from another build).
  begin(scenario: ScenarioName, save?: Uint8Array): boolean;
}

export async function prepareLocal(onMessage: (m: ServerMessage) => void, status: Status): Promise<LocalGame> {
  // Relative paths: the alpha is a folder of static files that can live anywhere. The version
  // keeps an installed app's cache from serving an older simulation or map.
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
  const game: LocalGame = {
    map: map!,
    sim,
    room: null,
    scenario: 'contract',
    send: () => {},
    begin(scenario, save) {
      const setup = () => {
        sim.setup(KINDS[scenario], KINDS[scenario] === Scenario.Contract ? HOSTILE_BANDS : 0);
        if (scenario === 'sandbox') sim.setSandbox(true);
      };
      setup();
      if (save && !sim.load(save)) {
        setup();
        return false;
      }
      game.scenario = scenario;
      const room = new Room(sim, map!.info.name, scenario);
      room.start();
      game.room = room;
      // Messages arrive a moment later, as they would from a server, never inside the caller.
      const player = room.connect({
        send: (text) => queueMicrotask(() => onMessage(JSON.parse(text) as ServerMessage)),
        isOpen: () => true,
      });
      game.send = (msg) => room.handle(player, msg);
      return true;
    },
  };
  return game;
}
