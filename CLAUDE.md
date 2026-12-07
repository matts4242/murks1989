# Murks 1989: notes for Claude

- **Murks 1989 is a browser game, not a Godot project.** The game players get is `web/`. It
  has a TypeScript client and a Node multiplayer server, and the C++ core in `core/` is
  compiled to WebAssembly by `core/wasm/build.sh` (wasi-sdk 25). The Godot client (`game/`,
  `extension/`, `SConstruct`, `godot-cpp/`) is retired: don't add features to it, export
  it or deploy it.
- `web/` is on `main` (merged from `mobile-full` on 7 December 2026). The save format is
  v24. Officers and HQ links (MRK-36) run in the rules but aren't in the browser's
  interface (`core/wasm/murks_api.cpp`, `web/`) yet.
- **Publishing to spiralnet.io** (murks.spiralnet.io): follow `docs/deploy-spiralnet.md`.
  In short: build `web/client/dist-site/` with `npm run build:site`, copy it into
  `murks/` in matts4242/spiraloutweb (keep `murks/.htaccess`), and open a spiraloutweb pull
  request. **Never merge spiraloutweb pull requests.** The owner merges them, and Hostinger
  deploys that repository's `main`.
- Owner's standing rules: realism over balance, always; plan changes on the project work
  board before coding; focus on the sandbox and tests.
