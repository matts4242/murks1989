# Murks 1989 on the web (work board MRK-46, MRK-50)

The same C++ simulation as the Godot game, compiled to WebAssembly, played in a browser two ways:

- **Multiplayer trial (MRK-46):** the simulation runs on a Node server; browsers draw what
  their side knows and send orders. Two players, one map, real time.
- **Single-player alpha (MRK-50):** the simulation runs in the page itself and the computer
  plays the opposing force. A folder of static files, no server: it works from any web host.

## Single-player alpha

```
cd web
npm install
npm run build:alpha       # client/dist-alpha: index.html, assets/, murks.wasm, poland_1989.map.json
npm run alpha             # any static file server will do; this one serves http://localhost:8090
```

Copy `client/dist-alpha` to any web host (a claude.ai artifact, GitHub Pages, any web server)
and open `index.html`. The page loads `poland_1989.murkz`, or if the host doesn't have it,
`poland_1989.map.json` (the same map in base64), because some static hosts such as claude.ai
artifacts only serve known file types.

`npm run build:site` makes `client/dist-site`, the copy for **murks.spiralnet.io**: the same
alpha plus spiralnet.io's head (canonical address, share preview `img/murks-card.jpg`, the
site's cookieless Matomo, from `client/site-head.html`) and a link back to the wargaming page.
It goes in the `murks/` folder of the spiraloutweb repository; that repository's README says how.
The site build is also an installable app: a web manifest, icons (`client/public/`), and a
service worker (`sw.js`, written at build time) that keeps every file, so it starts fast and
plays offline. The simulation and the map are fetched as `murks.wasm?v=…` and
`poland_1989.murkz?v=…` (a hash of both) so an installed copy never mixes old and new.

The contract: break the 7th Guards Remnant before the company stops being combat effective;
Play again (or Menu, Restart) starts over.

`npm run test:alpha` plays it in headless Chrome from static files: the title, a mouse order
through the command delay, the clock, a contract to its end, then a phone in portrait (select,
tap the map, Careful, Send, follow in formation, the unit sheet, play) and in landscape.
`npx tsx test/offline.ts` checks the site build installs and plays offline.

## Phones and tablets (MRK-51)

Touch screens (and windows under 600 px) get the mobile layout; desktops keep the panels
below. Portrait puts the controls along the bottom, landscape down the sides.

