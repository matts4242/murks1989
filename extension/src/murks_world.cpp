#include "murks_world.h"

#include "murks/geo.hpp"
#include "murks/planning.hpp"
#include "murks/render_data.hpp"

#include <godot_cpp/classes/mesh.hpp>
#include <godot_cpp/core/class_db.hpp>
#include <godot_cpp/variant/packed_byte_array.hpp>
#include <godot_cpp/variant/packed_color_array.hpp>
#include <godot_cpp/variant/packed_int32_array.hpp>

#include <cmath>
#include <cstdio>
#include <cstring>

using namespace godot;

namespace {

String to_gd(const std::string &s) { return String::utf8(s.c_str()); }

// What a unit is doing, in the words of the unit panel.
const char *order_text(const murks::Unit &u) {
    static const char *kModes[4] = {"Hasty", "Road march", "Deliberate", "Assault"};
    switch (u.order) {
        case murks::O_MOVE: return u.mode == murks::MV_HASTY ? "Moving" : kModes[u.mode < 4 ? u.mode : 0];
        case murks::O_RETREAT: return "Falling back";
        case murks::O_REGROUP: return "Regrouping on HQ";
        case murks::O_REST: return u.moving() ? "Moving to rest" : "Resting";
        default: return "Holding";
    }
}

const char *zone_name(int z) {
    switch (z) {
        case murks::Z_HOT: return "Hot";
        case murks::Z_WARM: return "Warm";
        default: return "Cold";
    }
}

const char *event_kind_name(int k) {
    switch (k) {
        case murks::EV_CONTACT: return "contact";
        case murks::EV_ORDER: return "order";
        case murks::EV_ARRIVED: return "arrived";
        case murks::EV_DESTROYED: return "destroyed";
        case murks::EV_RETREAT: return "retreat";
        case murks::EV_SUPPLY: return "supply";
        case murks::EV_UNDER_FIRE: return "under_fire";
        case murks::EV_HOLDING: return "holding";
        default: return "info";
    }
}

} // namespace

void MurksWorld::_bind_methods() {
    ClassDB::bind_method(D_METHOD("generate", "seed", "chunks_x", "chunks_y"), &MurksWorld::generate);
    ClassDB::bind_method(D_METHOD("load_map_bytes", "bytes"), &MurksWorld::load_map_bytes);
    ClassDB::bind_method(D_METHOD("get_map_info"), &MurksWorld::get_map_info);
    ClassDB::bind_method(D_METHOD("world_to_lonlat", "pos"), &MurksWorld::world_to_lonlat);
    ClassDB::bind_method(D_METHOD("setup_scenario", "hostile_groups", "kind"), &MurksWorld::setup_scenario, DEFVAL(0));
    ClassDB::bind_method(D_METHOD("get_scenario"), &MurksWorld::get_scenario);
    ClassDB::bind_method(D_METHOD("get_map_size"), &MurksWorld::get_map_size);
    ClassDB::bind_method(D_METHOD("get_chunk_count"), &MurksWorld::get_chunk_count);
    ClassDB::bind_method(D_METHOD("get_world_size"), &MurksWorld::get_world_size);
    ClassDB::bind_method(D_METHOD("get_chunk_origin", "chunk"), &MurksWorld::get_chunk_origin);
    ClassDB::bind_method(D_METHOD("hex_to_world", "hex"), &MurksWorld::hex_to_world);
    ClassDB::bind_method(D_METHOD("world_to_hex", "pos"), &MurksWorld::world_to_hex);
    ClassDB::bind_method(D_METHOD("get_hex_width"), &MurksWorld::get_hex_width);
    ClassDB::bind_method(D_METHOD("get_row_spacing"), &MurksWorld::get_row_spacing);
    ClassDB::bind_method(D_METHOD("build_chunk_mesh", "chunk"), &MurksWorld::build_chunk_mesh);
    ClassDB::bind_method(D_METHOD("load_contour_bytes", "bytes"), &MurksWorld::load_contour_bytes);
    ClassDB::bind_method(D_METHOD("has_contours"), &MurksWorld::has_contours);
    ClassDB::bind_method(D_METHOD("get_height_image"), &MurksWorld::get_height_image);
    ClassDB::bind_method(D_METHOD("get_height_pixel_size"), &MurksWorld::get_height_pixel_size);
    ClassDB::bind_method(D_METHOD("get_chunk_contour_labels", "chunk", "step"), &MurksWorld::get_chunk_contour_labels);
    ClassDB::bind_method(D_METHOD("get_chunk_spot_heights", "chunk"), &MurksWorld::get_chunk_spot_heights);
    ClassDB::bind_method(D_METHOD("build_overview_image"), &MurksWorld::build_overview_image);
    ClassDB::bind_method(D_METHOD("build_hex_data_image"), &MurksWorld::build_hex_data_image);
    ClassDB::bind_method(D_METHOD("build_plan_image", "mode"), &MurksWorld::build_plan_image);
    ClassDB::bind_method(D_METHOD("get_plan_key", "mode"), &MurksWorld::get_plan_key);
    ClassDB::bind_method(D_METHOD("get_plan_mode_name", "mode"), &MurksWorld::get_plan_mode_name);
    ClassDB::bind_method(D_METHOD("get_influence_view"), &MurksWorld::get_influence_view);
    ClassDB::bind_method(D_METHOD("get_diary"), &MurksWorld::get_diary);
    ClassDB::bind_method(D_METHOD("get_diary_count"), &MurksWorld::get_diary_count);
    ClassDB::bind_method(D_METHOD("get_viewshed", "hex", "eye_m"), &MurksWorld::get_viewshed);
    ClassDB::bind_method(D_METHOD("get_route_estimate", "from", "to", "mobility", "mode"), &MurksWorld::get_route_estimate);
    ClassDB::bind_method(D_METHOD("get_profile", "points", "eye_m"), &MurksWorld::get_profile);
    ClassDB::bind_method(D_METHOD("get_grid_ref", "pos"), &MurksWorld::get_grid_ref);
    ClassDB::bind_method(D_METHOD("get_grid_bearing", "a", "b"), &MurksWorld::get_grid_bearing);
    ClassDB::bind_method(D_METHOD("get_markings"), &MurksWorld::get_markings);
    ClassDB::bind_method(D_METHOD("add_marking", "kind", "name", "points"), &MurksWorld::add_marking);
    ClassDB::bind_method(D_METHOD("rename_marking", "index", "name"), &MurksWorld::rename_marking);
    ClassDB::bind_method(D_METHOD("remove_marking", "index"), &MurksWorld::remove_marking);
    ClassDB::bind_method(D_METHOD("clear_markings"), &MurksWorld::clear_markings);
    ClassDB::bind_method(D_METHOD("get_hex_info", "hex"), &MurksWorld::get_hex_info);
    ClassDB::bind_method(D_METHOD("get_settlements", "min_population"), &MurksWorld::get_settlements);
    ClassDB::bind_method(D_METHOD("advance", "ticks", "budget_ms"), &MurksWorld::advance);
    ClassDB::bind_method(D_METHOD("get_time_minutes"), &MurksWorld::get_time_minutes);
    ClassDB::bind_method(D_METHOD("get_time_string"), &MurksWorld::get_time_string);
    ClassDB::bind_method(D_METHOD("is_night"), &MurksWorld::is_night);
    ClassDB::bind_method(D_METHOD("get_weather"), &MurksWorld::get_weather);
    ClassDB::bind_method(D_METHOD("set_weather", "kind", "wet"), &MurksWorld::set_weather);
    ClassDB::bind_method(D_METHOD("set_weather_station", "station"), &MurksWorld::set_weather_station);
    ClassDB::bind_method(D_METHOD("call_for_fire", "id", "hex"), &MurksWorld::call_for_fire);
    ClassDB::bind_method(D_METHOD("order_blind_fire", "id", "hex"), &MurksWorld::order_blind_fire);
    ClassDB::bind_method(D_METHOD("cancel_fire_request", "request_id"), &MurksWorld::cancel_fire_request);
    ClassDB::bind_method(D_METHOD("prioritise_fire_request", "request_id"), &MurksWorld::prioritise_fire_request);
    ClassDB::bind_method(D_METHOD("order_insist", "id"), &MurksWorld::order_insist);
    ClassDB::bind_method(D_METHOD("set_fs_pool", "id", "pool"), &MurksWorld::set_fs_pool);
    ClassDB::bind_method(D_METHOD("get_fire_requests"), &MurksWorld::get_fire_requests);
    ClassDB::bind_method(D_METHOD("create_fire_plan", "name", "pool", "targets", "cycles", "at_min"), &MurksWorld::create_fire_plan);
    ClassDB::bind_method(D_METHOD("fire_fire_plan", "plan_id"), &MurksWorld::fire_fire_plan);
    ClassDB::bind_method(D_METHOD("delete_fire_plan", "plan_id"), &MurksWorld::delete_fire_plan);
    ClassDB::bind_method(D_METHOD("get_fire_plans"), &MurksWorld::get_fire_plans);
    ClassDB::bind_method(D_METHOD("player_in_hot_zone"), &MurksWorld::player_in_hot_zone);
    ClassDB::bind_method(D_METHOD("player_in_contact"), &MurksWorld::player_in_contact);
    ClassDB::bind_method(D_METHOD("get_objectives"), &MurksWorld::get_objectives);
    ClassDB::bind_method(D_METHOD("save_state"), &MurksWorld::save_state);
    ClassDB::bind_method(D_METHOD("load_state", "bytes"), &MurksWorld::load_state);
    ClassDB::bind_method(D_METHOD("get_units_snapshot"), &MurksWorld::get_units_snapshot);
    ClassDB::bind_method(D_METHOD("get_unit_stride"), &MurksWorld::get_unit_stride);
    ClassDB::bind_method(D_METHOD("get_unit_info", "id"), &MurksWorld::get_unit_info);
    ClassDB::bind_method(D_METHOD("order_move", "id", "hex", "mode"), &MurksWorld::order_move, DEFVAL(0));
    ClassDB::bind_method(D_METHOD("order_route", "id", "route"), &MurksWorld::order_route);
    ClassDB::bind_method(D_METHOD("route_delay", "id", "route"), &MurksWorld::route_delay);
    ClassDB::bind_method(D_METHOD("order_group_route", "gid", "route"), &MurksWorld::order_group_route);
    ClassDB::bind_method(D_METHOD("plan_leg", "id", "from", "to", "mode"), &MurksWorld::plan_leg);
    ClassDB::bind_method(D_METHOD("order_fall_back", "id"), &MurksWorld::order_fall_back);
    ClassDB::bind_method(D_METHOD("order_regroup", "id", "rest"), &MurksWorld::order_regroup);
    ClassDB::bind_method(D_METHOD("order_dismount", "id"), &MurksWorld::order_dismount);
    ClassDB::bind_method(D_METHOD("order_mount", "id"), &MurksWorld::order_mount);
    ClassDB::bind_method(D_METHOD("set_stance", "id", "roe", "break_contact"), &MurksWorld::set_stance);
    ClassDB::bind_method(D_METHOD("order_hold", "id"), &MurksWorld::order_hold);
    ClassDB::bind_method(D_METHOD("estimate_command_delay", "id"), &MurksWorld::estimate_command_delay);
    ClassDB::bind_method(D_METHOD("create_group", "ids", "leader"), &MurksWorld::create_group);
    ClassDB::bind_method(D_METHOD("disband_group", "gid"), &MurksWorld::disband_group);
    ClassDB::bind_method(D_METHOD("set_group_shape", "gid", "shape", "spacing"), &MurksWorld::set_group_shape);
    ClassDB::bind_method(D_METHOD("order_group_move", "gid", "hex", "mode"), &MurksWorld::order_group_move, DEFVAL(0));
    ClassDB::bind_method(D_METHOD("order_group_hold", "gid"), &MurksWorld::order_group_hold);
    ClassDB::bind_method(D_METHOD("get_groups"), &MurksWorld::get_groups);
    ClassDB::bind_method(D_METHOD("get_oob"), &MurksWorld::get_oob);
    ClassDB::bind_method(D_METHOD("oob_assign", "ids", "target", "how"), &MurksWorld::oob_assign);
    ClassDB::bind_method(D_METHOD("oob_move", "id", "ref", "after"), &MurksWorld::oob_move);
    ClassDB::bind_method(D_METHOD("set_standoff", "id", "standoff"), &MurksWorld::set_standoff);
    ClassDB::bind_method(D_METHOD("set_default_standoff", "standoff"), &MurksWorld::set_default_standoff);
    ClassDB::bind_method(D_METHOD("get_default_standoff"), &MurksWorld::get_default_standoff);
    ClassDB::bind_method(D_METHOD("get_visible_hexes", "id"), &MurksWorld::get_visible_hexes);
    ClassDB::bind_method(D_METHOD("poll_events"), &MurksWorld::poll_events);
    ClassDB::bind_method(D_METHOD("get_stats"), &MurksWorld::get_stats);
    ClassDB::bind_method(D_METHOD("order_rejoin", "id"), &MurksWorld::order_rejoin);
    ClassDB::bind_method(D_METHOD("request_reinforcements", "id"), &MurksWorld::request_reinforcements);
    ClassDB::bind_method(D_METHOD("get_holdings"), &MurksWorld::get_holdings);
    ClassDB::bind_method(D_METHOD("get_holding", "hid"), &MurksWorld::get_holding);
    ClassDB::bind_method(D_METHOD("holding_at", "hex"), &MurksWorld::holding_at);
    ClassDB::bind_method(D_METHOD("set_training", "hid", "on"), &MurksWorld::set_training);
    ClassDB::bind_method(D_METHOD("train_engineers", "hid"), &MurksWorld::train_engineers);
    ClassDB::bind_method(D_METHOD("order_garage_job", "hid", "kind", "unit_id"), &MurksWorld::order_garage_job);
    ClassDB::bind_method(D_METHOD("cancel_garage_job", "index"), &MurksWorld::cancel_garage_job);
    ClassDB::bind_method(D_METHOD("build", "id", "kind"), &MurksWorld::build);
    ClassDB::bind_method(D_METHOD("levy", "hid", "kind"), &MurksWorld::levy);
    ClassDB::bind_method(D_METHOD("set_supply_route", "source", "dest"), &MurksWorld::set_supply_route);
    ClassDB::bind_method(D_METHOD("cancel_supply_route", "rid"), &MurksWorld::cancel_supply_route);
    ClassDB::bind_method(D_METHOD("get_supply_routes"), &MurksWorld::get_supply_routes);
    ClassDB::bind_method(D_METHOD("is_orderable", "id"), &MurksWorld::is_orderable);
    ClassDB::bind_method(D_METHOD("set_sandbox", "on"), &MurksWorld::set_sandbox);
    ClassDB::bind_method(D_METHOD("is_sandbox"), &MurksWorld::is_sandbox);
    ClassDB::bind_method(D_METHOD("set_hostile_ai", "on"), &MurksWorld::set_hostile_ai);
    ClassDB::bind_method(D_METHOD("get_hostile_ai"), &MurksWorld::get_hostile_ai);
    ClassDB::bind_method(D_METHOD("sandbox_place", "side", "kind", "hex"), &MurksWorld::sandbox_place);
    ClassDB::bind_method(D_METHOD("sandbox_remove", "id"), &MurksWorld::sandbox_remove);
    ClassDB::bind_method(D_METHOD("set_start_time", "day", "hour"), &MurksWorld::set_start_time);
    ClassDB::bind_method(D_METHOD("is_clock_started"), &MurksWorld::is_clock_started);
    ClassDB::bind_method(D_METHOD("set_reveal_hostiles", "on"), &MurksWorld::set_reveal_hostiles);
    ClassDB::bind_method(D_METHOD("get_civilians_snapshot"), &MurksWorld::get_civilians_snapshot);
    ClassDB::bind_method(D_METHOD("get_civilian_info", "id"), &MurksWorld::get_civilian_info);
    ClassDB::bind_method(D_METHOD("sandbox_place_civilian", "kind", "hex"), &MurksWorld::sandbox_place_civilian);
    ClassDB::bind_method(D_METHOD("sandbox_remove_civilian", "id"), &MurksWorld::sandbox_remove_civilian);
    ClassDB::bind_method(D_METHOD("get_reveal_hostiles"), &MurksWorld::get_reveal_hostiles);
    ClassDB::bind_method(D_METHOD("set_reveal_terrain", "on"), &MurksWorld::set_reveal_terrain);
    ClassDB::bind_method(D_METHOD("get_reveal_terrain"), &MurksWorld::get_reveal_terrain);
    ClassDB::bind_method(D_METHOD("get_surveyed_percent"), &MurksWorld::get_surveyed_percent);
}

