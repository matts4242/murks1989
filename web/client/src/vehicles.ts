// Vehicle profiles (MRK-77): each platoon's equipment drawn as it actually looked.
//
// Every profile is authored in METRES in one shared coordinate system, so the drawings
// compare honestly: a UAZ-469 at 4.03 m really is drawn shorter than a T-55A's 6.45 m hull.
// Dimensions and recognition features come from docs/vehicles/reference.md, which carries
// the source for each figure. Wheel and turret positions along the hull are proportioned
// from the recognition drawings and photographs those sources publish, not from measured
// figures, so they are right in arrangement and count rather than to the centimetre.
//
// Drawn as inline SVG because detailsHtml() already returns a string that both the desktop
// panel and the phone card use: no asset to download, crisp at any size.

export const BOX_W = 10.2;   // metres of ground the drawing box shows
export const BOX_H = 3.62;
const GROUND = 3.06;         // the ground line, in box coordinates
const X0 = 0.32;             // where a vehicle's nose sits

// Metres above ground -> box y.
const y = (h: number) => GROUND - h;
const n = (v: number) => (Math.round(v * 1000) / 1000).toString();

export interface Vehicle {
  model: string;
  name: string;
  /** Overall length in metres: for a tank, with the gun forward. */
  length: number;
  /** Hull length where it differs from `length`, else the same. */
  hull: number;
  width: number;
  height: number;
  /** What to look at in the drawing, one line. */
  note: string;
  body: string; // SVG, metre coordinates
}

// ---- drawing helpers ---------------------------------------------------------------------

const INK = 'var(--veh-ink, #20261b)';
const HULL = 'var(--veh-hull, #6e7a52)';
const DARK = 'var(--veh-dark, #4c5538)';
const LIGHT = 'var(--veh-light, #8b976b)';
const RUBBER = 'var(--veh-rubber, #2b3026)';
const GLASS = 'var(--veh-glass, #9fb3bd)';

const LW = 0.045; // outline, metres

/** A closed polygon from [x, height] pairs. */
function poly(pts: [number, number][], fill = HULL, extra = ''): string {
  const d = pts.map(([px, ph], i) => `${i ? 'L' : 'M'}${n(px)} ${n(y(ph))}`).join(' ') + ' Z';
  return `<path d="${d}" fill="${fill}" stroke="${INK}" stroke-width="${LW}" stroke-linejoin="round"${extra ? ' ' + extra : ''}/>`;
}

/** An open line from [x, height] pairs: panel joins, hatch lines, handrails. */
function line(pts: [number, number][], w = LW * 0.6, stroke = INK): string {
  const d = pts.map(([px, ph], i) => `${i ? 'L' : 'M'}${n(px)} ${n(y(ph))}`).join(' ');
  return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${n(w)}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

function circle(cx: number, h: number, r: number, fill: string, w = LW): string {
  return `<circle cx="${n(cx)}" cy="${n(y(h))}" r="${n(r)}" fill="${fill}" stroke="${INK}" stroke-width="${n(w)}"/>`;
}

/** A road wheel: tyre with a lighter hub. */
function roadWheel(cx: number, h: number, r: number): string {
  return circle(cx, h, r, RUBBER) + circle(cx, h, r * 0.42, DARK, LW * 0.6);
}

/** A truck or armoured-car tyre, sitting on the ground. */
function tyre(cx: number, r: number, hub = 0.42): string {
  return circle(cx, r, r, RUBBER) + circle(cx, r, r * hub, LIGHT, LW * 0.6);
}

/** Points along an arc, in metre space: angle 0 points forward, +90 degrees points up. */
function arcPts(cx: number, h: number, r: number, a0: number, a1: number, steps = 10): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    pts.push([cx + r * Math.cos(a), h + r * Math.sin(a)]);
  }
  return pts;
}

interface EndWheel { x: number; h: number; r: number }

/**
 * The track of a tracked vehicle, drawn as one closed band around the running gear, with the
 * road wheels on top of it. With no return rollers the top run lies on the road wheels and
 * sags between them; with rollers it is carried straight and high. That difference is what
 * tells a T-55 from a T-72 at a glance, so it is drawn, not implied.
 */
