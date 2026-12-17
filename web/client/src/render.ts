// The map view: terrain in cached tiles, then towns, routes and unit counters on top.
//
// Terrain tiles are drawn per pixel (each pixel takes the colour of the hex under it), so
// hexes stay crisp with no blending across edges, at four levels of detail. Each hex is
// shaded by its slope (light from the north-west), and where the ground crosses a 10 m
// contour the hex border between the two hexes is drawn darker: the contours follow the hex
// borders, as in the Godot terrain (user's design rule). Rivers, roads and rails are drawn
// into the tiles from the map's network edges.

import {
  CORNER_X, CORNER_Y, EDGE_CORNERS, F_MAJOR_RIVER, F_MAJOR_ROAD, HEX_WIDTH, HexGrid, ROW_SPACING,
  hexCenterX, hexCenterY, neighborCol, neighborRow, worldToHex, type Hex, Terrain,
} from '../../shared/hex.ts';
import type { CivilianView, MapInfo, Mark, Place, Route, UnitView } from '../../shared/protocol.ts';
import { drawCivilian, drawCounter } from './symbols.ts';

// What goes on the map besides terrain and counters (MRK-51).
export interface Overlay {
  dest?: { from: Hex; col: number; row: number; mode: number }; // a move waiting for Send
  waypoints?: { col: number; row: number; mode: number }[];    // waypoints before it (MRK-56)
  routeFrom?: Hex;                                             // where the route starts
  routePath?: number[];                                        // the rules' path, col,row pairs
  follow?: { from: Hex; to: Hex };                            // a unit offered to follow another
  teamColour?: (u: UnitView) => string | undefined;            // the tab on own counters
  // The company and fire support (MRK-55, MRK-54).
  places?: Place[];                                            // places as the company knows them
  routes?: Route[];                                            // supply routes
  influence?: { col: number; row: number; w: number; h: number; mask: Uint8Array } | null;
  fires?: { col: number; row: number; firing: boolean; blind: boolean }[]; // fire requests
  planTargets?: { col: number; row: number; label: string; live: boolean }[]; // fire plan targets
  routePick?: { source: number } | null;                      // a new supply route: its source
  tools?: ToolsOverlay;                                        // map tools (MRK-56)
  civilians?: CivilianView[];                                  // civilians the company sees (MRK-75)
  civSelected?: number;                                        // the civilian shown on the card
  pulses?: Pulse[];                                            // feedback on the map (feedback.ts)
}