Dictionary MurksWorld::generate(int seed, int chunks_x, int chunks_y) {
    murks::GenStats st = world_.generate((uint32_t)seed, chunks_x, chunks_y);
    generated_ = true;
    Dictionary d;
    d["ms_total"] = st.ms_total;
    d["ms_terrain"] = st.ms_terrain;
    d["ms_roads"] = st.ms_roads + st.ms_rail;
    d["hexes"] = world_.map.hex_count();
    d["memory_mb"] = world_.map.memory_bytes() / 1.0e6;
    d["settlements"] = st.settlements;
    d["cities"] = st.cities;
    d["road_hexes"] = st.road_hexes;
    d["rail_hexes"] = st.rail_hexes;
    d["river_hexes"] = st.river_hexes;
    return d;
}

Dictionary MurksWorld::load_map_bytes(const PackedByteArray &bytes) {
    Dictionary d;
    generated_ = world_.load_map(bytes.ptr(), (size_t)bytes.size());
    contours_.clear(); // they belong to the map that was loaded before
    d["ok"] = generated_;
    if (!generated_) return d;
    murks::GenStats st;
    murks::count_map_stats(world_.map, st);
    d["hexes"] = world_.map.hex_count();
    d["memory_mb"] = world_.map.memory_bytes() / 1.0e6;
    d["settlements"] = st.settlements;
    d["cities"] = st.cities;
    d["road_hexes"] = st.road_hexes;
    d["rail_hexes"] = st.rail_hexes;
    d["river_hexes"] = st.river_hexes;
    d["ms_total"] = 0;
    return d;
}

Dictionary MurksWorld::get_map_info() const {
    Dictionary d;
    d["name"] = to_gd(world_.map.name);
    d["epsg"] = world_.map.epsg;
    d["cols"] = world_.map.cols();
    d["rows"] = world_.map.rows();
    d["width_km"] = world_.map.width_m() / 1000.0;
    d["height_km"] = world_.map.height_m() / 1000.0;
    d["settlements"] = (int)world_.map.settlements.size();
    // Grid (MRK-26): easting = grid_e0 + x, northing = grid_n0 - y, in metres.
    double e0 = 0, n0 = 0;
    murks::grid_origin(world_.map, e0, n0);
    d["grid_e0"] = e0;
    d["grid_n0"] = n0;
    return d;
}

Vector2 MurksWorld::world_to_lonlat(Vector2 pos) const {
    double lon, lat;
    if (!murks::world_to_lonlat(world_.map, pos.x, pos.y, lon, lat)) return Vector2(NAN, NAN);
    return Vector2((real_t)lon, (real_t)lat);
}

int MurksWorld::get_scenario() const { return (int)world_.scenario; }

void MurksWorld::setup_scenario(int hostile_groups, int kind) {
    if (generated_) world_.setup_scenario(hostile_groups, kind);
}

Vector2i MurksWorld::get_map_size() const { return Vector2i(world_.map.cols(), world_.map.rows()); }
Vector2i MurksWorld::get_chunk_count() const { return Vector2i(world_.map.chunks_x(), world_.map.chunks_y()); }
Vector2 MurksWorld::get_world_size() const { return Vector2(world_.map.width_m(), world_.map.height_m()); }
float MurksWorld::get_hex_width() const { return (float)murks::HEX_WIDTH; }
float MurksWorld::get_row_spacing() const { return (float)murks::ROW_SPACING; }

Vector2 MurksWorld::get_chunk_origin(Vector2i chunk) const {
    double ox, oy;
    murks::chunk_origin(chunk.x, chunk.y, ox, oy);
    return Vector2((real_t)ox, (real_t)oy);
}

Vector2 MurksWorld::hex_to_world(Vector2i hex) const {
    murks::Vec2 c = murks::hex_center({hex.x, hex.y});
    return Vector2((real_t)c.x, (real_t)c.y);
}

Vector2i MurksWorld::world_to_hex(Vector2 pos) const {
    murks::HexCoord h = murks::world_to_hex(pos.x, pos.y);
    return Vector2i(h.col, h.row);
}

// Copies core triangle geometry (positions, vertex colours, indices) into a Godot mesh.
static void fill_triangle_mesh(const murks::ChunkGeometry &g, Ref<ArrayMesh> &mesh) {
    const int64_t nv = (int64_t)g.xy.size() / 2;
    if (nv == 0 || g.indices.empty()) return;
    PackedVector2Array verts;
    verts.resize(nv);
    Vector2 *vp = verts.ptrw();
    for (int64_t i = 0; i < nv; ++i) vp[i] = Vector2(g.xy[i * 2], g.xy[i * 2 + 1]);

    PackedColorArray cols;
    cols.resize(nv);
    Color *cp = cols.ptrw();
    for (int64_t i = 0; i < nv; ++i) {
        uint32_t c = g.rgba[i];
        cp[i] = Color((c & 255) / 255.0f, ((c >> 8) & 255) / 255.0f, ((c >> 16) & 255) / 255.0f,
                      ((c >> 24) & 255) / 255.0f);
    }

    PackedInt32Array idx;
    idx.resize((int64_t)g.indices.size());
    std::memcpy(idx.ptrw(), g.indices.data(), g.indices.size() * sizeof(int32_t));

    Array arrays;
    arrays.resize(Mesh::ARRAY_MAX);
    arrays[Mesh::ARRAY_VERTEX] = verts;
    arrays[Mesh::ARRAY_COLOR] = cols;
    arrays[Mesh::ARRAY_INDEX] = idx;
    mesh->add_surface_from_arrays(Mesh::PRIMITIVE_TRIANGLES, arrays);
}

// Roads, rivers and railways of a chunk (the ground itself is painted by the terrain shader).
Ref<ArrayMesh> MurksWorld::build_chunk_mesh(Vector2i chunk) const {
    Ref<ArrayMesh> mesh;
    mesh.instantiate();
    if (!generated_ || chunk.x < 0 || chunk.y < 0 || chunk.x >= world_.map.chunks_x() ||
        chunk.y >= world_.map.chunks_y())
        return mesh;
    murks::ChunkGeometry g;
    murks::build_chunk_lines(world_.map, chunk.x, chunk.y, g);
    fill_triangle_mesh(g, mesh);
    return mesh;
}

// The relief file must have been baked for this map: same number of chunks.
bool MurksWorld::load_contour_bytes(const PackedByteArray &bytes) {
    if (!generated_ || !contours_.load(bytes.ptr(), (size_t)bytes.size())) {
        contours_.clear();
        return false;
    }
    if (contours_.chunks_x() != world_.map.chunks_x() || contours_.chunks_y() != world_.map.chunks_y()) {
        contours_.clear();
        return false;
    }
    return true;
}

bool MurksWorld::has_contours() const {
    return contours_.loaded();
}

// The height raster as a 16-bit float image (metres), for the shader that draws the
// height bands. Empty if no relief file is loaded.
Ref<Image> MurksWorld::get_height_image() const {
    Ref<Image> img;
    if (!contours_.loaded()) return img;
    std::vector<uint16_t> half;
    contours_.heights_half(half);
    PackedByteArray bytes;
    bytes.resize((int64_t)half.size() * 2);
    std::memcpy(bytes.ptrw(), half.data(), half.size() * 2);
    return Image::create_from_data(contours_.raster_w(), contours_.raster_h(), false, Image::FORMAT_RH, bytes);
}

float MurksWorld::get_height_pixel_size() const {
    return contours_.raster_pixel();
}

// [x, y, angle, height] per height figure, in world metres, for contours that are multiples of `step`.
PackedFloat32Array MurksWorld::get_chunk_contour_labels(Vector2i chunk, int step) const {
    PackedFloat32Array out;
    std::vector<murks::ContourLabel> labels;
    contours_.labels(chunk.x, chunk.y, step, labels);
    double ox, oy;
    murks::chunk_origin(chunk.x, chunk.y, ox, oy);
    out.resize((int64_t)labels.size() * 4);
    float *p = out.ptrw();
    for (size_t i = 0; i < labels.size(); ++i) {
        p[i * 4] = (float)(ox + labels[i].x);
        p[i * 4 + 1] = (float)(oy + labels[i].y);
        p[i * 4 + 2] = labels[i].angle;
        p[i * 4 + 3] = (float)labels[i].level;
    }
    return out;
}

// [x, y, height] per spot height, in world metres.
PackedFloat32Array MurksWorld::get_chunk_spot_heights(Vector2i chunk) const {
    PackedFloat32Array out;
    std::vector<murks::SpotHeight> spots;
    contours_.spots(chunk.x, chunk.y, spots);
    double ox, oy;
    murks::chunk_origin(chunk.x, chunk.y, ox, oy);
    out.resize((int64_t)spots.size() * 3);
    float *p = out.ptrw();
    for (size_t i = 0; i < spots.size(); ++i) {
        p[i * 3] = (float)(ox + spots[i].x);
        p[i * 3 + 1] = (float)(oy + spots[i].y);
        p[i * 3 + 2] = (float)spots[i].elev;
    }
    return out;
}

// Planning map (MRK-25): the tint of a whole-map mode, one RGBA8 pixel per hex.
Ref<Image> MurksWorld::build_plan_image(int mode) const {
    std::vector<uint8_t> rgba;
    murks::build_plan_rgba(world_, mode, rgba);
    PackedByteArray bytes;
    bytes.resize((int64_t)rgba.size());
    std::memcpy(bytes.ptrw(), rgba.data(), rgba.size());
    return Image::create_from_data(world_.map.cols(), world_.map.rows(), false, Image::FORMAT_RGBA8, bytes);
}

// The colour key of a mode: [Color tint (alpha = strength, 0 for a note row), label, note] per row.
Array MurksWorld::get_plan_key(int mode) const {
    std::vector<murks::PlanKey> key;
    murks::plan_key(mode, key);
    Array out;
    for (const auto &k : key) {
        Array row;
        row.append(Color((k.rgba & 255) / 255.0f, ((k.rgba >> 8) & 255) / 255.0f, ((k.rgba >> 16) & 255) / 255.0f,
                         ((k.rgba >> 24) & 255) / 255.0f));
        row.append(to_gd(k.label));
        row.append(to_gd(k.note));
        out.append(row);
    }
    return out;
}

String MurksWorld::get_plan_mode_name(int mode) const {
    return to_gd(std::string(murks::plan_mode_name(mode)));
}

