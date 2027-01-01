#include "murks/sim.hpp"

#include <algorithm>
#include <iterator>
#include <cctype>
#include <cstdarg>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <type_traits>

namespace murks {

namespace {

constexpr int BUCKET = 32;          // hexes per spatial bucket side
constexpr int HOT_RANGE = 20;       // hexes (10 km)
constexpr int WARM_RANGE = 80;      // hexes (40 km)
constexpr int HOT_HOLD_MIN = 30;    // minutes a zone stays hot after contact ends
constexpr int RADIO_RANGE = 40;     // hexes (20 km): vehicle radio (R-123) before couriers are needed
constexpr int RADIO_RANGE_FOOT = 12; // hexes (6 km): manpack radio (R-107) for units on foot
constexpr int MAX_PATHS_PER_TICK = 10;
constexpr int CONTACT_RANGE = 10;   // hexes (5 km): a hostile in sight this close caps fast-forward

const UnitTypeInfo kTypes[U_TYPE_COUNT] = {
    // name        mobility    spot wpn  fire  anti-arm armd  indir intv fuel/hex litres ammo_t crew rnds %/rnd
    // Tanks: 1-minute cycle of 2 aimed rounds each (DIA 1976: 3 rounds in 100 s, 1 per 15-45 s
    // short halt), 40 rounds a load (T-55 43, T-72 44). Guns: 4-minute missions (FM 100-2-1).
    {"HQ", M_WHEELED, 8, 2, 1.0f, 0.1f, false, false, 3, 0.10f, 600, 0.4f, 25, 1, 0},
    {"Tank Plt", M_TRACKED, 8, 5, 9.0f, 1.0f, true, false, 1, 0.15f, 4000, 6.0f, 16, 2, 2.5f},
    {"Mech Plt", M_TRACKED, 8, 4, 6.0f, 0.8f, true, false, 3, 0.12f, 1800, 3.0f, 30, 1, 0},
    {"Rifle Plt", M_FOOT, 6, 2, 4.0f, 0.5f, false, false, 3, 0.0f, 0, 1.0f, 35, 1, 0},
    {"Recon Sect", M_WHEELED, 14, 3, 2.5f, 0.25f, false, false, 3, 0.08f, 500, 0.5f, 15, 1, 0},
    {"Arty Bty", M_TRACKED, 6, 30, 12.0f, 0.6f, false, true, 4, 0.12f, 2400, 18.0f, 30, 1, 0},
    // Supply column: 6 Ural-375D (4.5 t each), 2 men a truck with small arms. About 48 L/100 km
    // loaded: 1.4 L a hex for the column, 0.08% of its 1,800 L. First estimates (MRK-09).
    {"Supply Col", M_WHEELED, 6, 1, 0.5f, 0.05f, false, false, 3, 0.08f, 1800, 0.2f, 12, 1, 0},
    // Engineer platoon: 2 squads on 2 GAZ-66 trucks with tools and explosives; rifles and an
    // RPG. First estimates (engineers card).
    {"Engr Plt", M_WHEELED, 6, 2, 2.0f, 0.3f, false, false, 3, 0.06f, 500, 0.6f, 22, 1, 0},
};

// Minutes per hex off the road by mobility and terrain (water, open, fields, forest, wetland,
// urban, mixed), for a hasty move; careful and assault moves take longer (step_minutes).
// Mixed (hedgerows and copses) sits between fields and forest: the gaps have to be found.
// Vehicles (MRK-43, 1989 figures): a hasty move is the fastest of the three tactical moves, about
// 15 km/h for tracks on open ground (2 min a hex), like the 12-15 km/h of companies moving up in
// columns (Soviet drill); the earlier 2.5 min (12 km/h) made it no faster than an assault. Every
// vehicle terrain was scaled by the same 0.8. Feet unchanged.
const float kTerrainCost[3][T_COUNT] = {
    {-1, 2.0f, 2.4f, 4.8f, 11.2f, 2.4f, 2.8f},  // tracked
    {-1, 3.2f, 4.0f, 8.0f, 24.0f, 1.6f, 4.8f},  // wheeled
    {-1, 7.0f, 8.0f, 10.0f, 16.0f, 7.0f, 8.0f}, // foot
};
const float kRoadCost[3] = {1.2f, 0.9f, 6.0f};
// Careful and assault moves against a hasty one (MRK-43). The mounted assault goes at about
// 12 km/h, 200 m a minute, so tanks can fire from a brief halt (FM 100-2-1, 1984): 2.5 min a hex
// of open ground, 1.25 x the hasty 2 min. Careful (traveling overwatch: pausing to look and cover)
// 1.5 x, 10 km/h; bounding overwatch (doctrine, MRK-39) halts half the team on top of that.
constexpr float CAREFUL_FACTOR = 1.5f;
constexpr float ASSAULT_FACTOR = 1.25f;
const float kRiverPenalty[3] = {25.0f, 60.0f, 20.0f};

// Slope (MRK-04). Factor on a step's minutes by the grade of the step (rise over the 500 m
// between hex centres), for vehicles from these points, linear in between and held beyond the
// last. A 500 m average hides steeper pitches inside the hex, so these bite earlier than the
// vehicles' rated gradients (about 60%): from 30% a hex is severely restricted for armour
// (cf. FM 34-130's 30% / 45% categories) and worse for wheels, which lose traction and power
// first. Nothing is made impassable: a slow climb is always possible, so routes and reach stay
// as before. Estimates.
const float kGradePts[8] = {0.0f, 0.05f, 0.10f, 0.15f, 0.20f, 0.30f, 0.45f, 0.60f};
const float kClimbFactor[2][8] = {
    {1.0f, 1.05f, 1.2f, 1.4f, 1.7f, 2.6f, 5.0f, 10.0f}, // tracked
    {1.0f, 1.15f, 1.4f, 1.8f, 2.4f, 4.0f, 10.0f, 20.0f}, // wheeled
};
const float kFootSlopeCap = 8.0f;

float vehicle_climb_factor(int mob, float grade) {
    if (grade <= 0.0f) return 1.0f;
    const float *f = kClimbFactor[mob == M_WHEELED ? 1 : 0];
    for (int i = 1; i < 8; ++i)
        if (grade < kGradePts[i]) return f[i - 1] + (f[i] - f[i - 1]) * (grade - kGradePts[i - 1]) / (kGradePts[i] - kGradePts[i - 1]);
    return f[7];
}

const char *kMonths[12] = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
const int kMonthDays[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};

// "28,000": whole numbers with thousands separators, for the war diary.
static std::string thousands(double v) {
    long long n = (long long)std::llround(v);
    std::string s = std::to_string(n < 0 ? -n : n), out;
    for (int i = (int)s.size() - 1, k = 0; i >= 0; --i, ++k) {
        if (k && k % 3 == 0) out.insert(out.begin(), ',');
        out.insert(out.begin(), s[i]);
    }
    return n < 0 ? "-" + out : out;
}

float cover_mod(const Hex &h, bool soft_target) { return terrain_cover_factor(h.terrain, soft_target); }

std::string fmt(const char *f, ...) {
    char buf[512];
    va_list ap, ap2;
    va_start(ap, f);
    va_copy(ap2, ap);
    const int n = std::vsnprintf(buf, sizeof(buf), f, ap);
    va_end(ap);
    std::string out;
    if (n >= (int)sizeof(buf)) { // longer than the buffer (a long report or diary line): format again in full
        out.resize((size_t)n + 1);
        std::vsnprintf(&out[0], out.size(), f, ap2);
        out.resize((size_t)n);
    } else {
        out = buf;
    }
    va_end(ap2);
    return out;
}

} // namespace

float terrain_cover_factor(int terrain, bool soft_target) {
    switch (terrain) {
        case T_FOREST: return soft_target ? 0.5f : 0.7f;
        case T_URBAN: return soft_target ? 0.4f : 0.6f;
        case T_WETLAND: return 0.9f;
        case T_MIXED: return soft_target ? 0.75f : 0.85f; // hedgerows and copses: some cover
        default: return 1.0f;
    }
}

float terrain_minutes(int mobility, int terrain) { return kTerrainCost[mobility][terrain]; }
float road_minutes(int mobility) { return kRoadCost[mobility]; }
float river_penalty_minutes(int mobility) { return kRiverPenalty[mobility]; }

float slope_factor(int mobility, float grade, bool road) {
    if (road) grade *= SLOPE_ROAD_SHARE;
    if (mobility == M_FOOT) {
        // Tobler's hiking function against level ground: fastest on a gentle descent (-5%).
        float f = std::exp(3.5f * (std::fabs(grade + 0.05f) - 0.05f));
        return std::min(f, kFootSlopeCap);
    }
    return vehicle_climb_factor(mobility, grade >= 0.0f ? grade : -grade * SLOPE_DESCENT_SHARE);
}

float slope_factor_min(int mobility) { return mobility == M_FOOT ? std::exp(-3.5f * 0.05f) : 1.0f; }

const UnitTypeInfo &unit_type_info(int type) { return kTypes[type < 0 || type >= U_TYPE_COUNT ? 0 : type]; }

const char *holding_kind_name(int kind) {
    static const char *names[HK_COUNT] = {"Town", "Farm collective", "Fuel depot", "Ammo dump", "Field garage", "Supply depot"};
    return names[kind < 0 || kind >= HK_COUNT ? 0 : kind];
}

const char *levy_kind_name(int kind) {
    static const char *names[LV_COUNT] = {"food", "fuel", "cash", "men"};
    return names[kind < 0 || kind >= LV_COUNT ? 0 : kind];
}

const char *convoy_state_name(int state) {
    static const char *names[6] = {"With the trains", "To the source", "Loading", "To the destination",
                                   "Unloading", "Returning to the trains"};
    return names[state < 0 || state >= 6 ? 0 : state];
}

World::World() : rng_(1989) {}

GenStats World::generate(uint32_t s, int chunks_x, int chunks_y) {
    seed = s;
    GenParams p;
    p.seed = s;
    p.chunks_x = chunks_x;
    p.chunks_y = chunks_y;
    GenStats st = generate_map(map, p);
    attach_map();
    return st;
}

// Maximum range with the standard HE round, from FM 100-2-3 (1991), Jane's and the makers' data.
// Rocket-assisted rounds (2S1 21.9 km, 2S3 24 km, M109A2 23.5 km, ...) are left out: few were
// issued, and a 1989 company would not have them.
static const GunInfo kGuns[] = {
    // Warsaw Pact howitzers and guns
    {"2S1", "122 mm SP howitzer 2S1", 15.3},
    {"D-30", "122 mm howitzer D-30", 15.4},
    {"D-30A", "122 mm howitzer D-30A", 15.4},
    {"M-30", "122 mm howitzer M-30", 11.8},
    {"M1938", "122 mm howitzer M-30", 11.8},
    {"2S3", "152 mm SP howitzer 2S3", 18.5},
    {"D-20", "152 mm gun-howitzer D-20", 17.4},
    {"ML-20", "152 mm gun-howitzer ML-20", 17.2},
    {"D-1", "152 mm howitzer D-1", 12.4},
    {"DANA", "152 mm SP howitzer vz. 77 DANA", 18.7},
    {"2S19", "152 mm SP howitzer 2S19", 24.7},
    {"2A65", "152 mm howitzer 2A65", 24.7},
    {"2S5", "152 mm SP gun 2S5", 27.0},
    {"2A36", "152 mm gun 2A36", 27.0},
    {"2S7", "203 mm SP gun 2S7", 37.5},
    // Rocket launchers
    {"BM-21", "122 mm MRL BM-21", 20.4},
    {"RM-70", "122 mm MRL RM-70", 20.4},
    {"BM-27", "220 mm MRL BM-27", 35.0},
    // Mortars and gun-mortars
    {"2S9", "120 mm SP gun-mortar 2S9", 8.8},
    {"2S4", "240 mm SP mortar 2S4", 9.6},
    {"2S12", "120 mm mortar 2S12", 7.1},
    {"2B11", "120 mm mortar 2B11", 7.1},
    {"M-1943", "120 mm mortar M-1943", 5.7},
    {"PM-43", "120 mm mortar M-1943", 5.7},
    {"2B9", "82 mm automatic mortar 2B9", 4.3},
    {"2B14", "82 mm mortar 2B14", 4.3},
    {"M-37", "82 mm mortar M-37", 3.0},
    // NATO
    {"M109", "155 mm SP howitzer M109", 14.6},
    {"M109A1", "155 mm SP howitzer M109A1", 18.1},
    {"M109A2", "155 mm SP howitzer M109A2", 18.1},
    {"M109A3", "155 mm SP howitzer M109A3", 18.1},
    {"M110", "203 mm SP howitzer M110", 16.8},
    {"M110A2", "203 mm SP howitzer M110A2", 22.9},
    {"M198", "155 mm howitzer M198", 18.1},
    {"M114", "155 mm howitzer M114", 14.6},
    {"FH-70", "155 mm howitzer FH-70", 24.0},
    {"FH70", "155 mm howitzer FH-70", 24.0},
    {"M101", "105 mm howitzer M101", 11.3},
    {"M102", "105 mm howitzer M102", 11.5},
    {"L118", "105 mm light gun L118", 17.2},
    {"M270", "227 mm MLRS M270", 32.0},
    {"MLRS", "227 mm MLRS M270", 32.0},
    {"LARS", "110 mm MRL LARS", 14.0},
    {"L16", "81 mm mortar L16", 5.7},
    {"M252", "81 mm mortar M252", 5.6},
    {"M29", "81 mm mortar M29", 4.6},
    {"M30", "107 mm mortar M30", 6.8},
};

const GunInfo *gun_info(const std::string &e) {
    auto alnum = [](char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); };
    for (const GunInfo &g : kGuns) {
        const size_t n = std::strlen(g.key);
        for (size_t at = e.find(g.key); at != std::string::npos; at = e.find(g.key, at + 1)) {
            const bool start = at == 0 || !alnum(e[at - 1]);
            const bool end = at + n == e.size() || !alnum(e[at + n]);
            if (start && end) return &g;
        }
    }
    return nullptr;
}

bool World::load_map(const uint8_t *data, size_t size) {
    if (!map.load_from_memory(data, size)) return false;
    attach_map();
    return true;
}

void World::attach_map() {
    pf_.attach(&map);
    bucket_cols_ = (map.cols() + BUCKET - 1) / BUCKET;
    bucket_rows_ = (map.rows() + BUCKET - 1) / BUCKET;
    buckets_.assign((size_t)bucket_cols_ * bucket_rows_, {});
    units.clear();
    formations.clear();
    holdings.clear();
    routes.clear();
    fire_requests.clear();
    fire_plans.clear();
    next_fire_plan = 1;
    next_fire_request = 1;
    label_land_regions();
    terrain_intel = false; // MRK-33: a new map starts with everything known until a scenario says otherwise
    reveal_player_terrain = false;
    for (auto &b : surveyed_) b.clear();
    general_elev_.clear();
    general_cls_.clear();
}

// Every connected piece of land gets its own number, so a route to an island or across
// the sea is known to be impossible without running the pathfinder into the ground.
void World::label_land_regions() {
    const int n = map.cols() * map.rows();
    region_.assign((size_t)n, -1);
    std::vector<int> stack;
    int next = 0;
    for (int start = 0; start < n; ++start) {
        if (region_[start] >= 0 || map.at_index(start).terrain == T_WATER) continue;
        region_[start] = next;
        stack.push_back(start);
        while (!stack.empty()) {
            int idx = stack.back();
            stack.pop_back();
            HexCoord h = map.coord_of(idx);
            for (int d = 0; d < 6; ++d) {
                HexCoord nb = neighbor(h, d);
                if (!map.in_bounds(nb)) continue;
                int ni = map.index(nb);
                if (region_[ni] >= 0 || map.at_index(ni).terrain == T_WATER) continue;
                region_[ni] = next;
                stack.push_back(ni);
            }
        }
        ++next;
    }
}

bool World::reachable(HexCoord a, HexCoord b) const {
    if (!map.in_bounds(a) || !map.in_bounds(b)) return false;
    int ra = region_[map.index(a)], rb = region_[map.index(b)];
    return ra >= 0 && ra == rb;
}

// ------------------------------------------------------------------------------------
// Scenario
// ------------------------------------------------------------------------------------

int World::spawn(int formation, int8_t side, UnitType type, const std::string &name, const std::string &equip,
                 HexCoord near, std::vector<int> &taken) {
    // Nearest free land hex, searching outward ring by ring.
    HexCoord best = near;
    bool found = false;
    for (int radius = 0; radius < 12 && !found; ++radius) {
        for (int dr = -radius; dr <= radius && !found; ++dr) {
            for (int dc = -radius - 1; dc <= radius + 1 && !found; ++dc) {
                HexCoord h{near.col + dc, near.row + dr};
                if (!map.in_bounds(h) || hex_distance(h, near) != radius) continue;
                if (map.at(h).terrain == T_WATER) continue;
                int idx = map.index(h);
                if (std::find(taken.begin(), taken.end(), idx) != taken.end()) continue;
                best = h;
                found = true;
                taken.push_back(idx);
            }
        }
    }
    Unit u;
    u.id = (int)units.size();
    u.side = side;
    u.type = type;
    u.name = name;
    u.equipment = equip;
    u.formation = formation;
    u.slot = (int)formations[formation].members.size();
    u.pos = u.prev_pos = u.dest = best;
    for (auto &p : u.last_seen_pos) p = best;
    u.morale = side == SIDE_PLAYER ? 75 : 65;
    u.elements_max = u.elements = element_count(u);
    u.ai_next = rng_.range_int(0, 30);
    assign_officer(u);
    formations[formation].members.push_back(u.id);
    units.push_back(u);
    return u.id;
}

void World::setup_scenario(int extra_groups, int kind) {
    units.clear();
    reinforcements.clear();
    garage_jobs.clear();
    formations.clear();
    groups.clear();
    holdings.clear();
    routes.clear();
    fire_requests.clear();
    fire_plans.clear();
    next_fire_plan = 1;
    next_fire_request = 1;
    events_.clear();
    stock = CompanyStock{};
    used_diesel_l_ = used_ammo_t_ = 0;
    outcome_ = OUT_ONGOING;
    outcome_text_.clear();
    default_standoff = 0;
    trains_announced_ = -1;
    stats_.kills = stats_.losses = 0;
    time_min = 6 * 60; // 14 April 1989, 06:00
    sandbox = false;
    hostile_ai = true;
    clock_started_ = false;
    civilians.clear();
    civ_next_id_ = 0;
    infl_been_.clear();
    infl_seen_.clear();
    diary.clear();
    diary_day_ = DiaryDay{};
    seat_stage = SEAT_BILLET;
    cp_since = -1;
    influence_points = influence_km2 = influence_km2_day = 0;
    active_towns_.clear();
    danger_.clear();
    incidents_.clear();
    town_country_.clear();
    civ_hex_count_.clear();
    civ_rng_.reseed(rng_.state() ^ 0x5EEDC1u); // read, not drawn: the military dice stay as they were
    scenario = kind == SC_THREE_WAY ? SC_THREE_WAY : kind == SC_TEST ? SC_TEST : SC_CONTRACT;
    const bool three_way = scenario == SC_THREE_WAY;
    const bool test = scenario == SC_TEST;
    rng_.reseed(seed * 31ull + 7);
    // The weather's own dice (the random model, outside the real 1989 reports).
    wx_rng_.reseed(seed * 131ull + 0xA11CEull);
    off_rng_.reseed(seed * 977ull + 0x0FF1CEull); // officers' names and temperaments
    {
        const double u = wx_rng_.uniform();
        set_weather(u < 0.4 ? W_CLEAR : (u < 0.85 ? W_OVERCAST : W_FOG), (float)wx_rng_.range(0.0, 0.3));
    }
    const auto &S = map.settlements;
    if (S.empty()) return;

    auto settlement_at = [&](HexCoord want, int min_pop, int max_pop) {
        int best = 0, bd = 1 << 30;
        for (int i = 0; i < (int)S.size(); ++i) {
            if (S[i].population < min_pop || S[i].population > max_pop) continue;
            int d = hex_distance(want, S[i].pos);
            if (d < bd) {
                bd = d;
                best = i;
            }
        }
        return best;
    };
    auto settlement_near = [&](double nx, double ny, int min_pop, int max_pop) {
        return settlement_at({(int)(nx * map.cols()), (int)(ny * map.rows())}, min_pop, max_pop);
    };

    // ---- The player's company -------------------------------------------------------
    player_home = settlement_near(0.38, 0.52, 8000, 250000);
    HexCoord home = S[player_home].pos;
    // The weather is the real 1989 weather at the station nearest the home town, where the map
    // has coordinates (the random model otherwise, and outside the reports' dates).
    set_weather_station(nearest_weather_station(map, hex_center(home)));
    formations.push_back({"Company Murks", SIDE_PLAYER, player_home, false, 0, {}});
    std::vector<int> taken;
    if (test) {
        // The test scenario: a small company and an empty map, with the sandbox tools to add the
        // rest. The engineers stand off the town's centre hex, so they can build at once.
        spawn(0, SIDE_PLAYER, U_HQ, "Murks HQ", "UAZ-469, R-145 radio", home, taken);
        spawn(0, SIDE_PLAYER, U_TANK, "1st Tank", "4x T-55A", {home.col + 3, home.row}, taken);
        spawn(0, SIDE_PLAYER, U_MECH, "1st Mech", "3x BMP-1", {home.col + 2, home.row - 2}, taken);
        spawn(0, SIDE_PLAYER, U_ENGINEER, "1st Engineers", "2x GAZ-66, tools, explosives", {home.col - 2, home.row + 1}, taken);
        for (int i = 0, n = (int)units.size(); i < n; ++i)
            if (units[i].type == U_MECH) add_dismounts(i);
        for (auto &u : units)
            if (u.side == SIDE_PLAYER && u.carrier < 0) stock.personnel += unit_type_info(u.type).crew;
        formations[0].start_combat = effective_combat_units(0);
        setup_holdings();
        sandbox = true; // no victory or defeat: the company is too small for the contract's rule
        push_event(EV_INFO, -1, false,
                   fmt("Test scenario: Company Murks at %s with its HQ, a tank platoon, a mech platoon and an "
                       "engineer platoon. Build a sphere of influence: every hour you score a point for each km\u00b2 "
                       "your units have been on in the last day or had in sight in the last 12 hours (recon sees "
                       "farthest), and round the places you hold: towns and villages by their loyalty, depots and "
                       "garages your engineers build. There is no enemy on the map and no victory or defeat: place "
                       "hostiles (or anything else) with the sandbox tools.",
                       S[player_home].name.c_str()));
        rebuild_buckets();
        update_zones();
        // The ground the company stands on and watches at the start (nothing scored yet).
        influence_mark_been();
        influence_mark_seen();
        influence_km2 = influence_km2_day = influence_count().km2();
        return;
    }
    spawn(0, SIDE_PLAYER, U_HQ, "Murks HQ", "UAZ-469, R-145 radio", home, taken);
    spawn(0, SIDE_PLAYER, U_TANK, "1st Tank", "4x T-55A", {home.col + 3, home.row}, taken);
    spawn(0, SIDE_PLAYER, U_TANK, "2nd Tank", "4x T-55A", {home.col + 3, home.row + 2}, taken);
    spawn(0, SIDE_PLAYER, U_MECH, "1st Mech", "3x BMP-1", {home.col + 2, home.row - 2}, taken);
    spawn(0, SIDE_PLAYER, U_MECH, "2nd Mech", "3x BMP-1", {home.col + 4, home.row + 1}, taken);
    spawn(0, SIDE_PLAYER, U_MECH, "3rd Mech", "3x BTR-60PB", {home.col + 1, home.row + 3}, taken);
    spawn(0, SIDE_PLAYER, U_INFANTRY, "1st Rifle", "35 men, RPG-7", {home.col, home.row - 1}, taken);
    spawn(0, SIDE_PLAYER, U_INFANTRY, "2nd Rifle", "35 men, RPG-7", {home.col - 1, home.row + 1}, taken);
    spawn(0, SIDE_PLAYER, U_RECON, "1st Recon", "2x BRDM-2", {home.col + 6, home.row - 1}, taken);
    spawn(0, SIDE_PLAYER, U_RECON, "2nd Recon", "2x BRDM-2", {home.col + 6, home.row + 3}, taken);
    spawn(0, SIDE_PLAYER, U_ARTILLERY, "Battery", "4x 2S1 Gvozdika", {home.col - 3, home.row}, taken);
    {
        // The company trains' trucks: a supply column that works the supply routes.
        int tr = spawn(0, SIDE_PLAYER, U_TRUCK, "Supply Column", "6x Ural-375D", {home.col - 1, home.row + 1}, taken);
        units[tr].roe = ROE_RETURN;
        units[tr].brk = BC_LIGHT;
    }

    // ---- Hostile strike group heading for the company's town ---------------------------
    int a_town = settlement_near(0.38 + 120.0 / map.cols() * 1.0, 0.50, 2000, 400000);
    {
        HexCoord p = S[a_town].pos;
        formations.push_back({"7th Guards Remnant", SIDE_HOSTILE, player_home, true, 0, {}});
        int f = (int)formations.size() - 1;
        std::vector<int> tk;
        spawn(f, SIDE_HOSTILE, U_HQ, "7G HQ", "BTR-60PU", p, tk);
        spawn(f, SIDE_HOSTILE, U_TANK, "7G 1st Tank", "3x T-72M", {p.col - 2, p.row}, tk);
        spawn(f, SIDE_HOSTILE, U_TANK, "7G 2nd Tank", "3x T-72M", {p.col - 2, p.row + 2}, tk);
        spawn(f, SIDE_HOSTILE, U_MECH, "7G 1st Mech", "3x BMP-2", {p.col - 1, p.row - 2}, tk);
        spawn(f, SIDE_HOSTILE, U_MECH, "7G 2nd Mech", "3x BMP-2", {p.col - 3, p.row + 1}, tk);
        spawn(f, SIDE_HOSTILE, U_INFANTRY, "7G Rifles", "30 men", {p.col, p.row + 1}, tk);
        spawn(f, SIDE_HOSTILE, U_RECON, "7G Recon", "BRDM-2", {p.col - 4, p.row}, tk);
        spawn(f, SIDE_HOSTILE, U_ARTILLERY, "7G Battery", "3x 2S1", {p.col + 2, p.row}, tk);
    }

    // ---- Three-way: Kessler's Free Corps, at war with the company and the 7th Guards alike ----
    // It starts at the third corner of a triangle with the company's town and the 7th Guards'
    // start (about 70-100 km a side): the 7th Guards' bearing from home turned 60 degrees south,
    // or north when the south corner is cut off by water.
    int r_town = -1;
    if (three_way) {
        const Vec2 h0 = hex_center(home), a0 = hex_center(S[a_town].pos);
        const double dx = a0.x - h0.x, dy = a0.y - h0.y;
        for (double turn : {1.0471975512, -1.0471975512}) {
            const double c = std::cos(turn), sn = std::sin(turn);
            HexCoord want = world_to_hex(h0.x + dx * c - dy * sn, h0.y + dx * sn + dy * c);
            want.col = std::max(0, std::min(map.cols() - 1, want.col));
            want.row = std::max(0, std::min(map.rows() - 1, want.row));
            const int t = settlement_at(want, 2000, 400000);
            if (t != player_home && t != a_town && reachable(S[t].pos, home)) {
                r_town = t;
                break;
            }
        }
        if (r_town < 0) r_town = settlement_near(0.38 - 120.0 / map.cols(), 0.54, 2000, 400000);
        HexCoord p = S[r_town].pos;
        formations.push_back({"Kessler's Free Corps", SIDE_RIVAL, r_town, true, 0, {}});
        int f = (int)formations.size() - 1;
        std::vector<int> tk;
        spawn(f, SIDE_RIVAL, U_HQ, "FK HQ", "BTR-60PU", p, tk);
        spawn(f, SIDE_RIVAL, U_TANK, "FK 1st Tank", "3x T-72M", {p.col + 2, p.row}, tk);
        spawn(f, SIDE_RIVAL, U_TANK, "FK 2nd Tank", "3x T-55A", {p.col + 2, p.row - 2}, tk);
        spawn(f, SIDE_RIVAL, U_MECH, "FK 1st Mech", "3x BMP-1", {p.col + 1, p.row + 2}, tk);
        spawn(f, SIDE_RIVAL, U_MECH, "FK 2nd Mech", "3x BTR-70", {p.col + 3, p.row - 1}, tk);
        spawn(f, SIDE_RIVAL, U_INFANTRY, "FK Rifles", "30 men, RPG-7", {p.col, p.row - 1}, tk);
        spawn(f, SIDE_RIVAL, U_RECON, "FK Recon", "2x BRDM-2", {p.col + 4, p.row}, tk);
        spawn(f, SIDE_RIVAL, U_ARTILLERY, "FK Battery", "3x D-30 howitzers", {p.col - 2, p.row}, tk);
    }

    // ---- Patrolling bands across the map (also the scale stress test) ----------------
    static const char *band_names[] = {"Black Eagle Militia", "Free Corps Brandt", "Wolny Legion", "Red Banner Remnant",
                                       "River Wolves", "Kowal's Raiders", "Grey Coats", "Iron Road Band",
                                       "Northern Levy", "Lake Rangers", "3rd Rifle Remnant", "Ostmark Guard"};
    for (int g = 0; g < extra_groups; ++g) {
        int town = -1;
        for (int tries = 0; tries < 50; ++tries) {
            int i = rng_.range_int(0, (int)S.size() - 1);
            if (hex_distance(S[i].pos, home) >= 60) {
                town = i;
                break;
            }
        }
        if (town < 0) continue;
        std::string fname = band_names[g % 12];
        if (g >= 12) fname += fmt(" %d", g / 12 + 1);
        // Three-way: the bands take sides too, every other one with the Free Corps.
        const int8_t bside = three_way && (g % 2) ? SIDE_RIVAL : SIDE_HOSTILE;
        formations.push_back({fname, bside, town, false, 0, {}});
        int f = (int)formations.size() - 1;
        std::vector<int> tk;
        HexCoord p = S[town].pos;
        int n = rng_.range_int(6, 10);
        for (int k = 0; k < n; ++k) {
            double roll = rng_.uniform();
            UnitType t = k == 0 ? U_HQ : roll < 0.2 ? U_TANK : roll < 0.45 ? U_MECH : roll < 0.8 ? U_INFANTRY
                                       : roll < 0.92 ? U_RECON : U_ARTILLERY;
            const char *equip = t == U_TANK ? "T-55" : t == U_MECH ? "BTR-70" : t == U_RECON ? "technicals"
                              : t == U_ARTILLERY ? "D-30 howitzers" : t == U_HQ ? "trucks" : "riflemen";
            spawn(f, bside, t, fmt("%.10s %d", fname.c_str(), k + 1), equip,
                  {p.col + rng_.range_int(-3, 3), p.row + rng_.range_int(-3, 3)}, tk);
        }
    }

    // Squads for every APC/IFV platoon, embarked. Added last so every other unit keeps its id.
    for (int i = 0, n = (int)units.size(); i < n; ++i)
        if (units[i].type == U_MECH) add_dismounts(i);
    for (auto &u : units) {
        if (u.side == SIDE_PLAYER && u.carrier < 0) stock.personnel += unit_type_info(u.type).crew;
    }
    for (int f = 0; f < (int)formations.size(); ++f) formations[f].start_combat = effective_combat_units(f);
    setup_holdings();
    init_intel(); // what each side knows of the ground at the start (MRK-33)
    if (three_way)
        push_event(EV_INFO, -1, false,
                   fmt("Company Murks is billeted at %s. The 7th Guards Remnant is coming from the east and "
                       "Kessler's Free Corps from %s, and they are at war with each other as much as with you: "
                       "outlast them both.",
                       S[player_home].name.c_str(), S[r_town].name.c_str()));
    else
        push_event(EV_INFO, -1, false,
                   fmt("Company Murks is billeted at %s. The 7th Guards Remnant is moving on the town from the east: "
                       "break it before it breaks you.", S[player_home].name.c_str()));
    rebuild_buckets();
    update_zones();
}

// ------------------------------------------------------------------------------------
// Holdings: towns, farms and depots the company can hold (MRK-08)
// ------------------------------------------------------------------------------------

// Towns of 5,000+ within about 120 km of home are holdings; the home town is the company's.
// Around it, deterministically from the settlement list: one fuel depot and one ammo dump at
// villages 15-50 km out (a remnant army's stores), and four farm collectives at villages in
// farmland within 60 km. All first estimates; everything else starts independent.
void World::setup_holdings() {
    holdings.clear();
    routes.clear();
    fire_requests.clear();
    fire_plans.clear();
    next_fire_plan = 1;
    next_fire_request = 1;
    const auto &S = map.settlements;
    if (S.empty() || player_home < 0) return;
    const HexCoord home = S[player_home].pos;
    std::vector<bool> used(S.size(), false);
    auto add = [&](int si, HoldingKind kind, int8_t owner, float loyalty) {
        Holding h;
        h.settlement = si;
        h.name = S[si].name;
        h.pos = S[si].pos;
        h.radius = std::max(1, S[si].radius);
        h.kind = kind;
        h.owner = owner;
        h.known_owner = owner;
        h.loyalty = loyalty;
        h.population = S[si].population;
        h.manpower = owner >= 0 ? (int)(h.population * 0.005) : (int)(h.population * 0.002); // volunteers so far
        switch (kind) {
            case HK_TOWN: h.diesel_l = h.population * 1.0; break; // what the town's garages still hold
            case HK_FARM: h.food_kg = 2000; break;
            case HK_FUEL_DEPOT: h.diesel_l = 40000; break;
            case HK_AMMO_DUMP: h.ammo_t = 60; break;
            default: break;
        }
        used[si] = true;
        holdings.push_back(h);
    };
    add(player_home, HK_TOWN, SIDE_PLAYER, 50.0f);
    for (int i = 0; i < (int)S.size(); ++i) {
        if (used[i] || S[i].population < 5000) continue;
        if (hex_distance(S[i].pos, home) > 240 || !reachable(S[i].pos, home)) continue;
        add(i, HK_TOWN, -1, 30.0f);
    }
    // Depots: villages 15-50 km out, the first on rail (an army depot sits on a railway), then any.
    auto pick_village = [&](int min_d, int max_d, bool want_rail, bool want_fields) {
        int best = -1, bd = 1 << 30;
        for (int i = 0; i < (int)S.size(); ++i) {
            if (used[i] || S[i].population >= 5000 || S[i].population < 1000) continue;
            int d = hex_distance(S[i].pos, home);
            if (d < min_d || d > max_d || !reachable(S[i].pos, home)) continue;
            const Hex &x = map.at(S[i].pos);
            if (want_rail && !(x.features & F_RAIL)) continue;
            if (want_fields && x.terrain != T_FIELDS) {
                bool fields = false;
                for (int dir = 0; dir < 6 && !fields; ++dir) {
                    HexCoord n = neighbor(S[i].pos, dir);
                    fields = map.in_bounds(n) && map.at(n).terrain == T_FIELDS;
                }
                if (!fields) continue;
            }
            // Prefer the middle of the band so depots aren't right on top of the company.
            int score = std::abs(d - (min_d + max_d) / 2);
            if (score < bd) {
                bd = score;
                best = i;
            }
        }
        return best;
    };
    int fuel = pick_village(30, 100, true, false);
    if (fuel < 0) fuel = pick_village(30, 100, false, false);
    if (fuel >= 0) add(fuel, HK_FUEL_DEPOT, -1, 30.0f);
    int ammo = pick_village(30, 100, true, false);
    if (ammo < 0) ammo = pick_village(30, 100, false, false);
    if (ammo >= 0) add(ammo, HK_AMMO_DUMP, -1, 30.0f);
    for (int k = 0; k < 4; ++k) {
        int f = pick_village(8, 120, false, true);
        if (f < 0) break;
        add(f, HK_FARM, -1, 30.0f);
    }
}

int World::holding_at(HexCoord h) const {
    int best = -1, bd = 1 << 30;
    for (int i = 0; i < (int)holdings.size(); ++i) {
        if (holdings[i].wrecked) continue;
        int d = hex_distance(holdings[i].pos, h);
        if (d <= holdings[i].radius && d < bd) {
            bd = d;
            best = i;
        }
    }
    return best;
}

int World::present_in(const Holding &h, int side) const {
    int n = 0;
    for_units_near(h.pos, h.radius + 1, [&](const Unit &u) {
        if (!u.alive || u.side != side || u.type == U_TRUCK || u.embarked) return;
        if (in_place(h, u.pos)) ++n;
    });
    return n;
}

bool World::can_levy(const Holding &h, int side) const {
    bool ok = false;
    for_units_near(h.pos, h.radius + 1, [&](const Unit &u) {
        if (!u.alive || u.side != side || u.type == U_TRUCK || u.militia || u.embarked || u.moving()) return;
        if (in_place(h, u.pos)) ok = true;
    });
    return ok;
}

// Taxes of 0.5 DM a head and a food surplus of 20 g a head per day at full loyalty; a farm
// collective gives 400 kg a day. First estimates for a post-war spring.
void World::daily_yield(const Holding &h, double &cash, double &food_kg) const {
    cash = food_kg = 0;
    if (h.owner < 0) return;
    const double l = h.loyalty / 100.0;
    switch (h.kind) {
        case HK_TOWN:
            cash = h.population * 0.5 * l;
            food_kg = h.population * 0.02 * l;
            break;
        case HK_FARM: food_kg = 400.0 * l; break;
        default: break;
    }
}

int World::militia_max_squads(const Holding &h) const {
    if (h.kind != HK_TOWN) return 0;
    return std::min(MILITIA_MAX_SQUADS, h.population / MILITIA_PER_POP);
}

int World::militia_squads(const Holding &h) const {
    if (h.militia_unit < 0 || h.militia_unit >= (int)units.size()) return 0;
    const Unit &m = units[h.militia_unit];
    return m.alive ? m.elements : 0;
}

bool World::orderable(const Unit &u) const {
    if (u.militia) return false;
    if (u.type == U_TRUCK && u.convoy_route >= 0) return false;
    return true;
}

bool World::set_training(int hid, bool on) {
    if (hid < 0 || hid >= (int)holdings.size()) return false;
    Holding &h = holdings[hid];
    if (h.owner != SIDE_PLAYER || h.kind != HK_TOWN || militia_max_squads(h) == 0) return false;
    if (on && h.loyalty < 25.0f) return false;
    if (h.training == on) return true;
    h.training = on;
    if (on)
        push_event(EV_HOLDING, -1, false,
                   fmt("%s is raising militia: a squad of %d every %d days, up to %d squads.", h.name.c_str(),
                       MILITIA_SQUAD_MEN, MILITIA_TRAIN_MIN / 1440, militia_max_squads(h)));
    return true;
}

std::string World::levy(int hid, int what) {
    if (hid < 0 || hid >= (int)holdings.size() || what < 0 || what >= LV_COUNT) return "no such holding";
    Holding &h = holdings[hid];
    if (h.owner != SIDE_PLAYER) return "the company does not hold " + h.name;
    if (h.kind != HK_TOWN && h.kind != HK_FARM) return "nothing to requisition at a depot: its stores are already yours";
    if (!can_levy(h, SIDE_PLAYER)) return "a unit of the company must be halted in " + h.name + " to requisition";
    if (h.levy_until[what] > time_min)
        return fmt("%s was requisitioned for %s less than a day ago (again in %d h)", h.name.c_str(),
                   levy_kind_name(what), (int)((h.levy_until[what] - time_min + 59) / 60));
    double got = 0;
    float cost = 10.0f;
    switch (what) {
        case LV_FOOD:
            got = h.population * (h.kind == HK_FARM ? 0.5 : 0.1);
            h.food_kg += got;
            break;
        case LV_FUEL:
            if (h.kind == HK_FARM) return "a farm collective has no fuel to spare";
            got = h.population * 0.5;
            h.diesel_l += got;
            break;
        case LV_CASH:
            if (h.kind == HK_FARM) return "a farm collective has no cash to speak of";
            got = h.population * 2.0;
            h.cash += got;
            cost = 15.0f;
            break;
        case LV_MEN:
            if (h.manpower <= 0) return "nobody in " + h.name + " is willing to serve right now";
            got = h.manpower;
            stock.replacements += h.manpower;
            h.manpower = 0;
            cost = 15.0f;
            break;
        default: break;
    }
    h.levy_until[what] = time_min + LEVY_COOLDOWN_MIN;
    h.loyalty = std::max(0.0f, h.loyalty - cost);
    static const char *units_of[LV_COUNT] = {"kg of food", "L of fuel", "DM", "men"};
    push_event(EV_HOLDING, -1, false,
               fmt("Requisition in %s: %.0f %s%s. Loyalty falls to %.0f.", h.name.c_str(), got, units_of[what],
                   what == LV_MEN ? " join the company's replacements" : " go into the holding's stores",
                   h.loyalty));
    diary_note(fmt("We requisitioned %s %s in %s; the people took it badly.", thousands(got).c_str(), units_of[what], h.name.c_str()));
    return "";
}

void World::capture(Holding &h, int side) {
    const int8_t was = h.owner;
    h.owner = (int8_t)side;
    h.loyalty = 20.0f; // taken: the people pay, grudgingly
    h.contested_since = -1;
    h.captured_at = time_min;
    h.training = false;
    h.training_progress = 0;
    if (h.militia_unit >= 0 && !units[h.militia_unit].alive) h.militia_unit = -1;
    std::string stores;
    if (h.diesel_l >= 1) stores += fmt(" %.0f L diesel", h.diesel_l);
    if (h.ammo_t >= 0.1) stores += fmt(" %.1f t ammunition", h.ammo_t);
    if (h.food_kg >= 1) stores += fmt(" %.0f kg food", h.food_kg);
    if (h.cash >= 1) stores += fmt(" %.0f DM", h.cash);
    if (side == SIDE_PLAYER) {
        h.known_owner = SIDE_PLAYER;
        push_event(EV_HOLDING, -1, true,
                   fmt("Company Murks takes %s (%s, pop. %d).%s Loyalty %.0f: taken, not won over.", h.name.c_str(),
                       holding_kind_name(h.kind), h.population,
                       stores.empty() ? "" : (" Stores found:" + stores + ".").c_str(), h.loyalty));
        diary_note(fmt("We took %s (%s, %s people).", h.name.c_str(), holding_kind_name(h.kind), thousands(h.population).c_str()));
        if (influence_on())
            push_event(EV_HOLDING, -1, false,
                       fmt("%s adds to the sphere of influence: the place itself now, up to %d km beyond it as the "
                           "people warm to the company.", h.name.c_str(), INFLUENCE_LOYALTY_REACH / 2));
    } else if (was == SIDE_PLAYER) {
        h.known_owner = (int8_t)side;
        push_event(EV_HOLDING, -1, true,
                   fmt("%s has been taken by %s forces.%s", h.name.c_str(), side_word(side),
                       stores.empty() ? "" : (" Lost with it:" + stores + ".").c_str()));
        diary_note(fmt("%s fell to %s forces.", h.name.c_str(), side_word(side)));
        // Routes through a lost source stop: the stores are no longer ours.
        for (auto &r : routes)
            if (r.active && r.side == SIDE_PLAYER &&
                (&holdings[r.source] == &h || (r.dest >= 0 && &holdings[r.dest] == &h)))
                r.active = false;
    }
}

// A town's militia: one unit per holding, growing a squad at a time. They hold the town, take
// no orders and fight to the end for their homes (BC_NEVER); untrained at first.
void World::add_militia_squad(Holding &h) {
    if (h.militia_unit >= 0 && units[h.militia_unit].alive) {
        Unit &m = units[h.militia_unit];
        ++m.elements_max;
        ++m.elements;
        m.strength = 100.0f * m.elements / m.elements_max;
        m.equipment = fmt("%d squads of %d militia, rifles", m.elements_max, MILITIA_SQUAD_MEN);
        return;
    }
    Unit m;
    m.id = (int)units.size();
    m.side = h.owner;
    m.type = U_INFANTRY;
    m.name = h.name + " Militia";
    m.equipment = fmt("1 squad of %d militia, rifles", MILITIA_SQUAD_MEN);
    m.formation = 0;
    for (int f = 0; f < (int)formations.size(); ++f)
        if (formations[f].side == h.owner) {
            m.formation = f;
            break;
        }
    m.slot = (int)formations[m.formation].members.size();
    m.pos = m.prev_pos = m.dest = h.pos;
    for (auto &p : m.last_seen_pos) p = h.pos;
    m.morale = 55;
    m.readiness = 60;
    m.elements_max = m.elements = 1;
    m.roe = ROE_FREE;
    m.brk = BC_NEVER;
    m.standoff = 0;
    m.militia = true;
    m.holding = (int)(&h - &holdings[0]);
    m.squad_men = MILITIA_SQUAD_MEN;
    m.ai_next = rng_.range_int(0, 30);
    assign_officer(m);
    formations[m.formation].members.push_back(m.id);
    units.push_back(m);
    h.militia_unit = m.id;
    bucket_insert(units.back());
}

// Engineers (see ENGINEER_*).
std::string World::train_engineers(int hid) {
    if (hid < 0 || hid >= (int)holdings.size()) return "no such place";
    Holding &h = holdings[hid];
    if (h.wrecked || h.kind != HK_TOWN) return "engineers are trained in a town";
    if (h.owner != SIDE_PLAYER) return "the company does not hold " + h.name;
    if (h.engineers_ready >= 0) return h.name + " is already training engineers";
    const int squads = militia_squads(h);
    if (squads < ENGINEER_MILITIA_SQUADS)
        return fmt("%s needs %d militia squads to give up for the course (it has %d)", h.name.c_str(), ENGINEER_MILITIA_SQUADS, squads);
    Unit &m = units[h.militia_unit];
    m.elements -= ENGINEER_MILITIA_SQUADS;
    m.elements_max -= ENGINEER_MILITIA_SQUADS;
    if (m.elements_max <= 0) { // the whole garrison goes: no militia left behind (not a loss)
        m.alive = false;
        m.removed = true;
        m.elements = 0;
        m.elements_max = ENGINEER_MILITIA_SQUADS; // a unit keeps a size, or saves read as corrupt
        h.militia_unit = -1;
    } else {
        m.strength = 100.0f * m.elements / m.elements_max;
        m.equipment = fmt("%d squads of %d militia, rifles", m.elements_max, MILITIA_SQUAD_MEN);
    }
    h.engineers_ready = time_min + ENGINEER_TRAIN_MIN;
    diary_note(fmt("%d militia squads of %s began an engineer course.", ENGINEER_MILITIA_SQUADS, h.name.c_str()));
    push_event(EV_HOLDING, -1, false,
               fmt("%s: %d militia squads start an engineer course; the platoon is ready in %d hours if the town is held.",
                   h.name.c_str(), ENGINEER_MILITIA_SQUADS, ENGINEER_TRAIN_MIN / 60));
    return "";
}

std::string World::build_check(const Unit &u, int kind) const {
    if (!u.alive || u.side != SIDE_PLAYER || u.type != U_ENGINEER) return "only engineers build";
    if (!holding_is_built(kind)) return "engineers build a garage or a depot";
    if (u.moving() || u.pending.active) return u.name + " must be halted where it is to build";
    if (u.build_kind) return u.name + " is already building";
    if (map.at(u.pos).terrain == T_WATER) return "nothing can be built on water";
    // Inside a town or village is fine; only the place's own hex (where its pennant stands) is
    // taken, so the two never share a hex.
    for (const auto &h : holdings)
        if (!h.wrecked && h.pos == u.pos)
            return holding_is_built(h.kind)
                       ? fmt("%s already stands on this hex; move the engineers one hex (500 m) off it", h.name.c_str())
                       : fmt("this is the centre of %s; move the engineers one hex (500 m) off it", h.name.c_str());
    for (const auto &o : units)
        if (o.alive && o.id != u.id && o.build_kind && o.build_pos == u.pos) return "other engineers are building here";
    return "";
}

std::string World::build(int unit_id, int kind) {
    if (unit_id < 0 || unit_id >= (int)units.size()) return "no such unit";
    Unit &u = units[unit_id];
    const std::string why = build_check(u, kind);
    if (!why.empty()) return why;
    u.build_kind = (uint8_t)kind;
    u.build_done = time_min + ENGINEER_BUILD_MIN;
    u.build_pos = u.pos;
    push_event(EV_ORDER, u.id, false,
               fmt("%s starts building a %s %s: ready in %d hours if they stay.", u.name.c_str(),
                   kind == HK_GARAGE ? "field garage" : "supply depot", place_name(u.pos).c_str(), ENGINEER_BUILD_MIN / 60));
    return "";
}

bool World::at_garage(const Unit &u) const {
    const bool fighting = time_min - u.last_fired < 30 || time_min - u.last_hit < 30 || time_min - u.last_targeted < 30;
    if (!u.alive || fighting || u.moving()) return false;
    for (const auto &h : holdings)
        if (h.kind == HK_GARAGE && !h.wrecked && h.owner == u.side && hex_distance(u.pos, h.pos) <= GARAGE_REACH) return true;
    return false;
}

int World::depot_at(const Unit &u) const {
    const bool fighting = time_min - u.last_fired < 30 || time_min - u.last_hit < 30 || time_min - u.last_targeted < 30;
    if (!u.alive || fighting || u.moving()) return -1;
    for (int i = 0; i < (int)holdings.size(); ++i) {
        const Holding &h = holdings[i];
        if (h.kind == HK_DEPOT && !h.wrecked && h.owner == u.side && hex_distance(u.pos, h.pos) <= GARAGE_REACH) return i;
    }
    return -1;
}

// Hourly: engineers at work, and the garage or depot they finish.
void World::update_building() {
    for (int i = 0; i < (int)units.size(); ++i) {
        Unit &u = units[i];
        if (!u.build_kind) continue;
        if (!u.alive || u.pos != u.build_pos || u.moving()) {
            if (u.alive)
                push_event(EV_ORDER, u.id, false, fmt("%s has left its building site: the work is abandoned.", u.name.c_str()));
            u.build_kind = 0;
            u.build_done = -1;
            continue;
        }
        if (time_min < u.build_done) continue;
        Holding h;
        h.kind = u.build_kind;
        h.name = fmt("%s %s", h.kind == HK_GARAGE ? "Garage" : "Depot", place_name(u.pos).c_str());
        h.pos = u.pos;
        h.radius = 0;
        h.owner = h.known_owner = SIDE_PLAYER;
        h.loyalty = 100;
        h.captured_at = time_min;
        holdings.push_back(h);
        push_event(EV_HOLDING, u.id, true,
                   fmt("%s has finished a %s %s.", u.name.c_str(), h.kind == HK_GARAGE ? "field garage" : "supply depot",
                       place_name(u.pos).c_str()));
        diary_note(fmt("%s finished a %s %s.", u.name.c_str(), h.kind == HK_GARAGE ? "field garage" : "supply depot",
                       place_name(u.pos).c_str()));
        if (influence_on())
            push_event(EV_HOLDING, u.id, false,
                       fmt("The company's influence now reaches %d km round the new %s while it stands.", INFLUENCE_BUILT_REACH / 2,
                           h.kind == HK_GARAGE ? "garage" : "depot"));
        u.build_kind = 0;
        u.build_done = -1;
    }
}

void World::wreck(Holding &h) {
    const int hid = (int)(&h - &holdings[0]);
    h.wrecked = true;
    h.owner = h.known_owner = -1;
    h.diesel_l = h.ammo_t = h.food_kg = h.cash = 0;
    for (auto &r : routes)
        if (r.active && (r.source == hid || r.dest == hid)) r.active = false;
    push_event(EV_HOLDING, -1, true, fmt("The enemy has wrecked the %s, %s, and what was stored there.", holding_kind_name(h.kind), h.name.c_str()));
    diary_note(fmt("The enemy wrecked our %s, %s.", holding_kind_name(h.kind), h.name.c_str()));
}

// Hourly: who holds each place, loyalty, and militia training.
void World::update_holdings() {
    for (int hi = 0; hi < (int)holdings.size(); ++hi) {
        Holding &h = holdings[hi];
        if (h.wrecked) continue;
        int present[SIDE_COUNT];
        for (int s = 0; s < SIDE_COUNT; ++s) present[s] = present_in(h, s);
        // A garage or depot is not taken: an enemy in its hex with nobody of the owner's wrecks it.
        if (holding_is_built(h.kind)) {
            bool enemy = false;
            for (int k = 0; k < SIDE_COUNT; ++k) enemy |= k != h.owner && present[k] > 0;
            if (h.owner >= 0 && enemy && present[h.owner] == 0) wreck(h);
            continue;
        }
        // Fighting inside the place in the last hour (collateral damage and fear).
        bool fighting = false;
        for_units_near(h.pos, h.radius + 1, [&](const Unit &u) {
            if (u.alive && in_place(h, u.pos) && (time_min - u.last_hit < 60 || time_min - u.last_fired < 60)) fighting = true;
        });
        if (fighting) h.last_fight = time_min;
        // Capture: one side alone in the place for CAPTURE_MIN takes it. Both present: the fight decides.
        int sides = 0, s = -1;
        for (int k = 0; k < SIDE_COUNT; ++k)
            if (present[k] > 0) {
                ++sides;
                s = k;
            }
        if (sides == 1) {
            if (s == h.owner) {
                h.contested_since = -1;
            } else if (h.contested_since < 0) {
                h.contested_since = time_min;
            } else if (time_min - h.contested_since >= CAPTURE_MIN) {
                capture(h, s);
            }
        } else {
            h.contested_since = -1;
        }
        // An engineer course: broken up if the town is lost, else the platoon joins when it is done.
        if (h.engineers_ready >= 0) {
            if (h.owner != SIDE_PLAYER) {
                h.engineers_ready = -1;
                push_event(EV_HOLDING, -1, true, fmt("The engineer course in %s is broken up: the town is lost.", h.name.c_str()));
                diary_note(fmt("The engineer course in %s broke up when the town fell.", h.name.c_str()));
            } else if (time_min >= h.engineers_ready) {
                h.engineers_ready = -1;
                int n = 1;
                for (const auto &o : units)
                    if (o.side == SIDE_PLAYER && o.type == U_ENGINEER) ++n;
                static const char *ord[] = {"1st", "2nd", "3rd"};
                const std::string name = n <= 3 ? fmt("%s Engineers", ord[n - 1]) : fmt("%dth Engineers", n);
                int f = 0;
                for (int k = 0; k < (int)formations.size(); ++k)
                    if (formations[k].side == SIDE_PLAYER) { f = k; break; }
                std::vector<int> taken;
                const int id = spawn(f, SIDE_PLAYER, U_ENGINEER, name, "2x GAZ-66, tools, explosives", h.pos, taken);
                units[id].morale = 60;
                units[id].readiness = 80;
                bucket_insert(units[id]);
                push_event(EV_HOLDING, id, true,
                           fmt("%s has finished its course in %s: an engineer platoon joins the company.", name.c_str(), h.name.c_str()));
                diary_note(fmt("%s joined the company from the course in %s.", name.c_str(), h.name.c_str()));
            }
        }
        // What the player knows: ownership is seen when the company is within 10 km (or the place is its own).
        bool own_near = h.owner == SIDE_PLAYER;
        if (!own_near)
            for_units_near(h.pos, 20, [&](const Unit &u) {
                if (u.alive && u.side == SIDE_PLAYER && hex_distance(u.pos, h.pos) <= 20) own_near = true;
            });
        if (own_near) h.known_owner = h.owner;
        if (h.owner < 0) continue;
        // Loyalty to the owner: protection raises it, enemies nearby with nobody to stop them,
        // fighting in the streets and requisitions lower it.
        bool enemy_near = false;
        for_units_near(h.pos, 10, [&](const Unit &u) {
            if (u.alive && u.side != h.owner && u.type != U_TRUCK && hex_distance(u.pos, h.pos) <= 10) enemy_near = true;
        });
        const bool militia_here = militia_squads(h) > 0;
        const bool troops_here = present[h.owner] > (militia_here ? 1 : 0);
        if (present[h.owner] > 0) h.loyalty += 0.05f + ((militia_here && troops_here) ? 0.05f : 0.0f);
        if (enemy_near && present[h.owner] == 0) h.loyalty -= 0.3f;
        if (fighting) h.loyalty -= 2.0f;
        h.loyalty = std::max(0.0f, std::min(100.0f, h.loyalty));
        // Militia training (the player's towns): a squad every MILITIA_TRAIN_MIN from the manpower pool.
        if (h.training && h.owner == SIDE_PLAYER) {
            const int squads = militia_squads(h);
            const int cap = militia_max_squads(h);
            if (squads >= cap) {
                h.training = false;
                h.training_progress = 0;
                push_event(EV_HOLDING, h.militia_unit, false,
                           fmt("%s has all the militia it can raise: %d squads.", h.name.c_str(), squads));
            } else if (h.loyalty < 25.0f) {
                h.training = false;
                h.training_progress = 0;
                push_event(EV_HOLDING, -1, true, fmt("%s stops raising militia: loyalty has fallen under 25.", h.name.c_str()));
            } else if (h.manpower < MILITIA_SQUAD_MEN) {
                // Nobody to train: wait for volunteers (the pool refills daily).
            } else {
                h.training_progress += 60.0f / MILITIA_TRAIN_MIN;
                if (h.training_progress >= 1.0f) {
                    h.training_progress -= 1.0f;
                    h.manpower -= MILITIA_SQUAD_MEN;
                    add_militia_squad(h);
                    push_event(EV_HOLDING, h.militia_unit, false,
                               fmt("%s: a militia squad of %d is ready (%d of %d).", h.name.c_str(), MILITIA_SQUAD_MEN,
                                   militia_squads(h), cap));
                    diary_note(fmt("%s raised a militia squad (%d of %d).", h.name.c_str(), militia_squads(h), cap));
                }
            }
        }
    }
}

// The company trains parked at an own holding draw from its stores, up to the want levels,
// as fast as the handling allows (10,000 L, 10 t, 2,000 kg an hour; cash and men at once).
void World::update_trains_at_depot(int hq) {
    if (hq < 0) return;
    const Unit &q = units[hq];
    if (q.moving()) return;
    for (auto &h : holdings) {
        if (h.owner != SIDE_PLAYER || hex_distance(h.pos, q.pos) > std::max(3, h.radius)) continue;
        const double l = std::min({h.diesel_l, std::max(0.0, WANT_DIESEL_L - stock.diesel_l), 10000.0});
        const double t = std::min({h.ammo_t, std::max(0.0, WANT_AMMO_T - stock.ammo_t), 10.0});
        const double k = std::min({h.food_kg, std::max(0.0, WANT_FOOD_KG - stock.food_kg), 2000.0});
        if (l > 0) { h.diesel_l -= l; stock.diesel_l += l; }
        if (t > 0) { h.ammo_t -= t; stock.ammo_t += t; }
        if (k > 0) { h.food_kg -= k; stock.food_kg += k; }
        if (h.cash > 0) { stock.cash += h.cash; h.cash = 0; }
    }
}

double World::days_of_diesel() const {
    return stock.rate_diesel_lph > 1e-6 ? stock.diesel_l / (stock.rate_diesel_lph * 24.0) : 1e9;
}
double World::days_of_ammo() const {
    return stock.rate_ammo_tph > 1e-6 ? stock.ammo_t / (stock.rate_ammo_tph * 24.0) : 1e9;
}
double World::days_of_food() const {
    return stock.personnel > 0 ? stock.food_kg / (stock.personnel * 1.5) : 1e9;
}

// ------------------------------------------------------------------------------------
// Supply routes and convoys (MRK-09)
// ------------------------------------------------------------------------------------

int World::free_convoy(int side) const {
    for (const auto &u : units)
        if (u.alive && u.side == side && u.type == U_TRUCK && u.convoy_route < 0 && u.elements > 0) return u.id;
    return -1;
}

int World::set_supply_route(int source, int dest, std::string *error) {
    auto fail = [&](const std::string &why) {
        if (error) *error = why;
        return -1;
    };
    if (source < 0 || source >= (int)holdings.size()) return fail("no such holding");
    if (dest >= (int)holdings.size()) return fail("no such destination");
    if (dest == source) return fail("source and destination are the same place");
    const Holding &s = holdings[source];
    if (s.owner != SIDE_PLAYER) return fail("the company does not hold " + s.name);
    if (dest >= 0 && holdings[dest].owner != SIDE_PLAYER) return fail("the company does not hold " + holdings[dest].name);
    for (const auto &r : routes)
        if (r.active && r.side == SIDE_PLAYER && r.source == source && r.dest == dest)
            return fail("that route already exists");
    const int cv = free_convoy(SIDE_PLAYER);
    if (cv < 0) return fail("no supply column is free: every column is working a route, or they are lost");
    Unit &u = units[cv];
    const HexCoord to = dest >= 0 ? holdings[dest].pos : (acting_hq(0) >= 0 ? units[acting_hq(0)].pos : u.pos);
    if (!reachable(u.pos, s.pos) || !reachable(s.pos, to)) return fail("no road or land route between the places");
    int rid = -1;
    for (int i = 0; i < (int)routes.size(); ++i)
        if (!routes[i].active && routes[i].convoy < 0) {
            rid = i;
            break;
        }
    if (rid < 0) {
        rid = (int)routes.size();
        routes.emplace_back();
    }
    SupplyRoute r;
    r.active = true;
    r.side = SIDE_PLAYER;
    r.source = source;
    r.dest = dest;
    r.convoy = cv;
    routes[rid] = r;
    u.convoy_route = rid;
    u.convoy_state = CV_TO_SOURCE;
    u.convoy_wait_until = -1;
    u.pending.active = false;
    u.resting = false;
    detach(cv);
    u.mode = MV_ROAD;
    start_path(u, s.pos, O_MOVE, false);
    push_event(EV_SUPPLY, cv, false,
               fmt("%s takes up the supply route %s -> %s: %d trucks, %.1f t a trip.", u.name.c_str(), s.name.c_str(),
                   dest >= 0 ? holdings[dest].name.c_str() : "the trains", u.elements, convoy_capacity_t(u)));
    return rid;
}

bool World::cancel_supply_route(int rid) {
    if (rid < 0 || rid >= (int)routes.size() || !routes[rid].active) return false;
    SupplyRoute &r = routes[rid];
    r.active = false;
    if (r.convoy >= 0 && units[r.convoy].alive) {
        Unit &u = units[r.convoy];
        // A loaded column still delivers; an empty one comes home.
        if (u.convoy_state == CV_TO_SOURCE || u.convoy_state == CV_LOADING || u.convoy_state == CV_IDLE) {
            u.convoy_state = CV_RETURN;
            u.convoy_wait_until = -1;
            const int hq = acting_hq(0);
            u.mode = MV_ROAD;
            start_path(u, hq >= 0 ? units[hq].pos : u.pos, O_MOVE, false);
        }
        push_event(EV_SUPPLY, r.convoy, false,
                   fmt("Supply route %s -> %s cancelled; %s %s.", holdings[r.source].name.c_str(),
                       r.dest >= 0 ? holdings[r.dest].name.c_str() : "the trains", u.name.c_str(),
                       u.convoy_state == CV_RETURN ? "returns to the trains" : "delivers what it carries first"));
    } else {
        r.convoy = -1;
    }
    return true;
}

// The column is out of trucks (or stranded): the route stops until a column is assigned again.
void World::convoy_suspend(Unit &u, const char *why) {
    if (u.convoy_route >= 0 && u.convoy_route < (int)routes.size()) {
        SupplyRoute &r = routes[u.convoy_route];
        r.active = false;
        r.convoy = -1;
        r.suspended_at = time_min;
        if (u.side == SIDE_PLAYER)
            push_event(EV_SUPPLY, u.id, true,
                       fmt("Supply route %s -> %s suspended: %s %s.", holdings[r.source].name.c_str(),
                           r.dest >= 0 ? holdings[r.dest].name.c_str() : "the trains", u.name.c_str(), why));
    }
    u.convoy_route = -1;
    u.convoy_state = CV_IDLE;
    u.cargo_l = u.cargo_t = u.cargo_kg = 0;
}

// Loads what the destination is short of (against its want levels), proportionally when the
// trucks can't take it all. 1 t = 1,190 L diesel = 1 t ammunition = 1,000 kg food.
void World::load_convoy(Unit &u, SupplyRoute &r) {
    Holding &s = holdings[r.source];
    double need_l, need_t, need_kg;
    if (r.dest < 0) {
        need_l = std::max(0.0, WANT_DIESEL_L - stock.diesel_l);
        need_t = std::max(0.0, WANT_AMMO_T - stock.ammo_t);
        need_kg = std::max(0.0, WANT_FOOD_KG - stock.food_kg);
    } else {
        const Holding &d = holdings[r.dest];
        need_l = std::max(0.0, WANT_DIESEL_L - d.diesel_l);
        need_t = std::max(0.0, WANT_AMMO_T - d.ammo_t);
        need_kg = std::max(0.0, WANT_FOOD_KG - d.food_kg);
    }
    double take_l = std::min(need_l, s.diesel_l), take_t = std::min(need_t, s.ammo_t), take_kg = std::min(need_kg, s.food_kg);
    const double tonnes = take_l / DIESEL_L_PER_T + take_t + take_kg / 1000.0;
    const double cap = convoy_capacity_t(u);
    if (tonnes > cap && tonnes > 0) {
        const double f = cap / tonnes;
        take_l *= f;
        take_t *= f;
        take_kg *= f;
    }
    s.diesel_l -= take_l;
    s.ammo_t -= take_t;
    s.food_kg -= take_kg;
    u.cargo_l = take_l;
    u.cargo_t = take_t;
    u.cargo_kg = take_kg;
    u.trip_started = time_min;
    // The trucks fill their own tanks from the depot's pumps while they load.
    const auto &ti = unit_type_info(u.type);
    const double own = std::min((100.0 - u.fuel) / 100.0 * ti.fuel_litres, s.diesel_l);
    if (own > 0) {
        s.diesel_l -= own;
        u.fuel += (float)(own / ti.fuel_litres * 100.0);
        u.out_of_fuel_reported = false;
    }
    if (u.side == SIDE_PLAYER) {
        if (tonnes <= 0.01)
            push_event(EV_SUPPLY, u.id, false,
                       fmt("%s at %s: nothing to carry (the stores are empty, or the destination wants nothing). Waiting.",
                           u.name.c_str(), s.name.c_str()));
        else
            push_event(EV_SUPPLY, u.id, false,
                       fmt("%s loaded at %s: %.0f L diesel, %.1f t ammunition, %.0f kg food.", u.name.c_str(),
                           s.name.c_str(), take_l, take_t, take_kg));
    }
}

void World::unload_convoy(Unit &u, SupplyRoute &r) {
    std::string where;
    if (r.dest < 0) {
        stock.diesel_l += u.cargo_l;
        stock.ammo_t += u.cargo_t;
        stock.food_kg += u.cargo_kg;
        where = "the trains";
    } else {
        Holding &d = holdings[r.dest];
        d.diesel_l += u.cargo_l;
        d.ammo_t += u.cargo_t;
        d.food_kg += u.cargo_kg;
        where = d.name;
    }
    r.delivered_l += u.cargo_l;
    r.delivered_t += u.cargo_t;
    r.delivered_kg += u.cargo_kg;
    ++r.trips;
    // And the trucks fill up where they unload: at the trains from the company stock, at a
    // holding from its stores.
    {
        const auto &ti = unit_type_info(u.type);
        double &pool = r.dest < 0 ? stock.diesel_l : holdings[r.dest].diesel_l;
        const double own = std::min((100.0 - u.fuel) / 100.0 * ti.fuel_litres, pool);
        if (own > 0) {
            pool -= own;
            if (r.dest < 0) used_diesel_l_ += own;
            u.fuel += (float)(own / ti.fuel_litres * 100.0);
            u.out_of_fuel_reported = false;
        }
    }
    if (u.side == SIDE_PLAYER && (u.cargo_l + u.cargo_t + u.cargo_kg) > 0.01)
        push_event(EV_SUPPLY, u.id, false,
                   fmt("%s delivered %.0f L diesel, %.1f t ammunition, %.0f kg food to %s from %s.", u.name.c_str(),
                       u.cargo_l, u.cargo_t, u.cargo_kg, where.c_str(), holdings[r.source].name.c_str()));
    u.cargo_l = u.cargo_t = u.cargo_kg = 0;
}

// Drive to `target` and count as arrived within `reach` hexes. A column halted short of it (an
// enemy-held hex, a fall-back, a lost route) tries the leg again after CONVOY_RESUME_MIN with no
// enemy known within 5 km.
bool World::convoy_arrive_or_repath(Unit &u, HexCoord target, int reach) {
    if (u.moving() || u.order == O_RETREAT || u.pending.active) return false;
    if (hex_distance(u.pos, target) <= reach) return true;
    // Not there: was it driven off or blocked? Wait, then try again.
    const bool shaken = time_min - u.last_targeted < CONVOY_RESUME_MIN || time_min - u.last_hit < CONVOY_RESUME_MIN;
    if (shaken || nearest_known_enemy(u, 10) >= 0) {
        u.convoy_wait_until = std::max(u.convoy_wait_until, time_min + CONVOY_RESUME_MIN);
        return false;
    }
    if (time_min < u.convoy_wait_until || paths_this_tick_ >= MAX_PATHS_PER_TICK) return false;
    u.mode = MV_ROAD;
    start_path(u, target, O_MOVE, false);
    if (!u.moving()) {
        // No route at all right now (enemy on every road): try again in an hour.
        u.convoy_wait_until = time_min + CONVOY_RESUME_MIN;
    }
    return false;
}

void World::update_convoys() {
    // A route whose column is gone (however it went) stops until a column is assigned again.
    for (auto &r : routes)
        if (r.active && r.convoy >= 0 && r.convoy < (int)units.size() && !units[r.convoy].alive)
            convoy_suspend(units[r.convoy], "was lost");
    for (auto &u : units) {
        if (!u.alive || u.type != U_TRUCK) continue;
        if (u.convoy_route < 0) {
            // With the trains: an idle column keeps station near the HQ (or whoever took over).
            if (u.convoy_state == CV_RETURN) {
                const int hq = acting_hq(0);
                if (hq < 0 || u.moving() || u.order == O_RETREAT) continue;
                if (hex_distance(u.pos, units[hq].pos) <= 3) {
                    u.convoy_state = CV_IDLE;
                } else if (time_min >= u.convoy_wait_until && paths_this_tick_ < MAX_PATHS_PER_TICK) {
                    u.mode = MV_ROAD;
                    start_path(u, regroup_point(u), O_MOVE, false);
                    u.convoy_wait_until = time_min + CONVOY_RESUME_MIN;
                }
            }
            continue;
        }
        SupplyRoute &r = routes[u.convoy_route];
        const int hq = acting_hq(u.side == SIDE_PLAYER ? 0 : u.formation);
        if (r.source < 0 || r.source >= (int)holdings.size()) {
            convoy_suspend(u, "has no source");
            continue;
        }
        // A source or destination lost to the enemy ends the route; the column comes home.
        if (r.active && (holdings[r.source].owner != u.side || (r.dest >= 0 && holdings[r.dest].owner != u.side))) {
            r.active = false;
            if (u.convoy_state == CV_TO_SOURCE || u.convoy_state == CV_LOADING) {
                u.convoy_state = CV_RETURN;
                u.convoy_wait_until = -1;
            }
        }
        switch (u.convoy_state) {
            case CV_IDLE:
                u.convoy_state = r.active ? CV_TO_SOURCE : CV_RETURN;
                u.convoy_wait_until = -1;
                break;
            case CV_TO_SOURCE:
                if (!r.active) {
                    u.convoy_state = CV_RETURN;
                    u.convoy_wait_until = -1;
                    break;
                }
                if (convoy_arrive_or_repath(u, holdings[r.source].pos, holdings[r.source].radius)) {
                    u.convoy_state = CV_LOADING;
                    u.convoy_wait_until = time_min + CONVOY_LOAD_MIN;
                }
                break;
            case CV_LOADING:
                if (time_min < u.convoy_wait_until) break;
                if (!r.active) {
                    u.convoy_state = CV_RETURN;
                    u.convoy_wait_until = -1;
                    break;
                }
                load_convoy(u, r);
                if (u.cargo_l + u.cargo_t + u.cargo_kg <= 0.01) {
                    u.convoy_wait_until = time_min + 60; // nothing to carry yet: look again in an hour
                    break;
                }
                u.convoy_state = CV_TO_DEST;
                u.convoy_wait_until = -1;
                break;
            case CV_TO_DEST: {
                bool there = false;
                if (r.dest >= 0) {
                    there = convoy_arrive_or_repath(u, holdings[r.dest].pos, holdings[r.dest].radius);
                } else {
                    if (hq < 0) break; // nobody runs the trains yet: wait where it is
                    const HexCoord t = units[hq].moving() ? units[hq].dest : units[hq].pos;
                    // The trains moved on: follow them.
                    if (u.moving() && hex_distance(u.dest, t) > 3 && paths_this_tick_ < MAX_PATHS_PER_TICK &&
                        time_min >= u.convoy_wait_until) {
                        u.mode = MV_ROAD;
                        start_path(u, t, O_MOVE, false);
                        u.convoy_wait_until = time_min + 30;
                    }
                    there = convoy_arrive_or_repath(u, units[hq].pos, 3);
                }
                if (there) {
                    u.convoy_state = CV_UNLOADING;
                    u.convoy_wait_until = time_min + CONVOY_LOAD_MIN;
                }
                break;
            }
            case CV_UNLOADING:
                if (time_min < u.convoy_wait_until) break;
                if (r.dest < 0 && (hq < 0 || hex_distance(u.pos, units[hq].pos) > 3)) {
                    // The trains left while we were unloading: catch up.
                    u.convoy_state = CV_TO_DEST;
                    break;
                }
                if (u.trip_started >= 0) {
                    // Round trip = this leg out and back (the return is as long as the way here).
                    r.last_round_trip_min = (int)(2 * (time_min - u.trip_started));
                }
                unload_convoy(u, r);
                u.trip_started = -1;
                if (r.active) {
                    u.convoy_state = CV_TO_SOURCE;
                } else {
                    u.convoy_state = CV_RETURN;
                }
                u.convoy_wait_until = -1;
                break;
            case CV_RETURN: {
                if (hq < 0) break;
                if (convoy_arrive_or_repath(u, units[hq].pos, 3)) {
                    u.convoy_state = CV_IDLE;
                    if (r.convoy == u.id) r.convoy = -1;
                    u.convoy_route = -1;
                    if (u.side == SIDE_PLAYER)
                        push_event(EV_SUPPLY, u.id, false, fmt("%s is back with the trains.", u.name.c_str()));
                }
                break;
            }
            default:
                u.convoy_state = CV_IDLE;
                break;
        }
    }
}

// ------------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------------

void World::push_event(EventKind k, int unit, bool pause, const std::string &text) {
    events_.push_back({time_min, k, unit, pause, text});
    if (pause) alert_ = true;
    if (k == EV_CONTACT) ++diary_day_.contacts; // for the war diary
    if (events_.size() > 500) events_.erase(events_.begin(), events_.begin() + 100);
}

std::vector<Event> World::drain_events() {
    std::vector<Event> out;
    out.swap(events_);
    return out;
}

std::string World::place_name(HexCoord h) const {
    int s = map.nearest_settlement(h, 60);
    if (s < 0) return "in open country";
    const Settlement &S = map.settlements[s];
    int d = hex_distance(h, S.pos);
    if (d <= S.radius + 1) return "in " + S.name;
    Vec2 a = hex_center(S.pos), b = hex_center(h);
    double ang = std::atan2(-(b.y - a.y), b.x - a.x) * 180.0 / 3.14159265358979323846; // 0 = east, 90 = north
    static const char *dirs[8] = {"E", "NE", "N", "NW", "W", "SW", "S", "SE"};
    int k = (int)std::floor((ang + 360.0 + 22.5) / 45.0) % 8;
    return fmt("%d km %s of %s", (d + 1) / 2, dirs[k], S.name.c_str());
}

bool World::is_night() const {
    int hour = (int)((time_min / 60) % 24);
    return hour >= 21 || hour < 5;
}

std::string World::time_string_at(int64_t minutes) {
    int64_t day = 13 + minutes / 1440; // 0-based day of April
    int month = 3;
    while (day >= kMonthDays[month % 12]) {
        day -= kMonthDays[month % 12];
        month++;
    }
    int year = 1989 + month / 12;
    int hm = (int)(minutes % 1440);
    return fmt("%02d %s %d  %02d:%02d", (int)day + 1, kMonths[month % 12], year, hm / 60, hm % 60);
}

int World::element_count(const Unit &u) {
    // "4x T-55A" -> 4 vehicles; "35 men" -> 3 squads of about 11; otherwise the type's usual size.
    const std::string &e = u.equipment;
    size_t i = 0;
    int n = 0;
    while (i < e.size() && e[i] >= '0' && e[i] <= '9') n = n * 10 + (e[i++] - '0');
    if (n > 0 && i < e.size() && e[i] == 'x') return n;
    if (n > 0 && e.find(" men", i) != std::string::npos) return std::max(1, (int)std::lround(n / 11.0));
    static const int kDefault[U_TYPE_COUNT] = {2, 3, 3, 3, 2, 6, 6, 2}; // HQ, tank, mech, infantry, recon, artillery (6-gun battery), trucks, engineers
    return kDefault[u.type < U_TYPE_COUNT ? u.type : 0];
}

EngagementTime World::engagement_time(const Unit &u) const {
    const auto &ti = unit_type_info(u.type);
    EngagementTime e;
    e.base_cycle = (float)ti.fire_interval;
    // Direct fire picks up the target (first round 8-24 s for trained crews: inside one tick).
    // A fire mission on an unplanned target: a gun platoon (up to 3 guns) 60-90 s, a battery 3-5 min.
    e.base_acquire = !ti.indirect ? 1.0f : u.elements_max <= 3 ? 1.25f : 4.0f;
    e.f_readiness = 1.0f + (100.0f - u.readiness) / 100.0f;
    e.f_morale = 1.0f + std::max(0.0f, 60.0f - u.morale) / 60.0f;
    e.f_ammo = u.ammo >= 25.0f ? 1.0f : 1.0f + (25.0f - u.ammo) / 25.0f;
    e.f_supp = 1.0f + u.suppression / 50.0f;
    e.f_night = is_night() ? 1.2f : 1.0f;
    e.factor = e.f_readiness * e.f_morale * e.f_ammo * e.f_supp * e.f_night;
    e.acquire = e.base_acquire * e.factor;
    e.cycle = e.base_cycle * e.factor;
    return e;
}

// Troops each APC or IFV carries besides its crew (Jane's, FM 100-2-3). Squads per platoon are
// one per vehicle; the number of men only changes the ration count and the unit panel.
static const CarrierInfo kCarriers[] = {
    {"BMP-1", 8}, {"BMP-2", 7}, {"BMP-3", 7}, {"BTR-50", 20}, {"BTR-50PK", 20}, {"BTR-60", 8}, {"BTR-60PB", 8},
    {"BTR-70", 7}, {"BTR-80", 7}, {"MT-LB", 11}, {"OT-64", 15}, {"OT-62", 18},
    {"M113", 11}, {"M113A1", 11}, {"M113A2", 11}, {"M113A3", 11}, {"M2", 6}, {"M2A1", 6}, {"Bradley", 6},
    {"Marder", 6}, {"AMX-10P", 8}, {"VAB", 10}, {"Warrior", 7}, {"FV432", 10}, {"Fuchs", 10}, {"YPR-765", 7},
};

const CarrierInfo *carrier_info(const std::string &e) {
    auto alnum = [](char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); };
    for (const CarrierInfo &k : kCarriers) {
        const size_t n = std::strlen(k.key);
        for (size_t at = e.find(k.key); at != std::string::npos; at = e.find(k.key, at + 1))
            if ((at == 0 || !alnum(e[at - 1])) && (at + n == e.size() || !alnum(e[at + n]))) return &k;
    }
    return nullptr;
}

int World::weapon_range(const Unit &u) {
    const UnitTypeInfo &ti = unit_type_info(u.type);
    if (!ti.indirect) return ti.weapon_range;
    const GunInfo *g = gun_info(u.equipment);
    return g ? (int)(g->range_km * 2.0f) : ti.weapon_range; // whole hexes inside the range
}

float World::suppression_weight(const Unit &s) {
    // Per element and fire cycle against soft targets in the open, in 155 mm-round equivalents:
    // a tank's 2 rounds (0.8 each); an IFV's cannon bursts and MG; a squad's rifles and MG
    // (about 20 five-round bursts a cycle at 0.06); a recon vehicle's MG; an HQ's escort.
    switch (s.type) {
        case U_TANK: return 1.6f;
        case U_MECH: return 0.6f;
        case U_INFANTRY: return 1.0f;
        case U_RECON: return 0.5f;
        case U_HQ: return 0.2f;
        case U_TRUCK: return 0.1f; // drivers' rifles
        case U_ENGINEER: return 0.5f; // rifles and an RPG
        default: break;
    }
    // Guns: by calibre against 155 mm; rocket launchers fire a ripple of rockets each.
    const GunInfo *g = gun_info(s.equipment);
    if (!g) return 0.8f;
    const float mm = (float)std::atof(g->label);
    float w = mm > 0 ? mm / 155.0f : 0.8f;
    if (std::strstr(g->label, "MRL")) w *= 4.0f;
    return w;
}

void World::suppress(Unit &u, float S, int64_t hold_until) {
    if (S <= 0) return;
    u.suppression += (100.0f - u.suppression) * (1.0f - std::exp(-S / SUPP_S0));
    u.suppression = std::min(100.0f, u.suppression);
    u.supp_hold_until = std::max(u.supp_hold_until, hold_until);
}

// Suppression fades once the fire stops; soft units pin at 60 and get up again below 35.
void World::update_suppression() {
    for (auto &u : units) {
        if (!u.alive) continue;
        if (u.suppression > 0 && time_min >= u.supp_hold_until) {
            u.suppression *= SUPP_DECAY;
            if (u.suppression < 1.0f) u.suppression = 0;
        }
        const bool armored = unit_type_info(u.type).armored;
        if (!u.pinned && !armored && u.suppression >= PIN_AT) {
            u.pinned = true;
            if (u.side == SIDE_PLAYER)
                push_event(EV_UNDER_FIRE, u.id, false, fmt("%s is pinned down.", u.name.c_str()));
        } else if (u.pinned && (armored || u.suppression < UNPIN_AT)) {
            u.pinned = false;
        }
    }
}

bool World::observes(const Unit &o, const Unit &t) const {
    if (!o.alive || o.zone == Z_COLD) return false;
    const int d = hex_distance(o.pos, t.pos);
    return d <= (int)effective_spot_range(o) && line_of_sight(o.pos, t.pos, 3.0f, 2.5f);
}

FireNetLink World::fire_net_link(const Unit &u) const {
    FireNetLink l;
    if (!u.alive || u.formation < 0 || u.formation >= (int)formations.size()) return l;
    const auto &members = formations[u.formation].members;
    // Nearest guns of the formation, and whether m reaches them on the fire net.
    auto guns_for = [&](const Unit &m, int &bat, int &dist) {
        bat = -1;
        dist = 1 << 30;
        bool reach = false;
        for (int id : members) {
            const Unit &b = units[id];
            if (!b.alive || b.type != U_ARTILLERY) continue;
            const int d = hex_distance(m.pos, b.pos);
            const bool r = d <= net_range(m, b);
            if ((r && !reach) || (r == reach && d < dist)) {
                bat = id;
                dist = d;
                reach = r;
            }
        }
        return reach;
    };
    int bat, dist;
    const bool reach = guns_for(u, bat, dist);
    if (bat < 0) return l; // no guns: no fire net
    if (u.type == U_ARTILLERY) {
        l.role = FN_GUNS;
        l.status = FN_DIRECT;
        l.battery = u.id;
        return l;
    }
    l.role = on_fire_net(u) ? FN_OBSERVER : FN_CALLER;
    l.battery = bat;
    l.distance = dist;
    if (l.role == FN_OBSERVER && reach) {
        l.status = FN_DIRECT;
        return l;
    }
    // Relay: the nearest unit on the net within radio range that reaches the guns itself.
    int best = 1 << 30;
    for (int id : members) {
        const Unit &m = units[id];
        if (id == u.id || !m.alive || !on_fire_net(m)) continue;
        const int d = hex_distance(u.pos, m.pos);
        if (d > net_range(u, m) || d >= best) continue;
        int mb = id, md = 0;
        if (m.type != U_ARTILLERY && !guns_for(m, mb, md)) continue;
        best = d;
        l.status = FN_RELAY;
        l.via = id;
        l.battery = mb;
        l.distance = d;
    }
    return l;
}

int World::fire_call(const Unit &b, const Unit &t, int *observer) const {
    if (b.formation < 0 || b.formation >= (int)formations.size()) return -1;
    const auto &members = formations[b.formation].members;
    auto reaches_guns = [&](const Unit &m) {
        return m.id == b.id || (on_fire_net(m) && hex_distance(m.pos, b.pos) <= net_range(m, b));
    };
    int best = -1;
    for (int id : members) {
        const Unit &o = units[id];
        if (!observes(o, t)) continue;
        if (reaches_guns(o)) {
            if (observer) *observer = id;
            return 0;
        }
        if (best >= 0) continue;
        for (int mid : members) {
            const Unit &m = units[mid];
            if (mid == id || !m.alive || !on_fire_net(m)) continue;
            if (hex_distance(o.pos, m.pos) <= net_range(o, m) && reaches_guns(m)) {
                best = 1;
                if (observer) *observer = id;
                break;
            }
        }
    }
    return best;
}

int World::radio_range(const Unit &u) {
    return unit_type_info(u.type).mobility == M_FOOT ? RADIO_RANGE_FOOT : RADIO_RANGE;
}

int World::nearest_known_enemy(const Unit &u, int radius, int *dist) const {
    int best = -1, bd = radius + 1;
    // Last known positions can lag up to 30 minutes behind; search a little wider for them.
    for_units_near(u.pos, radius + 16, [&](const Unit &o) {
        if (!o.alive || o.side == u.side) return;
        HexCoord at;
        if (seen_by(o, u.side)) at = o.pos;
        else if (time_min - o.last_seen[u.side] <= 30) at = o.last_seen_pos[u.side];
        else return;
        int d = hex_distance(u.pos, at);
        if (d < bd) {
            bd = d;
            best = o.id;
        }
    });
    if (best >= 0 && dist) *dist = bd;
    return best;
}

int World::hq_of(int side) const {
    for (const auto &u : units)
        if (u.alive && u.side == side && u.type == U_HQ) return u.id;
    return -1;
}

int World::dead_hq(int formation) const {
    if (formation < 0 || formation >= (int)formations.size()) return -1;
    int dead = -1;
    for (int id : formations[formation].members) {
        if (units[id].type != U_HQ) continue;
        if (units[id].alive) return -1;
        dead = id;
    }
    return dead;
}

int World::acting_hq(int formation, int64_t at) const {
    if (formation < 0 || formation >= (int)formations.size()) return -1;
    if (at < 0) at = time_min;
    const auto &m = formations[formation].members;
    for (int id : m)
        if (units[id].alive && units[id].type == U_HQ) return id;
    const int hq = dead_hq(formation);
    if (hq < 0) return -1; // the formation never had an HQ
    // The HQ died with its last element, so its last hit is when it was lost.
    if (at - units[hq].last_hit < HANDOVER_MIN) return -1;
    // The senior platoon still able to fight: first in the order of battle. A town's militia
    // never leaves its town, so it never runs the trains.
    for (int id : m) {
        const Unit &u = units[id];
        if (u.alive && !u.militia && (u.type == U_TANK || u.type == U_MECH || u.type == U_INFANTRY) && u.strength >= 30.0f)
            return id;
    }
    for (int id : m)
        if (units[id].alive && !units[id].militia && units[id].type != U_TRUCK) return id;
    for (int id : m)
        if (units[id].alive && !units[id].militia) return id;
    return -1;
}

int World::handover_minutes_left(int formation) const {
    const int hq = dead_hq(formation);
    if (hq < 0) return 0;
    int64_t left = units[hq].last_hit + HANDOVER_MIN - time_min;
    if (left > 0) return (int)left;
    return acting_hq(formation) >= 0 ? 0 : -1;
}

bool World::road_step(int from_idx, int to_idx) const {
    const Hex &a = map.at_index(from_idx), &b = map.at_index(to_idx);
    if (!(a.features & F_ROAD) || !(b.features & F_ROAD)) return false;
    HexCoord ha = map.coord_of(from_idx), hb = map.coord_of(to_idx);
    int dir = Map::direction_to(ha, hb);
    return dir >= 0 && map.linked(ha, dir, NET_ROAD);
}

float World::move_cost(const Unit &u, int from_idx, int to_idx, bool planning) const {
    if (map.at_index(to_idx).terrain == T_WATER) return -1;
    // Routes are planned on what the unit's side knows of the ground (MRK-33); it drives the
    // true ground.
    const bool road = road_step(from_idx, to_idx);
    float c = planning ? known_step_minutes(u.side, unit_type_info(u.type).mobility, u.mode, from_idx, to_idx, true)
                       : step_minutes(unit_type_info(u.type).mobility, u.mode, from_idx, to_idx, road, planning);
    // Officers route round known enemy fire: a cautious one goes well out of his way, a bold one
    // hardly (estimates). Insisted orders go the way the player planned.
    if (planning && c > 0 && u.temperament != OT_NONE && !u.insist && !threat_[u.side].empty()) {
        const float r = danger_ratio(u, map.coord_of(to_idx));
        if (r > 0.0f) {
            static const float w[3] = {0.15f, 0.4f, 0.8f};
            c *= 1.0f + w[std::clamp(effective_temperament(u), 0, 2)] * std::min(3.0f, r);
        }
    }
    // Civilian traffic on the road slows a column (MRK-34; first estimate: +25% a vehicle, at
    // most double). Driving only: routes are planned on empty roads.
    if (!planning && road && c > 0) {
        const int n = civilians_at(to_idx);
        if (n > 0) c *= std::min(2.0f, 1.0f + 0.25f * n);
    }
    return c;
}

float World::step_minutes(int mob, int move_mode, int from_idx, int to_idx, bool road, bool planning) const {
    return step_minutes_hex(mob, move_mode, map.at_index(from_idx), map.at_index(to_idx), road, planning);
}

float World::step_minutes_hex(int mob, int move_mode, const Hex &a, const Hex &b, bool road, bool planning) const {
    if (b.terrain == T_WATER) return -1;
    float c = road ? kRoadCost[mob] : kTerrainCost[mob][b.terrain];
    if (road && (a.features & F_MAJOR_ROAD) && (b.features & F_MAJOR_ROAD)) c *= 0.8f;
    c *= slope_factor(mob, (float)(b.elev - a.elev) / (float)HEX_WIDTH, road);
    if (!road && (b.features & F_RIVER)) c += kRiverPenalty[mob];
    if (!road && ground_wet > 0.0f) c *= mud_factor(mob, ground_wet); // wet ground
    switch (move_mode) {
        case MV_ROAD: c *= road ? 0.85f : (planning ? 1.8f : 1.0f); break;
        case MV_DELIBERATE: c *= CAREFUL_FACTOR; break; // 10 km/h for tracks on open ground
        case MV_ASSAULT: c *= ASSAULT_FACTOR; break;    // 12 km/h for tracks on open ground
        default: break;
    }
    return c;
}

bool World::line_of_sight(HexCoord a, HexCoord b, float eye, float target) const {
    ++los_checks_;
    return sight_block(a, b, eye, target) == -1;
}

int World::sight_block(HexCoord a, HexCoord b, float eye, float target) const {
    thread_local std::vector<HexCoord> line;
    hex_line(a, b, line);
    const int n = (int)line.size() - 1;
    if (n <= 1) return -1;
    auto ground = [&](HexCoord h) { return (float)std::max<int>(0, map.at(h).elev); };
    float ea = ground(a) + eye, eb = ground(b) + target;
    int thin = 0; // scattered-woods hexes whose cover the line has passed through (MRK-30)
    for (int i = 1; i < n; ++i) {
        if (!map.in_bounds(line[i])) return -2;
        const Hex &h = map.at(line[i]);
        const float g = (float)std::max<int>(0, h.elev);
        float ray = ea + (eb - ea) * ((float)i / n);
        if (g + h.cover <= ray) continue;
        if (g > ray) return i; // the ground itself
        const bool thin_cover = h.cover <= THIN_COVER_MAX_M && h.terrain != T_FOREST && h.terrain != T_URBAN;
        if (!thin_cover || ++thin >= THIN_HEXES_BLOCK) return i;
    }
    return -1;
}

RouteEstimate World::route_estimate(HexCoord a, HexCoord b, int mobility, int move_mode, int side) {
    RouteEstimate r;
    if (!map.in_bounds(a) || !map.in_bounds(b) || mobility < 0 || mobility > M_FOOT) return r;
    if (a == b) {
        r.found = true;
        return r;
    }
    if (map.at(b).terrain == T_WATER || !reachable(a, b)) return r;
    // As start_path: the same minimum step for the heuristic, the same weight and limit.
    float min_step = kRoadCost[mobility] * 0.8f * (move_mode == MV_ROAD ? 0.85f : 1.0f);
    PathResult pr = pathfinder().find(
        a, b, [&](int f, int t) { return known_step_minutes(side, mobility, move_mode, f, t, true); }, min_step,
        r.path, 400000, 1.3f);
    if (!pr.found || r.path.empty()) {
        r.path.clear();
        return r;
    }
    r.found = true;
    int from = map.index(a);
    for (int idx : r.path) {
        // Driven, not planned, cost; on the ground the side knows (MRK-33).
        const Hex ka = known_hex(side, from), kb = known_hex(side, idx);
        const bool road = (ka.features & F_ROAD) && (kb.features & F_ROAD) && road_step(from, idx);
        r.minutes += std::max(0.0f, known_step_minutes(side, mobility, move_mode, from, idx, false));
        Vec2 p = hex_center(map.coord_of(from)), q = hex_center(map.coord_of(idx));
        const float km = (float)(std::hypot(q.x - p.x, q.y - p.y) / 1000.0);
        r.km += km;
        if (road) r.road_km += km;
        if (!surveyed(side, idx)) r.unsurveyed_km += km;
        from = idx;
    }
    return r;
}

const char *mark_kind_name(int kind) {
    static const char *n[MK_COUNT] = {"Objective", "Phase line", "Target reference point", "Note"};
    return kind >= 0 && kind < MK_COUNT ? n[kind] : "?";
}

static bool marking_ok(const Map &map, const Marking &m) {
    if (m.kind >= MK_COUNT || m.name.size() > (size_t)MAX_MARK_NAME || m.xy.size() % 2 != 0) return false;
    const int pts = (int)m.xy.size() / 2;
    if (pts < 1 || pts > MAX_MARK_POINTS || (m.kind == MK_PHASE_LINE ? pts < 2 : pts != 1)) return false;
    for (size_t i = 0; i < m.xy.size(); i += 2)
        if (m.xy[i] < 0 || m.xy[i + 1] < 0 || m.xy[i] > map.width_m() || m.xy[i + 1] > map.height_m()) return false;
    return true;
}

int World::add_marking(const Marking &m) {
    if ((int)markings.size() >= MAX_MARKINGS || !marking_ok(map, m)) return -1;
    markings.push_back(m);
    return (int)markings.size() - 1;
}

bool World::rename_marking(int i, const std::string &name) {
    if (i < 0 || i >= (int)markings.size() || name.size() > (size_t)MAX_MARK_NAME) return false;
    markings[i].name = name;
    return true;
}

bool World::remove_marking(int i) {
    if (i < 0 || i >= (int)markings.size()) return false;
    markings.erase(markings.begin() + i);
    return true;
}

float World::effective_spot_range(const Unit &u) const {
    float r = (float)unit_type_info(u.type).spot_range;
    if (is_night()) r = std::max(2.0f, r * 0.35f);
    r = std::min(r, sight_limit_hexes()); // nobody spots beyond what the visibility allows
    if (u.pinned) r = std::max(1.0f, r * 0.5f); // heads down
    return r;
}

void World::rebuild_buckets() {
    for (auto &b : buckets_) b.clear();
    for (const auto &u : units) {
        if (!u.alive) continue;
        int bx = u.pos.col / BUCKET, by = u.pos.row / BUCKET;
        buckets_[(size_t)by * bucket_cols_ + bx].push_back(u.id);
    }
}

template <typename F> void World::for_units_near(HexCoord h, int radius, F &&fn) const {
    int br = (radius + BUCKET - 1) / BUCKET;
    int bx0 = h.col / BUCKET, by0 = h.row / BUCKET;
    for (int by = std::max(0, by0 - br); by <= std::min(bucket_rows_ - 1, by0 + br); ++by)
        for (int bx = std::max(0, bx0 - br); bx <= std::min(bucket_cols_ - 1, bx0 + br); ++bx)
            for (int id : buckets_[(size_t)by * bucket_cols_ + bx]) fn(units[id]);
}

// ------------------------------------------------------------------------------------
// Officers
// ------------------------------------------------------------------------------------

namespace {
// Name pools by side: the company's are Polish and German (a hired company in Poland), the 7th
// Guards' Russian, the Free Corps' German.
const char *kFirstPL[] = {"Jan", "Piotr", "Krzysztof", "Andrzej", "Tomasz", "Marek", "Paweł", "Jerzy", "Zbigniew", "Ryszard",
                          "Klaus", "Dieter", "Uwe", "Jürgen", "Frank", "Bernd"};
const char *kLastPL[] = {"Kowalski", "Nowak", "Wiśniewski", "Wójcik", "Kamiński", "Lewandowski", "Zieliński", "Szymański",
                         "Dąbrowski", "Kozłowski", "Brandt", "Krüger", "Vogel", "Hartmann", "Lange", "Schulz"};
const char *kFirstRU[] = {"Sergei", "Aleksandr", "Dmitri", "Nikolai", "Viktor", "Yuri", "Oleg", "Igor", "Andrei", "Vladimir"};
const char *kLastRU[] = {"Ivanov", "Petrov", "Sokolov", "Kuznetsov", "Popov", "Volkov", "Morozov", "Lebedev", "Kozlov", "Orlov"};
const char *kFirstDE[] = {"Karl", "Werner", "Horst", "Günter", "Heinz", "Rolf", "Manfred", "Wolfgang"};
const char *kLastDE[] = {"Kessler", "Richter", "Wagner", "Becker", "Hoffmann", "Krause", "Neumann", "Schmitt"};
template <size_t N> const char *pick(Rng &r, const char *(&a)[N]) { return a[r.range_int(0, (int)N - 1)]; }
} // namespace

float officer_stop_ratio(int t) {
    switch (t) {
        case OT_BOLD: return 2.5f;
        case OT_CAUTIOUS: return 0.6f;
        default: return 1.2f;
    }
}

// The danger ratio at which this unit's officer stops short (an assault x2; experience raises it
// up to x1.5).
static float officer_halt_ratio(const Unit &u, int temperament, uint8_t mode) {
    return officer_stop_ratio(temperament) * (mode == MV_ASSAULT ? 2.0f : 1.0f) * (1.0f + u.experience / 200.0f);
}

const char *temperament_name(int t) {
    switch (t) {
        case OT_BOLD: return "bold";
        case OT_STEADY: return "steady";
        case OT_CAUTIOUS: return "cautious";
        default: return "";
    }
}

void World::assign_officer(Unit &u) {
    const int side = u.side;
    std::string first, last;
    if (side == SIDE_HOSTILE) {
        first = pick(off_rng_, kFirstRU);
        last = pick(off_rng_, kLastRU);
    } else if (side == SIDE_RIVAL) {
        first = pick(off_rng_, kFirstDE);
        last = pick(off_rng_, kLastDE);
    } else {
        first = pick(off_rng_, kFirstPL);
        last = pick(off_rng_, kLastPL);
    }
    const bool nco = u.militia || u.carrier >= 0; // town militia and dismounted squads: a sergeant leads
    const char *rank = nco ? "Sgt." : u.type == U_HQ ? "Capt." : (side == SIDE_HOSTILE && off_rng_.chance(0.4) ? "Sr. Lt." : "Lt.");
    u.officer = std::string(rank) + " " + first + " " + last;
    const double t = off_rng_.uniform();
    u.temperament = t < 0.25 ? OT_BOLD : t < 0.75 ? OT_STEADY : OT_CAUTIOUS;
    u.experience = (float)off_rng_.range(10.0, 50.0);
    u.trust = 80;
    u.officer_alive = true;
    u.officer_replaced_at = -1;
}

int World::effective_temperament(const Unit &u) const {
    if (u.temperament == OT_NONE) return OT_NONE;
    if (!u.officer_alive) return OT_CAUTIOUS; // a sergeant in charge keeps the men's heads down
    int t = u.temperament;
    if (u.trust < 40 && t < OT_CAUTIOUS) ++t; // an officer who no longer trusts his orders hedges
    return t;
}

void World::rebuild_danger() {
    danger_built_ = time_min;
    const size_t n = (size_t)map.cols() * map.rows();
    for (int side = 0; side < SIDE_COUNT; ++side) {
        auto &d = threat_[side];
        if (d.size() != n) {
            d.assign(n, 0.0f);
        } else {
            for (int i : threat_touched_[side]) d[(size_t)i] = 0.0f; // only what was written
        }
        threat_touched_[side].clear();
    }
    for (const auto &t : units) {
        if (!t.alive || t.removed || t.embarked) continue;
        const auto &tt = unit_type_info(t.type);
        if (tt.indirect || t.type == U_TRUCK) continue; // direct fire only: what a unit can drive into
        const int r = weapon_range(t);
        const float power = tt.firepower * (float)t.elements;
        if (power <= 0.0f || r <= 0) continue;
        for (int side = 0; side < SIDE_COUNT; ++side) {
            if (side == t.side) continue;
            const bool now = seen_by(t, side);
            if (!now && time_min - t.last_seen[side] > 30) continue; // not known to that side
            const HexCoord at = now ? t.pos : t.last_seen_pos[side];
            auto &d = threat_[side];
            for (int dr = -r; dr <= r; ++dr)
                for (int dc = -r; dc <= r; ++dc) {
                    const HexCoord h{at.col + dc, at.row + dr};
                    if (!map.in_bounds(h) || hex_distance(at, h) > r) continue;
                    const int idx = map.index(h);
                    if (d[(size_t)idx] == 0.0f) threat_touched_[side].push_back(idx);
                    d[(size_t)idx] += power;
                }
        }
    }
}

float World::danger_ratio(const Unit &u, HexCoord h) const {
    const auto &d = threat_[u.side];
    if (d.empty() || !map.in_bounds(h)) return 0.0f;
    const float threat = d[(size_t)map.index(h)];
    if (threat <= 0.0f) return 0.0f;
    const float own = std::max(0.5f, unit_type_info(u.type).firepower * (float)std::max(1, u.elements));
    return threat / own;
}

bool World::order_insist(int id) {
    if (id < 0 || id >= (int)units.size()) return false;
    Unit &u = units[id];
    if (!u.alive || u.removed || u.temperament == OT_NONE) return false;
    if (!u.pending.active && !u.moving() && !u.on_route()) return false;
    if (u.pending.active) u.pending.insist = true;
    else u.insist = true;
    u.gone_to_ground = false;
    if (!u.pending.active && u.route_pause == RP_OFFICER) u.route_check = time_min; // go on at once
    u.morale = std::max(0.0f, u.morale - INSIST_MORALE);
    u.trust = std::max(0.0f, u.trust - INSIST_TRUST);
    if (u.side == SIDE_PLAYER)
        push_event(EV_ORDER, u.id, false,
                   fmt("%s carries out %s's orders as given: you insisted (morale -%.0f, his trust %.0f).", u.officer.c_str(),
                       u.name.c_str(), INSIST_MORALE, u.trust));
    return true;
}

void World::update_officers() {
    for (auto &u : units) {
        if (!u.alive || u.removed || u.temperament == OT_NONE) continue;
        // Experience from action; a little trust comes back each quiet hour.
        if (time_min - u.last_fired <= 60 || time_min - u.last_hit <= 60) u.experience = std::min(100.0f, u.experience + 0.6f);
        else u.trust = std::min(100.0f, u.trust + 1.0f);
        if (!u.officer_alive && u.officer_replaced_at >= 0 && time_min >= u.officer_replaced_at) {
            assign_officer(u);
            u.experience = 10;
            if (u.side == SIDE_PLAYER)
                push_event(EV_INFO, u.id, false,
                           fmt("%s takes command of %s (%s).", u.officer.c_str(), u.name.c_str(), temperament_name(u.temperament)));
        }
    }
}

void World::officer_casualty(Unit &u, int lost, int before) {
    if (u.temperament == OT_NONE || !u.officer_alive || lost <= 0 || before <= 0 || u.elements <= 0) return;
    if (!rng_.chance(std::min(1.0, (double)lost / before))) return; // he was in one of the elements lost
    const std::string dead = u.officer;
    const char *last = u.side == SIDE_HOSTILE ? pick(off_rng_, kLastRU) : u.side == SIDE_RIVAL ? pick(off_rng_, kLastDE) : pick(off_rng_, kLastPL);
    u.officer = std::string("Sgt. ") + last;
    u.officer_alive = false;
    u.officer_replaced_at = time_min + OFFICER_REPLACE_MIN;
    u.morale = std::max(0.0f, u.morale - 8.0f);
    if (u.side == SIDE_PLAYER)
        push_event(EV_DESTROYED, u.id, true,
                   fmt("%s, leading %s, is killed. %s takes command, cautious and slower to act, until a replacement comes "
                       "(about a day).",
                       dead.c_str(), u.name.c_str(), u.officer.c_str()));
}

// ------------------------------------------------------------------------------------
// Fire support requests
// ------------------------------------------------------------------------------------

namespace {
bool fs_reaches_net(const World &w, const Unit &u) {
    if (unit_type_info(u.type).indirect) return true;
    const FireNetLink l = w.fire_net_link(u);
    return l.role != FN_NONE && l.status != FN_CUT;
}
} // namespace

const FireRequest *World::fire_request(int id) const {
    for (const auto &r : fire_requests)
        if (r.id == id) return &r;
    return nullptr;
}

bool World::at_trp(int side, HexCoord h) const {
    if (side != SIDE_PLAYER) return false;
    for (const auto &m : markings)
        if (m.kind == MK_TRP && m.xy.size() >= 2 && world_to_hex((double)m.xy[0], (double)m.xy[1]) == h) return true;
    return false;
}

int World::create_fire_plan(const std::string &name, int pool, const std::vector<HexCoord> &targets, int cycles, int64_t at,
                            std::string *why) {
    auto fail = [&](const char *w) {
        if (why) *why = w;
        return -1;
    };
    if ((int)fire_plans.size() >= MAX_FIRE_PLANS) return fail("too many fire plans");
    if (targets.empty() || (int)targets.size() > MAX_PLAN_TARGETS) return fail("a plan needs 1 to 12 targets");
    for (const auto &h : targets)
        if (!map.in_bounds(h)) return fail("a target is off the map");
    if (name.empty() || name.size() > (size_t)MAX_MARK_NAME) return fail("a plan needs a name");
    FirePlan fp;
    fp.id = next_fire_plan++;
    fp.name = name;
    fp.pool = (uint8_t)std::clamp(pool, 1, FS_POOLS);
    fp.targets = targets;
    fp.cycles = std::clamp(cycles, 1, 12);
    fp.at = at >= 0 && at <= time_min ? time_min + 1 : at;
    fire_plans.push_back(fp);
    return fp.id;
}

bool World::delete_fire_plan(int id) {
    for (size_t i = 0; i < fire_plans.size(); ++i)
        if (fire_plans[i].id == id) {
            fire_plans.erase(fire_plans.begin() + (long)i);
            return true;
        }
    return false;
}

int World::fire_fire_plan(int id) {
    FirePlan *fp = nullptr;
    for (auto &p : fire_plans)
        if (p.id == id) fp = &p;
    if (!fp) return -1;
    int made = 0, skipped = 0;
    for (const auto &h : fp->targets) {
        if (in_no_fire_area(SIDE_PLAYER, h) || own_troops_within(SIDE_PLAYER, h, 0) == 0 || !pool_guns_reach(SIDE_PLAYER, fp->pool, h)) {
            ++skipped;
            continue;
        }
        FireRequest r;
        r.id = next_fire_request++;
        r.side = SIDE_PLAYER;
        r.caller = -1;
        r.pool = fp->pool;
        r.at = h;
        r.player = true;
        r.planned = true;
        r.posted = r.spotted = time_min;
        r.cycles_left = fp->cycles;
        r.danger_close = own_troops_within(SIDE_PLAYER, h, DANGER_CLOSE_HEX) > 0;
        r.caller = -1; // the plan is the player's own word: no unit called it
        fire_requests.push_back(r);
        ++made;
    }
    fp->fired_at = time_min;
    push_event(EV_ORDER, -1, false,
               fmt("Fire plan %s: %d target%s called (pool %d, %d cycles each)%s.", fp->name.c_str(), made, made == 1 ? "" : "s",
                   (int)fp->pool, fp->cycles, skipped ? fmt(", %d skipped (no-fire area, own troops there, or out of the pool's range)", skipped).c_str() : ""));
    return made;
}

bool World::in_no_fire_area(int side, HexCoord h) const {
    if (side != SIDE_PLAYER) return false;
    for (const auto &m : markings) {
        if (m.kind != MK_NFA || m.xy.size() < 2) continue;
        if (hex_distance(world_to_hex((double)m.xy[0], (double)m.xy[1]), h) <= NFA_RADIUS_HEX) return true;
    }
    return false;
}

int World::own_troops_within(int side, HexCoord h, int radius) const {
    int best = -1;
    for_units_near(h, radius, [&](const Unit &o) {
        if (!o.alive || o.removed || o.side != side || o.embarked) return;
        const int d = hex_distance(o.pos, h);
        if (d <= radius && (best < 0 || d < best)) best = d;
    });
    return best;
}

void World::danger_close_rounds(const Unit &gun, const FireRequest &r) {
    std::vector<int> near;
    for_units_near(r.at, DANGER_CLOSE_HEX, [&](const Unit &o) {
        if (o.alive && !o.removed && !o.embarked && o.side == gun.side && hex_distance(o.pos, r.at) <= DANGER_CLOSE_HEX)
            near.push_back(o.id);
    });
    for (int id : near) {
        Unit &o = units[id];
        suppress(o, suppression_weight(gun) * gun.elements * 0.5f, time_min + 4);
        // Never the last element: friendly fire wounds a unit but does not wipe it out (a
        // simplification: a unit is destroyed only by the enemy).
        if (o.elements > 1 && rng_.chance(FS_FRIENDLY_FIRE_CHANCE)) {
            o.elements -= 1;
            o.strength = 100.0f * o.elements / o.elements_max;
            if (o.side == SIDE_PLAYER)
                push_event(EV_DESTROYED, o.id, true,
                           fmt("Friendly fire: %s loses one of its %s to %s's danger-close fire.", o.name.c_str(),
                               unit_type_info(o.type).armored ? "vehicles" : "squads", gun.name.c_str()));
        }
    }
}

bool World::pool_guns_reach(int side, int pool, HexCoord at) const {
    for (const auto &g : units)
        if (g.alive && g.side == side && g.fs_pool == pool && unit_type_info(g.type).indirect &&
            hex_distance(g.pos, at) <= weapon_range(g))
            return true;
    return false;
}

int World::fire_spotter(const FireRequest &r) const {
    if (r.blind) return -1;
    const Unit *t = r.target >= 0 ? &units[r.target] : nullptr;
    int best = -1;
    for_units_near(r.at, 24, [&](const Unit &o) {
        if (best >= 0 || !o.alive || o.side != r.side || o.fs_pool != r.pool || o.embarked) return;
        if (unit_type_info(o.type).indirect) return; // the guns cannot see their own fall of shot
        if (t) {
            if (!observes(o, *t)) return;
        } else {
            const int d = hex_distance(o.pos, r.at);
            if (d > (int)effective_spot_range(o) || (d > 0 && !line_of_sight(o.pos, r.at, 3.0f, 0.0f))) return;
        }
        if (!fs_reaches_net(*this, o)) return;
        best = o.id;
    });
    return best;
}

int World::call_for_fire(int caller, HexCoord at, std::string *why, int cycles) {
    auto fail = [&](const char *w) {
        if (why) *why = w;
        return -1;
    };
    if (caller < 0 || caller >= (int)units.size() || !map.in_bounds(at)) return fail("no such unit or place");
    const Unit &c = units[caller];
    if (!c.alive || c.removed) return fail("the unit is gone");
    if (unit_type_info(c.type).indirect) return fail("guns cannot spot for themselves: order blind fire, or call from a unit that sees the place");
    if (!fs_reaches_net(*this, c)) return fail("cannot reach the fire net (no guns, or nobody on the net within radio range)");
    if (!pool_guns_reach(c.side, c.fs_pool, at)) return fail("no guns in its fire support pool reach that far");
    if (in_no_fire_area(c.side, at)) return fail("that place is inside a no-fire area");
    const int own_d = own_troops_within(c.side, at, DANGER_CLOSE_HEX);
    if (own_d == 0) return fail("own troops are in that hex");
    FireRequest r;
    r.danger_close = own_d > 0;
    r.id = next_fire_request++;
    r.side = c.side;
    r.caller = caller;
    r.pool = c.fs_pool;
    r.at = at;
    r.player = true;
    r.posted = r.spotted = time_min;
    r.cycles_left = std::max(1, cycles);
    // On an enemy seen in the hex, the mission follows it while it is in sight.
    for (const auto &e : units)
        if (e.alive && e.side != c.side && e.pos == at && seen_by(e, c.side) && !e.embarked) {
            r.target = e.id;
            break;
        }
    if (fire_spotter(r) < 0) return fail("nobody in its fire support pool can see that place: select gun units for blind fire");
    fire_requests.push_back(r);
    if (c.side == SIDE_PLAYER)
        push_event(EV_ORDER, caller, false,
                   fmt("%s calls for fire (pool %d)%s on %s, %s.", c.name.c_str(), (int)r.pool,
                       r.danger_close ? ", DANGER CLOSE: own troops within 500 m," : "",
                       r.target >= 0 ? (std::string("a ") + side_word(units[r.target].side) + " " + unit_type_info(units[r.target].type).name).c_str() : "the area",
                       place_name(at).c_str()));
    return r.id;
}

int World::order_blind_fire(int gun, HexCoord at, std::string *why, int cycles) {
    auto fail = [&](const char *w) {
        if (why) *why = w;
        return -1;
    };
    if (gun < 0 || gun >= (int)units.size() || !map.in_bounds(at)) return fail("no such unit or place");
    Unit &g = units[gun];
    if (!g.alive || g.removed || !unit_type_info(g.type).indirect) return fail("only guns fire blind");
    if (hex_distance(g.pos, at) > weapon_range(g)) return fail("out of the guns' range");
    if (in_no_fire_area(g.side, at)) return fail("that place is inside a no-fire area");
    const int own_d = own_troops_within(g.side, at, DANGER_CLOSE_HEX);
    if (own_d == 0) return fail("own troops are in that hex");
    // A direct order to the guns replaces whatever they were doing.
    for (auto &r : fire_requests)
        if (r.gun == gun) r.gun = -1;
    FireRequest r;
    r.id = next_fire_request++;
    r.side = g.side;
    r.caller = gun;
    r.pool = g.fs_pool;
    r.at = at;
    r.player = true;
    r.blind = true;
    r.posted = r.spotted = time_min;
    r.not_before = time_min + command_delay(g);
    r.gun = gun;
    r.cycles_left = std::max(1, cycles);
    r.danger_close = own_d > 0;
    fire_requests.push_back(r);
    g.fs_mission = -1;
    if (g.side == SIDE_PLAYER)
        push_event(EV_ORDER, gun, false,
                   fmt("%s ordered to fire blind on %s (no observer: fire unadjusted)%s. Order arrives in %d min.",
                       g.name.c_str(), place_name(at).c_str(), r.danger_close ? ", DANGER CLOSE: own troops within 500 m" : "",
                       (int)(r.not_before - time_min)));
    return r.id;
}

bool World::cancel_fire_request(int id) {
    for (size_t i = 0; i < fire_requests.size(); ++i)
        if (fire_requests[i].id == id) {
            if (fire_requests[i].gun >= 0) units[fire_requests[i].gun].fs_mission = -1;
            fire_requests.erase(fire_requests.begin() + (long)i);
            return true;
        }
    return false;
}

bool World::prioritise_fire_request(int id) {
    for (auto &r : fire_requests)
        if (r.id == id && !r.player) {
            r.player = true;
            if (r.side == SIDE_PLAYER)
                push_event(EV_ORDER, r.caller, false,
                           fmt("Priority given to %s's call for fire on %s.", units[r.caller].name.c_str(), place_name(r.at).c_str()));
            return true;
        }
    return false;
}

void World::set_fs_pool(int unit_id, int pool) {
    if (unit_id < 0 || unit_id >= (int)units.size()) return;
    units[unit_id].fs_pool = (uint8_t)std::clamp(pool, 1, FS_POOLS);
}

void World::update_fire_requests() {
    // Fire plans whose time has come.
    for (auto &fp : fire_plans)
        if (fp.at >= 0 && fp.fired_at < 0 && time_min >= fp.at) fire_fire_plan(fp.id);
    // 1. Missions that are over: target gone, nobody to spot it, the cycles fired.
    for (size_t i = 0; i < fire_requests.size();) {
        FireRequest &r = fire_requests[i];
        bool done = false;
        const char *why = nullptr;
        if (r.target >= 0) {
            const Unit &t = units[r.target];
            if (!t.alive || t.removed) {
                done = true;
                why = "the target is destroyed or gone";
            } else if (seen_by(t, r.side)) {
                r.at = t.pos;
            }
        }
        if (!done && r.cycles_left == 0) {
            done = true;
            why = "rounds complete";
        }
        if (!done && in_no_fire_area(r.side, r.at)) {
            done = true;
            why = "the target is inside a no-fire area";
        }
        if (!done && !r.player && own_troops_within(r.side, r.at, DANGER_CLOSE_HEX) >= 0) {
            done = true; // units do not keep fire coming down this close to their own
            why = "own troops too close";
        }
        if (!done && r.player && !r.danger_close && own_troops_within(r.side, r.at, DANGER_CLOSE_HEX) >= 0) {
            r.danger_close = true; // own troops have come close to a mission of the player's
            if (r.side == SIDE_PLAYER)
                push_event(EV_ORDER, r.gun >= 0 ? r.gun : r.caller, true,
                           fmt("Danger close: own troops within 500 m of the fire on %s.", place_name(r.at).c_str()));
        }
        if (!done && !r.blind && !pool_guns_reach(r.side, r.pool, r.at)) {
            done = true; // out of reach of every gun in the pool: the caller looks for another target
            why = "out of range";
        }
        if (!done && !r.blind && !r.planned) {
            if (fire_spotter(r) >= 0) r.spotted = time_min;
            else if (time_min - r.spotted > FS_LOST_SIGHT_MIN) {
                done = true;
                why = "no observer has eyes on the target";
            }
        }
        if (!done && r.gun >= 0 && !r.blind && units[r.gun].moving()) {
            // Guns on the move cannot fire: the call goes back to the pool (blind fire waits).
            if (units[r.gun].fs_mission == r.id) units[r.gun].fs_mission = -1;
            r.gun = -1;
        }
        if (!done && r.gun >= 0 && !r.player && units[r.gun].roe != ROE_FREE) {
            // Guns told to hold their fire drop the automatic calls (the player's they keep).
            if (units[r.gun].fs_mission == r.id) units[r.gun].fs_mission = -1;
            r.gun = -1;
        }
        if (!done && r.gun >= 0) {
            const Unit &g = units[r.gun];
            if (!g.alive || g.removed || g.fs_pool != r.pool || hex_distance(g.pos, r.at) > weapon_range(g)) {
                if (r.blind) {
                    done = true;
                    why = "the guns cannot carry it out";
                } else {
                    r.gun = -1; // back to the pool
                }
            }
        }
        if (done) {
            if (r.gun >= 0 && units[r.gun].fs_mission == r.id) units[r.gun].fs_mission = -1;
            if (r.player && r.side == SIDE_PLAYER)
                push_event(EV_ORDER, r.gun >= 0 ? r.gun : r.caller, false,
                           fmt("Fire mission on %s ended: %s.", place_name(r.at).c_str(), why));
            fire_requests.erase(fire_requests.begin() + (long)i);
        } else {
            ++i;
        }
    }
    // 2. Automatic calls: a unit in contact that sees an enemy within reach of its pool's guns
    // calls fire on it, one call at a time, unless that enemy is already under a call.
    for (const auto &u : units) {
        if (!u.alive || u.removed || u.zone != Z_HOT || u.embarked || unit_type_info(u.type).indirect) continue;
        bool busy = false;
        for (const auto &r : fire_requests)
            if (r.caller == u.id) {
                busy = true;
                break;
            }
        if (busy) continue;
        int best = -1, best_d = 1 << 30;
        for_units_near(u.pos, (int)effective_spot_range(u), [&](const Unit &t) {
            if (t.side == u.side || !t.alive || t.removed || t.embarked) return;
            const int d = hex_distance(u.pos, t.pos);
            if (d >= best_d || !observes(u, t)) return;
            for (const auto &r : fire_requests)
                if (r.side == u.side && r.target == t.id) return;
            if (!pool_guns_reach(u.side, u.fs_pool, t.pos)) return;
            if (in_no_fire_area(u.side, t.pos) || own_troops_within(u.side, t.pos, DANGER_CLOSE_HEX) >= 0) return;
            best = t.id;
            best_d = d;
        });
        if (best < 0 || !fs_reaches_net(*this, u)) continue;
        FireRequest r;
        r.id = next_fire_request++;
        r.side = u.side;
        r.caller = u.id;
        r.pool = u.fs_pool;
        r.at = units[best].pos;
        r.target = best;
        r.posted = r.spotted = time_min;
        fire_requests.push_back(r);
    }
    // Guns with a mission are in the fight, even firing blind where no enemy is seen.
    for (const auto &r : fire_requests)
        if (r.gun >= 0) {
            Unit &g = units[r.gun];
            g.hot_until = std::max(g.hot_until, time_min + 2);
            g.zone = Z_HOT;
        }
    // 3. Idle guns take the pool's calls: the player's first, then the oldest, within range.
    for (auto &g : units) {
        if (!g.alive || g.removed || !unit_type_info(g.type).indirect || g.ammo <= 0 || g.moving()) continue;
        bool laid = false;
        for (const auto &r : fire_requests)
            if (r.gun == g.id) {
                laid = true;
                break;
            }
        if (laid) continue;
        FireRequest *pick = nullptr;
        for (auto &r : fire_requests) {
            if (r.gun >= 0 || r.side != g.side || r.pool != g.fs_pool || r.blind) continue;
            if (!r.player && g.roe != ROE_FREE) continue; // hold or return fire: only the player's calls
            if (hex_distance(g.pos, r.at) > weapon_range(g)) continue;
            // The player's calls first, the oldest first; then the automatic calls on the enemy
            // nearest the guns (the closest threat, as the guns chose before calls existed).
            if (!pick || (r.player && !pick->player)) {
                pick = &r;
            } else if (r.player == pick->player) {
                const bool better = r.player ? r.posted < pick->posted
                                             : hex_distance(g.pos, r.at) < hex_distance(g.pos, pick->at);
                if (better) pick = &r;
            }
        }
        if (pick) {
            pick->gun = g.id;
            g.hot_until = std::max(g.hot_until, time_min + 2);
            g.zone = Z_HOT;
            if (pick->player && g.side == SIDE_PLAYER)
                push_event(EV_ORDER, g.id, false,
                           fmt("%s takes the call for fire from %s on %s.", g.name.c_str(),
                               pick->caller >= 0 ? units[pick->caller].name.c_str() : "the fire plan", place_name(pick->at).c_str()));
        }
    }
}

// ------------------------------------------------------------------------------------
// Orders
// ------------------------------------------------------------------------------------

int World::hq_above(const Unit &u) const {
    if (u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive && groups[u.group].leader != u.id) {
        int l = groups[u.group].leader;
        if (l >= 0 && units[l].alive) return l;
    }
    // Put under another HQ in the order of battle (MRK-36); if that HQ is lost, back to the company's.
    if (u.attached_hq >= 0 && u.attached_hq < (int)units.size() && u.attached_hq != u.id) {
        const Unit &h = units[u.attached_hq];
        if (h.alive && h.type == U_HQ && h.side == u.side) return h.id;
    }
    if (u.type == U_HQ) return -1; // the company HQ answers to the client, not to an HQ on the map
    for (int id : formations[u.formation].members)
        if (units[id].alive && units[id].type == U_HQ) return id;
    return -1;
}

int World::command_zone(const Unit &hq) const {
    return hq.type == U_HQ ? HQ_COMMAND_ZONE : LEADER_COMMAND_ZONE;
}

int World::command_delay(const Unit &u) const {
    float d = u.side == SIDE_PLAYER ? 6.0f : 14.0f;
    const bool member = u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive &&
                        groups[u.group].leader != u.id;
    bool cp = u.type == U_HQ && at_command_post(u); // the HQ's own orders, at its command post
    if (u.type != U_HQ || member || hq_above(u) >= 0) { // an HQ put under another HQ is a step down too
        d += member ? 7.0f : 4.0f; // one step down the chain; a team member is one step further
        int hq = hq_above(u);
        if (hq < 0) {
            d += 25.0f; // no HQ: orders improvised
        } else {
            cp = at_command_post(units[hq]); // the mast up: its net reaches further
            const float range = radio_range(u) * (cp ? CP_RADIO_FACTOR : 1.0f);
            int dist = hex_distance(u.pos, units[hq].pos);
            if (dist > range) d += (dist * 0.5f) / 40.0f * 60.0f; // courier at 40 km/h
            else if (dist > command_zone(units[hq])) d *= 1.5f;     // outside the zone of command: relayed
        }
    }
    if (cp) d *= CP_DELAY_FACTOR; // staff, maps and wire to hand at the command post
    if (u.zone == Z_HOT && (time_min - u.last_fired < 10 || time_min - u.last_hit < 10)) d *= 1.5f;
    d *= 1.0f + (100.0f - u.readiness) / 200.0f;
    // The officer: experience speeds his orders (x1.15 green ... x0.85 veteran); a sergeant
    // standing in is slower (x1.5).
    if (u.temperament != OT_NONE) d *= (1.15f - 0.3f * u.experience / 100.0f) * (u.officer_alive ? 1.0f : 1.5f);
    return (int)std::ceil(d);
}

bool World::same_kind_order(const Unit &u, OrderKind kind, MoveMode mode) const {
    if (kind == O_MOVE) {
        // A unit on a route is carrying out its move order even while it halts at a waypoint or
        // waits for an enemy-held hex or its stand-off line to clear. Assault is its own kind.
        MoveMode cur;
        if (u.on_route()) cur = u.route[u.wp_i].mode;
        else if (u.moving() && u.order == O_MOVE) cur = u.mode;
        else return false;
        return (cur == MV_ASSAULT) == (mode == MV_ASSAULT);
    }
    return (kind == O_RETREAT || kind == O_REGROUP || kind == O_REST) && u.order == kind && u.moving();
}

int World::order_delay(const Unit &u, OrderKind kind, MoveMode mode) const {
    if (same_kind_order(u, kind, mode)) return SAME_ORDER_DELAY;
    int d = command_delay(u);
    const bool needs_move = kind == O_MOVE || kind == O_RETREAT || kind == O_REGROUP || kind == O_REST;
    if (needs_move && !u.moving()) d += START_MOVING_DELAY;
    return d;
}

namespace {
// Metres from p to the segment a-b.
double seg_dist_m(Vec2 p, Vec2 a, Vec2 b) {
    const double vx = b.x - a.x, vy = b.y - a.y, l2 = vx * vx + vy * vy;
    double t = l2 > 0 ? ((p.x - a.x) * vx + (p.y - a.y) * vy) / l2 : 0;
    t = std::max(0.0, std::min(1.0, t));
    return std::hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
}
} // namespace

bool World::is_adjustment(const Unit &u, const std::vector<Waypoint> &route) const {
    if (route.empty() || !u.alive || u.mounting || u.order == O_RETREAT) return false;
    // The route being followed now: from where the unit is, through the waypoints ahead. A unit
    // without one has only its position (adjust position). Regrouping or resting moves are
    // standing procedures, not routes: anything else for them is a new order.
    std::vector<Waypoint> old;
    if (u.on_route()) old.assign(u.route.begin() + u.wp_i, u.route.end());
    else if (u.moving()) return false;
    std::vector<Vec2> line{hex_center(u.pos)};
    for (const auto &w : old) line.push_back(hex_center(w.at));
    const HexCoord old_final = old.empty() ? u.pos : old.back().at;
    auto old_wp = [&](HexCoord h) -> const Waypoint * {
        for (const auto &w : old)
            if (w.at == h) return &w;
        return nullptr;
    };
    for (const auto &w : route) {
        const Waypoint *o = old_wp(w.at);
        if (w.mode == MV_ASSAULT && !(o && o->mode == MV_ASSAULT)) return false; // a change to Assault
        if (o) continue;                                                         // unchanged waypoint
        const Vec2 p = hex_center(w.at);
        double best = 1e18;
        if (line.size() == 1) best = std::hypot(p.x - line[0].x, p.y - line[0].y);
        for (size_t i = 1; i < line.size(); ++i) best = std::min(best, seg_dist_m(p, line[i - 1], line[i]));
        if (best > ADJUST_RADIUS_M) return false;
    }
    const Vec2 a = hex_center(old_final), b = hex_center(route.back().at);
    return std::hypot(a.x - b.x, a.y - b.y) <= ADJUST_RADIUS_M;
}

static bool valid_route(const Map &map, const std::vector<Waypoint> &route) {
    if (route.empty() || (int)route.size() > MAX_WAYPOINTS) return false;
    for (const auto &w : route) {
        if (!map.in_bounds(w.at) || map.at(w.at).terrain == T_WATER) return false;
        if (w.mode > MV_ASSAULT || w.halt_min < 0 || w.halt_min > MAX_WAYPOINT_HALT) return false;
        if (w.shape < -1 || w.shape >= FS_COUNT) return false;
    }
    return true;
}

int World::route_delay(int unit_id, const std::vector<Waypoint> &route, bool *adjust) const {
    if (adjust) *adjust = false;
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive || !orderable(units[unit_id])) return -1;
    if (!valid_route(map, route)) return -1;
    const Unit &u = units[unit_id];
    const bool adj = is_adjustment(u, route);
    if (adjust) *adjust = adj;
    // Move to Move: a unit already on its move order takes any change in 2 minutes.
    if (same_kind_order(u, O_MOVE, route.front().mode)) return SAME_ORDER_DELAY;
    const int start = u.moving() ? 0 : START_MOVING_DELAY;
    const int base = command_delay(u);
    if (!adj) return base + start;
    const int streak = time_min - u.last_adjust_at <= ADJUST_WINDOW ? u.adjust_streak + 1 : 1;
    const float f = streak == 1 ? ADJUST_FACTOR : streak == 2 ? ADJUST_FACTOR_2 : 1.0f;
    return std::max(ADJUST_MIN_DELAY, (int)std::ceil(base * f)) + start;
}

int World::order_route(int unit_id, const std::vector<Waypoint> &route, bool *adjust) {
    bool adj = false;
    const int delay = route_delay(unit_id, route, &adj);
    if (adjust) *adjust = adj;
    if (delay < 0) return -1;
    Unit &u = units[unit_id];
    if (same_kind_order(u, O_MOVE, route.front().mode)) {
        // Move to Move costs 2 minutes whatever the change, so it leaves the edit streak alone.
    } else if (adj) {
        u.adjust_streak = time_min - u.last_adjust_at <= ADJUST_WINDOW ? u.adjust_streak + 1 : 1;
        u.last_adjust_at = time_min;
    } else {
        u.adjust_streak = 0;
    }
    u.pending = {true, O_MOVE, route.back().at, time_min, time_min + delay, route.front().mode};
    u.pending.route = route;
    u.pending.adjust = adj;
    return delay;
}

int World::order_move(int unit_id, HexCoord target, MoveMode mode) {
    Waypoint w;
    w.at = target;
    w.mode = mode;
    return order_route(unit_id, {w});
}

int World::order_fall_back(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive || !orderable(units[unit_id])) return -1;
    Unit &u = units[unit_id];
    int delay = order_delay(u, O_RETREAT);
    u.pending = {true, O_RETREAT, u.pos, time_min, time_min + delay, MV_HASTY};
    return delay;
}

int World::order_regroup(int unit_id, bool rest) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive || !orderable(units[unit_id])) return -1;
    Unit &u = units[unit_id];
    int delay = order_delay(u, rest ? O_REST : O_REGROUP);
    u.pending = {true, rest ? O_REST : O_REGROUP, u.pos, time_min, time_min + delay, MV_HASTY};
    return delay;
}

bool World::can_dismount(const Unit &u) const {
    if (!u.alive || u.dismounts < 0) return false;
    const Unit &d = units[u.dismounts];
    return d.embarked && d.elements > 0;
}

bool World::can_mount(const Unit &u) const {
    if (!u.alive) return false;
    const Unit *c = nullptr, *d = nullptr;
    if (u.dismounts >= 0) {
        c = &u;
        d = &units[u.dismounts];
    } else if (u.carrier >= 0) {
        c = &units[u.carrier];
        d = &u;
    } else {
        return false;
    }
    // Squads can crowd into the vehicles left, up to two squads a vehicle.
    return c->alive && d->alive && !d->embarked && d->elements <= 2 * c->elements;
}

int World::order_dismount(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !can_dismount(units[unit_id])) return -1;
    Unit &u = units[unit_id];
    int delay = command_delay(u);
    u.pending = {true, O_DISMOUNT, u.pos, time_min, time_min + delay, u.mode};
    return delay;
}

int World::order_mount(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !can_mount(units[unit_id])) return -1;
    Unit &u = units[unit_id];
    int delay = command_delay(u);
    u.pending = {true, O_MOUNT, u.pos, time_min, time_min + delay, MV_HASTY};
    return delay;
}

// Each APC/IFV platoon gets its squad unit, embarked. Called once the scenario is spawned, so
// every other unit keeps its id.
void World::add_dismounts(int cid) {
    const Unit c = units[cid];
    const CarrierInfo *ci = carrier_info(c.equipment);
    Unit d;
    d.id = (int)units.size();
    d.side = c.side;
    d.type = U_INFANTRY;
    d.name = c.name + " Dismounts";
    d.squad_men = ci ? ci->men : 8;
    d.equipment = fmt("%d squads of %d men (%s)", c.elements_max, d.squad_men, ci ? ci->key : "APC infantry");
    d.formation = c.formation;
    d.slot = c.slot;
    d.pos = d.prev_pos = d.dest = c.pos;
    for (auto &p : d.last_seen_pos) p = c.pos;
    d.morale = c.morale;
    d.elements_max = d.elements = c.elements_max;
    d.ai_next = c.ai_next;
    d.carrier = cid;
    d.embarked = true;
    d.alive = false;
    if (c.temperament != OT_NONE) assign_officer(d); // a sergeant leads the squads on foot
    formations[c.formation].members.push_back(d.id);
    units.push_back(d);
    units[cid].dismounts = d.id;
}

void World::bucket_insert(const Unit &u) {
    if (buckets_.empty()) return;
    auto &b = buckets_[(size_t)(u.pos.row / BUCKET) * bucket_cols_ + u.pos.col / BUCKET];
    if (std::find(b.begin(), b.end(), u.id) == b.end()) b.push_back(u.id);
}

// Drops the unit's route: a new order, falling back, a drill or a team move replaces it.
static void clear_route(Unit &u) {
    u.route.clear();
    u.wp_i = 0;
    u.wp_halt_until = -1;
    u.leg_due = false;
    u.route_pause = RP_NONE;
}

static void halt(Unit &u) {
    clear_route(u);
    u.path.clear();
    u.path_i = 0;
    u.progress = 0;
    u.order = O_HOLD;
    u.dest = u.pos;
}

// The vehicles halt and the squads get out into the same hex; they can fight after the drill.
void World::dismount_now(Unit &c) {
    if (!can_dismount(c)) return;
    halt(c);
    Unit &d = units[c.dismounts];
    d.alive = true;
    d.embarked = false;
    d.mounting = false;
    d.mount_at = -1;
    d.pos = d.prev_pos = d.dest = c.pos;
    halt(d);
    d.pending.active = false;
    d.pending_stance.active = false;
    d.mode = MV_HASTY;
    d.roe = c.roe;
    d.brk = c.brk;
    d.standoff = c.standoff;
    d.resting = false;
    d.group = -1;
    d.follow = false;
    d.zone = c.zone;
    d.hot_until = c.hot_until;
    d.morale = c.morale; // they rode through the same fight
    d.readiness = c.readiness;
    d.strength = 100.0f * d.elements / d.elements_max;
    d.acquired = -1;
    d.fire_cooldown = DISMOUNT_MIN;
    d.last_hit = -1000;
    d.last_targeted = c.last_targeted;
    for (int s = 0; s < SIDE_COUNT; ++s) {
        d.seen_until[s] = c.seen_until[s];
        d.last_seen[s] = c.last_seen[s];
        d.last_seen_pos[s] = c.last_seen_pos[s];
    }
    bucket_insert(d);
    if (c.side == SIDE_PLAYER)
        push_event(EV_ORDER, d.id, false,
                   fmt("%s dismount %s: %d squad%s on foot.", c.name.c_str(), place_name(c.pos).c_str(), d.elements,
                       d.elements == 1 ? "" : "s"));
}

// The vehicles halt and wait; the squads walk to them (see update_mounting).
void World::start_mount(Unit &u) {
    if (!can_mount(u)) {
        if (u.side == SIDE_PLAYER)
            push_event(EV_INFO, u.id, false, fmt("%s can't mount up: not enough vehicles left.", u.name.c_str()));
        return;
    }
    Unit &c = u.dismounts >= 0 ? u : units[u.carrier];
    Unit &d = u.dismounts >= 0 ? units[u.dismounts] : u;
    detach(c.id);
    halt(c);
    d.mounting = true;
    d.mount_at = -1;
    if (d.pos != c.pos) {
        d.mode = MV_HASTY;
        start_path(d, c.pos, O_MOVE, false);
        if (!d.moving()) {
            d.mounting = false;
            if (d.side == SIDE_PLAYER)
                push_event(EV_INFO, d.id, false, fmt("%s: no route back to %s.", d.name.c_str(), c.name.c_str()));
            return;
        }
    }
    if (u.side == SIDE_PLAYER)
        push_event(EV_ORDER, d.id, false,
                   fmt("%s mounting up: %s halts and waits, %.1f km away.", d.name.c_str(), c.name.c_str(),
                       hex_distance(d.pos, c.pos) * 0.5));
}

void World::update_mounting() {
    for (auto &d : units) {
        if (!d.alive || !d.mounting) continue;
        Unit &c = units[d.carrier];
        if (!c.alive) {
            d.mounting = false;
            d.mount_at = -1;
            if (d.side == SIDE_PLAYER)
                push_event(EV_INFO, d.id, false, fmt("%s: the vehicles are gone, staying on foot.", d.name.c_str()));
            continue;
        }
        if (d.pos == c.pos) {
            if (d.moving()) halt(d);
            if (c.moving()) {
                d.mount_at = -1; // the vehicles drove off: wait for them to stop
                continue;
            }
            if (d.mount_at < 0) {
                d.mount_at = time_min + MOUNT_MIN;
            } else if (time_min >= d.mount_at) {
                if (d.elements > 2 * c.elements) { // vehicles lost on the way back
                    d.mounting = false;
                    d.mount_at = -1;
                    continue;
                }
                d.alive = false;
                d.embarked = true;
                d.mounting = false;
                d.mount_at = -1;
                d.pending.active = false;
                d.pending_stance.active = false;
                d.acquired = -1;
                halt(d);
                if (d.side == SIDE_PLAYER)
                    push_event(EV_ORDER, c.id, false,
                               fmt("%s mounted up: %d squad%s aboard.", c.name.c_str(), d.elements,
                                   d.elements == 1 ? "" : "s"));
            }
            continue;
        }
        d.mount_at = -1;
        // Follow the vehicles if they moved.
        if ((!d.moving() || hex_distance(d.dest, c.pos) >= 2) && paths_this_tick_ < MAX_PATHS_PER_TICK) {
            start_path(d, c.pos, O_MOVE, false);
            if (!d.moving() && d.pos != c.pos) {
                d.mounting = false;
                if (d.side == SIDE_PLAYER)
                    push_event(EV_INFO, d.id, false, fmt("%s: no route back to %s.", d.name.c_str(), c.name.c_str()));
            }
        }
    }
}

int World::set_stance(int unit_id, int roe, int brk) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive || units[unit_id].militia) return -1;
    Unit &u = units[unit_id];
    int delay = command_delay(u);
    // -1 keeps the current (or already ordered) value, so ROE and break-contact can be set separately.
    uint8_t cur_roe = u.pending_stance.active ? u.pending_stance.roe : u.roe;
    uint8_t cur_brk = u.pending_stance.active ? u.pending_stance.brk : u.brk;
    if (!u.pending_stance.active) u.pending_stance.standoff = u.standoff;
    u.pending_stance.roe = (uint8_t)(roe < 0 ? cur_roe : std::min(roe, 2));
    u.pending_stance.brk = (uint8_t)(brk < 0 ? cur_brk : std::min(brk, 2));
    u.pending_stance.active = true;
    u.pending_stance.activates_at = time_min + delay;
    return delay;
}

int World::set_standoff(int unit_id, int standoff) {
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive || units[unit_id].militia) return -1;
    Unit &u = units[unit_id];
    int delay = command_delay(u);
    if (!u.pending_stance.active) {
        u.pending_stance.roe = u.roe;
        u.pending_stance.brk = u.brk;
    }
    u.pending_stance.standoff = (uint8_t)(standoff == STANDOFF_DEFAULT || standoff == STANDOFF_WEAPONS
                                              ? standoff
                                              : std::max(0, std::min(standoff, 20)));
    u.pending_stance.active = true;
    u.pending_stance.activates_at = time_min + delay;
    return delay;
}

int World::standoff_hexes(const Unit &u) const {
    uint8_t v = u.standoff == STANDOFF_DEFAULT ? (u.side == SIDE_PLAYER ? default_standoff : 0) : u.standoff;
    if (v == STANDOFF_DEFAULT) v = 0;
    if (v == STANDOFF_WEAPONS) return weapon_range(u);
    return v;
}

// Stand-off (a standing order, so no command delay): a unit set to keep its distance halts
// before it closes inside that range of a known enemy, and pulls back out to it when an enemy
// comes closer. An assault ignores it; team members go by their leader's.
void World::update_standoff() {
    for (auto &u : units) {
        if (!u.alive || u.order == O_RETREAT || u.mode == MV_ASSAULT || u.mounting) continue;
        if (u.follow && u.group >= 0) continue;
        const int S = standoff_hexes(u);
        if (S <= 0) continue;
        // Nearest enemy this side knows about (seen now, or seen in the last 10 minutes).
        HexCoord bpos;
        int bd = 0;
        const int best = standoff_threat(u, S, &bpos, &bd);
        if (best < 0) continue;
        // Moving in: stop at the stand-off line.
        if (u.moving() && u.order == O_MOVE) {
            HexCoord next = map.coord_of(u.path[u.path_i]);
            if (hex_distance(next, bpos) < S && hex_distance(next, bpos) < bd) {
                u.path.clear();
                u.path_i = 0;
                u.progress = 0;
                u.order = O_HOLD;
                u.dest = u.pos;
                pause_route(u, RP_STANDOFF, bpos); // picks the route up once it is clear
                if (u.side == SIDE_PLAYER)
                    push_event(EV_INFO, u.id, false,
                               fmt("%s halts at its %.1f km stand-off from a %s %s.", u.name.c_str(), S * 0.5,
                                   side_word(units[best].side), unit_type_info(units[best].type).name));
            }
            continue;
        }
        // Enemy inside the stand-off: pull back out to it (checked every 5 minutes).
        if (bd >= S || u.moving() || time_min < u.standoff_next) continue;
        u.standoff_next = time_min + 5;
        Vec2 a = hex_center(u.pos), b = hex_center(bpos);
        double dx = a.x - b.x, dy = a.y - b.y, l = std::max(1.0, std::hypot(dx, dy));
        double back_m = (S - bd + 1) * 500.0;
        HexCoord t = world_to_hex(a.x + dx / l * back_m, a.y + dy / l * back_m);
        if (!map.in_bounds(t) || map.at(t).terrain == T_WATER || !reachable(u.pos, t)) continue;
        MoveMode keep = u.mode;
        u.mode = MV_HASTY;
        start_path(u, t, O_MOVE, false);
        if (!u.moving()) {
            u.mode = keep;
            continue;
        }
        if (u.side == SIDE_PLAYER)
            push_event(EV_INFO, u.id, false,
                       fmt("%s pulls back to keep %.1f km from a %s %s.", u.name.c_str(), S * 0.5,
                           side_word(units[best].side), unit_type_info(units[best].type).name));
    }
}

HexCoord World::regroup_point(const Unit &u) const {
    static const int ring[12][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {-1, 1},
                                    {1, -1}, {-1, -1}, {2, 0}, {-2, 0}, {0, 2}, {0, -2}};
    // On the HQ, or on whoever has taken over from it.
    int hq = acting_hq(u.formation);
    if (hq < 0 || hq == u.id) return u.pos;
    HexCoord base = units[hq].pos;
    // Where the HQ is heading counts, so the company gathers where the HQ will be.
    if (units[hq].moving()) base = units[hq].dest;
    const int *o = ring[u.slot % 12];
    HexCoord t{base.col + o[0], base.row + o[1]};
    if (!map.in_bounds(t) || map.at(t).terrain == T_WATER) t = base;
    return t;
}

HexCoord World::fall_back_point(const Unit &u) const {
    int nearest = -1, nd = 1 << 30;
    for_units_near(u.pos, 24, [&](const Unit &o) {
        if (o.side == u.side || !o.alive || time_min - o.last_seen[u.side] > 60) return;
        int d = hex_distance(u.pos, o.last_seen_pos[u.side]);
        if (d < nd) {
            nd = d;
            nearest = o.id;
        }
    });
    if (nearest < 0) return regroup_point(u);
    Vec2 a = hex_center(u.pos), b = hex_center(units[nearest].last_seen_pos[u.side]);
    double dx = a.x - b.x, dy = a.y - b.y, l = std::max(1.0, std::hypot(dx, dy));
    HexCoord t = world_to_hex(a.x + dx / l * 6000.0, a.y + dy / l * 6000.0);
    if (!map.in_bounds(t) || map.at(t).terrain == T_WATER) return regroup_point(u);
    return t;
}

int World::order_hold(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size()) return -1;
    Unit &u = units[unit_id];
    if (!u.alive || !orderable(u)) return -1;
    int delay = command_delay(u);
    u.pending = {true, O_HOLD, u.pos, time_min, time_min + delay};
    return delay;
}

// A team member that left the formation on its own orders is told to take its place again.
// The order travels like any other; once it arrives the member keeps station on the leader.
int World::order_rejoin(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size()) return -1;
    Unit &u = units[unit_id];
    if (!u.alive || !orderable(u)) return -1;
    if (u.group < 0 || u.group >= (int)groups.size() || !groups[u.group].alive || groups[u.group].leader == unit_id) return -1;
    if (u.follow && !u.pending.active) return -1; // already in formation
    int delay = command_delay(u);
    u.pending = {true, O_REJOIN, u.pos, time_min, time_min + delay};
    return delay;
}

// Minutes for the rest of the unit's present leg.
// What the unit expects the rest of its leg to take: on the ground its side knows (MRK-33).
static float leg_cost(const World &w, const Unit &u) {
    float cost = 0;
    int from = w.map.index(u.pos);
    for (size_t i = u.path_i; i < u.path.size(); ++i) {
        cost += std::max(0.0f, w.expected_cost(u, from, u.path[i]));
        from = u.path[i];
    }
    return cost;
}

float World::plan_leg(int unit_id, HexCoord from, HexCoord to, MoveMode mode, std::vector<int> &path) {
    path.clear();
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive) return -1;
    if (!map.in_bounds(from) || !map.in_bounds(to) || map.at(to).terrain == T_WATER) return -1;
    if (from == to) return 0;
    // A scratch copy of the unit at `from`: start_path's rules, without touching the real one
    // or the path budget.
    Unit t = units[unit_id];
    t.pos = from;
    t.mode = mode;
    clear_route(t);
    const int saved = paths_this_tick_;
    start_path(t, to, O_MOVE, false);
    paths_this_tick_ = saved;
    if (!t.moving()) return -1;
    path = t.path;
    return leg_cost(*this, t);
}

void World::start_path(Unit &u, HexCoord target, OrderKind kind, bool announce) {
    u.path.clear();
    u.path_i = 0;
    u.progress = 0;
    u.order = kind;
    if (kind == O_HOLD || target == u.pos) {
        u.order = O_HOLD;
        u.dest = u.pos;
        return;
    }
    const auto &ti = unit_type_info(u.type);
    // The cheapest step is a main road. On foot a gentle descent (Tobler) can be up to 16%
    // cheaper still (slope_factor_min); the search's 1.3 weight already gives up exact
    // optimality, and scaling the heuristic down for it doubled foot search times for routes
    // 0.15% shorter (MRK-04), so it is left out.
    float min_step = kRoadCost[ti.mobility] * 0.8f * (u.mode == MV_ROAD ? 0.85f : 1.0f);
    if (!reachable(u.pos, target)) {
        u.order = O_HOLD;
        u.dest = u.pos;
        if (announce)
            push_event(EV_INFO, u.id, false, fmt("%s: no route to the objective (across water).", u.name.c_str()));
        return;
    }
    // Hexes held by enemies this side knows about are closed to anything but an assault. The
    // destination stays open so an order onto an enemy brings the unit up to it (it then halts
    // in the hex before, see update_movement).
    std::vector<int> closed;
    if (u.mode != MV_ASSAULT) {
        const int tgt_idx = map.index(target);
        for (const auto &o : units) {
            if (!o.alive || o.side == u.side) continue;
            HexCoord at;
            if (seen_by(o, u.side)) at = o.pos;
            else if (time_min - o.last_seen[u.side] <= 30) at = o.last_seen_pos[u.side];
            else continue;
            if (!map.in_bounds(at) || hex_distance(at, u.pos) > 400) continue;
            int idx = map.index(at);
            if (idx != tgt_idx) closed.push_back(idx);
        }
    }
    PathResult pr = pathfinder().find(
        u.pos, target,
        [&](int a, int b) {
            for (int c : closed)
                if (c == b) return -1.0f;
            return move_cost(u, a, b, true);
        },
        min_step, u.path, 400000, 1.3f);
    ++paths_this_tick_;
    if (!pr.found || u.path.empty()) {
        u.order = O_HOLD;
        u.dest = u.pos;
        if (announce) push_event(EV_INFO, u.id, false, fmt("%s: no route to the objective.", u.name.c_str()));
        return;
    }
    u.dest = target;
    deploy_if_off_road(u);
    u.step_cost = move_cost(u, map.index(u.pos), u.path[0]);
    // The leg as planned, on what the side knows: surprises on the way count against it (MRK-33).
    u.surprise_min = 0;
    u.leg_plan_min = 0;
    if (terrain_intel) {
        int from = map.index(u.pos);
        for (int idx : u.path) {
            u.leg_plan_min += std::max(0.0f, expected_cost(u, from, idx));
            from = idx;
        }
    }
    if (!replanning_) {
        u.leg_start = time_min;
        u.leg_orig_min = u.leg_plan_min;
        u.leg_reported = false;
    }
    if (announce) {
        float cost = std::max(0.0f, expected_cost(u, map.index(u.pos), u.path[0])); // what the side knows (MRK-33)
        for (size_t i = 1; i < u.path.size(); ++i) cost += std::max(0.0f, expected_cost(u, u.path[i - 1], u.path[i]));
        int mins = (int)cost;
        push_event(EV_ORDER, u.id, false,
                   fmt("%s moving: %.0f km, about %dh%02d.", u.name.c_str(), u.path.size() * 0.5, mins / 60, mins % 60));
    }
}

void World::update_orders() {
    for (auto &u : units) {
        if (!u.alive) continue;
        if (u.pending_stance.active && time_min >= u.pending_stance.activates_at) {
            u.pending_stance.active = false;
            u.roe = u.pending_stance.roe;
            u.brk = u.pending_stance.brk;
            u.standoff = u.pending_stance.standoff;
        }
        if (!u.pending.active || time_min < u.pending.activates_at) continue;
        if (paths_this_tick_ >= MAX_PATHS_PER_TICK) continue; // spread heavy route-finding over ticks
        u.pending.active = false;
        OrderKind kind = u.pending.kind;
        u.insist = u.pending.insist; // a new order is carried out as given only if insisted on
        u.pending.insist = false;
        u.gone_to_ground = false;
        // A team member's own order detaches it from the formation when the order arrives, not
        // when it is given, so it keeps station until then (MRK-22). Rejoin puts it back.
        const bool member = u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive &&
                            groups[u.group].leader != u.id;
        if (kind == O_REJOIN) {
            if (member) {
                u.follow = true;
                u.formation_wait = false;
                clear_route(u); // its own route ends: the team moves it again
                groups[u.group].has_dest = false; // take up the slot again
                if (u.side == SIDE_PLAYER)
                    push_event(EV_ORDER, u.id, false, fmt("%s rejoins %s.", u.name.c_str(), groups[u.group].name.c_str()));
            }
            continue;
        }
        if (member) detach(u.id);
        if (kind == O_DISMOUNT) {
            dismount_now(u);
            continue;
        }
        u.mounting = false; // any new order for squads walking back cancels it (O_MOUNT sets it again)
        u.mount_at = -1;
        if (kind == O_MOUNT) {
            start_mount(u);
            continue;
        }
        u.mode = u.pending.mode;
        u.resting = false;
        if (kind == O_MOVE) {
            // A route: the unit drops whatever it was doing and starts the first leg. An
            // adjustment re-plans from where the unit is, keeping its progress into the next hex.
            const bool adjusted = u.pending.adjust;
            const bool was_moving = u.moving();
            const int old_next = was_moving ? u.path[u.path_i] : -1;
            const float old_progress = u.progress;
            std::vector<Waypoint> route = std::move(u.pending.route);
            if (route.empty()) {
                Waypoint w;
                w.at = u.pending.target;
                w.mode = u.pending.mode;
                route.push_back(w);
            }
            u.pending.route.clear();
            clear_route(u);
            u.route = std::move(route);
            start_leg(u, u.side == SIDE_PLAYER);
            if (adjusted && was_moving && u.moving() && u.path[u.path_i] == old_next) u.progress = old_progress;
            if (adjusted && u.side == SIDE_PLAYER && u.on_route())
                push_event(EV_ORDER, u.id, false, fmt("%s adjusts its route.", u.name.c_str()));
            continue;
        }
        clear_route(u);
        HexCoord target = u.pending.target;
        if (kind == O_REGROUP || kind == O_REST) target = regroup_point(u);
        else if (kind == O_RETREAT) target = fall_back_point(u);
        start_path(u, target, kind == O_REGROUP || kind == O_REST ? O_MOVE : kind, u.side == SIDE_PLAYER);
        if (kind == O_REGROUP || kind == O_REST) {
            if (u.moving()) u.order = kind;
            u.resting = kind == O_REST;
        }
    }
}

// ------------------------------------------------------------------------------------
// Routes (MRK-20)
// ------------------------------------------------------------------------------------

void World::start_leg(Unit &u, bool announce) {
    u.leg_due = false;
    u.wp_halt_until = -1;
    if (!u.on_route()) return;
    const Waypoint &w = u.route[u.wp_i];
    u.mode = w.mode;
    // A team leader sets the team's formation for this leg (column on the road, line on the approach).
    if (w.shape >= 0 && u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive &&
        groups[u.group].leader == u.id && groups[u.group].shape != w.shape)
        set_group_shape(u.group, w.shape, -1);
    const bool single = u.route.size() == 1;
    start_path(u, w.at, O_MOVE, announce && single); // a plain move reports as before
    if (u.pos == w.at) return;                       // already there: update_routes moves on
    if (!u.moving()) {
        if (u.side == SIDE_PLAYER && !single)
            push_event(EV_INFO, u.id, false,
                       fmt("%s: no route to waypoint %d. It halts.", u.name.c_str(), u.wp_i + 1));
        clear_route(u);
        return;
    }
    if (announce && !single) {
        const int mins = (int)leg_cost(*this, u);
        push_event(EV_ORDER, u.id, false,
                   fmt("%s moving: waypoint %d of %d, %.0f km, about %dh%02d.", u.name.c_str(), u.wp_i + 1,
                       (int)u.route.size(), u.path.size() * 0.5, mins / 60, mins % 60));
    }
}

void World::pause_route(Unit &u, uint8_t why, HexCoord blocked) {
    if (!u.on_route()) return;
    u.route_pause = why;
    u.blocked_hex = blocked;
    u.leg_due = false;
    u.route_check = time_min + 1;
}

// The nearest enemy this unit's side knows about (seen now or in the last 10 minutes) within
// its stand-off plus 8 hexes; -1 none. The stand-off rules work from it.
int World::standoff_threat(const Unit &u, int S, HexCoord *at, int *dist) const {
    int best = -1, bd = 1 << 30;
    HexCoord bpos;
    for_units_near(u.pos, S + 8, [&](const Unit &o) {
        if (!o.alive || o.side == u.side) return;
        HexCoord p;
        if (seen_by(o, u.side)) p = o.pos;
        else if (time_min - o.last_seen[u.side] <= 10) p = o.last_seen_pos[u.side];
        else return;
        int d = hex_distance(u.pos, p);
        if (d < bd) {
            bd = d;
            best = o.id;
            bpos = p;
        }
    });
    if (at) *at = bpos;
    if (dist) *dist = bd;
    return best;
}

// Would the next step of the unit's path take it inside its stand-off?
bool World::standoff_blocks(const Unit &u) const {
    if (!u.moving() || u.mode == MV_ASSAULT || u.order != O_MOVE) return false;
    const int S = standoff_hexes(u);
    if (S <= 0) return false;
    HexCoord bpos;
    int bd = 0;
    if (standoff_threat(u, S, &bpos, &bd) < 0) return false;
    const HexCoord next = map.coord_of(u.path[u.path_i]);
    return hex_distance(next, bpos) < S && hex_distance(next, bpos) < bd;
}

void World::update_routes() {
    for (auto &u : units) {
        if (!u.alive || !u.on_route()) continue;
        if (u.moving() || u.order == O_RETREAT) continue;
        if (u.route_pause != RP_NONE) {
            // Halted by an enemy-held hex or at the stand-off line: pick the route up again once
            // that is clear (decided 2026-11-09). Checked every 2 minutes.
            if (time_min < u.route_check || paths_this_tick_ >= MAX_PATHS_PER_TICK) continue;
            u.route_check = time_min + 2;
            if (u.route_pause == RP_ENEMY_HEX && map.in_bounds(u.blocked_hex)) {
                bool held = false;
                for_units_near(u.blocked_hex, 1, [&](const Unit &o) {
                    if (o.alive && o.side != u.side && o.pos == u.blocked_hex) held = true;
                });
                if (held) continue;
            }
            const bool officer_halt = u.route_pause == RP_OFFICER;
            if (officer_halt && !u.insist) {
                // The officer who stopped short goes on by himself once the known fire ahead has
                // eased below what he would stop for.
                const int tmp = effective_temperament(u);
                if (tmp != OT_NONE && map.in_bounds(u.blocked_hex) &&
                    danger_ratio(u, u.blocked_hex) > officer_halt_ratio(u, tmp, u.route[u.wp_i].mode))
                    continue;
            }
            const uint8_t why = u.route_pause;
            const HexCoord blocked = u.blocked_hex;
            u.route_pause = RP_NONE;
            start_leg(u, false);
            if (standoff_blocks(u)) { // still inside the stand-off going this way: wait
                u.path.clear();
                u.path_i = 0;
                u.progress = 0;
                u.order = O_HOLD;
                u.dest = u.pos;
                pause_route(u, why, blocked);
                u.route_check = time_min + 2;
                continue;
            }
            if (u.on_route() && u.side == SIDE_PLAYER) {
                if (officer_halt && !u.insist)
                    push_event(EV_INFO, u.id, false,
                               fmt("%s: the fire ahead has eased, %s goes on.", u.officer.c_str(), u.name.c_str()));
                else if (!officer_halt)
                    push_event(EV_INFO, u.id, false, fmt("%s resumes its route.", u.name.c_str()));
            }
            continue;
        }
        if (u.leg_due) {
            if (time_min < u.wp_halt_until || paths_this_tick_ >= MAX_PATHS_PER_TICK) continue;
            start_leg(u, false);
            continue;
        }
        if (u.pos == u.route[u.wp_i].at) {
            // At the waypoint: halt the set time there, then on to the next one.
            const int halt_for = u.route[u.wp_i].halt_min;
            ++u.wp_i;
            if (!u.on_route()) {
                clear_route(u);
                continue;
            }
            u.leg_due = true;
            u.wp_halt_until = time_min - 1 + halt_for; // it arrived during the last tick
            if (halt_for > 0 && u.side == SIDE_PLAYER)
                push_event(EV_INFO, u.id, false,
                           fmt("%s halts %d min at waypoint %d.", u.name.c_str(), halt_for, u.wp_i));
            if (time_min >= u.wp_halt_until && paths_this_tick_ < MAX_PATHS_PER_TICK) start_leg(u, false);
            continue;
        }
        // Stopped short for another reason (the path ran into ground it can't cross): the unit
        // halts there, as a plain move always has.
        clear_route(u);
    }
}

// ------------------------------------------------------------------------------------
// Tick
// ------------------------------------------------------------------------------------

int World::advance(int ticks, double budget_ms) {
    auto t0 = std::chrono::steady_clock::now();
    int done = 0;
    for (; done < ticks; ++done) {
        alert_ = false;
        tick();
        if (alert_) {
            ++done;
            break;
        }
        if ((done & 3) == 3) {
            double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
            if (ms > budget_ms) {
                ++done;
                break;
            }
        }
    }
    return done;
}

void World::tick() {
    auto t0 = std::chrono::steady_clock::now();
    los_checks_ = 0;
    paths_this_tick_ = 0;
    if (!clock_started_ && diary.empty() && !formations.empty()) write_diary_opening(); // as the clock first moves
    ++time_min;
    clock_started_ = true;

    if (time_min - danger_built_ >= 5) rebuild_danger(); // what the officers know of enemy fire
    update_orders();
    update_routes();
    update_groups();
    update_movement();
    update_mounting();
    update_convoys();
    update_civilians();
    if (time_min % 5 == 0) {
        rebuild_buckets();
        update_zones();
    }
    update_spotting(time_min % 5 == 0);
    update_fire_requests();
    update_combat();
    update_suppression();
    update_morale_and_sop();
    update_standoff();
    if (hostile_ai) update_ai();
    if (time_min % 60 == 0) update_logistics();
    if (terrain_intel && time_min % SURVEY_PASS_MIN == 0) update_intel(); // MRK-33
    if (time_min % 5 == 0) update_seat();
    update_influence();
    if (time_min % 1440 == 6 * 60) write_diary_day();
    if (time_min % 5 == 0 && !sandbox) check_outcome();

    double us = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count();
    stats_.avg_tick_us = stats_.ticks == 0 ? us : stats_.avg_tick_us * 0.98 + us * 0.02;
    stats_.max_tick_us = std::max(stats_.max_tick_us * 0.999, us);
    stats_.los_checks_last_tick = los_checks_;
    stats_.paths_last_tick = paths_this_tick_;
    ++stats_.ticks;
}

// ------------------------------------------------------------------------------------
// Teams and formations
// ------------------------------------------------------------------------------------

int World::create_group(const std::vector<int> &ids, int leader) {
    if (ids.empty() || std::find(ids.begin(), ids.end(), leader) == ids.end()) return -1;
    for (int id : ids) {
        if (id < 0 || id >= (int)units.size() || !units[id].alive || !orderable(units[id])) return -1;
        if (units[id].side != units[leader].side || units[id].formation != units[leader].formation) return -1;
    }
    // Units leave any team they were in; a team losing its leader this way is disbanded.
    for (int id : ids) leave_team(id);
    int gid = -1;
    for (int i = 0; i < (int)groups.size(); ++i)
        if (!groups[i].alive) {
            gid = i;
            break;
        }
    if (gid < 0) {
        gid = (int)groups.size();
        groups.emplace_back();
    }
    bool used[8] = {};
    for (const auto &g : groups)
        if (g.alive) used[g.color % 8] = true;
    int color = 0;
    while (color < 7 && used[color]) ++color;
    Group g;
    g.alive = true;
    g.side = units[leader].side;
    g.formation = units[leader].formation;
    g.leader = leader;
    g.color = (uint8_t)color;
    g.name = std::string("Team ") + (char)('A' + color);
    Vec2 lc = hex_center(units[leader].pos);
    for (int id : ids) {
        units[id].group = gid;
        units[id].formation_wait = false;
        if (id == leader) {
            units[id].follow = false;
            continue;
        }
        units[id].follow = true;
        g.members.push_back(id);
        Vec2 mc = hex_center(units[id].pos);
        g.keep_dx.push_back((float)(mc.x - lc.x));
        g.keep_dy.push_back((float)(mc.y - lc.y));
    }
    groups[gid] = g;
    break_command_cycles();
    return gid;
}

void World::leave_team(int id) {
    if (id < 0 || id >= (int)units.size()) return;
    int og = units[id].group;
    if (og < 0 || og >= (int)groups.size() || !groups[og].alive) return;
    Group &o = groups[og];
    if (o.leader == id) {
        disband_group(og);
        return;
    }
    for (size_t k = 0; k < o.members.size(); ++k) {
        if (o.members[k] != id) continue;
        o.members.erase(o.members.begin() + k);
        o.keep_dx.erase(o.keep_dx.begin() + k);
        o.keep_dy.erase(o.keep_dy.begin() + k);
        break;
    }
    units[id].group = -1;
    units[id].follow = false;
    units[id].formation_wait = false;
    if (o.members.empty()) disband_group(og);
}

bool World::is_above(int above, int id) const {
    if (above < 0 || id < 0 || id >= (int)units.size()) return false;
    int at = id;
    for (int steps = 0; steps < 64; ++steps) {
        at = hq_above(units[at]);
        if (at < 0) return false;
        if (at == above) return true;
    }
    return false;
}

void World::break_command_cycles() {
    for (auto &u : units) {
        if (u.attached_hq < 0) continue;
        int at = u.id;
        for (int steps = 0; steps < 64; ++steps) {
            at = hq_above(units[at]);
            if (at < 0) break;
            if (at == u.id) {
                u.attached_hq = -1; // this link closed a loop
                break;
            }
        }
    }
}

int World::oob_assign(const std::vector<int> &ids_in, int target, int how, std::string *why) {
    auto refuse = [&](const std::string &m) {
        if (why) *why = m;
        return 0;
    };
    std::vector<int> ids;
    for (int id : ids_in)
        if (std::find(ids.begin(), ids.end(), id) == ids.end()) ids.push_back(id);
    if (ids.empty()) return refuse("Nothing to move.");
    const int n = (int)units.size();
    for (int id : ids) {
        if (id < 0 || id >= n) return refuse("No such unit.");
        const Unit &u = units[id];
        if (!u.alive || u.removed) return refuse(u.name + " is not on the map.");
        if (u.militia) return refuse(u.name + " holds its town and takes no orders.");
        if (u.side != units[ids[0]].side || u.formation != units[ids[0]].formation)
            return refuse("Only units of one company can be moved together.");
    }
    const Unit &first = units[ids[0]];
    auto same_company = [&](const Unit &t) { return t.side == first.side && t.formation == first.formation; };
    auto first_hq = [&](int skip) {
        for (int id : formations[first.formation].members)
            if (id != skip && units[id].alive && units[id].type == U_HQ) return id;
        return -1;
    };
    int changed = 0;
    if (how == OA_HQ) {
        if (target < 0 || target >= n) return refuse("No such HQ.");
        const Unit &h = units[target];
        if (!h.alive || h.removed || h.type != U_HQ) return refuse(h.name + " is not an HQ.");
        if (!same_company(h)) return refuse(h.name + " belongs to another company.");
        for (int id : ids) {
            if (id == target) return refuse(h.name + " can't be put under itself.");
            if (is_above(id, target)) return refuse(units[id].name + " is above " + h.name + " in the chain of command.");
        }
        for (int id : ids) {
            Unit &u = units[id];
            if (hq_above(u) == target) continue;
            const bool member = u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive && groups[u.group].leader != id;
            if (member) leave_team(id);
            // Under the HQ that would command it anyway: no explicit link.
            const int fallback = u.type == U_HQ ? -1 : first_hq(id);
            u.attached_hq = target == fallback ? -1 : target;
            ++changed;
            if (u.side == SIDE_PLAYER) push_event(EV_INFO, id, false, fmt("%s now answers to %s.", u.name.c_str(), h.name.c_str()));
        }
    } else if (how == OA_TEAM) {
        if (target < 0 || target >= n) return refuse("No such unit.");
        const Unit &t = units[target];
        if (!t.alive || t.removed) return refuse(t.name + " is not on the map.");
        if (!same_company(t)) return refuse(t.name + " belongs to another company.");
        if (t.militia || !orderable(t)) return refuse(t.name + " can't lead a team now.");
        const int tg = (t.group >= 0 && t.group < (int)groups.size() && groups[t.group].alive) ? t.group : -1;
        const int leader = tg >= 0 ? groups[tg].leader : target;
        // Leaders bring their teams.
        std::vector<int> moving;
        for (int id : ids) {
            if (id == leader) continue;
            if (std::find(moving.begin(), moving.end(), id) == moving.end()) moving.push_back(id);
            const Unit &u = units[id];
            if (u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive && groups[u.group].leader == id && u.group != tg)
                for (int m : groups[u.group].members)
                    if (m != leader && std::find(moving.begin(), moving.end(), m) == moving.end()) moving.push_back(m);
        }
        if (tg >= 0) {
            std::vector<int> keep;
            for (int id : moving)
                if (units[id].group != tg) keep.push_back(id);
            moving = keep;
        }
        if (moving.empty()) return refuse("Already in that team.");
        for (int id : moving) {
            if (!orderable(units[id])) return refuse(units[id].name + " can't join a team now.");
            if (is_above(id, leader)) return refuse(units[id].name + " is above " + units[leader].name + " in the chain of command.");
        }
        if (tg < 0) {
            std::vector<int> all = moving;
            all.push_back(target);
            for (int id : moving) units[id].attached_hq = -1;
            if (create_group(all, target) < 0) return refuse("The team could not be formed.");
            changed = (int)moving.size();
        } else {
            for (int id : moving) leave_team(id);
            Group &g = groups[tg];
            if (!g.alive) return refuse("The team is gone.");
            Vec2 lc = hex_center(units[g.leader].pos);
            for (int id : moving) {
                Unit &u = units[id];
                u.attached_hq = -1;
                u.group = tg;
                u.follow = true;
                u.formation_wait = false;
                g.members.push_back(id);
                Vec2 mc = hex_center(u.pos);
                g.keep_dx.push_back((float)(mc.x - lc.x));
                g.keep_dy.push_back((float)(mc.y - lc.y));
                ++changed;
            }
            g.has_dest = false; // slots laid out again with the newcomers
        }
        const Unit &L = units[leader];
        if (L.side == SIDE_PLAYER) {
            const Group &g = groups[L.group];
            push_event(EV_INFO, leader, false,
                       changed == 1 ? fmt("%s joins %s under %s.", units[moving[0]].name.c_str(), g.name.c_str(), L.name.c_str())
                                    : fmt("%d units join %s under %s.", changed, g.name.c_str(), L.name.c_str()));
        }
    } else if (how == OA_COMPANY) {
        for (int id : ids) {
            Unit &u = units[id];
            const bool member = u.group >= 0 && u.group < (int)groups.size() && groups[u.group].alive && groups[u.group].leader != id;
            if (!member && u.attached_hq < 0) continue;
            if (member) leave_team(id);
            u.attached_hq = -1;
            ++changed;
            const int hq = hq_above(u);
            if (u.side == SIDE_PLAYER)
                push_event(EV_INFO, id, false, hq >= 0 ? fmt("%s now answers to %s.", u.name.c_str(), units[hq].name.c_str())
                                                       : fmt("%s now answers to no one on the map.", u.name.c_str()));
        }
        if (changed == 0) return refuse("Already under the company HQ.");
    } else {
        return refuse("Unknown move.");
    }
    break_command_cycles();
    return changed;
}

bool World::oob_move(int id, int ref, bool after) {
    const int n = (int)units.size();
    if (id < 0 || id >= n || ref < 0 || ref >= n || id == ref) return false;
    Unit &u = units[id];
    const Unit &r = units[ref];
    if (u.formation != r.formation || u.side != r.side) return false;
    auto &m = formations[u.formation].members;
    auto it = std::find(m.begin(), m.end(), id);
    if (it == m.end() || std::find(m.begin(), m.end(), ref) == m.end()) return false;
    m.erase(it);
    auto at = std::find(m.begin(), m.end(), ref);
    m.insert(after ? at + 1 : at, id);
    // In the same team as members: the team's order too (who takes over if the leader is lost).
    if (u.group >= 0 && u.group == r.group && u.group < (int)groups.size() && groups[u.group].alive) {
        Group &g = groups[u.group];
        auto gi = std::find(g.members.begin(), g.members.end(), id);
        if (gi != g.members.end() && std::find(g.members.begin(), g.members.end(), ref) != g.members.end()) {
            size_t k = (size_t)(gi - g.members.begin());
            float dx = g.keep_dx[k], dy = g.keep_dy[k];
            g.members.erase(gi);
            g.keep_dx.erase(g.keep_dx.begin() + (long)k);
            g.keep_dy.erase(g.keep_dy.begin() + (long)k);
            size_t j = (size_t)(std::find(g.members.begin(), g.members.end(), ref) - g.members.begin()) + (after ? 1 : 0);
            g.members.insert(g.members.begin() + (long)j, id);
            g.keep_dx.insert(g.keep_dx.begin() + (long)j, dx);
            g.keep_dy.insert(g.keep_dy.begin() + (long)j, dy);
        }
    }
    return true;
}

int World::order_join(int unit_id, int target_id) {
    auto ok = [&](int id) { return id >= 0 && id < (int)units.size() && units[id].alive && orderable(units[id]); };
    if (unit_id == target_id || !ok(unit_id) || !ok(target_id)) return -1;
    const Unit &u0 = units[unit_id], &t0 = units[target_id];
    if (u0.side != t0.side || u0.formation != t0.formation) return -1;
    auto team_of = [&](int id) {
        int g = units[id].group;
        return (g >= 0 && g < (int)groups.size() && groups[g].alive) ? g : -1;
    };
    const int ug = team_of(unit_id), tg0 = team_of(target_id);
    const bool leads = ug >= 0 && groups[ug].leader == unit_id;
    if (tg0 >= 0 && tg0 == ug) return leads ? -1 : order_rejoin(unit_id); // already in that team

    // The joiners: the unit, or its whole team when it leads one.
    std::vector<int> joiners{unit_id};
    if (leads) joiners.insert(joiners.end(), groups[ug].members.begin(), groups[ug].members.end());
    for (int id : joiners) leave_team(id);

    // The target's team, or a new one it leads.
    int tg = team_of(target_id);
    if (tg < 0) {
        tg = create_group({target_id}, target_id);
        if (tg < 0) return -1;
    }
    Group &g = groups[tg];
    // Slots beside the target: free places on rings round it, rear first, at the team's spacing.
    // Offsets are from the leader (the layout the team keeps; other shapes place by order).
    double bx = 0, by = 0;
    for (size_t k = 0; k < g.members.size(); ++k)
        if (g.members[k] == target_id) bx = g.keep_dx[k], by = g.keep_dy[k];
    double fx = 0, fy = -1; // the team's heading if it has one, else facing north
    if (g.has_dest || g.heading != 0) fx = std::cos(g.heading), fy = std::sin(g.heading);
    const double S = std::max(1, g.spacing) * 500.0;
    auto taken = [&](double x, double y) {
        if (std::hypot(x, y) < S * 0.75) return true; // the leader's place
        for (size_t k = 0; k < g.members.size(); ++k)
            if (std::hypot(g.keep_dx[k] - x, g.keep_dy[k] - y) < S * 0.75) return true;
        return false;
    };
    int longest = -1;
    for (int id : joiners) {
        Unit &u = units[id];
        double ox = bx, oy = by;
        bool placed = false;
        for (int ring = 1; ring <= 4 && !placed; ++ring) {
            // rear, rear-left, rear-right, left, right, front-left, front-right, front
            static const double dirs[8][2] = {{-1, 0}, {-0.7, -0.7}, {-0.7, 0.7}, {0, -1}, {0, 1}, {0.7, -0.7}, {0.7, 0.7}, {1, 0}};
            for (const auto &d : dirs) {
                // d = (forward, right) in the team's frame
                const double rx = -fy, ry = fx;
                const double x = bx + ring * S * (d[0] * fx + d[1] * rx);
                const double y = by + ring * S * (d[0] * fy + d[1] * ry);
                if (taken(x, y)) continue;
                ox = x, oy = y;
                placed = true;
                break;
            }
        }
        u.group = tg;
        u.follow = false; // keeps doing what it was doing until the order arrives
        u.formation_wait = false;
        g.members.push_back(id);
        g.keep_dx.push_back((float)ox);
        g.keep_dy.push_back((float)oy);
        const int delay = command_delay(u);
        u.pending = {true, O_REJOIN, u.pos, time_min, time_min + delay};
        longest = std::max(longest, delay);
    }
    g.has_dest = false;
    if (units[unit_id].side == SIDE_PLAYER)
        push_event(EV_ORDER, unit_id, false,
                   fmt("%s to follow %s (%s); the order arrives in %d min.", units[unit_id].name.c_str(),
                       units[target_id].name.c_str(), g.name.c_str(), longest));
    return longest;
}

bool World::disband_group(int gid) {
    if (gid < 0 || gid >= (int)groups.size() || !groups[gid].alive) return false;
    Group &g = groups[gid];
    auto release = [&](int id) {
        if (id < 0 || id >= (int)units.size() || units[id].group != gid) return;
        units[id].group = -1;
        units[id].follow = false;
        units[id].formation_wait = false;
    };
    release(g.leader);
    for (int id : g.members) release(id);
    g = Group{};
    return true;
}

bool World::set_group_shape(int gid, int shape, int spacing) {
    if (gid < 0 || gid >= (int)groups.size() || !groups[gid].alive) return false;
    Group &g = groups[gid];
    if (shape >= 0 && shape < FS_COUNT) g.shape = (uint8_t)shape;
    if (spacing > 0) g.spacing = std::min(spacing, 8);
    if (g.shape == FS_KEEP) {
        // "Keep layout" locks the team's present arrangement around its leader.
        Vec2 lc = hex_center(units[g.leader].pos);
        for (size_t k = 0; k < g.members.size(); ++k) {
            Vec2 mc = hex_center(units[g.members[k]].pos);
            g.keep_dx[k] = (float)(mc.x - lc.x);
            g.keep_dy[k] = (float)(mc.y - lc.y);
        }
    }
    g.has_dest = false; // members take up their new slots
    return true;
}

// Team orders go to the leader; the members keeping station come along. A member that left
// the formation on its own orders stays out until it is told to rejoin (MRK-22).
int World::order_group_move(int gid, HexCoord target, MoveMode mode) {
    if (gid < 0 || gid >= (int)groups.size() || !groups[gid].alive) return -1;
    Group &g = groups[gid];
    for (int id : g.members) {
        if (!units[id].follow) continue; // detached members stay out until they rejoin (MRK-22)
        units[id].pending.active = false; // the team order replaces anything still on its way
        clear_route(units[id]);
    }
    return order_move(g.leader, target, mode);
}

int World::order_group_route(int gid, const std::vector<Waypoint> &route, bool *adjust) {
    if (gid < 0 || gid >= (int)groups.size() || !groups[gid].alive) return -1;
    Group &g = groups[gid];
    if (route_delay(g.leader, route) < 0) return -1;
    for (int id : g.members) {
        if (!units[id].follow) continue; // detached members stay out until they rejoin (MRK-22)
        units[id].pending.active = false; // the team order replaces anything still on its way
        clear_route(units[id]);
    }
    return order_route(g.leader, route, adjust);
}

int World::order_group_hold(int gid) {
    if (gid < 0 || gid >= (int)groups.size() || !groups[gid].alive) return -1;
    Group &g = groups[gid];
    for (int id : g.members) {
        if (!units[id].follow) continue;
        units[id].pending.active = false;
        clear_route(units[id]);
    }
    return order_hold(g.leader);
}

void World::detach(int unit_id) {
    if (unit_id < 0 || unit_id >= (int)units.size()) return;
    Unit &u = units[unit_id];
    if (u.group < 0 || u.group >= (int)groups.size() || groups[u.group].leader == unit_id) return;
    u.follow = false;
    u.formation_wait = false;
}

HexCoord World::slot_for(const Group &g, int k, HexCoord center, float heading) const {
    const Vec2 c = hex_center(center);
    const double fx = std::cos(heading), fy = std::sin(heading); // forward
    const double rx = -fy, ry = fx;                              // right
    const double S = g.spacing * 500.0;
    const int i = k / 2 + 1;
    const double side = (k % 2 == 0) ? 1.0 : -1.0;
    double dx = 0, dy = 0;
    switch (g.shape) {
        case FS_COLUMN: dx = -(k + 1) * S * fx; dy = -(k + 1) * S * fy; break;
        case FS_LINE: dx = side * i * S * rx; dy = side * i * S * ry; break;
        case FS_WEDGE: dx = side * i * S * rx - i * S * fx; dy = side * i * S * ry - i * S * fy; break;
        default:
            if (k < (int)g.keep_dx.size()) {
                dx = g.keep_dx[k];
                dy = g.keep_dy[k];
            }
            break;
    }
    HexCoord h = world_to_hex(c.x + dx, c.y + dy);
    if (!map.in_bounds(h) || map.at(h).terrain == T_WATER || !reachable(center, h)) return center;
    return h;
}

void World::update_groups() {
    // A team moving in column deploys into line once an enemy is known within 1.5 km.
    for (int gid = 0; gid < (int)groups.size(); ++gid) {
        Group &g = groups[gid];
        if (!g.alive || g.shape != FS_COLUMN || g.leader < 0 || !units[g.leader].alive) continue;
        int d = 0;
        if (nearest_known_enemy(units[g.leader], DEPLOY_LINE_HEXES, &d) < 0) continue;
        set_group_shape(gid, FS_LINE, -1);
        if (g.side == SIDE_PLAYER)
            push_event(EV_INFO, g.leader, false,
                       fmt("%s deploys from column into line: enemy known %.1f km away.", g.name.c_str(), d * 0.5));
    }
    for (int gid = 0; gid < (int)groups.size(); ++gid) {
        Group &g = groups[gid];
        if (!g.alive) continue;
        // Drop the dead; if the leader is gone, the next in line takes over (an HQ first).
        for (size_t k = 0; k < g.members.size();) {
            if (units[g.members[k]].alive) {
                ++k;
                continue;
            }
            units[g.members[k]].group = -1;
            g.members.erase(g.members.begin() + k);
            g.keep_dx.erase(g.keep_dx.begin() + k);
            g.keep_dy.erase(g.keep_dy.begin() + k);
        }
        if (!units[g.leader].alive) {
            units[g.leader].group = -1;
            if (g.members.empty()) {
                g = Group{};
                continue;
            }
            size_t pick = 0;
            for (size_t k = 0; k < g.members.size(); ++k)
                if (units[g.members[k]].type == U_HQ) pick = k;
            int nl = g.members[pick];
            float ox = g.keep_dx[pick], oy = g.keep_dy[pick];
            g.members.erase(g.members.begin() + pick);
            g.keep_dx.erase(g.keep_dx.begin() + pick);
            g.keep_dy.erase(g.keep_dy.begin() + pick);
            for (size_t k = 0; k < g.members.size(); ++k) {
                g.keep_dx[k] -= ox;
                g.keep_dy[k] -= oy;
            }
            g.leader = nl;
            units[nl].follow = false;
            g.has_dest = false;
            if (g.side == SIDE_PLAYER)
                push_event(EV_INFO, nl, true, fmt("%s takes command of %s.", units[nl].name.c_str(), g.name.c_str()));
        }
        if (g.members.empty()) {
            disband_group(gid);
            continue;
        }
        Unit &L = units[g.leader];
        L.formation_wait = false;
        for (int id : g.members) units[id].formation_wait = false;
        if (L.order == O_RETREAT) continue; // a leader breaking contact doesn't drag the team along

        // The leader's track: the hexes it has driven through (a column follows them exactly,
        // and anyone squeezing through a defile files in along them).
        const int lidx = map.index(L.pos);
        if (g.trail.empty() || g.trail.back() != lidx) {
            g.trail.push_back(lidx);
            if (g.trail.size() > 200) g.trail.erase(g.trail.begin());
        }
        // A new leader destination (an order arrived, or it halted) re-lays the formation now.
        HexCoord ld = L.moving() ? L.dest : L.pos;
        bool reslot = false;
        if (!g.has_dest || !(ld == g.dest)) {
            g.dest = ld;
            g.has_dest = true;
            reslot = true;
        }
        // The formation faces along the leader's route a few hexes ahead, so it wheels with
        // the road instead of pointing straight at the destination.
        if (L.moving()) {
            size_t ahead = std::min(L.path.size() - 1, L.path_i + 4);
            HexCoord a2 = map.coord_of(L.path[ahead]);
            if (!(a2 == L.pos)) {
                Vec2 a = hex_center(L.pos), b = hex_center(a2);
                g.heading = (float)std::atan2(b.y - a.y, b.x - a.x);
            }
        }
        auto trail_hex = [&](int rank, HexCoord &out) {
            const size_t back = (size_t)rank * (size_t)g.spacing;
            if (g.trail.size() <= back) return false;
            out = map.coord_of(g.trail[g.trail.size() - 1 - back]);
            return true;
        };
        auto enemy_held = [&](const Unit &m, HexCoord h) {
            bool held = false;
            for_units_near(h, 1, [&](const Unit &o) {
                if (o.alive && o.side != m.side && o.pos == h) held = true;
            });
            return held;
        };
        // Formation pathfinding rules:
        //  1. Column: each member follows the leader's own track, rank x spacing hexes behind it.
        //  2. Line, wedge, keep: each member takes its place beside or behind the leader's present
        //     hex, laid out along the leader's route heading, and re-takes it whenever the place
        //     has moved 1 km from where it is heading (keeping its progress into the next hex).
        //  3. If that place is water, cut off, or held by the enemy, the member files in on the
        //     leader's track instead (the formation closes up, e.g. onto a bridge).
        //  4. Defiles: if the member's own route to its place would take more than twice as long
        //     as the leader's going (a river without a bridge, a marsh, deep forest beside a road),
        //     it files in on the leader's track and opens out again once past.
        //  5. The team keeps the pace of its slowest member: the leader halts while anyone who can
        //     move is more than (3 + spacing / 2) hexes from its place.
        const int tol = 3 + g.spacing / 2;
        for (size_t k = 0; k < g.members.size(); ++k) {
            Unit &m = units[g.members[k]];
            if (!m.follow || m.order == O_RETREAT || m.pending.active) continue;
            const int rank = (int)k + 1;
            HexCoord slot;
            bool filed = false;
            if (g.shape == FS_COLUMN) {
                if (!trail_hex(rank, slot)) slot = slot_for(g, (int)k, L.pos, g.heading);
                filed = true;
            } else {
                slot = slot_for(g, (int)k, L.pos, g.heading);
                HexCoord t;
                if ((slot == L.pos || (m.mode != MV_ASSAULT && enemy_held(m, slot))) && trail_hex(rank, t)) {
                    slot = t;
                    filed = true;
                }
            }
            if (m.mode != MV_ASSAULT && enemy_held(m, slot)) continue; // stay put rather than walk into the enemy
            HexCoord alt; // its place on the leader's track, which also counts as in place (rule 3/4)
            const bool has_alt = trail_hex(rank, alt);
            bool need;
            if (!m.moving()) need = !(m.pos == slot) && !(has_alt && m.pos == alt && L.moving());
            else need = hex_distance(slot, m.dest) >= 2 && !(has_alt && hex_distance(alt, m.dest) < 2);
            if (reslot && !(m.pos == slot)) need = true;
            if (need) {
                // Re-routing keeps the progress already made into the next hex when the new route
                // starts the same way, so frequent corrections don't stall the member.
                const bool was_moving = m.moving();
                const int old_next = was_moving ? m.path[m.path_i] : -1;
                const float old_progress = m.progress;
                m.mode = L.mode;
                m.resting = false;
                start_path(m, slot, O_MOVE, false);
                auto keep_progress = [&]() {
                    if (was_moving && m.moving() && m.path[m.path_i] == old_next) m.progress = old_progress;
                };
                keep_progress();
                if (!filed && m.moving()) {
                    float cost = 0;
                    int from = map.index(m.pos);
                    for (size_t i = m.path_i; i < m.path.size(); ++i) {
                        cost += std::max(0.0f, move_cost(m, from, m.path[i]));
                        from = m.path[i];
                    }
                    const float leader_rate = std::max(2.5f, L.moving() ? L.step_cost : 2.5f);
                    const float par = leader_rate * (float)hex_distance(m.pos, slot);
                    HexCoord t;
                    if (cost > 2.0f * par + 10.0f && trail_hex(rank, t) && !(t == m.pos)) {
                        start_path(m, t, O_MOVE, false);
                        keep_progress();
                        slot = t;
                    }
                }
            }
            if (has_alt && m.moving() && hex_distance(alt, m.dest) < 2) slot = alt; // filed in: judge it by its track place
            const bool stuck = (!m.moving() && !(m.pos == slot)) ||
                               (unit_type_info(m.type).mobility != M_FOOT && m.fuel <= 0.0f);
            if (L.moving() && !stuck && hex_distance(m.pos, slot) > tol) L.formation_wait = true;
        }
    }
}

// A road column that has no more road ahead deploys: it leaves road-march mode for the
// rest of the move (normal off-road speed, normal shooting, no longer a bunched target).
void World::deploy_if_off_road(Unit &u) {
    if (u.mode != MV_ROAD || !u.moving()) return;
    // The column also deploys once an enemy is known within 5 km (Soviet norm: 4-6 km).
    int d = 0;
    if (nearest_known_enemy(u, DEPLOY_COLUMN_HEXES, &d) >= 0) {
        u.mode = MV_HASTY;
        if (u.side == SIDE_PLAYER)
            push_event(EV_INFO, u.id, false,
                       fmt("%s leaves road march and deploys: enemy known %.1f km away.", u.name.c_str(), d * 0.5));
        return;
    }
    int from = map.index(u.pos);
    for (size_t i = u.path_i; i < u.path.size(); ++i) {
        if (road_step(from, u.path[i])) return;
        from = u.path[i];
    }
    u.mode = MV_HASTY;
}

void World::update_movement() {
    for (auto &u : units) {
        if (!u.alive || !u.moving()) continue;
        if (u.formation_wait) continue; // keeping formation: the rest of the team catches up
        const auto &ti = unit_type_info(u.type);
        if (ti.mobility != M_FOOT && u.fuel <= 0) {
            if (!u.out_of_fuel_reported && u.side == SIDE_PLAYER) {
                push_event(EV_SUPPLY, u.id, true, fmt("%s is out of fuel %s.", u.name.c_str(),
                                                     place_name(u.pos).c_str()));
            }
            u.out_of_fuel_reported = true;
            continue;
        }
        float speed = 0.6f + 0.4f * u.readiness / 100.0f;
        if (u.pinned) {
            if (u.order != O_RETREAT) continue; // gone to ground: no one moves forward
            speed *= 0.5f;                      // crawling back out of it
        }
        // The officer goes to ground under heavy fire, halting an advance until it eases (at
        // suppression 75 bold, 55 steady, 40 cautious; he moves on once below 60% of that). Not
        // when the player insisted, nor when falling back.
        const int tmp = effective_temperament(u);
        const bool officer_moves = tmp != OT_NONE && !u.insist && u.order == O_MOVE && !u.militia;
        if (officer_moves) {
            static const float ground[3] = {75.0f, 55.0f, 40.0f};
            const float g = ground[std::clamp(tmp, 0, 2)];
            if (u.suppression >= (u.gone_to_ground ? g * 0.6f : g)) {
                if (!u.gone_to_ground && u.side == SIDE_PLAYER)
                    push_event(EV_INFO, u.id, false,
                               fmt("%s (%s) halts %s under heavy fire %s: they wait for it to ease.", u.officer.c_str(),
                                   temperament_name(tmp), u.name.c_str(), place_name(u.pos).c_str()));
                u.gone_to_ground = true;
                continue;
            }
            if (u.gone_to_ground && u.side == SIDE_PLAYER)
                push_event(EV_INFO, u.id, false, fmt("%s: the fire has eased, %s moves on.", u.officer.c_str(), u.name.c_str()));
            u.gone_to_ground = false;
        }
        u.progress += speed;
        bool halted_by_enemy = false;
        while (u.moving() && u.progress >= u.step_cost) {
            // The officer stops short of ground covered by known enemy fire he judges too strong
            // for his unit (see officer_stop_ratio), before stepping into it.
            if (officer_moves) {
                const HexCoord nx = map.coord_of(u.path[u.path_i]);
                const float thr = officer_halt_ratio(u, tmp, u.mode);
                const float rn = danger_ratio(u, nx);
                if (rn > thr && danger_ratio(u, u.pos) <= thr) {
                    if (u.side == SIDE_PLAYER) {
                        const int left = (int)(u.path.size() - u.path_i);
                        push_event(EV_ORDER, u.id, true,
                                   fmt("%s (%s) halts %s %s, %.1f km short: known enemy fire ahead, %.1f times its own. "
                                       "Insist to go on.",
                                       u.officer.c_str(), temperament_name(tmp), u.name.c_str(), place_name(u.pos).c_str(),
                                       left * 0.5, rn));
                    }
                    u.path.clear();
                    u.path_i = 0;
                    u.progress = 0;
                    // He holds the route, not drops it: Insist, or the fire ahead easing, takes it up.
                    if (u.on_route()) pause_route(u, RP_OFFICER, nx);
                    else clear_route(u);
                    halted_by_enemy = true;
                    break;
                }
            }
            // Only an assault may move into a hex the enemy holds. Anyone else halts in front
            // of it - and has found the enemy, seen or not.
            if (u.mode != MV_ASSAULT) {
                const HexCoord next = map.coord_of(u.path[u.path_i]);
                int blocker = -1;
                for_units_near(next, 1, [&](const Unit &o) {
                    if (blocker < 0 && o.alive && o.side != u.side && o.pos == next) blocker = o.id;
                });
                if (blocker >= 0) {
                    Unit &e = units[blocker];
                    const bool was_known = time_min - e.last_seen[u.side] <= 120;
                    e.seen_until[u.side] = std::max(e.seen_until[u.side], time_min + 5);
                    e.last_seen[u.side] = time_min;
                    e.last_seen_pos[u.side] = e.pos;
                    u.seen_until[e.side] = std::max(u.seen_until[e.side], time_min + 5);
                    u.last_seen[e.side] = time_min;
                    u.last_seen_pos[e.side] = u.pos;
                    if (u.side == SIDE_PLAYER)
                        push_event(was_known ? EV_INFO : EV_CONTACT, u.id, true,
                                   fmt("%s halts %s: %s %s in the next hex. Only an assault can go in.",
                                       u.name.c_str(), place_name(u.pos).c_str(), side_word(e.side),
                                       unit_type_info(e.type).name));
                    else if (e.side == SIDE_PLAYER && !was_known)
                        push_event(EV_CONTACT, u.id, true,
                                   fmt("Contact: %s %s halts in front of %s %s.", side_word(u.side), unit_type_info(u.type).name,
                                       e.name.c_str(), place_name(e.pos).c_str()));
                    u.path.clear();
                    u.path_i = 0;
                    u.progress = 0;
                    halted_by_enemy = true;
                    pause_route(u, RP_ENEMY_HEX, next); // picks the route up once the hex is clear
                    break;
                }
            }
            u.progress -= u.step_cost;
            u.prev_pos = u.pos;
            u.pos = map.coord_of(u.path[u.path_i++]);
            u.fuel = std::max(0.0f, u.fuel - ti.fuel_per_hex);
            u.readiness = std::max(20.0f, u.readiness - 0.08f);
            // A new hex: the ground in sight is surveyed, and worse ground ahead than the unit
            // planned on makes it plan the leg again (MRK-33).
            // Every second hex is enough: the views from neighbouring hexes nearly match.
            if (terrain_intel && !u.embarked && !u.removed &&
                (hex_distance(u.pos, u.survey_at) >= 2 || effective_spot_range(u) > u.survey_r + 0.01f)) {
                thread_local std::vector<int> fresh;
                fresh.clear();
                survey_unit(u, &fresh);
                if (!fresh.empty() && u.moving()) {
                    std::sort(fresh.begin(), fresh.end());
                    check_surprise(u, fresh, paths_this_tick_ < MAX_PATHS_PER_TICK); // a new leg's first step is costed below
                    if (!u.moving()) {
                        halted_by_enemy = true; // halted, not arrived (it has reported why)
                        break;
                    }
                }
            }
            if (u.moving()) {
                deploy_if_off_road(u);
                u.step_cost = move_cost(u, map.index(u.pos), u.path[u.path_i]);
                if (u.step_cost < 0) {
                    u.path.clear();
                    u.path_i = 0;
                }
            }
        }
        if (!u.moving()) {
            bool was_retreat = u.order == O_RETREAT;
            u.order = u.resting ? O_REST : O_HOLD;
            u.mode = MV_HASTY; // the march is over: the column deploys where it halts
            u.progress = 0;
            u.path.clear();
            u.path_i = 0;
            // A waypoint on the way is not an arrival (update_routes takes it from there).
            const bool waypoint = u.on_route() && u.wp_i + 1 < (int)u.route.size() && u.pos == u.route[u.wp_i].at;
            if (u.side == SIDE_PLAYER && !was_retreat && !u.follow && !halted_by_enemy && !waypoint) // team members keeping station don't report
                push_event(EV_ARRIVED, u.id, false, fmt("%s has arrived %s.", u.name.c_str(), place_name(u.pos).c_str()));
        }
    }
}

void World::update_zones() {
    stats_.hot = stats_.warm = stats_.cold = stats_.alive = 0;
    for (auto &u : units) {
        if (!u.alive) continue;
        int best = 1 << 30;
        // Guns that reach further than the hot zone run the full model whenever an enemy is
        // inside their range, so they can fire to their full range.
        const int reach = std::max(HOT_RANGE, weapon_range(u));
        for_units_near(u.pos, std::max(WARM_RANGE, reach), [&](const Unit &o) {
            if (o.side == u.side || !o.alive) return;
            int d = hex_distance(u.pos, o.pos);
            if (d < best) best = d;
        });
        if (best <= reach) u.hot_until = time_min + HOT_HOLD_MIN;
        if (time_min < u.hot_until) u.zone = Z_HOT;
        else if (best <= WARM_RANGE) u.zone = Z_WARM;
        else u.zone = Z_COLD;
        stats_.alive++;
        if (u.zone == Z_HOT) stats_.hot++;
        else if (u.zone == Z_WARM) stats_.warm++;
        else stats_.cold++;
    }
}

void World::update_spotting(bool full_pass) {
    for (auto &obs : units) {
        if (!obs.alive || obs.zone == Z_COLD) continue;
        if (obs.zone == Z_WARM && !full_pass) continue;
        const int hold = obs.zone == Z_HOT ? 1 : 5;
        const float range = effective_spot_range(obs);
        const int irange = (int)range;
        for_units_near(obs.pos, irange, [&](const Unit &tc) {
            if (tc.side == obs.side || !tc.alive) return;
            Unit &t = units[tc.id];
            int d = hex_distance(obs.pos, t.pos);
            if (d > irange) return;
            if (time_min < t.seen_until[obs.side] && t.seen_until[obs.side] >= time_min + hold) return; // known
            // Units sitting still in cover are only found up close.
            const Hex &th = map.at(t.pos);
            bool concealed = terrain_conceals(th.terrain) &&
                             (!t.moving() || t.mode == MV_DELIBERATE) && time_min - t.last_fired > 3;
            if (concealed && d > conceal_spot_hexes(th.terrain, obs.type == U_RECON)) {
                // Beyond close range a hidden unit is found only by chance (movement, a glint,
                // a careless radio) - unless this side already has eyes on it.
                bool tracked = time_min - t.last_seen[obs.side] <= 10;
                if (!tracked) {
                    double p = 0.03 * (1.0 - (double)d / (range + 1.0)) * (obs.type == U_RECON ? 2.0 : 1.0) * hold;
                    if (!rng_.chance(p)) return;
                }
            }
            if (!line_of_sight(obs.pos, t.pos, 3.0f, 2.5f)) return;
            bool was_known = time_min - t.last_seen[obs.side] <= 120;
            t.seen_until[obs.side] = time_min + hold;
            t.last_seen[obs.side] = time_min;
            t.last_seen_pos[obs.side] = t.pos;
            if (!was_known && obs.side == SIDE_PLAYER) {
                push_event(EV_CONTACT, t.id, true,
                           fmt("Contact: %s %s %s, spotted by %s.", side_word(t.side), unit_type_info(t.type).name,
                               place_name(t.pos).c_str(), obs.name.c_str()));
            }
        });
    }
}

// The battery moves 1-1.5 km to a fresh position, away from the nearest enemy it knows of when it
// can. A standing operating procedure: no command delay.
void World::displace_battery(Unit &u) {
    u.fire_pos_since = -1;
    u.acquired = -1;
    int foe = nearest_known_enemy(u, 60);
    HexCoord best = u.pos;
    int best_score = -(1 << 30);
    for (int dir = 0; dir < 6; ++dir) {
        HexCoord h = u.pos;
        for (int k = 0; k < 3; ++k) h = neighbor(h, (k == 1) ? (dir + 1) % 6 : dir); // 2-3 hexes out
        if (!map.in_bounds(h) || map.at(h).terrain == T_WATER || !reachable(u.pos, h)) continue;
        int score = foe >= 0 ? hex_distance(h, units[foe].last_seen_pos[u.side]) * 4 : 0;
        if (map.at(h).terrain == T_FOREST || map.at(h).terrain == T_URBAN) score += 3; // cover
        else if (map.at(h).terrain == T_MIXED) score += 2;
        score += rng_.range_int(0, 2);
        if (score > best_score) {
            best_score = score;
            best = h;
        }
    }
    if (best == u.pos) return;
    const MoveMode keep = u.mode;
    u.mode = MV_HASTY;
    clear_route(u);
    start_path(u, best, O_MOVE, false);
    if (!u.moving()) u.mode = keep;
    if (u.side == SIDE_PLAYER && u.moving())
        push_event(EV_ORDER, u.id, false,
                   fmt("%s displaces to a new firing position after %d minutes of fire.", u.name.c_str(),
                       u.displace_after));
}

void World::update_combat() {
    for (auto &u : units) {
        if (!u.alive || u.zone != Z_HOT) continue;
        if (u.fire_cooldown > 0) {
            --u.fire_cooldown;
            continue;
        }
        const auto &ti = unit_type_info(u.type);
        if (ti.indirect && u.fire_pos_since >= 0) {
            // A fire assault ends after 15-20 minutes from one position, or once the guns have been
            // silent for half an hour; then they displace before counter-battery fire arrives.
            if (u.moving() || time_min - u.last_fired > 30) u.fire_pos_since = -1;
            else if (time_min - u.fire_pos_since >= u.displace_after) {
                displace_battery(u);
                continue;
            }
        }
        if (u.ammo <= 0) continue;
        // Guns fire only the call for fire they have taken (their rules of engagement decide
        // which calls they take; see update_fire_requests).
        FireRequest *req = nullptr;
        if (ti.indirect) {
            for (auto &r : fire_requests)
                if (r.gun == u.id) {
                    req = &r;
                    break;
                }
            if (!req || time_min < req->not_before || u.moving()) {
                u.acquired = -1;
                u.fs_mission = -1;
                continue;
            }
        } else {
            if (u.roe == ROE_HOLD) continue;
            if (u.roe == ROE_RETURN && time_min - u.last_targeted > 5) continue;
        }
        int best = -1, best_d = 1 << 30, best_call = 0;
        const int range = weapon_range(u);
        if (req) {
            // The target: the enemy the call is on while it is where the call puts it; otherwise
            // whatever enemy is in the hex (area fire hits what is there, seen or not).
            best_d = hex_distance(u.pos, req->at);
            if (req->target >= 0 && units[req->target].alive && units[req->target].pos == req->at) best = req->target;
            else
                for (const auto &e : units)
                    if (e.alive && !e.removed && !e.embarked && e.side != u.side && e.pos == req->at) {
                        best = e.id;
                        break;
                    }
            best_call = !req->blind && req->caller >= 0 && fire_net_link(units[req->caller]).status == FN_RELAY ? 1 : 0;
            const EngagementTime et0 = engagement_time(u);
            if (u.fs_mission != req->id) {
                // A new mission: plotted, laid on, the first rounds on their way (a relayed call
                // takes longer to come in).
                float acquire = et0.acquire;
                if (u.last_target >= 0 && time_min - u.last_fired <= 10 && hex_distance(units[u.last_target].pos, req->at) <= 2)
                    acquire = std::min(acquire, 2.0f * et0.factor);
                if (best_call > 0) acquire += FIRE_RELAY_MIN;
                if (at_trp(u.side, req->at)) acquire = std::min(acquire, 2.0f * et0.factor); // registered
                u.fs_mission = req->id;
                u.acquired = best;
                int m = (int)acquire;
                if (rng_.chance(acquire - m)) ++m;
                u.fire_cooldown = std::max(0, m);
                if (u.fire_cooldown > 0) continue;
            }
            u.acquired = best;
            if (best < 0) {
                // Rounds on ground with no enemy in it: ammunition spent, the cycle counted.
                u.fire_cooldown = std::max(1, (int)et0.cycle);
                u.ammo = std::max(0.0f, u.ammo - (ti.ammo_per_round > 0 ? ti.ammo_per_round * ti.rounds_per_cycle : 2.5f));
                u.last_fired = time_min;
                if (u.fire_pos_since < 0) {
                    u.fire_pos_since = time_min;
                    u.displace_after = rng_.range_int(15, 20);
                }
                if (req->cycles_left > 0) --req->cycles_left;
                if (req->danger_close) danger_close_rounds(u, *req);
                note_danger(req->at, true);
                continue;
            }
        } else
        for_units_near(u.pos, range, [&](const Unit &t) {
            if (t.side == u.side || !t.alive || !seen_by(t, u.side)) return;
            int d = hex_distance(u.pos, t.pos);
            if (d > range || d >= best_d) return;
            // Same sight line as spotting: whatever a unit can see in range, it can shoot at.
            if (!line_of_sight(u.pos, t.pos, 3.0f, 2.5f)) return;
            best = t.id;
            best_d = d;
        });
        if (best < 0) {
            u.acquired = -1;
            continue;
        }
        // A new target has to be acquired first: found, identified and laid on (or, for guns,
        // a fire mission plotted). Crew condition sets how long that takes.
        const EngagementTime et = engagement_time(u);
        auto minutes = [&](float x) {
            int m = (int)x;
            if (rng_.chance(x - m)) ++m;
            return std::max(0, m);
        };
        if (!req && best != u.acquired) {
            // Guns that were just firing shift to a target within 1 km of the last one in about
            // 2 minutes (FM 100-2-1 standard) instead of plotting a new mission.
            float acquire = et.acquire;
            if (ti.indirect && u.last_target >= 0 && time_min - u.last_fired <= 10 &&
                hex_distance(units[u.last_target].pos, units[best].pos) <= 2)
                acquire = std::min(acquire, 2.0f * et.factor);
            if (best_call > 0) acquire += FIRE_RELAY_MIN; // the call is passed on by an observer
            u.acquired = best;
            u.fire_cooldown = minutes(acquire);
            if (u.fire_cooldown > 0) continue;
        }
        Unit &t = units[best];
        const auto &tt = unit_type_info(t.type);
        const Hex &th = map.at(t.pos);
        bool soft = !tt.armored;
        float p;
        if (ti.indirect) {
            p = 0.35f * (soft ? cover_mod(th, true) * 1.4f : 0.8f);
            if (req && (req->blind || (req->planned && fire_spotter(*req) < 0)))
                p *= at_trp(u.side, req->at) ? FS_REGISTERED_ACCURACY : FS_BLIND_ACCURACY; // nobody adjusts the fall of shot
        } else {
            p = 0.42f * (1.0f - 0.5f * best_d / (ti.weapon_range + 1.0f)) * cover_mod(th, soft) *
                (t.moving() ? 0.8f : 1.0f);
        }
        if (u.moving() && !ti.indirect) {
            switch (u.mode) {
                case MV_DELIBERATE: break;
                case MV_ASSAULT: p *= 0.85f; break;
                case MV_ROAD: p *= 0.5f; break;
                default: p *= 0.75f; break;
            }
        }
        if (t.moving() && t.mode == MV_ROAD) p *= 1.3f; // a column on the road is bunched up
        t.last_targeted = time_min;
        u.fire_cooldown = std::max(1, minutes(et.cycle));
        u.ammo = std::max(0.0f, u.ammo - (ti.ammo_per_round > 0 ? ti.ammo_per_round * ti.rounds_per_cycle
                                                  : ti.indirect ? 2.5f : 1.2f));
        u.last_fired = time_min;
        u.last_target = t.id;
        u.readiness = std::max(20.0f, u.readiness - 0.1f);
        if (req && req->cycles_left > 0) --req->cycles_left;
        if (req && req->danger_close) danger_close_rounds(u, *req);
        if (ti.indirect && u.fire_pos_since < 0) {
            u.fire_pos_since = time_min;
            u.displace_after = rng_.range_int(15, 20);
        }
        // Direct fire gives the shooter away.
        if (!ti.indirect && best_d <= std::max(8, tt.spot_range)) {
            u.seen_until[t.side] = std::max(u.seen_until[t.side], time_min + 2);
            if (time_min - u.last_seen[t.side] > 30 && t.side == SIDE_PLAYER)
                push_event(EV_UNDER_FIRE, t.id, true,
                           fmt("%s under fire from a %s %s.", t.name.c_str(), side_word(u.side), ti.name));
            u.last_seen[t.side] = time_min;
            u.last_seen_pos[t.side] = u.pos;
        }
        t.morale = std::max(0.0f, t.morale - 0.7f); // suppression
        int kills = 0;
        bool hit = false;
        if (ti.indirect) {
            // A fire mission is one sheaf on the target: one hit roll, its weight in strength
            // points (scaled by the share of guns still firing) resolved as whole elements -
            // each point a 1-in-(100 / elements_max) chance of one element.
            if (rng_.chance(p)) {
                hit = true;
                float dmg = ti.firepower * (float)rng_.range(0.6, 1.4) * u.elements / (float)u.elements_max;
                if (tt.armored) dmg *= ti.anti_armor;
                float expect = dmg / (100.0f / t.elements_max);
                kills = (int)expect;
                if (rng_.chance(expect - kills)) ++kills;
            }
        } else {
            // Direct fire: every vehicle or squad still in the fight engages on its own, firing
            // rounds_per_cycle aimed rounds. Each round has the hit chance p; a hit knocks out one element with a chance set by the shooter's
            // firepower (x anti-armour against armour), calibrated by DIRECT_FIRE_WEIGHT.
            float pk = ti.firepower * (tt.armored ? ti.anti_armor : 1.0f) * DIRECT_FIRE_WEIGHT;
            for (int k = 0; k < u.elements * ti.rounds_per_cycle; ++k) {
                if (!rng_.chance(p)) continue;
                hit = true;
                if (rng_.chance(std::min(0.95, pk * rng_.range(0.6, 1.4)))) ++kills;
            }
        }
        {
            // Suppression: the fire suppresses whether it hits or not, and keeps doing so
            // until this shooter's next cycle; elements knocked out add to the shock.
            float S = suppression_weight(u) * u.elements + std::min(kills, t.elements) * 1.0f;
            if (tt.armored) S *= ti.indirect ? 0.5f : 0.3f;
            if (th.terrain == T_FOREST || th.terrain == T_URBAN) S *= 0.6f;
            else if (th.terrain == T_MIXED) S *= 0.8f; // a hedgerow to get behind
            suppress(t, S, time_min + std::max(1, minutes(et.cycle)));
        }
        // Civilians (MRK-34): the area is dangerous for a while. They are non-combatants and
        // take no damage.
        note_danger(u.pos, false);
        note_danger(t.pos, hit || ti.indirect);
        if (hit) {
            const float per_element = 100.0f / t.elements_max;
            kills = std::min(kills, t.elements);
            if (kills > 0 && t.type == U_TRUCK && t.elements > 0) {
                // Each truck knocked out takes its share of the cargo with it.
                const double keep = (double)(t.elements - kills) / t.elements;
                const double lost_l = t.cargo_l * (1 - keep), lost_t = t.cargo_t * (1 - keep), lost_kg = t.cargo_kg * (1 - keep);
                t.cargo_l *= keep;
                t.cargo_t *= keep;
                t.cargo_kg *= keep;
                if (t.side == SIDE_PLAYER && lost_l + lost_t + lost_kg > 0.01)
                    push_event(EV_SUPPLY, t.id, false,
                               fmt("%s: %d truck%s lost with %.0f L diesel, %.1f t ammunition, %.0f kg food.", t.name.c_str(),
                                   kills, kills == 1 ? "" : "s", lost_l, lost_t, lost_kg));
            }
            const int before_kills = t.elements;
            t.elements -= kills;
            t.strength = 100.0f * t.elements / t.elements_max;
            officer_casualty(t, kills, before_kills); // one of those may have been the officer's
            if (kills > 0 && u.temperament != OT_NONE) u.experience = std::min(100.0f, u.experience + 0.5f * kills);
            if (kills > 0 && t.dismounts >= 0 && units[t.dismounts].embarked && units[t.dismounts].elements > 0) {
                // Squads aboard a knocked-out vehicle are lost with it (an estimate: no bail-out).
                Unit &d = units[t.dismounts];
                const float keep = d.elements * (float)t.elements / (float)(t.elements + kills);
                int k = (int)keep;
                if (rng_.chance(keep - k)) ++k;
                if (k < d.elements) {
                    if (t.side == SIDE_PLAYER)
                        push_event(EV_INFO, t.id, false,
                                   fmt("%d squad%s aboard %s lost with the vehicles.", d.elements - k,
                                       d.elements - k == 1 ? "" : "s", t.name.c_str()));
                    d.elements = k;
                    d.strength = 100.0f * k / d.elements_max;
                }
            }
            t.morale = std::max(0.0f, t.morale - kills * per_element * 0.6f);
            t.last_hit = time_min;
            if (t.elements <= 0) {
                t.strength = 0;
                t.alive = false;
                t.path.clear();
                t.path_i = 0;
                t.pending.active = false;
                const bool own_hit = t.side == SIDE_PLAYER, own_shot = u.side == SIDE_PLAYER;
                if (own_hit && !t.militia) stats_.losses++;
                else if (!own_hit && own_shot) stats_.kills++;
                if (u.temperament != OT_NONE) u.experience = std::min(100.0f, u.experience + 2.0f);
                std::string foe = side_word(t.side);
                foe[0] = (char)std::toupper((unsigned char)foe[0]);
                // Three-way: the other two fighting each other. Word of it only if the company saw it.
                if (!own_hit && !own_shot) {
                    if (seen_by(t, SIDE_PLAYER))
                        push_event(EV_DESTROYED, t.id, false,
                                   fmt("%s %s destroyed %s by %s fire.", foe.c_str(), tt.name, place_name(t.pos).c_str(),
                                       side_word(u.side)));
                } else {
                if (own_hit)
                    diary_note(t.militia ? fmt("The militia was wiped out %s.", place_name(t.pos).c_str())
                                         : fmt("%s was destroyed %s.", t.name.c_str(), place_name(t.pos).c_str()));
                push_event(EV_DESTROYED, t.id, own_hit,
                           !own_hit
                               ? fmt("%s %s destroyed by %s.", foe.c_str(), tt.name, u.name.c_str())
                           : t.militia
                               ? fmt("%s wiped out %s: the town has no garrison left.", t.name.c_str(),
                                     place_name(t.pos).c_str())
                           : t.type == U_HQ
                               ? fmt("%s has been destroyed %s. Orders will be slow, and the trains need about "
                                     "%d minutes to report to a new commander.",
                                     t.name.c_str(), place_name(t.pos).c_str(), HANDOVER_MIN)
                               : fmt("%s has been destroyed %s.", t.name.c_str(), place_name(t.pos).c_str()));
                }
                if (t.type == U_TRUCK) {
                    const std::string why = fmt("destroyed %s with %.0f L diesel, %.1f t ammunition, %.0f kg food aboard",
                                                place_name(t.pos).c_str(), t.cargo_l, t.cargo_t, t.cargo_kg);
                    if (t.convoy_route >= 0) convoy_suspend(t, why.c_str());
                    t.cargo_l = t.cargo_t = t.cargo_kg = 0;
                }
            }
        }
    }
}

void World::update_morale_and_sop() {
    for (auto &u : units) {
        if (!u.alive) continue;
        bool engaged = time_min - u.last_hit < 15 || time_min - u.last_fired < 15;
        float rest = (u.resting && !u.moving()) ? 2.0f : 1.0f;
        if (in_base(u)) rest *= BASE_REST_FACTOR; // billets, hot food and a workshop at the company base
        if (!engaged) u.morale = std::min(90.0f, u.morale + 0.03f * rest);
        if (!u.moving() && !engaged) u.readiness = std::min(100.0f, u.readiness + 0.04f * rest);
        // Standing orders: break contact when hurt or shaken. No command delay.
        float s_thr = u.brk == BC_LIGHT ? 60.0f : u.brk == BC_NEVER ? 0.0f : 30.0f;
        float m_thr = u.brk == BC_LIGHT ? 45.0f : u.brk == BC_NEVER ? 8.0f : 25.0f;
        if (u.mode == MV_ASSAULT && u.moving()) {
            s_thr *= 0.6f;
            m_thr *= 0.6f;
        }
        // The officer breaks off a losing fight sooner (cautious) or later (bold), unless the
        // player insisted; never where the standing order is to fight to the end.
        const int tmp = effective_temperament(u);
        if (tmp != OT_NONE && !u.insist && u.brk != BC_NEVER) {
            if (tmp == OT_CAUTIOUS) {
                s_thr += 10.0f;
                m_thr += 8.0f;
            } else if (tmp == OT_BOLD) {
                s_thr = std::max(0.0f, s_thr - 10.0f);
                m_thr = std::max(5.0f, m_thr - 8.0f);
            }
        }
        if (u.type == U_HQ) { // a headquarters displaces early rather than fight it out
            s_thr = std::max(s_thr, 60.0f);
            m_thr = std::max(m_thr, 45.0f);
        }
        if (u.order != O_RETREAT && (u.strength < s_thr || u.morale < m_thr) && engaged) {
            HexCoord away = u.pos;
            int nearest = -1, nd = 1 << 30;
            for_units_near(u.pos, 12, [&](const Unit &o) {
                if (o.side == u.side || !o.alive) return;
                int d = hex_distance(u.pos, o.pos);
                if (d < nd) {
                    nd = d;
                    nearest = o.id;
                }
            });
            if (nearest >= 0) {
                Vec2 a = hex_center(u.pos), b = hex_center(units[nearest].pos);
                double dx = a.x - b.x, dy = a.y - b.y, l = std::max(1.0, std::hypot(dx, dy));
                away = world_to_hex(a.x + dx / l * 6000.0, a.y + dy / l * 6000.0);
            }
            if (!map.in_bounds(away) || map.at(away).terrain == T_WATER) away = u.pos;
            u.pending.active = false;
            u.mode = MV_HASTY;
            u.resting = false;
            clear_route(u); // a unit that breaks drops its route
            start_path(u, away, O_RETREAT, false);
            if (u.moving()) {
                u.order = O_RETREAT;
                if (u.side == SIDE_PLAYER)
                    push_event(EV_RETREAT, u.id, true,
                               fmt("%s is falling back (strength %.0f%%, morale %.0f).", u.name.c_str(), u.strength,
                                   u.morale));
            }
        }
    }
}

void World::update_ai() {
    static const int slot_offsets[12][2] = {{0, 0}, {2, 0}, {-2, 0}, {1, 2}, {-1, 2}, {1, -2},
                                            {-1, -2}, {4, 0}, {-4, 0}, {0, 4}, {0, -4}, {3, 3}};
    // Formation objectives: patrol from town to town, the strike group hunts the company.
    update_hunters();
    for (auto &f : formations) {
        if (f.side == SIDE_PLAYER || f.objective < 0 || f.hunts_player) continue;
        HexCoord obj = map.settlements[f.objective].pos;
        int arrived = 0, alive = 0;
        for (int id : f.members) {
            if (!units[id].alive) continue;
            ++alive;
            if (hex_distance(units[id].pos, obj) <= 5) ++arrived;
        }
        if (alive == 0) continue;
        if (arrived * 2 >= alive) {
            if (f.dwell_until == 0) f.dwell_until = time_min + 180 + rng_.range_int(0, 240);
            else if (time_min >= f.dwell_until) {
                // Next town within ~60 km.
                std::vector<int> options;
                for (int i = 0; i < (int)map.settlements.size(); ++i) {
                    int d = hex_distance(map.settlements[i].pos, obj);
                    if (d >= 20 && d <= 120 && reachable(map.settlements[i].pos, obj)) options.push_back(i);
                }
                if (!options.empty()) f.objective = options[rng_.range_int(0, (int)options.size() - 1)];
                f.dwell_until = 0;
            }
        }
    }

    for (auto &u : units) {
        if (!u.alive || u.side == SIDE_PLAYER || time_min < u.ai_next) continue;
        u.ai_next = time_min + 15 + rng_.range_int(0, 5);
        if (u.militia || u.type == U_TRUCK) continue; // a garrison holds its town; trucks run their routes
        if (u.pending.active || (u.order == O_RETREAT && u.moving()) || u.mounting) continue;
        const auto &ti = unit_type_info(u.type);
        const Formation &f = formations[u.formation];
        // Shaken, shot-up or empty units don't press forward: they pull back from anything
        // close and sit to recover (and rearm from their own trains, see update_logistics).
        if (u.morale < 35 || u.strength < 25 || u.ammo < 10) {
            bool threatened = false;
            for_units_near(u.pos, 8, [&](const Unit &o) {
                if (o.side != u.side && o.alive && seen_by(o, u.side) && hex_distance(u.pos, o.pos) <= 8)
                    threatened = true;
            });
            if (threatened && u.order != O_RETREAT) order_fall_back(u.id);
            else if (!threatened && u.moving() && u.order != O_RETREAT) order_hold(u.id);
            continue;
        }

        // React to known enemies within 12 km.
        int tgt = -1, td = 1 << 30;
        for_units_near(u.pos, 24, [&](const Unit &o) {
            if (o.side == u.side || !o.alive || !seen_by(o, u.side)) return;
            int d = hex_distance(u.pos, o.pos);
            if (d < td && d <= 24) {
                td = d;
                tgt = o.id;
            }
        });
        // Mounted infantry (Soviet practice): halted within 2 km of a known enemy, the squads
        // get out and the vehicles stay back to overwatch; with nothing seen within 5 km they
        // mount up again before moving on.
        // (Squads that can no longer all fit into the vehicles left go on as plain infantry.)
        const bool squads_out = u.dismounts >= 0 && units[u.dismounts].alive && can_mount(u);
        if (u.type == U_MECH) {
            if (tgt >= 0 && td <= 4 && !u.moving() && can_dismount(u)) {
                order_dismount(u.id);
                continue;
            }
            if (squads_out && (tgt < 0 || td > 10) && can_mount(u) && !units[u.dismounts].pending.active) {
                order_mount(u.id);
                continue;
            }
            if (squads_out) {
                if (u.moving() && tgt >= 0 && td < 6) order_hold(u.id);
                continue;
            }
        }
        // Squads whose vehicles are still running wait for them rather than wander off.
        if (u.carrier >= 0 && can_mount(u) && tgt < 0) continue;
        if (tgt >= 0) {
            if (u.type == U_ARTILLERY || u.type == U_HQ || u.type == U_RECON) {
                if (u.moving() && td < 10) order_hold(u.id);
                continue;
            }
            if (td > ti.weapon_range - 1) {
                if (!(u.moving() && hex_distance(u.dest, units[tgt].pos) <= 3)) order_move(u.id, units[tgt].pos);
            } else if (u.moving()) {
                order_hold(u.id);
            }
            continue;
        }

        if (f.objective < 0 && !f.has_target) continue;
        HexCoord obj = f.hunts_player && f.has_target ? f.target : map.settlements[f.objective].pos;
        const int *off = slot_offsets[u.slot % 12];
        HexCoord goal{obj.col + off[0], obj.row + off[1]};
        if (!map.in_bounds(goal) || map.at(goal).terrain == T_WATER) goal = obj;
        if (f.hunts_player && ((u.type == U_ARTILLERY && hex_distance(u.pos, obj) <= std::min(16, weapon_range(u) * 2 / 3)) ||
                               (u.type == U_HQ && hex_distance(u.pos, obj) <= 10))) {
            // Guns stand off about 8 km and fire from there; the HQ stays out of the fight.
            if (u.moving()) order_hold(u.id);
            continue;
        }
        if (!reachable(u.pos, goal)) continue;
        if (hex_distance(u.pos, goal) > 2 && !(u.moving() && u.dest == goal)) order_move(u.id, goal);
    }
}

void World::update_logistics() {
    // Hostile forces live off their own trains: out of the fight they slowly rearm and refuel.
    for (auto &u : units) {
        if (!u.alive || u.side == SIDE_PLAYER || u.moving()) continue;
        if (time_min - u.last_fired < 60 || time_min - u.last_hit < 60) continue;
        u.ammo = std::min(100.0f, u.ammo + 8.0f);
        u.fuel = std::min(100.0f, u.fuel + 8.0f);
    }
    // The trains work for the HQ, or once it is lost and the handover is done, for the acting
    // commander, more slowly: nobody is left whose job is to run them.
    const int hq = acting_hq(0);
    const bool acting = hq >= 0 && units[hq].type != U_HQ;
    if (acting && hq != trains_announced_)
        push_event(EV_SUPPLY, hq, true,
                   fmt("%s has taken over the company trains %s. Units halted near it resupply at %d%% of the "
                       "usual rate.",
                       units[hq].name.c_str(), place_name(units[hq].pos).c_str(), (int)(ACTING_SUPPLY_RATE * 100)));
    trains_announced_ = acting ? hq : -1;
    // Holdings first: who holds what, loyalty, militia; then the trains draw from the depot they
    // stand at, so what a convoy or a requisition brought in is handed out this same hour.
    update_weather();
    update_officers();
    update_holdings();
    update_trains_at_depot(hq);
    replace_losses(hq, acting);
    deliver_reinforcements(hq);
    update_building();
    update_garages();
    stock.personnel = 0;
    for (auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER) continue;
        const auto &ti = unit_type_info(u.type);
        if (u.militia) {
            // The town feeds and arms its own militia (small arms from the town's stores).
            u.ammo = std::min(100.0f, u.ammo + 10.0f);
            continue;
        }
        if (u.carrier >= 0) stock.personnel += u.squad_men * u.elements;          // squads on foot
        else if (u.dismounts >= 0 && units[u.dismounts].alive) stock.personnel += 3 * u.elements; // crews only
        else stock.personnel += (int)std::round(ti.crew * u.strength / 100.0f);
        // Resupply from the company train: halted near the HQ and out of the fight for 30 minutes;
        // or, away from it, from the stores of an own supply depot the unit stands at.
        const bool trains = at_trains(u, hq);
        const int depot = trains ? -1 : depot_at(u);
        if (!trains && depot < 0) continue;
        double &diesel = trains ? stock.diesel_l : holdings[depot].diesel_l;
        double &ammo = trains ? stock.ammo_t : holdings[depot].ammo_t;
        float rate = (u.resting ? 50.0f : 25.0f) * (trains && acting ? ACTING_SUPPLY_RATE : 1.0f) *
                     (in_base(u) ? BASE_REST_FACTOR : 1.0f);
        float want_fuel = std::min(rate, 100.0f - u.fuel);
        double litres = want_fuel / 100.0 * ti.fuel_litres;
        if (litres > 0 && diesel > 0) {
            double got = std::min(litres, diesel);
            diesel -= got;
            if (trains) used_diesel_l_ += got;
            u.fuel += (float)(got / ti.fuel_litres * 100.0);
            u.out_of_fuel_reported = false;
        }
        float want_ammo = std::min(rate, 100.0f - u.ammo);
        double tonnes = want_ammo / 100.0 * ti.ammo_tonnes;
        if (tonnes > 0 && ammo > 0) {
            double got = std::min(tonnes, ammo);
            ammo -= got;
            if (trains) used_ammo_t_ += got;
            u.ammo += (float)(got / ti.ammo_tonnes * 100.0);
        }
    }
    // Consumption smoothed over about a day, for the days-of-supply readout.
    stock.rate_diesel_lph = stock.rate_diesel_lph * 0.9 + used_diesel_l_ * 0.1;
    stock.rate_ammo_tph = stock.rate_ammo_tph * 0.9 + used_ammo_t_ * 0.1;
    used_diesel_l_ = used_ammo_t_ = 0;
    if ((time_min % 1440) == 6 * 60) {
        double need = stock.personnel * 1.5;
        if (stock.food_kg >= need) {
            stock.food_kg -= need;
        } else {
            stock.food_kg = 0;
            for (auto &u : units)
                if (u.alive && u.side == SIDE_PLAYER && !u.militia) u.morale = std::max(0.0f, u.morale - 10.0f);
            push_event(EV_SUPPLY, -1, true, "The company is out of food. Morale is falling.");
        }
        // Wages (MRK-07): the men on the rolls are paid from the cash; what cannot be paid is
        // owed to no one, but they notice.
        const double bill = wage_bill();
        if (bill > 0) {
            if (stock.cash >= bill) {
                stock.cash -= bill;
            } else {
                stock.cash = 0;
                for (auto &u : units)
                    if (u.alive && u.side == SIDE_PLAYER && !u.militia) u.morale = std::max(0.0f, u.morale - UNPAID_MORALE_HIT);
                push_event(EV_SUPPLY, -1, true, fmt("The company cannot pay its men (%.0f DM due). Morale is falling.", bill));
            }
        }
        // The holdings' day: taxes and food into their stores, volunteers into the pool.
        double cash_day = 0, food_day = 0;
        int towns = 0;
        for (auto &h : holdings) {
            if (h.owner < 0) continue;
            double c, f;
            daily_yield(h, c, f);
            h.cash += c;
            h.food_kg = std::min(h.food_kg + f, std::max(h.food_kg, 10.0 * f + 2000.0)); // the stores hold ten days
            if (h.kind == HK_TOWN && h.loyalty >= 50.0f)
                h.manpower = std::min(h.manpower + (int)(h.population * 0.001), (int)(h.population * 0.01));
            if (h.owner == SIDE_PLAYER) {
                cash_day += c;
                food_day += f;
                ++towns;
            }
        }
        if (towns > 0)
            push_event(EV_HOLDING, -1, false,
                       fmt("The holdings' day: %.0f DM and %.0f kg of food into their stores (%d place%s). The trains "
                           "collect it when parked there, or a supply route carries it.",
                           cash_day, food_day, towns, towns == 1 ? "" : "s"));
    }
    if (stock.diesel_l < 3000 && stock.diesel_l > 0 && time_min % 720 == 0)
        push_event(EV_SUPPLY, -1, true, fmt("Diesel is running low: %.0f litres left.", stock.diesel_l));
}

bool World::at_trains(const Unit &u, int hq) const {
    // Enemies merely being nearby don't stop the trucks; fighting does.
    const bool fighting = time_min - u.last_fired < 30 || time_min - u.last_hit < 30 || time_min - u.last_targeted < 30;
    return hq >= 0 && u.alive && !fighting && !u.moving() && hex_distance(u.pos, units[hq].pos) <= TRAINS_REACH;
}

// Replacements (MRK-10): see REPLACE_SQUADS_PER_HOUR.
int World::replacement_squads(const Unit &u) const {
    if (!u.alive || u.side != SIDE_PLAYER || u.militia) return -1;
    if (u.dismounts >= 0) {
        const Unit &d = units[u.dismounts];
        return d.embarked ? d.id : -1; // squads on foot are filled where they stand
    }
    if (u.type == U_INFANTRY) return u.id; // a rifle platoon, or squads on foot
    return -1;
}

int World::squads_short(const Unit &u) const {
    const int sid = replacement_squads(u);
    if (sid < 0) return 0;
    const Unit &s = units[sid];
    int room = s.elements_max;
    if (s.carrier >= 0 && units[s.carrier].alive) room = std::min(room, units[s.carrier].elements); // a squad a vehicle
    return std::max(0, room - s.elements);
}

int World::men_per_squad(const Unit &s) {
    if (s.squad_men > 0) return s.squad_men;
    return std::max(1, (int)std::lround((double)unit_type_info(s.type).crew / std::max(1, s.elements_max)));
}

float World::replace_rate(const Unit &u, bool acting) {
    return REPLACE_SQUADS_PER_HOUR * (u.resting ? 2.0f : 1.0f) * (acting ? ACTING_SUPPLY_RATE : 1.0f);
}

void World::replace_losses(int hq, bool acting) {
    if (hq < 0 || stock.replacements <= 0) return;
    // Whole squads: a fraction of a squad an hour (half a squad under an acting commander) comes
    // as one squad on even hours, so the rule needs no saved state.
    const bool even_hour = (time_min / 60) % 2 == 0;
    for (auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER || !at_trains(u, hq)) continue;
        int want = squads_short(u);
        if (want <= 0) continue;
        Unit &s = units[replacement_squads(u)];
        const float r = replace_rate(u, acting);
        const int rate = (int)r + ((r - (int)r > 0.01f && even_hour) ? 1 : 0);
        const int men = men_per_squad(s);
        const int n = std::min({want, rate, stock.replacements / men});
        if (n <= 0) continue;
        stock.replacements -= n * men;
        s.morale = (s.morale * s.elements + REPLACEMENT_MORALE * n) / (float)(s.elements + n);
        s.elements += n;
        s.strength = 100.0f * s.elements / s.elements_max;
        push_event(EV_SUPPLY, u.id, false,
                   fmt("%s: %d squad%s of %d men filled from the replacements (%d of %d squads; %d men left in the "
                       "pool).",
                       s.name.c_str(), n, n == 1 ? "" : "s", men, s.elements, s.elements_max, stock.replacements));
    }
}

// Reinforcements (MRK-07).
const Reinforcement *World::reinforcement_for(int unit_id) const {
    for (const auto &r : reinforcements)
        if (r.unit == unit_id) return &r;
    return nullptr;
}

int World::vehicles_short(const Unit &u) const {
    if (!u.alive || u.side != SIDE_PLAYER || u.militia || u.type == U_INFANTRY) return 0;
    if (reinforcement_for(u.id)) return 0;
    return std::max(0, u.elements_max - u.elements - vehicles_on_order(u.id)); // garage work counts too
}

int World::request_reinforcements(int unit_id, std::string *why) {
    auto refuse = [&](const char *text) {
        if (why) *why = text;
        return -1;
    };
    if (unit_id < 0 || unit_id >= (int)units.size()) return refuse("no such unit");
    const Unit &u = units[unit_id];
    if (!u.alive || u.side != SIDE_PLAYER || u.militia || u.type == U_INFANTRY) return refuse("only vehicle, gun and truck units ask for reinforcements");
    if (reinforcement_for(unit_id)) return refuse("reinforcements are already on their way");
    const int n = vehicles_short(u);
    if (n <= 0) return refuse("nothing is missing");
    if (acting_hq(0) < 0) return refuse("there is no headquarters to ask");
    Reinforcement r;
    r.unit = unit_id;
    r.count = n;
    r.asked = time_min;
    r.due = time_min + REINF_MIN_DELAY_MIN + rng_.range_int(0, REINF_EXTRA_DELAY_MIN);
    reinforcements.push_back(r);
    push_event(EV_SUPPLY, unit_id, false,
               fmt("%s: %d %s requested from the rear; they should reach the trains in %d to %d days.", u.name.c_str(), n,
                   n == 1 ? "vehicle" : "vehicles", REINF_MIN_DELAY_MIN / 1440, (REINF_MIN_DELAY_MIN + REINF_EXTRA_DELAY_MIN) / 1440));
    return (int)(r.due - time_min);
}

// ---- field garages (MRK-73) ----------------------------------------------------------------

static const GarageModel kGarageModels[] = {
    // key        DM        minutes   crew
    {"T-55A", 200000.0, 72 * 60, 4}, {"T-55AM", 220000.0, 72 * 60, 4}, {"T-55", 200000.0, 72 * 60, 4},
    {"T-54", 180000.0, 72 * 60, 4},  {"T-62", 260000.0, 84 * 60, 4},   {"BMP-1", 180000.0, 48 * 60, 3},
    {"BMP-2", 260000.0, 60 * 60, 3}, {"BTR-60PB", 80000.0, 36 * 60, 3}, {"BTR-70", 90000.0, 36 * 60, 3},
    {"MT-LB", 70000.0, 36 * 60, 2},
};

const GarageModel &garage_model(const std::string &e, int type) {
    auto alnum = [](char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); };
    for (const GarageModel &m : kGarageModels) {
        const size_t n = std::strlen(m.key);
        for (size_t at = e.find(m.key); at != std::string::npos; at = e.find(m.key, at + 1))
            if ((at == 0 || !alnum(e[at - 1])) && (at + n == e.size() || !alnum(e[at + n]))) return m;
    }
    return type == U_MECH ? kGarageModels[5] : kGarageModels[0]; // BMP-1, T-55A
}

static const char *garage_job_name(int kind) {
    static const char *n[GJ_COUNT] = {"Make up losses", "New tank platoon", "New mech platoon"};
    return kind >= 0 && kind < GJ_COUNT ? n[kind] : "?";
}

int World::vehicles_on_order(int unit_id) const {
    int n = 0;
    if (const Reinforcement *r = reinforcement_for(unit_id)) n += r->count;
    for (const auto &j : garage_jobs)
        if (j.kind == GJ_MAKE_UP && j.unit == unit_id) n += j.count - j.handed;
    return n;
}

// Fills `out` with what the order would be and returns why it can't be given ("" when it can).
std::string World::garage_option_why(int garage, int kind, int unit_id, GarageOption &out) const {
    out = GarageOption{};
    out.kind = (uint8_t)kind;
    out.unit = unit_id;
    if (kind < 0 || kind >= GJ_COUNT) return "no such work";
    if (garage < 0 || garage >= (int)holdings.size()) return "no such garage";
    const Holding &h = holdings[garage];
    if (h.kind != HK_GARAGE || h.wrecked || h.owner != SIDE_PLAYER) return "only a field garage of the company's own builds vehicles";
    if (kind == GJ_MAKE_UP) {
        if (unit_id < 0 || unit_id >= (int)units.size()) return "no such platoon";
        const Unit &u = units[unit_id];
        if (!u.alive || u.side != SIDE_PLAYER || u.militia || (u.type != U_TANK && u.type != U_MECH))
            return "the garage builds tanks and mech vehicles only";
        const GarageModel &m = garage_model(u.equipment, u.type);
        out.model = m.key;
        out.count = std::max(0, u.elements_max - u.elements - vehicles_on_order(unit_id));
        out.dm = out.count * m.dm;
        out.men = out.count * m.crew;
        out.hours = out.count * m.minutes / 60;
        if (out.count <= 0) return u.elements >= u.elements_max ? "nothing is missing" : "the vehicles missing are already on order";
    } else {
        const bool tank = kind == GJ_TANK_PLATOON;
        const GarageModel &m = tank ? kGarageModels[0] : kGarageModels[5];
        const CarrierInfo *ci = tank ? nullptr : carrier_info(m.key);
        out.model = m.key;
        out.count = tank ? GARAGE_NEW_TANKS : GARAGE_NEW_MECH;
        out.dm = out.count * m.dm;
        out.men = out.count * (m.crew + (ci ? ci->men : 0));
        out.hours = out.count * m.minutes / 60;
    }
    int queued = 0;
    for (const auto &j : garage_jobs)
        if (j.garage == garage) ++queued;
    if (queued >= GARAGE_MAX_JOBS) return fmt("the garage has %d jobs in hand already", queued);
    if (stock.cash < out.dm) return fmt("it costs DM %.0f; the company has DM %.0f", out.dm, stock.cash);
    if (stock.replacements < out.men)
        return fmt("it needs %d men from the replacement pool, which has %d: levy men in a town", out.men, stock.replacements);
    return "";
}

std::vector<GarageOption> World::garage_options(int garage) const {
    std::vector<GarageOption> out;
    GarageOption o;
    for (int k : {GJ_TANK_PLATOON, GJ_MECH_PLATOON}) {
        o.why = garage_option_why(garage, k, -1, o);
        out.push_back(o);
    }
    for (const auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER || u.militia || (u.type != U_TANK && u.type != U_MECH)) continue;
        if (u.elements >= u.elements_max) continue;
        o.why = garage_option_why(garage, GJ_MAKE_UP, u.id, o);
        out.push_back(o);
    }
    return out;
}

std::string World::order_garage_job(int garage, int kind, int unit_id) {
    GarageOption o;
    const std::string why = garage_option_why(garage, kind, unit_id, o);
    if (!why.empty()) return why;
    const GarageModel &m = garage_model(o.model, kind == GJ_MECH_PLATOON ? U_MECH : U_TANK);
    GarageJob j;
    j.garage = garage;
    j.kind = (uint8_t)kind;
    j.unit = kind == GJ_MAKE_UP ? unit_id : -1;
    j.count = o.count;
    j.ordered = time_min;
    j.dm_each = m.dm;
    j.minutes_each = m.minutes;
    j.crew_each = m.crew;
    j.squad_men = o.men - o.count * m.crew;
    j.model = o.model;
    stock.cash -= o.dm;
    stock.replacements -= o.men;
    garage_jobs.push_back(j);
    const Holding &h = holdings[garage];
    const std::string what = kind == GJ_MAKE_UP ? fmt("%d %s for %s", o.count, o.model.c_str(), units[unit_id].name.c_str())
                                                : fmt("a %s (%dx %s)", kind == GJ_TANK_PLATOON ? "tank platoon" : "mech platoon", o.count, o.model.c_str());
    push_event(EV_SUPPLY, j.unit, false,
               fmt("The %s orders %s: DM %.0f paid, %d men from the replacement pool, about %d days' work.", h.name.c_str(),
                   what.c_str(), o.dm, o.men, (o.hours + 23) / 24));
    return "";
}

bool World::cancel_garage_job(int index) {
    if (index < 0 || index >= (int)garage_jobs.size()) return false;
    const GarageJob j = garage_jobs[index];
    const int begun = j.built + (j.due >= 0 ? 1 : 0);
    const int unbuilt = std::max(0, j.count - begun);
    const int men_back = (j.count - j.handed) * j.crew_each + (j.kind == GJ_MECH_PLATOON ? j.squad_men : 0);
    stock.cash += unbuilt * j.dm_each;
    stock.replacements += men_back;
    garage_jobs.erase(garage_jobs.begin() + index);
    const std::string garage = j.garage >= 0 && j.garage < (int)holdings.size() ? holdings[j.garage].name : std::string("garage");
    push_event(EV_SUPPLY, j.unit, false,
               fmt("%s: %s cancelled. DM %.0f and %d men come back%s.", garage.c_str(), garage_job_name(j.kind), unbuilt * j.dm_each,
                   men_back, begun > 0 ? "; what was begun or built is lost to the books" : ""));
    return true;
}

void World::update_garages() {
    // Work: per garage, the first job still to build gets an hour on its vehicle in work.
    for (int g = 0; g < (int)holdings.size(); ++g) {
        const Holding &h = holdings[g];
        if (h.kind != HK_GARAGE || h.wrecked || h.owner != SIDE_PLAYER) continue;
        for (auto &j : garage_jobs) {
            if (j.garage != g || j.built >= j.count) continue;
            if (j.due < 0) {
                j.due = time_min + j.minutes_each;
            } else if (time_min >= j.due) {
                ++j.built;
                j.due = j.built < j.count ? time_min + j.minutes_each : -1;
                if (j.kind == GJ_MAKE_UP && j.unit >= 0 && j.unit < (int)units.size())
                    push_event(EV_SUPPLY, j.unit, false,
                               fmt("The %s has a %s ready for %s: it waits there for the platoon (%d of %d).", h.name.c_str(),
                                   j.model.c_str(), units[j.unit].name.c_str(), j.built, j.count));
                else if (j.built < j.count)
                    push_event(EV_SUPPLY, -1, false,
                               fmt("The %s: %s %d of %d done for the new platoon.", h.name.c_str(), j.model.c_str(), j.built, j.count));
            }
            break; // one vehicle at a time
        }
    }
    // Finished work: new platoons join; vehicles go to their platoon when it stands at the garage.
    for (size_t i = 0; i < garage_jobs.size();) {
        GarageJob &j = garage_jobs[i];
        const Holding &h = holdings[j.garage];
        if (h.wrecked || h.owner != SIDE_PLAYER) { // the work and what was paid for it are lost
            push_event(EV_SUPPLY, j.unit, true, fmt("The work at the %s is lost with the garage: %s.", h.name.c_str(), garage_job_name(j.kind)));
            garage_jobs.erase(garage_jobs.begin() + (long)i);
            continue;
        }
        if (j.kind != GJ_MAKE_UP) {
            if (j.built < j.count) {
                ++i;
                continue;
            }
            const bool tank = j.kind == GJ_TANK_PLATOON;
            const UnitType type = tank ? U_TANK : U_MECH;
            int n = 1;
            for (const auto &o : units)
                if (o.side == SIDE_PLAYER && o.type == type && o.carrier < 0) ++n;
            static const char *ord[] = {"1st", "2nd", "3rd"};
            const std::string name = fmt("%s %s", n <= 3 ? ord[n - 1] : fmt("%dth", n).c_str(), tank ? "Tank" : "Mech");
            int f = 0;
            for (int k = 0; k < (int)formations.size(); ++k)
                if (formations[k].side == SIDE_PLAYER) { f = k; break; }
            std::vector<int> taken;
            for (const auto &o : units)
                if (o.alive) taken.push_back(map.index(o.pos));
            const int id = spawn(f, SIDE_PLAYER, type, name, fmt("%dx %s", j.count, j.model.c_str()), h.pos, taken);
            Unit &u = units[id];
            u.morale = GARAGE_NEW_MORALE;
            u.readiness = GARAGE_NEW_READINESS;
            u.ai_next = time_min;
            // Fuel and ammunition from the company's stores, as far as they go.
            const auto &ti = unit_type_info(type);
            const double want_l = ti.fuel_litres, want_t = ti.ammo_tonnes;
            const double l = std::min(want_l, std::max(0.0, stock.diesel_l)), t = std::min(want_t, std::max(0.0, stock.ammo_t));
            stock.diesel_l -= l;
            stock.ammo_t -= t;
            u.fuel = want_l > 0 ? (float)(100.0 * l / want_l) : 100.0f;
            u.ammo = want_t > 0 ? (float)(100.0 * t / want_t) : 100.0f;
            if (type == U_MECH) {
                add_dismounts(id);
                units[units[id].dismounts].morale = GARAGE_NEW_MORALE;
            }
            stock.personnel += j.count * j.crew_each + j.squad_men;
            rebuild_buckets();
            update_zones();
            push_event(EV_SUPPLY, id, true,
                       fmt("%s (%dx %s) is ready at the %s and joins the company%s.", name.c_str(), j.count, j.model.c_str(), h.name.c_str(),
                           u.fuel < 99.0f || u.ammo < 99.0f ? fmt(", short of fuel or ammunition (%d%% fuel, %d%% ammunition)", (int)u.fuel, (int)u.ammo).c_str() : ""));
            diary_note(fmt("%s joined the company from the %s.", name.c_str(), h.name.c_str()));
            garage_jobs.erase(garage_jobs.begin() + (long)i);
            continue;
        }
        Unit &u = units[j.unit];
        if (!u.alive) {
            push_event(EV_SUPPLY, -1, false, fmt("The vehicles the %s was building for %s have no platoon to go to.", h.name.c_str(), u.name.c_str()));
            garage_jobs.erase(garage_jobs.begin() + (long)i);
            continue;
        }
        const int ready = j.built - j.handed;
        if (ready > 0 && at_garage(u) && hex_distance(u.pos, h.pos) <= GARAGE_REACH) {
            const int n = std::min(ready, u.elements_max - u.elements);
            if (n > 0) {
                const float e = (float)u.elements;
                u.morale = (u.morale * e + REINFORCEMENT_MORALE * n) / (e + n);
                const auto &ti = unit_type_info(u.type);
                const double want_l = ti.fuel_litres * n / u.elements_max, want_t = ti.ammo_tonnes * n / u.elements_max;
                const double l = std::min(want_l, std::max(0.0, stock.diesel_l)), t = std::min(want_t, std::max(0.0, stock.ammo_t));
                stock.diesel_l -= l;
                stock.ammo_t -= t;
                const float nf = want_l > 0 ? (float)(100.0 * l / want_l) : 100.0f, na = want_t > 0 ? (float)(100.0 * t / want_t) : 100.0f;
                u.fuel = (u.fuel * e + nf * n) / (e + n);
                u.ammo = (u.ammo * e + na * n) / (e + n);
                u.elements += n;
                u.strength = 100.0f * u.elements / u.elements_max;
                stock.personnel += n * j.crew_each;
                push_event(EV_SUPPLY, u.id, true,
                           fmt("%s takes over %d %s from the %s: %d of %d vehicles.", u.name.c_str(), n, j.model.c_str(), h.name.c_str(),
                               u.elements, u.elements_max));
            }
            j.handed += ready; // a platoon with no room left keeps none of them: they stay spares
            if (n < ready)
                push_event(EV_SUPPLY, u.id, false, fmt("%s has no room for %d %s: they stay at the garage, lost to the books.",
                                                       u.name.c_str(), ready - n, j.model.c_str()));
        }
        if (j.handed >= j.count) {
            garage_jobs.erase(garage_jobs.begin() + (long)i);
            continue;
        }
        ++i;
    }
}

void World::deliver_reinforcements(int hq) {
    for (size_t i = 0; i < reinforcements.size();) {
        const Reinforcement r = reinforcements[i];
        Unit &u = units[r.unit];
        auto drop = [&]() { reinforcements.erase(reinforcements.begin() + i); };
        if (!u.alive) {
            push_event(EV_SUPPLY, -1, false, fmt("The reinforcements asked for %s have no unit to go to.", u.name.c_str()));
            drop();
            continue;
        }
        if (time_min < r.due || !((hq >= 0 && at_trains(u, hq)) || at_garage(u))) {
            ++i;
            continue;
        }
        const int n = std::min(r.count, u.elements_max - u.elements);
        if (n > 0) {
            const float e = (float)u.elements;
            u.morale = (u.morale * e + REINFORCEMENT_MORALE * n) / (e + n);
            u.fuel = (u.fuel * e + 100.0f * n) / (e + n);
            u.ammo = (u.ammo * e + 100.0f * n) / (e + n);
            u.elements += n;
            u.strength = 100.0f * u.elements / u.elements_max;
            push_event(EV_SUPPLY, u.id, false,
                       fmt("%s: %d reinforcement%s arrived at the trains and joined (%d of %d).", u.name.c_str(), n, n == 1 ? "" : "s",
                           u.elements, u.elements_max));
            diary_note(fmt("%d reinforcement%s joined %s.", n, n == 1 ? "" : "s", u.name.c_str()));
        }
        drop();
    }
}

// The strike group hunts the company: it heads for the freshest sighting any hostile has
// made, and every six hours or so gets word of where the company HQ is (locals talk).
// Three-way: each hunter hunts both of the others' main forces (the company and the other
// hunter, until that one is broken; the patrolling bands are left to the units that run into
// them). It heads for the freshest sighting of either, and the word that comes in is about
// whichever of them is nearer to it.
void World::update_hunters() {
    const bool three_way = scenario == SC_THREE_WAY;
    for (int fi = 0; fi < (int)formations.size(); ++fi) {
        Formation &f = formations[fi];
        if (!f.hunts_player) continue;
        const int me = f.side;
        auto prey = [&](const Unit &p) {
            if (!p.alive || p.side == me) return false;
            if (!three_way) return p.side == SIDE_PLAYER;
            const Formation &pf = formations[p.formation];
            return p.side == SIDE_PLAYER || (pf.hunts_player && !pf.broken);
        };
        int64_t best_t = -100000;
        HexCoord best_pos;
        for (const auto &p : units) {
            if (!prey(p)) continue;
            if (p.last_seen[me] > best_t) {
                best_t = p.last_seen[me];
                best_pos = p.last_seen_pos[me];
            }
        }
        if (best_t > f.target_time && time_min - best_t <= 180) {
            f.target = best_pos;
            f.target_time = best_t;
            f.has_target = true;
        }
        if (time_min >= f.intel_next) {
            f.intel_next = time_min + 360 + rng_.range_int(0, 120);
            // Word comes in about some part of the company (three-way: of the nearer force), not
            // necessarily its HQ.
            int prey_side = SIDE_PLAYER, prey_formation = -1;
            if (three_way) {
                int lead = acting_hq(fi);
                if (lead < 0)
                    for (int id : f.members)
                        if (units[id].alive) {
                            lead = id;
                            break;
                        }
                // The forces it could hear of: the company and each other hunter still in the
                // field, at the distance of their nearest unit. One is picked at random, the
                // nearer the likelier (weight 1 / distance^2), so the two hunters go for each
                // other about as often as for the company.
                struct Force {
                    int side, formation, dist;
                };
                std::vector<Force> forces;
                if (lead >= 0)
                    for (const auto &p : units) {
                        if (!prey(p) || p.militia) continue;
                        const int pf = p.side == SIDE_PLAYER ? -1 : p.formation;
                        const int d = hex_distance(p.pos, units[lead].pos);
                        auto it = std::find_if(forces.begin(), forces.end(), [&](const Force &x) { return x.formation == pf; });
                        if (it == forces.end()) forces.push_back({p.side, pf, d});
                        else it->dist = std::min(it->dist, d);
                    }
                double total = 0;
                for (const auto &x : forces) total += 1.0 / std::max(1.0, (double)x.dist * x.dist);
                double roll = rng_.uniform() * total;
                for (const auto &x : forces) {
                    prey_side = x.side;
                    prey_formation = x.formation;
                    roll -= 1.0 / std::max(1.0, (double)x.dist * x.dist);
                    if (roll <= 0) break;
                }
            }
            std::vector<int> own;
            for (const auto &p : units)
                if (p.alive && p.side == prey_side && !p.militia && (prey_formation < 0 || p.formation == prey_formation))
                    own.push_back(p.id);
            if (!own.empty() && time_min - f.target_time > 120) {
                HexCoord h = units[own[rng_.range_int(0, (int)own.size() - 1)]].pos;
                HexCoord guess{h.col + rng_.range_int(-4, 4), h.row + rng_.range_int(-4, 4)};
                if (!map.in_bounds(guess) || map.at(guess).terrain == T_WATER) guess = h;
                f.target = guess;
                f.target_time = time_min;
                f.has_target = true;
            }
        }
    }
}

int World::strike_formation() const {
    for (int i = 0; i < (int)formations.size(); ++i)
        if (formations[i].hunts_player) return i;
    return -1;
}

std::vector<int> World::hunter_formations() const {
    std::vector<int> out;
    for (int i = 0; i < (int)formations.size(); ++i)
        if (formations[i].hunts_player) out.push_back(i);
    return out;
}

const char *World::side_word(int side) const {
    return scenario == SC_THREE_WAY && side == SIDE_RIVAL ? "rival" : "hostile";
}

int World::effective_combat_units(int formation) const {
    if (formation < 0 || formation >= (int)formations.size()) return 0;
    int n = 0;
    for (int id : formations[formation].members) {
        const Unit &u = units[id];
        // A platoon's squads on foot count only once its vehicles no longer do.
        if (u.carrier >= 0 && units[u.carrier].alive && units[u.carrier].strength >= 30.0f) continue;
        if (u.alive && !u.militia && u.type != U_HQ && u.type != U_ARTILLERY && u.type != U_TRUCK && u.strength >= 30.0f) ++n;
    }
    return n;
}

void World::check_outcome() {
    if (outcome_ != OUT_ONGOING || formations.empty()) return;
    // Losing the HQ is not the end by itself (orders get slow and the trucks stop coming),
    // but a company with fewer than three fighting platoons is finished.
    if (effective_combat_units(0) < 3) {
        outcome_ = OUT_DEFEAT;
        outcome_text_ = hq_of(SIDE_PLAYER) < 0
                            ? "Company Murks is no longer combat effective, and its HQ is gone."
                            : "Company Murks is no longer combat effective.";
        push_event(EV_INFO, -1, true, outcome_text_);
        return;
    }
    if (scenario == SC_THREE_WAY) {
        // 1v1v1: the company wins once both of the others are broken, by its hand or each other's.
        const std::vector<int> hs = hunter_formations();
        std::vector<int> fresh, standing;
        for (int i : hs) {
            if (formations[i].start_combat > 0 && effective_combat_units(i) == 0) {
                if (!formations[i].broken) fresh.push_back(i);
            } else {
                standing.push_back(i);
            }
        }
        for (int i : fresh) formations[i].broken = true;
        if (hs.empty()) return;
        if (standing.empty()) {
            outcome_ = OUT_VICTORY;
            outcome_text_ = "The 7th Guards Remnant and Kessler's Free Corps are both broken. Company Murks holds the field.";
            push_event(EV_INFO, -1, true, outcome_text_);
            return;
        }
        for (int i : fresh)
            push_event(EV_INFO, -1, true,
                       formations[i].name + " is broken. " + formations[standing[0]].name +
                           " is still in the field.");
        return;
    }
    int sf = strike_formation();
    if (sf >= 0 && formations[sf].start_combat > 0 && effective_combat_units(sf) == 0) {
        outcome_ = OUT_VICTORY;
        outcome_text_ = formations[sf].name + " is broken. The contract is fulfilled.";
        push_event(EV_INFO, -1, true, outcome_text_);
    }
}

bool World::player_in_contact() const {
    for (const auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER) continue;
        if (time_min - u.last_fired < 15 || time_min - u.last_hit < 15 || time_min - u.last_targeted < 15) return true;
    }
    for (const auto &t : units) {
        if (!t.alive || t.side == SIDE_PLAYER || !seen_by(t, SIDE_PLAYER)) continue;
        bool near = false;
        for_units_near(t.pos, CONTACT_RANGE, [&](const Unit &o) {
            if (o.alive && o.side == SIDE_PLAYER && hex_distance(o.pos, t.pos) <= CONTACT_RANGE) near = true;
        });
        if (near) return true;
    }
    return false;
}

// ------------------------------------------------------------------------------------
// Sandbox (MRK-31)
// ------------------------------------------------------------------------------------

namespace {
struct SandboxKit {
    UnitType type;
    const char *label;
    const char *own_equip;
    const char *hostile_equip;
};
// The scenario's own kit for each kind, so placed units fight like the ones already there.
const SandboxKit kSandboxKit[World::SB_KIND_COUNT] = {
    {U_TANK, "Tank", "4x T-55A", "3x T-72M"},
    {U_MECH, "Mech", "3x BMP-1", "3x BMP-2"},
    {U_INFANTRY, "Rifle", "35 men, RPG-7", "30 men"},
    {U_RECON, "Recon", "2x BRDM-2", "BRDM-2"},
    {U_ARTILLERY, "Battery", "4x 2S1 Gvozdika", "3x 2S1"},
    {U_HQ, "HQ", "UAZ-469, R-145 radio", "BTR-60PU"},
    {U_TRUCK, "Supply Col", "6x Ural-375D", "6x Ural-375D"},
    {U_ENGINEER, "Engineers", "2x GAZ-66, tools, explosives", "2x GAZ-66, tools, explosives"},
};
} // namespace

bool World::sandbox_kit(int kind, const char **label, const char **own_equip, const char **hostile_equip) {
    if (kind < 0 || kind >= SB_KIND_COUNT) return false;
    const SandboxKit &k = kSandboxKit[kind];
    if (label) *label = k.label;
    if (own_equip) *own_equip = k.own_equip;
    // Hostile trains and engineers are not modelled yet (see sandbox_place).
    if (hostile_equip) *hostile_equip = (kind == SB_SUPPLY || kind == SB_ENGINEERS) ? nullptr : k.hostile_equip;
    return true;
}

int World::sandbox_hostile_formation() const {
    for (int i = 0; i < (int)formations.size(); ++i)
        if (formations[i].side == SIDE_HOSTILE && formations[i].name == "Sandbox Hostiles") return i;
    return -1;
}

int World::sandbox_place(int side, int kind, HexCoord at) {
    if (!sandbox || formations.empty() || kind < 0 || kind >= SB_KIND_COUNT) return -1;
    if (side != SIDE_PLAYER && side != SIDE_HOSTILE) return -1;
    if (!map.in_bounds(at)) return -1;
    if (side == SIDE_HOSTILE && (kind == SB_SUPPLY || kind == SB_ENGINEERS)) return -1; // hostile trains and engineers are not modelled yet
    int f = 0;
    if (side == SIDE_HOSTILE) {
        f = sandbox_hostile_formation();
        if (f < 0) {
            Formation nf;
            nf.name = "Sandbox Hostiles";
            nf.side = SIDE_HOSTILE;
            formations.push_back(nf);
            f = (int)formations.size() - 1;
        }
    }
    // Every hex a unit stands in is taken: the new one goes on the nearest free land hex.
    std::vector<int> taken;
    for (const auto &u : units)
        if (u.alive) taken.push_back(map.index(u.pos));
    const SandboxKit &k = kSandboxKit[kind];
    int n = 1;
    for (const auto &u : units)
        if (u.side == side && u.type == k.type && u.name.rfind(side == SIDE_PLAYER ? "S " : "SH ", 0) == 0) ++n;
    const std::string name = fmt("%s%s %d", side == SIDE_PLAYER ? "S " : "SH ", k.label, n);
    const int id = spawn(f, (int8_t)side, k.type, name, side == SIDE_PLAYER ? k.own_equip : k.hostile_equip, at, taken);
    if (map.at(units[id].pos).terrain == T_WATER) { // no land within reach of the click
        formations[f].members.pop_back();
        units.pop_back();
        return -1;
    }
    Unit &u = units[id];
    u.ai_next = time_min;
    if (k.type == U_TRUCK) {
        u.roe = ROE_RETURN;
        u.brk = BC_LIGHT;
    }
    if (side == SIDE_PLAYER) stock.personnel += unit_type_info(k.type).crew;
    if (k.type == U_MECH) add_dismounts(id);
    rebuild_buckets();
    update_zones();
    push_event(EV_INFO, id, false, fmt("Sandbox: %s placed %s.", units[id].name.c_str(), place_name(units[id].pos).c_str()));
    return id;
}

bool World::sandbox_remove(int unit_id) {
    if (!sandbox || unit_id < 0 || unit_id >= (int)units.size()) return false;
    Unit &u = units[unit_id];
    if (u.removed || (!u.alive && !u.embarked)) return false;
    // Squads go with their vehicles; squads taken off alone leave the platoon without any.
    std::vector<int> take{unit_id};
    if (u.dismounts >= 0 && !units[u.dismounts].removed) take.push_back(u.dismounts);
    if (u.carrier >= 0) {
        units[u.carrier].dismounts = -1;
        u.carrier = -1;
    }
    const std::string name = u.name;
    for (int id : take) {
        Unit &x = units[id];
        // Out of its team: a removed leader disbands the team, a member leaves it.
        if (x.group >= 0 && x.group < (int)groups.size() && groups[x.group].alive) {
            Group &g = groups[x.group];
            if (g.leader == id) {
                disband_group(x.group);
            } else {
                for (size_t k = 0; k < g.members.size(); ++k)
                    if (g.members[k] == id) {
                        g.members.erase(g.members.begin() + (long)k);
                        g.keep_dx.erase(g.keep_dx.begin() + (long)k);
                        g.keep_dy.erase(g.keep_dy.begin() + (long)k);
                        break;
                    }
                if (g.members.empty()) disband_group(x.group);
            }
        }
        x.group = -1;
        x.follow = false;
        // A supply column's route ends with it.
        for (auto &r : routes)
            if (r.convoy == id) {
                r.active = false;
                r.convoy = -1;
            }
        x.convoy_route = -1;
        if (x.militia && x.holding >= 0 && x.holding < (int)holdings.size() && holdings[x.holding].militia_unit == id)
            holdings[x.holding].militia_unit = -1;
        auto &mem = formations[x.formation].members;
        mem.erase(std::remove(mem.begin(), mem.end(), id), mem.end());
        if (x.side == SIDE_PLAYER && x.carrier < 0 && x.alive)
            stock.personnel = std::max(0, stock.personnel - unit_type_info(x.type).crew);
        x.alive = false;
        x.embarked = false;
        x.removed = true;
        x.pending.active = false;
        x.pending_stance.active = false;
        x.path.clear();
        x.path_i = 0;
        x.route.clear();
        x.wp_i = 0;
        x.dismounts = -1;
        x.carrier = -1;
    }
    rebuild_buckets();
    update_zones();
    push_event(EV_INFO, -1, false, fmt("Sandbox: %s taken off the map.", name.c_str()));
    return true;
}

bool World::set_start_time(int day, int hour) {
    if (!sandbox || clock_started_ || day < 14 || day > 20 || hour < 0 || hour > 23) return false;
    const int64_t t = (int64_t)(day - 14) * 1440 + hour * 60;
    const int64_t delta = t - time_min;
    time_min = t;
    // Orders already on their way keep their delays.
    for (auto &u : units) {
        if (u.pending.active) {
            u.pending.issued_at += delta;
            u.pending.activates_at += delta;
        }
        if (u.pending_stance.active) u.pending_stance.activates_at += delta;
        u.ai_next += delta;
    }
    return true;
}

// ------------------------------------------------------------------------------------
// Quick save / load
// ------------------------------------------------------------------------------------

namespace {
constexpr char kSaveMagic[8] = {'M', 'U', 'R', 'K', 'S', 'S', 'V', 'P'}; // v25: terrain intelligence (MRK-33); v24: the web branch merged in (v21 war diary, v22 seat of the company, v23 garage work (MRK-73), the sphere of influence) on top of v20: officers; v19: units' HQ links (MRK-36); v18: fire plans; v17: no-fire areas, danger close; v16: fire support requests and pools; v15: weather; v14: engineers (courses, building, garages and depots); v13: reinforcement requests (MRK-07); v12: civilians (MRK-34), the scenario kind (three-way)

struct SaveWriter {
    std::vector<uint8_t> b;
    bool ok = true; // shared shape with SaveReader (io_route); writing never fails
    template <typename T> void pod(const T &v) {
        static_assert(std::is_trivially_copyable<T>::value, "pod");
        const uint8_t *p = reinterpret_cast<const uint8_t *>(&v);
        b.insert(b.end(), p, p + sizeof(T));
    }
    void str(const std::string &v) {
        pod((uint32_t)v.size());
        b.insert(b.end(), v.begin(), v.end());
    }
    void ints(const std::vector<int> &v) {
        pod((uint32_t)v.size());
        for (int x : v) pod(x);
    }
};

struct SaveReader {
    const uint8_t *p, *e;
    bool ok = true;
    template <typename T> void pod(T &v) {
        if (!ok || (size_t)(e - p) < sizeof(T)) {
            ok = false;
            return;
        }
        std::memcpy(&v, p, sizeof(T));
        p += sizeof(T);
    }
    uint32_t count(size_t limit) {
        uint32_t n = 0;
        pod(n);
        if (n > limit) ok = false;
        return ok ? n : 0;
    }
    void str(std::string &v) {
        uint32_t n = count(1 << 16);
        if (!ok || (size_t)(e - p) < n) {
            ok = false;
            return;
        }
        v.assign(reinterpret_cast<const char *>(p), n);
        p += n;
    }
    void ints(std::vector<int> &v) {
        uint32_t n = count(1u << 26);
        v.resize(n);
        for (auto &x : v) pod(x);
    }
};

template <typename A> void io_route(A &a, std::vector<Waypoint> &r) {
    uint32_t n = (uint32_t)r.size();
    a.pod(n);
    if (n > (uint32_t)MAX_WAYPOINTS) {
        n = 0;
        a.ok = false;
    }
    r.resize(n);
    for (auto &w : r) {
        a.pod(w.at); a.pod(w.mode); a.pod(w.halt_min); a.pod(w.shape);
    }
}

// v11 on the civilians branch, v12 after the three-way merge: civilians (MRK-34).
template <typename A> void io_civilian(A &a, Civilian &c) {
    a.pod(c.id); a.pod(c.kind); a.pod(c.state); a.pod(c.country); a.pod(c.alive); a.pod(c.seen); a.pod(c.fleeing);
    a.pod(c.pos); a.pod(c.prev_pos); a.pod(c.home); a.pod(c.dest); a.pod(c.target);
    a.ints(c.path);
    a.pod(c.path_i); a.pod(c.progress); a.pod(c.step_cost); a.pod(c.wait_until);
}

template <typename A, typename U> void io_unit(A &a, U &u) {
    a.pod(u.id); a.pod(u.side); a.pod(u.type); a.str(u.name); a.str(u.equipment);
    a.pod(u.formation); a.pod(u.slot); a.pod(u.pos); a.pod(u.prev_pos); a.pod(u.dest);
    a.ints(u.path);
    uint64_t pi = u.path_i;
    a.pod(pi);
    u.path_i = (size_t)pi;
    a.pod(u.progress); a.pod(u.step_cost); a.pod(u.order);
    // Field by field: whole structs would carry their (uninitialised) padding into the save.
    a.pod(u.pending.active); a.pod(u.pending.kind); a.pod(u.pending.target); a.pod(u.pending.issued_at);
    a.pod(u.pending.activates_at); a.pod(u.pending.mode);
    io_route(a, u.pending.route); a.pod(u.pending.adjust);
    io_route(a, u.route); a.pod(u.wp_i); a.pod(u.wp_halt_until); a.pod(u.leg_due);
    a.pod(u.route_pause); a.pod(u.blocked_hex); a.pod(u.route_check);
    a.pod(u.last_adjust_at); a.pod(u.adjust_streak);
    a.pod(u.mode);
    a.pod(u.roe); a.pod(u.brk);
    a.pod(u.pending_stance.active); a.pod(u.pending_stance.roe); a.pod(u.pending_stance.brk);
    a.pod(u.pending_stance.activates_at); a.pod(u.pending_stance.standoff);
    a.pod(u.resting); a.pod(u.last_targeted);
    a.pod(u.elements_max); a.pod(u.elements); a.pod(u.acquired); a.pod(u.group); a.pod(u.follow);
    a.pod(u.standoff); a.pod(u.standoff_next);
    a.pod(u.strength); a.pod(u.morale); a.pod(u.fuel); a.pod(u.ammo); a.pod(u.readiness);
    a.pod(u.zone); a.pod(u.hot_until); a.pod(u.fire_cooldown); a.pod(u.last_fired); a.pod(u.last_hit);
    a.pod(u.last_target); a.pod(u.fire_pos_since); a.pod(u.displace_after);
    a.pod(u.alive); a.pod(u.out_of_fuel_reported);
    a.pod(u.carrier); a.pod(u.dismounts); a.pod(u.embarked); a.pod(u.mounting); a.pod(u.mount_at);
    a.pod(u.squad_men);
    a.pod(u.suppression); a.pod(u.supp_hold_until); a.pod(u.pinned);
    a.pod(u.seen_until); a.pod(u.last_seen); a.pod(u.last_seen_pos); a.pod(u.ai_next);
    // v7: holdings and supply.
    a.pod(u.militia); a.pod(u.holding); a.pod(u.convoy_state); a.pod(u.convoy_route);
    a.pod(u.cargo_l); a.pod(u.cargo_t); a.pod(u.cargo_kg); a.pod(u.convoy_wait_until); a.pod(u.trip_started);
    // v10: sandbox.
    a.pod(u.removed);
    // v14: engineers.
    a.pod(u.build_kind); a.pod(u.build_done); a.pod(u.build_pos);
    // v16: fire support pools.
    a.pod(u.fs_pool); a.pod(u.fs_mission);
    // v19: put under another HQ in the order of battle (MRK-36).
    a.pod(u.attached_hq);
    // v20: officers.
    a.str(u.officer); a.pod(u.temperament); a.pod(u.experience); a.pod(u.trust); a.pod(u.officer_alive);
    a.pod(u.officer_replaced_at); a.pod(u.insist); a.pod(u.gone_to_ground); a.pod(u.pending.insist);
    a.pod(u.survey_at); a.pod(u.survey_r); a.pod(u.replan_after); a.pod(u.leg_plan_min); a.pod(u.surprise_min);
    a.pod(u.leg_start); a.pod(u.leg_orig_min); a.pod(u.leg_reported); // v25: terrain intelligence (MRK-33)
}

// v25: a side's surveyed hexes (MRK-33), as runs of equal 64-bit words: mostly all-unknown or
// all-known, so a whole map of bits saves to a few kilobytes.
static void write_bits(SaveWriter &w, const std::vector<uint64_t> &b) {
    w.pod((uint32_t)b.size());
    for (size_t i = 0; i < b.size();) {
        size_t j = i + 1;
        while (j < b.size() && b[j] == b[i] && j - i < 0xFFFFFFFFu) ++j;
        w.pod((uint32_t)(j - i));
        w.pod(b[i]);
        i = j;
    }
}

static bool read_bits(SaveReader &r, std::vector<uint64_t> &b, size_t words) {
    uint32_t n = 0;
    r.pod(n);
    if (!r.ok || (n != 0 && n != words)) return false;
    b.assign(n, 0);
    for (size_t i = 0; i < n && r.ok;) {
        uint32_t run = 0;
        uint64_t v = 0;
        r.pod(run);
        r.pod(v);
        if (!r.ok || run == 0 || run > n - i) return false;
        std::fill(b.begin() + i, b.begin() + i + run, v);
        i += run;
    }
    return r.ok;
}

template <typename A, typename H> void io_holding(A &a, H &h) {
    a.pod(h.settlement); a.str(h.name); a.pod(h.pos); a.pod(h.radius); a.pod(h.kind); a.pod(h.owner);
    a.pod(h.known_owner); a.pod(h.loyalty); a.pod(h.population);
    a.pod(h.diesel_l); a.pod(h.ammo_t); a.pod(h.food_kg); a.pod(h.cash); a.pod(h.manpower);
    a.pod(h.militia_unit); a.pod(h.training); a.pod(h.training_progress); a.pod(h.contested_since);
    a.pod(h.captured_at); a.pod(h.last_fight);
    for (auto &x : h.levy_until) a.pod(x);
    a.pod(h.engineers_ready); a.pod(h.wrecked); // v14
}

template <typename A, typename R> void io_route(A &a, R &r) {
    a.pod(r.active); a.pod(r.side); a.pod(r.source); a.pod(r.dest); a.pod(r.convoy); a.pod(r.trips);
    a.pod(r.delivered_l); a.pod(r.delivered_t); a.pod(r.delivered_kg); a.pod(r.last_round_trip_min);
    a.pod(r.suspended_at);
}

template <typename A> void io_floats(A &a, std::vector<float> &v) {
    uint32_t n = (uint32_t)v.size();
    a.pod(n);
    if (n > (1u << 16)) n = 0;
    v.resize(n);
    for (auto &x : v) a.pod(x);
}

template <typename A, typename G> void io_group(A &a, G &g) {
    a.pod(g.alive); a.str(g.name); a.pod(g.side); a.pod(g.formation); a.pod(g.leader);
    a.ints(g.members);
    io_floats(a, g.keep_dx); io_floats(a, g.keep_dy);
    a.pod(g.shape); a.pod(g.spacing); a.pod(g.color); a.pod(g.has_dest); a.pod(g.dest); a.pod(g.heading);
    a.ints(g.trail);
}

template <typename A, typename F> void io_formation(A &a, F &f) {
    a.str(f.name); a.pod(f.side); a.pod(f.objective); a.pod(f.hunts_player); a.pod(f.dwell_until);
    a.ints(f.members);
    a.pod(f.has_target); a.pod(f.target); a.pod(f.target_time); a.pod(f.intel_next); a.pod(f.start_combat);
    a.pod(f.broken); // v12 (three-way)
}
} // namespace

std::vector<uint8_t> World::save_state() const {
    SaveWriter w;
    w.b.insert(w.b.end(), kSaveMagic, kSaveMagic + 8);
    w.str(map.name);
    w.pod((int32_t)map.cols());
    w.pod((int32_t)map.rows());
    w.pod(time_min); w.pod(seed); w.pod(player_home);
    w.pod(rng_.state());
    w.pod(stock.diesel_l); w.pod(stock.ammo_t); w.pod(stock.food_kg); w.pod(stock.personnel);
    w.pod(stock.cash); w.pod(stock.replacements); w.pod(stock.rate_diesel_lph); w.pod(stock.rate_ammo_tph);
    w.pod(used_diesel_l_); w.pod(used_ammo_t_);
    w.pod(stats_.kills); w.pod(stats_.losses);
    w.pod(outcome_); w.str(outcome_text_);
    w.pod(default_standoff);
    w.pod((uint32_t)formations.size());
    for (const auto &f : formations) io_formation(w, const_cast<Formation &>(f));
    w.pod((uint32_t)units.size());
    for (const auto &u : units) io_unit(w, const_cast<Unit &>(u));
    w.pod((uint32_t)groups.size());
    for (const auto &g : groups) io_group(w, const_cast<Group &>(g));
    w.pod((uint32_t)holdings.size());
    for (const auto &h : holdings) io_holding(w, const_cast<Holding &>(h));
    w.pod((uint32_t)routes.size());
    for (const auto &r : routes) io_route(w, const_cast<SupplyRoute &>(r));
    w.pod((uint32_t)markings.size());
    for (const auto &m : markings) {
        w.pod(m.kind);
        w.str(m.name);
        w.ints(m.xy);
    }
    w.pod(sandbox); w.pod(hostile_ai); w.pod(clock_started_);
    w.pod(civilians_on); w.pod(civ_rng_.state()); w.pod(civ_next_id_);
    w.pod((uint32_t)civilians.size());
    for (const auto &c : civilians) io_civilian(w, const_cast<Civilian &>(c));
    w.ints(active_towns_);
    w.pod((uint32_t)danger_.size());
    for (const auto &d : danger_) { w.pod(d.at); w.pod(d.until); }
    w.pod((uint32_t)incidents_.size());
    for (const auto &in : incidents_) { w.pod(in.at); w.pod(in.last_shot); w.pod(in.served); }
    // v21: the war diary and what it has gathered for the next entry (here, before the scenario
    // kind, so the fields after it keep their places).
    w.pod((uint32_t)diary.size());
    for (const auto &e : diary) { w.pod(e.time); w.str(e.title); w.str(e.text); }
    w.pod(diary_day_.since); w.pod(diary_day_.kills); w.pod(diary_day_.losses); w.pod(diary_day_.contacts);
    w.pod(diary_day_.home_loyalty); w.pod(diary_day_.km2);
    w.pod((uint32_t)diary_day_.notes.size());
    for (const auto &n : diary_day_.notes) w.str(n);
    w.pod(seat_stage); w.pod(cp_since); // v22
    // v25: terrain intelligence (MRK-33), also before the scenario kind.
    w.pod(terrain_intel); w.pod(reveal_player_terrain);
    for (const auto &b : surveyed_) write_bits(w, b);
    w.pod(scenario); // v12 (three-way; v11 on its own branch)
    w.pod((uint32_t)reinforcements.size()); // v13
    for (const auto &q : reinforcements) { w.pod(q.unit); w.pod(q.count); w.pod(q.asked); w.pod(q.due); }
    w.pod(weather); w.pod(ground_wet); w.pod(weather_since); w.pod(wx_rng_.state()); // v15
    w.pod(visibility_m); w.pod(temperature_c); w.pod(cloud_eighths); w.pod(weather_station);
    w.pod(next_fire_request); w.pod((uint32_t)fire_requests.size()); // v16
    for (const auto &q : fire_requests) {
        w.pod(q.id); w.pod(q.side); w.pod(q.caller); w.pod(q.pool); w.pod(q.at); w.pod(q.target); w.pod(q.player);
        w.pod(q.blind); w.pod(q.posted); w.pod(q.not_before); w.pod(q.gun); w.pod(q.cycles_left); w.pod(q.spotted);
        w.pod(q.danger_close); // v17
        w.pod(q.planned);      // v18
    }
    w.pod(off_rng_.state()); // v19
    w.pod(next_fire_plan); w.pod((uint32_t)fire_plans.size()); // v18
    for (const auto &fp : fire_plans) {
        w.pod(fp.id); w.str(fp.name); w.pod(fp.pool); w.pod((uint32_t)fp.targets.size());
        for (const auto &h : fp.targets) w.pod(h);
        w.pod(fp.cycles); w.pod(fp.at); w.pod(fp.fired_at);
    }
    // v20: the sphere of influence, in hex order so equal states save to equal bytes.
    w.pod(influence_points); w.pod(influence_km2); w.pod(influence_km2_day);
    for (const auto *m : {&infl_been_, &infl_seen_}) {
        std::vector<std::pair<int, int64_t>> v(m->begin(), m->end());
        std::sort(v.begin(), v.end());
        w.pod((uint32_t)v.size());
        for (const auto &kv : v) { w.pod((int32_t)kv.first); w.pod(kv.second); }
    }
    w.pod((uint32_t)garage_jobs.size()); // v23
    for (const auto &j : garage_jobs) {
        w.pod(j.garage); w.pod(j.kind); w.pod(j.unit); w.pod(j.count); w.pod(j.built); w.pod(j.handed); w.pod(j.due);
        w.pod(j.ordered); w.pod(j.dm_each); w.pod(j.minutes_each); w.pod(j.crew_each); w.pod(j.squad_men); w.str(j.model);
    }
    return w.b;
}

bool World::load_state(const uint8_t *data, size_t size, std::string *error) {
    auto fail = [&](const char *why) {
        if (error) *error = why;
        return false;
    };
    if (size >= 8 && std::memcmp(data, "MURKSSV", 7) == 0 && std::memcmp(data, kSaveMagic, 8) != 0)
        return fail("save is from an older version of the game");
    if (size < 8 || std::memcmp(data, kSaveMagic, 8) != 0) return fail("not a Murks 1989 save");
    SaveReader r{data + 8, data + size};
    std::string map_name;
    int32_t cols = 0, rows = 0;
    r.str(map_name);
    r.pod(cols);
    r.pod(rows);
    if (!r.ok) return fail("save is truncated");
    if (map_name != map.name || cols != map.cols() || rows != map.rows())
        return fail("save was made on a different map");
    int64_t t = 0;
    uint32_t sd = 0;
    int home = -1;
    uint64_t rs = 0;
    CompanyStock st;
    int kills = 0, losses = 0;
    Outcome oc = OUT_ONGOING;
    std::string ot;
    r.pod(t); r.pod(sd); r.pod(home); r.pod(rs);
    r.pod(st.diesel_l); r.pod(st.ammo_t); r.pod(st.food_kg); r.pod(st.personnel);
    r.pod(st.cash); r.pod(st.replacements); r.pod(st.rate_diesel_lph); r.pod(st.rate_ammo_tph);
    double used_l = 0, used_t = 0;
    r.pod(used_l); r.pod(used_t);
    r.pod(kills); r.pod(losses); r.pod(oc); r.str(ot);
    uint8_t dso = 0;
    r.pod(dso);
    std::vector<Formation> fs(r.count(4096));
    for (auto &f : fs) io_formation(r, f);
    std::vector<Unit> us(r.count(1 << 20));
    for (auto &u : us) io_unit(r, u);
    std::vector<Group> gs(r.count(4096));
    for (auto &g : gs) io_group(r, g);
    std::vector<Holding> hs(r.count(1 << 16));
    for (auto &h : hs) io_holding(r, h);
    std::vector<SupplyRoute> rts(r.count(4096));
    for (auto &x : rts) io_route(r, x);
    std::vector<Marking> mks(r.count(MAX_MARKINGS));
    for (auto &m : mks) {
        r.pod(m.kind);
        r.str(m.name);
        r.ints(m.xy);
    }
    bool sbx = false, hai = true, clk = false;
    r.pod(sbx); r.pod(hai); r.pod(clk);
    bool civ_on = true;
    uint64_t civ_rs = 0;
    int civ_next = 0;
    r.pod(civ_on); r.pod(civ_rs); r.pod(civ_next);
    std::vector<Civilian> civs(r.count(100000));
    for (auto &c : civs) io_civilian(r, c);
    std::vector<int> act;
    r.ints(act);
    std::vector<DangerMark> dng(r.count(1u << 20));
    for (auto &d : dng) { r.pod(d.at); r.pod(d.until); }
    std::vector<Incident> inc(r.count(1u << 20));
    for (auto &in : inc) { r.pod(in.at); r.pod(in.last_shot); r.pod(in.served); }
    for (int s2 : act)
        if (s2 < 0 || s2 >= (int)map.settlements.size()) r.ok = false;
    for (const auto &c : civs)
        if (c.kind >= CV_KIND_COUNT || c.state > CS_RETURNING || !map.in_bounds(c.pos) || c.home >= (int)map.settlements.size() ||
            c.dest >= (int)map.settlements.size() || c.path_i < 0 || c.path_i > (int)c.path.size())
            r.ok = false;
    for (const auto &c : civs)
        for (int idx : c.path)
            if (idx < 0 || idx >= map.cols() * map.rows()) r.ok = false;
    std::vector<DiaryEntry> dia(r.count(1u << 16));
    for (auto &e : dia) { r.pod(e.time); r.str(e.title); r.str(e.text); }
    DiaryDay dday;
    r.pod(dday.since); r.pod(dday.kills); r.pod(dday.losses); r.pod(dday.contacts);
    r.pod(dday.home_loyalty); r.pod(dday.km2);
    dday.notes.resize(r.count(1000));
    for (auto &n : dday.notes) r.str(n);
    uint8_t seat = SEAT_BILLET;
    int64_t cps = -1;
    r.pod(seat); r.pod(cps);
    if (seat > SEAT_BASE) return fail("save is truncated or corrupt");
    bool intel_on = false, intel_reveal = false; // v25: terrain intelligence (MRK-33)
    r.pod(intel_on); r.pod(intel_reveal);
    std::vector<uint64_t> svy[SIDE_COUNT];
    const size_t svy_words = ((size_t)map.hex_count() + 63) / 64;
    for (auto &b : svy)
        if (!read_bits(r, b, svy_words)) return fail("save is truncated or corrupt");
    for (const auto &b : svy)
        if (intel_on != !b.empty()) return fail("save is corrupt");
    uint8_t scn = SC_CONTRACT;
    r.pod(scn);
    uint32_t n_reinf = 0;
    r.pod(n_reinf);
    if (!r.ok || n_reinf > 100000) return fail("save is truncated or corrupt");
    std::vector<Reinforcement> reinf(n_reinf);
    for (auto &q : reinf) { r.pod(q.unit); r.pod(q.count); r.pod(q.asked); r.pod(q.due); }
    uint8_t wx = W_CLEAR;
    float wet = 0.0f;
    int64_t wx_since = 0;
    uint64_t wx_rs = 0;
    r.pod(wx); r.pod(wet); r.pod(wx_since); r.pod(wx_rs);
    float vis_m = 20000, temp_c = -99;
    int8_t cloud8 = 9;
    int32_t station = -1;
    r.pod(vis_m); r.pod(temp_c); r.pod(cloud8); r.pod(station);
    int32_t next_fr = 1;
    uint32_t n_fr = 0;
    r.pod(next_fr); r.pod(n_fr);
    if (!r.ok || n_fr > 100000) return fail("save is truncated or corrupt");
    std::vector<FireRequest> frs(n_fr);
    for (auto &q : frs) {
        r.pod(q.id); r.pod(q.side); r.pod(q.caller); r.pod(q.pool); r.pod(q.at); r.pod(q.target); r.pod(q.player);
        r.pod(q.blind); r.pod(q.posted); r.pod(q.not_before); r.pod(q.gun); r.pod(q.cycles_left); r.pod(q.spotted);
        r.pod(q.danger_close);
        r.pod(q.planned);
    }
    uint64_t off_rs = 0;
    r.pod(off_rs);
    int32_t next_fp = 1;
    uint32_t n_fp = 0;
    r.pod(next_fp); r.pod(n_fp);
    if (!r.ok || n_fp > (uint32_t)MAX_FIRE_PLANS) return fail("save is truncated or corrupt");
    std::vector<FirePlan> fps(n_fp);
    for (auto &fp : fps) {
        uint32_t nt = 0;
        r.pod(fp.id); r.str(fp.name); r.pod(fp.pool); r.pod(nt);
        if (!r.ok || nt > (uint32_t)MAX_PLAN_TARGETS) return fail("save is truncated or corrupt");
        fp.targets.resize(nt);
        for (auto &h : fp.targets) r.pod(h);
        r.pod(fp.cycles); r.pod(fp.at); r.pod(fp.fired_at);
    }
    double infl_pts = 0, infl_km2 = 0, infl_km2_day = 0;
    r.pod(infl_pts); r.pod(infl_km2); r.pod(infl_km2_day);
    std::unordered_map<int, int64_t> infl[2];
    const int64_t n_hexes = (int64_t)map.cols() * map.rows();
    for (auto &m : infl) {
        uint32_t n = 0;
        r.pod(n);
        if (!r.ok || n > (uint32_t)n_hexes) return fail("save is truncated or corrupt");
        m.reserve(n);
        for (uint32_t k = 0; k < n; ++k) {
            int32_t idx = -1;
            int64_t t = 0;
            r.pod(idx); r.pod(t);
            if (!r.ok || idx < 0 || idx >= n_hexes) return fail("save is truncated or corrupt");
            m[idx] = t;
        }
    }
    uint32_t n_gj = 0; // v23
    r.pod(n_gj);
    if (!r.ok || n_gj > 1000) return fail("save is truncated or corrupt");
    std::vector<GarageJob> gjs(n_gj);
    for (auto &j : gjs) {
        r.pod(j.garage); r.pod(j.kind); r.pod(j.unit); r.pod(j.count); r.pod(j.built); r.pod(j.handed); r.pod(j.due);
        r.pod(j.ordered); r.pod(j.dm_each); r.pod(j.minutes_each); r.pod(j.crew_each); r.pod(j.squad_men); r.str(j.model);
    }

    for (const auto &fp : fps) {
        if (fp.pool < 1 || fp.pool > FS_POOLS) return fail("save is corrupt");
        for (const auto &h : fp.targets)
            if (!map.in_bounds(h)) return fail("save is corrupt");
    }
    if (!r.ok) return fail("save is truncated or corrupt");
    for (const auto &q : frs)
        if ((q.caller < 0 && !q.planned) || q.caller >= (int)us.size() || q.target >= (int)us.size() || q.gun >= (int)us.size() ||
            q.pool < 1 || q.pool > FS_POOLS || !map.in_bounds(q.at))
            return fail("save is corrupt");
    if (wx >= W_COUNT || !(wet >= 0.0f && wet <= 1.0f) || !(vis_m > 0.0f) || station < -1 || station >= weather_station_count())
        return fail("save is corrupt");
    if (scn >= SC_COUNT) return fail("save is corrupt");
    for (const auto &q : reinf)
        if (q.unit < 0 || q.unit >= (int)us.size() || q.count <= 0) return fail("save is corrupt");
    for (const auto &j : gjs)
        if (j.garage < 0 || j.garage >= (int)hs.size() || j.kind >= GJ_COUNT || j.count <= 0 || j.count > 16 || j.built < 0 ||
            j.built > j.count || j.handed < 0 || j.handed > j.built || j.minutes_each <= 0 ||
            (j.kind == GJ_MAKE_UP ? (j.unit < 0 || j.unit >= (int)us.size()) : j.unit != -1))
            return fail("save is corrupt");
    for (const auto &f : fs)
        if (f.side < 0 || f.side >= SIDE_COUNT) return fail("save is corrupt");
    for (const auto &h : hs)
        if (h.owner < -1 || h.owner >= SIDE_COUNT || h.known_owner < -1 || h.known_owner >= SIDE_COUNT)
            return fail("save is corrupt");
    for (const auto &m : mks)
        if (!marking_ok(map, m)) return fail("save is corrupt");
    for (const auto &h : hs)
        // A garage or depot the engineers built belongs to no settlement.
        if ((h.settlement < 0 ? !holding_is_built(h.kind) : h.settlement >= (int)map.settlements.size()) || !map.in_bounds(h.pos) ||
            h.kind >= HK_COUNT || h.militia_unit >= (int)us.size())
            return fail("save is corrupt");
    for (const auto &x : rts)
        if (x.source >= (int)hs.size() || x.dest >= (int)hs.size() || x.convoy >= (int)us.size() ||
            (x.active && x.source < 0))
            return fail("save is corrupt");
    for (const auto &g : gs) {
        if (!g.alive) continue;
        if (g.leader < 0 || g.leader >= (int)us.size() || g.keep_dx.size() != g.members.size() ||
            g.keep_dy.size() != g.members.size())
            return fail("save is corrupt");
        for (int id : g.members)
            if (id < 0 || id >= (int)us.size()) return fail("save is corrupt");
    }
    for (const auto &u : us)
        if (u.group >= (int)gs.size()) return fail("save is corrupt");
    const int n_cells = map.cols() * map.rows();
    for (int i = 0; i < (int)us.size(); ++i) {
        const Unit &u = us[i];
        if (u.id != i || u.formation < 0 || u.formation >= (int)fs.size() || !map.in_bounds(u.pos) ||
            u.side < 0 || u.side >= SIDE_COUNT || u.type >= U_TYPE_COUNT || u.path_i > u.path.size() || u.elements_max <= 0 || u.elements < 0 ||
            u.elements > u.elements_max || u.carrier >= (int)us.size() || u.dismounts >= (int)us.size() ||
            u.carrier < -1 || u.dismounts < -1 || u.holding >= (int)hs.size() || u.convoy_route >= (int)rts.size() ||
            u.fs_pool < 1 || u.fs_pool > FS_POOLS)
            return fail("save is corrupt");
        for (int idx : u.path)
            if (idx < 0 || idx >= n_cells) return fail("save is corrupt");
        if (u.wp_i < 0 || u.wp_i > (int)u.route.size()) return fail("save is corrupt");
        for (const auto *r : {&u.route, &u.pending.route})
            for (const auto &wp : *r)
                if (!map.in_bounds(wp.at)) return fail("save is corrupt");
    }
    for (const auto &f : fs)
        for (int id : f.members)
            if (id < 0 || id >= (int)us.size()) return fail("save is corrupt");
    for (const auto &g : gs)
        for (int idx : g.trail)
            if (idx < 0 || idx >= n_cells) return fail("save is corrupt");
    time_min = t;
    seed = sd;
    player_home = home;
    rng_.set_state(rs);
    stock = st;
    stats_.kills = kills;
    stats_.losses = losses;
    outcome_ = oc;
    outcome_text_ = ot;
    default_standoff = dso;
    sandbox = sbx;
    hostile_ai = hai;
    clock_started_ = clk;
    civilians_on = civ_on;
    civ_rng_.set_state(civ_rs);
    civ_next_id_ = civ_next;
    civilians = std::move(civs);
    active_towns_ = std::move(act);
    danger_ = std::move(dng);
    incidents_ = std::move(inc);
    civ_rebuild_counts();
    stats_.civilians = (int)civilians.size();
    scenario = scn;
    reinforcements = std::move(reinf);
    garage_jobs = std::move(gjs);
    terrain_intel = intel_on; // MRK-33
    reveal_player_terrain = intel_reveal;
    for (int k = 0; k < SIDE_COUNT; ++k) surveyed_[k] = std::move(svy[k]);
    if (intel_on && general_elev_.size() != (size_t)map.hex_count()) build_general_elev();
    weather = wx;
    ground_wet = wet;
    weather_since = wx_since;
    wx_rng_.set_state(wx_rs);
    visibility_m = vis_m;
    temperature_c = temp_c;
    cloud_eighths = cloud8;
    weather_station = station;
    next_fire_request = next_fr;
    fire_requests = std::move(frs);
    next_fire_plan = next_fp;
    fire_plans = std::move(fps);
    off_rng_.set_state(off_rs);
    danger_built_ = -1000; // rebuilt from what each side knows at the next tick
    diary = std::move(dia);
    diary_day_ = std::move(dday);
    seat_stage = seat;
    cp_since = cps;
    influence_points = infl_pts;
    influence_km2 = infl_km2;
    influence_km2_day = infl_km2_day;
    infl_been_ = std::move(infl[0]);
    infl_seen_ = std::move(infl[1]);
    used_diesel_l_ = used_l;
    used_ammo_t_ = used_t;
    formations = std::move(fs);
    units = std::move(us);
    groups = std::move(gs);
    holdings = std::move(hs);
    routes = std::move(rts);
    markings = std::move(mks);
    events_.clear();
    rebuild_buckets();
    // As of the last hourly logistics pass, so a load doesn't announce the acting commander again.
    {
        int a = acting_hq(0, time_min - time_min % 60);
        trains_announced_ = a >= 0 && units[a].type != U_HQ ? a : -1;
    }
    return true;
}

bool World::player_in_hot_zone() const {
    for (const auto &u : units)
        if (u.alive && u.side == SIDE_PLAYER && u.zone == Z_HOT) return true;
    return false;
}

void World::visible_hexes(int unit_id, std::vector<HexCoord> &out) const {
    out.clear();
    if (unit_id < 0 || unit_id >= (int)units.size() || !units[unit_id].alive) return;
    const Unit &u = units[unit_id];
    int r = (int)effective_spot_range(u);
    for (int dr = -r; dr <= r; ++dr) {
        for (int dc = -r - 1; dc <= r + 1; ++dc) {
            HexCoord h{u.pos.col + dc, u.pos.row + dr};
            if (!map.in_bounds(h) || hex_distance(h, u.pos) > r) continue;
            if (line_of_sight(u.pos, h, 3.0f, 2.5f)) out.push_back(h);
        }
    }
}

// ------------------------------------------------------------------------------------
// The seat of the company (its home town, holdings[0])
// ------------------------------------------------------------------------------------

const char *seat_stage_name(int stage) {
    static const char *n[] = {"none", "billet", "command post", "company base"};
    return stage >= 0 && stage <= SEAT_BASE ? n[stage] : "none";
}

SeatNeeds World::seat_needs() const {
    SeatNeeds n;
    if (holdings.empty()) return n;
    const Holding &h = holdings[0];
    n.held = h.owner == SIDE_PLAYER;
    const int hq = hq_of(SIDE_PLAYER);
    n.hq = hq >= 0;
    n.hq_here = n.hq && in_place(h, units[hq].pos) && !units[hq].moving();
    n.cp_left = seat_stage >= SEAT_CP ? 0
                : cp_since >= 0      ? (int)std::max<int64_t>(0, CP_SETUP_MIN - (time_min - cp_since))
                                     : CP_SETUP_MIN;
    for (const auto &o : holdings) {
        if (o.wrecked || o.owner != SIDE_PLAYER || hex_distance(o.pos, h.pos) > BASE_REACH) continue;
        if (o.kind == HK_DEPOT) n.depot = true;
        if (o.kind == HK_GARAGE) n.garage = true;
    }
    n.militia = militia_squads(h) >= 1;
    n.loyalty = h.loyalty >= (seat_stage == SEAT_BASE ? BASE_LOYALTY_KEEP : BASE_LOYALTY);
    return n;
}

bool World::at_command_post(const Unit &hq) const {
    return seat_stage >= SEAT_CP && !holdings.empty() && hq.alive && hq.side == SIDE_PLAYER && hq.type == U_HQ &&
           in_place(holdings[0], hq.pos) && !hq.moving();
}

bool World::in_base(const Unit &u) const {
    return seat_stage == SEAT_BASE && !holdings.empty() && u.alive && u.side == SIDE_PLAYER && !u.moving() &&
           hex_distance(u.pos, holdings[0].pos) <= holdings[0].radius + BASE_REST_REACH;
}

void World::update_seat() {
    if (holdings.empty() || formations.empty()) return;
    const Holding &h = holdings[0];
    const uint8_t was = seat_stage;
    const SeatNeeds n = seat_needs();
    if (!n.held) {
        seat_stage = SEAT_NONE;
        cp_since = -1;
    } else {
        if (seat_stage == SEAT_NONE) seat_stage = SEAT_BILLET; // ours again
        if (!n.hq) {
            if (seat_stage >= SEAT_CP) seat_stage = SEAT_BILLET; // the command post went with the HQ
            cp_since = -1;
        } else if (seat_stage == SEAT_BILLET) {
            if (n.hq_here) {
                if (cp_since < 0) cp_since = time_min;
                if (time_min - cp_since >= CP_SETUP_MIN) seat_stage = SEAT_CP;
            } else {
                cp_since = -1; // moved off: setting up starts again next time
            }
        }
        if (seat_stage >= SEAT_CP) {
            const bool ready = n.depot && n.garage && n.militia && n.loyalty;
            if (seat_stage == SEAT_CP && ready) seat_stage = SEAT_BASE;
            else if (seat_stage == SEAT_BASE && !ready) seat_stage = SEAT_CP;
        }
    }
    if (seat_stage == was) return;
    const int hq = hq_of(SIDE_PLAYER);
    const char *town = h.name.c_str();
    std::string text, note;
    if (seat_stage == SEAT_NONE) {
        text = fmt("%s is lost, and with it the company's seat.", town);
        note = fmt("We lost our seat in %s.", town);
    } else if (seat_stage == SEAT_BILLET && was == SEAT_NONE) {
        text = fmt("%s is ours again: the company is back in its billet.", town);
        note = fmt("We were back in our billet in %s.", town);
    } else if (seat_stage == SEAT_BILLET) {
        text = fmt("With the HQ gone, the command post in %s is only a billet again.", town);
        note = fmt("With the HQ gone, %s went back to being a billet.", town);
    } else if (seat_stage == SEAT_CP && was == SEAT_BILLET) {
        text = fmt("%s has set up its command post in %s: masts up, wire laid, the map room open. While it stays, "
                   "orders through it go faster and its radios reach further.",
                   hq >= 0 ? units[hq].name.c_str() : "The HQ", town);
        note = fmt("%s set up its command post in %s.", hq >= 0 ? units[hq].name.c_str() : "The HQ", town);
    } else if (seat_stage == SEAT_BASE) {
        text = fmt("%s is now the company's base: a depot and a garage of our own, the town's militia and people who "
                   "stand with us. Units halted there rest and draw supplies half as fast again.",
                   town);
        note = fmt("%s became the company's base.", town);
    } else { // back to the command post from the base
        const char *why = !n.depot    ? "the depot is gone"
                          : !n.garage ? "the garage is gone"
                          : !n.militia ? "the town's militia is gone"
                                       : "the town has turned against us";
        text = fmt("%s is no longer a company base: %s.", town, why);
        note = fmt("%s stopped being a company base: %s.", town, why);
    }
    push_event(EV_HOLDING, seat_stage == SEAT_CP && was == SEAT_BILLET ? hq : -1, seat_stage < was, text);
    diary_note(note);
}

// ------------------------------------------------------------------------------------
// War diary
// ------------------------------------------------------------------------------------


std::string World::date_string_at(int64_t minutes) {
    // Day 0 is Friday 14 April 1989.
    static const char *wd[7] = {"Friday", "Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"};
    static const char *mon[12] = {"January", "February", "March", "April", "May", "June",
                                  "July", "August", "September", "October", "November", "December"};
    const int64_t d0 = std::max<int64_t>(0, minutes) / 1440;
    int64_t day = 13 + d0;
    int month = 3;
    while (day >= kMonthDays[month % 12]) {
        day -= kMonthDays[month % 12];
        month++;
    }
    return fmt("%s %d %s %d", wd[d0 % 7], (int)day + 1, mon[month % 12], 1989 + month / 12);
}

void World::diary_note(const std::string &line) {
    if (diary_day_.notes.size() < 40) diary_day_.notes.push_back(line);
}

void World::diary_start_day() {
    diary_day_.since = time_min;
    diary_day_.kills = stats_.kills;
    diary_day_.losses = stats_.losses;
    diary_day_.contacts = 0;
    diary_day_.home_loyalty = !holdings.empty() && holdings[0].owner == SIDE_PLAYER ? holdings[0].loyalty : -1.0f;
    diary_day_.km2 = influence_on() ? influence_count().km2() : 0.0;
    diary_day_.notes.clear();
}

static const char *town_mood(float loyalty) {
    return loyalty < 25 ? "sullen" : loyalty < 50 ? "wary" : loyalty < 75 ? "cooperative" : "loyal";
}

// Where the HQ is and the weather; the company and its stores; the home town and the places held.
std::string World::diary_state_lines() const {
    std::string s;
    const int hq = hq_of(SIDE_PLAYER);
    if (hq >= 0) {
        s += "The HQ is " + place_name(units[hq].pos) + ". ";
    } else {
        const int a = formations.empty() ? -1 : acting_hq(0);
        s += a >= 0 ? fmt("The HQ is gone; %s runs the trains. ", units[a].name.c_str())
                    : std::string("The HQ is gone and nobody runs the trains. ");
    }
    std::string w = weather_name(weather);
    if (!w.empty()) w[0] = (char)std::toupper((unsigned char)w[0]);
    s += w;
    if (temperature_c > -90.0f) s += fmt(", %.0f °C", temperature_c);
    s += fmt(", visibility %.0f km; the ground is %s.", visibility_m / 1000.0f,
             ground_wet > 0.6f ? "sodden" : ground_wet > 0.25f ? "soft" : "dry");
    s += "\n\n";
    // The company.
    int fit = 0, start = 0, have = 0, n = 0;
    float morale = 0;
    if (!formations.empty()) {
        fit = effective_combat_units(0);
        start = formations[0].start_combat;
        // The fighting platoons on the books (as effective_combat_units, whatever their strength).
        for (int id : formations[0].members) {
            const Unit &u = units[id];
            if (u.carrier >= 0 && units[u.carrier].alive) continue;
            if (u.alive && !u.militia && u.type != U_HQ && u.type != U_ARTILLERY && u.type != U_TRUCK) ++have;
        }
    }
    for (const auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER || u.carrier >= 0 || u.militia || u.type == U_TRUCK) continue;
        morale += u.morale;
        ++n;
    }
    morale = n ? morale / n : 0;
    s += fmt("The company: %d of its %d fighting platoon%s fit to fight%s, %d men, morale %s.", fit, have, have == 1 ? "" : "s",
             have != start ? fmt(" (%d at the start)", start).c_str() : "", stock.personnel,
             morale < 40 ? "shaken" : morale < 60 ? "tired" : morale < 80 ? "steady" : "high");
    const double dof = days_of_food();
    s += fmt(" Stores: %s L of diesel, %.0f t of ammunition, %s kg of food%s; %s DM in cash.", thousands(stock.diesel_l).c_str(),
             stock.ammo_t, thousands(stock.food_kg).c_str(), dof < 99 ? fmt(" (%.0f days)", dof).c_str() : "",
             thousands(stock.cash).c_str());
    s += "\n\n";
    // The home town and the places held.
    if (!holdings.empty()) {
        const Holding &h = holdings[0];
        if (h.owner == SIDE_PLAYER) {
            s += fmt("%s, %s: the people are %s (loyalty %.0f", h.name.c_str(),
                     seat_stage == SEAT_BASE ? "the company's base" : seat_stage == SEAT_CP ? "our command post" : "our billet",
                     town_mood(h.loyalty), h.loyalty);
            if (diary_day_.home_loyalty >= 0 && !diary.empty()) {
                const float d = h.loyalty - diary_day_.home_loyalty;
                s += std::fabs(d) < 0.5f ? ", as yesterday" : fmt(", %+.0f since yesterday", d);
            }
            s += ").";
            // What the adjutant still wants for the next stage.
            const SeatNeeds sn = seat_needs();
            if (seat_stage == SEAT_BILLET && sn.hq)
                s += sn.hq_here ? fmt(" The HQ is setting up its command post here: %d hours to go.", (sn.cp_left + 59) / 60)
                                : std::string(" The HQ has yet to set up its command post here.");
            if (seat_stage == SEAT_CP) {
                std::vector<std::string> lack;
                if (!sn.depot) lack.push_back("a supply depot");
                if (!sn.garage) lack.push_back("a field garage");
                if (!sn.militia) lack.push_back("a militia squad");
                if (!sn.loyalty) lack.push_back(fmt("people who stand with us (loyalty %.0f)", BASE_LOYALTY));
                if (!lack.empty()) {
                    std::string l = lack[0];
                    for (size_t i = 1; i < lack.size(); ++i) l += (i + 1 == lack.size() ? " and " : ", ") + lack[i];
                    s += " For a company base we still lack " + l + ".";
                }
            }
        } else {
            s += fmt("%s is no longer ours.", h.name.c_str());
        }
        int places = 0, depots = 0, garages = 0;
        for (size_t i = 1; i < holdings.size(); ++i) {
            const Holding &o = holdings[i];
            if (o.wrecked || o.owner != SIDE_PLAYER) continue;
            if (o.kind == HK_DEPOT) ++depots;
            else if (o.kind == HK_GARAGE) ++garages;
            else ++places;
        }
        std::vector<std::string> parts;
        auto count_of = [](int n, const char *one, const char *many) {
            return n == 1 ? std::string(one) : fmt("%d %s", n, many);
        };
        if (places) parts.push_back(count_of(places, "one other place", "other places"));
        if (depots) parts.push_back(count_of(depots, "a supply depot", "supply depots"));
        if (garages) parts.push_back(count_of(garages, "a field garage", "field garages"));
        if (!parts.empty()) {
            std::string what = parts[0];
            for (size_t i = 1; i < parts.size(); ++i) what += (i + 1 == parts.size() ? " and " : ", ") + parts[i];
            s += " We hold " + what + ".";
        }
    }
    return s;
}

void World::write_diary_opening() {
    DiaryEntry e;
    e.time = time_min;
    e.title = date_string_at(time_min);
    const std::string home = player_home >= 0 && player_home < (int)map.settlements.size() ? map.settlements[player_home].name : "town";
    std::string s = fmt("Company Murks takes up its billet in %s. ", home.c_str());
    const std::vector<int> hunters = hunter_formations();
    if (scenario == SC_TEST)
        s += "Our orders are to make the district ours: the town, the country round it and the roads in and out. "
             "Where we go, watch and build, we have a say.";
    else if (scenario == SC_THREE_WAY && hunters.size() > 1)
        s += fmt("Our contract: outlast the %s, coming from the east, and %s; they are at war with each other as much as "
                 "with us.", formations[hunters[0]].name.c_str(), formations[hunters[1]].name.c_str());
    else if (!hunters.empty())
        s += fmt("Our contract: break the %s, which is moving on the town from the east.", formations[hunters[0]].name.c_str());
    s += "\n\nOn strength: ";
    bool first = true;
    for (const auto &u : units) {
        if (!u.alive || u.side != SIDE_PLAYER || u.carrier >= 0 || u.militia) continue;
        s += (first ? "" : ", ") + u.name + " (" + u.equipment + ")";
        first = false;
    }
    s += ".\n\n" + diary_state_lines();
    e.text = s;
    diary.push_back(e);
    push_event(EV_INFO, -1, false, fmt("War diary opened, %s.", e.title.c_str()));
    diary_start_day();
}

void World::write_diary_day() {
    if (diary.empty()) return; // nothing opened yet (a world set up and never run)
    DiaryEntry e;
    e.time = time_min;
    e.title = date_string_at(time_min);
    const int k = stats_.kills - diary_day_.kills, l = stats_.losses - diary_day_.losses, c = diary_day_.contacts;
    const int dn = (int)(time_min / 1440);
    static const char *quiet[3] = {"A quiet day: no contact with the enemy.", "No contact with the enemy all day.",
                                   "Nothing was seen of the enemy."};
    static const char *idle[3] = {"The men rested and saw to the vehicles.", "The day went on maintenance and drill.",
                                  "The men cleaned their weapons and caught up on sleep."};
    std::string s, summary;
    if (k == 0 && l == 0 && c == 0) {
        s = quiet[dn % 3];
        summary = "a quiet day.";
    } else {
        s = fmt("%d contact report%s. ", c, c == 1 ? "" : "s");
        s += k || l ? fmt("We destroyed %d enemy unit%s and lost %d of our own.", k, k == 1 ? "" : "s", l)
                    : std::string("No losses on either side.");
        summary = fmt("%d contact%s, %d enemy destroyed, %d of ours lost.", c, c == 1 ? "" : "s", k, l);
    }
    for (const auto &n : diary_day_.notes) s += " " + n;
    if (diary_day_.notes.empty() && k == 0 && l == 0 && c == 0) s += std::string(" ") + idle[dn % 3];
    s += "\n\n" + diary_state_lines();
    if (influence_on())
        s += fmt("\n\nSphere of influence: %.0f km² (%s); %s points so far.", influence_km2,
                 std::fabs(influence_km2 - diary_day_.km2) < 0.5 ? "as yesterday"
                                                                 : fmt("%+.0f since yesterday", influence_km2 - diary_day_.km2).c_str(),
                 thousands(influence_points).c_str());
    e.text = s;
    diary.push_back(e);
    push_event(EV_INFO, -1, false, fmt("War diary, %s: %s", e.title.c_str(), summary.c_str()));
    diary_start_day();
}

// ------------------------------------------------------------------------------------
// Sphere of influence (the test scenario)
// ------------------------------------------------------------------------------------

static bool influences(const Unit &u) { return u.alive && u.side == SIDE_PLAYER && !u.embarked && !u.removed; }

// Every minute: each unit of the company holds its hex and the six around it.
void World::influence_mark_been() {
    for (const auto &u : units) {
        if (!influences(u)) continue;
        for (int dr = -INFLUENCE_REACH; dr <= INFLUENCE_REACH; ++dr)
            for (int dc = -INFLUENCE_REACH - 1; dc <= INFLUENCE_REACH + 1; ++dc) {
                const HexCoord h{u.pos.col + dc, u.pos.row + dr};
                if (!map.in_bounds(h) || hex_distance(h, u.pos) > INFLUENCE_REACH || map.at(h).terrain == T_WATER) continue;
                infl_been_[map.index(h)] = time_min;
            }
    }
}

// Every INFLUENCE_LOOK_MIN: what the company's units have in sight, by the spotting model.
void World::influence_mark_seen() {
    std::vector<HexCoord> seen;
    for (const auto &u : units) {
        if (!influences(u)) continue;
        visible_hexes(u.id, seen);
        for (const HexCoord &h : seen)
            if (map.at(h).terrain != T_WATER) infl_seen_[map.index(h)] = time_min;
    }
}

std::vector<int> World::influence_contested() const {
    std::vector<int> out;
    for (const auto &e : units) {
        if (!e.alive || e.side == SIDE_PLAYER || e.embarked || !seen_by(e, SIDE_PLAYER)) continue;
        for (int dr = -1; dr <= 1; ++dr)
            for (int dc = -2; dc <= 2; ++dc) {
                const HexCoord h{e.pos.col + dc, e.pos.row + dr};
                if (map.in_bounds(h) && hex_distance(h, e.pos) <= 1) out.push_back(map.index(h));
            }
    }
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    return out;
}

int World::influence_place_reach(const Holding &h) const {
    if (h.wrecked || h.owner != SIDE_PLAYER) return -1;
    if (holding_is_built(h.kind)) return INFLUENCE_BUILT_REACH;
    const float l = std::max(0.0f, std::min(100.0f, h.loyalty));
    // The seat reaches a hex further as a command post, two as a company base.
    const int seat = !holdings.empty() && &h == &holdings[0] && seat_stage >= SEAT_CP ? seat_stage - SEAT_BILLET : 0;
    return h.radius + (int)std::lround(INFLUENCE_LOYALTY_REACH * l / 100.0f) + seat;
}

std::vector<int> World::influence_places() const {
    std::vector<int> out;
    if (!influence_on()) return out;
    for (const auto &h : holdings) {
        const int r = influence_place_reach(h);
        if (r < 0) continue;
        for (int dr = -r; dr <= r; ++dr)
            for (int dc = -r - 1; dc <= r + 1; ++dc) {
                const HexCoord x{h.pos.col + dc, h.pos.row + dr};
                if (!map.in_bounds(x) || hex_distance(x, h.pos) > r || map.at(x).terrain == T_WATER) continue;
                out.push_back(map.index(x));
            }
    }
    std::sort(out.begin(), out.end());
    out.erase(std::unique(out.begin(), out.end()), out.end());
    return out;
}

int World::influence_at(int idx) const {
    if (!influence_on()) return INF_NONE;
    auto b = infl_been_.find(idx);
    const std::vector<int> pl = influence_places();
    const bool held = (b != infl_been_.end() && time_min - b->second < INFLUENCE_BEEN_MIN) ||
                      std::binary_search(pl.begin(), pl.end(), idx);
    auto s = infl_seen_.find(idx);
    const bool watched = s != infl_seen_.end() && time_min - s->second < INFLUENCE_SEEN_MIN;
    if (!held && !watched) return INF_NONE;
    const std::vector<int> c = influence_contested();
    if (std::binary_search(c.begin(), c.end(), idx)) return INF_CONTESTED;
    return held ? INF_HELD : INF_WATCHED;
}

InfluenceCount World::influence_count() const {
    InfluenceCount n;
    if (!influence_on()) return n;
    const std::vector<int> c = influence_contested();
    auto contested = [&](int idx) { return std::binary_search(c.begin(), c.end(), idx); };
    const std::vector<int> pl = influence_places();
    auto by_place = [&](int idx) { return std::binary_search(pl.begin(), pl.end(), idx); };
    auto been = [&](int idx) {
        auto b = infl_been_.find(idx);
        return b != infl_been_.end() && time_min - b->second < INFLUENCE_BEEN_MIN;
    };
    for (int idx : pl) { // held by the company's places
        if (contested(idx)) ++n.contested;
        else ++n.held;
        ++n.by_places;
    }
    for (const auto &kv : infl_been_) {
        if (time_min - kv.second >= INFLUENCE_BEEN_MIN || by_place(kv.first)) continue;
        if (contested(kv.first)) ++n.contested;
        else ++n.held;
    }
    for (const auto &kv : infl_seen_) {
        if (time_min - kv.second >= INFLUENCE_SEEN_MIN) continue;
        if (been(kv.first) || by_place(kv.first)) continue; // held already
        if (contested(kv.first)) ++n.contested;
        else ++n.watched;
    }
    return n;
}

void World::update_influence() {
    if (!influence_on()) return;
    influence_mark_been();
    if (time_min % INFLUENCE_LOOK_MIN == 0) influence_mark_seen();
    if (time_min % 60 != 0) return;
    // On the hour: drop what has gone stale, count, score.
    for (auto it = infl_been_.begin(); it != infl_been_.end();)
        it = time_min - it->second >= INFLUENCE_BEEN_MIN ? infl_been_.erase(it) : std::next(it);
    for (auto it = infl_seen_.begin(); it != infl_seen_.end();)
        it = time_min - it->second >= INFLUENCE_SEEN_MIN ? infl_seen_.erase(it) : std::next(it);
    const InfluenceCount n = influence_count();
    influence_km2 = n.km2();
    influence_points += influence_km2;
    if (time_min % 1440 == 6 * 60) {
        const double change = influence_km2 - influence_km2_day;
        int places = 0;
        for (const auto &h : holdings) places += influence_place_reach(h) >= 0;
        push_event(EV_INFO, -1, false,
                   fmt("Sphere of influence at 06:00: %.0f km\u00b2 (%.0f held, %.0f of it by %d place%s; %.0f watched%s), "
                       "%s%.0f km\u00b2 since yesterday; %.0f points so far.",
                       influence_km2, n.held * HEX_KM2, n.by_places * HEX_KM2, places, places == 1 ? "" : "s",
                       n.watched * HEX_KM2, n.contested ? fmt(", %.0f contested", n.contested * HEX_KM2).c_str() : "",
                       change >= 0 ? "+" : "", change, influence_points));
        influence_km2_day = influence_km2;
    }
}

} // namespace murks
