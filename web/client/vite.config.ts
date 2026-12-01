// Builds the browser client into client/dist (served by the game server). For live editing,
// run the server (npm start) and then "npm run dev": Vite forwards the game's paths to it.
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const server = 'http://localhost:8089';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
  server: {
    proxy: {
      '/ws': { target: server, ws: true },
      '/map': server,
      '/murks.wasm': server,
    },
  },
});