// Line of sight from a hex at an eye height to 12 km, as the rules check it (target 2.5 m).
// {origin: Vector2i, size: Vector2i, image: Image (RGBA8 tint per hex), seen: int, total: int}
Array MurksWorld::get_diary() const {
    Array out;
    for (const auto &e : world_.diary) {
        Dictionary d;
        d["time"] = (int64_t)e.time;
        d["title"] = to_gd(e.title);
        d["time_string"] = to_gd(murks::World::time_string_at(e.time));
        d["text"] = to_gd(e.text);
        out.push_back(d);
    }
    return out;
}

int MurksWorld::get_diary_count() const { return (int)world_.diary.size(); }

// The sphere of influence: a box of hexes round it with one tint each (as get_viewshed, but
// nothing outside the box), and a mask per hex (InfluenceKind) for the status bar.
Dictionary MurksWorld::get_influence_view() const {
    Dictionary d;
    if (!generated_) return d;
    murks::Viewshed vs;
    murks::influence_view(world_, vs);
    d["held_km2"] = world_.influence_count().held * murks::HEX_KM2;
    d["watched_km2"] = world_.influence_count().watched * murks::HEX_KM2;
    d["time"] = (int64_t)world_.time_min;
    if (vs.w <= 0 || vs.h <= 0) return d;
    PackedByteArray bytes;
    bytes.resize((int64_t)vs.rgba.size());
    std::memcpy(bytes.ptrw(), vs.rgba.data(), vs.rgba.size());
    d["origin"] = Vector2i(vs.origin.col, vs.origin.row);
    d["size"] = Vector2i(vs.w, vs.h);
    d["image"] = Image::create_from_data(vs.w, vs.h, false, Image::FORMAT_RGBA8, bytes);
    PackedByteArray mask;
    mask.resize((int64_t)vs.w * vs.h);
    const uint32_t held_t = murks::influence_tint(murks::INF_HELD), watched_t = murks::influence_tint(murks::INF_WATCHED),
                   cont_t = murks::influence_tint(murks::INF_CONTESTED);
    for (int64_t i = 0; i < (int64_t)vs.w * vs.h; ++i) {
        const uint8_t *px = &vs.rgba[(size_t)i * 4];
        const uint32_t t = px[0] | (px[1] << 8) | (px[2] << 16) | ((uint32_t)px[3] << 24);
        mask.set(i, t == held_t ? murks::INF_HELD : t == watched_t ? murks::INF_WATCHED : t == cont_t ? murks::INF_CONTESTED : 0);
    }
    d["mask"] = mask;
    d["outside"] = Color(0, 0, 0, 0);
    return d;
}

Dictionary MurksWorld::get_viewshed(Vector2i hex, float eye_m) const {
    Dictionary d;
    murks::HexCoord from{hex.x, hex.y};
    if (!generated_ || !world_.map.in_bounds(from)) return d;
    murks::Viewshed vs;
    murks::viewshed(world_, from, eye_m, murks::SPOT_TARGET_M, murks::SIGHT_RADIUS_HEXES, vs);
    PackedByteArray bytes;
    bytes.resize((int64_t)vs.rgba.size());
    std::memcpy(bytes.ptrw(), vs.rgba.data(), vs.rgba.size());
    d["origin"] = Vector2i(vs.origin.col, vs.origin.row);
    d["size"] = Vector2i(vs.w, vs.h);
    d["image"] = Image::create_from_data(vs.w, vs.h, false, Image::FORMAT_RGBA8, bytes);
    // 0 out of range, 1 dead ground, 2 seen, per hex of the box (for the status bar).
    PackedByteArray mask;
    mask.resize((int64_t)vs.w * vs.h);
    const uint32_t seen_t = murks::sight_tint(0), dead_t = murks::sight_tint(1);
    for (int64_t i = 0; i < (int64_t)vs.w * vs.h; ++i) {
        const uint8_t *px = &vs.rgba[(size_t)i * 4];
        uint32_t t = px[0] | (px[1] << 8) | (px[2] << 16) | ((uint32_t)px[3] << 24);
        mask.set(i, t == seen_t ? 2 : (t == dead_t ? 1 : 0));
    }
    d["mask"] = mask;
    d["seen"] = vs.seen;
    d["total"] = vs.total;
    d["outside"] = Color(((murks::sight_tint(2)) & 255) / 255.0f, ((murks::sight_tint(2) >> 8) & 255) / 255.0f,
                         ((murks::sight_tint(2) >> 16) & 255) / 255.0f, ((murks::sight_tint(2) >> 24) & 255) / 255.0f);
    return d;
}

// --- Planning tools (MRK-26) ---

// The ruler's travel estimate between two hexes for a mobility class and move mode.
Dictionary MurksWorld::get_route_estimate(Vector2i from, Vector2i to, int mobility, int mode) {
    Dictionary d;
    if (!generated_ || mode < 0 || mode > murks::MV_ASSAULT) return d;
    murks::HexCoord a{from.x, from.y}, b{to.x, to.y};
    murks::RouteEstimate r = world_.route_estimate(a, b, mobility, mode);
    d["found"] = r.found;
    d["minutes"] = r.minutes;
    d["km"] = r.km;
    d["road_km"] = r.road_km;
    d["unsurveyed_km"] = r.unsurveyed_km; // MRK-33: planned on the general sheet there
    PackedVector2Array path;
    if (r.found && world_.map.in_bounds(a)) {
        murks::Vec2 c = murks::hex_center(a);
        path.push_back(Vector2((real_t)c.x, (real_t)c.y));
        for (int idx : r.path) {
            c = murks::hex_center(world_.map.coord_of(idx));
            path.push_back(Vector2((real_t)c.x, (real_t)c.y));
        }
    }
    d["path"] = path;
    return d;
}

// Elevation profile. Two points: the straight line between their hexes, with the sight line
// from an eye eye_m up at the start to a target (the spotting model's height) at the end. More
// points: a route through their hexes (hex centres of a path), no sight line.
Dictionary MurksWorld::get_profile(PackedVector2Array points, float eye_m) const {
    Dictionary d;
    if (!generated_ || points.size() < 2) return d;
    murks::Profile pf;
    if (points.size() == 2) {
        murks::HexCoord a = murks::world_to_hex(points[0].x, points[0].y), b = murks::world_to_hex(points[1].x, points[1].y);
        if (!world_.map.in_bounds(a) || !world_.map.in_bounds(b)) return d;
        murks::profile_line(world_, a, b, eye_m, murks::SPOT_TARGET_M, pf);
    } else {
        std::vector<murks::HexCoord> hexes;
        for (int64_t i = 0; i < points.size(); ++i) {
            murks::HexCoord h = murks::world_to_hex(points[i].x, points[i].y);
            if (!world_.map.in_bounds(h)) break;
            if (hexes.empty() || hexes.back() != h) hexes.push_back(h);
        }
        murks::profile_route(world_, hexes, pf);
    }
    PackedFloat32Array km, ground, cover;
    PackedInt32Array terrain;
    PackedVector2Array centres;
    for (const auto &p : pf.pts) {
        km.push_back(p.km);
        ground.push_back((float)p.ground);
        cover.push_back((float)p.cover);
        terrain.push_back(p.terrain);
        murks::Vec2 c = murks::hex_center(p.hex);
        centres.push_back(Vector2((real_t)c.x, (real_t)c.y));
    }
    d["km"] = km;
    d["ground"] = ground;
    d["cover"] = cover;
    d["terrain"] = terrain;
    d["centres"] = centres;
    d["block"] = pf.block;
    d["eye"] = pf.eye_m;
    d["target"] = pf.target_m;
    d["climb"] = pf.climb_m;
    d["descent"] = pf.descent_m;
    d["steepest"] = pf.steepest_pct;
    return d;
}

String MurksWorld::get_grid_ref(Vector2 pos) const {
    if (!generated_) return String();
    return to_gd(murks::grid_ref(world_.map, pos.x, pos.y));
}

float MurksWorld::get_grid_bearing(Vector2 a, Vector2 b) const {
    return (float)murks::grid_bearing(a.x, a.y, b.x, b.y);
}

Array MurksWorld::get_markings() const {
    Array out;
    for (const auto &m : world_.markings) {
        Dictionary d;
        d["kind"] = (int)m.kind;
        d["name"] = to_gd(m.name);
        PackedVector2Array pts;
        for (size_t i = 0; i + 1 < m.xy.size(); i += 2) pts.push_back(Vector2((real_t)m.xy[i], (real_t)m.xy[i + 1]));
        d["points"] = pts;
        out.append(d);
    }
    return out;
}

// A marking's name as UTF-8, cut to the core's limit on a character boundary.
static std::string mark_name(const String &name) {
    std::string s = name.strip_edges().utf8().get_data();
    if (s.size() > (size_t)murks::MAX_MARK_NAME) {
        size_t n = murks::MAX_MARK_NAME;
        while (n > 0 && ((uint8_t)s[n] & 0xC0) == 0x80) --n;
        s.resize(n);
    }
    return s;
}

int MurksWorld::add_marking(int kind, String name, PackedVector2Array points) {
    if (kind < 0 || kind >= murks::MK_COUNT) return -1;
    murks::Marking m;
    m.kind = (uint8_t)kind;
    m.name = mark_name(name);
    for (int64_t i = 0; i < points.size(); ++i) {
        m.xy.push_back((int)std::lround(points[i].x));
        m.xy.push_back((int)std::lround(points[i].y));
    }
    return world_.add_marking(m);
}

bool MurksWorld::rename_marking(int index, String name) { return world_.rename_marking(index, mark_name(name)); }

bool MurksWorld::remove_marking(int index) { return world_.remove_marking(index); }

void MurksWorld::clear_markings() { world_.markings.clear(); }

// Per-hex terrain, density, elevation and cover for the terrain shader (one pixel per hex).
Ref<Image> MurksWorld::build_hex_data_image() const {
    std::vector<uint8_t> rgba;
    murks::build_hex_data_rgba(world_.map, rgba);
    PackedByteArray bytes;
    bytes.resize((int64_t)rgba.size());
    std::memcpy(bytes.ptrw(), rgba.data(), rgba.size());
    return Image::create_from_data(world_.map.cols(), world_.map.rows(), false, Image::FORMAT_RGBA8, bytes);
}

Ref<Image> MurksWorld::build_overview_image() const {
    std::vector<uint8_t> rgba;
    murks::build_overview_rgba(world_.map, rgba);
    PackedByteArray bytes;
    bytes.resize((int64_t)rgba.size());
    std::memcpy(bytes.ptrw(), rgba.data(), rgba.size());
    return Image::create_from_data(world_.map.cols(), world_.map.rows(), false, Image::FORMAT_RGBA8, bytes);
}

Dictionary MurksWorld::get_hex_info(Vector2i hex) const {
    Dictionary d;
    murks::HexCoord h{hex.x, hex.y};
    if (!generated_ || !world_.map.in_bounds(h)) return d;
    // What the company knows of the hex (MRK-33): the true hex once surveyed, else the general
    // sheet's view of it, so the readouts never show ground it has not seen.
    const int hidx = world_.map.index(h);
    const bool surveyed = world_.surveyed(murks::SIDE_PLAYER, hidx);
    const murks::Hex x = world_.known_hex(murks::SIDE_PLAYER, hidx);
    d["col"] = hex.x;
    d["row"] = hex.y;
    d["surveyed"] = surveyed;
    d["terrain"] = murks::terrain_name(x.terrain);
    d["elevation"] = (int)x.elev;
    d["cover"] = (int)x.cover;
    {
        // Steepest grade to a neighbouring hex, and which way the ground falls (on the smoothed
        // heights where the hex is not surveyed).
        static const char *kDir[6] = {"east", "north-east", "north-west", "west", "south-west", "south-east"};
        int dir = -1;
        double pct = 0;
        if (surveyed) {
            pct = murks::hex_slope(world_.map, hex.x, hex.y, dir);
        } else {
            for (int k = 0; k < 6; ++k) {
                const murks::HexCoord nb = murks::neighbor(h, k);
                if (!world_.map.in_bounds(nb)) continue;
                const double g = 100.0 * (world_.general_elev(hidx) - world_.general_elev(world_.map.index(nb))) / murks::HEX_WIDTH;
                if (g > pct) {
                    pct = g;
                    dir = k;
                }
            }
        }
        d["slope_percent"] = pct;
        d["slope_degrees"] = std::atan(pct / 100.0) * 180.0 / 3.14159265358979323846;
        d["slope_class"] = murks::slope_class(pct);
        d["slope_down"] = dir >= 0 ? to_gd(std::string(kDir[dir])) : String();
    }
    {
        // The planning map's figures for this hex: going off-road per mobility (minutes),
        // cover factors and whether it hides a unit that sits still.
        const int idx = hidx;
        d["going_tracked"] = murks::hex_going(world_, idx, murks::M_TRACKED);
        d["going_wheeled"] = murks::hex_going(world_, idx, murks::M_WHEELED);
        d["going_foot"] = murks::hex_going(world_, idx, murks::M_FOOT);
        d["cover_vehicles"] = murks::terrain_cover_factor(x.terrain, false);
        d["cover_infantry"] = murks::terrain_cover_factor(x.terrain, true);
        d["conceals"] = murks::terrain_conceals(x.terrain);
    }
    d["road"] = (x.features & murks::F_ROAD) != 0;
    d["major_road"] = (x.features & murks::F_MAJOR_ROAD) != 0;
    d["rail"] = (x.features & murks::F_RAIL) != 0;
    d["river"] = (x.features & murks::F_RIVER) != 0;
    d["bridge"] = (x.features & murks::F_BRIDGE) != 0;
    d["place"] = to_gd(world_.place_name(h));
    if (x.settlement != murks::NO_SETTLEMENT) {
        const murks::Settlement &s = world_.map.settlements[x.settlement];
        d["settlement"] = to_gd(s.name);
        d["population"] = s.population;
    }
    return d;
}

