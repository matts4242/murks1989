// Vehicle profiles in the browser (MRK-77): the drawings in client/src/vehicles.ts.
// They are authored in metres in one shared box, so the checks here are about that contract -
// nothing leaves the box, each drawing is as long as its own data says, and the model that a
// platoon's equipment string picks out is the right one.
//   npm test   (runs after the sandbox test)

import { BOX_H, BOX_W, SCALE_BAR_M, VEHICLES, vehicleFor, vehicleSvg } from '../client/src/vehicles.ts';

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures++;
}

/** Every x and y the drawing touches, so a stray shape outside the box is caught. */
function extent(svg: string): { x0: number; x1: number; y0: number; y1: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  // The ground rule and the scale bar span the whole box by design; measure the vehicle only.
  const body = svg.replace(/<path class="veh-[a-z]+"[^>]*>/g, '').replace(/<g class="veh-scale">[\s\S]*?<\/g>/g, '');
  for (const m of body.matchAll(/ d="([^"]+)"/g)) {
    const nums = (m[1].match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
    for (let i = 0; i + 1 < nums.length; i += 2) { xs.push(nums[i]); ys.push(nums[i + 1]); }
  }
  for (const m of body.matchAll(/<circle cx="(-?[\d.]+)" cy="(-?[\d.]+)" r="(-?[\d.]+)"/g)) {
    const [cx, cy, r] = [Number(m[1]), Number(m[2]), Number(m[3])];
    xs.push(cx - r, cx + r); ys.push(cy - r, cy + r);
  }
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

check(VEHICLES.length >= 13, `${VEHICLES.length} vehicles are drawn`);
check(new Set(VEHICLES.map((v) => v.model)).size === VEHICLES.length, 'no model is listed twice');

// The D-30 is drawn in action, trails splayed on the ground, not folded for towing, so it
// covers more ground than its 5.4 m travelling length. Everything else is drawn as it drives.
const DEPLOYED = new Set(['D-30']);

for (const v of VEHICLES) {
  const svg = vehicleSvg(v, false);
  check(/^<svg class="veh"/.test(svg) && svg.trim().endsWith('</svg>'), `${v.model}: one <svg> element`);
  check(!/NaN|undefined|Infinity/.test(svg), `${v.model}: no NaN or undefined in the geometry`);
  check(svg.includes(`viewBox="0 0 ${BOX_W} ${BOX_H}"`), `${v.model}: the shared viewBox, so the scales compare`);
  check(svg.includes(v.name), `${v.model}: names itself for a screen reader`);

  const e = extent(svg);
  check(e.x0 >= -0.01 && e.x1 <= BOX_W + 0.01, `${v.model}: stays inside the box across (${e.x0.toFixed(2)}-${e.x1.toFixed(2)} of ${BOX_W})`);
  check(e.y0 >= -0.01 && e.y1 <= BOX_H + 0.01, `${v.model}: stays inside the box up and down (${e.y0.toFixed(2)}-${e.y1.toFixed(2)} of ${BOX_H})`);

  if (!DEPLOYED.has(v.model)) {
    const drawn = e.x1 - e.x0;
    check(Math.abs(drawn - v.length) <= 0.6, `${v.model}: drawn ${drawn.toFixed(2)} m against the ${v.length} m it claims`);
  }
  check(v.hull <= v.length + 0.01, `${v.model}: the hull is no longer than the whole vehicle`);
  check(v.width > 0 && v.height > 0 && v.note.length > 10, `${v.model}: carries its width, height and a recognition note`);
}

// The scale bar has to fit, and only appears when asked for.
check(SCALE_BAR_M < BOX_W, `the ${SCALE_BAR_M} m scale bar fits the box`);
const t55 = VEHICLES.find((v) => v.model === 'T-55A')!;
check(vehicleSvg(t55, true).includes('veh-scale'), 'the scale bar is drawn when the caption carries its length');
check(!vehicleSvg(t55, false).includes('veh-scale'), 'and left out when it is not');

// The equipment strings the rules actually hand out.
const picks: [string, string | null][] = [
  ['4x T-55A', 'T-55A'], ['3x T-55A', 'T-55A'], ['T-55', 'T-55A'],
  ['3x T-72M', 'T-72M1'], ['3x BMP-1', 'BMP-1'], ['3x BMP-2', 'BMP-2'],
  ['3x BTR-60PB', 'BTR-60PB'], ['BTR-60PU', 'BTR-60PU'], ['3x BTR-70', 'BTR-70'],
  ['OT-64', 'OT-64'], ['2x BRDM-2', 'BRDM-2'], ['MT-LB', 'MT-LB'],
  ['4x 2S1 Gvozdika', '2S1'], ['3x 2S1', '2S1'], ['3x D-30 howitzers', 'D-30'],
  ['122 mm howitzer D-30A', null], ['D-30A', 'D-30'],
  ['UAZ-469, R-145 radio', 'UAZ-469'],
  // Nothing is drawn for these yet, and a wrong drawing would be worse than none.
  ['BMP-3', null], ['BTR-80', null], ['BTR-50PK', null], ['T-54', null], ['2S19', null],
  // The near misses that a plain prefix match would get wrong.
  ['2S12', null], ['120 mm mortar 2S12', null], ['T-55AM', null], ['BTR-60', null],
  // Not vehicles at all.
  ['35 men', null], ['', null], [undefined as unknown as string, null],
];
for (const [equip, want] of picks) {
  const got = vehicleFor(equip)?.model ?? null;
  check(got === want, `"${equip}" -> ${want ?? 'no drawing'}${got === want ? '' : ` (got ${got ?? 'none'})`}`);
}

console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
