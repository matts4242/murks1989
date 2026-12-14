// One game: the simulation, its real-time clock and the players in its seats (MRK-46).
// Runs on the game server (players on WebSockets) or inside the page for the single-player
// alpha (MRK-50, one local player): a player is anything that can take a JSON text.
//
// The clock runs SPEEDS[speed] game minutes per real second. Any seated player may pause or
// change the speed (who may, is an open question on MRK-46); while the company is in contact
// it runs no faster than SPEEDS[CONTACT_CAP]. An empty seat is played by the simulation's AI:
// a human in the opposing-force seat switches the hostile AI off.

import { MurksSim, MoveMode } from './murks.ts';
import {
  CONTACT_CAP, SBX, SEAT_COUNT, SEAT_NAMES, SPEEDS,
  type ClientMessage, type SeatInfo, type ServerMessage,
} from './protocol.ts';

const LOOP_MS = 100;          // clock resolution
const VIEW_MS = 250;          // views go out at most this often
const TICK_BUDGET_MS = 60;    // simulation time allowed per loop; the clock slips if it runs over
const SEAT_SIDES = [0, 1];    // seat -> simulation side (SIDE_PLAYER, SIDE_HOSTILE)

// The way to one player: a WebSocket on the server, a function call in the page.
export interface Link {
  send(text: string): void;
  isOpen(): boolean;
}

export interface Player {
  link: Link;
  name: string;
  seat: number; // -1 until joined
}

export class Room {
  readonly players = new Set<Player>();
  private readonly seats: (Player | null)[] = new Array(SEAT_COUNT).fill(null);
  speed = 0;                 // start paused
  private carry = 0;         // fraction of a game minute owed to the clock
  private lastLoop = performance.now();
  private lastView = 0;
  private viewDirty = true;
  private eventSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  slipMs = 0;                // real time the simulation could not keep up with (for the log)

  constructor(readonly sim: MurksSim, readonly mapName: string, readonly scenario: string) {}

