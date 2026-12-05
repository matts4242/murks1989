// Headless check of field garages building vehicles (work board MRK-73): at a field garage of
// the company's own, a new tank platoon (4x T-55A) or mech platoon (3x BMP-1 with its squads) is
// paid in cash when ordered, takes its crews from the replacement pool, and joins the company at
// the garage when the last vehicle is done (one vehicle at a time: 72 h a T-55A, 48 h a BMP-1);
// vehicles to make up a platoon's losses wait at the garage until the platoon stands there;
// orders are refused without a garage, cash or men; cancelling gives back what was not begun;
// a wrecked garage loses its work; and the queue is saved (v23) and replays byte-identically
// after a load. Exit code 0 = all passed. Usage: garage_test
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

static int count_events(World &w, const std::string &needle) {
    int n = 0;
    for (auto &e : w.drain_events())
        if (e.text.find(needle) != std::string::npos) ++n;
    return n;
}

static void ticks(World &w, int n) {
    for (int i = 0; i < n; ++i) w.tick();
}

static void place(World &w, int id, HexCoord h) {
    Unit &u = w.units[id];
    u.pos = u.prev_pos = u.dest = h;
    u.path.clear();
    u.path_i = 0;
    u.pending.active = false;
    u.order = O_HOLD;
}

static HexCoord open_land(const World &w, HexCoord h) {
    for (int r = 0; r < 12; ++r)
        for (int dc = -r; dc <= r; ++dc)
            for (int dr = -r; dr <= r; ++dr) {
                HexCoord n{h.col + dc, h.row + dr};
                if (w.map.in_bounds(n) && w.map.at(n).terrain != T_WATER && w.holding_at(n) < 0) return n;
            }
    return h;
}

static int find_named(const World &w, const std::string &name) {
    for (const auto &u : w.units)
        if (u.alive && u.name == name) return u.id;
    return -1;
}

static int count_type(const World &w, UnitType t) {
    int n = 0;
    for (const auto &u : w.units)
        if (u.alive && u.side == SIDE_PLAYER && u.type == t && !u.militia && u.carrier < 0) ++n;
    return n;
}

// The company at home with no enemy about and a field garage its engineers built.
static World with_garage(int &garage) {
    World w;
    w.generate(1989, 24, 22);
    w.setup_scenario(0);
    for (auto &u : w.units)
        if (u.side != SIDE_PLAYER) u.alive = false;
    // The contract's company has no engineers: one platoon from the sandbox builds the garage.
    const HexCoord site = open_land(w, {w.holdings[0].pos.col + 3, w.holdings[0].pos.row + 2});
    w.sandbox = true;
    const int eng = w.sandbox_place(SIDE_PLAYER, World::SB_ENGINEERS, site);
    w.sandbox = false;
    place(w, eng, site);
    w.build(eng, HK_GARAGE);
    ticks(w, ENGINEER_BUILD_MIN + 120);
    garage = w.holding_at(site);
    w.drain_events();
    return w;
}

