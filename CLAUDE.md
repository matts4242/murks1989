# Murks 1989: notes for Claude

- **Murks 1989 is a browser game, not a Godot project.** The game players get is `web/`. It
  has a TypeScript client and a Node multiplayer server, and the C++ core in `core/` is
  compiled to WebAssembly by `core/wasm/build.sh` (wasi-sdk 25). The Godot client (`game/`,
  `extension/`, `SConstruct`, `godot-cpp/`) is retired: don't add features to it, export
  it or deploy it.
- `web/` is on `main` (merged from `mobile-full` on 7 December 2026). The save format is
  v24. Officers and Insist are in the browser (MRK-74, alpha 0.7), and so are the sandbox
  (MRK-57, alpha 0.8) and civilians (MRK-75, alpha 0.9). HQ links (MRK-36) run in
  the rules but aren't in the browser's interface (`core/wasm/murks_api.cpp`, `web/`) yet;
  that is planned on the work board as MRK-76 (alpha 0.10).
- **Always publish to spiralnet.io (murks.spiralnet.io). The owner asked for this on
  8 December 2026.** Every change to the game (`core/` or `web/`) that is merged into `main`
  goes on to the site in the same session, without waiting to be asked:
  1. In the change itself, raise `VERSION` in `web/client/src/main.ts` (alpha 0.6 → 0.7 → ...).
  2. After the merge, follow `docs/deploy-spiralnet.md`, "Release". Build
     `web/client/dist-site/` with `npm run build:site` and test it. Copy it into `murks/`
     in matts4242/spiraloutweb (keep `murks/.htaccess`), update the version and date in
     `wargaming/index.html`, and open a spiraloutweb pull request.
  3. Tell the owner the pull request's number and that the site changes only when they
     merge it. If an older Murks pull request is still open there, build the new one from
     spiraloutweb `main` anyway, cover everything since the live version in its notes, and
     say which pull request it replaces.

  **Never merge spiraloutweb pull requests.** The owner merges them, and Hostinger deploys
  that repository's `main`.
- **Live version:** see "Murks 1989" in spiraloutweb `main`'s `wargaming/index.html`
  ("early alpha (0.N, date)"), or the title screen at https://murks.spiralnet.io. On
  14 December 2026 the site was still on alpha 0.7 (Insist, spiraloutweb PR #83, merged
  9 December). PR #76 (alpha 0.5) was closed unmerged. Alpha 0.8 (the sandbox, murks1989
  PR #27) sat unmerged in spiraloutweb PR #86, so alpha 0.9 (civilians, murks1989 PR #29)
  went out as spiraloutweb PR #92, which carries 0.8 and 0.9 together and replaces #86:
  close #86 rather than merge it.
- Owner's standing rules: realism over balance, always; plan changes on the project work
  board before coding; focus on the sandbox and tests.
