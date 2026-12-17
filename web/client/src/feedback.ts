// Feedback foundation (work board card to be assigned): one pipeline from what happened in the
// game to what the player sees, hears and feels.
//
//   reports, order answers, views  ->  FeedbackManager  ->  presenters
//   (what the client already gets)     classification,      visual alerts (desktop.ts, mobile.ts),
//                                      severity, repeats,   map pulses (render.ts), sound
//                                      order, preferences   (FeedbackAudio), vibration (Haptics),
//                                                           the event history (Reports)
//
// Feedback never changes the simulation: it only reads what the client was told. Fog of war is
// kept because nothing here looks past that: reports are the company's own (the server sends
// them to the company's seat only), positions come from the side's view (an enemy only where it
// is seen, or a last known "?" position, which is marked stale), and no sound is ever made for an
// enemy the side has not been told about.
//
// This module has no DOM at load time so the tests (test/feedback.test.ts) run it under Node.

// ---- the event model ---------------------------------------------------------------------

export type Severity = 'critical' | 'urgent' | 'important' | 'routine' | 'info';
export type Category = 'combat' | 'logistics' | 'command' | 'recon' | 'personnel' | 'objective' | 'environment';
export type Confidence = 'confirmed' | 'suspected' | 'stale';
export interface Channels { visual: boolean; audio: boolean; haptic: boolean; report: boolean }

// Most severe first.
export const SEVERITIES: Severity[] = ['critical', 'urgent', 'important', 'routine', 'info'];
export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, urgent: 3, important: 2, routine: 1, info: 0 };
// Written out on every alert and history line, so no severity is told by colour alone.
export const SEVERITY_LABEL: Record<Severity, string> = { critical: 'Critical', urgent: 'Urgent', important: 'Important', routine: 'Routine', info: 'Info' };
export const CATEGORIES: Category[] = ['combat', 'logistics', 'command', 'recon', 'personnel', 'objective', 'environment'];
export const CATEGORY_LABEL: Record<Category, string> = {
  combat: 'Combat', logistics: 'Logistics', command: 'Command', recon: 'Recon', personnel: 'Personnel', objective: 'Objectives', environment: 'Weather',
};

export type FeedbackType =
  | 'hq-under-fire' | 'hq-destroyed' | 'own-destroyed' | 'officer-killed' | 'friendly-fire'
  | 'contact' | 'under-fire' | 'pinned' | 'retreat' | 'losses' | 'enemy-destroyed' | 'militia-lost'
  | 'supply-critical' | 'supply' | 'reinforcements'
  | 'order-sent' | 'order-ack' | 'order-done' | 'order-failed' | 'order-halted' | 'order-note' | 'arrived'
  | 'holding-lost' | 'holding' | 'command' | 'outcome' | 'weather' | 'notice' | 'info';

export interface Located { col: number; row: number }

export interface FeedbackEvent {
  id: number;
  type: FeedbackType;
  category: Category;
  severity: Severity;
  time: number;           // game minutes (-1: a notice from the interface, no game time)
  clock?: string;
  unit?: number;
  location?: Located;     // where it happened, as far as the side knows
  message: string;
  details?: string;
  channels: Channels;     // what it was presented on, after the preferences
  confidence?: Confidence;
  count: number;          // repeats folded into this one
  repeat: boolean;        // a repeat inside the cooldown: in the history, not alerted again
  at: number;             // real time it arrived, ms
  audio: AudioCue | null; // the cue played (or that would have been, with sound on)
  haptic: HapticCue | null;
  pulse: PulseKind | null;
}

// What the client gets for a report: GameEvent fields (protocol.ts) or a notice of its own.
export interface ReportLike { kind?: number; unit?: number; text: string; pause?: boolean; time?: number; clock?: string; notice?: boolean }

// What the side knows of a unit, from its view.
export interface KnownUnit { id: number; own?: boolean; type: number; col: number; row: number; ghost?: boolean; name?: string; order_in?: number; militia?: boolean }

// The rules' event kinds (core/include/murks/sim.hpp, EventKind).
export const EV = { Info: 0, Contact: 1, Order: 2, Arrived: 3, Destroyed: 4, Retreat: 5, Supply: 6, UnderFire: 7, Holding: 8 } as const;
const HQ = 0;

