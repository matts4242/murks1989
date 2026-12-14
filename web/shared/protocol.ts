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
  scenario?: number;     // 0 contract, 1 three-way, 2 sphere of influence
  sandbox?: boolean;     // the sandbox tools are on (MRK-57): no victory or defeat
  reveal?: boolean;      // the sandbox shows every hostile where it is (display only)
  objective?: Objective; // the company's side only
  units: UnitView[];
  civilians?: CivilianView[]; // the company's side: the civilians it sees (MRK-75)
  teams: TeamView[];
  formations: { index: number; name: string }[];
}

export interface Objective {
  own_effective: number; own_start: number;
  enemy?: string; enemy_effective?: number; enemy_start?: number;
  influence_km2?: number; held_km2?: number; watched_km2?: number; contested_km2?: number; points?: number;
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

// The other orders (MRK-52): mk_command kinds.
export const CMD = {
  FallBack: 1, Regroup: 2, Rest: 3, Dismount: 4, Mount: 5, Rejoin: 6, Reinforce: 7, Build: 8,
  Fire: 9, Break: 10, Standoff: 11, Pool: 12, Insist: 13,
} as const;
export const CMD_NAMES: Record<number, string> = {
  1: 'Fall back', 2: 'Regroup on the HQ', 3: 'Rest & resupply', 4: 'Dismount', 5: 'Mount up', 6: 'Rejoin team',
  7: 'Reinforcements requested', 8: 'Building', 9: 'Fire orders', 10: 'Break contact', 11: 'Stand-off', 12: 'Fire support pool',
  13: 'Insist',
};
export const ROES = [
  { name: 'At will', hint: 'engage anything in range and sight' },
  { name: 'Return fire', hint: 'only shoot back when fired on' },
  { name: 'Hold fire', hint: 'never fire; stays hidden' },
];
export const BREAKS = [
  { name: 'Heavy loss', hint: 'falls back below 30% strength or morale 25' },
  { name: 'Light loss', hint: 'falls back early: below 60% or morale 45' },
  { name: 'Never', hint: 'holds on until morale collapses' },
];
export const STANDOFFS = [
  { name: 'Company default', value: 255 }, { name: 'Fight', value: 0 }, { name: '1 km', value: 2 },
  { name: '2 km', value: 4 }, { name: '3 km', value: 6 }, { name: 'Weapon range', value: 254 },
];
export const HK_GARAGE = 4;
export const HK_DEPOT = 5;

// A unit's details (mk_unit_info): own units in full, others only as seen.
export interface UnitInfo {
  id: number; type: number; type_name: string; mobility: number; alive: boolean; own: boolean;
  seen?: boolean; seen_min?: number; location?: string;
  name?: string; formation?: string; equipment?: string; crew?: number; elements?: number; elements_max?: number;
  element_noun?: string; strength?: number; morale?: number; fuel?: number; ammo?: number; readiness?: number;
  suppression?: number; pinned?: boolean; engaged?: boolean; acquire_min?: number; cycle_min?: number;
  spot_km?: number; weapon_km?: number; gun?: string; gun_km?: number;
  order?: number; mode?: number; moving?: boolean; resting?: boolean; militia?: boolean; orderable?: boolean;
  delay?: number; order_in?: number;
  // The officer in command (every platoon has one): Insist overrides his judgement.
  officer?: string; temperament?: string; acting?: string; experience?: number; trust?: number;
  officer_alive?: boolean; officer_in?: number; insist?: boolean; officer_halt?: boolean; gone_to_ground?: boolean;
  can_insist?: boolean;
  roe?: number; brk?: number; standoff?: number; standoff_hexes?: number; fs_pool?: number;
  stance_in?: number; pending_roe?: number; pending_brk?: number; pending_standoff?: number;
  hq?: string; hq_km?: number; hq_zone_km?: number; in_zone?: boolean; radio_km?: number;
  team?: string; team_role?: string; team_shape?: string; team_spacing_km?: number;
  can_dismount?: boolean; can_mount?: boolean; squads_max?: number; squads_aboard?: number; squads_out?: number;
  squads_km?: number; carrier?: string; carrier_alive?: boolean; carrier_km?: number;
  squads_short?: number; replacements_pool?: number; at_trains?: boolean; vehicles_short?: number;
  reinf_count?: number; reinf_in?: number;
  engineer?: boolean; build_name?: string; build_left?: number; build_why?: string;
}

// ---- the sandbox (MRK-57) ----
// mk_sandbox ops. Place: a side (0 company, 1 hostile), b kind, c col, d row. Remove: a unit.
// Start: a day (14-20 April 1989), b hour. AI, Reveal: a 0 off, 1 on. Weather: a its kind.
// ---- civilians (MRK-34, MRK-75): traffic and services, not a side; they take no damage ----
export const CIV_KINDS = ['car', 'bus', 'tractor', 'lorry', 'police car', 'fire engine', 'ambulance'];
export const CIV_ABBR = ['CAR', 'BUS', 'TRC', 'LRY', 'POL', 'FIRE', 'AMB'];
export const CIV_STATES = ['driving', 'parked', 'pulled over', 'on its way to a scene', 'at a scene', 'going home'];
export const CIV_STATE = { Driving: 0, Parked: 1, PulledOver: 2, Responding: 3, AtScene: 4, Returning: 5 } as const;
// dir: the way it is heading on screen, degrees (0 east, 90 south), -1 when it has not moved.
export interface CivilianView { id: number; kind: number; col: number; row: number; state: number; dir: number }
export interface CivilianInfo { id?: number; kind?: number; name?: string; state?: string; home?: string; dest?: string; fleeing?: boolean; col?: number; row?: number }

export const SBX = { Place: 1, Remove: 2, Start: 3, Ai: 4, Weather: 5, Reveal: 6, PlaceCivilian: 7, RemoveCivilian: 8 } as const;
export interface SandboxKind { kind: number; label: string; own: string; hostile?: string }
export interface SandboxState {
  sandbox: boolean; clock_started: boolean; day: number; hour: number; hostile_ai: boolean; reveal: boolean;
  weather: number; weathers: string[]; kinds: SandboxKind[]; civ_kinds: string[];
}

// ---- the company (MRK-55) ----
export interface Levy { kind: number; name: string; hours: number; possible: boolean; amount: number; loyalty_cost: number }
export interface Place {
  id: number; name: string; kind: number; kind_name: string; col: number; row: number; radius: number; population: number;
  owner: number; own: boolean; built: boolean; militia?: number; militia_max: number; present: number; fighting: boolean;
  contested_min?: number; loyalty?: number; diesel_l?: number; ammo_t?: number; food_kg?: number; cash?: number; manpower?: number;
  cash_day?: number; food_day?: number; training?: boolean; training_progress?: number; can_train?: boolean; train_days?: number;
  engineer_squads?: number; engineer_hours?: number; can_train_engineers?: boolean; engineers_in?: number;
  can_levy?: boolean; levies?: Levy[]; trains_here?: boolean;
  seat?: { stage: number; name: string; next: { text: string; done: boolean }[]; cp_here: boolean };
  workshop?: Workshop;
}
// A field garage's work (MRK-73).
export interface GarageJob { index: number; kind: number; unit: number; unit_name: string; model: string; count: number; built: number; handed: number; minutes_left: number; minutes_each: number }
export interface GarageOption { kind: number; unit: number; unit_name: string; model: string; count: number; dm: number; men: number; hours: number; why: string }
export interface Workshop { jobs: GarageJob[]; options: GarageOption[]; replacements: number }
export const GARAGE = { MakeUp: 0, TankPlatoon: 1, MechPlatoon: 2 } as const;
export interface Route {
  id: number; active: boolean; suspended: boolean; source: number; dest: number; source_name: string; dest_name: string;
  src_col: number; src_row: number; dst_col: number; dst_row: number; km: number; trips: number;
  delivered_l: number; delivered_t: number; delivered_kg: number;
  convoy?: number; convoy_name?: string; state: string; trucks?: number; cargo_t?: number; capacity_t?: number; under_fire?: boolean; t_day?: number;
}
export interface Stores {
  cash: number; wage_day: number; days_cash: number; diesel_l: number; days_diesel: number; ammo_t: number; days_ammo: number;
  food_kg: number; days_food: number; personnel: number; replacements: number; trucks: number; trains: string; trains_col?: number; trains_row?: number;
}
export interface CompanyData { stores?: Stores; places?: Place[]; routes?: Route[] }
export interface InfluenceData { time?: number; col?: number; row?: number; w?: number; h?: number; mask?: string }
export const CCMD = { Training: 1, Engineers: 2, Levy: 3, Route: 4, CancelRoute: 5 } as const;
export const PLACE_KINDS = ['Town', 'Farm', 'Fuel depot', 'Ammo dump', 'Field garage', 'Supply depot'];

// ---- fire support (MRK-54) ----
export interface FireRequest {
  id: number; caller: number; caller_name: string; planned: boolean; pool: number; col: number; row: number; blind: boolean;
  gun: number; gun_name: string; cycles_left: number; danger_close: boolean; place: string; age_min: number; target_name: string; state: string;
}
export interface FirePlan { id: number; name: string; pool: number; cycles: number; at: number; fired_at: number; targets: number[] }
export interface FireState { requests: FireRequest[]; plans: FirePlan[]; guns: { id: number; name: string; pool: number; busy: boolean }[] }
export const FIRE = { Call: 1, Blind: 2, Cancel: 3, Prioritise: 4, FirePlan: 5, DeletePlan: 6 } as const;

// ---- map tools (MRK-56) ----
// A waypoint: col, row, move mode (MoveMode) for the leg ending here, halt minutes there.
export type Wp = [number, number, number, number];
export interface RoutePlan { legs?: { min: number; km: number }[]; min?: number; path?: number[]; delay?: number; adjust?: boolean; team?: boolean; why?: string }
export interface PlanBox { mode?: number; col?: number; row?: number; w?: number; h?: number; step?: number; palette?: string[]; idx?: string }
export interface PlanKeyData { name?: string; key?: { tint: string; label: string; note: string }[] }
export interface SightData { from_col?: number; from_row?: number; eye?: number; col?: number; row?: number; w?: number; h?: number; mask?: string; seen?: number; total?: number }
export interface Profile { km: number[]; ground: number[]; cover: number[]; terrain: number[]; block: number; eye: number; target: number; climb: number; descent: number; steepest: number }
export interface RulerData {
  km?: number; bearing?: number; gr_a?: string; gr_b?: string;
  routes?: { mobility: string; found: boolean; min?: number; km?: number; road_km?: number; path?: number[] }[];
  profile?: Profile;
}
export interface HexInfo {
  col?: number; row?: number; gr?: string; terrain?: string; terrain_kind?: number; elevation?: number; cover?: number;
  slope_pct?: number; slope_class?: number; slope_down?: string; going_tracked?: number; going_wheeled?: number; going_foot?: number;
  cover_vehicles?: number; cover_infantry?: number; conceals?: boolean; road?: boolean; major_road?: boolean; rail?: boolean;
  river?: boolean; bridge?: boolean; place?: string; settlement?: string; population?: number;
}
export interface Mark { i: number; kind: number; kind_name: string; name: string; pts: number[] }
export const MARK = { Objective: 0, PhaseLine: 1, Trp: 2, Note: 3, Nfa: 4 } as const;
export const MARK_NAMES = ['Objective', 'Phase line', 'Target reference point', 'Note', 'No-fire area'];
export const PLAN = { Off: 0, GoingTracked: 1, GoingWheeled: 2, GoingFoot: 3, Cover: 4, Slope: 5, Sight: 6, Influence: 7 } as const;
export const EYES: [number, string][] = [[2, '2 m on foot'], [3, '3 m vehicle'], [10, '10 m rooftop'], [30, '30 m mast']];

// Browser -> server
export type ClientMessage =
  | { t: 'join'; seat: number; name: string; version: number }
  | { t: 'move'; unit: number; col: number; row: number; mode: number }
  | { t: 'hold'; unit: number }
  | { t: 'follow'; unit: number; target: number }
  | { t: 'cmd'; units: number[]; kind: number; arg?: number }
  | { t: 'info'; unit: number }
  | { t: 'company' }
  | { t: 'ccmd'; kind: number; a: number; b?: number }
  | { t: 'influence' }
  | { t: 'fire'; kind: number; a: number; col?: number; row?: number }
  | { t: 'fireplan'; name: string; pool: number; targets: [number, number][]; cycles: number; at: number }
  | { t: 'firestate' }
  | { t: 'plan'; unit: number; wps: Wp[]; seq: number }
  | { t: 'route'; unit: number; wps: Wp[] }
  | { t: 'planbox'; mode: number; col: number; row: number; w: number; h: number; step: number }
  | { t: 'plankey'; mode: number }
  | { t: 'sight'; col: number; row: number; eye: number }
  | { t: 'ruler'; a: [number, number]; b: [number, number]; mode: number; eye: number }
  | { t: 'hexinfo'; col: number; row: number }
  | { t: 'marks' }
  | { t: 'grid' }
  | { t: 'garage'; op: number; hid: number; kind: number; unit?: number }
  | { t: 'mark'; op: number; i: number; name?: string; xy?: number[] }
  | { t: 'sandbox'; op: number; a?: number; b?: number; c?: number; d?: number }
  | { t: 'sbstate' }
  | { t: 'civinfo'; id: number }
  | { t: 'speed'; index: number };

// Server -> browser
export type ServerMessage =
  | { t: 'hello'; seats: SeatInfo[]; map: string; scenario: string; version: number }
  | { t: 'welcome'; seat: number; side: number; map: string; speeds: number[] }
  | { t: 'seats'; seats: SeatInfo[] }
  | { t: 'clock'; speed: number; pace: number; capped: boolean; by: string }
  | { t: 'view'; view: View; speed: number; pace: number; capped: boolean }
  | { t: 'events'; events: GameEvent[] }
  | { t: 'order'; unit: number; delay: number; kind?: 'move' | 'hold' | 'follow' | 'route'; target?: number; error?: string; legs?: number }
  | { t: 'cmd'; kind: number; arg: number; count: number; lo: number; hi: number; failed: { unit: number; why: string }[] }
  | { t: 'info'; unit: number; info: UnitInfo }
  | { t: 'company'; data: CompanyData }
  | { t: 'ccmd'; kind: number; a: number; b: number; result: number; why: string }
  | { t: 'influence'; data: InfluenceData }
  | { t: 'fire'; kind: number; a: number; result: number; why: string }
  | { t: 'fireplan'; result: number; why: string }
  | { t: 'firestate'; data: FireState }
  | { t: 'plan'; seq: number; unit: number; data: RoutePlan }
  | { t: 'planbox'; data: PlanBox }
  | { t: 'plankey'; mode: number; data: PlanKeyData }
  | { t: 'sight'; data: SightData }
  | { t: 'ruler'; data: RulerData }
  | { t: 'hexinfo'; data: HexInfo }
  | { t: 'marks'; data: { marks: Mark[] } }
  | { t: 'grid'; data: { e0: number; n0: number } }
  | { t: 'garage'; op: number; kind: number; result: number; why: string }
  | { t: 'mark'; op: number; result: number }
  | { t: 'sandbox'; op: number; a: number; b: number; result: number; why: string; name?: string } // name: a placed unit's
  | { t: 'sbstate'; data: SandboxState }
  | { t: 'civinfo'; data: CivilianInfo }
  | { t: 'notice'; text: string }
  | { t: 'error'; text: string };