Array MurksWorld::get_settlements(int min_population) const {
    Array out;
    for (const auto &s : world_.map.settlements) {
        if (s.population < min_population) continue;
        Dictionary d;
        d["name"] = to_gd(s.name);
        d["population"] = s.population;
        d["radius"] = s.radius;
        murks::Vec2 c = murks::hex_center(s.pos);
        d["pos"] = Vector2((real_t)c.x, (real_t)c.y);
        out.push_back(d);
    }
    return out;
}

int MurksWorld::advance(int ticks, double budget_ms) { return generated_ ? world_.advance(ticks, budget_ms) : 0; }
int MurksWorld::get_time_minutes() const { return (int)world_.time_min; }
String MurksWorld::get_time_string() const { return to_gd(world_.time_string()); }
bool MurksWorld::is_night() const { return world_.is_night(); }

// Weather: what the info window and the unit panel show.
Dictionary MurksWorld::get_weather() const {
    Dictionary d;
    d["kind"] = (int)world_.weather;
    d["name"] = String(murks::weather_name(world_.weather));
    d["vis_km"] = world_.visibility_m / 1000.0;
    d["sight_km"] = world_.sight_limit_hexes() * 0.5;           // nobody spots further than this now
    d["temp_c"] = world_.temperature_c;                          // -99 unknown
    d["cloud"] = (int)world_.cloud_eighths;                      // eighths, 9 unknown
    d["real"] = world_.weather_real();                           // a 1989 station report
    d["station_index"] = world_.weather_station;
    d["station"] = world_.weather_station >= 0 ? String::utf8(murks::weather_station(world_.weather_station).name) : String();
    d["wet"] = world_.ground_wet;
    d["night"] = world_.is_night();
    d["since_min"] = (int64_t)(world_.time_min - world_.weather_since);
    // Off-road going on this ground, as a factor on the dry time.
    d["mud_tracked"] = murks::mud_factor(murks::M_TRACKED, world_.ground_wet);
    d["mud_wheeled"] = murks::mud_factor(murks::M_WHEELED, world_.ground_wet);
    d["mud_foot"] = murks::mud_factor(murks::M_FOOT, world_.ground_wet);
    return d;
}

void MurksWorld::set_weather(int kind, double wet) { world_.set_weather(kind, (float)wet); }
void MurksWorld::set_weather_station(int station) { world_.set_weather_station(station); }

static bool own_unit(const murks::World &w, int id);

// Fire support requests and pools.
Dictionary MurksWorld::call_for_fire(int id, Vector2i hex) {
    Dictionary d;
    std::string why;
    const int r = own_unit(world_, id) ? world_.call_for_fire(id, {hex.x, hex.y}, &why) : -1;
    d["id"] = r;
    d["why"] = String::utf8(why.c_str());
    return d;
}

Dictionary MurksWorld::order_blind_fire(int id, Vector2i hex) {
    Dictionary d;
    std::string why;
    const int r = own_unit(world_, id) ? world_.order_blind_fire(id, {hex.x, hex.y}, &why) : -1;
    d["id"] = r;
    d["why"] = String::utf8(why.c_str());
    return d;
}

bool MurksWorld::cancel_fire_request(int request_id) {
    const murks::FireRequest *r = world_.fire_request(request_id);
    if (!r || r->side != murks::SIDE_PLAYER) return false;
    return world_.cancel_fire_request(request_id);
}

bool MurksWorld::order_insist(int id) { return own_unit(world_, id) && world_.order_insist(id); }

bool MurksWorld::prioritise_fire_request(int request_id) {
    const murks::FireRequest *r = world_.fire_request(request_id);
    if (!r || r->side != murks::SIDE_PLAYER) return false;
    return world_.prioritise_fire_request(request_id);
}

void MurksWorld::set_fs_pool(int id, int pool) {
    if (own_unit(world_, id)) world_.set_fs_pool(id, pool);
}

Dictionary MurksWorld::create_fire_plan(String name, int pool, Array targets, int cycles, int at_min) {
    std::vector<murks::HexCoord> hs;
    for (int i = 0; i < targets.size(); ++i) {
        const Vector2i h = targets[i];
        hs.push_back({h.x, h.y});
    }
    std::string why;
    Dictionary d;
    d["id"] = world_.create_fire_plan(name.utf8().get_data(), pool, hs, cycles, at_min, &why);
    d["why"] = String::utf8(why.c_str());
    return d;
}

int MurksWorld::fire_fire_plan(int plan_id) { return world_.fire_fire_plan(plan_id); }
bool MurksWorld::delete_fire_plan(int plan_id) { return world_.delete_fire_plan(plan_id); }

Array MurksWorld::get_fire_plans() const {
    Array out;
    for (const auto &fp : world_.fire_plans) {
        Dictionary d;
        d["id"] = fp.id;
        d["name"] = String::utf8(fp.name.c_str());
        d["pool"] = (int)fp.pool;
        d["cycles"] = fp.cycles;
        d["at"] = (int64_t)fp.at;
        d["fired_at"] = (int64_t)fp.fired_at;
        Array hexes, names;
        for (const auto &h : fp.targets) {
            hexes.append(Vector2i(h.col, h.row));
            String nm = String::utf8(world_.place_name(h).c_str());
            for (const auto &m : world_.markings)
                if (m.kind == murks::MK_TRP && m.xy.size() >= 2 && murks::world_to_hex((double)m.xy[0], (double)m.xy[1]) == h)
                    nm = String::utf8(m.name.c_str());
            names.append(nm);
        }
        d["targets"] = hexes;
        d["target_names"] = names;
        out.append(d);
    }
    return out;
}

Array MurksWorld::get_fire_requests() const {
    Array out;
    for (const auto &r : world_.fire_requests) {
        if (r.side != murks::SIDE_PLAYER) continue;
        Dictionary d;
        d["id"] = r.id;
        d["caller"] = r.caller;
        d["caller_name"] = r.caller >= 0 ? String::utf8(world_.units[r.caller].name.c_str()) : String("fire plan");
        d["planned"] = r.planned;
        d["pool"] = (int)r.pool;
        d["hex"] = Vector2i(r.at.col, r.at.row);
        const murks::Vec2 c = murks::hex_center(r.at);
        d["pos"] = Vector2((float)c.x, (float)c.y);
        d["target"] = r.target;
        d["player"] = r.player;
        d["blind"] = r.blind;
        d["gun"] = r.gun;
        d["gun_name"] = r.gun >= 0 ? String::utf8(world_.units[r.gun].name.c_str()) : String();
        d["cycles_left"] = r.cycles_left;
        d["danger_close"] = r.danger_close;
        d["place"] = String::utf8(world_.place_name(r.at).c_str());
        d["age_min"] = (int64_t)(world_.time_min - r.posted);
        if (r.target >= 0) {
            const murks::Unit &t = world_.units[r.target];
            d["target_name"] = String::utf8((std::string(world_.side_word(t.side)) + " " + murks::unit_type_info(t.type).name).c_str());
        } else {
            d["target_name"] = r.blind ? String("the place (unobserved)") : String("the area");
        }
        String state = "waiting for guns";
        if (r.gun >= 0) {
            const murks::Unit &g = world_.units[r.gun];
            if (world_.time_min < r.not_before) state = String("order on its way, ") + String::num_int64(r.not_before - world_.time_min) + " min";
            else if (g.fs_mission == r.id && g.fire_cooldown <= 0 && g.last_fired >= world_.time_min - 1) state = "firing";
            else if (g.fs_mission == r.id && world_.time_min - g.last_fired <= 6) state = "firing";
            else state = "laying on";
        }
        d["state"] = state;
        out.append(d);
    }
    return out;
}
bool MurksWorld::player_in_hot_zone() const { return world_.player_in_hot_zone(); }
bool MurksWorld::player_in_contact() const { return world_.player_in_contact(); }

Dictionary MurksWorld::get_objectives() const {
    Dictionary d;
    const murks::Outcome oc = world_.outcome();
    d["outcome"] = (int)oc;
    d["outcome_name"] = oc == murks::OUT_VICTORY ? "victory" : oc == murks::OUT_DEFEAT ? "defeat" : "ongoing";
    d["outcome_text"] = to_gd(world_.outcome_text());
    d["kills"] = world_.stats().kills;
    d["losses"] = world_.stats().losses;
    d["time_minutes"] = (int64_t)world_.time_min;
    d["hq_alive"] = world_.hq_of(murks::SIDE_PLAYER) >= 0;
    d["sandbox"] = world_.sandbox;
    d["civilians"] = world_.stats().civilians;
    d["hostile_ai"] = world_.hostile_ai;
    // Who runs the trains once the HQ is lost: "" while the HQ lives or during the handover.
    const int acting = world_.acting_hq(0);
    d["acting_hq"] = acting >= 0 && world_.units[acting].type != murks::U_HQ ? to_gd(world_.units[acting].name) : String();
    d["handover_minutes"] = world_.handover_minutes_left(0); // -1 = nobody left to take over
    if (!world_.formations.empty()) {
        d["own_effective"] = world_.effective_combat_units(0);
        d["own_start"] = world_.formations[0].start_combat;
    }
    int sf = world_.strike_formation();
    d["enemy_name"] = sf >= 0 ? to_gd(world_.formations[sf].name) : String();
    d["enemy_effective"] = sf >= 0 ? world_.effective_combat_units(sf) : 0;
    d["enemy_start"] = sf >= 0 ? world_.formations[sf].start_combat : 0;
    // Three-way: the second hunter, Kessler's Free Corps.
    d["three_way"] = world_.scenario == murks::SC_THREE_WAY;
    d["test"] = world_.scenario == murks::SC_TEST; // the test scenario (small company, empty map)
    if (world_.influence_on()) {
        // The sphere of influence: now, at the last hourly count, and the score.
        const murks::InfluenceCount ic = world_.influence_count();
        d["influence_km2"] = ic.km2();
        d["influence_held_km2"] = ic.held * murks::HEX_KM2;
        d["influence_watched_km2"] = ic.watched * murks::HEX_KM2;
        d["influence_contested_km2"] = ic.contested * murks::HEX_KM2;
        d["influence_points"] = world_.influence_points;
    }
    const std::vector<int> hunters = world_.hunter_formations();
    const int rf = hunters.size() > 1 ? hunters[1] : -1;
    d["rival_name"] = rf >= 0 ? to_gd(world_.formations[rf].name) : String();
    d["rival_effective"] = rf >= 0 ? world_.effective_combat_units(rf) : 0;
    d["rival_start"] = rf >= 0 ? world_.formations[rf].start_combat : 0;
    if (rf >= 0) {
        const int t = world_.formations[rf].objective;
        d["rival_from"] = t >= 0 && t < (int)world_.map.settlements.size() ? to_gd(world_.map.settlements[t].name) : String();
    }
    int home = world_.player_home;
    d["home"] = home >= 0 && home < (int)world_.map.settlements.size() ? to_gd(world_.map.settlements[home].name)
                                                                       : String();
    return d;
}

PackedByteArray MurksWorld::save_state() const {
    PackedByteArray out;
    if (!generated_) return out;
    std::vector<uint8_t> b = world_.save_state();
    out.resize((int64_t)b.size());
    if (!b.empty()) std::memcpy(out.ptrw(), b.data(), b.size());
    return out;
}

String MurksWorld::load_state(const PackedByteArray &bytes) {
    if (!generated_) return "no map loaded";
    std::string err;
    if (!world_.load_state(bytes.ptr(), (size_t)bytes.size(), &err)) return to_gd(err);
    return String();
}

// Units are drawn in the hex the simulation has them in (spotting, fire and stacking all
// use it), and move hex to hex: no sliding between hexes.
Vector2 MurksWorld::unit_world_pos(const murks::Unit &u) const {
    murks::Vec2 a = murks::hex_center(u.pos);
    return Vector2((real_t)a.x, (real_t)a.y);
}

// -1 top of the chain, 0 no commander, 1 inside the zone, 2 outside it, 3 beyond radio range:
// the same tests as World::command_delay.
int MurksWorld::command_link(const murks::Unit &u, int boss) const {
    const bool member = u.group >= 0 && u.group < (int)world_.groups.size() && world_.groups[u.group].alive &&
                        world_.groups[u.group].leader != u.id;
    if (u.type == murks::U_HQ && !member) return -1;
    if (boss < 0) return 0;
    const murks::Unit &h = world_.units[boss];
    const int dist = murks::hex_distance(u.pos, h.pos);
    if (dist > murks::World::radio_range(u)) return 3;
    return dist > world_.command_zone(h) ? 2 : 1;
}

