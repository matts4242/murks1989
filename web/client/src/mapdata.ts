// Loads the map for drawing: the same .murkz the server runs on, read by the same
// simulation module (murks.wasm) in the browser. A generated map (tests) comes as raw hexes.

import { MurksSim, murkzStream } from '../../shared/murks.ts';
import type { MapInfo } from '../../shared/protocol.ts';
import { HexGrid } from '../../shared/hex.ts';

export interface LoadedMap {
  info: MapInfo;
  grid: HexGrid;
}

async function fetchBytes(url: string, progress: (done: number, total: number) => void): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let done = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    parts.push(r.value);
    done += r.value.length;
    progress(done, total);
  }
  const out = new Uint8Array(done);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function inflate(zlib: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([zlib as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function loadMap(file: string, status: (text: string) => void): Promise<LoadedMap> {
  const meta = await (await fetch('/map/info.json')).json();
  const mb = (n: number) => (n / 1048576).toFixed(1);
  const bytes = await fetchBytes(`/map/${encodeURIComponent(file)}`, (d, t) =>
    status(`Loading the map ${mb(d)}${t ? ' of ' + mb(t) : ''} MB`));
  if (meta.generated) {
    const info: MapInfo = meta;
    return { info, grid: new HexGrid(info.chunks_x, info.chunks_y, bytes) };
  }
  status('Unpacking the map');
  const { size, zlib } = murkzStream(bytes);
  const raw = await inflate(zlib);
  if (raw.length !== size) throw new Error('map file damaged');
  status('Reading the map');
  const module = await WebAssembly.compileStreaming(fetch('/murks.wasm'));
  const sim = await MurksSim.create(module);
  if (!sim.loadMap(raw)) throw new Error('the simulation could not read the map');
  const info = sim.mapInfo();
  return { info, grid: new HexGrid(info.chunks_x, info.chunks_y, sim.hexes()) };
}
