// Headless check of the test scenario (SC_TEST): the company's HQ, one tank, one mech (with its
// squads aboard) and one engineer platoon at the home town; no enemy on the map; the sandbox on,
// so a company this small is never declared beaten; the engineers can build where they start;
// hostiles placed with the sandbox tools fight; and the scenario survives a save and load with a
// byte-identical replay. Exit code 0 = all passed. Usage: test_scenario_test
#include "murks/sim.hpp"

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

static int count(const World &w, int side, UnitType t, bool squads_too = false) {
    int n = 0;
    for (const auto &u : w.units)
        if (u.side == side && u.type == t && (squads_too || u.carrier < 0) && !u.militia && !u.removed) ++n;
    return n;
}

int main() {
    World base;
    base.generate(1989, 24, 22);

    std::printf("The company:\n");
    World w = base;
    w.setup_scenario(24, SC_TEST); // the bands asked for are not spawned in the test scenario
    {
        check(w.scenario == SC_TEST, "the scenario is the test scenario");
        check(w.formations.size() == 1 && w.formations[0].side == SIDE_PLAYER, "one formation: Company Murks");
        check(count(w, SIDE_PLAYER, U_HQ) == 1 && count(w, SIDE_PLAYER, U_TANK) == 1 && count(w, SIDE_PLAYER, U_MECH) == 1 &&
                  count(w, SIDE_PLAYER, U_ENGINEER) == 1,
              "an HQ, a tank platoon, a mech platoon and an engineer platoon");
        int others = 0, squads = 0, hostiles = 0;
        for (const auto &u : w.units) {
            if (u.side != SIDE_PLAYER) ++hostiles;
            else if (u.carrier >= 0) ++squads;
            else if (u.type != U_HQ && u.type != U_TANK && u.type != U_MECH && u.type != U_ENGINEER) ++others;
        }
        check(others == 0 && squads == 1, "nothing else of the company's but the mech's squads, aboard");
        check(hostiles == 0, "no enemy on the map");
        const int hq = 0;
        check(w.units[hq].type == U_HQ && w.units[hq].pos == w.holdings[0].pos, "unit 0 is the HQ, in the home town");
        bool near = true;
        for (const auto &u : w.units) near = near && hex_distance(u.pos, w.holdings[0].pos) <= 4;
        check(near, "everyone within 2 km of the town");
        check(w.sandbox, "the sandbox is on");
        check(!w.holdings.empty() && w.holdings[0].owner == SIDE_PLAYER, "the home town is the company's");
    }

    std::printf("Engineers:\n");
    {
        int eng = -1;
        for (const auto &u : w.units)
            if (u.type == U_ENGINEER) eng = u.id;
        World b = w;
        check(eng >= 0 && b.build_check(b.units[eng], HK_DEPOT).empty(), "the engineers can build where they start");
        check(b.build(eng, HK_DEPOT).empty(), "a depot is started");
        ticks(b, ENGINEER_BUILD_MIN + 60);
        check(b.holdings.back().kind == HK_DEPOT && b.holdings.back().owner == SIDE_PLAYER, "a day later the depot stands");
    }

    std::printf("No victory or defeat:\n");
    {
        World q = w;
        ticks(q, 2 * 1440);
        check(q.outcome() == OUT_ONGOING, "two quiet days: no outcome, though the company has fewer than three fighting platoons");
        bool none = true;
        for (const auto &u : q.units) none = none && u.side == SIDE_PLAYER;
        check(none, "and still no enemy");
    }

    std::printf("Hostiles placed with the sandbox tools:\n");
    World f = w;
    {
        const HexCoord tank = f.units[1].pos;
        const int h1 = f.sandbox_place(SIDE_HOSTILE, World::SB_TANK, {tank.col + 2, tank.row});
        const int h2 = f.sandbox_place(SIDE_HOSTILE, World::SB_MECH, {tank.col + 2, tank.row + 1});
        check(h1 >= 0 && h2 >= 0 && f.sandbox_hostile_formation() >= 0, "a hostile tank and mech platoon are placed");
        const int64_t t0 = f.time_min;
        ticks(f, 240);
        int own_fired = 0, foe_fired = 0;
        for (const auto &u : f.units) {
            if (u.last_fired < t0) continue;
            if (u.side == SIDE_PLAYER) ++own_fired;
            else ++foe_fired;
        }
        std::printf("    (%d of ours and %d of theirs fired in 4 hours; kills %d, losses %d)\n", own_fired, foe_fired, f.stats().kills, f.stats().losses);
        check(own_fired > 0 && foe_fired > 0, "and the two sides fight");
        check(f.outcome() == OUT_ONGOING, "still no victory or defeat");
    }

    std::printf("Save and load:\n");
    {
        const std::vector<uint8_t> bytes = f.save_state();
        World c = base;
        std::string err;
        const bool ok = c.load_state(bytes.data(), bytes.size(), &err);
        check(ok && c.scenario == SC_TEST && c.sandbox, "a test-scenario save loads as the test scenario, sandbox on");
        World d = f;
        ticks(d, 120);
        ticks(c, 120);
        check(ok && c.save_state() == d.save_state(), "the replay after loading is byte-identical");
    }

    std::printf("The other scenarios are unchanged:\n");
    {
        World k = base;
        k.setup_scenario(0, SC_CONTRACT);
        check(k.scenario == SC_CONTRACT && !k.sandbox && count(k, SIDE_PLAYER, U_TANK) == 2 && count(k, SIDE_PLAYER, U_ENGINEER) == 0 &&
                  k.strike_formation() >= 0,
              "the contract still starts with two tank platoons, no engineers, and the 7th Guards");
    }

    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