function tracks(opts: {
  wheels: number[]; r: number; idler: EndWheel; sprocket: EndWheel;
  rollers?: number[]; rollerH?: number; band?: number;
}): string {
  const { wheels, r, idler, sprocket, rollers = [], rollerH = 0, band = 0.12 } = opts;
  const wheelH = r + band / 2;
  // Whichever end wheel is further forward leads; the other closes the loop at the back.
  const [back, front] = idler.x < sprocket.x ? [idler, sprocket] : [sprocket, idler];
  const top: [number, number][] = [];
  if (rollers.length) {
    for (const rx of [...rollers].sort((a, b) => a - b)) top.push([rx, rollerH + band / 2]);
  } else {
    const sorted = [...wheels].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++) {
      top.push([sorted[i], wheelH + r]);
      if (i < sorted.length - 1) top.push([(sorted[i] + sorted[i + 1]) / 2, wheelH + r - 0.05]);
    }
  }
  const loop: [number, number][] = [
    [back.x, back.h + back.r],
    ...top,
    ...arcPts(front.x, front.h, front.r, Math.PI / 2, -Math.PI / 2),
    ...[...wheels].sort((a, b) => b - a).map((w) => [w, band / 2] as [number, number]),
    ...arcPts(back.x, back.h, back.r, -Math.PI / 2, -Math.PI * 1.5),
  ];
  const d = loop.map(([px, ph], i) => `${i ? 'L' : 'M'}${n(px)} ${n(y(ph))}`).join(' ') + ' Z';
  return `<path d="${d}" fill="${RUBBER}" stroke="${INK}" stroke-width="${LW}" stroke-linejoin="round"/>` +
    [idler, sprocket].map((e) =>
      circle(e.x, e.h, e.r, DARK, LW * 0.7) + circle(e.x, e.h, e.r * 0.34, LIGHT, LW * 0.5)).join('') +
    wheels.map((w) => roadWheel(w, wheelH, r)).join('') +
    rollers.map((rx) => circle(rx, rollerH, 0.1, DARK, LW * 0.5)).join('');
}

/** A gun barrel from the mantlet forward, with an optional bore evacuator and muzzle brake. */
function barrel(x0: number, x1: number, h: number, cal: number,
                opts: { evac?: number; brake?: boolean } = {}): string {
  let s = poly([[x0, h + cal / 2], [x1, h + cal / 2], [x1, h - cal / 2], [x0, h - cal / 2]], DARK);
  if (opts.evac !== undefined) {
    const ex = x0 + (x1 - x0) * opts.evac, w = (x1 - x0) * 0.13, t = cal * 1.9;
    s += poly([[ex - w, h + t / 2], [ex + w, h + t / 2], [ex + w, h - t / 2], [ex - w, h - t / 2]], DARK);
  }
  if (opts.brake) {
    const t = cal * 1.8;
    s += poly([[x1 - 0.34, h + t / 2], [x1, h + t / 2], [x1, h - t / 2], [x1 - 0.34, h - t / 2]], DARK);
  }
  return s;
}

/** Points along the top half of an ellipse, for a domed or rounded turret. */
function domePts(x0: number, x1: number, baseH: number, topH: number, steps = 14): [number, number][] {
  const cx = (x0 + x1) / 2, rx = (x1 - x0) / 2, rh = topH - baseH;
  const pts: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const a = Math.PI - (Math.PI * i) / steps;
    pts.push([cx + rx * Math.cos(a), baseH + rh * Math.sin(a)]);
  }
  return pts;
}

/** A turret with sloped sides and a flat top: the BMP and 2S1 pattern. */
function slabTurret(x0: number, x1: number, baseH: number, topH: number, inset: number): string {
  return poly([[x0, baseH], [x0 + inset, topH], [x1 - inset, topH], [x1, baseH]]);
}

// ---- the vehicles ------------------------------------------------------------------------
// All face right. The hull rear sits at X0 and everything is built forward from it.

function t55a(): string {
  const rear = X0, nose = rear + 6.45, muzzle = rear + 9.0;
  const wheels = [nose - 0.95, nose - 2.35, nose - 3.45, nose - 4.55, nose - 5.65];
  const tf = rear + 4.95; // turret front, where the mantlet is
  return [
    // low, well-sloped hull: sloped rear plate, flat roof, steep glacis down to the bow
    poly([[rear, 0.42], [rear, 1.4], [nose - 1.3, 1.4], [nose, 0.8], [nose, 0.45]]),
    tracks({ wheels, r: 0.405, idler: { x: nose - 0.38, h: 0.52, r: 0.36 },
             sprocket: { x: rear + 0.5, h: 0.92, r: 0.33 } }),
    // the track guards, a thin shelf over each track
    poly([[rear + 0.05, 1.12], [rear + 0.05, 1.26], [nose - 0.55, 1.26], [nose - 0.38, 1.12]], LIGHT),
    // the half-egg turret, sitting over the third road wheel
    poly(domePts(rear + 2.45, tf, 1.4, 2.36)),
    // the 100 mm D-10T, running out of the mantlet, with its bore evacuator near the muzzle
    poly([[tf - 0.75, 1.95], [tf - 0.1, 1.92], [tf - 0.1, 1.58], [tf - 0.75, 1.55]], DARK),
    barrel(tf - 0.6, muzzle, 1.75, 0.15, { evac: 0.74 }),
    // unditching beam across the hull rear; the turret handrail; the loader's hatch
    poly([[rear + 0.1, 1.44], [rear + 0.1, 1.6], [rear + 1.2, 1.6], [rear + 1.2, 1.44]], DARK),
    line([[rear + 3.95, 2.26], [rear + 4.6, 2.08]]),
    circle(rear + 3.15, 2.34, 0.13, LIGHT, LW * 0.5),
  ].join('');
}