PackedFloat32Array MurksWorld::get_units_snapshot() const {
    PackedFloat32Array out;
    const auto &units = world_.units;
    out.resize((int64_t)units.size() * UNIT_STRIDE);
    float *p = out.ptrw();
    int64_t n = 0;
    const int64_t now = world_.time_min;
    for (const auto &u : units) {
        if (!u.alive) continue;
        int flags = 0;
        Vector2 pos;
        if (u.side == murks::SIDE_PLAYER) {
            flags |= FLAG_SEEN;
            pos = unit_world_pos(u);
        } else if (world_.seen_by(u, murks::SIDE_PLAYER) || (reveal_hostiles_ && world_.sandbox)) {
            flags |= FLAG_SEEN;
            pos = unit_world_pos(u);
        } else if (now - u.last_seen[murks::SIDE_PLAYER] <= 60) {
            flags |= FLAG_GHOST; // last known position only: fog of war is enforced here
            murks::Vec2 c = murks::hex_center(u.last_seen_pos[murks::SIDE_PLAYER]);
            pos = Vector2((real_t)c.x, (real_t)c.y);
        } else {
            continue;
        }
        bool own = u.side == murks::SIDE_PLAYER;
        if (u.moving() && (own || (flags & FLAG_SEEN))) flags |= FLAG_MOVING;
        if (own && u.pending.active) flags |= FLAG_PENDING;
        if (u.order == murks::O_RETREAT && (flags & FLAG_SEEN)) flags |= FLAG_RETREAT;
        if (now - u.last_fired <= 2 && (flags & FLAG_SEEN)) flags |= FLAG_FIRING;
        if (now - u.last_hit <= 2 && (flags & FLAG_SEEN)) flags |= FLAG_HIT;
        float *q = p + n * UNIT_STRIDE;
        q[SF_ID] = (float)u.id;
        q[SF_SIDE] = (float)u.side;
        q[SF_TYPE] = (float)u.type;
        q[SF_X] = pos.x;
        q[SF_Y] = pos.y;
        q[SF_STRENGTH] = own ? u.strength : -1.0f; // enemy strength is not known
        q[SF_ZONE] = own ? (float)u.zone : 0.0f;
        q[SF_FLAGS] = (float)flags;
        q[SF_MORALE] = own ? u.morale : -1.0f;
        q[SF_ORDER_IN] = own && u.pending.active ? (float)(u.pending.activates_at - now) : -1.0f;
        q[SF_FORMATION] = own ? (float)u.formation : -1.0f;
        q[SF_MODE] = own && u.moving() ? (float)u.mode : -1.0f;
        q[SF_ROE] = own ? (float)u.roe : -1.0f;
        const bool shown = own || (flags & FLAG_SEEN);
        q[SF_ORDER] = !own ? -1.0f : u.mounting ? 5.0f : (float)u.order;
        q[SF_FIRED_AT] = shown ? (float)u.last_fired : -1e6f;
        q[SF_TARGET] = shown ? (float)u.last_target : -1.0f;
        q[SF_TARGETED] = own ? (float)u.last_targeted : -1e6f;
        if (own) {
            q[SF_ENGAGE] = world_.engagement_time(u).factor;
            q[SF_ELEM] = (float)u.elements;
            q[SF_ELEM_MAX] = (float)u.elements_max;
        } else {
            q[SF_ENGAGE] = q[SF_ELEM] = q[SF_ELEM_MAX] = -1.0f;
        }
        const bool grouped = own && u.group >= 0 && u.group < (int)world_.groups.size() && world_.groups[u.group].alive;
        q[SF_GROUP] = grouped ? (float)u.group : -1.0f;
        q[SF_ROLE] = !grouped ? -1.0f : world_.groups[u.group].leader == u.id ? 2.0f : (u.follow ? 1.0f : 0.0f);
        q[SF_GROUP_COLOR] = grouped ? (float)world_.groups[u.group].color : -1.0f;
        q[SF_STANDOFF] = own ? (float)world_.standoff_hexes(u) : -1.0f;
        q[SF_STANDOFF_SET] = own ? (float)u.standoff : -1.0f;
        q[SF_CMD_ZONE] = own && (u.type == murks::U_HQ || (grouped && world_.groups[u.group].leader == u.id))
                             ? (float)world_.command_zone(u) : 0.0f;
        q[SF_CMD_BOSS] = -1.0f;
        q[SF_CMD_LINK] = -1.0f;
        q[SF_FS_ROLE] = -1.0f;
        q[SF_FS_STATUS] = 0.0f;
        q[SF_FS_BATTERY] = -1.0f;
        q[SF_FS_VIA] = -1.0f;
        q[SF_FS_RANGE] = 0.0f;
        q[SF_CARRY] = -1.0f;
        q[SF_MOUNT_LINK] = -1.0f;
        q[SF_SUPP] = own ? u.suppression + (u.pinned ? 1000.0f : 0.0f) : -1.0f;
        q[SF_MILITIA] = shown && u.militia ? 1.0f : 0.0f;
        q[SF_CONVOY] = own && u.type == murks::U_TRUCK ? (float)u.convoy_state : -1.0f;
        q[SF_CARGO_T] = own && u.type == murks::U_TRUCK
                            ? (float)(u.cargo_l / murks::DIESEL_L_PER_T + u.cargo_t + u.cargo_kg / 1000.0)
                            : -1.0f;
        if (own && u.dismounts >= 0) {
            const murks::Unit &dm = world_.units[u.dismounts];
            q[SF_CARRY] = dm.embarked ? (float)dm.elements : 0.0f;
            if (dm.alive) q[SF_MOUNT_LINK] = (float)dm.id;
        } else if (own && u.carrier >= 0 && world_.units[u.carrier].alive) {
            q[SF_MOUNT_LINK] = (float)u.carrier;
        }
        if (own) {
            const int boss = world_.hq_above(u);
            q[SF_CMD_BOSS] = (float)boss;
            q[SF_CMD_LINK] = (float)command_link(u, boss);
            const murks::FireNetLink fl = world_.fire_net_link(u);
            q[SF_FS_ROLE] = (float)fl.role;
            q[SF_FS_STATUS] = (float)fl.status;
            q[SF_FS_BATTERY] = (float)fl.battery;
            q[SF_FS_VIA] = (float)fl.via;
            q[SF_FS_RANGE] = fl.role == murks::FN_GUNS ? (float)murks::World::weapon_range(u) : 0.0f;
        }
        ++n;
    }
    out.resize(n * UNIT_STRIDE);
    return out;
}

static std::vector<murks::Waypoint> to_route(const Array &a) {
    std::vector<murks::Waypoint> r;
    for (int i = 0; i < a.size(); ++i) {
        Dictionary d = a[i];
        Vector2i h = d.get("hex", Vector2i(-1, -1));
        murks::Waypoint w;
        w.at = {h.x, h.y};
        w.mode = (murks::MoveMode)std::max(0, std::min((int)d.get("mode", 0), 3));
        w.halt_min = (int16_t)std::max(0, std::min((int)d.get("halt", 0), murks::MAX_WAYPOINT_HALT));
        w.shape = (int8_t)std::max(-1, std::min((int)d.get("shape", -1), (int)murks::FS_COUNT - 1));
        r.push_back(w);
    }
    return r;
}

static Array from_route(const std::vector<murks::Waypoint> &r, size_t from) {
    Array out;
    for (size_t i = from; i < r.size(); ++i) {
        const murks::Waypoint &w = r[i];
        Dictionary d;
        d["hex"] = Vector2i(w.at.col, w.at.row);
        murks::Vec2 c = murks::hex_center(w.at);
        d["pos"] = Vector2((real_t)c.x, (real_t)c.y);
        d["mode"] = (int)w.mode;
        d["halt"] = (int)w.halt_min;
        d["shape"] = (int)w.shape;
        out.push_back(d);
    }
    return out;
}

