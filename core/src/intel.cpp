// Murks 1989 — terrain intelligence: fog of war for the ground itself (work board MRK-33).
//
// Each side knows the map in two levels. The general sheet (about 1:1,000,000) is known
// everywhere from the start: water, main roads, major rivers, towns of GENERAL_TOWN_POP and
// more, and heights smoothed over 5 km. Everything else is known only where the side has
// surveyed: one bit per hex and side. Orders are planned on what the side knows
// (World::move_cost with planning, route_estimate, the route previews); the unit drives the
// true ground, and when it finds the ground ahead worse than it planned it re-plans its leg
// on its own (check_surprise).
#include "murks/sim.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdarg>
#include <cstdio>

namespace murks {

// printf into a std::string (sim.cpp keeps its own fmt to itself).
static std::string fmt(const char *f, ...) {
    char buf[512];
    va_list ap;
    va_start(ap, f);
    std::vsnprintf(buf, sizeof buf, f, ap);
    va_end(ap);
    return buf;
}

// What the general sheet shows of a hex, one byte per hex so the pathfinder reads it fast.
enum : uint8_t { GC_WATER = 1, GC_TOWN = 2, GC_ROAD = 4, GC_RIVER = 8, GC_BRIDGE = 16 };

void World::set_terrain_intel(bool on) {
    terrain_intel = on;
    const size_t words = ((size_t)map.hex_count() + 63) / 64;
    for (auto &b : surveyed_) b.assign(on ? words : 0, 0);
    if (on && general_elev_.size() != (size_t)map.hex_count()) build_general_elev();
    for (auto &u : units) {
        u.survey_at = {-1, -1};
        u.survey_r = 0;
    }
}

// Heights as the general sheet gives them: each GENERAL_ELEV_BLOCK x GENERAL_ELEV_BLOCK block
// of land averaged, and blended between block centres, so a hill shows as a gentle rise and a
// valley as a gentle dip, and nothing as a slope the size of a hex.
void World::build_general_elev() {
    const int cols = map.cols(), rows = map.rows(), B = GENERAL_ELEV_BLOCK;
    const int bc = (cols + B - 1) / B, br = (rows + B - 1) / B;
    std::vector<double> sum((size_t)bc * br, 0.0);
    std::vector<int> n((size_t)bc * br, 0);
    for (int r = 0; r < rows; ++r)
        for (int c = 0; c < cols; ++c) {
            const Hex &h = map.at(c, r);
            if (h.terrain == T_WATER) continue;
            const size_t k = (size_t)(r / B) * bc + c / B;
            sum[k] += std::max<int>(0, h.elev);
            ++n[k];
        }
    std::vector<float> mean((size_t)bc * br, 0.0f);
    for (size_t k = 0; k < mean.size(); ++k) mean[k] = n[k] ? (float)(sum[k] / n[k]) : 0.0f;
    // A block that is all water takes its land neighbours' height, so the coast doesn't dip.
    for (int by = 0; by < br; ++by)
        for (int bx = 0; bx < bc; ++bx) {
            const size_t k = (size_t)by * bc + bx;
            if (n[k]) continue;
            double s = 0;
            int m = 0;
            for (int dy = -1; dy <= 1; ++dy)
                for (int dx = -1; dx <= 1; ++dx) {
                    const int x = bx + dx, y = by + dy;
                    if (x < 0 || y < 0 || x >= bc || y >= br || !n[(size_t)y * bc + x]) continue;
                    s += mean[(size_t)y * bc + x];
                    ++m;
                }
            mean[k] = m ? (float)(s / m) : 0.0f;
        }
    general_elev_.assign((size_t)map.hex_count(), 0);
    general_cls_.assign((size_t)map.hex_count(), 0);
    for (int i = 0; i < map.hex_count(); ++i) {
        const Hex &h = map.at_index(i);
        uint8_t k = 0;
        if (h.terrain == T_WATER) k |= GC_WATER; // coast, lakes and the big rivers are on any map
        else if (h.terrain == T_URBAN && h.settlement != NO_SETTLEMENT && h.settlement < map.settlements.size() &&
                 map.settlements[h.settlement].population >= GENERAL_TOWN_POP)
            k |= GC_TOWN; // a big town's outline
        // Main roads (a road step needs F_ROAD on both ends, so only main road to main road
        // counts; the edges are the map's own); main and branch railways are not told apart, so
        // rail is left out; major rivers.
        if (h.features & F_MAJOR_ROAD) k |= GC_ROAD;
        if (h.features & F_MAJOR_RIVER) k |= GC_RIVER;
        if ((h.features & F_BRIDGE) && (h.features & F_MAJOR_ROAD)) k |= GC_BRIDGE;
        general_cls_[i] = k;
    }
    auto block = [&](int x, int y) {
        x = std::clamp(x, 0, bc - 1);
        y = std::clamp(y, 0, br - 1);
        return mean[(size_t)y * bc + x];
    };
    for (int r = 0; r < rows; ++r)
        for (int c = 0; c < cols; ++c) {
            // Bilinear between the four nearest block centres.
            const float fx = (c + 0.5f) / B - 0.5f, fy = (r + 0.5f) / B - 0.5f;
            const int x0 = (int)std::floor(fx), y0 = (int)std::floor(fy);
            const float tx = fx - x0, ty = fy - y0;
            const float e = block(x0, y0) * (1 - tx) * (1 - ty) + block(x0 + 1, y0) * tx * (1 - ty) +
                            block(x0, y0 + 1) * (1 - tx) * ty + block(x0 + 1, y0 + 1) * tx * ty;
            general_elev_[map.index(c, r)] = (int16_t)std::lround(e);
        }
}

int World::general_elev(int idx) const {
    if ((size_t)idx < general_elev_.size()) return general_elev_[idx];
    return map.at_index(idx).elev;
}

Hex World::general_hex(int idx) const {
    const Hex &h = map.at_index(idx);
    const uint8_t k = (size_t)idx < general_cls_.size() ? general_cls_[idx] : 0;
    Hex g;
    g.elev = (int16_t)general_elev(idx);
    g.settlement = NO_SETTLEMENT;
    g.cover = 0;
    g.terrain = (k & GC_WATER) ? T_WATER : (k & GC_TOWN) ? T_URBAN : T_OPEN; // else: assumed open ground
    if (k & GC_TOWN) {
        g.cover = h.cover;
        g.settlement = h.settlement;
    }
    uint16_t f = (uint16_t)(h.features & ~(uint16_t)((1u << kNetShift[0]) - 1)); // the edge bits stay
    if (k & GC_ROAD) f |= (uint16_t)(F_ROAD | F_MAJOR_ROAD);
    if (k & GC_RIVER) f |= (uint16_t)(F_RIVER | F_MAJOR_RIVER);
    if (k & GC_BRIDGE) f |= F_BRIDGE;
    g.features = f;
    return g;
}

Hex World::known_hex(int side, int idx) const {
    if (surveyed(side, idx)) return map.at_index(idx);
    return general_hex(idx);
}

float World::known_step_minutes(int side, int mob, int mode, int from_idx, int to_idx, bool planning,
                                bool off_road) const {
    const bool ka = surveyed(side, from_idx), kb = surveyed(side, to_idx);
    if (ka && kb) return step_minutes(mob, mode, from_idx, to_idx, !off_road && road_step(from_idx, to_idx), planning);
    // The pathfinder's hot path: read the general sheet's byte rather than build its hex.
    auto sheet_features = [&](int idx) -> uint16_t {
        const uint8_t k = (size_t)idx < general_cls_.size() ? general_cls_[idx] : 0;
        return (uint16_t)(((k & GC_ROAD) ? (F_ROAD | F_MAJOR_ROAD) : 0) | ((k & GC_RIVER) ? (F_RIVER | F_MAJOR_RIVER) : 0));
    };
    Hex a, b;
    a.features = ka ? map.at_index(from_idx).features : sheet_features(from_idx);
    if (kb) {
        const Hex &t = map.at_index(to_idx);
        b.terrain = t.terrain;
        b.features = t.features;
    } else {
        const uint8_t k = (size_t)to_idx < general_cls_.size() ? general_cls_[to_idx] : 0;
        b.terrain = (k & GC_WATER) ? T_WATER : (k & GC_TOWN) ? T_URBAN : T_OPEN;
        b.features = sheet_features(to_idx);
    }
    // The slope from one sheet: true heights against smoothed ones would invent a slope at
    // every edge of the surveyed ground.
    a.elev = (int16_t)general_elev(from_idx);
    b.elev = (int16_t)general_elev(to_idx);
    const bool road = !off_road && (a.features & F_ROAD) && (b.features & F_ROAD) && road_step(from_idx, to_idx);
    return step_minutes_hex(mob, mode, a, b, road, planning);
}

int World::known_sight_block(int side, HexCoord a, HexCoord b, float eye, float target) const {
    if (!terrain_intel) return sight_block(a, b, eye, target);
    thread_local std::vector<HexCoord> line;
    hex_line(a, b, line);
    const int n = (int)line.size() - 1;
    if (n <= 1) return -1;
    bool all_known = true;
    for (const HexCoord &h : line)
        if (map.in_bounds(h) && !surveyed(side, map.index(h))) {
            all_known = false;
            break;
        }
    if (all_known) return sight_block(a, b, eye, target);
    auto ground = [&](HexCoord h) { return (float)std::max<int>(0, known_hex(side, map.index(h)).elev); };
    if (!map.in_bounds(a) || !map.in_bounds(b)) return -2;
    const float ea = ground(a) + eye, eb = ground(b) + target;
    for (int i = 1; i < n; ++i) {
        if (!map.in_bounds(line[i])) return -2;
        const Hex h = known_hex(side, map.index(line[i]));
        const float obstacle = std::max<int>(0, h.elev) + h.cover;
        const float ray = ea + (eb - ea) * ((float)i / n);
        if (obstacle > ray) return i;
    }
    return -1;
}

float World::expected_cost(const Unit &u, int from_idx, int to_idx) const {
    if (map.at_index(to_idx).terrain == T_WATER) return -1;
    return known_step_minutes(u.side, unit_type_info(u.type).mobility, u.mode, from_idx, to_idx, false);
}

static inline bool set_bit(std::vector<uint64_t> &b, int idx) {
    uint64_t &w = b[(size_t)idx >> 6];
    const uint64_t m = 1ull << (idx & 63);
    if (w & m) return false;
    w |= m;
    return true;
}

int World::survey_radius(int side, HexCoord at, int radius) {
    if (!terrain_intel || side < 0 || side >= SIDE_COUNT || !map.in_bounds(at)) return 0;
    auto &b = surveyed_[side];
    int added = 0;
    for (int dr = -radius; dr <= radius; ++dr)
        for (int dc = -radius - 1; dc <= radius + 1; ++dc) {
            const HexCoord h{at.col + dc, at.row + dr};
            if (!map.in_bounds(h) || hex_distance(h, at) > radius) continue;
            added += set_bit(b, map.index(h));
        }
    return added;
}

int World::survey_from(int side, HexCoord at, float range, std::vector<int> *fresh) {
    if (!terrain_intel || side < 0 || side >= SIDE_COUNT || !map.in_bounds(at)) return 0;
    auto &b = surveyed_[side];
    int added = 0;
    auto mark = [&](HexCoord h) {
        const int idx = map.index(h);
        if (!set_bit(b, idx)) return;
        ++added;
        if (fresh) fresh->push_back(idx);
    };
    mark(at);
    for (int d = 0; d < 6; ++d) // the ground one stands on and the next few hundred metres
        if (map.in_bounds(neighbor(at, d))) mark(neighbor(at, d));
    const int r = (int)range;
    for (int dr = -r; dr <= r; ++dr)
        for (int dc = -r - 1; dc <= r + 1; ++dc) {
            const HexCoord h{at.col + dc, at.row + dr};
            if (!map.in_bounds(h) || hex_distance(h, at) > r) continue;
            const int idx = map.index(h);
            if ((b[(size_t)idx >> 6] >> (idx & 63)) & 1) continue; // known already: no sight line
            // The ground, or the top of what stands on it (a wood's canopy, a village's roofs),
            // by the spotting model's own sight line, scattered woods and all.
            const float target = std::max(1.0f, (float)map.at(h).cover);
            if (sight_block(at, h, SPOT_EYE_M, target) != -1) continue;
            mark(h);
        }
    return added;
}

void World::reveal_terrain(int side) {
    if (!terrain_intel || side < 0 || side >= SIDE_COUNT) return;
    auto &b = surveyed_[side];
    std::fill(b.begin(), b.end(), ~0ull);
}

int World::surveyed_count(int side) const {
    if (!terrain_intel || side < 0 || side >= SIDE_COUNT) return map.hex_count();
    if (side == SIDE_PLAYER && reveal_player_terrain) return map.hex_count();
    int n = 0;
    const auto &b = surveyed_[side];
    for (size_t i = 0; i < b.size(); ++i) {
        uint64_t w = b[i];
        if (i + 1 == b.size() && (map.hex_count() & 63)) w &= (1ull << (map.hex_count() & 63)) - 1;
        n += __builtin_popcountll(w);
    }
    return n;
}

// What a unit says it found, in a sentence.
static const char *found_name(const Hex &h) {
    switch (h.terrain) {
        case T_WATER: return "water";
        case T_FOREST: return "woods";
        case T_WETLAND: return "marsh";
        case T_URBAN: return "a built-up area";
        case T_MIXED: return "hedgerows and copses";
        default: return "steep or broken ground";
    }
}

static float leg_left_minutes(const World &w, const Unit &u) {
    float cost = 0;
    int from = w.map.index(u.pos);
    for (size_t i = u.path_i; i < u.path.size(); ++i) {
        cost += std::max(0.0f, w.expected_cost(u, from, u.path[i]));
        from = u.path[i];
    }
    return cost;
}

static bool surveys(const Unit &u) { return u.alive && !u.embarked && !u.removed; }

void World::survey_unit(Unit &u, std::vector<int> *fresh) {
    const auto t0 = std::chrono::steady_clock::now();
    const float range = effective_spot_range(u);
    survey_from(u.side, u.pos, range, fresh);
    const double dt = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    stats_.intel_ms += dt;
    stats_.survey_ms += dt;
    u.survey_at = u.pos;
    u.survey_r = range;
}

static int place_survey_hexes(const Holding &h) {
    return h.kind == HK_TOWN ? SURVEY_TOWN_HEXES : SURVEY_PLACE_HEXES;
}

void World::init_intel() {
    set_terrain_intel(true);
    // What the side's own places tell it (the home town among them).
    for (const auto &h : holdings)
        if (h.owner >= 0 && !h.wrecked) survey_radius(h.owner, h.pos, place_survey_hexes(h));
    // The AI sides are local forces: they start knowing their operating area.
    for (const auto &u : units)
        if (surveys(u) && u.side != SIDE_PLAYER) survey_radius(u.side, u.pos, SURVEY_AI_START_HEXES);
    for (auto &u : units)
        if (surveys(u)) survey_unit(u, nullptr);
}

// Every SURVEY_PASS_MIN minutes: units that have not surveyed from where they stand (or can
// now see further: dawn, the fog lifting) do it, and every held place adds its surroundings
// (a place just taken teaches its new owner the ground around it; losing it keeps that).
void World::update_intel() {
    if (!terrain_intel) return;
    for (auto &u : units) {
        if (!surveys(u)) continue;
        if (u.survey_at == u.pos && effective_spot_range(u) <= u.survey_r + 0.01f) continue;
        survey_unit(u, nullptr);
    }
    for (const auto &h : holdings)
        if (h.owner >= 0 && !h.wrecked) survey_radius(h.owner, h.pos, place_survey_hexes(h));
}

// A unit that has just surveyed new ground looks at what is left of its leg: where the ground
// turns out worse than it planned on (a wood where the sheet showed nothing, marsh, a slope, a
// lake with no way across), and the leg would cost more than SURPRISE_REPLAN_FRAC more than it
// expected, the unit plans the leg again from here on what it now knows. Its own initiative, a
// standing procedure: no command delay, the waypoints stay as ordered. Better ground than
// planned changes nothing: the unit just gets there sooner.
void World::check_surprise(Unit &u, const std::vector<int> &fresh, bool may_search) {
    if (fresh.empty() || !u.moving() || u.follow || u.mode == MV_ASSAULT) return;
    const auto t0 = std::chrono::steady_clock::now();
    struct Timer {
        World &w;
        std::chrono::steady_clock::time_point t0;
        ~Timer() { w.stats_.intel_ms += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count(); }
    } timer{*this, t0};
    auto &bits = surveyed_[u.side];
    auto is_fresh = [&](int idx) { return std::binary_search(fresh.begin(), fresh.end(), idx); };
    // Before: the same steps with the fresh hexes still unknown.
    for (int idx : fresh) bits[(size_t)idx >> 6] &= ~(1ull << (idx & 63));
    std::vector<float> old_step;
    old_step.reserve(u.path.size() - u.path_i);
    int from = map.index(u.pos);
    for (size_t i = u.path_i; i < u.path.size(); ++i) {
        const float c = expected_cost(u, from, u.path[i]);
        old_step.push_back(c);
        from = u.path[i];
    }
    for (int idx : fresh) bits[(size_t)idx >> 6] |= 1ull << (idx & 63);
    float after = 0, worse = 0;
    bool blocked = false;
    int worst = -1;
    float worst_d = 0;
    from = map.index(u.pos);
    for (size_t i = u.path_i, k = 0; i < u.path.size(); ++i, ++k) {
        const int to = u.path[i];
        float c = old_step[k];
        if (is_fresh(from) || is_fresh(to)) {
            c = expected_cost(u, from, to);
            if (c < 0) {
                blocked = true;
                worst = to;
                break;
            }
            const float d = c - std::max(0.0f, old_step[k]);
            if (d > 0) worse += d;
            if (d > worst_d) {
                worst_d = d;
                worst = to;
            }
        }
        after += std::max(0.0f, c);
        from = to;
    }
    u.surprise_min += worse;
    // Worse ground re-plans the leg once the surprises add up, but not again within
    // SURPRISE_WORSE_MIN of the last re-plan unless the way is blocked: the unit drives on what
    // it re-planned until it has seen more.
    const bool replan = blocked || (u.surprise_min > std::max(SURPRISE_REPLAN_MINUTES, SURPRISE_REPLAN_FRAC * u.leg_plan_min) &&
                                    time_min >= u.replan_after);
    if (!replan) {
        // No worse: but a road it had not known of may offer a quicker way. Looked for at most
        // every SURPRISE_BETTER_MIN, and kept only if it is quicker by what it knows now.
        if (!may_search || time_min < u.replan_after) return;
        // A road near the way ahead (within 3 hexes of the next 30), not one far off to the side.
        bool new_road = false;
        const size_t ahead = std::min(u.path.size(), u.path_i + 30);
        for (int idx : fresh) {
            const uint16_t f = map.at_index(idx).features;
            if (!(f & F_ROAD) || (f & F_MAJOR_ROAD)) continue;
            const HexCoord h = map.coord_of(idx);
            for (size_t i = u.path_i; i < ahead && !new_road; ++i)
                new_road = hex_distance(h, map.coord_of(u.path[i])) <= 3 && !(map.at_index(u.path[i]).features & F_ROAD);
            if (new_road) break;
        }
        if (!new_road) return;
        u.replan_after = time_min + SURPRISE_BETTER_MIN;
        Unit keep = u;
        const float progress = u.progress;
        replanning_ = true;
        start_path(u, keep.dest, keep.order, false);
        replanning_ = false;
        if (!u.moving() || leg_left_minutes(*this, u) > after * 0.97f) {
            const int64_t next = u.replan_after;
            u = keep; // no better: as it was
            u.replan_after = next;
            return;
        }
        u.progress = std::min(progress, std::max(0.0f, u.step_cost - 0.01f));
        ++stats_.better_replans;
        return;
    }
    // Plan the leg again to the same end, keeping what it was doing.
    const HexCoord to = u.dest;
    const OrderKind kind = u.order;
    const float progress = u.progress;
    const char *found = worst >= 0 ? found_name(map.at_index(worst)) : "broken ground";
    replanning_ = true;
    start_path(u, to, kind, false);
    replanning_ = false;
    u.replan_after = time_min + SURPRISE_WORSE_MIN;
    ++stats_.surprise_replans;
    if (!u.moving()) {
        // start_path has put it on hold; the route it was on ends here, as a leg with no route does.
        u.route.clear();
        u.wp_i = 0;
        u.wp_halt_until = -1;
        u.leg_due = false;
        u.route_pause = RP_NONE;
        if (u.side == SIDE_PLAYER)
            push_event(EV_INFO, u.id, true,
                       fmt("%s halts %s: the ground ahead is not what the map showed (%s), and it finds no way "
                           "through on what it knows.",
                           u.name.c_str(), place_name(u.pos).c_str(), found));
        return;
    }
    u.progress = std::min(progress, std::max(0.0f, u.step_cost - 0.01f));
    // Reported once a leg, when it now comes out more than SURPRISE_REPORT_FRAC longer than it
    // was planned: the time on the way so far and what is left.
    const float now = leg_left_minutes(*this, u);
    const float total = (float)(time_min - u.leg_start) + now;
    if (u.side == SIDE_PLAYER && !u.leg_reported && total > u.leg_orig_min * (1.0f + SURPRISE_REPORT_FRAC)) {
        u.leg_reported = true;
        const int mins = (int)now, more = (int)std::lround(total - u.leg_orig_min);
        const std::string where = place_name(map.coord_of(worst >= 0 ? worst : map.index(u.pos)));
        push_event(EV_INFO, u.id, false,
                   fmt("%s finds %s %s where the map showed open going, and re-routes: about %dh%02d to go, %d min "
                       "more than planned.",
                       u.name.c_str(), found, where.c_str(), mins / 60, mins % 60, more));
    }
}

} // namespace murks
