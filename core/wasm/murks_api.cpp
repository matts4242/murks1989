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

#include <cstdarg>
#include <cstdio>
#include <cstdlib>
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
MK_EXPORT(mk_load_map) int mk_load_map(const uint8_t *data, int size) {
    return W().load_map(data, (size_t)size) ? 1 : 0;
}

// Procedural map for tests: chunks_x x chunks_y chunks of 64 x 64 hexes.
MK_EXPORT(mk_generate) void mk_generate(uint32_t seed, int chunks_x, int chunks_y) {
    W().generate(seed, chunks_x, chunks_y);
}

MK_EXPORT(mk_setup) void mk_setup(int kind, int extra_hostile_groups) {
    W().setup_scenario(extra_hostile_groups, kind);
    collect_events();
}

// A human in the hostile seat switches the hostile AI off (it also drives the rival side in
// the three-way; per-side AI is MRK-47).
MK_EXPORT(mk_set_hostile_ai) void mk_set_hostile_ai(int on) { W().hostile_ai = on != 0; }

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
    j.open_arr("units");
    for (const auto &u : w.units) {
        if (!u.alive || u.removed) continue;
        if (u.side == side) {
            write_unit(j, w, u, side, true, false);
        } else if (w.seen_by(u, side)) {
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
