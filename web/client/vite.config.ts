// Builds the browser client.
//   npm run build         -> client/dist, served by the game server (MRK-46)
//   npm run build:alpha   -> client/dist-alpha: the single-player alpha (MRK-50), a folder of
//                            static files (page, murks.wasm, the map) that works from any host
//   npm run build:site    -> client/dist-site: the alpha for spiralnet.io (murks.spiralnet.io):
//                            plus the site's head (canonical, share previews, cookieless
//                            Matomo) and a link back to its wargaming page
// For live editing, run the server (npm start) and then "npm run dev": Vite forwards the game's
// paths to it.
import { defineConfig, type Plugin } from 'vite';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const server = 'http://localhost:8089';

// The alpha carries the simulation and the map beside the page: the .murkz itself, and (for
// hosts that serve only known file types, such as claude.ai artifacts) the same as base64 JSON.
// The page tries the .murkz first.
function gameFiles(outDir: string, json: boolean): Plugin {
  return {
    name: 'murks-game-files',
    closeBundle() {
      copyFileSync(here('../server/murks.wasm'), `${outDir}/murks.wasm`);
      const map = readFileSync(here('../../game/data/poland_1989.murkz'));
      writeFileSync(`${outDir}/poland_1989.murkz`, map);
      if (json) {
        writeFileSync(`${outDir}/poland_1989.map.json`,
          JSON.stringify({ format: 'MURKSZ01 base64', size: map.length, data: map.toString('base64') }));
      }
    },
  };
}

// spiralnet.io's head, after the page's own <title>.
function siteHead(): Plugin {
  return {
    name: 'murks-site-head',
    transformIndexHtml(html) {
      return html.replace('</title>', '</title>\n' + readFileSync(here('./site-head.html'), 'utf8').trim());
    },
  };
}

export default defineConfig(({ mode }) => {
  const site = mode === 'site';
  const alpha = mode === 'alpha' || site;
  const outDir = here(site ? './dist-site' : alpha ? './dist-alpha' : './dist');
  return {
    root: here('.'),
    base: alpha ? './' : '/',
    build: { outDir, emptyOutDir: true, target: 'es2022' },
    plugins: site ? [gameFiles(outDir, false), siteHead()] : alpha ? [gameFiles(outDir, true)] : [],
    server: {
      proxy: {
        '/ws': { target: server, ws: true },
        '/map': server,
        '/murks.wasm': server,
      },
    },
  };
});