Dictionary MurksWorld::get_unit_info(int id) const {
    Dictionary d;
    if (id < 0 || id >= (int)world_.units.size()) return d;
    const murks::Unit &u = world_.units[id];
    const murks::UnitTypeInfo &ti = murks::unit_type_info(u.type);
    bool own = u.side == murks::SIDE_PLAYER;
    d["id"] = u.id;
    d["side"] = (int)u.side;
    d["alive"] = u.alive;
    d["type"] = (int)u.type;
    d["type_name"] = ti.name;
    d["mobility"] = (int)ti.mobility; // murks::Mobility: 0 tracked, 1 wheeled, 2 foot
    if (!own) {
        // Only what an observer could tell.
        d["name"] = String("Hostile ") + ti.name;
        d["seen"] = world_.seen_by(u, murks::SIDE_PLAYER);
        d["last_seen_minutes_ago"] = (int)(world_.time_min - u.last_seen[murks::SIDE_PLAYER]);
        d["location"] = to_gd(world_.place_name(u.last_seen_pos[murks::SIDE_PLAYER]));
        return d;
    }
    d["name"] = to_gd(u.name);
    d["formation"] = to_gd(world_.formations[u.formation].name);
    d["formation_id"] = u.formation;
    d["crew"] = (int)std::lround(ti.crew * u.strength / 100.0f);
    d["equipment"] = to_gd(u.equipment);
    d["strength"] = u.strength;
    if (own) {
        // Combat effectiveness is binary per element: in the fight or knocked out.
        d["elements_active"] = u.elements;
        d["elements_max"] = u.elements_max;
        const murks::EngagementTime et = world_.engagement_time(u);
        d["acquire_min"] = et.acquire;
        d["cycle_min"] = et.cycle;
        d["engage_factor"] = et.factor;
        d["engage_readiness"] = et.f_readiness;
        d["engage_morale"] = et.f_morale;
        d["engage_ammo"] = et.f_ammo;
        d["engage_supp"] = et.f_supp;
        d["suppression"] = u.suppression;
        d["pinned"] = u.pinned;
        d["engage_night"] = et.f_night;
        static const char *kNoun[murks::U_TYPE_COUNT] = {"vehicles", "vehicles", "vehicles", "squads", "vehicles", "guns", "trucks", "squads"};
        d["element_noun"] = kNoun[u.type < murks::U_TYPE_COUNT ? u.type : 0];
    }
    // Engineers: what they can build, and the work under way.
    if (u.type == murks::U_ENGINEER && u.side == murks::SIDE_PLAYER) {
        d["engineer"] = true;
        if (u.build_kind) {
            d["build_kind"] = (int)u.build_kind;
            d["build_name"] = murks::holding_kind_name(u.build_kind);
            d["build_left"] = (int)std::max<int64_t>(0, u.build_done - world_.time_min);
        } else {
            // Why they cannot start a garage or a depot where they stand ("" when they can).
            d["build_why"] = to_gd(world_.build_check(u, murks::HK_DEPOT));
        }
    }
    d["morale"] = u.morale;
    d["fuel"] = u.fuel;
    d["ammo"] = u.ammo;
    d["readiness"] = u.readiness;
    d["zone"] = zone_name(u.zone);
    {
        int64_t now = world_.time_min;
        d["engaged"] = now - u.last_fired < 15 || now - u.last_hit < 15 || now - u.last_targeted < 15;
    }
    d["location"] = to_gd(world_.place_name(u.pos));
    d["hex"] = Vector2i(u.pos.col, u.pos.row);
    d["spot_range_km"] = world_.effective_spot_range(u) * 0.5; // weather and night, and pinned
    d["weapon_range_km"] = murks::World::weapon_range(u) * 0.5;
    if (const murks::GunInfo *g = ti.indirect ? murks::gun_info(u.equipment) : nullptr) {
        d["gun_name"] = g->label;
        d["gun_range_km"] = g->range_km;
    }
    static const char *kModes[4] = {"Hasty", "Road march", "Deliberate", "Assault"};
    static const char *kRoe[3] = {"Fire at will", "Return fire", "Hold fire"};
    static const char *kBrk[3] = {"Heavy losses", "Light losses", "Never"};
    d["order"] = order_text(u);
    d["mode"] = (int)u.mode;
    d["mode_name"] = kModes[u.mode];
    d["roe"] = (int)u.roe;
    d["fs_pool"] = (int)u.fs_pool;
    if (own && u.temperament != murks::OT_NONE) {
        d["officer"] = String::utf8(u.officer.c_str());
        d["temperament"] = String(murks::temperament_name(world_.effective_temperament(u)));
        d["officer_temperament"] = String(murks::temperament_name(u.temperament));
        d["experience"] = u.experience;
        d["trust"] = u.trust;
        d["officer_alive"] = u.officer_alive;
        d["officer_back_in_min"] = u.officer_alive ? (int64_t)-1 : (int64_t)std::max<int64_t>(0, u.officer_replaced_at - world_.time_min);
        d["insist"] = u.insist || u.pending.insist;
        d["gone_to_ground"] = u.gone_to_ground;
    }
    d["moving"] = u.moving();
    d["roe_name"] = kRoe[u.roe];
    d["break_contact"] = (int)u.brk;
    d["break_contact_name"] = kBrk[u.brk];
    d["resting"] = u.resting;
    d["stance_pending"] = u.pending_stance.active;
    if (u.pending_stance.active) {
        d["stance_in"] = (int)(u.pending_stance.activates_at - world_.time_min);
        d["pending_roe"] = (int)u.pending_stance.roe;
        d["pending_break_contact"] = (int)u.pending_stance.brk;
    }
    d["command_delay"] = world_.command_delay(u);
    if (own) {
        static const char *kShape[murks::FS_COUNT] = {"Keep layout", "Column", "Line", "Wedge"};
        const bool grouped = u.group >= 0 && u.group < (int)world_.groups.size() && world_.groups[u.group].alive;
        d["group_id"] = grouped ? u.group : -1;
        if (grouped) {
            const murks::Group &g = world_.groups[u.group];
            d["group_name"] = to_gd(g.name);
            d["group_color"] = (int)g.color;
            d["group_leader"] = g.leader;
            d["group_role"] = g.leader == u.id ? "leader" : (u.follow ? "in formation" : "detached");
            d["group_shape"] = (int)g.shape;
            d["group_shape_name"] = kShape[g.shape < murks::FS_COUNT ? g.shape : 0];
            d["group_spacing_km"] = g.spacing * 0.5;
        }
        int hq = world_.hq_above(u);
        if (hq >= 0) {
            const murks::Unit &h = world_.units[hq];
            int dist = murks::hex_distance(u.pos, h.pos);
            d["hq_name"] = to_gd(h.name);
            d["hq_dist_km"] = dist * 0.5;
            d["hq_zone_km"] = world_.command_zone(h) * 0.5;
            d["in_zone"] = dist <= world_.command_zone(h);
        }
        if (u.type == murks::U_HQ || (grouped && world_.groups[u.group].leader == u.id))
            d["own_zone_km"] = world_.command_zone(u) * 0.5;
        d["command_link"] = command_link(u, hq);
        // Replacements (MRK-10): squads the company's pool could fill in this unit.
        if (const int short_n = world_.squads_short(u); short_n > 0) {
            d["squads_short"] = short_n;
            d["replace_men"] = murks::World::men_per_squad(world_.units[world_.replacement_squads(u)]);
            d["replace_per_hour"] = world_.replace_rate(u);
            d["replacements_pool"] = world_.stock.replacements;
            d["at_trains"] = world_.at_trains(u);
            d["trains_km"] = murks::World::TRAINS_REACH * 0.5;
        }
        // Reinforcements (MRK-07): vehicles, guns or trucks the unit is short of, or the request on its way.
        if (const int vs = world_.vehicles_short(u); vs > 0) d["vehicles_short"] = vs;
        if (const murks::Reinforcement *rq = world_.reinforcement_for(u.id)) {
            d["reinf_count"] = rq->count;
            d["reinf_due_in"] = (int)std::max<int64_t>(0, rq->due - world_.time_min);
            d["reinf_at_trains"] = world_.at_trains(u);
        }
        // Mounted infantry.
        d["can_dismount"] = world_.can_dismount(u);
        d["can_mount"] = world_.can_mount(u);
        if (u.dismounts >= 0) {
            const murks::Unit &dm = world_.units[u.dismounts];
            d["squads_max"] = dm.elements_max;
            d["squad_men"] = dm.squad_men;
            d["squads_aboard"] = dm.embarked ? dm.elements : 0;
            d["squads_out"] = dm.alive;
            if (dm.alive) {
                d["squads_name"] = to_gd(dm.name);
                d["squads_km"] = murks::hex_distance(u.pos, dm.pos) * 0.5;
                d["squads_count"] = dm.elements;
                d["squads_mounting"] = dm.mounting;
            }
        }
        if (u.carrier >= 0) {
            const murks::Unit &cv = world_.units[u.carrier];
            d["carrier_id"] = u.carrier;
            d["carrier_name"] = to_gd(cv.name);
            d["carrier_alive"] = cv.alive;
            d["carrier_km"] = murks::hex_distance(u.pos, cv.pos) * 0.5;
            d["carrier_vehicles"] = cv.elements;
            d["mounting"] = u.mounting;
        }
        d["radio_km"] = murks::World::radio_range(u) * 0.5;
        // Fire support net.
        const murks::FireNetLink fl = world_.fire_net_link(u);
        d["fs_role"] = (int)fl.role;
        if (fl.role != murks::FN_NONE) {
            d["fs_status"] = (int)fl.status;
            if (fl.battery >= 0) {
                d["fs_battery"] = to_gd(world_.units[fl.battery].name);
                d["fs_battery_km"] = murks::hex_distance(u.pos, world_.units[fl.battery].pos) * 0.5;
            }
            if (fl.via >= 0) {
                d["fs_via"] = to_gd(world_.units[fl.via].name);
                d["fs_via_km"] = fl.distance * 0.5;
            }
            d["fs_relay_min"] = murks::FIRE_RELAY_MIN;
            if (fl.role == murks::FN_GUNS) {
                int obs = 0, relayed = 0, cut = 0;
                for (int id : world_.formations[u.formation].members) {
                    const murks::Unit &m = world_.units[id];
                    if (!m.alive || id == u.id) continue;
                    const murks::FireNetLink ml = world_.fire_net_link(m);
                    if (ml.role == murks::FN_GUNS || ml.role == murks::FN_NONE) continue;
                    if (ml.status == murks::FN_DIRECT) ++obs;
                    else if (ml.status == murks::FN_RELAY) ++relayed;
                    else ++cut;
                }
                d["fs_direct_count"] = obs;
                d["fs_relay_count"] = relayed;
                d["fs_cut_count"] = cut;
            }
        }
        // Stand-off: the unit's own setting (255 = company default, 254 = weapon range, 0 = fight).
        d["standoff_setting"] = (int)u.standoff;
        d["standoff_hexes"] = world_.standoff_hexes(u);
        d["standoff_pending"] = u.pending_stance.active && u.pending_stance.standoff != u.standoff;
        if (u.pending_stance.active) d["pending_standoff"] = (int)u.pending_stance.standoff;
        // Holdings and supply.
        d["orderable"] = world_.orderable(u);
        if (u.holding >= 0 && u.holding < (int)world_.holdings.size()) d["holding"] = u.holding;
        if (u.type == murks::U_TRUCK) {
            d["convoy_state"] = (int)u.convoy_state;
            d["convoy_state_name"] = murks::convoy_state_name(u.convoy_state);
            d["convoy_route"] = u.convoy_route;
            d["cargo_l"] = u.cargo_l;
            d["cargo_t"] = u.cargo_t;
            d["cargo_kg"] = u.cargo_kg;
            d["cargo_tonnes"] = u.cargo_l / murks::DIESEL_L_PER_T + u.cargo_t + u.cargo_kg / 1000.0;
            d["capacity_t"] = world_.convoy_capacity_t(u);
            if (u.convoy_route >= 0 && u.convoy_route < (int)world_.routes.size()) {
                const murks::SupplyRoute &r = world_.routes[u.convoy_route];
                d["route_source"] = r.source >= 0 ? to_gd(world_.holdings[r.source].name) : String();
                d["route_dest"] = r.dest >= 0 ? to_gd(world_.holdings[r.dest].name) : String("the trains");
            }
        }
    }
    d["militia"] = u.militia;
    d["pending"] = u.pending.active;
    if (u.pending.active) {
        static const char *kPend[8] = {"Hold", "Move", "Fall back", "Regroup", "Rest & resupply", "Dismount",
                                       "Mount up", "Rejoin team"};
        d["pending_kind"] = u.pending.kind == murks::O_MOVE && u.pending.mode != murks::MV_HASTY
                                ? kModes[u.pending.mode]
                                : kPend[u.pending.kind];
        d["pending_in"] = (int)(u.pending.activates_at - world_.time_min);
        murks::Vec2 t = murks::hex_center(u.pending.target);
        d["pending_target"] = Vector2((real_t)t.x, (real_t)t.y);
        if (u.pending.kind == murks::O_MOVE) {
            d["pending_route"] = from_route(u.pending.route, 0);
            d["pending_adjust"] = u.pending.adjust;
        }
    }
    // The route ahead: waypoints from the one the unit is heading for, the leg it is on, and
    // why it is halted on it, if it is.
    d["route"] = from_route(u.route, (size_t)std::max(0, u.wp_i));
    d["wp_index"] = u.wp_i;
    d["route_paused"] = u.route_pause == murks::RP_ENEMY_HEX ? "enemy ahead"
                        : u.route_pause == murks::RP_STANDOFF ? "stand-off"
                                                               : "";
    if (u.on_route() && u.leg_due && u.wp_halt_until > world_.time_min)
        d["route_halt_in"] = (int)(u.wp_halt_until - world_.time_min);
    PackedVector2Array path;
    if (u.moving()) {
        path.push_back(unit_world_pos(u));
        for (size_t i = u.path_i; i < u.path.size(); ++i) {
            murks::Vec2 c = murks::hex_center(world_.map.coord_of(u.path[i]));
            path.push_back(Vector2((real_t)c.x, (real_t)c.y));
        }
        // Rough time left: remaining step costs.
        float mins = u.step_cost - u.progress;
        for (size_t i = u.path_i + 1; i < u.path.size(); ++i) mins += world_.move_cost(u, u.path[i - 1], u.path[i]);
        d["eta_minutes"] = (int)mins;
        d["route_km"] = (u.path.size() - u.path_i) * 0.5;
    }
    d["path"] = path;
    return d;
}

static bool own_unit(const murks::World &w, int id) {
    return id >= 0 && id < (int)w.units.size() && w.units[id].side == murks::SIDE_PLAYER;
}

int MurksWorld::order_move(int id, Vector2i hex, int mode) {
    if (!own_unit(world_, id)) return -1; // a team member's own order detaches it when it arrives (core)
    return world_.order_move(id, {hex.x, hex.y}, (murks::MoveMode)std::max(0, std::min(mode, 3)));
}

int MurksWorld::order_route(int id, const Array &route) {
    if (!own_unit(world_, id)) return -1;
    const std::vector<murks::Waypoint> r = to_route(route);
    if (world_.route_delay(id, r) < 0) return -1;
    world_.detach(id); // a team member given its own order leaves the formation
    return world_.order_route(id, r);
}

Dictionary MurksWorld::route_delay(int id, const Array &route) const {
    Dictionary d;
    bool adj = false;
    d["delay"] = own_unit(world_, id) ? world_.route_delay(id, to_route(route), &adj) : -1;
    d["adjust"] = adj;
    return d;
}

int MurksWorld::order_group_route(int gid, const Array &route) {
    if (gid < 0 || gid >= (int)world_.groups.size() || world_.groups[gid].side != murks::SIDE_PLAYER) return -1;
    return world_.order_group_route(gid, to_route(route));
}

Dictionary MurksWorld::plan_leg(int id, Vector2i from, Vector2i to, int mode) {
    Dictionary d;
    std::vector<int> path;
    const float mins = own_unit(world_, id)
                           ? world_.plan_leg(id, {from.x, from.y}, {to.x, to.y},
                                             (murks::MoveMode)std::max(0, std::min(mode, 3)), path)
                           : -1.0f;
    PackedVector2Array pts;
    if (mins >= 0) {
        murks::Vec2 s = murks::hex_center({from.x, from.y});
        pts.push_back(Vector2((real_t)s.x, (real_t)s.y));
        for (int idx : path) {
            murks::Vec2 c = murks::hex_center(world_.map.coord_of(idx));
            pts.push_back(Vector2((real_t)c.x, (real_t)c.y));
        }
    }
    d["minutes"] = mins;
    d["path"] = pts;
    return d;
}

int MurksWorld::order_fall_back(int id) {
    if (!own_unit(world_, id)) return -1;
    return world_.order_fall_back(id);
}
int MurksWorld::order_regroup(int id, bool rest) {
    if (!own_unit(world_, id)) return -1;
    return world_.order_regroup(id, rest);
}
int MurksWorld::order_dismount(int id) {
    return own_unit(world_, id) ? world_.order_dismount(id) : -1;
}
int MurksWorld::order_mount(int id) {
    if (!own_unit(world_, id)) return -1;
    return world_.order_mount(id);
}
int MurksWorld::set_stance(int id, int roe, int break_contact) {
    return own_unit(world_, id) ? world_.set_stance(id, roe, break_contact) : -1;
}

int MurksWorld::order_hold(int id) {
    if (id < 0 || id >= (int)world_.units.size() || world_.units[id].side != murks::SIDE_PLAYER) return -1;
    return world_.order_hold(id);
}

int MurksWorld::order_rejoin(int id) { return own_unit(world_, id) ? world_.order_rejoin(id) : -1; }
// Minutes until the reinforcements reach the trains, -1 if nothing could be asked (MRK-07).
int MurksWorld::request_reinforcements(int id) { return own_unit(world_, id) ? world_.request_reinforcements(id) : -1; }

int MurksWorld::create_group(const PackedInt32Array &ids, int leader) {
    std::vector<int> v;
    for (int64_t i = 0; i < ids.size(); ++i) {
        if (!own_unit(world_, ids[i])) return -1;
        v.push_back(ids[i]);
    }
    return world_.create_group(v, leader);
}
bool MurksWorld::disband_group(int gid) { return world_.disband_group(gid); }
int MurksWorld::set_standoff(int id, int standoff) {
    if (!own_unit(world_, id)) return -1;
    return world_.set_standoff(id, standoff);
}
void MurksWorld::set_default_standoff(int standoff) {
    world_.default_standoff = (uint8_t)(standoff == murks::STANDOFF_WEAPONS ? standoff : std::max(0, std::min(standoff, 20)));
}
int MurksWorld::get_default_standoff() const { return world_.default_standoff; }
bool MurksWorld::set_group_shape(int gid, int shape, int spacing) { return world_.set_group_shape(gid, shape, spacing); }
int MurksWorld::order_group_move(int gid, Vector2i hex, int mode) {
    return world_.order_group_move(gid, {hex.x, hex.y}, (murks::MoveMode)std::max(0, std::min(mode, 3)));
}
int MurksWorld::order_group_hold(int gid) { return world_.order_group_hold(gid); }