function t72m1(): string {
  const rear = X0, nose = rear + 6.95, muzzle = rear + 9.53;
  const wheels = [nose - 0.6, nose - 1.67, nose - 2.74, nose - 3.81, nose - 4.88, nose - 5.95];
  const tf = rear + 4.95;
  return [
    poly([[rear, 0.46], [rear, 1.3], [nose - 2.1, 1.3], [nose, 0.62], [nose, 0.48]]),
    tracks({
      wheels, r: 0.375, idler: { x: nose - 0.32, h: 0.5, r: 0.33 },
      sprocket: { x: rear + 0.46, h: 0.88, r: 0.31 },
      rollers: [rear + 2.0, rear + 3.8, rear + 5.6], rollerH: 1.06,
    }),
    // one continuous skirt over the forward track, in four plates
    poly([[nose - 3.0, 0.62], [nose - 3.0, 1.02], [nose - 0.55, 1.02], [nose - 0.55, 0.62]], DARK),
    ...[1, 2, 3].map((i) => line(
      [[nose - 3.0 + i * 0.61, 0.64], [nose - 3.0 + i * 0.61, 1.0]], 0.03, RUBBER)),
    // the smooth fender line over the integrated fuel and stowage bins
    poly([[rear + 0.08, 1.04], [rear + 0.08, 1.32], [nose - 1.35, 1.32], [nose - 1.05, 1.04]], LIGHT),
    poly(domePts(rear + 2.75, tf, 1.3, 2.21)),
    poly([[tf - 0.78, 1.88], [tf - 0.1, 1.85], [tf - 0.1, 1.53], [tf - 0.78, 1.5]], DARK),
    barrel(tf - 0.62, muzzle, 1.69, 0.155, { evac: 0.67 }),
    // the snorkel stowed along the turret rear, and the commander's cupola
    poly([[rear + 2.0, 1.36], [rear + 2.0, 1.54], [rear + 3.0, 1.54], [rear + 3.0, 1.36]], DARK),
    circle(rear + 3.5, 2.2, 0.14, LIGHT, LW * 0.5),
    line([[rear + 4.05, 2.12], [rear + 4.65, 1.96]]),
  ].join('');
}

function bmpHull(nose: number, rear: number, roof: number): string {
  // The shared BMP running gear and hull: six evenly spaced road wheels, three return
  // rollers, front drive, and the long shallow glacis that ends in a sharp ridged prow.
  const span = (nose - 1.45) - (rear + 1.15);
  const wheels = [0, 1, 2, 3, 4, 5].map((i) => rear + 1.15 + (span / 5) * i);
  return [
    tracks({
      wheels, r: 0.3, idler: { x: rear + 0.42, h: 0.5, r: 0.26 },
      sprocket: { x: nose - 0.66, h: 0.62, r: 0.28 },
      rollers: [rear + 2.1, rear + 3.3, rear + 4.5], rollerH: 0.74,
    }),
    poly([[rear, 0.84], [rear, roof], [nose - 2.3, roof], [nose - 0.3, 1.1],
          [nose - 1.05, 0.84]]),
    // the ridges down the glacis, which is what tells a BMP from anything else head-on
    line([[nose - 0.46, 1.08], [nose - 2.05, roof - 0.04]], 0.035),
    line([[nose - 0.72, 0.96], [nose - 2.12, roof - 0.16]], 0.035),
    // the two rear doors, and the fuel they notoriously hold
    line([[rear + 0.28, 0.94], [rear + 0.28, roof - 0.07]], 0.04),
    line([[rear + 0.84, 0.94], [rear + 0.84, roof - 0.07]], 0.04),
  ].join('');
}

function bmp1(): string {
  const rear = X0, nose = rear + 6.74, roof = 1.48;
  const t0 = rear + 2.8, t1 = rear + 4.4, top = 2.0;
  return [
    bmpHull(nose, rear, roof),
    // a very low flat cone of a turret, and the short fat 73 mm 2A28 Grom
    slabTurret(t0, t1, roof, top, 0.4),
    barrel(t1 - 0.22, rear + 5.6, 1.72, 0.13),
    poly([[rear + 5.3, 1.81], [rear + 5.68, 1.81], [rear + 5.68, 1.63], [rear + 5.3, 1.63]], DARK),
    // the AT-3 rail over the gun, and the searchlight on the commander's hatch
    line([[t0 + 0.5, top + 0.06], [t0 + 1.1, top + 0.06]], 0.09, DARK),
    circle(t0 + 0.58, top + 0.09, 0.1, LIGHT, LW * 0.5),
    // four troop hatches along the back deck
    ...[0, 1, 2, 3].map((i) => line([[rear + 1.0 + i * 0.52, roof], [rear + 1.4 + i * 0.52, roof]], 0.05, DARK)),
  ].join('');
}