// A brief mark where something happened (feedback foundation): rings that spread and fade,
// more of them the more it matters, and a sign for the orders (received, carried out, failed),
// so the kind is told by shape as well as colour. t runs 0 -> 1 over the pulse's life.
export interface Pulse { col: number; row: number; kind: 'critical' | 'urgent' | 'important' | 'routine' | 'info' | 'ack' | 'done' | 'fail'; t: number }
const PULSE_STYLE: Record<Pulse['kind'], { colour: string; rings: number; sign: string }> = {
  critical: { colour: '#ff4a3d', rings: 3, sign: '!' },
  urgent: { colour: '#ffa040', rings: 2, sign: '' },
  important: { colour: '#ffe9a0', rings: 1, sign: '' },
  routine: { colour: '#d0d8dc', rings: 1, sign: '' },
  info: { colour: '#d0d8dc', rings: 1, sign: '' },
  ack: { colour: '#7fe08a', rings: 1, sign: '\u2713' },
  done: { colour: '#7fe08a', rings: 2, sign: '\u2713' },
  fail: { colour: '#ff5a4a', rings: 1, sign: '\u2715' },
};
const REDUCED_MOTION = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Map tools (MRK-56): layer images as bricks of cells (a cell = `step` hexes, odd rows half a hex
// over when step is 1), the grid's origin, markings, a marking being placed, the ruler.
export interface BrickImage { col: number; row: number; step: number; canvas: HTMLCanvasElement }
export interface ToolsOverlay {
  plan: BrickImage | null;
  sight: BrickImage | null;
  grid: { e0: number; n0: number } | null;
  marks: Mark[];
  markDraft: { kind: number; pts: number[] } | null;
  ruler: { a: Hex; b: Hex | null; path: number[] | null; colour: string } | null;
}
const INK = '#0b0d12';
const HALO = 'rgba(255,255,255,0.92)';
const NFA_COL = '#d1342b';
const NFA_RADIUS_M = 1150;

// Owner colours of places: the company, the hostiles, the rivals, nobody (as far as known).
const OWNER_COLOURS: Record<number, string> = { 0: '#80c0ff', 1: '#ff8080', 2: '#f0a050', [-1]: '#cfc8b4' };
const PLACE_LETTERS = ['', 'F', 'P', 'A', 'G', 'D']; // town (a flag), farm, fuel, ammo, garage, depot
// Influence tints: held, in sight, contested.
const INFLUENCE_RGBA = ['', 'rgba(90,160,255,0.30)', 'rgba(90,160,255,0.13)', 'rgba(255,150,60,0.32)'];
const INFLUENCE_PX = 12; // pixels per hex in the cached influence image
// Line colours of the move modes: Move, Road march, Careful, Assault.
const MODE_COLOURS = ['#ffe14a', '#e6dcc0', '#7fd1ff', '#ff8a5c'];

// Levels of detail: pixels per hex, and how many hexes a tile spans (tiles stay ~512 px).
const LODS = [
  { pp: 2, span: 256 },
  { pp: 6, span: 64 },
  { pp: 16, span: 32 },
  { pp: 32, span: 16 },
];
const TILE_CACHE_BYTES = 192 * 1024 * 1024;
const TILE_BUDGET_MS = 24;     // tile drawing per frame
const MIN_PX_PER_HEX = 0.5;
const MAX_PX_PER_HEX = 72;
const CONTOUR_M = 10;
const INDEX_CONTOUR = 5;       // every 5th contour (50 m) is drawn heavier
const BACKGROUND = '#1b1f22';

// Flat terrain colours, from the Godot terrain shader (FLAT_*).
const TERRAIN_RGB: number[][] = [
  [102, 143, 179], // water
  [126, 140, 82],  // open
  [136, 138, 87],  // fields
  [58, 91, 47],    // forest
  [118, 137, 109], // wetland
  [130, 128, 89],  // urban
  [112, 126, 72],  // mixed
];
const FOREST_DENSE = [44, 72, 40];
const TOWN_DENSE = [140, 128, 111];

// Light from the north-west, as in the terrain shader.
const LIGHT = (() => {
  const v = [-0.55, -0.55, 0.63];
  const n = Math.hypot(v[0], v[1], v[2]);
  return v.map((c) => c / n);
})();
const EXAGGERATION = 6;

interface Tile {
  canvas: HTMLCanvasElement;
  bytes: number;
  used: number;
}

export interface Camera {
  x: number;     // world point at the centre of the screen (metres)
  y: number;
  scale: number; // pixels per metre
}

export class MapRenderer {
  readonly camera: Camera = { x: 0, y: 0, scale: 24 / HEX_WIDTH };
  private readonly g: CanvasRenderingContext2D;
  private readonly tiles = new Map<string, Tile>();
  private tileBytes = 0;
  frame = 0; // frames drawn (tests wait for the next one)
  private pendingTiles = 0;
  private readonly tmp: Hex = { col: 0, row: 0 };
  private readonly townsBySize: MapInfo['towns'];
  private influenceImg: { key: Uint8Array; canvas: HTMLCanvasElement; x0: number; y0: number; k: number } | null = null;
  width = 0;
  height = 0;
  dpr = 1;

  constructor(readonly canvas: HTMLCanvasElement, readonly grid: HexGrid, readonly info: MapInfo) {
    this.g = canvas.getContext('2d')!;
    this.townsBySize = [...info.towns].sort((a, b) => b.pop - a.pop);
  }

  resize(w: number, h: number, dpr: number): void {
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
  }

  pxPerHex(): number {
    return this.camera.scale * HEX_WIDTH;
  }
  toScreenX(wx: number): number {
    return (wx - this.camera.x) * this.camera.scale + this.width / 2;
  }
  toScreenY(wy: number): number {
    return (wy - this.camera.y) * this.camera.scale + this.height / 2;
  }
  toWorldX(sx: number): number {
    return (sx - this.width / 2) / this.camera.scale + this.camera.x;
  }
  toWorldY(sy: number): number {
    return (sy - this.height / 2) / this.camera.scale + this.camera.y;
  }
  hexAt(sx: number, sy: number): Hex | null {
    const h = worldToHex(this.toWorldX(sx), this.toWorldY(sy), { col: 0, row: 0 });
    return this.grid.inBounds(h.col, h.row) ? h : null;
  }
  centerOn(col: number, row: number): void {
    this.camera.x = hexCenterX(col, row);
    this.camera.y = hexCenterY(row);
  }
  zoomAt(sx: number, sy: number, factor: number): void {
    const wx = this.toWorldX(sx), wy = this.toWorldY(sy);
    const pp = Math.max(MIN_PX_PER_HEX, Math.min(MAX_PX_PER_HEX, this.pxPerHex() * factor));
    this.camera.scale = pp / HEX_WIDTH;
    // Keep the world point under the cursor where it was.
    this.camera.x = wx - (sx - this.width / 2) / this.camera.scale;
    this.camera.y = wy - (sy - this.height / 2) / this.camera.scale;
  }
  setPxPerHex(pp: number): void {
    this.camera.scale = Math.max(MIN_PX_PER_HEX, Math.min(MAX_PX_PER_HEX, pp)) / HEX_WIDTH;
  }
  // True while terrain tiles are still being drawn (keep redrawing).
  busy(): boolean {
    return this.pendingTiles > 0;
  }

  // ---- terrain tiles ----------------------------------------------------------------------

  private hexColour(c: number, r: number): [number, number, number] {
    const grid = this.grid;
    const t = grid.terrain(c, r);
    let rgb = TERRAIN_RGB[t] ?? TERRAIN_RGB[1];
    const cover = grid.cover(c, r);
    if (t === Terrain.Forest && cover >= 18) rgb = FOREST_DENSE;
    if (t === Terrain.Urban && cover >= 12) rgb = TOWN_DENSE;
    if (t === Terrain.Water) return [rgb[0], rgb[1], rgb[2]];
    const e = grid.elev(c, r);
    const el = (d: number) => {
      const nc = neighborCol(c, r, d), nr = neighborRow(r, d);
      return grid.inBounds(nc, nr) && grid.terrain(nc, nr) !== Terrain.Water ? grid.elev(nc, nr) : e;
    };
    const gx = (el(0) - el(3)) / (2 * HEX_WIDTH);
    const gy = (el(4) + el(5) - el(1) - el(2)) / (4 * ROW_SPACING);
    const nx = -gx * EXAGGERATION, ny = -gy * EXAGGERATION;
    const nl = Math.hypot(nx, ny, 1);
    const lam = (nx * LIGHT[0] + ny * LIGHT[1] + LIGHT[2]) / nl;
    const shade = Math.max(0.55, Math.min(1.35, 1 + 1.6 * (lam - LIGHT[2])));
    return [rgb[0] * shade, rgb[1] * shade, rgb[2] * shade];
  }

  private drawTile(lod: number, tx: number, ty: number): HTMLCanvasElement {
    const { pp, span } = LODS[lod];
    const s = pp / HEX_WIDTH; // tile pixels per metre
    const x0 = tx * span * HEX_WIDTH, y0 = ty * span * ROW_SPACING;
    const w = span * pp, h = Math.ceil(span * ROW_SPACING * s);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d')!;
    const img = g.createImageData(w, h);
    const px = img.data;
    const grid = this.grid;

    // Colours of the hexes this tile can touch.
    const c0 = tx * span - 2, r0 = ty * span - 2, nc = span + 5, nr = span + 5;
    const colours = new Uint8ClampedArray(nc * nr * 4);
    for (let r = 0; r < nr; r++) {
      for (let c = 0; c < nc; c++) {
        const k = (r * nc + c) * 4;
        if (!grid.inBounds(c0 + c, r0 + r)) {
          colours[k] = 0x1b; colours[k + 1] = 0x1f; colours[k + 2] = 0x22; colours[k + 3] = 255;
          continue;
        }
        const rgb = this.hexColour(c0 + c, r0 + r);
        colours[k] = rgb[0]; colours[k + 1] = rgb[1]; colours[k + 2] = rgb[2]; colours[k + 3] = 255;
      }
    }
    const hx = this.tmp;
    let o = 0;
    for (let y = 0; y < h; y++) {
      const wy = y0 + (y + 0.5) / s;
      for (let x = 0; x < w; x++) {
        worldToHex(x0 + (x + 0.5) / s, wy, hx);
        const lc = hx.col - c0, lr = hx.row - r0;
        if (lc >= 0 && lr >= 0 && lc < nc && lr < nr) {
          const k = (lr * nc + lc) * 4;
          px[o] = colours[k]; px[o + 1] = colours[k + 1]; px[o + 2] = colours[k + 2];
        } else {
          px[o] = 0x1b; px[o + 1] = 0x1f; px[o + 2] = 0x22;
        }
        px[o + 3] = 255;
        o += 4;
      }
    }
    g.putImageData(img, 0, 0);

    // Lines: world metres -> tile pixels.
    g.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    const unit = 1 / s; // one tile pixel in metres
    const rc0 = tx * span - 1, rr0 = ty * span - 1, rc1 = rc0 + span + 3, rr1 = rr0 + span + 3;
    const each = (fn: (c: number, r: number) => void) => {
      for (let r = Math.max(0, rr0); r < Math.min(grid.rows, rr1); r++)
        for (let c = Math.max(0, rc0); c < Math.min(grid.cols, rc1); c++) fn(c, r);
    };
    const edge = (c: number, r: number, d: number) => {
      const cx = hexCenterX(c, r), cy = hexCenterY(r);
      const [a, b] = EDGE_CORNERS[d];
      g.moveTo(cx + CORNER_X[a], cy + CORNER_Y[a]);
      g.lineTo(cx + CORNER_X[b], cy + CORNER_Y[b]);
    };

    // Hex grid and contours on the hex borders.
    if (pp >= 16) {
      g.beginPath();
      each((c, r) => {
        for (let d = 0; d < 3; d++) edge(c, r, d);
      });
      g.strokeStyle = 'rgba(0,0,0,0.10)';
      g.lineWidth = unit;
      g.stroke();
    }
    if (pp >= 6) {
      const minor = new Path2D(), major = new Path2D();
      const band = (e: number) => Math.floor(e / CONTOUR_M);
      each((c, r) => {
        if (grid.terrain(c, r) === Terrain.Water) return;
        const b = band(grid.elev(c, r));
        for (let d = 0; d < 3; d++) {
          const n = neighborCol(c, r, d), m = neighborRow(r, d);
          if (!grid.inBounds(n, m) || grid.terrain(n, m) === Terrain.Water) continue;
          const bn = band(grid.elev(n, m));
          if (bn === b) continue;
          const lo = Math.min(b, bn), hi = Math.max(b, bn);
          // Index contour if any 50 m line lies between the two bands.
          const idx = Math.floor(hi / INDEX_CONTOUR) * INDEX_CONTOUR > lo;
          if (pp < 16 && !idx) continue;
          const cx = hexCenterX(c, r), cy = hexCenterY(r);
          const [a, bb] = EDGE_CORNERS[d];
          const path = idx ? major : minor;
          path.moveTo(cx + CORNER_X[a], cy + CORNER_Y[a]);
          path.lineTo(cx + CORNER_X[bb], cy + CORNER_Y[bb]);
        }
      });
      g.strokeStyle = 'rgba(74,52,24,0.38)';
      g.lineWidth = unit * Math.max(1, pp / 16);
      g.stroke(minor);
      g.strokeStyle = 'rgba(74,52,24,0.6)';
      g.lineWidth = unit * Math.max(1.2, pp / 11);
      g.stroke(major);
    }

    // Networks: rivers, then roads (cased), then rails.
    const links = (net: number, test: (f: number) => boolean) => {
      const p = new Path2D();
      each((c, r) => {
        const f = grid.features(c, r);
        if (!test(f)) return;
        for (let d = 0; d < 3; d++) {
          if (!grid.linked(c, r, d, net)) continue;
          const n = neighborCol(c, r, d), m = neighborRow(r, d);
          if (!grid.inBounds(n, m)) continue;
          p.moveTo(hexCenterX(c, r), hexCenterY(r));
          p.lineTo(hexCenterX(n, m), hexCenterY(m));
        }
      });
      return p;
    };
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const majorRiver = links(2, (f) => (f & F_MAJOR_RIVER) !== 0);
    g.strokeStyle = '#4f86b5';
    g.lineWidth = Math.max(unit * 1.2, 70);
    g.stroke(majorRiver);
    if (pp >= 6) {
      const river = links(2, (f) => (f & F_MAJOR_RIVER) === 0);
      g.lineWidth = Math.max(unit, 30);
      g.stroke(river);
      const minorRoads = links(0, (f) => (f & F_MAJOR_ROAD) === 0);
      const majorRoads = links(0, (f) => (f & F_MAJOR_ROAD) !== 0);
      const rails = links(1, () => true);
      g.strokeStyle = '#3b2e22';
      g.lineWidth = Math.max(unit * 1.6, 70);
      g.stroke(minorRoads);
      g.lineWidth = Math.max(unit * 2.4, 110);
      g.stroke(majorRoads);
      g.strokeStyle = '#e6dcc0';
      g.lineWidth = Math.max(unit * 0.8, 36);
      g.stroke(minorRoads);
      g.strokeStyle = '#e0a447';
      g.lineWidth = Math.max(unit * 1.4, 64);
      g.stroke(majorRoads);
      g.strokeStyle = '#2a2a2a';
      g.lineWidth = Math.max(unit, 24);
      if (pp >= 16) g.setLineDash([60, 40]);
      g.stroke(rails);
      g.setLineDash([]);
    } else {
      const majorRoads = links(0, (f) => (f & F_MAJOR_ROAD) !== 0);
      g.strokeStyle = 'rgba(224,164,71,0.8)';
      g.lineWidth = unit;
      g.stroke(majorRoads);
    }
    return canvas;
  }

  private tile(lod: number, tx: number, ty: number, allowDraw: () => boolean): HTMLCanvasElement | null {
    const key = `${lod}:${tx}:${ty}`;
    const t = this.tiles.get(key);
    if (t) {
      t.used = this.frame;
      return t.canvas;
    }
    if (!allowDraw()) return null;
    const canvas = this.drawTile(lod, tx, ty);
    const bytes = canvas.width * canvas.height * 4;
    this.tiles.set(key, { canvas, bytes, used: this.frame });
    this.tileBytes += bytes;
    this.evict();
    return canvas;
  }

  private evict(): void {
    if (this.tileBytes <= TILE_CACHE_BYTES) return;
    const old = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [k, t] of old) {
      if (this.tileBytes <= TILE_CACHE_BYTES * 0.8 || t.used >= this.frame - 1) break;
      this.tiles.delete(k);
      this.tileBytes -= t.bytes;
    }
  }

  private drawTerrain(): void {
    const g = this.g;
    const want = this.pxPerHex() * this.dpr;
    let lod = LODS.length - 1;
    for (let i = 0; i < LODS.length; i++) if (LODS[i].pp >= want * 0.85) { lod = i; break; }
    const start = performance.now();
    const allow = () => performance.now() - start < TILE_BUDGET_MS;
    this.pendingTiles = 0;
    const draw = (l: number, onlyCached: boolean, x0: number, y0: number, x1: number, y1: number): boolean => {
      const { span } = LODS[l];
      const tw = span * HEX_WIDTH, th = span * ROW_SPACING;
      let complete = true;
      for (let ty = Math.max(0, Math.floor(y0 / th)); ty <= Math.floor(y1 / th); ty++) {
        if (ty * th > this.grid.heightM()) break;
        for (let tx = Math.max(0, Math.floor(x0 / tw)); tx <= Math.floor(x1 / tw); tx++) {
          if (tx * tw > this.grid.widthM()) break;
          const c = this.tile(l, tx, ty, onlyCached ? () => false : allow);
          if (!c) {
            complete = false;
            if (!onlyCached) this.pendingTiles++;
            // A coarser cached tile stands in until this one is drawn.
            for (let k = l - 1; k >= 0; k--) if (this.drawCovering(k, tx * tw, ty * th, tw, th)) break;
            continue;
          }
          const sx = this.toScreenX(tx * tw), sy = this.toScreenY(ty * th);
          g.drawImage(c, sx, sy, tw * this.camera.scale + 0.5, th * this.camera.scale + 0.5);
        }
      }
      return complete;
    };
    const x0 = this.toWorldX(0), y0 = this.toWorldY(0), x1 = this.toWorldX(this.width), y1 = this.toWorldY(this.height);
    g.imageSmoothingEnabled = want < LODS[lod].pp;
    draw(lod, false, x0, y0, x1, y1);
  }

  // Draws the part of a cached tile at level `l` that covers a world rectangle; false if none.
  private drawCovering(l: number, wx: number, wy: number, ww: number, wh: number): boolean {
    const { span, pp } = LODS[l];
    const tw = span * HEX_WIDTH, th = span * ROW_SPACING;
    const tx = Math.floor(wx / tw), ty = Math.floor(wy / th);
    const t = this.tiles.get(`${l}:${tx}:${ty}`);
    if (!t) return false;
    t.used = this.frame;
    const s = pp / HEX_WIDTH;
    this.g.drawImage(t.canvas, (wx - tx * tw) * s, (wy - ty * th) * s, ww * s, wh * s,
      this.toScreenX(wx), this.toScreenY(wy), ww * this.camera.scale + 0.5, wh * this.camera.scale + 0.5);
    return true;
  }

  // ---- the frame --------------------------------------------------------------------------

  draw(units: UnitView[], selected: Set<number>, hover: Hex | null, mySide: number, overlay: Overlay = {}): void {
    this.frame++;
    const g = this.g;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = BACKGROUND;
    g.fillRect(0, 0, this.width, this.height);
    this.drawTerrain();
    if (overlay.tools?.plan) this.drawBrick(overlay.tools.plan);
    if (overlay.tools?.sight) this.drawBrick(overlay.tools.sight);
    this.drawInfluence(overlay.influence);
    if (overlay.tools?.grid) this.drawGrid(overlay.tools.grid);
    this.drawTowns();
    if (hover && this.pxPerHex() >= 8) this.outlineHex(hover.col, hover.row, 'rgba(255,255,255,0.7)', 1.5);
    this.drawRoutes(units, selected);
    this.drawSupplyRoutes(overlay.routes);
    if (overlay.tools) this.drawMarks(overlay.tools.marks, overlay.tools.markDraft);
    this.drawFire(overlay);
    this.drawOverlay(overlay);
    if (overlay.civilians?.length) this.drawCivilians(overlay.civilians, overlay.civSelected ?? -1);
    this.drawUnits(units, selected, mySide, overlay);
    this.drawPlaces(overlay); // over the counters, at the hex's corner, so a garrison never hides it
    if (overlay.tools?.ruler) this.drawRuler(overlay.tools.ruler);
    if (overlay.pulses?.length) this.drawPulses(overlay.pulses);
  }

  private drawPulses(pulses: Pulse[]): void {
    const g = this.g;
    const base = Math.max(10, Math.min(26, this.pxPerHex() * 0.55));
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const p of pulses) {
      const st = PULSE_STYLE[p.kind];
      const x = this.toScreenX(hexCenterX(p.col, p.row)), y = this.toScreenY(hexCenterY(p.row));
      const fade = Math.max(0, 1 - p.t);
      for (let i = 0; i < st.rings; i++) {
        // Each ring spreads from the counter in turn (held still with reduced motion).
        const k = REDUCED_MOTION ? 0.5 : (p.t * (p.kind === 'critical' ? 3 : 1.5) + i / st.rings) % 1;
        const r = base * (1 + (REDUCED_MOTION ? 0.4 + 0.35 * i : 1.6 * k));
        g.globalAlpha = fade * (REDUCED_MOTION ? 0.9 : 1 - 0.7 * k);
        g.lineWidth = p.kind === 'critical' ? 4 : 3;
        g.strokeStyle = 'rgba(0,0,0,0.65)';
        g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.stroke();
        g.lineWidth = p.kind === 'critical' ? 2.5 : 1.8;
        g.strokeStyle = st.colour;
        g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.stroke();
      }
      if (st.sign) {
        g.globalAlpha = Math.min(1, fade * 1.5);
        g.font = `bold ${Math.round(base * 0.9)}px system-ui, sans-serif`;
        const sy = y - base * 1.25;
        g.lineWidth = 4;
        g.strokeStyle = 'rgba(0,0,0,0.8)';
        g.strokeText(st.sign, x + base * 0.95, sy);
        g.fillStyle = st.colour;
        g.fillText(st.sign, x + base * 0.95, sy);
      }
    }
    g.restore();
  }

  // ---- map tools (MRK-56) ----------------------------------------------------------------

  private drawBrick(b: BrickImage): void {
    const cellW = (HEX_WIDTH * b.step) / 2, cellH = ROW_SPACING * b.step;
    const x0 = HEX_WIDTH * b.col, y0 = hexCenterY(b.row) - cellH / 2;
    const g = this.g;
    g.save();
    g.imageSmoothingEnabled = false;
    g.drawImage(b.canvas, this.toScreenX(x0), this.toScreenY(y0), b.canvas.width * cellW * this.camera.scale, b.canvas.height * cellH * this.camera.scale);
    g.restore();
  }

  // The kilometre grid on the map's own projected metres, with the two-figure numbers of the
  // lines at the top and left edges (every 10 km when the squares would be too small).
  private drawGrid(o: { e0: number; n0: number }): void {
    const g = this.g;
    const step = 1000 * this.camera.scale >= 22 ? 1000 : 10000;
    const wx0 = this.toWorldX(0), wx1 = this.toWorldX(this.width), wy0 = this.toWorldY(0), wy1 = this.toWorldY(this.height);
    g.save();
    g.font = 'bold 11px system-ui, sans-serif';
    g.textBaseline = 'top';
    g.lineJoin = 'round';
    const label = (text: string, x: number, y: number) => {
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(255,255,255,0.85)';
      g.strokeText(text, x, y);
      g.fillStyle = '#102060';
      g.fillText(text, x, y);
    };
    for (let e = Math.ceil((o.e0 + wx0) / step) * step; e <= o.e0 + wx1; e += step) {
      const x = Math.round(this.toScreenX(e - o.e0)) + 0.5;
      const heavy = e % 10000 === 0 && step === 1000;
      g.strokeStyle = heavy ? 'rgba(10,25,90,0.7)' : 'rgba(10,25,90,0.42)';
      g.lineWidth = heavy ? 1.8 : 1;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, this.height); g.stroke();
      g.textAlign = 'left';
      label(String(Math.floor(e / 1000) % 100).padStart(2, '0'), x + 3, 58);
    }
    for (let n = Math.ceil((o.n0 - wy1) / step) * step; n <= o.n0 - wy0; n += step) {
      const y = Math.round(this.toScreenY(o.n0 - n)) + 0.5;
      const heavy = n % 10000 === 0 && step === 1000;
      g.strokeStyle = heavy ? 'rgba(10,25,90,0.7)' : 'rgba(10,25,90,0.42)';
      g.lineWidth = heavy ? 1.8 : 1;
      g.beginPath(); g.moveTo(0, y); g.lineTo(this.width, y); g.stroke();
      g.textAlign = 'left';
      label(String(Math.floor(n / 1000) % 100).padStart(2, '0'), 3, y + 3);
    }
    g.restore();
  }

  private haloText(text: string, x: number, y: number, size = 12, colour = INK): void {
    const g = this.g;
    g.font = `bold ${size}px system-ui, sans-serif`;
    g.lineWidth = 4;
    g.strokeStyle = HALO;
    g.strokeText(text, x, y);
    g.fillStyle = colour;
    g.fillText(text, x, y);
  }

  private haloLine(pts: [number, number][], w: number, colour = INK, dash: number[] = []): void {
    const g = this.g;
    g.setLineDash(dash);
    for (const [lw, c] of [[w + 3, HALO], [w, colour]] as const) {
      g.lineWidth = lw;
      g.strokeStyle = c;
      g.beginPath();
      pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.stroke();
    }
    g.setLineDash([]);
  }

  // Markings as Godot draws them: an objective's ring, a phase line, a target reference
  // point's cross, a note's pin, a no-fire area's red circle (1 km round its point).
  private drawMarks(marks: Mark[], draft: ToolsOverlay['markDraft']): void {
    const g = this.g;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.textBaseline = 'middle';
    const all: { kind: number; name: string; pts: number[]; draft?: boolean }[] = [...marks];
    if (draft && draft.pts.length) all.push({ kind: draft.kind, name: '', pts: draft.pts, draft: true });
    for (const m of all) {
      const pts: [number, number][] = [];
      for (let i = 0; i + 1 < m.pts.length; i += 2) pts.push([this.toScreenX(m.pts[i]), this.toScreenY(m.pts[i + 1])]);
      if (!pts.length) continue;
      const [x, y] = pts[0];
      if (m.kind !== 1 && m.kind !== 4 && (x < -200 || y < -200 || x > this.width + 200 || y > this.height + 200)) continue;
      g.textAlign = 'left';
      switch (m.kind) {
        case 0: // objective
          g.lineWidth = 6; g.strokeStyle = HALO;
          g.beginPath(); g.arc(x, y, 15, 0, Math.PI * 2); g.stroke();
          g.lineWidth = 2.5; g.strokeStyle = INK; g.stroke();
          g.fillStyle = INK; g.beginPath(); g.arc(x, y, 2.5, 0, Math.PI * 2); g.fill();
          this.haloText(m.name, x + 19, y, 13);
          break;
        case 1: // phase line
          this.haloLine(pts, 2.5, INK, m.draft ? [8, 6] : []);
          if (m.name) {
            this.haloText(m.name, pts[0][0] + 6, pts[0][1] - 10, 12);
            const [lx, ly] = pts[pts.length - 1];
            this.haloText(m.name, lx + 6, ly - 10, 12);
          }
          for (const [px, py] of pts) {
            g.fillStyle = INK; g.beginPath(); g.arc(px, py, m.draft ? 4 : 2, 0, Math.PI * 2); g.fill();
          }
          break;
        case 2: // target reference point
          for (const [lw, c] of [[5, HALO], [2, INK]] as const) {
            g.lineWidth = lw; g.strokeStyle = c;
            g.beginPath(); g.moveTo(x - 8, y - 8); g.lineTo(x + 8, y + 8); g.moveTo(x - 8, y + 8); g.lineTo(x + 8, y - 8); g.stroke();
          }
          g.lineWidth = 1.5; g.strokeStyle = INK; g.beginPath(); g.arc(x, y, 5, 0, Math.PI * 2); g.stroke();
          this.haloText(m.name, x + 12, y, 12);
          break;
        case 3: // note
          g.fillStyle = '#ffe680'; g.strokeStyle = INK; g.lineWidth = 1.5;
          g.beginPath(); g.moveTo(x, y); g.lineTo(x - 5, y - 10); g.lineTo(x + 5, y - 10); g.closePath(); g.fill(); g.stroke();
          g.beginPath(); g.arc(x, y - 13, 6, 0, Math.PI * 2); g.fill(); g.stroke();
          if (m.name) this.haloText(m.name.length > 40 ? m.name.slice(0, 38) + '…' : m.name, x + 9, y - 13, 12);
          break;
        case 4: { // no-fire area
          const rr = NFA_RADIUS_M * this.camera.scale;
          g.fillStyle = 'rgba(209,52,43,0.08)';
          g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fill();
          g.lineWidth = 5; g.strokeStyle = HALO; g.stroke();
          g.lineWidth = 2.5; g.strokeStyle = NFA_COL; g.stroke();
          g.fillStyle = NFA_COL; g.beginPath(); g.arc(x, y, 2.5, 0, Math.PI * 2); g.fill();
          if (m.name) this.haloText(m.name.startsWith('NFA') ? m.name : `NFA ${m.name}`, x + 6, y - Math.max(12, rr * 0.7), 12, NFA_COL);
          break;
        }
      }
    }
    g.restore();
  }

  // The ruler: a straight line from start to end, and the route for the chosen mobility.
  private drawRuler(r: NonNullable<ToolsOverlay['ruler']>): void {
    const g = this.g;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const ax = this.toScreenX(hexCenterX(r.a.col, r.a.row)), ay = this.toScreenY(hexCenterY(r.a.row));
    if (r.path && r.path.length >= 2) {
      const pts: [number, number][] = [[ax, ay]];
      for (let i = 0; i + 1 < r.path.length; i += 2) pts.push([this.toScreenX(hexCenterX(r.path[i], r.path[i + 1])), this.toScreenY(hexCenterY(r.path[i + 1]))]);
      this.haloLine(pts, 3, r.colour);
    }
    if (r.b) {
      const bx = this.toScreenX(hexCenterX(r.b.col, r.b.row)), by = this.toScreenY(hexCenterY(r.b.row));
      this.haloLine([[ax, ay], [bx, by]], 2, '#ffd04a', [9, 6]);
      g.fillStyle = '#ffd04a'; g.strokeStyle = INK; g.lineWidth = 2;
      g.beginPath(); g.arc(bx, by, 6, 0, Math.PI * 2); g.fill(); g.stroke();
    }
    g.fillStyle = '#ffd04a'; g.strokeStyle = INK; g.lineWidth = 2;
    g.beginPath(); g.arc(ax, ay, 6, 0, Math.PI * 2); g.fill(); g.stroke();
    g.restore();
  }

  // The move waiting for Send (a target and a dashed line in the mode's colour) or the unit
  // offered to follow another (a line with chevrons).
  private drawOverlay(o: Overlay): void {
    const g = this.g;
    g.save();
    g.lineCap = 'round';
    const wps = o.waypoints ?? [];
    if (o.dest || wps.length) {
      // The route: the rules' own path when it has come, else straight legs; a numbered ring at
      // each waypoint.
      const sx = (c: number, r: number) => this.toScreenX(hexCenterX(c, r)), sy = (r: number) => this.toScreenY(hexCenterY(r));
      const from = o.routeFrom ?? o.dest?.from;
      const pts: [number, number][] = [];
      if (from) pts.push([sx(from.col, from.row), sy(from.row)]);
      if (o.routePath && o.routePath.length >= 2) {
        for (let i = 0; i + 1 < o.routePath.length; i += 2) pts.push([sx(o.routePath[i], o.routePath[i + 1]), sy(o.routePath[i + 1])]);
      } else {
        for (const w of wps) pts.push([sx(w.col, w.row), sy(w.row)]);
        if (o.dest) pts.push([sx(o.dest.col, o.dest.row), sy(o.dest.row)]);
      }
      const c = MODE_COLOURS[o.dest?.mode ?? wps[wps.length - 1]?.mode ?? 0] ?? MODE_COLOURS[0];
      g.setLineDash(o.routePath ? [] : [10, 7]);
      g.lineJoin = 'round';
      for (const [w, col] of [[5, 'rgba(0,0,0,0.55)'], [3, c]] as const) {
        g.lineWidth = w;
        g.strokeStyle = col;
        g.beginPath();
        pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
        g.stroke();
      }
      g.setLineDash([]);
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = 'bold 12px system-ui, sans-serif';
      wps.forEach((w, i) => {
        const x = sx(w.col, w.row), y = sy(w.row);
        g.fillStyle = 'rgba(16,20,24,0.9)';
        g.strokeStyle = MODE_COLOURS[w.mode] ?? c;
        g.lineWidth = 2.5;
        g.beginPath();
        g.arc(x, y, 10, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = '#fff';
        g.fillText(String(i + 1), x, y + 0.5);
      });
    }
    if (o.dest) {
      const x1 = this.toScreenX(hexCenterX(o.dest.col, o.dest.row)), y1 = this.toScreenY(hexCenterY(o.dest.row));
      const c = MODE_COLOURS[o.dest.mode] ?? MODE_COLOURS[0];
      const r = Math.max(12, this.pxPerHex() * 0.45);
      for (const [w, col] of [[5, 'rgba(0,0,0,0.6)'], [2.5, c]] as const) {
        g.lineWidth = w;
        g.strokeStyle = col;
        g.beginPath();
        g.arc(x1, y1, r, 0, Math.PI * 2);
        g.moveTo(x1 - r * 1.5, y1); g.lineTo(x1 - r * 0.5, y1);
        g.moveTo(x1 + r * 0.5, y1); g.lineTo(x1 + r * 1.5, y1);
        g.moveTo(x1, y1 - r * 1.5); g.lineTo(x1, y1 - r * 0.5);
        g.moveTo(x1, y1 + r * 0.5); g.lineTo(x1, y1 + r * 1.5);
        g.stroke();
      }
    }
    if (o.follow) {
      const x0 = this.toScreenX(hexCenterX(o.follow.from.col, o.follow.from.row)), y0 = this.toScreenY(hexCenterY(o.follow.from.row));
      const x1 = this.toScreenX(hexCenterX(o.follow.to.col, o.follow.to.row)), y1 = this.toScreenY(hexCenterY(o.follow.to.row));
      const len = Math.hypot(x1 - x0, y1 - y0);
      g.lineWidth = 3;
      g.strokeStyle = '#5fd3c4';
      g.setLineDash([4, 6]);
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      g.setLineDash([]);
      const ux = (x1 - x0) / (len || 1), uy = (y1 - y0) / (len || 1);
      for (let d = 30; d < len - 20; d += 34) {
        const cx = x0 + ux * d, cy = y0 + uy * d;
        g.beginPath();
        g.moveTo(cx - ux * 6 - uy * 6, cy - uy * 6 + ux * 6);
        g.lineTo(cx, cy);
        g.lineTo(cx - ux * 6 + uy * 6, cy - uy * 6 - ux * 6);
        g.stroke();
      }
    }
    g.restore();
  }

  // ---- the company (MRK-55) ---------------------------------------------------------------

  // The sphere of influence, drawn once into an image (a hex per 12 px) and scaled.
  private drawInfluence(inf: Overlay['influence']): void {
    if (!inf || !inf.mask.length) return;
    let img = this.influenceImg;
    if (!img || img.key !== inf.mask) {
      const k = INFLUENCE_PX / HEX_WIDTH;
      const x0 = (inf.col - 1) * HEX_WIDTH, y0 = hexCenterY(inf.row) - HEX_WIDTH;
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((inf.w + 2.5) * INFLUENCE_PX);
      canvas.height = Math.ceil((inf.h * ROW_SPACING + 2 * HEX_WIDTH) * k);
      const c = canvas.getContext('2d')!;
      for (let v = 1; v <= 3; v++) {
        c.fillStyle = INFLUENCE_RGBA[v];
        c.beginPath();
        for (let j = 0; j < inf.h; j++) {
          for (let i = 0; i < inf.w; i++) {
            if (inf.mask[j * inf.w + i] !== v) continue;
            const col = inf.col + i, row = inf.row + j;
            const cx = (hexCenterX(col, row) - x0) * k, cy = (hexCenterY(row) - y0) * k;
            for (let n = 0; n < 6; n++) {
              const x = cx + CORNER_X[n] * k * 1.02, y = cy + CORNER_Y[n] * k * 1.02;
              if (n === 0) c.moveTo(x, y);
              else c.lineTo(x, y);
            }
            c.closePath();
          }
        }
        c.fill();
      }
      img = this.influenceImg = { key: inf.mask, canvas, x0, y0, k };
    }
    const s = this.camera.scale / img.k;
    this.g.drawImage(img.canvas, this.toScreenX(img.x0), this.toScreenY(img.y0), img.canvas.width * s, img.canvas.height * s);
  }

  // Places as the company knows them: a flag for a town, a lettered badge for the rest, in the
  // owner's colour. The company's own show from further out.
  private drawPlaces(o: Overlay): void {
    if (!o.places) return;
    const g = this.g;
    const pp = this.pxPerHex();
    g.save();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const p of o.places) {
      if (pp < (p.own ? 1.2 : 5)) continue;
      const x = this.toScreenX(hexCenterX(p.col, p.row)), y = this.toScreenY(hexCenterY(p.row));
      if (x < -40 || y < -40 || x > this.width + 40 || y > this.height + 40) continue;
      const colour = OWNER_COLOURS[p.owner] ?? OWNER_COLOURS[-1];
      const picked = o.routePick?.source === p.id;
      const r = Math.max(7, Math.min(12, pp * 0.22));
      if (picked || (p.own && pp >= 10)) {
        // The place's extent, so the town reads as the company's.
        g.setLineDash(picked ? [] : [5, 5]);
        g.lineWidth = picked ? 3 : 1.5;
        g.strokeStyle = picked ? '#ffe14a' : colour;
        g.beginPath();
        g.arc(x, y, Math.max(r * 2, (p.radius + 0.6) * HEX_WIDTH * this.camera.scale), 0, Math.PI * 2);
        g.stroke();
        g.setLineDash([]);
      }
      const bx = x - (pp >= 18 ? pp * 0.46 : 0), by = y - (pp >= 18 ? pp * 0.4 : 0);
      g.lineWidth = 2;
      g.strokeStyle = 'rgba(16,20,24,0.9)';
      if (p.kind === 0) {
        // A pennant on a staff.
        g.beginPath();
        g.moveTo(bx - r * 0.5, by + r);
        g.lineTo(bx - r * 0.5, by - r);
        g.stroke();
        g.fillStyle = colour;
        g.beginPath();
        g.moveTo(bx - r * 0.5, by - r);
        g.lineTo(bx + r, by - r * 0.45);
        g.lineTo(bx - r * 0.5, by + r * 0.1);
        g.closePath();
        g.fill();
        g.stroke();
      } else {
        g.fillStyle = colour;
        g.beginPath();
        g.rect(bx - r * 0.8, by - r * 0.8, r * 1.6, r * 1.6);
        g.fill();
        g.stroke();
        g.fillStyle = '#101418';
        g.font = `bold ${Math.round(r * 1.15)}px system-ui, sans-serif`;
        g.fillText(PLACE_LETTERS[p.kind] ?? '?', bx, by + 0.5);
      }
      if (p.fighting) {
        g.fillStyle = '#ff5040';
        g.beginPath();
        g.arc(bx + r, by - r, 3.5, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.restore();
  }

  // Supply routes: a dashed line from the source to where it delivers, an arrow halfway.
  private drawSupplyRoutes(routes?: Route[]): void {
    if (!routes?.length) return;
    const g = this.g;
    g.save();
    g.lineCap = 'round';
    for (const r of routes) {
      const x0 = this.toScreenX(hexCenterX(r.src_col, r.src_row)), y0 = this.toScreenY(hexCenterY(r.src_row));
      const x1 = this.toScreenX(hexCenterX(r.dst_col, r.dst_row)), y1 = this.toScreenY(hexCenterY(r.dst_row));
      const colour = r.under_fire ? '#ff6a50' : r.suspended ? 'rgba(200,200,200,0.6)' : '#b9e07a';
      g.setLineDash([8, 6]);
      g.lineWidth = 4;
      g.strokeStyle = 'rgba(0,0,0,0.45)';
      g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      g.lineWidth = 2;
      g.strokeStyle = colour;
      g.stroke();
      g.setLineDash([]);
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (len > 30) {
        const ux = (x1 - x0) / len, uy = (y1 - y0) / len, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
        g.fillStyle = colour;
        g.beginPath();
        g.moveTo(mx + ux * 7, my + uy * 7);
        g.lineTo(mx - ux * 5 - uy * 6, my - uy * 5 + ux * 6);
        g.lineTo(mx - ux * 5 + uy * 6, my - uy * 5 - ux * 6);
        g.closePath();
        g.fill();
      }
    }
    g.restore();
  }

  // Fire requests (a burst over the target, bright while the guns fire) and fire plan targets.
  private drawFire(o: Overlay): void {
    const g = this.g;
    const r = Math.max(9, Math.min(22, this.pxPerHex() * 0.42));
    g.save();
    for (const f of o.fires ?? []) {
      const x = this.toScreenX(hexCenterX(f.col, f.row)), y = this.toScreenY(hexCenterY(f.row));
      g.lineWidth = 2.5;
      g.strokeStyle = f.firing ? '#ffde5a' : '#ff7a4a';
      g.setLineDash(f.blind ? [4, 4] : []);
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        g.moveTo(x + Math.cos(a) * r * 0.3, y + Math.sin(a) * r * 0.3);
        g.lineTo(x + Math.cos(a) * r * (i % 2 ? 0.6 : 0.85), y + Math.sin(a) * r * (i % 2 ? 0.6 : 0.85));
      }
      g.stroke();
    }
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const t of o.planTargets ?? []) {
      const x = this.toScreenX(hexCenterX(t.col, t.row)), y = this.toScreenY(hexCenterY(t.row));
      g.lineWidth = t.live ? 3 : 2;
      g.strokeStyle = t.live ? '#ffe14a' : 'rgba(255,200,90,0.75)';
      g.strokeRect(x - r * 0.7, y - r * 0.7, r * 1.4, r * 1.4);
      g.font = `bold ${t.live ? 13 : 11}px system-ui, sans-serif`;
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(0,0,0,0.8)';
      g.strokeText(t.label, x, y - r * 0.7 - 8);
      g.fillStyle = t.live ? '#ffe14a' : '#ffcf73';
      g.fillText(t.label, x, y - r * 0.7 - 8);
    }
    g.restore();
  }

  private outlineHex(c: number, r: number, style: string, width: number): void {
    const g = this.g;
    const cx = this.toScreenX(hexCenterX(c, r)), cy = this.toScreenY(hexCenterY(r));
    const k = this.camera.scale;
    g.beginPath();
    for (let i = 0; i < 6; i++) {
      const x = cx + CORNER_X[i] * k, y = cy + CORNER_Y[i] * k;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.closePath();
    g.strokeStyle = style;
    g.lineWidth = width;
    g.stroke();
  }

  private drawTowns(): void {
    const g = this.g;
    const pp = this.pxPerHex();
    const minPop = pp < 1 ? 150000 : pp < 2.5 ? 50000 : pp < 6 ? 15000 : pp < 14 ? 3000 : pp < 28 ? 500 : 0;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    const placed: { x: number; y: number; w: number }[] = [];
    for (const t of this.townsBySize) {
      if (t.pop < minPop) break;
      const x = this.toScreenX(hexCenterX(t.col, t.row)), y = this.toScreenY(hexCenterY(t.row));
      if (x < -100 || y < -30 || x > this.width + 100 || y > this.height + 30) continue;
      const size = t.pop >= 100000 ? 15 : t.pop >= 20000 ? 13 : t.pop >= 5000 ? 12 : 11;
      g.font = `${t.pop >= 20000 ? 'bold ' : ''}${size}px system-ui, sans-serif`;
      const w = g.measureText(t.name).width;
      // Above the town's built-up area, so the counters in the town stay clear of the name.
      const ly = y - Math.max(12, (t.radius + 0.9) * ROW_SPACING * this.camera.scale);
      if (placed.some((p) => Math.abs(p.x - x) < (p.w + w) / 2 + 4 && Math.abs(p.y - ly) < size + 2)) continue;
      placed.push({ x, y: ly, w });
      g.strokeStyle = 'rgba(20,20,20,0.85)';
      g.lineWidth = 3;
      g.strokeText(t.name, x, ly);
      g.fillStyle = '#f2ead7';
      g.fillText(t.name, x, ly);
    }
  }

  private drawRoutes(units: UnitView[], selected: Set<number>): void {
    const g = this.g;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const u of units) {
      if (!u.own) continue;
      const sel = selected.has(u.id);
      if (u.path && u.path.length >= 2 && (sel || this.pxPerHex() >= 10)) {
        g.beginPath();
        g.moveTo(this.toScreenX(hexCenterX(u.col, u.row)), this.toScreenY(hexCenterY(u.row)));
        for (let i = 0; i < u.path.length; i += 2) {
          g.lineTo(this.toScreenX(hexCenterX(u.path[i], u.path[i + 1])), this.toScreenY(hexCenterY(u.path[i + 1])));
        }
        g.strokeStyle = sel ? 'rgba(255,225,74,0.9)' : 'rgba(128,192,255,0.6)';
        g.lineWidth = sel ? 3 : 2;
        g.stroke();
      }
      if (u.order_in !== undefined && u.order_col !== undefined && u.order_row !== undefined) {
        const x0 = this.toScreenX(hexCenterX(u.col, u.row)), y0 = this.toScreenY(hexCenterY(u.row));
        const x1 = this.toScreenX(hexCenterX(u.order_col, u.order_row)), y1 = this.toScreenY(hexCenterY(u.order_row));
        g.setLineDash([6, 5]);
        g.strokeStyle = 'rgba(255,176,32,0.9)';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x0, y0);
        g.lineTo(x1, y1);
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
        g.arc(x1, y1, 5, 0, Math.PI * 2);
        g.stroke();
        if (sel || this.pxPerHex() >= 14) {
          const label = `order in ${u.order_in} min`;
          g.font = 'bold 12px system-ui, sans-serif';
          g.textAlign = 'left';
          g.textBaseline = 'middle';
          g.lineWidth = 3;
          g.strokeStyle = 'rgba(0,0,0,0.8)';
          g.strokeText(label, x1 + 8, y1);
          g.fillStyle = '#ffb020';
          g.fillText(label, x1 + 8, y1);
        }
      }
    }
    g.restore();
  }

  // Counters keep inside their hex when the hexes are big enough to see; below that they
  // become small markers so the company can still be found on the map.
  counterSize(): number {
    const pp = this.pxPerHex();
    return pp >= 18 ? pp * 0.74 : 12;
  }

  private drawUnits(units: UnitView[], selected: Set<number>, mySide: number, overlay: Overlay): void {
    const g = this.g;
    const size = this.counterSize();
    const stack = new Map<string, number>();
    const order = [...units].sort((a, b) => Number(a.own ?? false) - Number(b.own ?? false) || Number(b.ghost ?? false) - Number(a.ghost ?? false));
    for (const u of order) {
      const key = `${u.col},${u.row}`;
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);
      const off = Math.min(n, 4) * Math.max(3, size * 0.12);
      const x = this.toScreenX(hexCenterX(u.col, u.row)) + off;
      const y = this.toScreenY(hexCenterY(u.row)) - off;
      if (x < -size || y < -size || x > this.width + size || y > this.height + size) continue;
      drawCounter(g, u.type, x, y, size, {
        friendly: u.side === mySide,
        militia: u.militia,
        ghost: u.ghost,
        selected: selected.has(u.id),
        strength: u.own ? u.strength : undefined,
        pending: u.order_in !== undefined,
        team: u.own ? overlay.teamColour?.(u) : undefined,
      });
      if (u.firing && !u.ghost) {
        g.fillStyle = '#fff3a0';
        g.beginPath();
        g.arc(x + size * 0.5, y - size * 0.35, Math.max(2, size * 0.12), 0, Math.PI * 2);
        g.fill();
      }
    }
  }

  // ---- civilians (MRK-75) -----------------------------------------------------------------
  // Under the military counters, a little below and left of the hex's centre so a unit in the
  // same hex does not hide them; several in one hex fan out.
  private civSpots(civs: CivilianView[]): { c: CivilianView; x: number; y: number }[] {
    const size = this.civSize();
    const stack = new Map<string, number>();
    return civs.map((c) => {
      const key = `${c.col},${c.row}`;
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);
      const fan = Math.min(n, 5) * size * 0.3;
      return { c, x: this.toScreenX(hexCenterX(c.col, c.row)) - size * 0.35 + fan, y: this.toScreenY(hexCenterY(c.row)) + size * 0.45 - fan * 0.6 };
    });
  }
  civSize(): number {
    return this.counterSize() * 0.62;
  }
  private drawCivilians(civs: CivilianView[], selected: number): void {
    const size = this.civSize();
    for (const s of this.civSpots(civs)) {
      if (s.x < -size || s.y < -size || s.x > this.width + size || s.y > this.height + size) continue;
      drawCivilian(this.g, s.c.kind, s.x, s.y, size, s.c.state, s.c.dir, s.c.id === selected);
    }
  }
  // The civilian under a screen point (the nearest within reach), or null.
  civilianAt(civs: CivilianView[], sx: number, sy: number, minRadius = 0): CivilianView | null {
    const reach = Math.max(this.civSize() * 0.6 + 3, minRadius);
    let best: CivilianView | null = null;
    let bestD = Infinity;
    for (const s of this.civSpots(civs)) {
      const d = Math.hypot(sx - s.x, sy - s.y);
      if (d <= reach && d < bestD) {
        best = s.c;
        bestD = d;
      }
    }
    return best;
  }
  // Where a civilian is drawn, for tests and the card.
  civilianScreen(civs: CivilianView[], id: number): { x: number; y: number } | null {
    const s = this.civSpots(civs).find((x) => x.c.id === id);
    return s ? { x: s.x, y: s.y } : null;
  }

  // Every unit within reach of a screen point, nearest first (own units ahead of others at the
  // same spot). `minRadius` keeps small counters easy to hit with a finger.
  unitsAt(units: UnitView[], sx: number, sy: number, minRadius = 0): UnitView[] {
    const reach = Math.max(this.counterSize() * 0.6 + 4, minRadius);
    return units
      .map((u) => ({ u, d: Math.hypot(sx - this.toScreenX(hexCenterX(u.col, u.row)), sy - this.toScreenY(hexCenterY(u.row))) + (u.own ? 0 : 4) }))
      .filter((h) => h.d <= reach + 4)
      .sort((a, b) => a.d - b.d)
      .map((h) => h.u);
  }

  // The unit under a screen point: own units first, the top of a stack first.
  unitAt(units: UnitView[], sx: number, sy: number): UnitView | null {
    const size = this.counterSize();
    let best: UnitView | null = null;
    let bestD = Infinity;
    for (const u of units) {
      const x = this.toScreenX(hexCenterX(u.col, u.row)), y = this.toScreenY(hexCenterY(u.row));
      const d = Math.hypot(sx - x, sy - y);
      const bias = u.own ? 0 : 4;
      if (d <= size * 0.6 + 4 && d + bias < bestD) {
        best = u;
        bestD = d + bias;
      }
    }
    return best;
  }
}
