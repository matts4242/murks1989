// Murks 1989 — the simulation's C interface for WebAssembly (work board MRK-46).
//
// The web server (web/server) runs one World per game in a WebAssembly instance built from
// core/ by core/wasm/build.sh; the browser client loads the same module to read the map.
// Everything that crosses the boundary is either a number, raw bytes the caller wrote
// into memory from mk_alloc, or a JSON text left in a buffer (mk_text / mk_text_len).
//
// Fog of war is applied here, per side: mk_view(side) lists that side's own units and only
// the enemy units that side can see now (or saw within the last hour, as a last known
// position). The server sends each player nothing else about the enemy.
#include "murks/sim.hpp"
#include "murks/planning.hpp"
#include "murks/render_data.hpp"

#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cmath>
#include <cstring>
#include <deque>
#include <string>
#include <vector>

#ifdef __wasm__
#define MK_EXPORT(name) extern "C" __attribute__((export_name(#name)))
#else // the same interface for a native host (a native server later, or tests)
#define MK_EXPORT(name) extern "C"
#endif

#ifdef __wasi__
// WASI preview 1 has one thread and its libc++ has no __cxa_thread_atexit: the sight line's
// thread_local scratch vector (sim.cpp) is simply never destroyed.
extern "C" int __cxa_thread_atexit(void (*)(void *), void *, void *) { return 0; }
#endif

namespace {

murks::World *g_world = nullptr;
std::string g_text;                 // the last JSON answer
std::deque<murks::Event> g_events;  // kept for mk_events (the company's events, see MRK-47)
int64_t g_event_seq = 0;            // sequence number of g_events.front()
constexpr size_t MAX_EVENTS = 400;
constexpr int GHOST_MIN = 60;       // last known positions are shown this long

murks::World &W() {
    if (!g_world) g_world = new murks::World();
    return *g_world;
}

// Small JSON writer: enough for numbers, booleans and escaped strings.
struct Json {
    std::string s;
    bool first = true;
    void raw(const char *t) { s += t; }
    void comma() {
        if (!first) s += ',';
        first = false;
    }
    void key(const char *k) {
        comma();
        s += '"';
        s += k;
        s += "\":";
    }
    void str(const std::string &v) {
        s += '"';
        for (unsigned char c : v) {
            switch (c) {
            case '"': s += "\\\""; break;
            case '\\': s += "\\\\"; break;
            case '\n': s += "\\n"; break;
            case '\r': break;
            case '\t': s += "\\t"; break;
            default:
                if (c < 0x20) {
                    char b[8];
                    snprintf(b, sizeof b, "\\u%04x", c);
                    s += b;
                } else {
                    s += (char)c;
                }
            }
        }
        s += '"';
    }
    void num(double v) {
        char b[32];
        if (v == (double)(int64_t)v) snprintf(b, sizeof b, "%lld", (long long)v);
        else snprintf(b, sizeof b, "%.3f", v);
        s += b;
    }
    void kv(const char *k, double v) { key(k), num(v); }
    void kv(const char *k, int v) { key(k), num(v); }
    void kv(const char *k, int64_t v) { key(k), num((double)v); }
    void kv(const char *k, bool v) { key(k), s += v ? "true" : "false"; }
    void kv(const char *k, const std::string &v) { key(k), str(v); }
    void kv(const char *k, const char *v) { key(k), str(v ? v : ""); }
    void open_obj() { comma(), s += '{', first = true; }
    void open_obj(const char *k) { key(k), s += '{', first = true; }
    void close_obj() { s += '}', first = false; }
    void open_arr(const char *k) { key(k), s += '[', first = true; }
    void open_arr() { comma(), s += '[', first = true; }
    void close_arr() { s += ']', first = false; }
};

int answer(Json &j) {
    g_text.swap(j.s);
    return (int)g_text.size();
}

bool valid_side(int side) { return side >= 0 && side < murks::SIDE_COUNT; }

void collect_events() {
    for (auto &e : W().drain_events()) {
        g_events.push_back(std::move(e));
        if (g_events.size() > MAX_EVENTS) {
            g_events.pop_front();
            ++g_event_seq;
        }
    }
}

void write_unit(Json &j, const murks::World &w, const murks::Unit &u, int side, bool own, bool ghost) {
    const int64_t now = w.time_min;
    j.open_obj();
    j.kv("id", u.id);
    j.kv("side", (int)u.side);
    j.kv("type", (int)u.type);
    murks::HexCoord at = ghost ? u.last_seen_pos[side] : u.pos;
    j.kv("col", at.col);
    j.kv("row", at.row);
    if (ghost) {
        j.kv("ghost", true);
        j.kv("seen_min", (int64_t)(now - u.last_seen[side]));
        j.close_obj();
        return;
    }
    j.kv("name", u.name);
    j.kv("moving", u.moving());
    j.kv("firing", now - u.last_fired <= 2);
    j.kv("hit", now - u.last_hit <= 2);
    if (own) {
        j.kv("own", true);
        j.kv("equipment", u.equipment);
        j.kv("formation", u.formation);
        j.kv("strength", (double)u.strength);
        j.kv("morale", (double)u.morale);
        j.kv("fuel", (double)u.fuel);
        j.kv("ammo", (double)u.ammo);
        j.kv("elements", u.elements);
        j.kv("elements_max", u.elements_max);
        j.kv("order", (int)u.order);
        j.kv("mode", (int)u.mode);
        j.kv("militia", u.militia);
        j.kv("group", u.group);
        const bool in_team = u.group >= 0 && u.group < (int)w.groups.size() && w.groups[u.group].alive;
        j.kv("leader", in_team && w.groups[u.group].leader == u.id);
        j.kv("follow", in_team && u.follow);
        j.kv("delay", w.command_delay(u));
        j.kv("move_delay", w.order_delay(u, murks::O_MOVE, murks::MV_HASTY)); // what a Move order would take now
        if (u.pending.active) {
            j.kv("order_in", (int64_t)(u.pending.activates_at - now));
            j.kv("order_col", u.pending.target.col);
            j.kv("order_row", u.pending.target.row);
        }
        if (u.moving() || u.on_route()) {
            murks::HexCoord d = u.final_dest();
            j.kv("dest_col", d.col);
            j.kv("dest_row", d.row);
            // The rest of the present leg, for the route line (hex indices on the map).
            j.open_arr("path");
            for (size_t i = u.path_i; i < u.path.size(); ++i) {
                murks::HexCoord h = w.map.coord_of(u.path[i]);
                j.comma();
                j.num(h.col);
                j.s += ',';
                j.num(h.row);
            }
            j.close_arr();
        }
    }
    j.close_obj();
}

} // namespace

// ---- memory ------------------------------------------------------------------------------

MK_EXPORT(mk_alloc) void *mk_alloc(int size) { return malloc((size_t)(size > 0 ? size : 1)); }
MK_EXPORT(mk_free) void mk_free(void *p) { free(p); }
MK_EXPORT(mk_text) const char *mk_text() { return g_text.c_str(); }
MK_EXPORT(mk_text_len) int mk_text_len() { return (int)g_text.size(); }

// ---- setup -------------------------------------------------------------------------------

// Raw MURKSMAP bytes (the caller inflates the .murkz). 1 on success.
namespace {
void clear_plan_cache(); // the planning layers are the map's: rebuilt for a new one
}

MK_EXPORT(mk_load_map) int mk_load_map(const uint8_t *data, int size) {
    clear_plan_cache();
    return W().load_map(data, (size_t)size) ? 1 : 0;
}

// Procedural map for tests: chunks_x x chunks_y chunks of 64 x 64 hexes.
MK_EXPORT(mk_generate) void mk_generate(uint32_t seed, int chunks_x, int chunks_y) {
    clear_plan_cache();
    W().generate(seed, chunks_x, chunks_y);
}

MK_EXPORT(mk_setup) void mk_setup(int kind, int extra_hostile_groups) {
    W().setup_scenario(extra_hostile_groups, kind);
    collect_events();
}

// A human in the hostile seat switches the hostile AI off (it also drives the rival side in
// the three-way; per-side AI is MRK-47).
MK_EXPORT(mk_set_hostile_ai) void mk_set_hostile_ai(int on) { W().hostile_ai = on != 0; }

namespace {
// Show all hostiles (display only): the company's view draws every hostile where it is. Only
// in a sandbox; the simulation's spotting is unchanged. On by default in each new sandbox.
bool g_reveal = true;
} // namespace

// The sandbox (MRK-31 rules, MRK-57 in the browser): the scenario with tools on top, no victory
// or defeat. Set after mk_setup; saved with the game.
MK_EXPORT(mk_set_sandbox) void mk_set_sandbox(int on) {
    W().sandbox = on != 0;
    g_reveal = true;
}