function bmp2(): string {
  const rear = X0, nose = rear + 6.72, roof = 1.48;
  const t0 = rear + 2.75, t1 = rear + 4.5, top = 2.45;
  return [
    bmpHull(nose, rear, roof),
    // the same hull 30 cm taller: a circular two-man turret set further back, carrying the
    // long thin 30 mm 2A42 - the one thing that reads at a glance against a BMP-1
    poly(domePts(t0, t1, roof, top, 10)),
    barrel(t1 - 0.25, rear + 6.95, 2.0, 0.07),
    // the AT-5 launcher on the turret roof
    poly([[t0 + 0.45, top + 0.2], [t0 + 1.25, top + 0.2], [t0 + 1.25, top + 0.02],
          [t0 + 0.45, top + 0.02]], DARK),
    // three smoke dischargers on the turret side
    ...[0, 1, 2].map((i) => line([[t0 + 0.3 + i * 0.26, 2.0], [t0 + 0.3 + i * 0.26, 2.2]], 0.08, DARK)),
    ...[0, 1].map((i) => line([[rear + 1.05 + i * 0.7, roof], [rear + 1.6 + i * 0.7, roof]], 0.05, DARK)),
  ].join('');
}

/**
 * The eight-wheeled carriers share a shape, so the drawing has to carry what tells them
 * apart: where the wheels sit, where the trim vane is stowed, and how the tail is finished.
 * The hull sides stop at about hub height, so all eight wheels show below.
 */
function btrBody(opts: {
  len: number; roof: number; axles: number[]; r: number;
  bow: number; flatRear?: boolean; vaneOnTop?: boolean; doorAt: number; floor?: number;
}): string {
  const { len, roof, axles, r, bow, flatRear, vaneOnTop, doorAt, floor = 0.95 } = opts;
  const rear = X0, nose = rear + len;
  const hull: [number, number][] = flatRear
    ? [[rear, floor], [rear, roof], [nose - 1.15, roof], [nose - 0.1, bow], [nose, bow - 0.36],
       [nose - 0.45, floor - 0.1], [rear + 0.2, floor]]
    : [[rear + 0.4, floor], [rear, floor + 0.32], [rear, roof - 0.18], [rear + 0.32, roof],
       [nose - 1.25, roof], [nose - 0.12, bow], [nose, bow - 0.34], [nose - 0.5, floor - 0.12],
       [rear + 0.95, floor]];
  return [
    poly(hull),
    ...axles.map((a2) => tyre(rear + a2, r)),
    ...axles.slice(0, -1).map((a2, i) => line(
      [[rear + (a2 + axles[i + 1]) / 2 - 0.22, floor - 0.08],
       [rear + (a2 + axles[i + 1]) / 2 + 0.22, floor - 0.08]], 0.07, DARK)),
    line([[rear + doorAt, floor + 0.12], [rear + doorAt, roof - 0.14]], 0.04),
    line([[rear + doorAt + 0.6, floor + 0.12], [rear + doorAt + 0.6, roof - 0.14]], 0.04),
    ...[0, 1, 2].map((i) => circle(rear + doorAt - 0.7 - i * 0.55, roof - 0.5, 0.08, DARK, LW * 0.5)),
    vaneOnTop
      ? line([[nose - 1.35, roof + 0.05], [nose - 0.55, roof + 0.05]], 0.08, DARK)
      : line([[nose - 0.7, bow - 0.28], [nose - 0.12, bow - 0.18]], 0.08, DARK),
  ].join('');
}

/**
 * The small cone turret the BTR-60PB, the BTR-70, the OT-64 and the BRDM-2 all share, with
 * its 14.5 mm KPVT. The mantlet is drawn inside the turret so the gun grows out of it.
 */
function coneTurret(x0: number, x1: number, baseH: number, topH: number, gunTo: number): string {
  const gunH = baseH + (topH - baseH) * 0.45;
  const w = x1 - x0;
  return slabTurret(x0, x1, baseH, topH, w * 0.26) +
    poly([[x1 - w * 0.5, gunH + 0.12], [x1 - w * 0.08, gunH + 0.14],
          [x1 - w * 0.08, gunH - 0.14], [x1 - w * 0.5, gunH - 0.12]], DARK) +
    barrel(x1 - w * 0.2, gunTo, gunH, 0.065) +
    circle(x0 + w * 0.3, topH + 0.06, 0.09, LIGHT, LW * 0.5);
}

