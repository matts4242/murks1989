// Unit counters: NATO frames (friendly rectangle, hostile diamond) with the branch symbol.
// Colours from the side's point of view: the viewer's own units are friendly.

export const FRIENDLY_FILL = '#80c0ff';
export const HOSTILE_FILL = '#ff8080';
export const MILITIA_FILL = '#b8c8d8';
const INK = '#101418';

export enum UType { HQ = 0, Tank, Mech, Infantry, Recon, Artillery, Truck, Engineer }

// Draws the branch symbol inside a box (x, y, w, h).
function branch(g: CanvasRenderingContext2D, type: number, x: number, y: number, w: number, h: number): void {
  const lw = Math.max(1, w * 0.06);
  g.lineWidth = lw;
  g.strokeStyle = INK;
  g.fillStyle = INK;
  const cx = x + w / 2, cy = y + h / 2;
  const cross = () => {
    g.beginPath();
    g.moveTo(x, y); g.lineTo(x + w, y + h);
    g.moveTo(x + w, y); g.lineTo(x, y + h);
    g.stroke();
  };
  const track = () => {
    const rw = w * 0.34, rh = h * 0.26;
    g.beginPath();
    g.moveTo(cx - rw + rh, cy - rh);
    g.lineTo(cx + rw - rh, cy - rh);
    g.arc(cx + rw - rh, cy, rh, -Math.PI / 2, Math.PI / 2);
    g.lineTo(cx - rw + rh, cy + rh);
    g.arc(cx - rw + rh, cy, rh, Math.PI / 2, (3 * Math.PI) / 2);
    g.stroke();
  };
  switch (type) {
    case UType.Tank: track(); break;
    case UType.Mech: cross(); track(); break;
    case UType.Infantry: cross(); break;
    case UType.Recon:
      g.beginPath(); g.moveTo(x, y + h); g.lineTo(x + w, y); g.stroke();
      break;
    case UType.Artillery:
      g.beginPath(); g.arc(cx, cy, Math.min(w, h) * 0.16, 0, Math.PI * 2); g.fill();
      break;
    case UType.Truck: // supply: a bar across the lower part
      g.beginPath(); g.moveTo(x, y + h * 0.72); g.lineTo(x + w, y + h * 0.72); g.stroke();
      break;
    case UType.Engineer: { // the engineer "bridge": a bar with three legs
      const t = cy - h * 0.12, b = cy + h * 0.16, l = cx - w * 0.28, r = cx + w * 0.28;
      g.beginPath();
      g.moveTo(l, b); g.lineTo(l, t); g.lineTo(r, t); g.lineTo(r, b);
      g.moveTo(cx, t); g.lineTo(cx, b);
      g.stroke();
      break;
    }
    case UType.HQ:
      g.font = `bold ${Math.round(h * 0.5)}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('HQ', cx, cy + h * 0.03);
      break;
  }
}

export interface CounterStyle {
  friendly: boolean;
  militia?: boolean;
  ghost?: boolean;
  selected?: boolean;
  strength?: number; // 0-100, own units: a bar under the counter
  pending?: boolean; // an order on its way
  team?: string;     // own units in a team: the team's colour, as a tab on the counter
}

// A counter centred at (cx, cy), `size` pixels wide.
export function drawCounter(g: CanvasRenderingContext2D, type: number, cx: number, cy: number, size: number, s: CounterStyle): void {
  const w = size, h = size * 0.68;
  g.save();
  if (s.ghost) g.globalAlpha = 0.45;
  const fill = s.militia ? MILITIA_FILL : s.friendly ? FRIENDLY_FILL : HOSTILE_FILL;
  g.lineWidth = Math.max(1, size * 0.07);
  g.strokeStyle = s.selected ? '#ffe14a' : INK;
  if (s.ghost) g.setLineDash([3, 2]);
  if (s.friendly) {
    if (s.selected) {
      g.fillStyle = '#ffe14a';
      g.fillRect(cx - w / 2 - 3, cy - h / 2 - 3, w + 6, h + 6);
    }
    g.fillStyle = fill;
    g.fillRect(cx - w / 2, cy - h / 2, w, h);
    g.strokeStyle = INK;
    g.strokeRect(cx - w / 2, cy - h / 2, w, h);
    g.setLineDash([]);
    if (type === UType.HQ) { // the staff
      g.beginPath();
      g.moveTo(cx - w / 2, cy - h / 2);
      g.lineTo(cx - w / 2, cy + h / 2 + h * 0.6);
      g.stroke();
    }
    branch(g, type, cx - w / 2, cy - h / 2, w, h);
    if (s.team && size >= 14) { // the team's colour, a tab across the top
      g.fillStyle = s.team;
      g.fillRect(cx - w / 2, cy - h / 2 - Math.max(3, h * 0.16), w, Math.max(3, h * 0.16));
      g.lineWidth = 1;
      g.strokeStyle = INK;
      g.strokeRect(cx - w / 2, cy - h / 2 - Math.max(3, h * 0.16), w, Math.max(3, h * 0.16));
    }
  } else {
    const r = size * 0.62;
    g.beginPath();
    g.moveTo(cx, cy - r); g.lineTo(cx + r, cy); g.lineTo(cx, cy + r); g.lineTo(cx - r, cy); g.closePath();
    g.fillStyle = fill;
    g.fill();
    g.stroke();
    g.setLineDash([]);
    if (s.ghost) {
      g.fillStyle = INK;
      g.font = `bold ${Math.round(r)}px system-ui, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText('?', cx, cy + 1);
    } else {
      const bw = r * 0.95, bh = r * 0.68;
      branch(g, type, cx - bw / 2, cy - bh / 2, bw, bh);
    }
  }
  if (s.strength !== undefined && size >= 22) {
    const bw = w, bh = Math.max(2, size * 0.08), by = cy + h / 2 + 2;
    g.fillStyle = 'rgba(0,0,0,0.55)';
    g.fillRect(cx - bw / 2, by, bw, bh);
    const f = Math.max(0, Math.min(1, s.strength / 100));
    g.fillStyle = f > 0.6 ? '#5fd35f' : f > 0.3 ? '#e8c341' : '#e25a4a';
    g.fillRect(cx - bw / 2, by, bw * f, bh);
  }
  if (s.pending && size >= 18) { // an order on its way: a small clock mark at the top right
    g.fillStyle = '#ffb020';
    g.beginPath();
    g.arc(cx + w / 2, cy - h / 2, Math.max(3, size * 0.13), 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = INK;
    g.lineWidth = 1;
    g.stroke();
  }
  g.restore();
}