// The sandbox tools, for the company's seat only and only in a sandbox. `op`:
//   1 place: a side (0 company, 1 hostile), b kind (World::SandboxKind), c col, d row -> unit id
//     (mk_text is then the new unit's name)
//   2 remove unit a (either side) -> 0
//   3 start time: a day (14-20 April 1989), b hour (0-23); only before the clock moves -> 0
//   4 hostile AI: a 0 off, 1 on -> 0
//   5 weather: a Weather kind -> 0
//   6 show all hostiles: a 0 off, 1 on -> 0
//   7 place a civilian (MRK-75): a CivKind, c col, d row -> civilian id (mk_text: its kind)
//   8 remove civilian a -> 0
// Returns -1 when not possible (mk_text says why), -2 when not the company's seat or not a sandbox.
MK_EXPORT(mk_sandbox) int mk_sandbox(int side, int op, int a, int b, int c, int d) {
    murks::World &w = W();
    g_text.clear();
    if (side != murks::SIDE_PLAYER || !w.sandbox) {
        g_text = "Only in a sandbox.";
        return -2;
    }
    switch (op) {
    case 1: {
        const char *label = nullptr, *own = nullptr, *hostile = nullptr;
        if ((a != murks::SIDE_PLAYER && a != murks::SIDE_HOSTILE) || !murks::World::sandbox_kit(b, &label, &own, &hostile)) {
            g_text = "No such unit.";
            return -1;
        }
        if (a == murks::SIDE_HOSTILE && !hostile) {
            g_text = std::string("The hostiles have no ") + (b == murks::World::SB_SUPPLY ? "supply columns" : "engineers") + " yet.";
            return -1;
        }
        if (!w.map.in_bounds({c, d})) {
            g_text = "Off the map.";
            return -1;
        }
        const int id = w.sandbox_place(a, b, {c, d});
        g_text = id < 0 ? std::string("No free land there.") : w.units[id].name;
        return id;
    }
    case 2:
        if (a < 0 || a >= (int)w.units.size() || !w.sandbox_remove(a)) {
            g_text = "Nothing to remove.";
            return -1;
        }
        return 0;
    case 3:
        if (w.clock_started()) {
            g_text = "The clock has moved: the start time is set.";
            return -1;
        }
        if (!w.set_start_time(a, b)) {
            g_text = "14 to 20 April 1989, hours 0 to 23.";
            return -1;
        }
        return 0;
    case 4:
        w.hostile_ai = a != 0;
        return 0;
    case 5: {
        if (a < 0 || a >= murks::W_COUNT) return -1;
        // Rain and snow wet the ground; anything else keeps it as it is.
        const float wet = a == murks::W_RAIN ? std::max(w.ground_wet, 0.6f) : a == murks::W_SNOW ? std::max(w.ground_wet, 0.4f) : w.ground_wet;
        w.set_weather(a, wet);
        return 0;
    }
    case 6:
        g_reveal = a != 0;
        return 0;
    case 7: {
        if (a < 0 || a >= murks::CV_KIND_COUNT) {
            g_text = "No such civilian.";
            return -1;
        }
        if (!w.map.in_bounds({c, d})) {
            g_text = "Off the map.";
            return -1;
        }
        const int id = w.sandbox_place_civilian(a, {c, d});
        g_text = id < 0 ? "No land or town near there." : murks::civ_kind_name(a);
        return id;
    }
    case 8:
        if (!w.sandbox_remove_civilian(a)) {
            g_text = "Nothing to remove.";
            return -1;
        }
        return 0;
    }
    return -1;
}