  start(): void {
    this.eventSeq = this.sim.events(0).next; // setup chatter is not news
    this.lastLoop = performance.now();
    this.timer = setInterval(() => {
      try {
        this.loop();
      } catch (e) {
        console.error('clock loop failed, game paused:', e);
        this.setSpeed(0, 'server');
      }
    }, LOOP_MS);
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  seatInfo(): SeatInfo[] {
    return this.seats.map((p, i) => ({ taken: p !== null, name: p ? p.name : SEAT_NAMES[i] }));
  }

  // ---- connections ------------------------------------------------------------------------

  connect(link: Link): Player {
    const p: Player = { link, name: 'Player', seat: -1 };
    this.players.add(p);
    this.send(p, { t: 'hello', seats: this.seatInfo(), map: this.mapName, scenario: this.scenario, version: 1 });
    return p;
  }

  disconnect(p: Player): void {
    this.players.delete(p);
    if (p.seat >= 0 && this.seats[p.seat] === p) {
      this.seats[p.seat] = null;
      if (SEAT_SIDES[p.seat] === 1) this.sim.setHostileAi(true);
      this.broadcast({ t: 'notice', text: `${p.name} left. The AI takes over ${SEAT_NAMES[p.seat]}.` });
      this.broadcast({ t: 'seats', seats: this.seatInfo() });
      if (this.seats.every((s) => s === null)) this.setSpeed(0, 'server'); // nobody watching
    }
  }

  handle(p: Player, msg: ClientMessage): void {
    switch (msg.t) {
      case 'join': return this.join(p, msg.seat, msg.name);
      case 'move': return this.orderMove(p, msg.unit, msg.col, msg.row, msg.mode);
      case 'hold': return this.orderHold(p, msg.unit);
      case 'follow': return this.orderFollow(p, msg.unit, msg.target);
      case 'cmd': return this.command(p, msg.units, msg.kind, msg.arg ?? 0);
      case 'info': return this.info(p, msg.unit);
      case 'company': return this.raw(p, 'company', this.sim.companyText(this.side(p)));
      case 'influence': return this.raw(p, 'influence', this.sim.influenceText(this.side(p)));
      case 'firestate': return this.raw(p, 'firestate', this.sim.fireStateText(this.side(p)));
      // Map tools (MRK-56). Terrain answers (layers, sight, ruler, hex) are the map's, for anyone
      // seated; routes are for one's own units, markings the company's.
      case 'plan': {
        if (p.seat < 0 || !Array.isArray(msg.wps)) return;
        const json = this.sim.planRouteText(this.side(p), msg.unit | 0, msg.wps.slice(0, 16));
        if (p.link.isOpen()) p.link.send(`{"t":"plan","seq":${msg.seq | 0},"unit":${msg.unit | 0},"data":${json}}`);
        return;
      }
      case 'route': {
        if (p.seat < 0 || !Array.isArray(msg.wps)) return;
        const wps = msg.wps.slice(0, 16);
        const delay = this.sim.orderRoute(this.side(p), msg.unit | 0, wps);
        this.viewDirty = true;
        return this.send(p, {
          t: 'order', unit: msg.unit | 0, delay, kind: 'route', legs: wps.length,
          error: delay === -2 ? 'Not your unit.' : delay < 0 ? 'That route can\'t be ordered.' : undefined,
        });
      }
      case 'planbox': return this.raw(p, 'planbox', this.sim.planBoxText(msg.mode | 0, msg.col | 0, msg.row | 0, Math.min(512, msg.w | 0), Math.min(512, msg.h | 0), msg.step | 0));
      case 'plankey':
        if (p.seat >= 0 && p.link.isOpen()) p.link.send(`{"t":"plankey","mode":${msg.mode | 0},"data":${this.sim.planKeyText(msg.mode | 0)}}`);
        return;
      case 'sight': return this.raw(p, 'sight', this.sim.viewshedText(msg.col | 0, msg.row | 0, Number(msg.eye) || 3));
      case 'ruler': {
        if (!Array.isArray(msg.a) || !Array.isArray(msg.b)) return;
        return this.raw(p, 'ruler', this.sim.rulerText(msg.a[0] | 0, msg.a[1] | 0, msg.b[0] | 0, msg.b[1] | 0, msg.mode | 0, Number(msg.eye) || 3));
      }
      case 'hexinfo': return this.raw(p, 'hexinfo', this.sim.hexInfoText(msg.col | 0, msg.row | 0));
      case 'marks': return this.raw(p, 'marks', this.sim.markingsText(this.side(p)));
      case 'grid': return this.raw(p, 'grid', this.sim.gridOriginText());
      case 'garage': {
        if (p.seat < 0) return;
        const r = this.sim.garage(this.side(p), msg.op | 0, msg.hid | 0, msg.kind | 0, (msg.unit ?? -1) | 0);
        this.viewDirty = true;
        return this.send(p, { t: 'garage', op: msg.op | 0, kind: msg.kind | 0, result: r.result, why: r.result === -2 ? 'Not yours.' : r.why });
      }
      case 'mark': {
        if (p.seat < 0) return;
        const xy = Array.isArray(msg.xy) ? msg.xy.slice(0, 128).map((v) => v | 0) : [];
        const result = this.sim.mark(this.side(p), msg.op | 0, msg.i | 0, String(msg.name ?? ''), xy);
        this.send(p, { t: 'mark', op: msg.op | 0, result });
        // Everyone at the company's seat sees the new markings.
        for (const q of this.players) if (q.seat >= 0 && this.side(q) === this.side(p)) this.raw(q, 'marks', this.sim.markingsText(this.side(q)));
        return;
      }
      // The sandbox (MRK-57): the company's seat only, and only in a sandbox (the simulation
      // checks both). Everyone at that seat gets the new state.
      case 'sbstate': return this.raw(p, 'sbstate', this.sim.sandboxStateText());
      case 'civinfo': return this.raw(p, 'civinfo', this.sim.civilianInfoText(this.side(p), msg.id | 0));
      case 'sandbox': {
        if (p.seat < 0) return;
        const r = this.sim.sandbox(this.side(p), msg.op | 0, (msg.a ?? 0) | 0, (msg.b ?? 0) | 0, (msg.c ?? 0) | 0, (msg.d ?? 0) | 0);
        const op = msg.op | 0;
        this.send(p, { t: 'sandbox', op, a: (msg.a ?? 0) | 0, b: (msg.b ?? 0) | 0, result: r.result, why: r.result < 0 ? r.text : '', name: (op === SBX.Place || op === SBX.PlaceCivilian) && r.result >= 0 ? r.text : undefined });
        if (r.result >= 0) {
          this.viewDirty = true;
          for (const q of this.players) if (q.seat >= 0 && this.side(q) === this.side(p)) this.raw(q, 'sbstate', this.sim.sandboxStateText());
        }
        return;
      }
      case 'ccmd': {
        if (p.seat < 0) return;
        const r = this.sim.companyCmd(this.side(p), msg.kind | 0, msg.a | 0, (msg.b ?? 0) | 0);
        this.viewDirty = true;
        return this.send(p, { t: 'ccmd', kind: msg.kind | 0, a: msg.a | 0, b: (msg.b ?? 0) | 0, result: r.result, why: r.result === -2 ? 'Not yours.' : r.why });
      }
      case 'fire': {
        if (p.seat < 0) return;
        const r = this.sim.fire(this.side(p), msg.kind | 0, msg.a | 0, (msg.col ?? 0) | 0, (msg.row ?? 0) | 0);
        this.viewDirty = true;
        return this.send(p, { t: 'fire', kind: msg.kind | 0, a: msg.a | 0, result: r.result, why: r.result === -2 ? 'Not yours.' : r.why });
      }
      case 'fireplan': {
        if (p.seat < 0 || !Array.isArray(msg.targets)) return;
        const targets = msg.targets.slice(0, 16).map((t) => [t[0] | 0, t[1] | 0] as [number, number]);
        const r = this.sim.firePlan(this.side(p), String(msg.name ?? 'Plan'), msg.pool | 0, targets, msg.cycles | 0, Number(msg.at) || -1);
        return this.send(p, { t: 'fireplan', result: r.result, why: r.result === -2 ? 'Not yours.' : r.why });
      }
      case 'speed':
        if (p.seat < 0) return this.send(p, { t: 'error', text: 'Take a seat first.' });
        return this.setSpeed(msg.index, p.name);
    }
  }

  private join(p: Player, seat: number, name: string): void {
    if (p.seat >= 0) return this.send(p, { t: 'error', text: 'Already seated.' });
    if (!(seat >= 0 && seat < SEAT_COUNT)) return this.send(p, { t: 'error', text: 'No such seat.' });
    if (this.seats[seat]) return this.send(p, { t: 'error', text: `${SEAT_NAMES[seat]} is taken.` });
    p.name = (name || 'Player').replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 24) || 'Player';
    p.seat = seat;
    this.seats[seat] = p;
    if (SEAT_SIDES[seat] === 1) this.sim.setHostileAi(false);
    this.send(p, { t: 'welcome', seat, side: SEAT_SIDES[seat], map: this.mapName, speeds: SPEEDS });
    this.broadcast({ t: 'seats', seats: this.seatInfo() });
    this.broadcast({ t: 'notice', text: `${p.name} took ${SEAT_NAMES[seat]}.` });
    this.send(p, this.clockMessage('server'));
    this.sendView(p);
  }