function btr60pb(): string {
  const rear = X0, roof = 2.055;
  return btrBody({
    len: 7.56, roof, axles: [1.23, 2.73, 4.63, 6.13], r: 0.55, bow: 0.98, doorAt: 3.5,
  }) + coneTurret(rear + 3.7, rear + 4.9, roof, 2.31, rear + 6.3) +
    // high hull-mounted exhausts and the hydro-jet cover at the rear
    line([[rear + 0.45, 1.72], [rear + 1.6, 1.72]], 0.11, DARK);
}

function btr60pu(): string {
  const rear = X0, roof = 2.055;
  return btrBody({
    len: 7.56, roof, axles: [1.23, 2.73, 4.63, 6.13], r: 0.55, bow: 0.98, doorAt: 3.5,
  }) +
    // no turret: a forward-opening hatch in its place
    poly([[rear + 3.7, roof], [rear + 3.7, roof + 0.12], [rear + 4.9, roof + 0.12], [rear + 4.9, roof]], LIGHT) +
    // the bent dipole "clothesline" antenna round the top of the hull
    line([[rear + 0.55, roof + 0.06], [rear + 1.3, roof + 0.42], [rear + 5.8, roof + 0.42],
          [rear + 6.4, roof + 0.1]], 0.025) +
    // the 10 m mast, stowed
    line([[rear + 1.2, roof + 0.2], [rear + 5.4, roof + 0.2]], 0.09, DARK) +
    line([[rear + 0.35, 1.72], [rear + 1.5, 1.72]], 0.11, DARK);
}

function btr70(): string {
  const rear = X0, roof = 1.95;
  return btrBody({
    len: 7.535, roof, axles: [1.18, 2.53, 4.93, 6.28], r: 0.55, bow: 0.92,
    vaneOnTop: true, doorAt: 3.35,
  }) + coneTurret(rear + 3.55, rear + 4.75, roof, 2.235, rear + 6.15) +
    // cigar-shaped exhausts high at the rear, running down each side
    line([[rear + 0.45, 1.62], [rear + 1.9, 1.62]], 0.13, DARK);
}

function ot64(): string {
  const rear = X0, roof = 2.06;
  return btrBody({
    len: 7.44, roof, axles: [1.3, 2.6, 5.0, 6.3], r: 0.57, bow: 1.05, flatRear: true, doorAt: 5.6,
  }) +
    // the turret sits on an eight-sided plinth
    poly([[rear + 3.75, roof], [rear + 3.88, 2.32], [rear + 4.92, 2.32], [rear + 5.05, roof]], LIGHT) +
    coneTurret(rear + 4.0, rear + 4.8, 2.32, 2.71, rear + 6.1) +
    // two troop doors in the flat rear, and the roof hatches hinged on the outside
    line([[rear + 0.3, 1.06], [rear + 0.3, roof - 0.1]], 0.05) +
    [0, 1, 2, 3].map((i) => line(
      [[rear + 0.75 + i * 0.68, roof], [rear + 1.3 + i * 0.68, roof]], 0.05, DARK)).join('') +
    // searchlight on the roof between the driver and the commander
    circle(rear + 5.95, roof + 0.1, 0.1, LIGHT, LW * 0.5);
}

function brdm2(): string {
  const rear = X0, nose = rear + 5.75, roof = 1.78, floor = 0.92;
  return [
    // box hull with a ship-like bow; the engine is at the back, so the bonnet in front of
    // the crew is short and stubby
    poly([[rear, floor], [rear, roof], [nose - 2.0, roof], [nose - 1.78, 1.32],
          [nose - 0.3, 1.32], [nose, 1.08], [nose, floor - 0.1], [rear + 0.3, floor]]),
    // the four retractable belly wheels, carried clear of the ground
    circle(rear + 2.3, 0.86, 0.3, RUBBER, LW * 0.8),
    circle(rear + 3.35, 0.86, 0.3, RUBBER, LW * 0.8),
    tyre(rear + 1.4, 0.52), tyre(rear + 4.5, 0.52),
    // the windscreen, with its armoured shutter hinged at the top
    poly([[nose - 1.75, 1.34], [nose - 1.95, roof], [nose - 1.2, roof], [nose - 1.02, 1.34]], GLASS),
    coneTurret(rear + 2.45, rear + 3.6, roof, 2.31, rear + 4.9),
    // two circular roof hatches behind the driver and commander
    circle(rear + 3.85, roof + 0.08, 0.11, LIGHT, LW * 0.5),
    // one firing port each side, with three vision blocks behind it
    line([[rear + 1.05, 1.22], [rear + 1.05, 1.56]], 0.04),
    ...[0, 1, 2].map((i) => circle(rear + 1.45 + i * 0.3, 1.5, 0.06, DARK, LW * 0.4)),
    line([[rear + 0.25, 1.06], [rear + 0.95, 1.06]], 0.09, DARK),
  ].join('');
}

