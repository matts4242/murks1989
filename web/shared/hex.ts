// Hex grid maths, the same as core/include/murks/hex.hpp: pointy-top hexes 500 m across the
// flats, "odd-r" offset coordinates, world units in metres, hex (0,0) centred at
// (HEX_WIDTH/2, HEX_SIZE). Hexes are stored chunk by chunk (64 x 64, 8 bytes each).

export const CHUNK = 64;
export const CHUNK_SHIFT = 6;
export const SQRT3 = Math.sqrt(3);
export const HEX_WIDTH = 500;
export const HEX_SIZE = HEX_WIDTH / SQRT3;
export const ROW_SPACING = HEX_SIZE * 1.5;
export const HEX_BYTES = 8;

export enum Terrain { Water = 0, Open, Fields, Forest, Wetland, Urban, Mixed }
export const F_ROAD = 1 << 0;
export const F_MAJOR_ROAD = 1 << 1;
export const F_RAIL = 1 << 2;
export const F_RIVER = 1 << 3;
export const F_BRIDGE = 1 << 4;
export const F_MAJOR_RIVER = 1 << 5;
export const NET_SHIFT = [6, 9, 12]; // road, rail, river: bits for the E, NE and NW edges

export interface Hex { col: number; row: number }

export function hexCenterX(col: number, row: number): number {
  return HEX_WIDTH * (col + 0.5 * (row & 1)) + HEX_WIDTH * 0.5;
}
export function hexCenterY(row: number): number {
  return ROW_SPACING * row + HEX_SIZE;
}

// Neighbour offsets, direction order E, NE, NW, W, SW, SE.
const EVEN = [[1, 0], [0, -1], [-1, -1], [-1, 0], [-1, 1], [0, 1]];
const ODD = [[1, 0], [1, -1], [0, -1], [-1, 0], [0, 1], [1, 1]];
export function neighborCol(col: number, row: number, dir: number): number {
  return col + ((row & 1) ? ODD : EVEN)[dir][0];
}
export function neighborRow(row: number, dir: number): number {
  return row + EVEN[dir][1];
}

// Corner i of a pointy-top hex (0 = upper right, clockwise on screen), as offsets in metres.
export const CORNER_X: number[] = [];
export const CORNER_Y: number[] = [];
for (let i = 0; i < 6; i++) {
  const a = ((60 * i - 30) * Math.PI) / 180;
  CORNER_X.push(HEX_SIZE * Math.cos(a));
  CORNER_Y.push(HEX_SIZE * Math.sin(a));
}
// The edge shared with the neighbour in direction d runs between these two corners.
// Directions E, NE, NW, W, SW, SE; corners 0 upper right, 1 lower right, 2 bottom, 3 lower left,
// 4 upper left, 5 top.
export const EDGE_CORNERS: [number, number][] = [[0, 1], [5, 0], [4, 5], [3, 4], [2, 3], [1, 2]];

// The hex under a world point (metres). Writes into `out` to avoid allocations in pixel loops.
export function worldToHex(wx: number, wy: number, out: Hex): Hex {
  const px = wx - HEX_WIDTH * 0.5;
  const py = wy - HEX_SIZE;
  const q = ((SQRT3 / 3) * px - py / 3) / HEX_SIZE;
  const r = ((2 / 3) * py) / HEX_SIZE;
  const fx = q, fz = r, fy = -q - r;
  let rx = Math.round(fx), ry = Math.round(fy), rz = Math.round(fz);
  const dx = Math.abs(rx - fx), dy = Math.abs(ry - fy), dz = Math.abs(rz - fz);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  out.col = rx + (rz - (rz & 1)) / 2;
  out.row = rz;
  return out;
}

export function hexDistance(a: Hex, b: Hex): number {
  const ax = a.col - (a.row - (a.row & 1)) / 2, az = a.row, ay = -ax - az;
  const bx = b.col - (b.row - (b.row & 1)) / 2, bz = b.row, by = -bx - bz;
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by), Math.abs(az - bz));
}

// The map's hexes as read from the simulation (mk_hexes): chunk-major, 8 bytes per hex:
// i16 elevation, u8 terrain, u8 cover, u16 features, u16 settlement.
export class HexGrid {
  readonly cols: number;
  readonly rows: number;
  private readonly view: DataView;
  private readonly bytes: Uint8Array;

  constructor(readonly chunksX: number, readonly chunksY: number, bytes: Uint8Array) {
    this.cols = chunksX * CHUNK;
    this.rows = chunksY * CHUNK;
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  inBounds(c: number, r: number): boolean {
    return c >= 0 && r >= 0 && c < this.cols && r < this.rows;
  }
  index(c: number, r: number): number {
    return ((((r >> CHUNK_SHIFT) * this.chunksX + (c >> CHUNK_SHIFT)) << 12) +
      ((r & (CHUNK - 1)) << CHUNK_SHIFT) + (c & (CHUNK - 1)));
  }
  elev(c: number, r: number): number {
    return this.view.getInt16(this.index(c, r) * HEX_BYTES, true);
  }
  terrain(c: number, r: number): number {
    return this.bytes[this.index(c, r) * HEX_BYTES + 2];
  }
  cover(c: number, r: number): number {
    return this.bytes[this.index(c, r) * HEX_BYTES + 3];
  }
  features(c: number, r: number): number {
    return this.view.getUint16(this.index(c, r) * HEX_BYTES + 4, true);
  }
  // Joined to the neighbour in direction dir (0-5) on network net (0 road, 1 rail, 2 river).
  linked(c: number, r: number, dir: number, net: number): boolean {
    if (dir < 3) return ((this.features(c, r) >> (NET_SHIFT[net] + dir)) & 1) === 1;
    const nc = neighborCol(c, r, dir), nr = neighborRow(r, dir);
    return this.inBounds(nc, nr) && ((this.features(nc, nr) >> (NET_SHIFT[net] + dir - 3)) & 1) === 1;
  }
  widthM(): number { return HEX_WIDTH * (this.cols + 0.5); }
  heightM(): number { return ROW_SPACING * (this.rows - 1) + 2 * HEX_SIZE; }
}