// The sandbox's state for the sheet: {sandbox, clock_started, day, hour, hostile_ai, reveal,
// weather, weathers: [name], kinds: [{kind, label, own, hostile?}]}. Returns the text length.
MK_EXPORT(mk_sandbox_state) int mk_sandbox_state() {
    const murks::World &w = W();
    Json j;
    j.open_obj();
    j.kv("sandbox", w.sandbox);
    j.kv("clock_started", w.clock_started());
    j.kv("day", (int)(14 + w.time_min / 1440));
    j.kv("hour", (int)((w.time_min % 1440) / 60));
    j.kv("hostile_ai", w.hostile_ai);
    j.kv("reveal", g_reveal);
    j.kv("weather", (int)w.weather);
    j.open_arr("weathers");
    for (int k = 0; k < murks::W_COUNT; ++k) {
        j.comma();
        j.str(murks::weather_name(k));
    }
    j.close_arr();
    j.open_arr("civ_kinds");
    for (int k = 0; k < murks::CV_KIND_COUNT; ++k) {
        j.comma();
        j.str(murks::civ_kind_name(k));
    }
    j.close_arr();
    j.open_arr("kinds");
    for (int k = 0; k < murks::World::SB_KIND_COUNT; ++k) {
        const char *label = nullptr, *own = nullptr, *hostile = nullptr;
        murks::World::sandbox_kit(k, &label, &own, &hostile);
        j.open_obj();
        j.kv("kind", k);
        j.kv("label", label);
        j.kv("own", own);
        if (hostile) j.kv("hostile", hostile);
        j.close_obj();
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// ---- running -----------------------------------------------------------------------------

// Runs `ticks` game minutes (no early stop: the server keeps the clock). Returns the minute.
MK_EXPORT(mk_tick) double mk_tick(int ticks) {
    murks::World &w = W();
    for (int i = 0; i < ticks; ++i) w.tick();
    collect_events();
    return (double)w.time_min;
}

MK_EXPORT(mk_time) double mk_time() { return (double)W().time_min; }

// The company is fighting (World::player_in_contact): the server caps the pace then, like the
// Godot game's CONTACT_CAP. Per-side contact is MRK-47.
MK_EXPORT(mk_in_contact) int mk_in_contact() { return W().player_in_contact() ? 1 : 0; }

// ---- orders ------------------------------------------------------------------------------

// A move order from `side` to one of its own units. Returns the command delay in minutes,
// -1 when the order is not possible, -2 when the unit is not that side's to order.
MK_EXPORT(mk_order_move) int mk_order_move(int side, int unit_id, int col, int row, int mode) {
    murks::World &w = W();
    if (unit_id < 0 || unit_id >= (int)w.units.size()) return -2;
    const murks::Unit &u = w.units[unit_id];
    if (u.side != side || !u.alive || u.removed || u.militia) return -2;
    if (!w.map.in_bounds(col, row)) return -1;
    if (mode < 0 || mode > murks::MV_ASSAULT) mode = murks::MV_HASTY;
    if (u.group >= 0 && u.group < (int)w.groups.size() && w.groups[u.group].alive && w.groups[u.group].leader == u.id)
        return w.order_group_move(u.group, {col, row}, (murks::MoveMode)mode);
    return w.order_move(unit_id, {col, row}, (murks::MoveMode)mode);
}

// Follow in formation (MRK-51): `side`'s unit (its whole team if it leads one) joins the team
// of another of its units. The command delay, -1 when not possible, -2 when not that side's.
MK_EXPORT(mk_order_follow) int mk_order_follow(int side, int unit_id, int target_id) {
    murks::World &w = W();
    for (int id : {unit_id, target_id}) {
        if (id < 0 || id >= (int)w.units.size()) return -2;
        const murks::Unit &u = w.units[id];
        if (u.side != side || !u.alive || u.removed || u.militia) return -2;
    }
    return w.order_join(unit_id, target_id);
}

MK_EXPORT(mk_order_hold) int mk_order_hold(int side, int unit_id) {
    murks::World &w = W();
    if (unit_id < 0 || unit_id >= (int)w.units.size()) return -2;
    const murks::Unit &u = w.units[unit_id];
    if (u.side != side || !u.alive || u.removed || u.militia) return -2;
    if (u.group >= 0 && u.group < (int)w.groups.size() && w.groups[u.group].alive && w.groups[u.group].leader == u.id)
        return w.order_group_hold(u.group);
    return w.order_hold(unit_id);
}

// Every other order a commander gives one unit (MRK-52), in one call. `kind`:
//   1 fall back, 2 regroup on the HQ, 3 rest & resupply, 4 dismount, 5 mount up, 6 rejoin team,
//   7 request reinforcements, 8 build (arg: 4 field garage, 5 supply depot, where they stand),
//   9 fire (arg: 0 at will, 1 return fire, 2 hold fire), 10 break contact (arg: 0 heavy loss,
//   1 light loss, 2 never), 11 stand-off (arg: 255 company default, 254 weapon range, 0 fight,
//   else hexes), 12 fire support pool (arg 1-3), 13 insist: the officer carries out the order
//   under way or on its way as given (costs 5 morale and 10 of his trust; at once).
// Returns the command delay in minutes (0 for what takes effect at once), -1 when not possible
// (mk_text then says why, when there is a reason to give), -2 when not that side's unit.
MK_EXPORT(mk_command) int mk_command(int side, int unit_id, int kind, int arg) {
    murks::World &w = W();
    g_text.clear();
    if (unit_id < 0 || unit_id >= (int)w.units.size()) return -2;
    murks::Unit &u = w.units[unit_id];
    if (u.side != side || !u.alive || u.removed) return -2;
    if (u.militia && (kind <= 8 || kind == 13)) {
        g_text = u.name + " hold their town and take no orders.";
        return -1;
    }
    switch (kind) {
    case 1: return w.order_fall_back(unit_id);
    case 2: return w.order_regroup(unit_id, false);
    case 3: return w.order_regroup(unit_id, true);
    case 4: return w.can_dismount(u) ? w.order_dismount(unit_id) : -1;
    case 5: return w.can_mount(u) ? w.order_mount(unit_id) : -1;
    case 6: return w.order_rejoin(unit_id);
    case 7: {
        std::string why;
        const int d = w.request_reinforcements(unit_id, &why);
        if (d < 0) g_text = why;
        return d;
    }
    case 8: {
        if (arg != murks::HK_GARAGE && arg != murks::HK_DEPOT) return -1;
        const std::string err = w.build(unit_id, arg);
        if (!err.empty()) {
            g_text = err;
            return -1;
        }
        return 0;
    }
    case 9: return (arg >= 0 && arg <= 2) ? w.set_stance(unit_id, arg, u.brk) : -1;
    case 10: return (arg >= 0 && arg <= 2) ? w.set_stance(unit_id, u.roe, arg) : -1;
    case 11:
        if (arg != 255 && arg != murks::STANDOFF_WEAPONS && (arg < 0 || arg > 20)) return -1;
        return w.set_standoff(unit_id, arg);
    case 12:
        if (arg < 1 || arg > murks::FS_POOLS) return -1;
        w.set_fs_pool(unit_id, arg);
        return 0;
    case 13:
        if (u.temperament == murks::OT_NONE) {
            g_text = u.name + " has no officer to insist with.";
            return -1;
        }
        if (u.pending.active ? u.pending.insist : u.insist) {
            g_text = u.officer + " is already carrying out " + u.name + "'s orders as given.";
            return -1;
        }
        if (!w.order_insist(unit_id)) {
            g_text = "Nothing to insist on: give " + u.name + " an order first.";
            return -1;
        }
        return 0;
    }
    return -1;
}

// ---- answers (JSON in mk_text) -----------------------------------------------------------

// The map: size, name and towns. Returns the text length.
MK_EXPORT(mk_map_info) int mk_map_info() {
    const murks::Map &m = W().map;
    Json j;
    j.open_obj();
    j.kv("name", m.name);
    j.kv("cols", m.cols());
    j.kv("rows", m.rows());
    j.kv("chunks_x", m.chunks_x());
    j.kv("chunks_y", m.chunks_y());
    j.open_arr("towns");
    for (const auto &s : m.settlements) {
        j.open_obj();
        j.kv("name", s.name);
        j.kv("col", s.pos.col);
        j.kv("row", s.pos.row);
        j.kv("pop", s.population);
        j.kv("radius", s.radius);
        j.close_obj();
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// The map's hexes, 8 bytes each, chunk-major (see Map::index), for the renderer.
MK_EXPORT(mk_hexes) const void *mk_hexes() {
    const murks::Map &m = W().map;
    return m.hex_count() ? &m.at_index(0) : nullptr;
}
MK_EXPORT(mk_hex_count) int mk_hex_count() { return W().map.hex_count(); }

// What `side` knows now: the clock, the weather, its own units, and the enemy units it can
// see (plus last known positions up to an hour old). Returns the text length.
// The way a civilian is heading on screen, in whole degrees (0 east, 90 south): toward its next
// hex, or on from where it came; -1 when it has not moved.
static int civ_heading(const murks::World &w, const murks::Civilian &c) {
    murks::Vec2 a = murks::hex_center(c.pos), b = a;
    if (c.moving()) {
        b = murks::hex_center(w.map.coord_of(c.path[c.path_i]));
    } else if (c.prev_pos != c.pos) {
        const murks::Vec2 p = murks::hex_center(c.prev_pos);
        b = {a.x + (a.x - p.x), a.y + (a.y - p.y)};
    }
    if (b.x == a.x && b.y == a.y) return -1;
    const int deg = (int)std::lround(std::atan2(b.y - a.y, b.x - a.x) * 180.0 / 3.14159265358979323846);
    return (deg + 360) % 360;
}

MK_EXPORT(mk_view) int mk_view(int side) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (!valid_side(side)) {
        j.kv("error", "bad side");
        j.close_obj();
        return answer(j);
    }
    const int64_t now = w.time_min;
    j.kv("side", side);
    j.kv("time", now);
    j.kv("clock", w.time_string());
    j.kv("night", w.is_night());
    j.kv("weather", (int)w.weather);
    j.kv("visibility_m", (double)w.visibility_m);
    j.kv("outcome", (int)w.outcome());
    j.kv("outcome_text", w.outcome_text());
    j.kv("scenario", (int)w.scenario);
    j.kv("sandbox", w.sandbox);
    const bool reveal = g_reveal && w.sandbox && side == murks::SIDE_PLAYER;
    if (reveal) j.kv("reveal", true);
    // The objectives (MRK-53), for the company's side: fighting strength on both sides, and in
    // the sphere-of-influence scenario the land it holds and the score.
    if (side == murks::SIDE_PLAYER && !w.formations.empty()) {
        j.open_obj("objective");
        j.kv("own_effective", w.effective_combat_units(0));
        j.kv("own_start", w.formations[0].start_combat);
        const int sf = w.strike_formation();
        if (sf >= 0) {
            j.kv("enemy", w.formations[sf].name);
            j.kv("enemy_effective", w.effective_combat_units(sf));
            j.kv("enemy_start", w.formations[sf].start_combat);
        }
        if (w.influence_on()) {
            const murks::InfluenceCount ic = w.influence_count();
            j.kv("influence_km2", ic.km2());
            j.kv("held_km2", ic.held * murks::HEX_KM2);
            j.kv("watched_km2", ic.watched * murks::HEX_KM2);
            j.kv("contested_km2", ic.contested * murks::HEX_KM2);
            j.kv("points", w.influence_points);
        }
        j.close_obj();
    }
    j.open_arr("units");
    for (const auto &u : w.units) {
        if (!u.alive || u.removed) continue;
        if (u.side == side) {
            write_unit(j, w, u, side, true, false);
        } else if (w.seen_by(u, side) || reveal) {
            write_unit(j, w, u, side, false, false);
        } else if (now - u.last_seen[side] <= GHOST_MIN) {
            write_unit(j, w, u, side, false, true);
        }
    }
    j.close_arr();
    // The side's teams (leader first), for the unit list and the selection.
    j.open_arr("teams");
    for (size_t i = 0; i < w.groups.size(); ++i) {
        const auto &g = w.groups[i];
        if (!g.alive || g.side != side) continue;
        j.open_obj();
        j.kv("id", (int)i);
        j.kv("name", g.name);
        j.kv("color", (int)g.color);
        j.kv("leader", g.leader);
        j.open_arr("members");
        for (int m : g.members) {
            j.comma();
            j.num(m);
        }
        j.close_arr();
        j.close_obj();
    }
    j.close_arr();
    j.open_arr("formations");
    for (size_t i = 0; i < w.formations.size(); ++i) {
        const auto &f = w.formations[i];
        if (f.side != side) continue;
        j.open_obj();
        j.kv("index", (int)i);
        j.kv("name", f.name);
        j.close_obj();
    }
    j.close_arr();
    // Civilians (MRK-34, MRK-75), for the company's side only (the rules keep what it sees of
    // them, checked every 5 min): those it sees, or all while the sandbox shows every hostile.
    if (side == murks::SIDE_PLAYER) {
        j.open_arr("civilians");
        for (const auto &c : w.civilians) {
            if (!c.alive || !(c.seen || reveal)) continue;
            j.open_obj();
            j.kv("id", c.id);
            j.kv("kind", (int)c.kind);
            j.kv("col", c.pos.col);
            j.kv("row", c.pos.row);
            j.kv("state", (int)c.state);
            j.kv("dir", civ_heading(w, c));
            j.close_obj();
        }
        j.close_arr();
    }
    j.close_obj();
    return answer(j);
}

// What the company knows about a civilian it sees (or any, while the sandbox shows every
// hostile): {id, kind, name, state, home, dest, fleeing, col, row}. {} otherwise.
MK_EXPORT(mk_civilian_info) int mk_civilian_info(int side, int id) {
    const murks::World &w = W();
    Json j;
    j.open_obj();
    const murks::Civilian *c = side == murks::SIDE_PLAYER ? w.civilian(id) : nullptr;
    const bool reveal = g_reveal && w.sandbox;
    if (c && (c->seen || reveal)) {
        const auto &st = w.map.settlements;
        std::string name = murks::civ_kind_name(c->kind);
        if (c->kind == murks::CV_POLICE) name += c->country == murks::CC_POLAND ? " (Milicja Obywatelska)" : " (Volkspolizei)";
        j.kv("id", c->id);
        j.kv("kind", (int)c->kind);
        j.kv("name", name);
        j.kv("state", murks::civ_state_name(c->state));
        j.kv("home", c->home >= 0 && c->home < (int)st.size() ? st[c->home].name : std::string());
        j.kv("dest", c->dest >= 0 && c->dest < (int)st.size() ? st[c->dest].name : std::string());
        j.kv("fleeing", c->fleeing);
        j.kv("col", c->pos.col);
        j.kv("row", c->pos.row);
    }
    j.close_obj();
    return answer(j);
}

// What a commander knows about one of `side`'s units (MRK-52 details sheet), as JSON; for an
// enemy, only what was seen. Returns the text length.
MK_EXPORT(mk_unit_info) int mk_unit_info(int side, int unit_id) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (unit_id < 0 || unit_id >= (int)w.units.size()) {
        j.kv("error", "no such unit");
        j.close_obj();
        return answer(j);
    }
    const murks::Unit &u = w.units[unit_id];
    const murks::UnitTypeInfo &ti = murks::unit_type_info(u.type);
    const int64_t now = w.time_min;
    j.kv("id", u.id);
    j.kv("type", (int)u.type);
    j.kv("type_name", ti.name);
    j.kv("mobility", (int)ti.mobility);
    j.kv("alive", u.alive);
    if (u.side != side) {
        j.kv("own", false);
        j.kv("seen", valid_side(side) && w.seen_by(u, side));
        if (valid_side(side)) {
            j.kv("seen_min", (int64_t)(now - u.last_seen[side]));
            j.kv("location", w.place_name(u.last_seen_pos[side]));
        }
        j.close_obj();
        return answer(j);
    }
    j.kv("own", true);
    j.kv("name", u.name);
    j.kv("formation", w.formations[u.formation].name);
    j.kv("equipment", u.equipment);
    j.kv("crew", (int)std::lround(ti.crew * u.strength / 100.0f));
    j.kv("elements", u.elements);
    j.kv("elements_max", u.elements_max);
    static const char *kNoun[murks::U_TYPE_COUNT] = {"vehicles", "vehicles", "vehicles", "squads", "vehicles", "guns", "trucks", "squads"};
    j.kv("element_noun", kNoun[u.type < murks::U_TYPE_COUNT ? u.type : 0]);
    j.kv("strength", (double)u.strength);
    j.kv("morale", (double)u.morale);
    j.kv("fuel", (double)u.fuel);
    j.kv("ammo", (double)u.ammo);
    j.kv("readiness", (double)u.readiness);
    j.kv("suppression", (double)u.suppression);
    j.kv("pinned", u.pinned);
    j.kv("engaged", now - u.last_fired < 15 || now - u.last_hit < 15 || now - u.last_targeted < 15);
    {
        const murks::EngagementTime et = w.engagement_time(u);
        j.kv("acquire_min", (double)et.acquire);
        j.kv("cycle_min", (double)et.cycle);
    }
    j.kv("location", w.place_name(u.pos));
    j.kv("spot_km", (double)(w.effective_spot_range(u) * 0.5));
    j.kv("weapon_km", (double)(murks::World::weapon_range(u) * 0.5));
    if (const murks::GunInfo *g = ti.indirect ? murks::gun_info(u.equipment) : nullptr) {
        j.kv("gun", g->label);
        j.kv("gun_km", (double)g->range_km);
    }
    j.kv("order", (int)u.order);
    j.kv("mode", (int)u.mode);
    j.kv("moving", u.moving());
    j.kv("resting", u.resting);
    j.kv("militia", u.militia);
    j.kv("orderable", w.orderable(u));
    j.kv("delay", w.command_delay(u));
    if (u.pending.active) j.kv("order_in", (int64_t)(u.pending.activates_at - now));
    // The officer in command: who, how he bends orders, and Insist.
    if (u.temperament != murks::OT_NONE) {
        j.kv("officer", u.officer);
        j.kv("temperament", murks::temperament_name(u.temperament));
        j.kv("acting", murks::temperament_name(w.effective_temperament(u))); // a sergeant, or lost trust: cautious
        j.kv("experience", (double)u.experience);
        j.kv("trust", (double)u.trust);
        j.kv("officer_alive", u.officer_alive);
        if (!u.officer_alive && u.officer_replaced_at >= 0)
            j.kv("officer_in", (int64_t)std::max<int64_t>(0, u.officer_replaced_at - now));
        j.kv("insist", u.insist || u.pending.insist);
        j.kv("officer_halt", u.route_pause == murks::RP_OFFICER);
        j.kv("gone_to_ground", u.gone_to_ground);
        j.kv("can_insist", !u.militia && (u.pending.active || u.moving() || u.on_route()) &&
                               !(u.pending.active ? u.pending.insist : u.insist));
    }
    // Standing orders, and a change on its way.
    j.kv("roe", (int)u.roe);
    j.kv("brk", (int)u.brk);
    j.kv("standoff", (int)u.standoff);
    j.kv("standoff_hexes", w.standoff_hexes(u));
    j.kv("fs_pool", (int)u.fs_pool);
    if (u.pending_stance.active) {
        j.kv("stance_in", (int64_t)(u.pending_stance.activates_at - now));
        j.kv("pending_roe", (int)u.pending_stance.roe);
        j.kv("pending_brk", (int)u.pending_stance.brk);
        j.kv("pending_standoff", (int)u.pending_stance.standoff);
    }
    // Command: the HQ above, its zone, the team.
    const int hq = w.hq_above(u);
    if (hq >= 0) {
        const murks::Unit &h = w.units[hq];
        const int dist = murks::hex_distance(u.pos, h.pos);
        j.kv("hq", h.name);
        j.kv("hq_km", dist * 0.5);
        j.kv("hq_zone_km", w.command_zone(h) * 0.5);
        j.kv("in_zone", dist <= w.command_zone(h));
    }
    j.kv("radio_km", murks::World::radio_range(u) * 0.5);
    const bool grouped = u.group >= 0 && u.group < (int)w.groups.size() && w.groups[u.group].alive;
    if (grouped) {
        static const char *kShape[murks::FS_COUNT] = {"Keep layout", "Column", "Line", "Wedge"};
        const murks::Group &g = w.groups[u.group];
        j.kv("team", g.name);
        j.kv("team_role", g.leader == u.id ? "leader" : (u.follow ? "in formation" : "detached"));
        j.kv("team_shape", kShape[g.shape < murks::FS_COUNT ? g.shape : 0]);
        j.kv("team_spacing_km", g.spacing * 0.5);
    }
    // Squads and their carriers.
    j.kv("can_dismount", w.can_dismount(u));
    j.kv("can_mount", w.can_mount(u));
    if (u.dismounts >= 0) {
        const murks::Unit &dm = w.units[u.dismounts];
        j.kv("squads_max", dm.elements_max);
        j.kv("squads_aboard", dm.embarked ? dm.elements : 0);
        if (dm.alive) {
            j.kv("squads_out", dm.elements);
            j.kv("squads_km", murks::hex_distance(u.pos, dm.pos) * 0.5);
        }
    }
    if (u.carrier >= 0) {
        const murks::Unit &cv = w.units[u.carrier];
        j.kv("carrier", cv.name);
        j.kv("carrier_alive", cv.alive);
        j.kv("carrier_km", murks::hex_distance(u.pos, cv.pos) * 0.5);
    }
    // Replacements and reinforcements.
    if (const int short_n = w.squads_short(u); short_n > 0) {
        j.kv("squads_short", short_n);
        j.kv("replacements_pool", w.stock.replacements);
        j.kv("at_trains", w.at_trains(u));
    }
    if (const int vs = w.vehicles_short(u); vs > 0) j.kv("vehicles_short", vs);
    if (const murks::Reinforcement *rq = w.reinforcement_for(u.id)) {
        j.kv("reinf_count", rq->count);
        j.kv("reinf_in", (int64_t)std::max<int64_t>(0, rq->due - now));
    }
    // Engineers: the work under way, or why they cannot build where they stand.
    if (u.type == murks::U_ENGINEER) {
        j.kv("engineer", true);
        if (u.build_kind) {
            j.kv("build_name", murks::holding_kind_name(u.build_kind));
            j.kv("build_left", (int64_t)std::max<int64_t>(0, u.build_done - now));
        } else {
            j.kv("build_why", w.build_check(u, murks::HK_DEPOT));
        }
    }
    j.close_obj();
    return answer(j);
}

// Events since sequence number `since` (the company's reports; per-side events are MRK-47).
// Answer: {"next": n, "events": [{"seq","time","clock","kind","unit","text","pause"}]}.
MK_EXPORT(mk_events) int mk_events(double since_d) {
    collect_events();
    const int64_t since = (int64_t)since_d;
    Json j;
    j.open_obj();
    j.kv("next", g_event_seq + (int64_t)g_events.size());
    j.open_arr("events");
    for (size_t i = 0; i < g_events.size(); ++i) {
        const int64_t seq = g_event_seq + (int64_t)i;
        if (seq < since) continue;
        const auto &e = g_events[i];
        j.open_obj();
        j.kv("seq", seq);
        j.kv("time", e.time);
        j.kv("clock", murks::World::time_string_at(e.time));
        j.kv("kind", (int)e.kind);
        j.kv("unit", e.unit);
        j.kv("text", e.text);
        j.kv("pause", e.pause_worthy);
        j.close_obj();
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// ---- the company (MRK-55): stores, places, supply routes, the seat, influence --------------
// These are the company's (SIDE_PLAYER) affairs; another side gets nothing.

namespace {
const char *kLevyNoun[murks::LV_COUNT] = {"Food", "Fuel", "Cash", "Men"};

void write_holding(Json &j, const murks::World &w, int hid) {
    const murks::Holding &h = w.holdings[hid];
    const bool own = h.owner == murks::SIDE_PLAYER;
    j.open_obj();
    j.kv("id", hid);
    j.kv("name", h.name);
    j.kv("kind", (int)h.kind);
    j.kv("kind_name", murks::holding_kind_name(h.kind));
    j.kv("col", h.pos.col);
    j.kv("row", h.pos.row);
    j.kv("radius", h.radius);
    j.kv("population", h.population);
    j.kv("owner", (int)h.known_owner); // as the company knows it
    j.kv("own", own);
    j.kv("built", murks::holding_is_built(h.kind));
    // Garrison: own militia exactly; others' only when seen.
    if (h.militia_unit >= 0 && h.militia_unit < (int)w.units.size()) {
        const murks::Unit &m = w.units[h.militia_unit];
        if (m.alive && (own || w.seen_by(m, murks::SIDE_PLAYER))) j.kv("militia", m.elements);
    }
    j.kv("militia_max", w.militia_max_squads(h));
    j.kv("present", w.present_in(h, murks::SIDE_PLAYER));
    j.kv("fighting", w.time_min - h.last_fight < 60);
    if (own) {
        if (h.contested_since >= 0) j.kv("contested_min", (int64_t)(w.time_min - h.contested_since));
        j.kv("loyalty", (double)h.loyalty);
        j.kv("diesel_l", h.diesel_l);
        j.kv("ammo_t", h.ammo_t);
        j.kv("food_kg", h.food_kg);
        j.kv("cash", h.cash);
        j.kv("manpower", h.manpower);
        double cash = 0, food = 0;
        w.daily_yield(h, cash, food);
        j.kv("cash_day", cash);
        j.kv("food_day", food);
        j.kv("training", h.training);
        j.kv("training_progress", (double)h.training_progress);
        j.kv("can_train", h.kind == murks::HK_TOWN && w.militia_max_squads(h) > 0 && h.loyalty >= 25.0f &&
                              w.militia_squads(h) < w.militia_max_squads(h));
        j.kv("train_days", murks::MILITIA_TRAIN_MIN / 1440);
        if (h.kind == murks::HK_TOWN) {
            j.kv("engineer_squads", murks::ENGINEER_MILITIA_SQUADS);
            j.kv("engineer_hours", murks::ENGINEER_TRAIN_MIN / 60);
            j.kv("can_train_engineers", h.engineers_ready < 0 && w.militia_squads(h) >= murks::ENGINEER_MILITIA_SQUADS);
            if (h.engineers_ready >= 0) j.kv("engineers_in", (int64_t)std::max<int64_t>(0, h.engineers_ready - w.time_min));
        }
        j.kv("can_levy", w.can_levy(h, murks::SIDE_PLAYER) && (h.kind == murks::HK_TOWN || h.kind == murks::HK_FARM));
        j.open_arr("levies");
        for (int k = 0; k < murks::LV_COUNT; ++k) {
            const int64_t wait = h.levy_until[k] - w.time_min;
            bool possible = h.kind == murks::HK_TOWN || (h.kind == murks::HK_FARM && k == murks::LV_FOOD);
            if (k == murks::LV_MEN && h.manpower <= 0) possible = false;
            double amount = 0;
            switch (k) {
            case murks::LV_FOOD: amount = h.population * (h.kind == murks::HK_FARM ? 0.5 : 0.1); break;
            case murks::LV_FUEL: amount = h.population * 0.5; break;
            case murks::LV_CASH: amount = h.population * 2.0; break;
            case murks::LV_MEN: amount = h.manpower; break;
            default: break;
            }
            j.open_obj();
            j.kv("kind", k);
            j.kv("name", kLevyNoun[k]);
            j.kv("hours", wait > 0 ? (int)((wait + 59) / 60) : 0);
            j.kv("possible", possible);
            j.kv("amount", amount);
            j.kv("loyalty_cost", (k == murks::LV_CASH || k == murks::LV_MEN) ? 15 : 10);
            j.close_obj();
        }
        j.close_arr();
        const int hq = w.acting_hq(0);
        j.kv("trains_here", hq >= 0 && !w.units[hq].moving() && murks::hex_distance(h.pos, w.units[hq].pos) <= std::max(3, h.radius));
        if (h.kind == murks::HK_GARAGE && !h.wrecked) {
            // The workshop (MRK-73): its jobs in order and what it can take on now.
            j.open_obj("workshop");
            j.open_arr("jobs");
            for (int i = 0; i < (int)w.garage_jobs.size(); ++i) {
                const murks::GarageJob &g = w.garage_jobs[i];
                if (g.garage != hid) continue;
                j.open_obj();
                j.kv("index", i);
                j.kv("kind", (int)g.kind);
                j.kv("unit", g.unit);
                j.kv("unit_name", g.unit >= 0 ? w.units[g.unit].name : std::string());
                j.kv("model", g.model);
                j.kv("count", g.count);
                j.kv("built", g.built);
                j.kv("handed", g.handed);
                j.kv("minutes_left", g.due >= 0 ? (int64_t)std::max<int64_t>(0, g.due - w.time_min) : (int64_t)-1);
                j.kv("minutes_each", g.minutes_each);
                j.close_obj();
            }
            j.close_arr();
            j.open_arr("options");
            for (const auto &o : w.garage_options(hid)) {
                j.open_obj();
                j.kv("kind", (int)o.kind);
                j.kv("unit", o.unit);
                j.kv("unit_name", o.unit >= 0 ? w.units[o.unit].name : std::string());
                j.kv("model", o.model);
                j.kv("count", o.count);
                j.kv("dm", o.dm);
                j.kv("men", o.men);
                j.kv("hours", o.hours);
                j.kv("why", o.why);
                j.close_obj();
            }
            j.close_arr();
            j.kv("replacements", w.stock.replacements);
            j.close_obj();
        }
    }
    if (hid == 0) {
        // The seat of the company: its stage and what the next one needs.
        j.open_obj("seat");
        j.kv("stage", (int)w.seat_stage);
        j.kv("name", murks::seat_stage_name(w.seat_stage));
        const murks::SeatNeeds n = w.seat_needs();
        j.open_arr("next");
        auto need = [&](const std::string &text, bool done) {
            j.open_obj();
            j.kv("text", text);
            j.kv("done", done);
            j.close_obj();
        };
        if (w.seat_stage == murks::SEAT_BILLET) {
            char line[160];
            if (n.hq_here)
                snprintf(line, sizeof line, "The HQ halted in the town: setting up, %d h %02d min to go", n.cp_left / 60, n.cp_left % 60);
            else
                snprintf(line, sizeof line, "%s", n.hq ? "The HQ halted in the town for 6 hours (masts, wire, map room)" : "An HQ: the company has none");
            need(line, false);
        } else if (w.seat_stage == murks::SEAT_CP) {
            need("A supply depot of our own within 3 km", n.depot);
            need("A field garage of our own within 3 km", n.garage);
            need("A militia squad of the town's own", n.militia);
            need("Loyalty 60: people who stand with us", n.loyalty);
        }
        j.close_arr();
        const int hq = w.hq_of(murks::SIDE_PLAYER);
        j.kv("cp_here", hq >= 0 && w.at_command_post(w.units[hq]));
        j.close_obj();
    }
    j.close_obj();
}

const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
std::string base64(const uint8_t *p, size_t n) {
    std::string out;
    out.reserve((n + 2) / 3 * 4);
    for (size_t i = 0; i < n; i += 3) {
        const uint32_t v = (uint32_t)p[i] << 16 | (i + 1 < n ? (uint32_t)p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
        out += kB64[v >> 18 & 63];
        out += kB64[v >> 12 & 63];
        out += i + 1 < n ? kB64[v >> 6 & 63] : '=';
        out += i + 2 < n ? kB64[v & 63] : '=';
    }
    return out;
}
} // namespace

// The company's stores and what they last, and its places (`side` must be the company's) with
// the supply routes. Returns the text length.
MK_EXPORT(mk_company) int mk_company(int side) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (side != murks::SIDE_PLAYER) {
        j.close_obj();
        return answer(j);
    }
    const auto &st = w.stock;
    j.open_obj("stores");
    j.kv("cash", st.cash);
    j.kv("wage_day", w.wage_bill());
    j.kv("days_cash", w.days_of_cash());
    j.kv("diesel_l", st.diesel_l);
    j.kv("days_diesel", w.days_of_diesel());
    j.kv("ammo_t", st.ammo_t);
    j.kv("days_ammo", w.days_of_ammo());
    j.kv("food_kg", st.food_kg);
    j.kv("days_food", w.days_of_food());
    j.kv("personnel", st.personnel);
    j.kv("replacements", st.replacements);
    int trucks = 0;
    for (const auto &u : w.units)
        if (u.alive && u.side == murks::SIDE_PLAYER && u.type == murks::U_TRUCK) trucks += u.elements;
    j.kv("trucks", trucks);
    const int acting = w.acting_hq(0);
    j.kv("trains", acting >= 0 ? w.units[acting].name : std::string("none"));
    if (acting >= 0) {
        j.kv("trains_col", w.units[acting].pos.col);
        j.kv("trains_row", w.units[acting].pos.row);
    }
    j.close_obj();
    // Places: every place the company knows the owner of, or that matters (built ones).
    j.open_arr("places");
    for (int i = 0; i < (int)w.holdings.size(); ++i) {
        const murks::Holding &h = w.holdings[i];
        if (h.wrecked) continue; // a wrecked garage or depot is gone
        write_holding(j, w, i);
    }
    j.close_arr();
    // Supply routes, as in the Godot panel.
    j.open_arr("routes");
    const int hq = w.acting_hq(0);
    for (int i = 0; i < (int)w.routes.size(); ++i) {
        const murks::SupplyRoute &r = w.routes[i];
        if (r.side != murks::SIDE_PLAYER || r.source < 0 || r.source >= (int)w.holdings.size()) continue;
        const bool working = r.convoy >= 0 && r.convoy < (int)w.units.size() && w.units[r.convoy].alive && w.units[r.convoy].convoy_route == i;
        if (!r.active && r.suspended_at < 0 && !working) continue;
        if (!r.active && !working && r.suspended_at >= 0 && w.time_min - r.suspended_at > 1440) continue;
        const murks::HexCoord dh = r.dest >= 0 ? w.holdings[r.dest].pos : (hq >= 0 ? w.units[hq].pos : w.holdings[r.source].pos);
        j.open_obj();
        j.kv("id", i);
        j.kv("active", r.active);
        j.kv("suspended", !r.active && r.suspended_at >= 0);
        j.kv("source", r.source);
        j.kv("dest", r.dest);
        j.kv("source_name", w.holdings[r.source].name);
        j.kv("dest_name", r.dest >= 0 ? w.holdings[r.dest].name : std::string("the trains"));
        j.kv("src_col", w.holdings[r.source].pos.col);
        j.kv("src_row", w.holdings[r.source].pos.row);
        j.kv("dst_col", dh.col);
        j.kv("dst_row", dh.row);
        j.kv("km", murks::hex_distance(w.holdings[r.source].pos, dh) * 0.5);
        j.kv("trips", r.trips);
        j.kv("delivered_l", r.delivered_l);
        j.kv("delivered_t", r.delivered_t);
        j.kv("delivered_kg", r.delivered_kg);
        if (working) {
            const murks::Unit &c = w.units[r.convoy];
            j.kv("convoy", c.id);
            j.kv("convoy_name", c.name);
            j.kv("state", murks::convoy_state_name(c.convoy_state));
            j.kv("trucks", c.elements);
            j.kv("cargo_t", c.cargo_l / murks::DIESEL_L_PER_T + c.cargo_t + c.cargo_kg / 1000.0);
            j.kv("capacity_t", w.convoy_capacity_t(c));
            j.kv("under_fire", w.time_min - c.last_targeted < 15 || w.time_min - c.last_hit < 15);
            j.kv("t_day", r.last_round_trip_min > 0 ? w.convoy_capacity_t(c) * 1440.0 / r.last_round_trip_min : 0.0);
        } else {
            j.kv("state", r.active ? "No column free" : "Suspended");
        }
        j.close_obj();
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// The company's own affairs (`side` must be the company's). kind:
//   1 militia training at place a (b: 1 on, 0 off), 2 train engineers at place a,
//   3 levy at place a (b: 0 food, 1 fuel, 2 cash, 3 men), 4 supply route from place a to place b
//   (-1: the trains), 5 cancel supply route a.
// Returns 0 (or the route id for 4) on success, -1 with the reason in mk_text, -2 not allowed.
MK_EXPORT(mk_company_cmd) int mk_company_cmd(int side, int kind, int a, int b) {
    murks::World &w = W();
    g_text.clear();
    if (side != murks::SIDE_PLAYER) return -2;
    auto own_place = [&](int hid) { return hid >= 0 && hid < (int)w.holdings.size() && w.holdings[hid].owner == murks::SIDE_PLAYER; };
    switch (kind) {
    case 1:
        if (!own_place(a)) return -2;
        if (!w.set_training(a, b != 0)) {
            g_text = "Only an own town with loyalty 25 or more, and room for more militia, can train them";
            return -1;
        }
        return 0;
    case 2:
        if (!own_place(a)) return -2;
        g_text = w.train_engineers(a);
        return g_text.empty() ? 0 : -1;
    case 3:
        if (!own_place(a)) return -2;
        if (b < 0 || b >= murks::LV_COUNT) return -1;
        g_text = w.levy(a, b);
        return g_text.empty() ? 0 : -1;
    case 4: {
        std::string err;
        const int id = w.set_supply_route(a, b, &err);
        if (id < 0) g_text = err;
        return id < 0 ? -1 : id;
    }
    case 5:
        if (a < 0 || a >= (int)w.routes.size() || w.routes[a].side != murks::SIDE_PLAYER) return -2;
        return w.cancel_supply_route(a) ? 0 : -1;
    }
    return -1;
}

// Field garages (MRK-73): op 1 order work at garage `hid` (kind 0 make up `unit`'s losses, 1 a
// new tank platoon, 2 a new mech platoon), op 2 cancel job `kind` (its index). The company's only.
// Returns 0, -1 with the reason in mk_text, -2 not allowed.
MK_EXPORT(mk_garage) int mk_garage(int side, int op, int hid, int kind, int unit) {
    murks::World &w = W();
    g_text.clear();
    if (side != murks::SIDE_PLAYER) return -2;
    if (op == 1) {
        g_text = w.order_garage_job(hid, kind, unit);
        return g_text.empty() ? 0 : -1;
    }
    if (op == 2) return w.cancel_garage_job(kind) ? 0 : -1;
    return -1;
}

// The sphere of influence as a mask (0 none, 1 held, 2 in sight, 3 contested) over a box of
// hexes, base64 in JSON. Empty when the scenario keeps no influence.
MK_EXPORT(mk_influence) int mk_influence(int side) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (side == murks::SIDE_PLAYER && w.influence_on()) {
        murks::Viewshed vs;
        murks::influence_view(w, vs);
        j.kv("time", w.time_min);
        if (vs.w > 0 && vs.h > 0) {
            std::vector<uint8_t> mask((size_t)vs.w * vs.h);
            const uint32_t held = murks::influence_tint(murks::INF_HELD), watched = murks::influence_tint(murks::INF_WATCHED),
                           cont = murks::influence_tint(murks::INF_CONTESTED);
            for (size_t i = 0; i < mask.size(); ++i) {
                const uint8_t *px = &vs.rgba[i * 4];
                const uint32_t t = px[0] | (px[1] << 8) | (px[2] << 16) | ((uint32_t)px[3] << 24);
                mask[i] = t == held ? 1 : t == watched ? 2 : t == cont ? 3 : 0;
            }
            j.kv("col", vs.origin.col);
            j.kv("row", vs.origin.row);
            j.kv("w", vs.w);
            j.kv("h", vs.h);
            j.kv("mask", base64(mask.data(), mask.size()));
        }
    }
    j.close_obj();
    return answer(j);
}

// ---- fire support (MRK-54) -----------------------------------------------------------------

// kind: 1 call for fire (unit a spots it) on hex col,row; 2 blind fire by gun unit a there;
// 3 cancel request a; 4 prioritise request a; 5 fire plan a now; 6 delete plan a.
// Returns the request id (1, 2), the calls made (5), 0, -1 with the reason in mk_text, -2.
MK_EXPORT(mk_fire) int mk_fire(int side, int kind, int a, int col, int row) {
    murks::World &w = W();
    g_text.clear();
    auto own_unit = [&](int id) {
        return id >= 0 && id < (int)w.units.size() && w.units[id].side == side && w.units[id].alive && !w.units[id].removed;
    };
    auto own_request = [&](int id) {
        const murks::FireRequest *r = w.fire_request(id);
        return r && r->side == side;
    };
    switch (kind) {
    case 1:
    case 2: {
        if (!own_unit(a)) return -2;
        if (!w.map.in_bounds(col, row)) return -1;
        std::string why;
        const int r = kind == 1 ? w.call_for_fire(a, {col, row}, &why) : w.order_blind_fire(a, {col, row}, &why);
        if (r < 0) g_text = why;
        return r;
    }
    case 3: return own_request(a) ? (w.cancel_fire_request(a) ? 0 : -1) : -2;
    case 4: return own_request(a) ? (w.prioritise_fire_request(a) ? 0 : -1) : -2;
    case 5:
    case 6: {
        if (side != murks::SIDE_PLAYER) return -2; // fire plans are the company's
        if (kind == 5) return w.fire_fire_plan(a);
        return w.delete_fire_plan(a) ? 0 : -1;
    }
    }
    return -1;
}

// A fire plan for the company's guns of `pool`: n targets (cols[i], rows[i], written into
// mk_alloc memory as int32 pairs), `cycles` each, on call (at < 0) or at game minute `at`.
// The name is a NUL-terminated string. Returns the plan id or -1 (mk_text).
MK_EXPORT(mk_fire_plan) int mk_fire_plan(int side, const char *name, int pool, const int32_t *hexes, int n, int cycles, double at) {
    murks::World &w = W();
    g_text.clear();
    if (side != murks::SIDE_PLAYER) return -2;
    std::vector<murks::HexCoord> targets;
    for (int i = 0; i < n && i < 16; ++i)
        if (w.map.in_bounds(hexes[i * 2], hexes[i * 2 + 1])) targets.push_back({hexes[i * 2], hexes[i * 2 + 1]});
    std::string why;
    const int id = w.create_fire_plan(name ? name : "Plan", pool, targets, cycles, (int64_t)at, &why);
    if (id < 0) g_text = why;
    return id;
}

// The side's fire requests and (the company's) fire plans, and which of its units have guns.
MK_EXPORT(mk_fire_state) int mk_fire_state(int side) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    j.open_arr("requests");
    for (const auto &r : w.fire_requests) {
        if (r.side != side) continue;
        j.open_obj();
        j.kv("id", r.id);
        j.kv("caller", r.caller);
        j.kv("caller_name", r.caller >= 0 ? w.units[r.caller].name : std::string("fire plan"));
        j.kv("planned", r.planned);
        j.kv("pool", (int)r.pool);
        j.kv("col", r.at.col);
        j.kv("row", r.at.row);
        j.kv("blind", r.blind);
        j.kv("gun", r.gun);
        j.kv("gun_name", r.gun >= 0 ? w.units[r.gun].name : std::string());
        j.kv("cycles_left", r.cycles_left);
        j.kv("danger_close", r.danger_close);
        j.kv("place", w.place_name(r.at));
        j.kv("age_min", (int64_t)(w.time_min - r.posted));
        if (r.target >= 0) {
            const murks::Unit &t = w.units[r.target];
            j.kv("target_name", std::string(w.side_word(t.side)) + " " + murks::unit_type_info(t.type).name);
        } else {
            j.kv("target_name", r.blind ? "the place (unobserved)" : "the area");
        }
        std::string state = "waiting for guns";
        if (r.gun >= 0) {
            const murks::Unit &g = w.units[r.gun];
            if (w.time_min < r.not_before) state = "order on its way, " + std::to_string(r.not_before - w.time_min) + " min";
            else if (g.fs_mission == r.id && w.time_min - g.last_fired <= 6) state = "firing";
            else state = "laying on";
        }
        j.kv("state", state);
        j.close_obj();
    }
    j.close_arr();
    j.open_arr("plans");
    if (side == murks::SIDE_PLAYER) {
        for (const auto &fp : w.fire_plans) {
            j.open_obj();
            j.kv("id", fp.id);
            j.kv("name", fp.name);
            j.kv("pool", (int)fp.pool);
            j.kv("cycles", fp.cycles);
            j.kv("at", (int64_t)fp.at);
            j.kv("fired_at", (int64_t)fp.fired_at);
            j.open_arr("targets");
            for (const auto &h : fp.targets) {
                j.comma();
                j.num(h.col);
                j.s += ',';
                j.num(h.row);
            }
            j.close_arr();
            j.close_obj();
        }
    }
    j.close_arr();
    // The guns: who can fire blind, by pool.
    j.open_arr("guns");
    for (const auto &u : w.units) {
        if (u.side != side || !u.alive || u.removed || !murks::unit_type_info(u.type).indirect) continue;
        j.open_obj();
        j.kv("id", u.id);
        j.kv("name", u.name);
        j.kv("pool", (int)u.fs_pool);
        j.kv("busy", u.fs_mission >= 0);
        j.close_obj();
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// ---- map tools (MRK-56): routes with waypoints, planning layers, sight, ruler, markings ------

namespace {
// Waypoints as int32 quads in mk_alloc memory: col, row, move mode, halt minutes.
std::vector<murks::Waypoint> read_route(const murks::World &w, const int32_t *p, int n) {
    std::vector<murks::Waypoint> r;
    for (int i = 0; i < n && i < murks::MAX_WAYPOINTS; ++i) {
        murks::Waypoint wp;
        wp.at = {p[i * 4], p[i * 4 + 1]};
        if (!w.map.in_bounds(wp.at)) break;
        wp.mode = (murks::MoveMode)std::max(0, std::min((int)p[i * 4 + 2], (int)murks::MV_ASSAULT));
        wp.halt_min = (int16_t)std::max(0, std::min((int)p[i * 4 + 3], murks::MAX_WAYPOINT_HALT));
        r.push_back(wp);
    }
    return r;
}

bool own_orderable(const murks::World &w, int side, int id) {
    if (id < 0 || id >= (int)w.units.size()) return false;
    const murks::Unit &u = w.units[id];
    return u.side == side && u.alive && !u.removed && !u.militia;
}

int team_led_by(const murks::World &w, int id) {
    const murks::Unit &u = w.units[id];
    if (u.group >= 0 && u.group < (int)w.groups.size() && w.groups[u.group].alive && w.groups[u.group].leader == id) return u.group;
    return -1;
}

void write_profile(Json &j, const murks::Profile &pf) {
    j.open_obj("profile");
    j.open_arr("km");
    for (const auto &p : pf.pts) { j.comma(); j.num(std::round(p.km * 100) / 100); }
    j.close_arr();
    j.open_arr("ground");
    for (const auto &p : pf.pts) { j.comma(); j.num(p.ground); }
    j.close_arr();
    j.open_arr("cover");
    for (const auto &p : pf.pts) { j.comma(); j.num(p.cover); }
    j.close_arr();
    j.open_arr("terrain");
    for (const auto &p : pf.pts) { j.comma(); j.num(p.terrain); }
    j.close_arr();
    j.kv("block", pf.block);
    j.kv("eye", (double)pf.eye_m);
    j.kv("target", (double)pf.target_m);
    j.kv("climb", (double)pf.climb_m);
    j.kv("descent", (double)pf.descent_m);
    j.kv("steepest", (double)pf.steepest_pct);
    j.close_obj();
}

void write_path(Json &j, const char *key, const murks::World &w, const std::vector<int> &path) {
    j.open_arr(key);
    for (int idx : path) {
        const murks::HexCoord h = w.map.coord_of(idx);
        j.comma();
        j.num(h.col);
        j.s += ',';
        j.num(h.row);
    }
    j.close_arr();
}

// Whole-map planning tints per mode, as palette indices (built once: they are the terrain's).
struct PlanCache {
    std::vector<uint8_t> idx;
    std::vector<uint32_t> palette;
};
PlanCache g_plan[murks::PLAN_COUNT];

void clear_plan_cache() {
    for (auto &pc : g_plan) pc = PlanCache{};
}

const PlanCache &plan_cache(const murks::World &w, int mode) {
    PlanCache &pc = g_plan[mode];
    if (pc.idx.size() == (size_t)w.map.cols() * w.map.rows()) return pc;
    std::vector<uint8_t> rgba;
    murks::build_plan_rgba(w, mode, rgba);
    pc.idx.assign((size_t)w.map.cols() * w.map.rows(), 0);
    pc.palette.assign(1, 0);
    for (size_t i = 0; i < pc.idx.size(); ++i) {
        const uint32_t t = rgba[i * 4] | (rgba[i * 4 + 1] << 8) | (rgba[i * 4 + 2] << 16) | ((uint32_t)rgba[i * 4 + 3] << 24);
        if ((t >> 24) == 0) continue;
        size_t k = 0;
        while (k < pc.palette.size() && pc.palette[k] != t) ++k;
        if (k == pc.palette.size()) {
            if (k >= 255) continue;
            pc.palette.push_back(t);
        }
        pc.idx[i] = (uint8_t)k;
    }
    return pc;
}

void write_tint(Json &j, uint32_t t) {
    char hex[16];
    snprintf(hex, sizeof hex, "%02x%02x%02x%02x", t & 255, (t >> 8) & 255, (t >> 16) & 255, (t >> 24) & 255);
    j.str(hex);
}
} // namespace

// The route a unit would take through its waypoints (int32 quads: col, row, mode, halt), leg by
// leg as the rules path it, and the order's delay. {legs: [{min, km}], path: [c,r,...], delay,
// adjust}; delay -1 with `why` when the route can't be ordered; {} for another side's unit.
MK_EXPORT(mk_plan_route) int mk_plan_route(int side, int unit_id, const int32_t *wps, int n) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (own_orderable(w, side, unit_id)) {
        const std::vector<murks::Waypoint> route = read_route(w, wps, n);
        murks::HexCoord from = w.units[unit_id].pos;
        std::vector<int> all;
        j.open_arr("legs");
        float total = 0;
        for (const auto &wp : route) {
            std::vector<int> path;
            const float mins = w.plan_leg(unit_id, from, wp.at, wp.mode, path);
            j.open_obj();
            j.kv("min", (double)std::round(mins));
            j.kv("km", path.size() * 0.5);
            j.close_obj();
            if (mins >= 0) {
                total += mins + wp.halt_min;
                all.insert(all.end(), path.begin(), path.end());
            }
            from = wp.at;
        }
        j.close_arr();
        j.kv("min", (double)std::round(total));
        write_path(j, "path", w, all);
        bool adj = false;
        const int gid = team_led_by(w, unit_id);
        const int delay = route.empty() ? -1 : w.route_delay(unit_id, route, &adj);
        j.kv("delay", delay);
        j.kv("adjust", adj);
        j.kv("team", gid >= 0);
        if (delay < 0) j.kv("why", route.empty() ? "No route." : "That route can't be ordered: water or the map's edge in the way.");
    }
    j.close_obj();
    return answer(j);
}

// Order a route (a team leader: the whole team). The command delay, -1 not possible, -2 not yours.
MK_EXPORT(mk_order_route) int mk_order_route(int side, int unit_id, const int32_t *wps, int n) {
    murks::World &w = W();
    if (!own_orderable(w, side, unit_id)) return -2;
    const std::vector<murks::Waypoint> route = read_route(w, wps, n);
    if (route.empty()) return -1;
    const int gid = team_led_by(w, unit_id);
    if (gid >= 0) return w.order_group_route(gid, route);
    if (w.route_delay(unit_id, route) < 0) return -1;
    w.detach(unit_id); // a team member given its own route leaves the formation
    return w.order_route(unit_id, route);
}

// A planning layer over a box of hexes (every `step`th hex): {mode, name, col, row, w, h, step,
// palette: ["rrggbbaa"...], idx: base64 of one palette index per cell}. Terrain only, so any side.
MK_EXPORT(mk_plan_box) int mk_plan_box(int mode, int col0, int row0, int bw, int bh, int step) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (mode > murks::PLAN_OFF && mode < murks::PLAN_SIGHT && bw > 0 && bh > 0) {
        step = std::max(1, std::min(step, 64));
        col0 = std::max(0, col0);
        row0 = std::max(0, row0);
        bw = std::min(bw, (w.map.cols() - col0 + step - 1) / step);
        bh = std::min(bh, (w.map.rows() - row0 + step - 1) / step);
        bw = std::max(0, std::min(bw, 512));
        bh = std::max(0, std::min(bh, 512));
        const PlanCache &pc = plan_cache(w, mode);
        std::vector<uint8_t> cells((size_t)bw * bh);
        for (int y = 0; y < bh; ++y)
            for (int x = 0; x < bw; ++x) {
                const int c = col0 + x * step, r = row0 + y * step;
                cells[(size_t)y * bw + x] = (c < w.map.cols() && r < w.map.rows()) ? pc.idx[(size_t)r * w.map.cols() + c] : 0;
            }
        j.kv("mode", mode);
        j.kv("col", col0);
        j.kv("row", row0);
        j.kv("w", bw);
        j.kv("h", bh);
        j.kv("step", step);
        j.open_arr("palette");
        for (uint32_t t : pc.palette) { j.comma(); write_tint(j, t); }
        j.close_arr();
        j.kv("idx", base64(cells.data(), cells.size()));
    }
    j.close_obj();
    return answer(j);
}

// A planning mode's name and colour key: {name, key: [{tint, label, note}]}.
MK_EXPORT(mk_plan_key) int mk_plan_key(int mode) {
    Json j;
    j.open_obj();
    if (mode >= 0 && mode < murks::PLAN_COUNT) {
        j.kv("name", murks::plan_mode_name(mode));
        std::vector<murks::PlanKey> key;
        murks::plan_key(mode, key);
        j.open_arr("key");
        for (const auto &k : key) {
            j.open_obj();
            j.key("tint");
            write_tint(j, k.rgba);
            j.kv("label", k.label);
            j.kv("note", k.note);
            j.close_obj();
        }
        j.close_arr();
    }
    j.close_obj();
    return answer(j);
}

// Line of sight from a hex at an eye height to 12 km: {col, row, w, h, mask (base64: 0 out of
// range, 1 dead ground, 2 seen), seen, total}. Terrain only.
MK_EXPORT(mk_viewshed) int mk_viewshed(int col, int row, double eye_m) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (w.map.in_bounds(col, row)) {
        murks::Viewshed vs;
        murks::viewshed(w, {col, row}, (float)std::max(1.0, std::min(eye_m, 60.0)), murks::SPOT_TARGET_M, murks::SIGHT_RADIUS_HEXES, vs);
        std::vector<uint8_t> mask((size_t)vs.w * vs.h);
        const uint32_t seen_t = murks::sight_tint(0), dead_t = murks::sight_tint(1);
        for (size_t i = 0; i < mask.size(); ++i) {
            const uint8_t *px = &vs.rgba[i * 4];
            const uint32_t t = px[0] | (px[1] << 8) | (px[2] << 16) | ((uint32_t)px[3] << 24);
            mask[i] = t == seen_t ? 2 : t == dead_t ? 1 : 0;
        }
        j.kv("from_col", col);
        j.kv("from_row", row);
        j.kv("eye", eye_m);
        j.kv("col", vs.origin.col);
        j.kv("row", vs.origin.row);
        j.kv("w", vs.w);
        j.kv("h", vs.h);
        j.kv("mask", base64(mask.data(), mask.size()));
        j.kv("seen", vs.seen);
        j.kv("total", vs.total);
    }
    j.close_obj();
    return answer(j);
}

// The ruler from hex a to hex b: straight km, grid bearing, both grid references, the travel
// time for tracked, wheeled and foot in `mode` (0 move, 1 road march, 2 deliberate) with each
// route, and the elevation profile along the line with the sight line (eye eye_m).
MK_EXPORT(mk_ruler) int mk_ruler(int ac, int ar, int bc, int br, int mode, double eye_m) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (w.map.in_bounds(ac, ar) && w.map.in_bounds(bc, br)) {
        const murks::Vec2 a = murks::hex_center({ac, ar}), b = murks::hex_center({bc, br});
        j.kv("km", std::hypot(b.x - a.x, b.y - a.y) / 1000.0);
        j.kv("bearing", murks::grid_bearing(a.x, a.y, b.x, b.y));
        j.kv("gr_a", murks::grid_ref(w.map, a.x, a.y));
        j.kv("gr_b", murks::grid_ref(w.map, b.x, b.y));
        mode = std::max(0, std::min(mode, (int)murks::MV_ASSAULT));
        static const char *kMob[3] = {"Tracked", "Wheeled", "On foot"};
        j.open_arr("routes");
        for (int m = 0; m < 3; ++m) {
            const murks::RouteEstimate r = w.route_estimate({ac, ar}, {bc, br}, m, mode);
            j.open_obj();
            j.kv("mobility", kMob[m]);
            j.kv("found", r.found);
            if (r.found) {
                j.kv("min", (double)std::round(r.minutes));
                j.kv("km", (double)r.km);
                j.kv("road_km", (double)r.road_km);
                write_path(j, "path", w, r.path);
            }
            j.close_obj();
        }
        j.close_arr();
        murks::Profile pf;
        murks::profile_line(w, {ac, ar}, {bc, br}, (float)std::max(1.0, std::min(eye_m, 60.0)), murks::SPOT_TARGET_M, pf);
        write_profile(j, pf);
    }
    j.close_obj();
    return answer(j);
}

// What the map says of a hex (terrain intelligence): terrain, elevation, slope, off-road going
// per mobility, cover, roads and water, the place, the grid reference.
MK_EXPORT(mk_hex_info) int mk_hex_info(int col, int row) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    if (w.map.in_bounds(col, row)) {
        const murks::HexCoord h{col, row};
        const murks::Hex &x = w.map.at(h);
        const murks::Vec2 c = murks::hex_center(h);
        j.kv("col", col);
        j.kv("row", row);
        j.kv("gr", murks::grid_ref(w.map, c.x, c.y));
        j.kv("terrain", murks::terrain_name(x.terrain));
        j.kv("terrain_kind", (int)x.terrain);
        j.kv("elevation", (int)x.elev);
        j.kv("cover", (int)x.cover);
        static const char *kDir[6] = {"east", "north-east", "north-west", "west", "south-west", "south-east"};
        int dir;
        const double pct = murks::hex_slope(w.map, col, row, dir);
        j.kv("slope_pct", pct);
        j.kv("slope_class", murks::slope_class(pct));
        j.kv("slope_down", dir >= 0 ? kDir[dir] : "");
        const int idx = w.map.index(h);
        j.kv("going_tracked", (double)murks::hex_going(w, idx, murks::M_TRACKED));
        j.kv("going_wheeled", (double)murks::hex_going(w, idx, murks::M_WHEELED));
        j.kv("going_foot", (double)murks::hex_going(w, idx, murks::M_FOOT));
        j.kv("cover_vehicles", (double)murks::terrain_cover_factor(x.terrain, false));
        j.kv("cover_infantry", (double)murks::terrain_cover_factor(x.terrain, true));
        j.kv("conceals", murks::terrain_conceals(x.terrain));
        j.kv("road", (x.features & murks::F_ROAD) != 0);
        j.kv("major_road", (x.features & murks::F_MAJOR_ROAD) != 0);
        j.kv("rail", (x.features & murks::F_RAIL) != 0);
        j.kv("river", (x.features & murks::F_RIVER) != 0);
        j.kv("bridge", (x.features & murks::F_BRIDGE) != 0);
        j.kv("place", w.place_name(h));
        if (x.settlement != murks::NO_SETTLEMENT) {
            const murks::Settlement &s = w.map.settlements[x.settlement];
            j.kv("settlement", s.name);
            j.kv("population", s.population);
        }
    }
    j.close_obj();
    return answer(j);
}

// The map grid's origin: easting = e0 + x, northing = n0 - y (world metres).
MK_EXPORT(mk_grid_origin) int mk_grid_origin() {
    murks::World &w = W();
    double e0 = 0, n0 = 0;
    murks::grid_origin(w.map, e0, n0);
    Json j;
    j.open_obj();
    j.kv("e0", e0);
    j.kv("n0", n0);
    j.close_obj();
    return answer(j);
}

// The company's map markings: [{i, kind, kind_name, name, pts: [x,y,...] world metres}].
MK_EXPORT(mk_markings) int mk_markings(int side) {
    murks::World &w = W();
    Json j;
    j.open_obj();
    j.open_arr("marks");
    if (side == murks::SIDE_PLAYER) {
        for (size_t i = 0; i < w.markings.size(); ++i) {
            const murks::Marking &m = w.markings[i];
            j.open_obj();
            j.kv("i", (int)i);
            j.kv("kind", (int)m.kind);
            j.kv("kind_name", murks::mark_kind_name(m.kind));
            j.kv("name", m.name);
            j.open_arr("pts");
            for (int v : m.xy) { j.comma(); j.num(v); }
            j.close_arr();
            j.close_obj();
        }
    }
    j.close_arr();
    j.close_obj();
    return answer(j);
}

// Markings: op 1 add (kind, the name, n points as int32 x,y world metres), 2 rename mark i,
// 3 remove mark i, 4 clear all. The company's only (-2). Returns the index / 0, -1 not possible.
MK_EXPORT(mk_mark) int mk_mark(int side, int op, int kind_or_i, const char *name, const int32_t *xy, int n) {
    murks::World &w = W();
    if (side != murks::SIDE_PLAYER) return -2;
    std::string nm = name ? name : "";
    if (nm.size() > (size_t)murks::MAX_MARK_NAME) {
        size_t k = murks::MAX_MARK_NAME;
        while (k > 0 && ((uint8_t)nm[k] & 0xC0) == 0x80) --k;
        nm.resize(k);
    }
    switch (op) {
    case 1: {
        if (kind_or_i < 0 || kind_or_i >= murks::MK_COUNT || n < 1) return -1;
        murks::Marking m;
        m.kind = (uint8_t)kind_or_i;
        m.name = nm;
        for (int i = 0; i < n && i < murks::MAX_MARK_POINTS; ++i) {
            m.xy.push_back(xy[i * 2]);
            m.xy.push_back(xy[i * 2 + 1]);
        }
        return w.add_marking(m);
    }
    case 2: return w.rename_marking(kind_or_i, nm) ? 0 : -1;
    case 3: return w.remove_marking(kind_or_i) ? 0 : -1;
    case 4: w.markings.clear(); return 0;
    }
    return -1;
}

// Quick save and load of the whole simulation (not the map). mk_save leaves the bytes in a
// buffer: mk_save_ptr / the returned size. mk_load takes bytes written into mk_alloc memory.
namespace {
std::vector<uint8_t> g_save;
}
MK_EXPORT(mk_save) int mk_save() {
    g_save = W().save_state();
    return (int)g_save.size();
}
MK_EXPORT(mk_save_ptr) const uint8_t *mk_save_ptr() { return g_save.data(); }
MK_EXPORT(mk_load) int mk_load(const uint8_t *data, int size) {
    std::string err;
    bool ok = W().load_state(data, (size_t)size, &err);
    g_text = err;
    return ok ? 1 : 0;
}