function mtlb(): string {
  const rear = X0, nose = rear + 6.45, roof = 1.42;
  const glacis = nose - 1.25;        // a short sloped glacis, then a stubby nose
  const wheels = [1.15, 2.09, 3.03, 3.97, 4.91, 5.85].map((x) => rear + x - 0.32);
  return [
    // the boat hull: very low, flat roof, vertical back, short nose
    poly([[rear, 0.42], [rear, roof], [glacis, roof], [nose - 0.42, 0.96], [nose - 0.42, 0.42]]),
    tracks({ wheels, r: 0.32, idler: { x: rear + 0.2, h: 0.68, r: 0.26 },
             sprocket: { x: nose - 0.5, h: 0.76, r: 0.3 } }),
    // engine hatch let into the glacis
    line([[glacis + 0.28, roof - 0.12], [nose - 0.42, 1.02]], 0.05, DARK),
    // the small turret at the right front, carrying only a 7.62 mm PKT
    slabTurret(glacis - 0.9, glacis - 0.12, roof, 1.87, 0.14),
    barrel(glacis - 0.24, glacis + 0.34, 1.68, 0.05),
    // two large square doors in the vertical rear
    line([[rear + 0.34, 0.52], [rear + 0.34, roof - 0.08]], 0.045),
    // troop hatches along the flat roof
    ...[0, 1, 2].map((i) => line([[rear + 1.15 + i * 1.3, roof], [rear + 1.95 + i * 1.3, roof]], 0.06, DARK)),
  ].join('');
}

function s2s1(): string {
  const rear = X0, nose = rear + 7.26, roof = 1.52;
  // seven evenly spaced road wheels and no return rollers: the count that tells it from an MT-LB
  const wheels = [0, 1, 2, 3, 4, 5, 6].map((i) => rear + 0.95 + i * 0.96);
  const tf = rear + 4.55;                 // where the raked turret front meets the deck
  return [
    tracks({ wheels, r: 0.32, idler: { x: rear + 0.42, h: 0.46, r: 0.26 },
             sprocket: { x: nose - 0.42, h: 0.66, r: 0.28 } }),
    poly([[rear, 0.82], [rear, roof], [nose - 1.35, roof], [nose - 0.3, 1.16], [nose, 1.16],
          [nose, 0.82]]),
    // the short flat turret, set back over the rear two thirds
    poly([[rear + 0.82, roof], [rear + 0.92, 2.6], [tf - 0.55, 2.6], [tf, roof]]),
    // 122 mm 2A31: the tube lies forward with the muzzle about flush with the nose
    poly([[tf - 0.95, 2.22], [tf - 0.95, 1.84], [tf - 0.2, 1.84], [tf - 0.2, 2.22]], DARK),
    barrel(tf - 0.55, nose - 0.08, 2.03, 0.135, { evac: 0.55, brake: true }),
    // the large infrared searchlight beside the turret roof, and the rear door
    circle(rear + 2.1, 2.68, 0.17, LIGHT, LW * 0.6),
    line([[rear + 3.0, 2.62], [rear + 3.9, 2.62]], 0.06, DARK),
    line([[rear + 0.3, 0.95], [rear + 0.3, roof - 0.08]], 0.04),
  ].join('');
}

function d30(): string {
  // Drawn in action: the three trails pinned to the ground, the wheels jacked clear, which is
  // how a D-30 is used - the open carriage is what lets it traverse right round.
  const piv = X0 + 2.5, axis = 1.24, muzzle = piv + 3.95;
  return [
    // one trail back, two forward: in profile the forward pair reads as one
    poly([[piv - 0.22, 0.6], [piv - 2.4, 0.04], [piv - 2.4, 0.22], [piv - 0.22, 0.78]], DARK),
    poly([[piv + 0.22, 0.6], [piv + 2.25, 0.04], [piv + 2.25, 0.22], [piv + 0.22, 0.78]], DARK),
    poly([[piv - 0.19, 0.08], [piv - 0.19, 0.74], [piv + 0.19, 0.74], [piv + 0.19, 0.08]]),
    // the road wheels, jacked clear of the ground
    circle(piv + 0.78, 0.94, 0.44, RUBBER, LW * 0.8),
    circle(piv + 0.78, 0.94, 0.18, LIGHT, LW * 0.5),
    // the small shield, low between the wheels, facing the way it fires
    poly([[piv + 1.22, 0.42], [piv + 1.17, 1.0], [piv + 1.36, 1.0], [piv + 1.4, 0.42]]),
    // the trunnion standing on the carriage
    poly([[piv - 0.26, 0.74], [piv - 0.16, axis], [piv + 0.36, axis], [piv + 0.3, 0.74]]),
    // breech, then the cradle the tube runs out of
    poly([[piv - 0.82, axis - 0.3], [piv - 0.82, axis + 0.24], [piv - 0.32, axis + 0.24], [piv - 0.32, axis - 0.3]]),
    poly([[piv - 0.36, axis - 0.22], [piv - 0.36, axis + 0.2], [piv + 1.42, axis + 0.19], [piv + 1.42, axis - 0.21]]),
    // the boxy recuperator riding on top of the tube, flush with the cradle
    poly([[piv + 0.05, axis + 0.19], [piv + 0.05, axis + 0.5], [piv + 1.3, axis + 0.49], [piv + 1.3, axis + 0.18]], LIGHT),
    barrel(piv + 1.36, muzzle, axis, 0.125, { brake: true }),
  ].join('');
}