// ---- civilians (MRK-75) ------------------------------------------------------------------
// Traffic and services are no side: a small green counter with the kind (CAR, BUS, ...), a
// notch on the edge the way it is heading, and a bar under it when it has stopped by the road
// or works a scene. Colours as in the Godot game.
const CIV_FILL = '#b9dcaa', CIV_FRAME = '#2f5a28', CIV_INK = '#1d3519', CIV_PAPER = '#f1f7ec';
const CIV_TEXT = ['CAR', 'BUS', 'TRC', 'LRY', 'POL', 'FIRE', 'AMB'];

export function drawCivilian(g: CanvasRenderingContext2D, kind: number, cx: number, cy: number, size: number, state: number, dir: number, selected = false): void {
  g.save();
  if (size < 9) { // far out: a dot
    g.fillStyle = CIV_FRAME;
    g.beginPath();
    g.arc(cx, cy, 3, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = CIV_FILL;
    g.beginPath();
    g.arc(cx, cy, 2, 0, Math.PI * 2);
    g.fill();
    g.restore();
    return;
  }
  const h = size / 2;
  if (selected) {
    g.fillStyle = '#ffe14a';
    g.fillRect(cx - h - 3, cy - h - 3, size + 6, size + 6);
  }
  g.fillStyle = 'rgba(0,0,0,0.28)';
  g.fillRect(cx - h + size * 0.05, cy - h + size * 0.07, size, size);
  g.fillStyle = CIV_FILL;
  g.fillRect(cx - h, cy - h, size, size);
  g.lineWidth = Math.max(1, size * 0.06);
  g.strokeStyle = CIV_FRAME;
  g.strokeRect(cx - h, cy - h, size, size);
  const bw = size * 0.8, bh = size * 0.52;
  g.fillStyle = CIV_PAPER;
  g.fillRect(cx - bw / 2, cy - bh / 2, bw, bh);
  g.lineWidth = Math.max(0.8, size * 0.03);
  g.strokeStyle = CIV_INK;
  g.strokeRect(cx - bw / 2, cy - bh / 2, bw, bh);
  const text = CIV_TEXT[kind] ?? '?';
  g.fillStyle = CIV_INK;
  g.font = `bold ${Math.max(6, Math.round(size * (text.length > 3 ? 0.22 : 0.26)))}px system-ui, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, cx, cy + size * 0.02);
  if (dir >= 0) { // the way it is heading: a notch on the counter's edge
    const a = (dir * Math.PI) / 180, ux = Math.cos(a), uy = Math.sin(a);
    const k = h / Math.max(Math.abs(ux), Math.abs(uy)); // to the square's edge
    const tx = cx + ux * (k + size * 0.16), ty = cy + uy * (k + size * 0.16);
    const w = size * 0.14;
    g.fillStyle = CIV_FRAME;
    g.beginPath();
    g.moveTo(tx, ty);
    g.lineTo(cx + ux * k - uy * w, cy + uy * k + ux * w);
    g.lineTo(cx + ux * k + uy * w, cy + uy * k - ux * w);
    g.closePath();
    g.fill();
  }
  if (state === 2 || state === 4) { // pulled over, or at a scene: not driving
    g.fillStyle = CIV_INK;
    g.fillRect(cx - size * 0.3, cy + size * 0.32, size * 0.6, Math.max(1.5, size * 0.07));
  }
  g.restore();
}