// ---- classification ----------------------------------------------------------------------

export interface Classified { type: FeedbackType; category: Category; severity: Severity }

// What a report is and how much it matters. `own(id)`: whether the unit is (or was) one of the
// side's own; `unit(id)`: what the side knows of it now.
export function classify(r: ReportLike, own: (id: number) => boolean, unit: (id: number) => KnownUnit | undefined): Classified {
  const t = r.text;
  const id = r.unit ?? -1;
  const u = id >= 0 ? unit(id) : undefined;
  const mine = id >= 0 && own(id);
  const c = (type: FeedbackType, category: Category, severity: Severity): Classified => ({ type, category, severity });
  if (r.kind === undefined) {
    // The interface's own notices (an order sent, a request refused, the clock paused).
    if (/connection .*lost|could not be loaded/i.test(t)) return c('notice', 'command', 'urgent');
    if (/\b(not possible|can't|cannot|could not|no route|not yours|refused)\b|^Nothing there|^Not a place/i.test(t)) return c('order-failed', 'command', 'urgent');
    return c('notice', 'command', 'routine');
  }
  switch (r.kind) {
    case EV.Destroyed:
      if (/\bis killed\b/.test(t)) return c('officer-killed', 'personnel', 'critical');
      if (/^Friendly fire/.test(t)) return c('friendly-fire', 'combat', 'critical');
      if (/wiped out/.test(t)) return c('militia-lost', 'objective', 'urgent');
      if (mine || r.pause) {
        if (u?.type === HQ || /Orders will be slow/.test(t)) return c('hq-destroyed', 'command', 'critical');
        return c('own-destroyed', 'combat', 'critical');
      }
      return c('enemy-destroyed', 'combat', 'important');
    case EV.UnderFire:
      if (/pinned down/.test(t)) return c('pinned', 'combat', 'urgent');
      if (mine && u?.type === HQ) return c('hq-under-fire', 'combat', 'critical');
      return c('under-fire', 'combat', 'urgent');
    case EV.Contact:
      return c('contact', 'combat', 'urgent');
    case EV.Retreat:
      return c('retreat', 'combat', 'urgent');
    case EV.Supply:
      if (/\bout of (fuel|food|ammunition)|cannot pay|running low|critically|suspended|is lost|are lost|lost with\b/i.test(t)) return c('supply-critical', 'logistics', 'urgent');
      if (/reinforcement|replacements|new platoon|joins|joined/i.test(t)) return c('reinforcements', 'personnel', 'important');
      if (/deliver|unload|resuppl|arrived|handed|back with the trains|taken over the company trains/i.test(t)) return c('supply', 'logistics', 'important');
      return c('supply', 'logistics', r.pause ? 'important' : 'routine');
    case EV.Order:
      if (/\bhalts\b.*Insist/.test(t)) return c('order-halted', 'command', 'urgent');
      if (/\b(abandoned|can't|cannot|no route|not possible|refuse)/i.test(t)) return c('order-failed', 'command', 'urgent');
      return c('order-note', 'command', r.pause ? 'important' : 'routine');
    case EV.Arrived:
      return c('arrived', 'command', 'routine');
    case EV.Holding:
      if (/\b(lost|wrecked|broken up|stops|falls|taken by)\b/i.test(t)) return c('holding-lost', 'objective', r.pause ? 'urgent' : 'important');
      return c('holding', 'objective', r.pause ? 'important' : 'routine');
    default: // EV.Info
      if (/\bno route\b|can't mount|staying on foot/i.test(t)) return c('order-failed', 'command', 'urgent');
      if (/\b(squads?|men|crews?)\b.*\b(lost|killed|wounded)\b/i.test(t)) return c('losses', 'personnel', 'urgent');
      if (/\btakes command\b/.test(t)) return c('command', 'personnel', 'important');
      if (/\banswers to\b|resumes its route|moves on/.test(t)) return c('command', 'command', 'routine');
      if (/\b(weather|rain|fog|snow|mist|overcast|clearing|visibility)\b/i.test(t)) return c('weather', 'environment', 'info');
      // The end of the contract (World::check_outcome), and a formation broken on the way.
      if (/no longer combat effective|contract is fulfilled|holds the field/i.test(t)) return c('outcome', 'objective', 'critical');
      if (/ is broken\. /.test(t)) return c('info', 'objective', 'important');
      if (/^Sandbox/.test(t)) return c('info', 'recon', 'info');
      return c('info', 'recon', r.pause ? 'important' : 'info');
  }
}

// How sure the side is of where it happened.
export function confidenceOf(r: ReportLike, u: KnownUnit | undefined): Confidence | undefined {
  if (/\b(suspected|reported|probabl|possibl)/i.test(r.text)) return 'suspected';
  if (!u) return undefined;
  if (u.ghost) return 'stale';
  return 'confirmed';
}

// ---- preferences -------------------------------------------------------------------------

export type Intensity = 'all' | 'important' | 'critical';
export type VolumeKey = 'master' | 'ambience' | 'combat' | 'radio' | 'interface' | 'alerts';
export const VOLUME_KEYS: VolumeKey[] = ['master', 'ambience', 'combat', 'radio', 'interface', 'alerts'];
export const VOLUME_LABEL: Record<VolumeKey, string> = {
  master: 'Master', ambience: 'Ambience (radio hiss)', combat: 'Combat', radio: 'Radio', interface: 'Interface', alerts: 'Alerts',
};
export const INTENSITY_LABEL: Record<Intensity, string> = { all: 'Everything', important: 'Important and critical', critical: 'Critical only' };

export interface FeedbackPrefs {
  visual: boolean;          // alerts on screen and pulses on the map (the history always keeps everything)
  audio: boolean;
  haptic: boolean;
  mute: boolean;            // every sound off at once, keeping the volumes
  intensity: Intensity;
  reduceRepeats: boolean;   // the same thing again within the cooldown is kept, not alerted
  volume: Record<VolumeKey, number>; // 0-1
}

export function defaultPrefs(): FeedbackPrefs {
  return {
    visual: true, audio: true, haptic: true, mute: false, intensity: 'all', reduceRepeats: true,
    volume: { master: 0.7, ambience: 0.25, combat: 0.6, radio: 0.7, interface: 0.5, alerts: 0.8 },
  };
}

export interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void }
export const PREFS_KEY = 'murks1989.feedback.v1';

// Whatever the browser kept, checked field by field: a bad or old value falls back to the default.
export function loadPrefs(storage?: StorageLike | null): FeedbackPrefs {
  const p = defaultPrefs();
  let raw: unknown;
  try {
    const s = storage?.getItem(PREFS_KEY);
    raw = s ? JSON.parse(s) : undefined;
  } catch {
    raw = undefined;
  }
  if (!raw || typeof raw !== 'object') return p;
  const o = raw as Record<string, unknown>;
  for (const k of ['visual', 'audio', 'haptic', 'mute', 'reduceRepeats'] as const) if (typeof o[k] === 'boolean') p[k] = o[k] as boolean;
  if (o.intensity === 'all' || o.intensity === 'important' || o.intensity === 'critical') p.intensity = o.intensity;
  const v = o.volume as Record<string, unknown> | undefined;
  if (v && typeof v === 'object') {
    for (const k of VOLUME_KEYS) if (typeof v[k] === 'number' && Number.isFinite(v[k])) p.volume[k] = Math.max(0, Math.min(1, v[k] as number));
  }
  return p;
}

export function savePrefs(storage: StorageLike | null | undefined, p: FeedbackPrefs): boolean {
  try {
    storage?.setItem(PREFS_KEY, JSON.stringify(p));
    return !!storage;
  } catch {
    return false; // private mode or full: the settings last for this visit
  }
}

// The lowest severity that is alerted at an intensity (the history keeps everything).
export function threshold(i: Intensity): number {
  return i === 'critical' ? SEVERITY_RANK.critical : i === 'important' ? SEVERITY_RANK.important : SEVERITY_RANK.routine;
}

// ---- haptics -----------------------------------------------------------------------------

// A small vocabulary, in navigator.vibrate patterns (ms on, off, on...). Never the only channel:
// everything that vibrates is also on screen.
export type HapticCue = 'select' | 'order' | 'ack' | 'contact' | 'critical' | 'reject';
export const HAPTIC_PATTERNS: Record<HapticCue, number[]> = {
  select: [10],                       // light tap: a selection, a tap on the map in a pick
  order: [30],                        // medium: an order sent
  ack: [15, 70, 15],                  // double tap: the unit has the order
  contact: [45, 90, 45],              // double pulse: contact, under fire
  critical: [180, 80, 180, 80, 320],  // strong: an own unit lost, the HQ hit
  reject: [70],                       // short buzz: refused, failed
};

export class Haptics {
  constructor(private prefs: () => FeedbackPrefs, private vibrate: ((p: number[]) => boolean) | null = defaultVibrate()) {}
  supported(): boolean {
    return !!this.vibrate;
  }
  play(cue: HapticCue | null): boolean {
    if (!cue || !this.vibrate || !this.prefs().haptic) return false;
    try {
      return this.vibrate(HAPTIC_PATTERNS[cue]) !== false;
    } catch {
      return false;
    }
  }
}

function defaultVibrate(): ((p: number[]) => boolean) | null {
  const n = (globalThis as { navigator?: Navigator }).navigator;
  return n && typeof n.vibrate === 'function' ? (p) => n.vibrate(p) : null;
}

// ---- sound -------------------------------------------------------------------------------

// Period radio, kept quiet: tones through a narrow band-pass (a 1980s field set passes roughly
// 300-3000 Hz), short squelch bursts of filtered noise. All synthesised here, no sound files.
export type AudioCue = 'click' | 'order' | 'ack' | 'report' | 'contact' | 'critical' | 'reject' | 'combat';
export type AudioCategory = 'interface' | 'radio' | 'alerts' | 'combat';
export const CUE_CATEGORY: Record<AudioCue, AudioCategory> = {
  click: 'interface', reject: 'interface', order: 'radio', ack: 'radio', report: 'radio', contact: 'alerts', critical: 'alerts', combat: 'combat',
};

// The volume a cue plays at: 0 when sound is off or muted.
export function cueGain(p: FeedbackPrefs, cue: AudioCue): number {
  if (!p.audio || p.mute) return 0;
  return p.volume.master * p.volume[CUE_CATEGORY[cue]];
}

export class FeedbackAudio {
  private ctx: AudioContext | null = null;
  private failed = false;
  private noise: AudioBuffer | null = null;
  private hiss: { src: AudioBufferSourceNode; gain: GainNode } | null = null;
  private wantHiss = false;
  played = 0;  // cues actually played (tests)

  constructor(private prefs: () => FeedbackPrefs, private factory: () => AudioContext | null = defaultContext) {}

  // Browsers only allow sound after a gesture: the first tap or key makes the context.
  unlock(): void {
    const p = this.prefs();
    if (!p.audio || p.mute) return; // no context at all while sound is off
    if (!this.ctx && !this.failed) {
      try {
        this.ctx = this.factory();
      } catch {
        this.ctx = null;
      }
      if (!this.ctx) this.failed = true;
    }
    if (this.ctx?.state === 'suspended') void this.ctx.resume?.().catch(() => {});
    this.refresh();
  }

  available(): boolean {
    return !!this.ctx;
  }

  play(cue: AudioCue | null): boolean {
    if (!cue) return false;
    const gain = cueGain(this.prefs(), cue);
    if (gain <= 0 || !this.ctx) return false;
    try {
      this.synth(this.ctx, cue, gain);
      this.played++;
      return true;
    } catch {
      return false;
    }
  }

  // The radio hiss under everything while the clock runs (ambience volume).
  ambience(on: boolean): void {
    this.wantHiss = on;
    this.refresh();
  }

  // Volumes or switches changed: the hiss follows them.
  refresh(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const p = this.prefs();
    const level = !p.audio || p.mute || !this.wantHiss ? 0 : p.volume.master * p.volume.ambience * 0.035;
    try {
      if (level > 0 && !this.hiss) {
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer(ctx);
        src.loop = true;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 1400;
        bp.Q.value = 0.6;
        const gain = ctx.createGain();
        gain.gain.value = 0;
        src.connect(bp).connect(gain).connect(ctx.destination);
        src.start();
        this.hiss = { src, gain };
      }
      if (this.hiss) {
        this.hiss.gain.gain.setTargetAtTime(level, ctx.currentTime, 0.4);
        if (level === 0) {
          const h = this.hiss;
          this.hiss = null;
          h.src.stop(ctx.currentTime + 1.5);
        }
      }
    } catch {
      this.hiss = null;
    }
  }

  private noiseBuffer(ctx: AudioContext): AudioBuffer {
    if (this.noise) return this.noise;
    const n = Math.floor(ctx.sampleRate * 1.5);
    const b = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = b.getChannelData(0);
    let last = 0;
    for (let i = 0; i < n; i++) { // slightly reddened noise: less harsh than white
      last = 0.85 * last + 0.15 * (Math.random() * 2 - 1);
      d[i] = last * 2.2;
    }
    this.noise = b;
    return b;
  }

  // One cue: a chain of short tones and squelch bursts through the radio band.
  private synth(ctx: AudioContext, cue: AudioCue, vol: number): void {
    const t0 = ctx.currentTime + 0.01;
    const out = ctx.createBiquadFilter();
    out.type = 'bandpass';
    out.frequency.value = cue === 'combat' ? 180 : 1200;
    out.Q.value = cue === 'combat' ? 0.9 : 0.7;
    const master = ctx.createGain();
    master.gain.value = vol * 0.5;
    out.connect(master).connect(ctx.destination);
    const tone = (f: number, at: number, len: number, level = 0.5, type: OscillatorType = 'square') => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.setValueAtTime(f, t0 + at);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t0 + at);
      g.gain.linearRampToValueAtTime(level, t0 + at + 0.008);
      g.gain.setValueAtTime(level, t0 + at + len - 0.02);
      g.gain.linearRampToValueAtTime(0, t0 + at + len);
      o.connect(g).connect(out);
      o.start(t0 + at);
      o.stop(t0 + at + len + 0.02);
    };
    const squelch = (at: number, len: number, level = 0.35) => {
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuffer(ctx);
      const g = ctx.createGain();
      g.gain.setValueAtTime(level, t0 + at);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + at + len);
      s.connect(g).connect(out);
      s.start(t0 + at, Math.random());
      s.stop(t0 + at + len + 0.02);
    };
    switch (cue) {
      case 'click': tone(1800, 0, 0.025, 0.25); break;
      case 'reject': tone(220, 0, 0.09, 0.4); tone(180, 0.11, 0.12, 0.4); break;
      case 'order': squelch(0, 0.07); tone(1000, 0.08, 0.06, 0.3, 'sine'); break;
      case 'ack': squelch(0, 0.05, 0.25); tone(1300, 0.06, 0.05, 0.3, 'sine'); tone(1300, 0.15, 0.05, 0.3, 'sine'); squelch(0.22, 0.06, 0.2); break;
      case 'report': squelch(0, 0.09, 0.25); break;
      case 'contact': squelch(0, 0.06); tone(740, 0.07, 0.12, 0.45); tone(560, 0.21, 0.16, 0.45); break;
      case 'critical':
        squelch(0, 0.08, 0.4);
        for (let i = 0; i < 3; i++) { tone(880, 0.1 + i * 0.34, 0.14, 0.5); tone(660, 0.26 + i * 0.34, 0.14, 0.5); }
        squelch(1.12, 0.1, 0.3);
        break;
      case 'combat': squelch(0, 0.35, 0.6); break; // a distant crump, low and muffled
    }
  }
}

function defaultContext(): AudioContext | null {
  const g = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  const C = g.AudioContext ?? g.webkitAudioContext;
  return C ? new C() : null;
}

// ---- what each event is presented with ---------------------------------------------------

export type PulseKind = Severity | 'ack' | 'done' | 'fail';

export function audioCueFor(type: FeedbackType, severity: Severity): AudioCue | null {
  if (severity === 'critical') return 'critical';
  switch (type) {
    case 'contact': case 'under-fire': case 'pinned': case 'retreat': case 'losses': return 'contact';
    case 'order-failed': case 'order-halted': return 'reject';
    case 'order-ack': return 'ack';
    case 'order-sent': return 'order';
    case 'enemy-destroyed': return 'combat';
    default: return severity === 'urgent' || severity === 'important' ? 'report' : null;
  }
}

export function hapticCueFor(type: FeedbackType, severity: Severity): HapticCue | null {
  if (severity === 'critical') return 'critical';
  switch (type) {
    case 'contact': case 'under-fire': case 'pinned': case 'retreat': return 'contact';
    case 'order-failed': case 'order-halted': return 'reject';
    case 'order-ack': return 'ack';
    default: return null; // orders sent vibrate on the button press (interface), not here
  }
}

function pulseFor(type: FeedbackType, severity: Severity): PulseKind | null {
  if (type === 'order-ack') return 'ack';
  if (type === 'order-done') return 'done';
  if (type === 'order-failed' || type === 'order-halted') return 'fail';
  return SEVERITY_RANK[severity] >= SEVERITY_RANK.important ? severity : null;
}

const LIFECYCLE: FeedbackType[] = ['order-ack', 'order-done', 'order-failed', 'order-halted'];

// ---- order lifecycle ---------------------------------------------------------------------

// issued (sent from here) -> pending (on its way down the chain, the command delay) ->
// acknowledged (the unit has it) -> completed or failed.
export type OrderStage = 'pending' | 'acknowledged' | 'completed' | 'failed';
export interface OrderStatus { stage: OrderStage; at: number; why?: string; move: boolean }
export const ORDER_STAGE_LABEL: Record<OrderStage, string> = { pending: 'order on its way', acknowledged: 'order received', completed: 'order carried out', failed: 'order failed' };
const STAGE_SHOW_MS = 20000; // how long received / carried out / failed shows on the unit

// ---- the manager -------------------------------------------------------------------------

export interface FeedbackOptions { storage?: StorageLike | null; now?: () => number; cooldownMs?: number }
export interface HistoryFilter { category: Category | 'all'; min: Severity }

export class FeedbackManager {
  prefs: FeedbackPrefs;
  readonly history: FeedbackEvent[] = []; // newest first
  private listeners: ((e: FeedbackEvent) => void)[] = [];
  private seq = 0;
  private lastByKey = new Map<string, FeedbackEvent>();
  private lastAlertAt = new Map<string, number>(); // when each key last went out (not held back)
  private known = new Map<number, KnownUnit>(); // last view, and the own units ever seen
  private ownIds = new Set<number>();
  private inView = new Set<number>();
  private orders = new Map<number, OrderStatus>();
  private lastTime = -1;
  private lastClock = '';
  private readonly storage: StorageLike | null | undefined;
  private readonly now: () => number;
  readonly cooldownMs: number;
  static readonly HISTORY_MAX = 300;

  constructor(opts: FeedbackOptions = {}) {
    this.storage = opts.storage;
    this.now = opts.now ?? (() => Date.now());
    this.cooldownMs = opts.cooldownMs ?? 30000;
    this.prefs = loadPrefs(this.storage);
  }

  onEvent(fn: (e: FeedbackEvent) => void): void {
    this.listeners.push(fn);
  }

  setPrefs(patch: Partial<Omit<FeedbackPrefs, 'volume'>> & { volume?: Partial<Record<VolumeKey, number>> }): void {
    const { volume, ...rest } = patch;
    this.prefs = { ...this.prefs, ...rest, volume: { ...this.prefs.volume, ...(volume ?? {}) } };
    savePrefs(this.storage, this.prefs);
  }

  // ---- inputs ----

  // A new view: remember what the side knows of the units, and see orders reach them.
  observeView(view: { time: number; clock: string; units: KnownUnit[] }): FeedbackEvent[] {
    this.lastTime = view.time;
    this.lastClock = view.clock;
    const out: FeedbackEvent[] = [];
    this.inView.clear();
    for (const u of view.units) {
      if (this.inView.has(u.id)) continue;
      this.inView.add(u.id);
      const prev = this.known.get(u.id);
      this.known.set(u.id, { ...u });
      if (!u.own) continue;
      this.ownIds.add(u.id);
      const o = this.orders.get(u.id);
      if (u.order_in !== undefined) {
        // On its way down the chain (sent from here, or by the other player of the side).
        if (o?.stage !== 'pending') this.orders.set(u.id, { stage: 'pending', at: this.now(), move: o?.move ?? true });
        continue;
      }
      // The order reached the unit: it was on its way and no longer is. One we only just sent
      // and have not yet seen on its way gets a moment, in case this view left before it.
      const sentNow = o?.stage === 'pending' && prev?.order_in === undefined && this.now() - o.at < 1500;
      if (o?.stage === 'pending' && !sentNow) {
        this.orders.set(u.id, { stage: 'acknowledged', at: this.now(), move: o.move });
        out.push(this.emit({ type: 'order-ack', category: 'command', severity: 'routine', unit: u.id, message: `${u.name ?? 'Unit'}: order received.`, time: view.time, clock: view.clock }));
      }
    }
    // Units no longer in the view are kept (a destroyed unit's last position, a ghost's) for
    // locating reports about them; they are only what the side once knew, so they count as stale.
    return out;
  }

  // A report or a notice, classified and presented.
  report(r: ReportLike): FeedbackEvent {
    const cls = classify(r, (id) => this.ownIds.has(id), (id) => this.known.get(id));
    const k = r.unit !== undefined && r.unit >= 0 ? this.known.get(r.unit) : undefined;
    const u = k && !this.inView.has(k.id) && !k.own ? { ...k, ghost: true } : k; // out of sight now: stale
    let { type, severity } = cls;
    const unit = r.unit !== undefined && r.unit >= 0 ? r.unit : undefined;
    if (unit !== undefined && r.kind !== undefined) {
      const o = this.orders.get(unit);
      // Only an order the unit has received is carried out on arrival: a pending one has not
      // reached it yet (it arrived on its old order), a completed one is history.
      if (type === 'arrived' && o && o.stage === 'acknowledged' && o.move) {
        this.orders.set(unit, { stage: 'completed', at: this.now(), move: true });
        type = 'order-done';
        severity = 'important';
      } else if (type === 'order-failed' || type === 'order-halted') {
        this.orders.set(unit, { stage: 'failed', at: this.now(), why: r.text, move: o?.move ?? true });
      } else if (o && (o.stage === 'pending' || o.stage === 'acknowledged') && (type === 'retreat' || type === 'own-destroyed' || type === 'hq-destroyed')) {
        // Overtaken: the unit broke off (or is gone) before it carried the order out.
        this.orders.set(unit, { stage: 'failed', at: this.now(), why: type === 'retreat' ? 'falling back' : 'destroyed', move: o.move });
      }
    }
    return this.emit({
      type, category: cls.category, severity, unit, message: r.text,
      time: r.time ?? (r.notice ? -1 : this.lastTime), clock: r.clock, confidence: confidenceOf(r, u), notice: r.notice,
    });
  }

  // The order left the command post (the server's answer: it is on its way, `delay` minutes).
  orderSent(unit: number, delay: number, text: string, move = true): FeedbackEvent {
    this.orders.set(unit, { stage: delay <= 0 ? 'acknowledged' : 'pending', at: this.now(), move });
    return this.emit({ type: delay <= 0 ? 'order-ack' : 'order-sent', category: 'command', severity: 'routine', unit, message: text, time: -1, notice: true });
  }

  // An order that went to several platoons (the other orders, MRK-52): followed on each unit,
  // with one notice for all of them made by the caller.
  trackOrder(unit: number, delay: number, move: boolean): void {
    this.orders.set(unit, { stage: delay <= 0 ? 'acknowledged' : 'pending', at: this.now(), move });
  }

  // The order was refused (no route, not possible): `unit` -1 when not known.
  orderFailed(unit: number, text: string): FeedbackEvent {
    if (unit >= 0) this.orders.set(unit, { stage: 'failed', at: this.now(), why: text, move: true });
    return this.emit({ type: 'order-failed', category: 'command', severity: 'urgent', unit: unit >= 0 ? unit : undefined, message: text, time: -1, notice: true });
  }

  // Where a unit's latest order stands; received / carried out / failed fade after a while.
  orderStatus(unit: number): OrderStatus | undefined {
    const o = this.orders.get(unit);
    if (!o) return undefined;
    if (o.stage !== 'pending' && this.now() - o.at > STAGE_SHOW_MS) return undefined;
    return o;
  }

  // ---- the pipeline ----

  private emit(e: { type: FeedbackType; category: Category; severity: Severity; message: string; unit?: number; time: number; clock?: string; confidence?: Confidence; notice?: boolean; details?: string }): FeedbackEvent {
    const now = this.now();
    const p = this.prefs;
    const k = e.unit !== undefined ? this.known.get(e.unit) : undefined;
    const location = k ? { col: k.col, row: k.row } : undefined;
    // Repeats: the same text again soon is one line with a count; with "reduce repeats" the same
    // kind of thing for the same unit within the cooldown is kept but not alerted again.
    // Critical events are only folded when they are word for word the same.
    const key = `${e.type}|${e.unit ?? e.message}`;
    const prev = this.lastByKey.get(key);
    const age = prev ? now - prev.at : Infinity;
    const same = !!prev && prev.message === e.message && age < 2000;
    // The player's own orders and their answers are never held back: each is a new order.
    // The cooldown runs from the last time this key went out, not from the last occurrence, so a
    // steady stream of reports still comes through once per cooldown.
    const alertedAt = this.lastAlertAt.get(key);
    const cooled = alertedAt !== undefined && p.reduceRepeats && e.severity !== 'critical' && !e.notice && !LIFECYCLE.includes(e.type) && now - alertedAt < this.cooldownMs;
    if (same && prev) {
      prev.count++;
      return prev;
    }
    const repeat = cooled;
    const rank = SEVERITY_RANK[e.severity];
    const alerted = !repeat && rank >= threshold(p.intensity) && rank > SEVERITY_RANK.info &&
      (rank >= SEVERITY_RANK.important || !!e.notice || LIFECYCLE.includes(e.type));
    const audio = alerted ? audioCueFor(e.type, e.severity) : null;
    const haptic = alerted ? hapticCueFor(e.type, e.severity) : null;
    const pulse = alerted && location ? pulseFor(e.type, e.severity) : null;
    const ev: FeedbackEvent = {
      id: ++this.seq, type: e.type, category: e.category, severity: e.severity,
      time: e.time, clock: e.clock ?? (e.time >= 0 ? this.lastClock || undefined : undefined), unit: e.unit, location,
      message: e.message, details: e.details, confidence: e.confidence, count: 1, repeat, at: now,
      channels: {
        visual: p.visual && alerted && (rank >= SEVERITY_RANK.important || !!e.notice || e.type === 'order-done'),
        audio: p.audio && !p.mute && !!audio,
        haptic: p.haptic && !!haptic,
        report: true,
      },
      audio, haptic, pulse: p.visual ? pulse : null,
    };
    this.lastByKey.set(key, ev);
    if (!repeat) this.lastAlertAt.set(key, now);
    this.history.unshift(ev);
    if (this.history.length > FeedbackManager.HISTORY_MAX) this.history.pop();
    for (const fn of this.listeners) fn(ev);
    return ev;
  }

  // ---- outputs ----

  // The history as filtered in the Reports list, newest first.
  filtered(f: HistoryFilter): FeedbackEvent[] {
    const min = SEVERITY_RANK[f.min];
    return this.history.filter((e) => SEVERITY_RANK[e.severity] >= min && (f.category === 'all' || e.category === f.category));
  }

  // Pulses on the map: each located alert for a few seconds (critical longer). t runs 0 -> 1.
  pulses(): { col: number; row: number; kind: PulseKind; t: number }[] {
    const now = this.now();
    const out: { col: number; row: number; kind: PulseKind; t: number }[] = [];
    for (const e of this.history) {
      const life = e.severity === 'critical' ? 6000 : 3500;
      if (now - e.at > 6000) break;
      if (!e.pulse || !e.location || now - e.at > life) continue;
      out.push({ col: e.location.col, row: e.location.row, kind: e.pulse, t: (now - e.at) / life });
    }
    return out;
  }
}

// Alerts in the order they should stand: most severe first, then newest.
export function alertOrder(a: FeedbackEvent, b: FeedbackEvent): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.at - a.at;
}
