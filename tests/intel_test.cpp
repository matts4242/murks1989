// Headless checks of terrain intelligence, fog of war for the ground (MRK-33): what the general
// sheet shows of ground no one has surveyed, surveying by sight (a hilltop sees more than a
// valley, fog and night shrink it), held places and the AI's operating area, routes planned on
// what the side knows (a marsh the map didn't show is driven around once it is seen, and the
// unit says so), the sides' separate knowledge, the planning map's "not surveyed", the
// sandbox's reveal, and save/load replaying it all exactly. Exit code 0 = all passed.
#include "murks/planning.hpp"
#include "murks/sim.hpp"

#include <cmath>
#include <cstdio>
#include <fstream>
#include <iterator>
#include <string>

using namespace murks;

static int failures = 0;
static void check(bool ok, const char *what) {
    std::printf("  [%s] %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) ++failures;
}

// A flat 128 x 128-hex map of open ground at 100 m: a marsh at columns 50-80, rows 44-84; a
// hill at (20, 20) (160 m) and a hollow at (20, 104) inside a ring of 140 m ground; a minor road
// along row 13 from column 30 east.
static std::vector<uint8_t> intel_map_bytes() {
    Map m;
    m.init(2, 2);
    for (int r = 0; r < m.rows(); ++r)
        for (int c = 0; c < m.cols(); ++c) {
            Hex &h = m.at(c, r);
            h.elev = 100;
            h.terrain = (c >= 50 && c <= 80 && r >= 44 && r <= 84) ? T_WETLAND : T_OPEN;
            h.cover = 0;
            h.features = 0;
        }
    for (int r = 0; r < m.rows(); ++r)
        for (int c = 0; c < m.cols(); ++c) {
            const int dh = hex_distance({c, r}, {20, 20}), dv = hex_distance({c, r}, {20, 104});
            if (dh == 0) m.at(c, r).elev = 160; // a peak: its slopes fall away in sight of the top
            if (dh == 1) m.at(c, r).elev = 140;
            if (dv == 2 || dv == 3) m.at(c, r).elev = 140;
        }
    for (int c = 30; c + 1 < m.cols(); ++c) m.link({c, 13}, {c + 1, 13}, NET_ROAD);
    m.name = "intel-flat";
    m.save("intel_flat.murksmap");
    std::ifstream f("intel_flat.murksmap", std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    std::remove("intel_flat.murksmap");
    return bytes;
}

static World flat_world() {
    static const std::vector<uint8_t> bytes = intel_map_bytes();
    World w;
    w.load_map(bytes.data(), bytes.size());
    w.reseed_rng(5);
    w.time_min = 10 * 60 - 1;
    w.formations.push_back({"Blue", SIDE_PLAYER, -1, false, 0, {}});
    w.formations.push_back({"Red", SIDE_HOSTILE, -1, false, 0, {}});
    return w;
}

static int add(World &w, int formation, UnitType t, HexCoord at) {
    Unit u;
    u.id = (int)w.units.size();
    u.side = w.formations[formation].side;
    u.type = t;
    u.name = std::string(formation == 0 ? "Blue " : "Red ") + unit_type_info(t).name;
    u.formation = formation;
    u.pos = u.prev_pos = u.dest = at;
    u.elements_max = u.elements = World::element_count(u);
    if (formation == 1) {
        u.ai_next = 1ll << 40;
        u.roe = ROE_HOLD;
    }
    w.formations[formation].members.push_back(u.id);
    w.units.push_back(u);
    return u.id;
}

static Waypoint wp(int c, int r, MoveMode mode = MV_HASTY) {
    Waypoint w;
    w.at = {c, r};
    w.mode = mode;
    return w;
}

static bool path_enters(const World &w, const std::vector<int> &path, uint8_t terrain) {
    for (int idx : path)
        if (w.map.at_index(idx).terrain == terrain) return true;
    return false;
}

int main() {
    char msg[256];

    std::printf("Off by default: a hand-built world knows everything:\n");
    {
        World w = flat_world();
        check(!w.terrain_intel && w.surveyed(SIDE_PLAYER, w.map.index({60, 60})), "no fog until a scenario turns it on");
        const RouteEstimate r = w.route_estimate({30, 64}, {100, 64}, M_TRACKED, MV_HASTY);
        check(r.found && r.unsurveyed_km == 0 && !path_enters(w, r.path, T_WETLAND), "the ruler routes round the marsh");
    }

    std::printf("The general sheet:\n");
    {
        World w = flat_world();
        w.set_terrain_intel(true);
        const int marsh = w.map.index({60, 60}), road = w.map.index({40, 13});
        check(!w.surveyed(SIDE_PLAYER, marsh) && !w.surveyed(SIDE_HOSTILE, marsh), "nothing surveyed at the start");
        check(w.known_hex(SIDE_PLAYER, marsh).terrain == T_OPEN, "an unsurveyed marsh reads as open ground");
        check(!(w.known_hex(SIDE_PLAYER, road).features & F_ROAD), "a minor road is not on the general sheet");
        check(w.known_hex(SIDE_PLAYER, w.map.index({20, 20})).elev < 160 && w.known_hex(SIDE_PLAYER, w.map.index({20, 20})).elev > 100,
              "a small hill shows only as a gentle rise (heights smoothed over 5 km)");
        w.survey_radius(SIDE_PLAYER, {60, 60}, 0);
        check(w.known_hex(SIDE_PLAYER, marsh).terrain == T_WETLAND && w.known_hex(SIDE_HOSTILE, marsh).terrain == T_OPEN,
              "surveyed: the true hex, for that side only");
    }

    std::printf("General sheet on a generated map with a scenario:\n");
    {
        World w;
        w.generate(1989, 24, 22);
        w.setup_scenario(0);
        check(w.terrain_intel, "setup_scenario turns terrain intelligence on");
        const HexCoord home = w.map.settlements[w.player_home].pos;
        int water = -1, forest = -1, big_town = -1, village = -1, minor_road = -1, major_road = -1;
        for (int i = 0; i < w.map.hex_count(); ++i) {
            if (w.surveyed(SIDE_PLAYER, i)) continue;
            const Hex &h = w.map.at_index(i);
            if (h.terrain == T_WATER && water < 0) water = i;
            if (h.terrain == T_FOREST && forest < 0) forest = i;
            if (h.terrain == T_URBAN && h.settlement != NO_SETTLEMENT) {
                const int pop = w.map.settlements[h.settlement].population;
                if (pop >= GENERAL_TOWN_POP && big_town < 0) big_town = i;
                if (pop < 5000 && village < 0) village = i;
            }
            if ((h.features & F_ROAD) && !(h.features & F_MAJOR_ROAD) && minor_road < 0) minor_road = i;
            if ((h.features & F_MAJOR_ROAD) && major_road < 0) major_road = i;
        }
        check(water >= 0 && w.known_hex(SIDE_PLAYER, water).terrain == T_WATER, "water is on the sheet");
        check(forest >= 0 && w.known_hex(SIDE_PLAYER, forest).terrain == T_OPEN, "forest is not");
        check(big_town >= 0 && w.known_hex(SIDE_PLAYER, big_town).terrain == T_URBAN, "a town of 20,000 or more is on the sheet");
        check(village >= 0 && w.known_hex(SIDE_PLAYER, village).terrain == T_OPEN, "a village is not");
        check(minor_road >= 0 && !(w.known_hex(SIDE_PLAYER, minor_road).features & F_ROAD), "a minor road is not");
        check(major_road < 0 || (w.known_hex(SIDE_PLAYER, major_road).features & F_ROAD), "a main road is");
        // Starting knowledge: the home town's 5 km, and each AI unit's 30 km for its own side.
        check(w.surveyed(SIDE_PLAYER, w.map.index(home)) &&
                  w.surveyed(SIDE_PLAYER, w.map.index({home.col + SURVEY_TOWN_HEXES - 1, home.row})),
              "the home town and 5 km around it are known");
        int hostile = -1;
        for (const Unit &u : w.units)
            if (u.side == SIDE_HOSTILE && u.alive) {
                hostile = u.id;
                break;
            }
        const HexCoord hp = w.units[hostile].pos;
        const HexCoord near{std::min(w.map.cols() - 1, hp.col + SURVEY_AI_START_HEXES - 2), hp.row};
        check(w.surveyed(SIDE_HOSTILE, w.map.index(near)), "the hostile side knows 30 km around its units");
        check(!w.surveyed(SIDE_PLAYER, w.map.index(hp)) || hex_distance(hp, home) < 30, "...and the company doesn't");
        // A place taken teaches the new owner its surroundings at the next pass.
        int town = -1;
        for (int k = 1; k < (int)w.holdings.size(); ++k)
            if (w.holdings[k].kind == HK_TOWN && w.holdings[k].owner < 0 && !w.surveyed(SIDE_PLAYER, w.map.index(w.holdings[k].pos))) {
                town = k;
                break;
            }
        check(town > 0, "an unheld town the company has not surveyed");
        if (town > 0) {
            w.holdings[town].owner = SIDE_PLAYER;
            w.update_intel();
            check(w.surveyed(SIDE_PLAYER, w.map.index(w.holdings[town].pos)), "taking it surveys the ground around it");
            w.holdings[town].owner = SIDE_HOSTILE;
            w.update_intel();
            check(w.surveyed(SIDE_PLAYER, w.map.index(w.holdings[town].pos)), "losing it keeps what was learned");
        }
    }

    std::printf("Surveying by sight:\n");
    {
        World w = flat_world();
        w.set_terrain_intel(true);
        const int hill = w.survey_from(SIDE_PLAYER, {20, 20}, 8);
        const int hollow = w.survey_from(SIDE_HOSTILE, {20, 104}, 8);
        std::snprintf(msg, sizeof msg, "from the hilltop %d hexes, from the hollow %d", hill, hollow);
        check(hill > 150 && hollow < 40, msg);
        World f = flat_world();
        f.set_terrain_intel(true);
        const int tank = add(f, 0, U_TANK, {40, 30}), recon = add(f, 0, U_RECON, {40, 30});
        check(f.effective_spot_range(f.units[recon]) > f.effective_spot_range(f.units[tank]),
              "recon surveys further than a tank: its longer spotting range");
        const float clear = f.effective_spot_range(f.units[tank]);
        f.set_weather(W_FOG, 0.1f);
        const float fog = f.effective_spot_range(f.units[tank]);
        const int n_fog = f.survey_from(SIDE_PLAYER, {40, 30}, fog);
        std::snprintf(msg, sizeof msg, "fog shrinks it: %.0f hexes in fog against %.0f clear (%d hexes surveyed)", fog, clear, n_fog);
        check(fog < clear && n_fog < 3 * (int)(clear * clear), msg);
    }

    std::printf("Routes on assumed ground, surprises on arrival:\n");
    {
        World w = flat_world();
        w.set_terrain_intel(true);
        const int tank = add(w, 0, U_TANK, {30, 64});
        const RouteEstimate blind = w.route_estimate({30, 64}, {100, 64}, M_TRACKED, MV_HASTY);
        std::snprintf(msg, sizeof msg, "unsurveyed, the ruler plans straight through the marsh as open ground (%.0f min, %.1f km not surveyed)",
                      blind.minutes, blind.unsurveyed_km);
        check(blind.found && path_enters(w, blind.path, T_WETLAND) && blind.unsurveyed_km > 30, msg);
        World seen = w;
        seen.reveal_terrain(SIDE_PLAYER);
        const RouteEstimate known = seen.route_estimate({30, 64}, {100, 64}, M_TRACKED, MV_HASTY);
        std::snprintf(msg, sizeof msg, "surveyed, it goes round (%.0f min, %.1f km not surveyed)", known.minutes, known.unsurveyed_km);
        check(known.found && !path_enters(seen, known.path, T_WETLAND) && known.minutes > blind.minutes && known.unsurveyed_km == 0, msg);
        std::vector<int> leg;
        const float eta = w.plan_leg(tank, {30, 64}, {100, 64}, MV_HASTY, leg);
        check(std::fabs(eta - blind.minutes) < 1.0f, "the route preview's time is on the same assumed ground");

        check(w.order_route(tank, {wp(100, 64)}) >= 0, "ordered across");
        w.drain_events();
        int t = 0, marsh_hexes = 0;
        std::string report;
        HexCoord last = w.units[tank].pos;
        for (; t < 600; ++t) {
            w.tick();
            for (auto &e : w.drain_events())
                if (e.text.find("re-routes") != std::string::npos) report = e.text;
            const Unit &u = w.units[tank];
            if (u.pos != last && w.map.at(u.pos).terrain == T_WETLAND) ++marsh_hexes;
            last = u.pos;
            if (!u.pending.active && !u.on_route() && !u.moving()) break;
        }
        const Unit &u = w.units[tank];
        std::snprintf(msg, sizeof msg, "it re-plans on seeing the marsh and arrives in %d min (%lld re-plans, %d marsh hexes driven)",
                      t, (long long)w.stats().surprise_replans, marsh_hexes);
        check(u.pos == HexCoord{100, 64} && w.stats().surprise_replans >= 1 && marsh_hexes <= 3, msg);
        std::printf("     report: %s\n", report.c_str());
        check(!report.empty() && report.find("more than planned") != std::string::npos, "and says so, with the new time");
        // Straight through would have been 31 marsh hexes at the true cost.
        const float straight = 39 * terrain_minutes(M_TRACKED, T_OPEN) + 31 * terrain_minutes(M_TRACKED, T_WETLAND);
        std::snprintf(msg, sizeof msg, "quicker than ploughing on through it (%d min against about %.0f)", t, straight);
        check(t < straight, msg);
        check(!w.surveyed(SIDE_HOSTILE, w.map.index({50, 64})), "what the company surveys teaches the hostile side nothing");
    }

    std::printf("A road found on the way:\n");
    {
        World w = flat_world();
        w.set_terrain_intel(true);
        // Wheels are much faster on a road; this one starts beyond sight of the start, two hexes
        // off the planned way.
        const int truck = add(w, 0, U_RECON, {4, 15});
        w.order_route(truck, {wp(120, 15)});
        int t = 0, on_road = 0;
        for (; t < 900; ++t) {
            w.tick();
            const Unit &u = w.units[truck];
            if (u.moving() && u.pos.row == 13) ++on_road;
            if (!u.pending.active && !u.on_route() && !u.moving()) break;
        }
        std::snprintf(msg, sizeof msg, "a wheeled unit seeing an unknown road beside its way takes it (%d hexes on it, %lld look%s)",
                      on_road, (long long)w.stats().better_replans, w.stats().better_replans == 1 ? "" : "s");
        check(on_road > 50 && w.stats().better_replans >= 1, msg);
    }

    std::printf("Planning map:\n");
    {
        World w = flat_world();
        w.set_terrain_intel(true);
        w.survey_radius(SIDE_PLAYER, {30, 64}, 4);
        std::vector<uint8_t> rgba;
        build_plan_rgba(w, PLAN_GOING_TRACKED, rgba);
        auto px = [&](HexCoord h) {
            const uint8_t *p = &rgba[((size_t)h.row * w.map.cols() + h.col) * 4];
            return (uint32_t)p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24;
        };
        check(px({60, 60}) == px({100, 20}) && px({60, 60}) != px({30, 64}),
              "unsurveyed marsh and open ground look the same (not surveyed), unlike surveyed ground");
        std::vector<PlanKey> key;
        plan_key(PLAN_GOING_TRACKED, key);
        check(!key.empty() && key.back().label == "Not surveyed", "the key says so");
        Profile p;
        profile_line(w, {30, 64}, {70, 64}, SPOT_EYE_M, SPOT_TARGET_M, p);
        bool known_first = !p.pts.empty() && p.pts.front().surveyed, unknown_marsh = false;
        for (const auto &pt : p.pts)
            if (pt.hex == HexCoord{60, 64}) unknown_marsh = !pt.surveyed && pt.terrain == T_OPEN;
        check(known_first && unknown_marsh, "the profile marks unsurveyed points and shows them as the sheet does");
        w.reveal_terrain(SIDE_PLAYER);
        build_plan_rgba(w, PLAN_GOING_TRACKED, rgba);
        check(px({60, 60}) != px({100, 20}), "revealed (the sandbox): the marsh shows as marsh");
        check(w.surveyed_count(SIDE_PLAYER) == w.map.hex_count(), "reveal_terrain: every hex known");
    }

    std::printf("Save/load:\n");
    {
        World w;
        w.generate(1989, 24, 22);
        w.setup_scenario(6);
        for (int i = 0; i < 240; ++i) w.tick();
        const int known = w.surveyed_count(SIDE_PLAYER), known_h = w.surveyed_count(SIDE_HOSTILE);
        std::vector<uint8_t> s = w.save_state();
        std::snprintf(msg, sizeof msg, "after 4 hours: the company knows %d hexes, the hostiles %d; save %zu bytes", known, known_h, s.size());
        check(known > 0 && known_h > known, msg);
        for (int i = 0; i < 240; ++i) w.tick();
        const std::vector<uint8_t> a = w.save_state();
        World r;
        r.generate(1989, 24, 22);
        r.setup_scenario(6);
        std::string err;
        check(r.load_state(s.data(), s.size(), &err), ("load ok " + err).c_str());
        check(r.surveyed_count(SIDE_PLAYER) == known && r.surveyed_count(SIDE_HOSTILE) == known_h, "the knowledge loads back");
        for (int i = 0; i < 240; ++i) r.tick();
        check(r.save_state() == a, "replay after load is identical, byte for byte");
        std::vector<uint8_t> old = s;
        old[7] = 'O'; // v24
        check(!r.load_state(old.data(), old.size(), &err) && err.find("older version") != std::string::npos, "a v24 save is refused");
    }

    if (failures) std::printf("intel_test: %d FAILED\n", failures);
    else std::printf("intel_test: all passed\n");
    return failures;
}