| On a phone | Does |
|---|---|
| Tap a unit | select it; a platoon in a team brings its whole team (the team's colour is the tab on its counters). Tap it again for the platoon alone |
| Tap the map | a destination: pick Move, Careful, Assault or Road march, see when the order arrives, then **Send** (or Cancel; tap elsewhere to move it) |
| Tap another of your units | offer to **follow it in formation**: the selection joins its team (or a new team it leads) and keeps a place beside it once the order arrives |
| Tap an enemy | with a unit selected, a destination there; otherwise what is known about it |
| Drag, pinch, double-tap | pan, zoom, zoom in |
| Strip | play/pause, the clock, the weather, contact, the speed (1, 5, 30, 120 game min a second) |
| Card | the selection; Hold, **Orders** (every order and the standing orders), **Details** |
| Dock | Units (the company by team), Reports (with a count of new ones), Company, Fire, Sandbox (in a sandbox game), Map, Centre, Menu (objective, alerts, sound and vibration, save, how to play, install, back to the title) |

Reports that matter (contact, losses, an order sent) also show as alerts; tap one to jump to
where it happened (see Feedback below).

### Every order, the details, saves (MRK-52, MRK-53)

The card's **Orders** button opens every order the Godot menu has: Hold, Fall back, Regroup on
the HQ, Rest & resupply, Dismount / Mount up, Rejoin team, Request reinforcements, **Insist**,
and for engineers, build a field garage or supply depot where they stand (or why they can't). Below
them, the standing orders: fire (at will / return fire / hold fire), break contact, stand-off
and fire support pool, with a change on its way shown until it arrives. With a team selected
an order goes to every platoon in it. **Details** shows what the commander knows: elements and
crew, strength, morale, readiness, fuel and ammo, time to engage, ranges, HQ and command zone,
team, squads and carriers, replacements and reinforcements, the engineers' work, and the
officer in command. On a desktop the same orders and details sit in the unit panel.

### Officers and Insist (MRK-74)

Every platoon is led by an officer with a name, a temperament (bold, steady or cautious),
experience and trust in your orders; Details shows him. He carries out orders his own way: he
routes round known enemy fire, goes to ground under heavy fire, and halts short of ground
covered by known enemy fire stronger than he will face. Then the report says so ("Insist to go
on"), the orders sheet names him, and the route waits where he stopped: he goes on by himself
once that fire has gone, or when you **Insist** (the orders sheet; I on a desktop). Insist
carries out the order under way or on its way as given, with no detours, stopping short or
going to ground, and costs 5 morale and 10 of his trust (below 40 he hedges a step more until
quiet hours bring it back). The button is greyed out, with the reason, when there is no order
to insist on or it already is.

### The sandbox (MRK-57)

**New game > Sandbox** is the contract with the sandbox tools on top and no victory or defeat,
as in the Godot game (MRK-31). The dock gets **Sandbox** (the bar's Sandbox button on a
desktop), whose sheet has:

- **Place units:** pick the side (your company, the hostiles or civilians) and the kind (tank,
  mechanised and rifle platoons, recon, a battery, an HQ, a supply column, engineers; the
  hostiles have no supply columns or engineers yet), then tap the map: each tap places one on
  the nearest free land, with that side's kit, until Done. Own units join Company Murks,
  hostile ones a "Sandbox Hostiles" formation. For civilians the kinds are a car, a bus, a
  tractor, a lorry, a police car, a fire engine and an ambulance: traffic sets off for a town
  nearby, and the services drive to the nearest town and park there (see Civilians below).
- **Remove units:** Remove units..., then tap each unit or civilian to take off (squads go with
  their vehicles; it is no kill or loss), or remove the selection, or the civilian on the card,
  from the sheet or the card's **Remove it**.
- **Start time:** 14 to 20 April 1989, any hour, until the clock first runs.
- **Hostile AI** on or off (off: the hostiles stay where they are but still fire at what they
  see) and **show all hostiles** (display only: your platoons still know only what they see).
- **Weather:** clear, overcast, rain, fog, snow or mist; it goes on changing from there, and
  rain and snow wet the ground.

The sphere of influence is a sandbox in the rules too (its opening report says to add hostiles
with the sandbox tools), so it has the same Sandbox sheet; its score still shows. Everything
is saved with the game. `mk_sandbox` and `mk_sandbox_state` in `core/wasm/murks_api.cpp`;
`web/client/src/sandbox.ts`; `test/sandbox.test.ts` (in `npm test`) checks the messages on
the real simulation.

### Civilians (MRK-75)

The rules' traffic and town services (MRK-34) are on the map in the browser too: cars, buses,
tractors and lorries driving between towns, and the police, fire engines and ambulances that
drive out once a place that was hit has been quiet for half an hour. They are no side: nobody
orders or fires at them, they take no damage, they slow a column on the road they share, and
they turn away from fighting within 3 km and pull over within 1 km.

- **Only what the company sees.** The rules keep what the company's units see of civilians
  (spotting range and line of sight, and round the places it holds), checked every 5 minutes,
  so the company's view lists only those; the opposing force's player sees none (the rules
  don't track what the hostiles see of them). In a sandbox, **show all hostiles** shows every
  civilian too.
- **Counters:** neutral green squares with CAR, BUS, TRC, LRY, POL, FIRE or AMB, a notch for
  the way they are heading, and a bar while pulled over or at a scene; a dot when zoomed far
  out. They sit at the lower left of the hex, so the units stay clear.
- **Tap one** (click on a desktop) for its card: what it is (the police car says Milicja
  Obywatelska or Volkspolizei), its home town, where it is going and what it is doing
  ("turned back" when it fled the fighting). On a desktop the status bar names the civilian
  under the mouse.
- **Map > Civilians: on/off** hides them (display only).
- **Sandbox:** place them (side *Civilians*) and remove them (Remove units..., the card's
  Remove it, or Del on a desktop).

`mk_view` (`civilians`), `mk_civilian_info` and `mk_sandbox` ops 7 and 8 in
`core/wasm/murks_api.cpp`; `drawCivilian` in `web/client/src/symbols.ts`. `test/sandbox.test.ts`
checks placing, sighting, the details and removing on the real simulation, and
`test/two_players.test.ts` that only the company is told about civilians.

### Feedback: alerts, the map, sound and vibration (work board card to be assigned)

What happened, where, how much it matters and whether to act, without reading every report.
Everything the player is told goes through one pipeline in the client,
`web/client/src/feedback.ts` (the model, `FeedbackManager`) and `feedbackui.ts` (the presenters):
the company's reports, the answers to orders and each view are classified, given a severity,
folded when repeated, and then shown, drawn on the map, heard and felt. It only reads what the
client is told; it never changes the simulation, and the core and the protocol are unchanged.

- **Five severities, written on every alert and history line** (never colour alone):
  *Critical* (the HQ under fire or destroyed, an own platoon destroyed, an officer killed,
  friendly fire, the end of the contract), *Urgent* (contact, under fire, pinned, falling back,
  squads lost, out of fuel or food, diesel running low, a supply route suspended, an order
  refused or an officer halting short, a town lost), *Important* (enemy destroyed,
  reinforcements, supplies delivered, an order carried out, a new commander), *Routine*
  (orders sent and received, routes adjusted, arrivals) and *Info* (the war diary, the
  sandbox, background notes; weather, when the rules report it). Each event also has a category (combat, logistics, command, recon, personnel,
  objectives, weather), the game time, the unit, where it happened and, for the enemy, how sure:
  a unit only known as a "?" is marked *last known position*.
- **Fog of war:** reports are the company's own (the server sends them to its seat only),
  positions come from the side's view, and nothing is ever derived from enemies merely being in
  the view, so no alert, pulse or sound gives away an enemy the company has not been told
  about, even with the sandbox's *show all hostiles* on.
- **Alerts:** toasts on a phone, a stack under the bar on a desktop, the most severe on top,
  three at most. A critical one is outlined in red, stays until tapped (or 30 s) and is read
  out by screen readers. Tap or click one to go where it happened.
- **On the map:** a located alert pulses there for a few seconds: one ring for important, two
  for urgent, three and a "!" for critical; still rings with *reduce motion* on.
- **Orders:** sent (the counter's orange mark and dashed line, "order in N min"), received by
  the unit ("✓ received", a tick pulse, a double tap, a radio double beep), carried out
  ("✓✓ carried out", on arrival) or failed ("✕", refused, overtaken by falling back, or
  "halted: insist?"), each with its own sign and words in the unit list and on the card.
- **Sound** is synthesised in the page with WebAudio, no sound files: short tones through a
  narrow band-pass (a field radio passes roughly 300-3000 Hz) and squelch bursts of filtered
  noise. A radio click for an order sent, a double beep when it is received, a low two-tone for
  contact, three pulses for critical, a low buzz for a refusal, a muffled crump when an enemy is
  destroyed, and a faint radio hiss while the clock runs. It starts after the first tap or key.
- **Vibration** (phones that have it): a light tap to select, a medium one for an order, a
  double tap when it is received, a double pulse for contact, a strong pattern for critical, a
  short buzz for a refusal. All vibration goes through one presenter, and nothing only vibrates.
- **Reports** keep everything (300 events): filter by kind and severity, a count on repeats,
  tap or click a line to go there.
- **Settings** (Menu > Alerts, sound, vibration on a phone; Alerts in the bar on a desktop),
  kept in the browser: alerts on screen, sound, vibration, mute; alert me about everything,
  important and critical, or critical only; fewer repeats (the same kind for the same unit
  within 30 s is kept but not alerted again; critical events and the answers to your own orders
  always are); volumes for master, ambience, combat, radio, interface and alerts.

`test/feedback.test.ts` (in `npm test`) checks the classification on the rules' own report
texts, the severity filter and intensities, folding and the cooldown, the order of alerts,
the order lifecycle, the map pulses, the settings kept and read back (and broken ones refused),
the vibration patterns, and that with sound off nothing plays and no audio context is made.

The game saves itself in the browser (IndexedDB) every 15 game minutes while the clock runs
and whenever the page is put away; the title then offers **Continue**. **New game** picks the
scenario: the contract, the sphere of influence (an HQ, a tank, a mech and engineers, no
enemy, a score for the land under your influence each hour, shown in the strip), or the
sandbox (see above). Menu has
the objective, Save now and Back to the title. A finished contract is not kept.

```
web/
  shared/      code used by both: the simulation wrapper (murks.ts), the game room with its
               real-time clock (room.ts, on the server or in the page), hex maths, the protocol
  server/      the game server (Node + TypeScript) and murks.wasm, the compiled simulation
  client/      the browser client (TypeScript, Vite, canvas): app.ts the shared state and orders,
               desktop.ts and mobile.ts the two layouts, local.ts runs the alpha in the page
  test/        two-player server test, alpha play-through, headless Chrome screenshots, speed
```

## Multiplayer trial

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
| Right-click another of your units | the selected unit follows it in formation (joins its team) |
| Shift / Ctrl / Alt + right-click | careful / assault / road march |
| H | hold |
| I | insist: the officers carry out the orders under way or on their way as given |
| Ins / Del | sandbox only: placing on or off (the side and kind last picked in the panel); remove the selection, or the civilian shown |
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
npm test                                   # two players, the sandbox, vehicles, feedback
npm start & CHROME=/usr/bin/google-chrome npm run shots   # screenshots into test/shots/ (one player on a phone)
npm run build:alpha && npm run test:alpha  # the alpha: desktop, phone portrait and landscape
npm run build:site && npx tsx test/offline.ts   # installable app: manifest, service worker, offline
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
