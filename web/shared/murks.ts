// The simulation (core/, compiled to murks.wasm by core/wasm/build.sh) behind a small class.
// Runs the same in Node (the server) and in the browser (the client reads the map with it).
// The module needs seven WASI calls; the few it uses are answered here, the rest refuse.

import type { MapInfo, View, EventBatch } from './protocol.ts';

interface Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  mk_alloc(n: number): number;
  mk_free(p: number): void;
  mk_text(): number;
  mk_text_len(): number;
  mk_load_map(p: number, n: number): number;
  mk_generate(seed: number, cx: number, cy: number): void;
  mk_setup(kind: number, extra: number): void;
  mk_set_hostile_ai(on: number): void;
  mk_set_sandbox(on: number): void;
  mk_sandbox(side: number, op: number, a: number, b: number, c: number, d: number): number;
  mk_sandbox_state(): number;
  mk_civilian_info(side: number, id: number): number;
  mk_tick(n: number): number;
  mk_time(): number;
  mk_in_contact(): number;
  mk_order_move(side: number, unit: number, col: number, row: number, mode: number): number;
  mk_order_hold(side: number, unit: number): number;
  mk_order_follow(side: number, unit: number, target: number): number;
  mk_command(side: number, unit: number, kind: number, arg: number): number;
  mk_unit_info(side: number, unit: number): number;
  mk_company(side: number): number;
  mk_company_cmd(side: number, kind: number, a: number, b: number): number;
  mk_influence(side: number): number;
  mk_fire(side: number, kind: number, a: number, col: number, row: number): number;
  mk_fire_plan(side: number, name: number, pool: number, hexes: number, n: number, cycles: number, at: number): number;
  mk_fire_state(side: number): number;
  mk_plan_route(side: number, unit: number, wps: number, n: number): number;
  mk_order_route(side: number, unit: number, wps: number, n: number): number;
  mk_plan_box(mode: number, col: number, row: number, w: number, h: number, step: number): number;
  mk_plan_key(mode: number): number;
  mk_viewshed(col: number, row: number, eye: number): number;
  mk_ruler(ac: number, ar: number, bc: number, br: number, mode: number, eye: number): number;
  mk_hex_info(col: number, row: number): number;
  mk_markings(side: number): number;
  mk_grid_origin(): number;
  mk_garage(side: number, op: number, hid: number, kind: number, unit: number): number;
  mk_mark(side: number, op: number, kindOrI: number, name: number, xy: number, n: number): number;
  mk_map_info(): number;
  mk_hexes(): number;
  mk_hex_count(): number;
  mk_view(side: number): number;
  mk_events(since: number): number;
  mk_save(): number;
  mk_save_ptr(): number;
  mk_load(p: number, n: number): number;
}

export enum Scenario { Contract = 0, ThreeWay = 1, Test = 2 }
export enum MoveMode { Hasty = 0, Road = 1, Careful = 2, Assault = 3 }

const ERRNO_BADF = 8;

function wasiImports(getMemory: () => WebAssembly.Memory, log: (line: string) => void) {
  const decoder = new TextDecoder();
  let pending = '';
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  return {
    wasi_snapshot_preview1: {
      fd_write(fd: number, iovs: number, iovsLen: number, nwritten: number): number {
        const mem = getMemory();
        const dv = new DataView(mem.buffer);
        let total = 0;
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovs + i * 8, true);
          const len = dv.getUint32(iovs + i * 8 + 4, true);
          pending += decoder.decode(new Uint8Array(mem.buffer, ptr, len));
          total += len;
        }
        let nl: number;
        while ((nl = pending.indexOf('\n')) >= 0) {
          log((fd === 2 ? '[sim stderr] ' : '[sim] ') + pending.slice(0, nl));
          pending = pending.slice(nl + 1);
        }
        dv.setUint32(nwritten, total, true);
        return 0;
      },
      fd_close: () => 0,
      fd_seek: () => ERRNO_BADF,
      fd_prestat_get: () => ERRNO_BADF, // no preopened directories: the simulation opens no files
      fd_prestat_dir_name: () => ERRNO_BADF,
      clock_time_get(id: number, _precision: bigint, out: number): number {
        const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(now() * 1e6));
        new DataView(getMemory().buffer).setBigUint64(out, ns, true);
        return 0;
      },
      proc_exit(code: number): never {
        throw new Error(`simulation exited with code ${code}`);
      },
    },
  };
}

export class MurksSim {
  private readonly x: Exports;
  private readonly decoder = new TextDecoder();