int main() {
    int G = -1;
    World base = with_garage(G);
    check(G >= 0 && base.holdings[G].kind == HK_GARAGE, "the engineers built a field garage");
    if (G < 0) return 1;

    std::printf("Orders and what they cost:\n");
    {
        World w = base;
        w.stock.cash = 20000;
        w.stock.replacements = 100;
        std::string why = w.order_garage_job(G, GJ_TANK_PLATOON, -1);
        check(why.find("costs DM 800000") != std::string::npos, ("a tank platoon is DM 800,000: " + why).c_str());
        w.stock.cash = 2e6;
        w.stock.replacements = 10;
        why = w.order_garage_job(G, GJ_MECH_PLATOON, -1);
        check(why.find("replacement pool") != std::string::npos, ("a mech platoon needs 33 men: " + why).c_str());
        w.stock.replacements = 100;
        check(!w.order_garage_job(0, GJ_TANK_PLATOON, -1).empty(), "a town is no garage");
        const int tank = find_named(w, "1st Tank");
        check(!w.order_garage_job(G, GJ_MAKE_UP, tank).empty(), "a platoon with nothing missing gets nothing");
        const int rifle = find_named(w, "1st Rifle");
        w.units[rifle].elements = 1;
        check(!w.order_garage_job(G, GJ_MAKE_UP, rifle).empty(), "the garage builds no riflemen");
        const auto opts = w.garage_options(G);
        bool tank_ok = false, mech_ok = false;
        for (const auto &o : opts) {
            if (o.kind == GJ_TANK_PLATOON) tank_ok = o.why.empty() && o.count == 4 && o.men == 16 && o.hours == 4 * 72;
            if (o.kind == GJ_MECH_PLATOON) mech_ok = o.why.empty() && o.count == 3 && o.men == 33 && o.hours == 3 * 48;
        }
        check(tank_ok && mech_ok, "options: 4x T-55A (16 men, 12 days), 3x BMP-1 (33 men with the squads, 6 days)");
        const double cash = w.stock.cash;
        check(w.order_garage_job(G, GJ_MECH_PLATOON, -1).empty(), "a mech platoon is ordered");
        check(w.stock.cash == cash - 540000 && w.stock.replacements == 100 - 33, "DM 540,000 and 33 men are taken");
        check(w.cancel_garage_job(0) && w.stock.cash == cash && w.stock.replacements == 100, "cancelled before work began: all comes back");
        w.stock.cash = 1e7;
        for (int i = 0; i < GARAGE_MAX_JOBS; ++i) w.order_garage_job(G, GJ_TANK_PLATOON, -1);
        check(w.order_garage_job(G, GJ_TANK_PLATOON, -1).find("jobs in hand") != std::string::npos, "four jobs at most");
    }

    std::printf("A new tank platoon:\n");
    {
        World w = base;
        w.stock.cash = 1e6;
        w.stock.replacements = 40;
        const int tanks = count_type(w, U_TANK);
        check(w.order_garage_job(G, GJ_TANK_PLATOON, -1).empty(), "ordered");
        ticks(w, 3 * 72 * 60 + 60);
        check(count_type(w, U_TANK) == tanks && w.garage_jobs[0].built == 3, "three tanks done after 9 days, no platoon yet");
        ticks(w, 72 * 60 + 60);
        const int id = find_named(w, "3rd Tank");
        check(id >= 0 && count_type(w, U_TANK) == tanks + 1 && w.garage_jobs.empty(), "after 12 days 3rd Tank joins the company");
        if (id >= 0) {
            const Unit &u = w.units[id];
            std::printf("    (%s, morale %.0f, %d hexes from the garage)\n", u.equipment.c_str(), u.morale, hex_distance(u.pos, w.holdings[G].pos));
            check(u.elements == 4 && u.equipment == "4x T-55A" && u.morale >= 55 && u.morale <= 66 &&
                      hex_distance(u.pos, w.holdings[G].pos) <= 3,
                  "4x T-55A, fresh crews, at the garage");
            check(u.fuel > 99 && u.ammo > 99, "fuelled and armed from the company's stores");
        }
    }

    std::printf("A new mech platoon:\n");
    {
        World w = base;
        w.stock.cash = 1e6;
        w.stock.replacements = 40;
        check(w.order_garage_job(G, GJ_MECH_PLATOON, -1).empty(), "ordered");
        ticks(w, 3 * 48 * 60 + 120);
        const int id = find_named(w, "4th Mech");
        check(id >= 0 && w.units[id].dismounts >= 0 && w.units[w.units[id].dismounts].embarked, "4th Mech joins with its squads aboard");
    }

    std::printf("Making up losses:\n");
    {
        World w = base;
        w.stock.cash = 1e6;
        w.stock.replacements = 40;
        const int tank = find_named(w, "1st Tank");
        w.units[tank].elements = 2;
        w.units[tank].strength = 50;
        check(w.order_garage_job(G, GJ_MAKE_UP, tank).empty() && w.garage_jobs[0].count == 2, "two T-55A for 1st Tank");
        check(w.vehicles_short(w.units[tank]) == 0 && w.request_reinforcements(tank) < 0, "no request to the rear for the same vehicles");
        ticks(w, 2 * 72 * 60 + 120);
        check(w.units[tank].elements == 2 && w.garage_jobs[0].built == 2 && count_events(w, "waits there") >= 0, "built, waiting for the platoon");
        HexCoord at = w.holdings[G].pos;
        for (int d = 0; d < 6; ++d) {
            const HexCoord n = neighbor(at, d);
            if (w.map.in_bounds(n) && w.map.at(n).terrain != T_WATER) { at = n; break; }
        }
        place(w, tank, at);
        ticks(w, 61);
        check(w.units[tank].elements == 4 && w.garage_jobs.empty(), "1st Tank comes to the garage and takes them over: 4 of 4");
    }

    std::printf("A wrecked garage, and saves:\n");
    {
        World w = base;
        w.stock.cash = 1e6;
        w.stock.replacements = 40;
        w.order_garage_job(G, GJ_TANK_PLATOON, -1);
        ticks(w, 600);
        std::vector<uint8_t> s = w.save_state();
        World l;
        l.generate(1989, 24, 22);
        std::string err;
        const bool ok = l.load_state(s.data(), s.size(), &err);
        check(ok && l.garage_jobs.size() == 1 && l.garage_jobs[0].due == w.garage_jobs[0].due, "the queue is saved and loaded");
        ticks(w, 300);
        ticks(l, 300);
        check(w.save_state() == l.save_state(), "and replays byte for byte");
        w.holdings[G].wrecked = true;
        ticks(w, 61);
        check(w.garage_jobs.empty() && w.stock.cash == 1e6 - 800000, "a wrecked garage loses its work and what was paid");
    }

    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