function uaz469(): string {
  const rear = X0, nose = rear + 4.025, roof = 2.015;
  const scr = nose - 1.4;                 // where the windscreen meets the bonnet
  return [
    // body tub, long flat bonnet, near-vertical windscreen, canvas top
    poly([[rear, 0.58], [rear, roof], [scr - 0.04, roof], [scr + 0.17, 1.24],
          [nose - 0.08, 1.24], [nose, 1.04], [nose, 0.74], [nose - 0.55, 0.62], [rear + 0.35, 0.58]]),
    poly([[scr + 0.02, roof - 0.07], [scr + 0.19, 1.3], [scr + 0.46, 1.3],
          [scr + 0.29, roof - 0.07]], GLASS),
    // two side windows under the canvas top
    poly([[rear + 0.5, 1.42], [rear + 0.5, roof - 0.12], [rear + 1.34, roof - 0.12],
          [rear + 1.34, 1.42]], GLASS),
    poly([[rear + 1.48, 1.42], [rear + 1.48, roof - 0.12], [rear + 2.32, roof - 0.12],
          [rear + 2.32, 1.42]], GLASS),
    // the wheels, on a 2.38 m wheelbase
    tyre(nose - 0.85, 0.39, 0.46), tyre(nose - 3.23, 0.39, 0.46),
    // the whip antenna, stepped off the body so it reads as one
    line([[rear + 0.26, roof], [rear + 0.26, 2.74]], 0.035),
  ].join('');
}

// ---- the register ------------------------------------------------------------------------

export const VEHICLES: Vehicle[] = [
  { model: 'T-55A', name: 'T-55A medium tank', length: 9.0, hull: 6.45, width: 3.27, height: 2.38,
    note: 'Five road wheels with a gap between the first and second, and no return rollers; the half-egg turret over the third wheel.',
    body: t55a() },
  { model: 'T-72M1', name: 'T-72M1 main battle tank', length: 9.53, hull: 6.95, width: 3.59, height: 2.23,
    note: 'Six evenly spaced road wheels with three return rollers, a sharply sloped glacis, and smooth fenders over the fuel and stowage bins.',
    body: t72m1() },
  { model: 'BMP-1', name: 'BMP-1 infantry fighting vehicle', length: 6.74, hull: 6.74, width: 2.94, height: 2.15,
    note: 'A low flat cone of a turret with the short, fat 73 mm, over six road wheels and three return rollers.',
    body: bmp1() },
  { model: 'BMP-2', name: 'BMP-2 infantry fighting vehicle', length: 6.72, hull: 6.72, width: 3.15, height: 2.45,
    note: 'The same hull as a BMP-1 but 30 cm taller: a circular two-man turret, set back, with the long thin 30 mm.',
    body: bmp2() },
  { model: 'BTR-60PB', name: 'BTR-60PB armoured personnel carrier', length: 7.56, hull: 7.56, width: 2.825, height: 2.31,
    note: 'Eight wheels fairly evenly spread, the trim vane stowed under the nose, and the small cone turret it shares with the BRDM-2.',
    body: btr60pb() },
  { model: 'BTR-60PU', name: 'BTR-60PU command vehicle', length: 7.56, hull: 7.56, width: 2.825, height: 2.31,
    note: 'A BTR-60 with no turret: a hatch in its place, the mast stowed along the roof, and the bent dipole antenna running round the hull.',
    body: btr60pu() },
  { model: 'BTR-70', name: 'BTR-70 armoured personnel carrier', length: 7.535, hull: 7.535, width: 2.8, height: 2.235,
    note: 'Lower and longer than a BTR-60, with a prominent gap between the second and third wheels and the trim vane stowed on top.',
    body: btr70() },
  { model: 'OT-64', name: 'OT-64 SKOT armoured personnel carrier', length: 7.44, hull: 7.44, width: 2.55, height: 2.71,
    note: 'The Czechoslovak-Polish carrier Poland used instead of the BTR-60: wedge front, flat rear, rear doors, and the turret up on an eight-sided plinth.',
    body: ot64() },
  { model: 'BRDM-2', name: 'BRDM-2 amphibious scout car', length: 5.75, hull: 5.75, width: 2.75, height: 2.31,
    note: 'Four wheels with two retractable belly wheels between them each side, a stubby bonnet over the front, and the engine at the back.',
    body: brdm2() },
  { model: 'MT-LB', name: 'MT-LB light armoured carrier', length: 6.45, hull: 6.45, width: 2.85, height: 1.87,
    note: 'The lowest thing in the company at 1.87 m: six road wheels, no return rollers, a vertical back and a small turret at the right front.',
    body: mtlb() },
  { model: '2S1', name: '2S1 Gvozdika 122 mm self-propelled howitzer', length: 7.26, hull: 7.26, width: 2.85, height: 2.72,
    note: 'Seven road wheels and no return rollers, with the 122 mm tube lying flush with the bow and a double-baffle muzzle brake.',
    body: s2s1() },
  { model: 'D-30', name: 'D-30 122 mm towed howitzer', length: 5.4, hull: 5.4, width: 1.9, height: 1.6,
    note: 'In action on its three trails, wheels jacked clear, so it traverses right round; the boxy recuperator sits above the tube.',
    body: d30() },
  { model: 'UAZ-469', name: 'UAZ-469 command car', length: 4.025, hull: 4.025, width: 1.805, height: 2.015,
    note: 'Four metres of light 4x4 next to six and a half of tank: flat bonnet, upright windscreen, spare wheel on the back.',
    body: uaz469() },
];