  private orderMove(p: Player, unit: number, col: number, row: number, mode: number): void {
    if (p.seat < 0) return;
    const m = mode === MoveMode.Careful || mode === MoveMode.Assault || mode === MoveMode.Road ? mode : MoveMode.Hasty;
    const delay = this.sim.orderMove(SEAT_SIDES[p.seat], unit | 0, col | 0, row | 0, m);
    this.send(p, {
      t: 'order', unit, delay, kind: 'move',
      error: delay === -2 ? 'Not your unit.' : delay < 0 ? 'No route there.' : undefined,
    });
    this.viewDirty = true;
  }

  private orderFollow(p: Player, unit: number, target: number): void {
    if (p.seat < 0) return;
    const delay = this.sim.orderFollow(SEAT_SIDES[p.seat], unit | 0, target | 0);
    this.send(p, {
      t: 'order', unit, delay, kind: 'follow', target,
      error: delay === -2 ? 'Not your unit.' : delay < 0 ? 'It is already in that team.' : undefined,
    });
    this.viewDirty = true;
  }

  // The other orders (MRK-52), to each unit given. One reply: how many took it, the range of
  // delays, and the units that could not, with why.
  private command(p: Player, units: number[], kind: number, arg: number): void {
    if (p.seat < 0 || !Array.isArray(units)) return;
    let lo = Infinity, hi = -Infinity, count = 0;
    const failed: { unit: number; why: string }[] = [];
    for (const id of units.slice(0, 64)) {
      const r = this.sim.command(SEAT_SIDES[p.seat], id | 0, kind | 0, arg | 0);
      if (r.delay >= 0) {
        count++;
        lo = Math.min(lo, r.delay);
        hi = Math.max(hi, r.delay);
      } else {
        failed.push({ unit: id, why: r.delay === -2 ? 'Not your unit.' : r.why });
      }
    }
    this.send(p, { t: 'cmd', kind, arg, count, lo: count ? lo : -1, hi: count ? hi : -1, failed });
    this.viewDirty = true;
  }

