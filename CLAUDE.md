# Murks 1989: notes for Claude

- **Murks 1989 is a browser game, not a Godot project.** The game players get is `web/`. It
  has a TypeScript client and a Node multiplayer server, and the C++ core in `core/` is
  compiled to WebAssembly by `core/wasm/build.sh` (wasi-sdk 25). The Godot client (`game/`,
  `extension/`, `SConstruct`, `godot-cpp/`) is retired: don't add features to it, export
  it or deploy it.
- `web/` is on `main` (merged from `mobile-full` on 7 December 2026). The save format is
  v24. Officers and Insist are in the browser (MRK-74, alpha 0.7), and so are the sandbox
  (MRK-57, alpha 0.8), civilians (MRK-75, alpha 0.9) and each platoon's vehicles drawn to
  scale (MRK-77, alpha 0.10). HQ links (MRK-36) run in the rules but aren't in the
  browser's interface (`core/wasm/murks_api.cpp`, `web/`) yet; that is planned on the work
  board as MRK-76.
- **Vehicle drawings** live in `web/client/src/vehicles.ts`, authored in metres in one
  shared box so sizes compare. Their sources, the measurements and the decisions behind
  them (why a T-55AM gets no drawing, why the D-30 is drawn deployed) are in
  `docs/vehicles/reference.md`. Sourced photographs of the real vehicles, freely licensed
  only, are in `docs/vehicles/images/<model>/` with a `SOURCES.md` each; nothing there is
  built into the game or copied to the site.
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
  9 December). Three releases have piled up behind it, each superseding the last because
  the owner hadn't merged the one before: 0.8 (the sandbox) in PR #86, then 0.9
  (civilians) in PR #92, now **0.10 (vehicle profiles) in spiraloutweb PR #93**, built
  fresh from spiraloutweb `main` and carrying 0.8, 0.9 and 0.10 together. #86 and #92 are
  both closed unmerged, so **#93 is the only Murks pull request open there**. PR #76
  (alpha 0.5) was also closed unmerged.
- Owner's standing rules: realism over balance, always; plan changes on the project work
  board before coding; focus on the sandbox and tests.