/** Models the rules name that are drawn by another model's profile, being the same shape. */
const ALIASES: Record<string, string> = {
  'T-72M': 'T-72M1',   // Gary's: the T-72M and T-72M1 differ in the rangefinder, not the shape
  'T-55': 'T-55A',     // the same shape in profile; a T-55AM is not, so it is left out
  'BWP-1': 'BMP-1',    // the Polish name for the BMP-1
  'SKOT': 'OT-64',
  'SKOT-2A': 'OT-64',
  'D-30A': 'D-30',
};

const BY_MODEL = new Map<string, Vehicle>(VEHICLES.map((v) => [v.model, v]));

/**
 * The vehicle an equipment string names: "4x T-55A" -> the T-55A, "UAZ-469, R-145 radio" ->
 * the UAZ-469, "3x D-30 howitzers" -> the D-30. Returns null when nothing is drawn for it
 * yet, and the caller simply shows the text as before.
 */
export function vehicleFor(equipment: string | undefined): Vehicle | null {
  if (!equipment) return null;
  const s = equipment.replace(/^\s*\d+\s*x\s*/i, '').trim();
  if (!s || /^\d+\s*men$/i.test(s)) return null;
  let best: Vehicle | null = null;
  let bestLen = 0;
  for (const [name, target] of [...BY_MODEL.keys(), ...Object.keys(ALIASES)]
    .map((k) => [k, ALIASES[k] ?? k] as const)) {
    if (!s.startsWith(name)) continue;
    // The name has to end where the model name ends, or "2S1" would claim a 2S12 and
    // "T-55A" a T-55AM, which is a visibly different tank.
    const next = s[name.length];
    if (next && /[0-9A-Za-z-]/.test(next)) continue;
    const v = BY_MODEL.get(target);
    if (v && name.length > bestLen) { best = v; bestLen = name.length; }
  }
  return best;
}

/** The side profile as inline SVG, to the shared scale, with a scale bar in metres. */
/** The scale bar's length in metres. The caption says what it is: SVG text would scale with
 *  the drawing and be unreadable in a narrow panel. */
export const SCALE_BAR_M = 5;

export function vehicleSvg(v: Vehicle, label = true): string {
  const bar = SCALE_BAR_M;
  const scale = `
    <g class="veh-scale">
      <path d="M${n(X0)} ${n(GROUND + 0.3)} L${n(X0 + bar)} ${n(GROUND + 0.3)}" stroke-width="0.035"/>
      <path d="M${n(X0)} ${n(GROUND + 0.18)} L${n(X0)} ${n(GROUND + 0.42)}" stroke-width="0.035"/>
      <path d="M${n(X0 + bar)} ${n(GROUND + 0.18)} L${n(X0 + bar)} ${n(GROUND + 0.42)}" stroke-width="0.035"/>
    </g>`;
  return `<svg class="veh" viewBox="0 0 ${n(BOX_W)} ${n(BOX_H)}" role="img" aria-label="${v.name}, drawn to scale">
    <path class="veh-ground" d="M0 ${n(GROUND)} L${n(BOX_W)} ${n(GROUND)}" stroke-width="0.03"/>
    ${v.body}${label ? scale : ''}
  </svg>`;
}