  private side(p: Player): number {
    return p.seat >= 0 ? SEAT_SIDES[p.seat] : -1;
  }

  // An answer that is already JSON (company, influence, fire state), wrapped without parsing.
  private raw(p: Player, t: string, json: string): void {
    if (p.seat >= 0 && p.link.isOpen()) p.link.send(`{"t":"${t}","data":${json}}`);
  }

  private info(p: Player, unit: number): void {
    if (p.seat < 0) return;
    const text = this.sim.unitInfoText(SEAT_SIDES[p.seat], unit | 0);
    if (p.link.isOpen()) p.link.send(`{"t":"info","unit":${unit | 0},"info":${text}}`);
  }

  private orderHold(p: Player, unit: number): void {
    if (p.seat < 0) return;
    const delay = this.sim.orderHold(SEAT_SIDES[p.seat], unit | 0);
    this.send(p, { t: 'order', unit, delay, kind: 'hold', error: delay < 0 ? 'Not possible.' : undefined });
    this.viewDirty = true;
  }

  // ---- clock ------------------------------------------------------------------------------

  private capped(): boolean {
    return this.speed > CONTACT_CAP && this.sim.inContact();
  }
  pace(): number {
    return SPEEDS[this.capped() ? CONTACT_CAP : this.speed];
  }
  private clockMessage(by: string): ServerMessage {
    return { t: 'clock', speed: this.speed, pace: this.pace(), capped: this.capped(), by };
  }

  setSpeed(index: number, by: string): void {
    const i = Math.max(0, Math.min(SPEEDS.length - 1, index | 0));
    if (i === this.speed) return;
    this.speed = i;
    this.carry = 0;
    this.broadcast(this.clockMessage(by));
    this.viewDirty = true;
  }

  private loop(): void {
    const now = performance.now();
    const dt = (now - this.lastLoop) / 1000;
    this.lastLoop = now;
    if (this.speed > 0) {
      this.carry += this.pace() * dt;
      let due = Math.floor(this.carry);
      const start = performance.now();
      while (due > 0 && performance.now() - start < TICK_BUDGET_MS) {
        this.sim.tick(1);
        this.carry -= 1;
        due -= 1;
        this.viewDirty = true;
      }
      if (due > 0) {
        // Could not keep up: drop what is owed instead of running ever further behind.
        this.slipMs += (due / this.pace()) * 1000;
        this.carry -= due;
      }
      this.flushEvents();
    }
    if (this.viewDirty && now - this.lastView >= VIEW_MS) {
      this.lastView = now;
      this.viewDirty = false;
      for (const p of this.players) if (p.seat >= 0) this.sendView(p);
    }
  }

  // The company's reports (per-side reports are MRK-47).
  private flushEvents(): void {
    const batch = this.sim.events(this.eventSeq);
    this.eventSeq = batch.next;
    if (batch.events.length === 0) return;
    const company = this.seats[0];
    if (company) this.send(company, { t: 'events', events: batch.events });
  }

  private sendView(p: Player): void {
    const side = SEAT_SIDES[p.seat];
    // The view is already JSON: wrap it without parsing it again.
    const head = `{"t":"view","speed":${this.speed},"pace":${this.pace()},"capped":${this.capped()},"view":`;
    if (p.link.isOpen()) p.link.send(head + this.sim.viewText(side) + '}');
  }

  // ---- sending ----------------------------------------------------------------------------

  send(p: Player, msg: ServerMessage): void {
    if (p.link.isOpen()) p.link.send(JSON.stringify(msg));
  }
  broadcast(msg: ServerMessage): void {
    const text = JSON.stringify(msg);
    for (const p of this.players) if (p.link.isOpen()) p.link.send(text);
  }
}
