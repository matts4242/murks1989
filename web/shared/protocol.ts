// Messages between the game server and the browser (WebSocket, JSON text frames).
// The server is the only one running the simulation: a browser gets its own side's units and
// the enemy units its side can see (fog of war is applied in core/wasm/murks_api.cpp).

export const PROTOCOL_VERSION = 1;

// Game minutes per real second; index 0 is paused. The same steps as the Godot game.
export const SPEEDS = [0, 1, 5, 30, 120];
// While the company is in contact the clock runs no faster than this step (Godot: CONTACT_CAP).
export const CONTACT_CAP = 2;

export const SEAT_NAMES = ['Company Murks', 'Opposing force'];
export const SEAT_COUNT = 2;

export const UNIT_TYPE_NAMES = ['HQ', 'Tank', 'Mech', 'Infantry', 'Recon', 'Artillery', 'Supply', 'Engineer'];
export const ORDER_NAMES = ['Holding', 'Moving', 'Falling back', 'Regrouping', 'Resting', 'Dismounting', 'Mounting', 'Rejoining'];
export const MODE_NAMES = ['Move', 'Road march', 'Careful', 'Assault'];

export interface MapInfo {
  name: string;
  cols: number;
  rows: number;
  chunks_x: number;
  chunks_y: number;
  towns: { name: string; col: number; row: number; pop: number; radius: number }[];
}

export interface UnitView {
  id: number;
  side: number;
  type: number;
  col: number;
  row: number;
  ghost?: boolean;      // last known position only
  seen_min?: number;    // ghosts: minutes since last seen
  name?: string;
  moving?: boolean;
  firing?: boolean;
  hit?: boolean;
  own?: boolean;
  equipment?: string;
  formation?: number;
  strength?: number;
  morale?: number;
  fuel?: number;
  ammo?: number;
  elements?: number;
  elements_max?: number;
  order?: number;
  mode?: number;
  militia?: boolean;
  group?: number;
  leader?: boolean;     // leads its team
  follow?: boolean;     // keeps station in its team
  delay?: number;       // command delay for a new order now, minutes
  move_delay?: number;  // what a Move order would take to arrive now, minutes
  order_in?: number;    // an order on its way: minutes until it arrives
  order_col?: number;
  order_row?: number;
  dest_col?: number;
  dest_row?: number;
  path?: number[];      // rest of the present leg: col,row,col,row...
}

export interface View {
  side: number;
  time: number;
  clock: string;
  night: boolean;
  weather: number;
  visibility_m: number;
  outcome: number;
  outcome_text: string;
  units: UnitView[];
  teams: TeamView[];
  formations: { index: number; name: string }[];
}

// One of the side's teams: a leader and the platoons keeping station on it.
export interface TeamView { id: number; name: string; color: number; leader: number; members: number[] }

export interface GameEvent {
  seq: number;
  time: number;
  clock: string;
  kind: number;
  unit: number;
  text: string;
  pause: boolean;
}
export interface EventBatch { next: number; events: GameEvent[] }

export interface SeatInfo { taken: boolean; name: string }

// Browser -> server
export type ClientMessage =
  | { t: 'join'; seat: number; name: string; version: number }
  | { t: 'move'; unit: number; col: number; row: number; mode: number }
  | { t: 'hold'; unit: number }
  | { t: 'follow'; unit: number; target: number }
  | { t: 'speed'; index: number };

// Server -> browser
export type ServerMessage =
  | { t: 'hello'; seats: SeatInfo[]; map: string; scenario: string; version: number }
  | { t: 'welcome'; seat: number; side: number; map: string; speeds: number[] }
  | { t: 'seats'; seats: SeatInfo[] }
  | { t: 'clock'; speed: number; pace: number; capped: boolean; by: string }
  | { t: 'view'; view: View; speed: number; pace: number; capped: boolean }
  | { t: 'events'; events: GameEvent[] }
  | { t: 'order'; unit: number; delay: number; kind?: 'move' | 'hold' | 'follow'; target?: number; error?: string }
  | { t: 'notice'; text: string }
  | { t: 'error'; text: string };
