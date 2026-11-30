// Headless check of the test scenario (SC_TEST): the company's HQ, one tank, one mech (with its
// squads aboard) and one engineer platoon at the home town; no enemy on the map; the sandbox on,
// so a company this small is never declared beaten; the engineers can build where they start;
// hostiles placed with the sandbox tools fight; the sphere of influence (ground held by having
// been there in the last day, or watched in the last 12 hours) is scored every hour, fades,
// is cut by enemies in sight and leaves water out; and the scenario survives a save and load
// with a byte-identical replay. Exit code 0 = all passed. Usage: test_scenario_test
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

// A land hex about `d` hexes east of `h` with open ground (fields or open) around it.
static HexCoord open_ground(const World &w, HexCoord h, int d) {
    for (int r = 0; r < 40; ++r)
        for (int dc = -r; dc <= r; ++dc)
            for (int dr = -r; dr <= r; ++dr) {
                HexCoord n{h.col + d + dc, h.row + dr};
                if (!w.map.in_bounds(n) || hex_distance(n, {h.col + d, h.row}) != r) continue;
                const int t = w.map.at(n).terrain;
                if ((t == T_OPEN || t == T_FIELDS) && w.holding_at(n) < 0) return n;
            }
    return {h.col + d, h.row};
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

    std::printf("Sphere of influence:\n");
    {
        World a = w;
        const InfluenceCount c0 = a.influence_count();
        check(a.influence_on() && c0.held > 0 && a.influence_points == 0,
              "at the start the company holds the ground it stands on; nothing scored yet");
        bool water = false;
        for (const auto *m : {&a.influence_been(), &a.influence_seen()})
            for (const auto &kv : *m) water = water || a.map.at_index(kv.first).terrain == T_WATER;
        check(!water, "water never counts");
        ticks(a, 60 - (int)(a.time_min % 60));
        check(a.influence_points > 0 && std::abs(a.influence_points - a.influence_km2) < 1e-9 &&
                  std::abs(a.influence_km2 - a.influence_count().km2()) < 1e-9,
              "on the hour the company scores a point for each km2 under its influence");
        const double after1 = a.influence_points;
        ticks(a, 60);
        check(a.influence_points > after1 * 1.5, "and again the next hour");

        // By day (noon), recon sees farther than a tank from the same spot.
        World noon = w;
        ticks(noon, 6 * 60);
        check(!noon.is_night() && noon.influence_count().watched > 0, "by day the company also watches ground beyond where it stands");
        const HexCoord spot = open_ground(w, w.units[0].pos, 30);
        World rc = noon, tk = noon;
        const int r_id = rc.sandbox_place(SIDE_PLAYER, World::SB_RECON, spot);
        const int t_id = tk.sandbox_place(SIDE_PLAYER, World::SB_TANK, spot);
        check(r_id >= 0 && t_id >= 0 && rc.units[r_id].pos == tk.units[t_id].pos, "a recon section and a tank platoon on the same open ground");
        ticks(rc, INFLUENCE_LOOK_MIN);
        ticks(tk, INFLUENCE_LOOK_MIN);
        std::vector<HexCoord> rv, tv;
        rc.visible_hexes(r_id, rv);
        tk.visible_hexes(t_id, tv);
        std::printf("    (recon sees %zu hexes there, the tank %zu; watched %d vs %d)\n", rv.size(), tv.size(),
                    rc.influence_count().watched, tk.influence_count().watched);
        check(rc.influence_count().watched > tk.influence_count().watched, "recon intelligence: the recon section watches more ground");

        // Ground held fades a day after the unit has gone, unless someone still watches it.
        World f2 = w;
        const HexCoord far = open_ground(w, w.units[0].pos, 60);
        const int lone = f2.sandbox_place(SIDE_PLAYER, World::SB_TANK, far);
        ticks(f2, 30);
        const int far_idx = f2.map.index(f2.units[lone].pos);
        check(f2.influence_at(far_idx) == INF_HELD, "a tank platoon 30 km out holds the ground it stands on");
        f2.sandbox_remove(lone);
        ticks(f2, INFLUENCE_SEEN_MIN + 60);
        check(f2.influence_at(far_idx) == INF_HELD, "12 hours after it has gone the ground is still held");
        ticks(f2, INFLUENCE_BEEN_MIN - INFLUENCE_SEEN_MIN);
        check(f2.influence_at(far_idx) == INF_NONE && f2.influence_been().count(far_idx) == 0,
              "a day after, it is no longer under influence and has been dropped from the record");
        check(count_events(f2, "Sphere of influence at 06:00") == 1, "the 06:00 report gives the sphere of influence and the points");

        // An enemy in sight next to held ground: contested, counts for nobody.
        World e = w;
        const HexCoord tank = e.units[1].pos;
        const int foe = e.sandbox_place(SIDE_HOSTILE, World::SB_RECON, {tank.col + 1, tank.row});
        e.hostile_ai = false;
        e.units[foe].roe = ROE_HOLD;
        int k = 0;
        for (; k < 30 && !e.seen_by(e.units[foe], SIDE_PLAYER); ++k) e.tick();
        const int foe_idx = e.map.index(e.units[foe].pos);
        check(e.seen_by(e.units[foe], SIDE_PLAYER) && e.influence_at(foe_idx) == INF_CONTESTED && e.influence_count().contested > 0,
              "next to an enemy the company can see, the ground is contested");
        const InfluenceCount ce = e.influence_count();
        check(std::abs(ce.km2() - (ce.held + ce.watched) * HEX_KM2) < 1e-9, "and contested ground is not counted in the km2");
    }

    std::printf("Save and load:\n");
    {
        const std::vector<uint8_t> bytes = f.save_state();
        World c = base;
        std::string err;
        const bool ok = c.load_state(bytes.data(), bytes.size(), &err);
        check(ok && c.scenario == SC_TEST && c.sandbox, "a test-scenario save loads as the test scenario, sandbox on");
        check(ok && c.influence_points == f.influence_points && c.influence_been() == f.influence_been() &&
                  c.influence_seen() == f.influence_seen(),
              "the sphere of influence and the points are saved");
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
        ticks(k, 120);
        check(!k.influence_on() && k.influence_been().empty() && k.influence_seen().empty() && k.influence_points == 0,
              "the contract keeps no sphere of influence");
    }

    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
