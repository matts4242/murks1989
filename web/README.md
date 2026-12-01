# Murks 1989 on the web (work board MRK-46)

The trial of the web version: the same C++ simulation as the Godot game, compiled to
WebAssembly, running on a Node server; browsers draw what their side knows and send orders.
Two players, one map, real time.

```
web/
  shared/      code used by both sides: the simulation wrapper (murks.ts), hex maths, the protocol
  server/      the game server (Node + TypeScript) and murks.wasm, the compiled simulation
  client/      the browser client (TypeScript, Vite, canvas)
  test/        two-player server test, headless Chrome screenshots, a speed check
```

## Run it

Needs Node 20 or later.

```
cd web
npm install
npm run build        # the browser client, into client/dist
npm start            # the server: http://localhost:8089
```

Open http://localhost:8089 in two browsers (or two tabs), give a name and pick a seat:
**Company Murks** or **Opposing force** (the 7th Guards Remnant and the bands hunting the
company). An empty seat is played by the computer. The game starts paused; either player can
start it or change the speed.

| Control | Does |
|---|---|
| Left-click a unit | select it (also from the list on the left) |
| Left-drag, arrows, WASD | pan |
| Wheel, + / - | zoom |
| Right-click | move the selected unit there; a team leader takes its team |
| Shift / Ctrl / Alt + right-click | careful / assault / road march |
| H | hold |
| Space, 1-4 | pause / resume, speed 1, 5, 30 or 120 game minutes a second |
| C | centre on the selected unit |

Orders go through the command delay, exactly as in the Godot game: the counter gets an
orange mark and a dashed line to where it will go, with the minutes until the order arrives.
While the company is in contact the clock runs no faster than 5 minutes a second.

Server settings (environment variables): `PORT` (8089), `MAP` (a `.murkz`, default
`../game/data/poland_1989.murkz`), `SCENARIO` (`contract`, `test` or `three-way`), `HOSTILES`
(extra hostile bands in the contract, default 24).

## How it fits together

- **The server is the only one running the game.** Each browser gets its own side's units and
  only the enemy units its side can see now (or saw within the hour, shown as a "?" at the last
  known position). Enemy strength and orders never leave the server, so there is nothing for a
  map hack to find, and the two machines do not need to compute identical results.
- **The simulation is `core/`, unchanged.** `core/wasm/murks_api.cpp` is a small C interface
  over `World` (load the map, set up, tick, orders, the view for one side as JSON, events,
  save/load). `core/wasm/build.sh` compiles it with wasi-sdk into `web/server/murks.wasm`
  (680 KB). The same module reads the map in the browser, and can later run single-player
  there with no server.
- **Speed:** on the real map one game minute takes about 0.4-0.6 ms of simulation, so even
  120 minutes a second uses well under a tenth of one processor core.
- **Real time:** the server keeps the clock (Godot's speed steps); if the simulation ever
  can't keep up it drops the time it owes instead of falling further behind.

## Rebuild the simulation

After changing anything in `core/`:

```
WASI_SDK=/path/to/wasi-sdk-25.0-x86_64-linux core/wasm/build.sh
```

wasi-sdk: https://github.com/WebAssembly/wasi-sdk/releases (version 25 or later).

## Tests

```
npm run typecheck
npm test                                   # two players: seats, fog of war, orders, clock
npm start & CHROME=/usr/bin/google-chrome npm run shots   # screenshots into test/shots/
npx tsx test/bench.ts                      # simulation speed on the real map
```

## Not in the trial yet

- The rest of the Godot interface: order menu, teams, order of battle panel, war diary,
  seat of the company, influence, planning map (MRK-48).
- Every side human in the simulation itself: per-side reports, scores and contact (MRK-47).
  Today the opposing-force player gets no reports, and only the company's contact slows the clock.
- Rooms, reconnecting to your seat, saves on the server, hosting (MRK-49).
- Views are sent whole, four times a second: about 4 KB for the company, 60 KB for the
  opposing force's 200 units. Sending only changes comes with MRK-49.