  private constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as Exports;
    this.x._initialize();
  }

  // `module` from WebAssembly.compile, so a server can start many games from one compile.
  static async create(module: WebAssembly.Module, log: (line: string) => void = console.log): Promise<MurksSim> {
    let memory: WebAssembly.Memory | null = null;
    const instance = await WebAssembly.instantiate(module, wasiImports(() => memory!, log));
    memory = instance.exports.memory as WebAssembly.Memory;
    return new MurksSim(instance);
  }

  private text(len: number): string {
    return this.decoder.decode(new Uint8Array(this.x.memory.buffer, this.x.mk_text(), len));
  }
  private withBytes<T>(bytes: Uint8Array, fn: (p: number, n: number) => T): T {
    const p = this.x.mk_alloc(bytes.length);
    new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
    try {
      return fn(p, bytes.length);
    } finally {
      this.x.mk_free(p);
    }
  }

  // Raw MURKSMAP bytes (a .murkz is "MURKSZ01", a u64 size, then zlib: inflate it first).
  loadMap(raw: Uint8Array): boolean {
    return this.withBytes(raw, (p, n) => this.x.mk_load_map(p, n)) === 1;
  }
  generate(seed: number, chunksX: number, chunksY: number): void {
    this.x.mk_generate(seed >>> 0, chunksX, chunksY);
  }
  setup(kind: Scenario, extraHostileGroups: number): void {
    this.x.mk_setup(kind, extraHostileGroups);
  }
  setHostileAi(on: boolean): void {
    this.x.mk_set_hostile_ai(on ? 1 : 0);
  }
  // The sandbox (MRK-57): set after setup; its tools for the company's seat (ops in protocol.ts
  // SBX). The result (a placed unit's id, or 0), or -1 with a reason, or -2 (not a sandbox).
  // `text` is the reason, or the placed unit's name.
  setSandbox(on: boolean): void {
    this.x.mk_set_sandbox(on ? 1 : 0);
  }
  sandbox(side: number, op: number, a = 0, b = 0, c = 0, d = 0): { result: number; text: string } {
    const result = this.x.mk_sandbox(side, op | 0, a | 0, b | 0, c | 0, d | 0);
    return { result, text: this.text(this.x.mk_text_len()) };
  }
  sandboxStateText(): string {
    return this.text(this.x.mk_sandbox_state());
  }
  // A civilian the side sees (MRK-75), as JSON ({} when it does not see it).
  civilianInfoText(side: number, id: number): string {
    return this.text(this.x.mk_civilian_info(side, id));
  }
  tick(minutes: number): number {
    return this.x.mk_tick(minutes);
  }
  time(): number {
    return this.x.mk_time();
  }
  inContact(): boolean {
    return this.x.mk_in_contact() === 1;
  }
  // Delay in minutes; -1 not possible; -2 not that side's unit.
  orderMove(side: number, unit: number, col: number, row: number, mode: MoveMode): number {
    return this.x.mk_order_move(side, unit, col, row, mode);
  }
  orderHold(side: number, unit: number): number {
    return this.x.mk_order_hold(side, unit);
  }
  // Follow in formation: the unit (its team, if it leads one) joins the target's team.
  orderFollow(side: number, unit: number, target: number): number {
    return this.x.mk_order_follow(side, unit, target);
  }
  // Any other order (MRK-52; kinds in protocol.ts CMD). The delay, or -1 with a reason, or -2.
  command(side: number, unit: number, kind: number, arg = 0): { delay: number; why: string } {
    const delay = this.x.mk_command(side, unit, kind, arg | 0);
    return { delay, why: delay === -1 ? this.text(this.x.mk_text_len()) : '' };
  }
  unitInfoText(side: number, unit: number): string {
    return this.text(this.x.mk_unit_info(side, unit));
  }
  // The company (MRK-55): stores, places, routes as JSON text; its orders; the influence mask.
  companyText(side: number): string {
    return this.text(this.x.mk_company(side));
  }
  companyCmd(side: number, kind: number, a: number, b = 0): { result: number; why: string } {
    const result = this.x.mk_company_cmd(side, kind, a | 0, b | 0);
    return { result, why: result === -1 ? this.text(this.x.mk_text_len()) : '' };
  }
  influenceText(side: number): string {
    return this.text(this.x.mk_influence(side));
  }
  // Fire support (MRK-54).
  fire(side: number, kind: number, a: number, col = 0, row = 0): { result: number; why: string } {
    const result = this.x.mk_fire(side, kind, a | 0, col | 0, row | 0);
    return { result, why: result === -1 ? this.text(this.x.mk_text_len()) : '' };
  }
  firePlan(side: number, name: string, pool: number, targets: [number, number][], cycles: number, at: number): { result: number; why: string } {
    const nameBytes = new TextEncoder().encode(name.slice(0, 40) + '\0');
    const hexes = new Int32Array(targets.flat().slice(0, 32));
    const np = this.x.mk_alloc(nameBytes.length);
    const hp = this.x.mk_alloc(Math.max(4, hexes.byteLength));
    try {
      new Uint8Array(this.x.memory.buffer, np, nameBytes.length).set(nameBytes);
      new Uint8Array(this.x.memory.buffer, hp, hexes.byteLength).set(new Uint8Array(hexes.buffer));
      const result = this.x.mk_fire_plan(side, np, pool | 0, hp, Math.min(16, targets.length), cycles | 0, at);
      return { result, why: result === -1 ? this.text(this.x.mk_text_len()) : '' };
    } finally {
      this.x.mk_free(np);
      this.x.mk_free(hp);
    }
  }
  fireStateText(side: number): string {
    return this.text(this.x.mk_fire_state(side));
  }
  // Map tools (MRK-56). Waypoints: [col, row, mode, halt minutes] each.
  private withInts<T>(ints: number[], f: (ptr: number) => T): T {
    const a = new Int32Array(ints.length ? ints : [0]);
    const ptr = this.x.mk_alloc(a.byteLength);
    try {
      new Uint8Array(this.x.memory.buffer, ptr, a.byteLength).set(new Uint8Array(a.buffer));
      return f(ptr);
    } finally {
      this.x.mk_free(ptr);
    }
  }
  private withText<T>(text: string, f: (ptr: number) => T): T {
    const bytes = new TextEncoder().encode(text + '\0');
    const ptr = this.x.mk_alloc(bytes.length);
    try {
      new Uint8Array(this.x.memory.buffer, ptr, bytes.length).set(bytes);
      return f(ptr);
    } finally {
      this.x.mk_free(ptr);
    }
  }
  planRouteText(side: number, unit: number, wps: number[][]): string {
    const ws = wps.slice(0, 16);
    return this.withInts(ws.flatMap((w) => [w[0] | 0, w[1] | 0, w[2] | 0, w[3] | 0]), (p) => this.text(this.x.mk_plan_route(side, unit | 0, p, ws.length)));
  }
  orderRoute(side: number, unit: number, wps: number[][]): number {
    const ws = wps.slice(0, 16);
    return this.withInts(ws.flatMap((w) => [w[0] | 0, w[1] | 0, w[2] | 0, w[3] | 0]), (p) => this.x.mk_order_route(side, unit | 0, p, ws.length));
  }
  planBoxText(mode: number, col: number, row: number, w: number, h: number, step: number): string {
    return this.text(this.x.mk_plan_box(mode | 0, col | 0, row | 0, w | 0, h | 0, step | 0));
  }
  planKeyText(mode: number): string {
    return this.text(this.x.mk_plan_key(mode | 0));
  }
  viewshedText(col: number, row: number, eye: number): string {
    return this.text(this.x.mk_viewshed(col | 0, row | 0, eye));
  }
  rulerText(ac: number, ar: number, bc: number, br: number, mode: number, eye: number): string {
    return this.text(this.x.mk_ruler(ac | 0, ar | 0, bc | 0, br | 0, mode | 0, eye));
  }
  hexInfoText(col: number, row: number): string {
    return this.text(this.x.mk_hex_info(col | 0, row | 0));
  }
  // Field garages (MRK-73): op 1 order (kind 0 make up `unit`, 1 tank platoon, 2 mech platoon), 2 cancel job `kind`.
  garage(side: number, op: number, hid: number, kind: number, unit = -1): { result: number; why: string } {
    const result = this.x.mk_garage(side, op | 0, hid | 0, kind | 0, unit | 0);
    return { result, why: result === -1 ? this.text(this.x.mk_text_len()) : '' };
  }
  gridOriginText(): string {
    return this.text(this.x.mk_grid_origin());
  }
  markingsText(side: number): string {
    return this.text(this.x.mk_markings(side));
  }
  mark(side: number, op: number, kindOrI: number, name = '', xy: number[] = []): number {
    const pts = xy.slice(0, 128);
    return this.withText(name.slice(0, 80), (np) => this.withInts(pts, (p) => this.x.mk_mark(side, op | 0, kindOrI | 0, np, p, pts.length >> 1)));
  }
  mapInfo(): MapInfo {
    return JSON.parse(this.text(this.x.mk_map_info()));
  }
  // A copy of the map's hexes (8 bytes each, chunk-major).
  hexes(): Uint8Array {
    const n = this.x.mk_hex_count() * 8;
    return new Uint8Array(this.x.memory.buffer, this.x.mk_hexes(), n).slice();
  }
  viewText(side: number): string {
    return this.text(this.x.mk_view(side));
  }
  view(side: number): View {
    return JSON.parse(this.viewText(side));
  }
  events(since: number): EventBatch {
    return JSON.parse(this.text(this.x.mk_events(since)));
  }
  save(): Uint8Array {
    const n = this.x.mk_save();
    return new Uint8Array(this.x.memory.buffer, this.x.mk_save_ptr(), n).slice();
  }
  load(bytes: Uint8Array): boolean {
    return this.withBytes(bytes, (p, n) => this.x.mk_load(p, n)) === 1;
  }
}

// Splits a .murkz into its header size and the zlib stream (inflate the stream yourself:
// zlib.inflateSync on Node, DecompressionStream('deflate') in the browser).
export function murkzStream(file: Uint8Array): { size: number; zlib: Uint8Array } {
  const magic = new TextDecoder().decode(file.subarray(0, 8));
  if (magic !== 'MURKSZ01') throw new Error('not a .murkz map file');
  const size = Number(new DataView(file.buffer, file.byteOffset + 8, 8).getBigUint64(0, true));
  return { size, zlib: file.subarray(16) };
}