Array MurksWorld::get_groups() const {
    static const char *kShape[murks::FS_COUNT] = {"Keep layout", "Column", "Line", "Wedge"};
    Array out;
    for (int i = 0; i < (int)world_.groups.size(); ++i) {
        const murks::Group &g = world_.groups[i];
        if (!g.alive || g.side != murks::SIDE_PLAYER) continue;
        Dictionary d;
        d["id"] = i;
        d["name"] = to_gd(g.name);
        d["color"] = (int)g.color;
        d["leader"] = g.leader;
        PackedInt32Array m;
        m.push_back(g.leader);
        for (int id : g.members) m.push_back(id);
        d["units"] = m;
        d["shape"] = (int)g.shape;
        d["shape_name"] = kShape[g.shape < murks::FS_COUNT ? g.shape : 0];
        d["spacing"] = g.spacing;
        d["zone_hexes"] = world_.command_zone(world_.units[g.leader]);
        out.push_back(d);
    }
    return out;
}

// The player's order of battle: one row per own unit, knocked out and embarked ones included,
// in order-of-battle order. "parent" is the unit it answers to, by the rules' own chain of
// command (World::hq_above: its team leader, else its company HQ), so the tree is the chain
// the command delay is worked out on. Squads belong to their APC/IFV platoon (aboard or on
// foot); militia answer to no one in the company (parent -1, "militia"). Hostiles: none (fog of war).
Array MurksWorld::get_oob() const {
    Array out;
    const auto &units = world_.units;
    const int64_t now = world_.time_min;
    for (int fi = 0; fi < (int)world_.formations.size(); ++fi) {
        const murks::Formation &f = world_.formations[fi];
        if (f.side != murks::SIDE_PLAYER) continue;
        const int acting = world_.acting_hq(fi);
        for (int id : f.members) {
            const murks::Unit &u = units[id];
            if (u.side != murks::SIDE_PLAYER) continue;
            const murks::UnitTypeInfo &ti = murks::unit_type_info(u.type);
            const bool dead = !u.alive && !u.embarked;
            const bool grouped = u.group >= 0 && u.group < (int)world_.groups.size() && world_.groups[u.group].alive;
            Dictionary d;
            d["id"] = u.id;
            d["name"] = to_gd(u.name);
            d["type"] = (int)u.type;
            d["type_name"] = ti.name;
            d["equipment"] = to_gd(u.equipment);
            d["formation_id"] = fi;
            d["formation"] = to_gd(f.name);
            d["alive"] = !dead;
            d["embarked"] = u.embarked;
            d["militia"] = u.militia;
            if (u.militia && u.holding >= 0 && u.holding < (int)world_.holdings.size())
                d["holding_name"] = to_gd(world_.holdings[u.holding].name);
            int parent = -1;
            const bool own_chain = (u.group >= 0 && grouped) || u.attached_hq >= 0; // put somewhere of its own
            if (u.carrier >= 0 && (u.embarked || dead || !own_chain)) parent = u.carrier;
            else if (!dead && !u.militia) parent = world_.hq_above(u);
            d["parent"] = parent;
            d["attached_hq"] = u.attached_hq;
            d["orderable"] = !dead && !u.embarked && world_.orderable(u);
            const char *role = "";
            if (!dead && u.type == murks::U_HQ) role = "hq";
            else if (!dead && grouped && world_.groups[u.group].leader == u.id) role = "leader";
            if (!dead && id == acting && u.type != murks::U_HQ) role = "acting";
            d["role"] = role;
            d["group_id"] = grouped ? u.group : -1;
            if (grouped) {
                d["group_name"] = to_gd(world_.groups[u.group].name);
                d["group_color"] = (int)world_.groups[u.group].color;
            }
            d["elements"] = dead ? 0 : u.elements;
            d["elements_max"] = u.elements_max;
            d["strength"] = dead ? 0.0f : u.strength;
            d["morale"] = u.morale;
            const char *status = order_text(u);
            if (dead) status = "Knocked out";
            else if (u.embarked) status = "Aboard";
            else if (u.mounting) status = "Mounting up";
            else if (u.pinned) status = "Pinned";
            else if (now - u.last_fired < 15 || now - u.last_hit < 15 || now - u.last_targeted < 15) status = "Engaged";
            d["status"] = status;
            d["pending"] = u.alive && u.pending.active;
            // Where it stands to the one it answers to: 1 inside the zone, 2 outside, 3 beyond radio range.
            d["link"] = (u.alive && u.carrier < 0 && !u.militia) ? command_link(u, parent) : -1;
            out.push_back(d);
        }
    }
    return out;
}

// Order of battle panel (MRK-36): move units in the chain of command. how: 0 under the HQ
// `target`, 1 into target's team, 2 back under the company HQ. Returns {changed, why}.
Dictionary MurksWorld::oob_assign(const PackedInt32Array &ids, int target, int how) {
    std::vector<int> v;
    for (int64_t i = 0; i < ids.size(); ++i) v.push_back(ids[i]);
    std::string why;
    const int n = world_.oob_assign(v, target, how, &why);
    Dictionary d;
    d["changed"] = n;
    d["why"] = to_gd(why);
    return d;
}

bool MurksWorld::oob_move(int id, int ref, bool after) { return world_.oob_move(id, ref, after); }

int MurksWorld::estimate_command_delay(int id) const {
    if (id < 0 || id >= (int)world_.units.size()) return -1;
    return world_.command_delay(world_.units[id]);
}

PackedVector2Array MurksWorld::get_visible_hexes(int id) const {
    PackedVector2Array out;
    if (id < 0 || id >= (int)world_.units.size() || world_.units[id].side != murks::SIDE_PLAYER) return out;
    std::vector<murks::HexCoord> hexes;
    world_.visible_hexes(id, hexes);
    out.resize((int64_t)hexes.size());
    Vector2 *p = out.ptrw();
    for (size_t i = 0; i < hexes.size(); ++i) {
        murks::Vec2 c = murks::hex_center(hexes[i]);
        p[i] = Vector2((real_t)c.x, (real_t)c.y);
    }
    return out;
}

Array MurksWorld::poll_events() {
    Array out;
    for (const auto &e : world_.drain_events()) {
        Dictionary d;
        d["time"] = (int)e.time;
        d["time_string"] = to_gd(murks::World::time_string_at(e.time));
        d["kind"] = event_kind_name(e.kind);
        d["unit"] = e.unit;
        d["pause"] = e.pause_worthy;
        d["text"] = to_gd(e.text);
        if (e.unit >= 0 && e.unit < (int)world_.units.size()) {
            const murks::Unit &u = world_.units[e.unit];
            bool visible = u.side == murks::SIDE_PLAYER || world_.seen_by(u, murks::SIDE_PLAYER) ||
                           e.kind == murks::EV_DESTROYED;
            murks::Vec2 c = murks::hex_center(visible ? u.pos : u.last_seen_pos[murks::SIDE_PLAYER]);
            d["pos"] = Vector2((real_t)c.x, (real_t)c.y);
        }
        out.push_back(d);
    }
    return out;
}

Dictionary MurksWorld::get_stats() const {
    const murks::SimStats &s = world_.stats();
    Dictionary d;
    d["avg_tick_us"] = s.avg_tick_us;
    d["max_tick_us"] = s.max_tick_us;
    d["hot"] = s.hot;
    d["warm"] = s.warm;
    d["cold"] = s.cold;
    d["alive"] = s.alive;
    d["ticks"] = (int64_t)s.ticks;
    d["los_checks"] = s.los_checks_last_tick;
    d["diesel_l"] = world_.stock.diesel_l;
    d["ammo_t"] = world_.stock.ammo_t;
    d["food_kg"] = world_.stock.food_kg;
    d["personnel"] = world_.stock.personnel;
    d["cash"] = world_.stock.cash;
    d["wage_bill"] = world_.wage_bill();
    d["days_cash"] = world_.days_of_cash();
    d["replacements"] = world_.stock.replacements;
    d["days_diesel"] = world_.days_of_diesel();
    d["days_ammo"] = world_.days_of_ammo();
    d["days_food"] = world_.days_of_food();
    d["diesel_lph"] = world_.stock.rate_diesel_lph;
    d["ammo_tph"] = world_.stock.rate_ammo_tph;
    int owned = 0, trucks = 0, routes = 0;
    for (const auto &h : world_.holdings)
        if (h.owner == murks::SIDE_PLAYER) ++owned;
    for (const auto &u : world_.units)
        if (u.alive && u.side == murks::SIDE_PLAYER && u.type == murks::U_TRUCK) trucks += u.elements;
    for (const auto &r : world_.routes)
        if (r.active) ++routes;
    d["holdings_owned"] = owned;
    d["trucks"] = trucks;
    d["routes_active"] = routes;
    d["units_total"] = (int)world_.units.size();
    return d;
}

// --- Holdings and supply routes ---------------------------------------------------------

static const char *levy_noun(int k) {
    static const char *n[murks::LV_COUNT] = {"Food", "Fuel", "Cash", "Men"};
    return n[k < 0 || k >= murks::LV_COUNT ? 0 : k];
}

Dictionary MurksWorld::get_holding(int hid) const {
    Dictionary d;
    if (hid < 0 || hid >= (int)world_.holdings.size()) return d;
    const murks::Holding &h = world_.holdings[hid];
    const bool own = h.owner == murks::SIDE_PLAYER;
    d["id"] = hid;
    d["name"] = to_gd(h.name);
    d["kind"] = (int)h.kind;
    d["kind_name"] = murks::holding_kind_name(h.kind);
    murks::Vec2 c = murks::hex_center(h.pos);
    d["pos"] = Vector2((real_t)c.x, (real_t)c.y);
    d["hex"] = Vector2i(h.pos.col, h.pos.row);
    d["radius"] = h.radius;
    d["population"] = h.population;
    // The owner as the player knows it: their own places exactly, the rest as last seen.
    d["owner"] = (int)h.known_owner;
    d["owner_name"] = h.known_owner == murks::SIDE_PLAYER   ? "Company Murks"
                      : h.known_owner == murks::SIDE_HOSTILE ? "Hostile"
                      : h.known_owner == murks::SIDE_RIVAL   ? "Rival"
                                                             : "Independent";
    d["own"] = own;
    d["location"] = to_gd(world_.place_name(h.pos));
    if (hid == 0) {
        // The seat of the company: its stage and what the next one needs.
        d["seat"] = (int)world_.seat_stage;
        d["seat_name"] = murks::seat_stage_name(world_.seat_stage);
        const murks::SeatNeeds n = world_.seat_needs();
        Array next;
        auto need = [&next](const char *text, bool done) {
            Dictionary x;
            x["text"] = text;
            x["done"] = done;
            next.push_back(x);
        };
        if (world_.seat_stage == murks::SEAT_BILLET) {
            char line[160];
            if (n.hq_here)
                std::snprintf(line, sizeof line, "The HQ halted in the town: setting up, %d h %02d min to go", n.cp_left / 60, n.cp_left % 60);
            else
                std::snprintf(line, sizeof line, "%s", n.hq ? "The HQ halted in the town for 6 hours (masts, wire, map room)"
                                                          : "An HQ: the company has none");
            Dictionary x;
            x["text"] = to_gd(line);
            x["done"] = false;
            next.push_back(x);
        } else if (world_.seat_stage == murks::SEAT_CP) {
            need("A supply depot of our own within 3 km", n.depot);
            need("A field garage of our own within 3 km", n.garage);
            need("A militia squad of the town's own", n.militia);
            need("Loyalty 60: people who stand with us", n.loyalty);
        }
        d["seat_next"] = next;
        d["seat_cp_here"] = world_.hq_of(murks::SIDE_PLAYER) >= 0 &&
                            world_.at_command_post(world_.units[world_.hq_of(murks::SIDE_PLAYER)]);
    }
    // Garrison: own militia exactly; others' when seen.
    int militia = 0;
    bool militia_seen = false;
    if (h.militia_unit >= 0 && h.militia_unit < (int)world_.units.size()) {
        const murks::Unit &m = world_.units[h.militia_unit];
        if (m.alive && (own || world_.seen_by(m, murks::SIDE_PLAYER))) {
            militia = m.elements;
            militia_seen = true;
        }
    }
    d["militia_squads"] = militia;
    d["militia_seen"] = militia_seen;
    d["militia_max"] = world_.militia_max_squads(h);
    d["militia_unit"] = own ? h.militia_unit : -1;
    d["present_own"] = world_.present_in(h, murks::SIDE_PLAYER);
    d["contested"] = h.contested_since >= 0 && own;
    if (h.contested_since >= 0 && own) d["contested_minutes"] = (int)(world_.time_min - h.contested_since);
    d["captured_minutes_ago"] = (int)(world_.time_min - h.captured_at);
    d["fighting"] = world_.time_min - h.last_fight < 60;
    if (!own) return d;
    d["loyalty"] = h.loyalty;
    d["diesel_l"] = h.diesel_l;
    d["ammo_t"] = h.ammo_t;
    d["food_kg"] = h.food_kg;
    d["cash"] = h.cash;
    d["manpower"] = h.manpower;
    double cash = 0, food = 0;
    world_.daily_yield(h, cash, food);
    d["cash_per_day"] = cash;
    d["food_per_day"] = food;
    d["training"] = h.training;
    d["training_progress"] = h.training_progress;
    d["can_train"] = h.kind == murks::HK_TOWN && world_.militia_max_squads(h) > 0 && h.loyalty >= 25.0f &&
                     world_.militia_squads(h) < world_.militia_max_squads(h);
    d["train_days"] = murks::MILITIA_TRAIN_MIN / 1440;
    d["built"] = murks::holding_is_built(h.kind);
    if (h.kind == murks::HK_TOWN && own) {
        d["engineer_squads"] = murks::ENGINEER_MILITIA_SQUADS;
        d["engineer_hours"] = murks::ENGINEER_TRAIN_MIN / 60;
        d["can_train_engineers"] = h.engineers_ready < 0 && world_.militia_squads(h) >= murks::ENGINEER_MILITIA_SQUADS;
        if (h.engineers_ready >= 0) d["engineers_in"] = (int)std::max<int64_t>(0, h.engineers_ready - world_.time_min);
    }
    d["squad_men"] = murks::MILITIA_SQUAD_MEN;
    d["can_levy"] = world_.can_levy(h, murks::SIDE_PLAYER) && (h.kind == murks::HK_TOWN || h.kind == murks::HK_FARM);
    Array levies;
    for (int k = 0; k < murks::LV_COUNT; ++k) {
        Dictionary l;
        l["kind"] = k;
        l["name"] = levy_noun(k);
        const int64_t wait = h.levy_until[k] - world_.time_min;
        l["hours_until"] = wait > 0 ? (int)((wait + 59) / 60) : 0;
        bool possible = h.kind == murks::HK_TOWN || (h.kind == murks::HK_FARM && k == murks::LV_FOOD);
        if (k == murks::LV_MEN && h.manpower <= 0) possible = false;
        l["possible"] = possible;
        double amount = 0;
        switch (k) {
            case murks::LV_FOOD: amount = h.population * (h.kind == murks::HK_FARM ? 0.5 : 0.1); break;
            case murks::LV_FUEL: amount = h.population * 0.5; break;
            case murks::LV_CASH: amount = h.population * 2.0; break;
            case murks::LV_MEN: amount = h.manpower; break;
            default: break;
        }
        l["amount"] = amount;
        l["loyalty_cost"] = (k == murks::LV_CASH || k == murks::LV_MEN) ? 15 : 10;
        levies.push_back(l);
    }
    d["levies"] = levies;
    // The trains parked here draw from the stores.
    const int hq = world_.acting_hq(0);
    d["trains_here"] = hq >= 0 && !world_.units[hq].moving() &&
                       murks::hex_distance(h.pos, world_.units[hq].pos) <= std::max(3, h.radius);
    PackedInt32Array rs;
    for (int i = 0; i < (int)world_.routes.size(); ++i) {
        const murks::SupplyRoute &r = world_.routes[i];
        if ((r.active || r.suspended_at >= 0) && (r.source == hid || r.dest == hid)) rs.push_back(i);
    }
    d["routes"] = rs;
    if (h.kind == murks::HK_GARAGE && !h.wrecked) {
        // The workshop (MRK-73): its jobs in order, and what it can take on now.
        Array jobs;
        for (int i = 0; i < (int)world_.garage_jobs.size(); ++i) {
            const murks::GarageJob &j = world_.garage_jobs[i];
            if (j.garage != hid) continue;
            Dictionary jd;
            jd["index"] = i;
            jd["kind"] = (int)j.kind;
            jd["unit"] = j.unit;
            jd["unit_name"] = j.unit >= 0 ? to_gd(world_.units[j.unit].name) : String();
            jd["model"] = to_gd(j.model);
            jd["count"] = j.count;
            jd["built"] = j.built;
            jd["handed"] = j.handed;
            jd["minutes_left"] = j.due >= 0 ? (int64_t)std::max<int64_t>(0, j.due - world_.time_min) : (int64_t)-1;
            jobs.append(jd);
        }
        d["garage_jobs"] = jobs;
        Array opts;
        for (const auto &o : world_.garage_options(hid)) {
            Dictionary od;
            od["kind"] = (int)o.kind;
            od["unit"] = o.unit;
            od["unit_name"] = o.unit >= 0 ? to_gd(world_.units[o.unit].name) : String();
            od["model"] = to_gd(o.model);
            od["count"] = o.count;
            od["dm"] = o.dm;
            od["men"] = o.men;
            od["hours"] = o.hours;
            od["why"] = to_gd(o.why);
            opts.append(od);
        }
        d["garage_options"] = opts;
    }
    return d;
}

