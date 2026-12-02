// Builds the browser client.
//   npm run build         -> client/dist, served by the game server (MRK-46)
//   npm run build:alpha   -> client/dist-alpha: the single-player alpha (MRK-50), a folder of
//                            static files (page, murks.wasm, the map) that works from any host
// For live editing, run the server (npm start) and then "npm run dev": Vite forwards the game's
// paths to it.
import { defineConfig, type Plugin } from 'vite';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const server = 'http://localhost:8089';

// The alpha carries the simulation and the map beside the page. The map goes as JSON (the
// .murkz in base64): static hosts such as claude.ai artifacts serve only known file types.
function gameFiles(outDir: string): Plugin {
  return {
    name: 'murks-game-files',
    closeBundle() {
      copyFileSync(here('../server/murks.wasm'), `${outDir}/murks.wasm`);
      const map = readFileSync(here('../../game/data/poland_1989.murkz'));
      writeFileSync(`${outDir}/poland_1989.map.json`,
        JSON.stringify({ format: 'MURKSZ01 base64', size: map.length, data: map.toString('base64') }));
    },
  };
}

export default defineConfig(({ mode }) => {
  const alpha = mode === 'alpha';
  const outDir = here(alpha ? './dist-alpha' : './dist');
  return {
    root: here('.'),
    base: alpha ? './' : '/',
    build: { outDir, emptyOutDir: true, target: 'es2022' },
    plugins: alpha ? [gameFiles(outDir)] : [],
    server: {
      proxy: {
        '/ws': { target: server, ws: true },
        '/map': server,
        '/murks.wasm': server,
      },
    },
  };
});
