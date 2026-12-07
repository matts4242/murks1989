# Putting Murks 1989 on spiralnet.io

Murks 1989 is a browser game. Players get it at **https://murks.spiralnet.io** (also
**https://spiralnet.io/murks/**), and it is built from this repository's `web/` folder. The
Godot client (`game/`, `extension/`, `SConstruct`, `godot-cpp/`) is retired: it is not
what players get, and it is not exported or deployed anywhere.

Merging into this repository does **not** update the site. spiralnet.io is a different
repository, [matts4242/spiraloutweb](https://github.com/matts4242/spiraloutweb) (private).
Hostinger deploys that repository's `main` on every push. Every release of Murks goes
through a pull request on spiraloutweb that the owner merges.

## What the web game is

| Part | Where | What it is |
| --- | --- | --- |
| Simulation | `core/` | The C++ rules, with no engine dependency. |
| C interface | `core/wasm/murks_api.cpp` | `mk_*` exports for JavaScript; answers are JSON read with `mk_text` / `mk_text_len`. |
| WebAssembly build | `core/wasm/build.sh` | Compiles the core with wasi-sdk 25 as a reactor module and writes `web/server/murks.wasm` (about 0.7 MB). |
| Shared code | `web/shared/` | `murks.ts` (loads the wasm through a small WASI shim, `MurksSim`), `room.ts` (the game room), `protocol.ts`, `hex.ts`. |
| Client | `web/client/` | TypeScript and Vite: separate phone and desktop layouts, IndexedDB saves, an installable app (manifest and service worker). |
| Server | `web/server/` | Node HTTP and WebSocket server for real-time multiplayer (port 8089). **It is not deployed to spiralnet.** |
| Map | `game/data/poland_1989.murkz` | The baked map (about 6.7 MB), copied into the build. |
| Tests | `web/test/` | `npm test` (two players through the real server), `alpha.ts` (headless Chrome: desktop, phone portrait and landscape), `offline.ts`, `screenshots.ts`. |

spiralnet.io has static hosting only, so the site runs the single-player alpha: the
simulation runs inside the page, and the Node server is not used.

## Where things stand (6 December 2026)

- **`web/` is not on GitHub yet.** It was built in a Claude Cowork session on the
  branches `web-trial`, then `mobile-ui`, then `mobile-full`. The latest commit is `e807a71`,
  "Web alpha 0.5: map tools (MRK-56) and field garages that build tanks and mech vehicles
  (MRK-73)". Those branches were never pushed. They exist only in the git bundle
  `murks1989-mobile-full.bundle` (28 MB) that the session handed over. To push them, see
  "First time: bring `web/` into this repository" below.
- **Live:** alpha 0.4 (spiraloutweb PR #73, merged 5 December 2026).
- **Waiting:** alpha 0.5 is in spiraloutweb PR #76 (branch `murks-alpha-0.5`, built from
  `mobile-full` at `e807a71`). It is open until the owner merges it.

## First time: bring `web/` into this repository

Do this once.

1. Push the branches from the bundle:

   ```sh
   cd murks1989
   git fetch /path/to/murks1989-mobile-full.bundle \
     'refs/heads/*:refs/remotes/bundle/*'
   git branch -r | grep bundle/          # web-trial, mobile-ui, mobile-full
   git push origin bundle/mobile-full:refs/heads/mobile-full
   ```

   `mobile-full` contains `web-trial` and `mobile-ui`, so pushing it is enough.

2. Open a pull request from `mobile-full` into `main`. It will conflict in `core/`.
   `mobile-full` branched from an older `main`. Since then, `main` has gained officers, fire
   plans, no-fire areas, HQ links (MRK-36) and real 1989 weather, and the web branch has
   added its own core changes (the C interface, follow in formation, field garages, map
   tools). Resolve the conflicts as follows:
   - Keep both sets of rules.
   - Give the save format one new version number above both sides: `main` is at v20 and the
     web branch at v23, so the merged format is v24 (`kSaveMagic` in `core/src/sim.cpp`).
     Update the tests that check the refused older version.
   - Rebuild `murks.wasm` and run every test listed under "Release" below.
   - Expose the new rules (officers, fire plans and so on) through `murks_api.cpp`. That can
     come in later pull requests.

3. After the merge, `web/` on `main` is the game. Work on the Godot client stops.

## Release: from a merged change to the live site

Run these steps after a web change is merged into `main` and the owner wants it live. Every
step is a command, except the pull request at the end, which the owner merges.

### 1. Tools

- **Node.js** with npm. `cd web && npm ci` installs the client, server and test packages.
- **wasi-sdk 25**, to compile the core:

  ```sh
  curl -LO https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz
  tar xf wasi-sdk-25.0-x86_64-linux.tar.gz -C ~/tools
  ```

- **CMake** and a C++17 compiler, for the native rules tests.
- **Google Chrome or Chromium**, for the browser tests (puppeteer-core drives it).

### 2. Version

Raise `VERSION` in `web/client/src/main.ts` (for example `'alpha 0.6'`). The title screen
shows it, and the spiralnet page and the pull request use the same number. Do this in the
murks1989 change itself, before it is merged.

### 3. Build and test in murks1989

```sh
git checkout main && git pull

# Rules tests (native)
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j
for t in build/*_test; do "$t" > /dev/null || echo "FAILED: $t"; done

# The simulation as WebAssembly -> web/server/murks.wasm
WASI_SDK=~/tools/wasi-sdk-25.0-x86_64-linux core/wasm/build.sh

cd web
npm ci
npm test                                   # two players through the real server
npm run build:alpha
CHROME=/usr/bin/google-chrome npm run test:alpha
npm run build:site                         # -> web/client/dist-site/
DIST=client/dist-site CHROME=/usr/bin/google-chrome npm run test:alpha
```

Every check must pass. `build:site` is the spiralnet build. It is the plain alpha plus the
spiralnet head: canonical URL, share preview tags, the cookieless Matomo snippet, a link back
to the wargaming page, and the service worker. It ships `poland_1989.murkz` only, without
the JSON copy of the map. The files are fetched with `?v=` set to a hash of the wasm and the
map, so browsers never mix an old map with a new simulation.

`web/client/dist-site/` contains `index.html`, `assets/` (hashed JS and CSS),
`murks.wasm`, `poland_1989.murkz`, `sw.js`, `manifest.webmanifest` and the icons.

### 4. Copy the build into spiraloutweb

```sh
git clone https://github.com/matts4242/spiraloutweb
cd spiraloutweb
git checkout -b murks-alpha-0.6 origin/main

# Replace murks/ with the build, keeping murks/.htaccess
find murks -mindepth 1 -maxdepth 1 ! -name .htaccess -exec rm -rf {} +
cp -r ../murks1989/web/client/dist-site/. murks/
git status --short murks/            # old assets deleted, new ones added, .htaccess untouched
```

- **Never delete or change `murks/.htaccess`.** It sets the security headers and the MIME
  types for `.wasm`, `.murkz` and the manifest. It also stops browsers caching `sw.js` and
  `index.html`, which is how installed copies of the app pick up an update.
- Update the version and date in the Murks 1989 section of `wargaming/index.html`, with a
  line on what is new.
- Replace `img/murks-card.jpg` (the share preview) only if the game's look has changed.
- `.gitattributes` already marks `*.wasm` and `*.murkz` as binary.

Test the copied files with the same browser test. From `murks1989/web`:

```sh
DIST=../../spiraloutweb/murks CHROME=/usr/bin/google-chrome npm run test:alpha
```

(`DIST` is the folder to serve. Adjust the relative path to where spiraloutweb was cloned.)

### 5. The spiraloutweb pull request

Commit with the title `Murks 1989 alpha 0.N: <the headline features>`. Push the branch and
open a pull request into `main`. Open it ready for review, not as a draft, as for #69, #71,
#73 and #76. In the body, cover:

- what is new, in player terms;
- **Files:** `murks/` replaced with `web/client/dist-site/` from murks1989 `main` at
  `<commit>`, with `murks/.htaccess` kept; `wargaming/index.html` updated to version 0.N;
- **Saves:** whether the save format changed. If it did, a save from the previous version
  cannot be loaded; the game says so and starts a new game;
- **Tested:** which checks ran against the copied files, and how many passed.

**Claude does not merge spiraloutweb pull requests.** The owner merges them.

### 6. After the owner merges

Hostinger deploys `main` within a minute or two:

- `murks/` goes to `public_html/murks`;
- `murks.spiralnet.io` uses that folder as its document root, and `spiralnet.io/murks/`
  reaches the same files.

Open https://murks.spiralnet.io and check the version on the title screen. An installed copy
updates the next time it starts.

## Things not to do

- Don't deploy the Godot client or a Godot web export. The Godot export that was proposed in
  murks1989 PR #22 was dropped (its last version is commit `f4072ae`).
- Don't push the Node server (`web/server`) to spiralnet. Multiplayer needs a host that runs
  Node, which spiralnet.io does not provide today.
- Don't commit build output (`web/client/dist*`) to this repository. The built files belong
  in spiraloutweb's `murks/`.
- Don't push directly to spiraloutweb `main`. Always open a pull request.

## Automating this later (not set up)

A GitHub Actions workflow in this repository could run on pushes to `main` that touch `web/`
or `core/`. It would carry out steps 3 to 5 and open the spiraloutweb pull request for the
owner to merge. It would need a token that can push branches to spiraloutweb, stored as a
repository secret. Until the owner sets that up, follow the steps above by hand.
