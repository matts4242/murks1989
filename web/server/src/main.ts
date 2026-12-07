// Murks 1989 game server (MRK-46): one game, run in real time, for up to two players.
//
//   npm run build && npm start          then open http://localhost:8089 in two browsers
//
// Serves the built client (client/dist), the map file and murks.wasm, and the game itself on
// a WebSocket at /ws. Settings by environment variable:
//   PORT      8089
//   MAP       ../game/data/poland_1989.murkz   (a .murkz baked map)
//   SCENARIO  contract | test | three-way       (default contract)
//   HOSTILES  extra hostile bands for the contract (default 24, as in the Godot game)
//   GENERATE  "seed,chunksX,chunksY": a procedural map instead of MAP (tests)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { dirname, join, normalize, extname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { MurksSim, Scenario, murkzStream } from '../../shared/murks.ts';
import type { ClientMessage } from '../../shared/protocol.ts';
import { Room } from '../../shared/room.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..', '..');
const PORT = Number(process.env.PORT ?? 8089);
const MAP = process.env.MAP ?? join(webDir, '..', 'game', 'data', 'poland_1989.murkz');
const SCENARIOS: Record<string, Scenario> = { contract: Scenario.Contract, test: Scenario.Test, 'three-way': Scenario.ThreeWay };
const SCENARIO = process.env.SCENARIO ?? 'contract';
const HOSTILES = Number(process.env.HOSTILES ?? 24);
const GENERATE = process.env.GENERATE;
const WASM = join(webDir, 'server', 'murks.wasm');
const CLIENT = join(webDir, 'client', 'dist');

async function main(): Promise<void> {
  const t0 = performance.now();
  const module = await WebAssembly.compile(readFileSync(WASM));
  const sim = await MurksSim.create(module);
  let mapName: string;
  let mapFile: Uint8Array | null = null;
  if (GENERATE) {
    const [seed, cx, cy] = GENERATE.split(',').map(Number);
    sim.generate(seed, cx, cy);
    mapName = 'generated';
  } else {
    mapFile = new Uint8Array(readFileSync(MAP));
    const { size, zlib } = murkzStream(mapFile);
    const raw = new Uint8Array(inflateSync(zlib));
    if (raw.length !== size || !sim.loadMap(raw)) throw new Error(`could not load the map ${MAP}`);
    mapName = basename(MAP);
  }
  if (!(SCENARIO in SCENARIOS)) throw new Error(`unknown SCENARIO ${SCENARIO}`);
  sim.setup(SCENARIOS[SCENARIO], SCENARIO === 'contract' ? HOSTILES : 0);
  const info = sim.mapInfo();
  console.log(`map ${info.name} ${info.cols}x${info.rows}, scenario ${SCENARIO}, ready in ${Math.round(performance.now() - t0)} ms`);

  const room = new Room(sim, mapName, SCENARIO);
  room.start();

  // A generated map has no file for the browser: it gets the hexes from the server instead.
  const generatedHexes = GENERATE ? Buffer.from(sim.hexes()) : null;

  const server = createServer((req, res) => serve(req, res, mapName, mapFile, generatedHexes, info));
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  wss.on('connection', (ws) => {
    const player = room.connect({ send: (t) => ws.send(t), isOpen: () => ws.readyState === ws.OPEN });
    ws.on('message', (data) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      try {
        room.handle(player, msg);
      } catch (e) {
        console.error('message', msg.t, 'failed:', e); // one bad message must not end the game
      }
    });
    ws.on('close', () => room.disconnect(player));
  });

  // Ping so dead connections free their seat.
  setInterval(() => {
    for (const ws of wss.clients) ws.ping();
  }, 20000);

  server.listen(PORT, () => console.log(`Murks 1989 server on http://localhost:${PORT}`));
  const shutdown = () => {
    room.stop();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};

function serve(req: IncomingMessage, res: ServerResponse, mapName: string, mapFile: Uint8Array | null,
               hexes: Buffer | null, info: object): void {
  const url = new URL(req.url ?? '/', 'http://x');
  const path = decodeURIComponent(url.pathname);
  if (path === '/murks.wasm') return sendFile(res, WASM);
  if (path === '/map/info.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify({ file: mapName, generated: !mapFile, ...info }));
  }
  if (path === `/map/${mapName}`) {
    if (mapFile) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'public, max-age=86400' });
      return void res.end(mapFile);
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return void res.end(hexes);
  }
  // The built client.
  let file = normalize(join(CLIENT, path === '/' ? 'index.html' : path));
  if (!file.startsWith(CLIENT)) {
    res.writeHead(403);
    return void res.end();
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(CLIENT, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return void res.end('Client not built: run "npm run build" in web/.');
  }
  sendFile(res, file);
}

function sendFile(res: ServerResponse, file: string): void {
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
