// Loads the map for drawing: the same .murkz the game runs on, read by the same simulation
// module (murks.wasm) in the browser. A generated map (server tests) comes as raw hexes.

import { MurksSim, murkzStream } from '../../shared/murks.ts';
import type { MapInfo } from '../../shared/protocol.ts';
import { HexGrid } from '../../shared/hex.ts';

export interface LoadedMap {
  info: MapInfo;
  grid: HexGrid;
}

export type Status = (text: string) => void;

export async function fetchBytes(url: string, label: string, status: Status): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let done = 0;
  const mb = (n: number) => (n / 1048576).toFixed(1);
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    parts.push(r.value);
    done += r.value.length;
    status(`${label} ${mb(done)}${total ? ' of ' + mb(total) : ''} MB`);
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

// The simulation module. Compiled from bytes, so it works whatever type the host serves it as.
export async function loadSim(wasmUrl: string, status: Status): Promise<MurksSim> {
  const bytes = await fetchBytes(wasmUrl, 'Loading the simulation', status);
  return MurksSim.create(await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>));
}

// The alpha carries the map as JSON ({"format", "size", "data": base64 of the .murkz}) because
// static hosts such as claude.ai artifacts only serve known file types.
function fromBase64(b64: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (native) return native(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// A .murkz (or its .json wrapping) into a simulation; the map for drawing comes back.
export async function loadMapInto(sim: MurksSim, mapUrl: string, status: Status): Promise<LoadedMap> {
  let bytes = await fetchBytes(mapUrl, 'Loading the map', status);
  status('Unpacking the map');
  if (mapUrl.split('?')[0].endsWith('.json')) {
    const wrapped = JSON.parse(new TextDecoder().decode(bytes)) as { format: string; size: number; data: string };
    if (wrapped.format !== 'MURKSZ01 base64') throw new Error('not a Murks map');
    bytes = fromBase64(wrapped.data);
    if (bytes.length !== wrapped.size) throw new Error('map file damaged');
  }
  const { size, zlib } = murkzStream(bytes);
  const raw = await inflate(zlib);
  if (raw.length !== size) throw new Error('map file damaged');
  status('Reading the map');
  if (!sim.loadMap(raw)) throw new Error('the simulation could not read the map');
  const info = sim.mapInfo();
  return { info, grid: new HexGrid(info.chunks_x, info.chunks_y, sim.hexes()) };
}

// Server mode: the map the server runs (its file, or its hexes for a generated map).
export async function loadServerMap(file: string, status: Status): Promise<LoadedMap> {
  const meta = await (await fetch('/map/info.json')).json();
  if (meta.generated) {
    const info: MapInfo = meta;
    const bytes = await fetchBytes(`/map/${encodeURIComponent(file)}`, 'Loading the map', status);
    return { info, grid: new HexGrid(info.chunks_x, info.chunks_y, bytes) };
  }
  const sim = await loadSim('/murks.wasm', status);
  return loadMapInto(sim, `/map/${encodeURIComponent(file)}`, status);
}