Array MurksWorld::get_holdings() const {
    Array out;
    for (int i = 0; i < (int)world_.holdings.size(); ++i)
        if (!world_.holdings[i].wrecked) out.push_back(get_holding(i)); // a wrecked garage or depot is gone
    return out;
}

int MurksWorld::holding_at(Vector2i hex) const { return world_.holding_at({hex.x, hex.y}); }
bool MurksWorld::set_training(int hid, bool on) { return world_.set_training(hid, on); }
String MurksWorld::train_engineers(int hid) { return to_gd(world_.train_engineers(hid)); }
String MurksWorld::order_garage_job(int hid, int kind, int unit_id) {
    if (!generated_) return "no world";
    return to_gd(world_.order_garage_job(hid, kind, unit_id));
}
bool MurksWorld::cancel_garage_job(int index) { return generated_ && world_.cancel_garage_job(index); }
String MurksWorld::build(int id, int kind) { return own_unit(world_, id) ? to_gd(world_.build(id, kind)) : String("not your unit"); }
String MurksWorld::levy(int hid, int kind) { return to_gd(world_.levy(hid, kind)); }

Dictionary MurksWorld::set_supply_route(int source, int dest) {
    Dictionary d;
    std::string err;
    d["id"] = world_.set_supply_route(source, dest, &err);
    d["error"] = to_gd(err);
    return d;
}

bool MurksWorld::cancel_supply_route(int rid) { return world_.cancel_supply_route(rid); }

void MurksWorld::set_sandbox(bool on) { world_.sandbox = on; }
bool MurksWorld::is_sandbox() const { return world_.sandbox; }
void MurksWorld::set_hostile_ai(bool on) { world_.hostile_ai = on; }
bool MurksWorld::get_hostile_ai() const { return world_.hostile_ai; }
int MurksWorld::sandbox_place(int side, int kind, Vector2i hex) {
    return world_.sandbox_place(side, kind, murks::HexCoord{hex.x, hex.y});
}
bool MurksWorld::sandbox_remove(int id) { return world_.sandbox_remove(id); }
bool MurksWorld::set_start_time(int day, int hour) { return world_.set_start_time(day, hour); }
bool MurksWorld::is_clock_started() const { return world_.clock_started(); }
void MurksWorld::set_reveal_hostiles(bool on) { reveal_hostiles_ = on; }
bool MurksWorld::get_reveal_hostiles() const { return reveal_hostiles_; }
// Terrain intelligence (MRK-33): the sandbox's "show all terrain" changes what the company knows
// (routes plan on it), unlike "show all hostiles"; off again, it knows what it has surveyed.
void MurksWorld::set_reveal_terrain(bool on) { world_.reveal_player_terrain = on; }
bool MurksWorld::get_reveal_terrain() const { return world_.reveal_player_terrain; }
double MurksWorld::get_surveyed_percent() const {
    if (!generated_ || world_.map.hex_count() == 0) return 100.0;
    return 100.0 * world_.surveyed_count(murks::SIDE_PLAYER) / world_.map.hex_count();
}

PackedFloat32Array MurksWorld::get_civilians_snapshot() const {
    PackedFloat32Array out;
    const bool all = reveal_hostiles_ && world_.sandbox;
    for (const auto &c : world_.civilians) {
        if (!c.alive || !(c.seen || all)) continue;
        murks::Vec2 a = murks::hex_center(c.pos), b = a;
        float frac = 0;
        if (c.moving()) {
            b = murks::hex_center(world_.map.coord_of(c.path[c.path_i]));
            frac = c.step_cost > 0 ? std::min(1.0f, c.progress / c.step_cost) : 0.0f;
        } else if (c.prev_pos != c.pos) {
            murks::Vec2 p = murks::hex_center(c.prev_pos);
            b = murks::Vec2{a.x + (a.x - p.x), a.y + (a.y - p.y)}; // heading only
        }
        const double hx = b.x - a.x, hy = b.y - a.y;
        const double hl = std::hypot(hx, hy);
        out.append((float)c.id);
        out.append((float)c.kind);
        out.append((float)(a.x + (c.moving() ? hx * frac : 0)));
        out.append((float)(a.y + (c.moving() ? hy * frac : 0)));
        out.append(hl > 0 ? (float)(hx / hl) : 1.0f);
        out.append(hl > 0 ? (float)(hy / hl) : 0.0f);
        out.append((float)c.state);
        out.append((float)c.country);
    }
    return out;
}

Dictionary MurksWorld::get_civilian_info(int id) const {
    Dictionary d;
    const murks::Civilian *c = world_.civilian(id);
    if (!c) return d;
    const auto &st = world_.map.settlements;
    const char *police = c->country == murks::CC_POLAND ? "Milicja Obywatelska" : "Volkspolizei";
    String kind = String(murks::civ_kind_name(c->kind));
    if (c->kind == murks::CV_POLICE) kind = String("police car (") + police + ")";
    d["id"] = c->id;
    d["kind"] = (int)c->kind;
    d["name"] = kind;
    d["state"] = String(murks::civ_state_name(c->state));
    d["home"] = c->home >= 0 && c->home < (int)st.size() ? String(st[c->home].name.c_str()) : String("");
    d["dest"] = c->dest >= 0 && c->dest < (int)st.size() ? String(st[c->dest].name.c_str()) : String("");
    d["fleeing"] = c->fleeing;
    d["hex"] = Vector2i(c->pos.col, c->pos.row);
    return d;
}

int MurksWorld::sandbox_place_civilian(int kind, Vector2i hex) {
    return world_.sandbox_place_civilian(kind, murks::HexCoord{hex.x, hex.y});
}
bool MurksWorld::sandbox_remove_civilian(int id) { return world_.sandbox_remove_civilian(id); }

bool MurksWorld::is_orderable(int id) const {
    return id >= 0 && id < (int)world_.units.size() && world_.units[id].alive && world_.orderable(world_.units[id]);
}

Array MurksWorld::get_supply_routes() const {
    Array out;
    const int hq = world_.acting_hq(0);
    for (int i = 0; i < (int)world_.routes.size(); ++i) {
        const murks::SupplyRoute &r = world_.routes[i];
        if (r.side != murks::SIDE_PLAYER || r.source < 0 || r.source >= (int)world_.holdings.size()) continue;
        const bool working = r.convoy >= 0 && r.convoy < (int)world_.units.size() && world_.units[r.convoy].alive &&
                             world_.units[r.convoy].convoy_route == i;
        if (!r.active && r.suspended_at < 0 && !working) continue; // cancelled, and its column is home
        if (!r.active && !working && r.suspended_at >= 0 && world_.time_min - r.suspended_at > 1440) continue;
        Dictionary d;
        d["id"] = i;
        d["active"] = r.active;
        d["suspended"] = !r.active && r.suspended_at >= 0;
        d["source"] = r.source;
        d["dest"] = r.dest;
        d["source_name"] = to_gd(world_.holdings[r.source].name);
        d["dest_name"] = r.dest >= 0 ? to_gd(world_.holdings[r.dest].name) : String("the trains");
        murks::Vec2 sc = murks::hex_center(world_.holdings[r.source].pos);
        d["source_pos"] = Vector2((real_t)sc.x, (real_t)sc.y);
        murks::HexCoord dh = r.dest >= 0 ? world_.holdings[r.dest].pos : (hq >= 0 ? world_.units[hq].pos : world_.holdings[r.source].pos);
        murks::Vec2 dc = murks::hex_center(dh);
        d["dest_pos"] = Vector2((real_t)dc.x, (real_t)dc.y);
        d["convoy"] = working ? r.convoy : -1;
        d["trips"] = r.trips;
        d["delivered_l"] = r.delivered_l;
        d["delivered_t"] = r.delivered_t;
        d["delivered_kg"] = r.delivered_kg;
        d["round_trip_min"] = r.last_round_trip_min;
        d["distance_km"] = murks::hex_distance(world_.holdings[r.source].pos, dh) * 0.5;
        if (working) {
            const murks::Unit &c = world_.units[r.convoy];
            d["convoy_name"] = to_gd(c.name);
            d["state"] = (int)c.convoy_state;
            d["state_name"] = murks::convoy_state_name(c.convoy_state);
            d["trucks"] = c.elements;
            d["cargo_tonnes"] = c.cargo_l / murks::DIESEL_L_PER_T + c.cargo_t + c.cargo_kg / 1000.0;
            d["capacity_t"] = world_.convoy_capacity_t(c);
            d["under_fire"] = world_.time_min - c.last_targeted < 15 || world_.time_min - c.last_hit < 15;
            d["halted"] = !c.moving() && (c.convoy_state == murks::CV_TO_SOURCE || c.convoy_state == murks::CV_TO_DEST ||
                                           c.convoy_state == murks::CV_RETURN);
            d["tonnes_per_day"] = r.last_round_trip_min > 0 ? world_.convoy_capacity_t(c) * 1440.0 / r.last_round_trip_min : 0.0;
            d["convoy_pos"] = unit_world_pos(c);
            PackedVector2Array path;
            if (c.moving()) {
                path.push_back(unit_world_pos(c));
                const size_t step = std::max<size_t>(1, (c.path.size() - c.path_i) / 400);
                for (size_t k = c.path_i; k < c.path.size(); k += step) {
                    murks::Vec2 cc = murks::hex_center(world_.map.coord_of(c.path[k]));
                    path.push_back(Vector2((real_t)cc.x, (real_t)cc.y));
                }
                murks::Vec2 last = murks::hex_center(world_.map.coord_of(c.path.back()));
                path.push_back(Vector2((real_t)last.x, (real_t)last.y));
            }
            d["path"] = path;
        } else {
            d["state"] = -1;
            d["state_name"] = r.active ? "No column" : "Suspended";
            d["tonnes_per_day"] = 0.0;
        }
        out.push_back(d);
    }
    return out;
}
