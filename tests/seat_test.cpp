// Headless check of the seat of the company (its home town in stages: billet, command post,
// company base): the HQ halted in the town for six hours sets up the command post, moving off
// starts it again; at the command post orders through the HQ are quicker and its radios reach
// further; with a depot and a garage of our own nearby, a militia squad and loyalty 60 the town
// becomes the company base, where halted units recover faster; the base falls back when the
// depot is wrecked, the command post goes with the HQ, the seat with the town; the reports and
// the diary say so; and it all survives a save and load. Exit code 0 = all passed.
#include "murks/sim.hpp"

#include <cmath>
#include <cstdio>
#include <string>
#include <vector>

using namespace murks;

static int failures = 0;
static void check(bool ok, const char *what) {
    std::printf("  [%s] %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) ++failures;
}

static void ticks(World &w, int n) {
    for (int i = 0; i < n; ++i) w.tick();
}

static int count_events(World &w, const std::string &needle) {
    int n = 0;
    for (auto &e : w.drain_events())
        if (e.text.find(needle) != std::string::npos) ++n;
    return n;
}

static int find_type(const World &w, UnitType t) {
    for (const auto &u : w.units)
        if (u.alive && u.side == SIDE_PLAYER && u.type == t && u.carrier < 0) return u.id;
    return -1;
}

// Drive a unit to a hex and wait until it has halted there.
static bool drive(World &w, int id, HexCoord to, int max_min = 600) {
    w.order_move(id, to);
    for (int m = 0; m < max_min; ++m) {
        const Unit &u = w.units[id];
        if (u.pos == to && !u.moving() && !u.pending.active) return true;
        w.tick();
    }
    return false;
}

int main() {
    World base;
    base.generate(1989, 24, 22);
    World w = base;
    w.setup_scenario(0, SC_TEST);
    const int hq = find_type(w, U_HQ), tank = find_type(w, U_TANK), eng = find_type(w, U_ENGINEER);
    const Holding home = w.holdings[0];

    std::printf("Billet to command post:\n");
    check(w.seat_stage == SEAT_BILLET && w.seat_needs().cp_left == CP_SETUP_MIN, "the company starts in its billet");
    {
        World m = w;
        ticks(m, 3 * 60);
        check(m.seat_stage == SEAT_BILLET && m.seat_needs().cp_left <= 3 * 60 + 5 && m.seat_needs().cp_left > 2 * 60,
              "three hours in, the HQ is half way to its command post");
        HexCoord out{home.pos.col + home.radius + 4, home.pos.row};
        check(drive(m, hq, out) && m.cp_since < 0 && m.seat_needs().cp_left == CP_SETUP_MIN,
              "moving off the town starts the setting up again");
    }
    {
        World c = w;
        const int before = c.command_delay(c.units[tank]);
        ticks(c, CP_SETUP_MIN + 5);
        check(c.seat_stage == SEAT_CP && count_events(c, "has set up its command post in") == 1,
              "six hours halted in the town: the HQ sets up its command post, and says so");
        check(c.at_command_post(c.units[hq]), "the HQ is at its command post");
        const int after = c.command_delay(c.units[tank]);
        std::printf("    (1st Tank's command delay %d min in the billet, %d at the command post)\n", before, after);
        check(after < before && after >= (int)std::floor(before * CP_DELAY_FACTOR) - 1, "orders through it are quicker");
        // Radio reach: a platoon a little beyond the plain radio range is reached by radio, not courier.
        World r = c;
        Unit &t = r.units[tank];
        const int radio = 40; // RADIO_RANGE in sim.cpp: 20 km
        t.pos = {r.units[hq].pos.col + radio + 4, r.units[hq].pos.row};
        const int with_mast = r.command_delay(t);
        r.seat_stage = SEAT_BILLET;
        const int without = r.command_delay(t);
        std::printf("    (%d hexes out: %d min with the mast up, %d by courier)\n", radio + 4, with_mast, without);
        check(with_mast + 5 < without, "its radios reach a platoon beyond the plain radio range");
        World a = c;
        check(drive(a, hq, {home.pos.col + home.radius + 4, home.pos.row}) && a.seat_stage == SEAT_CP &&
                  !a.at_command_post(a.units[hq]) && a.command_delay(a.units[tank]) >= before - 1,
              "the post stays, but its help is only to be had while the HQ is there");
        World i = c;
        i.setup_scenario(0, SC_TEST);
        ticks(i, CP_SETUP_MIN + 5);
        const int reach_cp = i.influence_place_reach(i.holdings[0]);
        i.seat_stage = SEAT_BILLET;
        check(reach_cp == i.influence_place_reach(i.holdings[0]) + 1, "in the test scenario the command post holds a hex further round");
    }

    std::printf("Company base:\n");
    World b = w;
    b.holdings[0].manpower = 100;
    b.set_training(0, true);
    check(b.build(eng, HK_DEPOT).empty(), "the engineers start a depot by the town");
    ticks(b, ENGINEER_BUILD_MIN + 10);
    HexCoord next{b.units[eng].pos.col + 1, b.units[eng].pos.row};
    if (b.map.at(next).terrain == T_WATER) next = {b.units[eng].pos.col - 1, b.units[eng].pos.row};
    check(drive(b, eng, next) && b.build(eng, HK_GARAGE).empty(), "and then a garage next to it");
    ticks(b, ENGINEER_BUILD_MIN + 10);
    for (int k = 0; k < 4 * 1440 && b.militia_squads(b.holdings[0]) < 1; k += 60) ticks(b, 60);
    const SeatNeeds n1 = b.seat_needs();
    check(b.seat_stage == SEAT_CP && n1.depot && n1.garage && n1.militia && !n1.loyalty,
          "depot, garage and a militia squad: still a command post while the town is only cooperative");
    b.drain_events();
    b.holdings[0].loyalty = 61;
    ticks(b, 5);
    check(b.seat_stage == SEAT_BASE && count_events(b, "is now the company's base") == 1,
          "loyalty 60: the town becomes the company base, and the reports say so");
    {
        World r1 = b, r2 = b;
        r2.seat_stage = SEAT_CP; // the same, but no base
        for (World *x : {&r1, &r2}) {
            Unit &t = x->units[tank];
            t.morale = 40;
            t.readiness = 60;
        }
        // Hold the stage still for the comparison.
        for (int k = 0; k < 120; ++k) {
            r1.tick();
            r2.tick();
            r2.seat_stage = SEAT_CP;
        }
        std::printf("    (1st Tank after 2 h: morale %.1f / %.1f, readiness %.1f / %.1f at the base / not)\n", r1.units[tank].morale,
                    r2.units[tank].morale, r1.units[tank].readiness, r2.units[tank].readiness);
        check(r1.in_base(r1.units[tank]) && r1.units[tank].morale > r2.units[tank].morale &&
                  r1.units[tank].readiness > r2.units[tank].readiness,
              "a platoon halted at the base recovers morale and readiness faster");
    }
    {
        World k = b;
        k.holdings[0].loyalty = 55;
        ticks(k, 5);
        check(k.seat_stage == SEAT_BASE, "loyalty dipping to 55 keeps the base (it is lost below 50)");
        int depot = -1;
        for (int i = 0; i < (int)k.holdings.size(); ++i)
            if (k.holdings[i].kind == HK_DEPOT) depot = i;
        for (auto &u : k.units)
            if (u.side == SIDE_PLAYER && u.alive && hex_distance(u.pos, k.holdings[depot].pos) <= 1 && u.id != hq)
                k.sandbox_remove(u.id);
        k.drain_events();
        k.sandbox_place(SIDE_HOSTILE, World::SB_RECON, k.holdings[depot].pos);
        ticks(k, 65);
        check(k.holdings[depot].wrecked && k.seat_stage == SEAT_CP && count_events(k, "no longer a company base: the depot is gone") == 1,
              "the depot wrecked: back to a command post, and the reports say why");
    }
    {
        World h = b;
        h.drain_events();
        h.sandbox_remove(hq);
        ticks(h, 5);
        check(h.seat_stage == SEAT_BILLET && count_events(h, "is only a billet again") == 1, "the HQ gone: the command post goes with it");
        h.holdings[0].owner = SIDE_HOSTILE;
        ticks(h, 5);
        check(h.seat_stage == SEAT_NONE, "the town in other hands: no seat");
        h.holdings[0].owner = SIDE_PLAYER;
        ticks(h, 5);
        check(h.seat_stage == SEAT_BILLET, "ours again: back in the billet");
    }

    std::printf("Diary, save and load:\n");
    {
        World d = b;
        ticks(d, 1440);
        bool said = false;
        for (const auto &e : d.diary) said = said || e.text.find("became the company's base") != std::string::npos;
        check(said && d.diary.back().text.find(home.name + ", the company's base:") != std::string::npos,
              "the diary notes the day it became a base, and calls the town so");
        World e = base;
        e.setup_scenario(0, SC_TEST);
        ticks(e, 60);
        check(e.diary.back().text.find("our billet") != std::string::npos &&
                  e.diary.back().text.find("setting up its command post") != std::string::npos,
              "the opening entry has the HQ setting up its command post in the billet");
        const std::vector<uint8_t> bytes = b.save_state();
        World c = base;
        std::string err;
        const bool ok = c.load_state(bytes.data(), bytes.size(), &err);
        check(ok && c.seat_stage == b.seat_stage && c.cp_since == b.cp_since, "the stage is saved and loaded");
        World g = b;
        ticks(g, 600);
        ticks(c, 600);
        check(ok && c.save_state() == g.save_state(), "and the replay after loading is byte-identical");
        std::vector<uint8_t> old = bytes;
        old[7] = 'L';
        check(!c.load_state(old.data(), old.size(), &err), "a save from before the stages (v21) is refused");
    }

    std::printf("The contract:\n");
    {
        World k = base;
        k.setup_scenario(0, SC_CONTRACT);
        ticks(k, CP_SETUP_MIN + 5);
        const int khq = find_type(k, U_HQ);
        check(k.seat_stage == SEAT_CP || !k.seat_needs().hq_here || k.units[khq].moving() || khq < 0,
              "the contract's HQ sets up its command post too if it stays in the town");
    }

    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
