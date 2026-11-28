// Headless checks of the weather: the visibility and mud figures, spotting range by
// weather and night, wet ground slowing off-road steps but not roads, driving times on wet
// ground, ten days of weather (fog only in the morning, showers wetting the ground, the ground
// drying in sun), reports when it changes, and save/load replaying the same weather.
// Exit code 0 = all passed. Usage: weather_test
#include "murks/sim.hpp"

#include <cmath>
#include <cstdlib>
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
static bool near(float a, float b, float tol) { return std::fabs(a - b) <= tol; }

// 128 x 128 hexes of level open ground at 100 m, one east-west road along row 100.
static std::vector<uint8_t> map_bytes() {
    Map m;
    m.init(2, 2);
    for (int r = 0; r < m.rows(); ++r)
        for (int c = 0; c < m.cols(); ++c) {
            Hex &h = m.at(c, r);
            h.elev = 100;
            h.terrain = T_OPEN;
            h.cover = 0;
            h.features = 0;
        }
    for (int c = 0; c + 1 < m.cols(); ++c) m.link({c, 100}, {c + 1, 100}, NET_ROAD);
    m.name = "weather_test";
    const std::string file = "weather_test.murksmap";
    m.save(file);
    std::ifstream f(file, std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    f.close();
    std::remove(file.c_str());
    return bytes;
}

static World flat_world(const std::vector<uint8_t> &bytes) {
    World w;
    w.load_map(bytes.data(), bytes.size());
    w.reseed_rng(7);
    w.time_min = 10 * 60;
    w.formations.push_back({"Blue", SIDE_PLAYER, -1, false, 0, {}});
    w.formations.push_back({"Red", SIDE_HOSTILE, -1, false, 0, {}});
    return w;
}

static int add(World &w, int f, UnitType t, const char *equip, HexCoord at) {
    Unit u;
    u.id = (int)w.units.size();
    u.side = w.formations[f].side;
    u.type = t;
    u.name = std::string(f == 0 ? "Blue " : "Red ") + unit_type_info(t).name;
    u.equipment = equip;
    u.formation = f;
    u.pos = u.prev_pos = u.dest = at;
    u.elements_max = u.elements = World::element_count(u);
    w.formations[f].members.push_back(u.id);
    w.units.push_back(u);
    return u.id;
}

int main() {
    const std::vector<uint8_t> bytes = map_bytes();

    std::printf("The figures:\n");
    {
        check(typical_visibility_m(W_CLEAR) > typical_visibility_m(W_RAIN) && typical_visibility_m(W_RAIN) > typical_visibility_m(W_MIST) &&
                  typical_visibility_m(W_MIST) > typical_visibility_m(W_FOG),
              "the model's visibility falls from clear to rain, mist and fog");
        bool dry = true;
        for (int m = 0; m <= M_FOOT; ++m) dry &= mud_factor(m, 0.0f) == 1.0f;
        check(dry, "dry ground costs what it did for every mobility");
        check(mud_factor(M_WHEELED, 1.0f) > mud_factor(M_TRACKED, 1.0f) && mud_factor(M_TRACKED, 1.0f) > mud_factor(M_FOOT, 1.0f),
              "on sodden ground wheels suffer most, then tracks, then men on foot");
        std::printf("    sodden: wheeled x%.2f, tracked x%.2f, foot x%.2f\n", mud_factor(M_WHEELED, 1.0f),
                    mud_factor(M_TRACKED, 1.0f), mud_factor(M_FOOT, 1.0f));
    }

    std::printf("The 1989 reports:\n");
    {
        check(weather_station_count() >= 25, "stations across the map are baked in");
        const int zg = weather_station_by_wmo("12400");
        check(zg >= 0 && std::string(weather_station(zg).name) == "Zielona Góra", "Zielona Góra (EPZG) is one of them");
        World w = flat_world(bytes);
        w.time_min = 2 * 1440 + 8 * 60; // 16 April, 08:00
        w.set_weather_station(zg);
        std::printf("    16 Apr 08:00 at Zielona Góra: %s, visibility %.1f km, %.1f C, cloud %d/8\n", weather_name(w.weather),
                    w.visibility_m / 1000.0f, w.temperature_c, w.cloud_eighths);
        check(w.weather_real() && w.weather == W_MIST && near(w.visibility_m, 3500.0f, 1.0f), "16 April 1989, 08:00: mist, 3.5 km, as reported");
        w.time_min = 8 * 60; // 14 April, 08:00
        w.update_weather(false);
        check(w.weather == W_CLEAR && w.visibility_m >= 15000.0f, "14 April, the first morning: clear, 18 km");
        // Through the light rain before dawn on the 17th the ground gets wetter.
        w.time_min = 3 * 1440 + 2 * 60;
        w.update_weather(false);
        const float before = w.ground_wet;
        w.time_min = 3 * 1440 + 5 * 60;
        w.update_weather(false);
        check(w.weather == W_RAIN && w.ground_wet > before, "17 April, 05:00: rain, and the ground wets");
        w.time_min = 70 * 1440; // late June: no reports baked
        w.update_weather(false);
        check(!w.weather_real(), "beyond the reports the random model takes over");
    }

    std::printf("Spotting range:\n");
    {
        World w = flat_world(bytes);
        int r = add(w, 0, U_RECON, "4x BRDM-2", {20, 50});
        const float base = (float)unit_type_info(U_RECON).spot_range;
        w.set_weather(W_CLEAR, 0.0f);
        check(w.effective_spot_range(w.units[r]) == base, "clear, by day: the recon section's full range");
        w.set_weather(W_MIST, 0.0f); // 3 km: vehicles made out to 1.5 km
        check(near(w.effective_spot_range(w.units[r]), std::min(base, 3.0f), 0.01f), "mist: no further than half the visibility");
        w.set_weather(W_FOG, 0.0f);
        check(w.effective_spot_range(w.units[r]) == 1.0f, "fog: the next hex");
        w.time_min = 23 * 60;
        w.set_weather(W_CLEAR, 0.0f);
        check(near(w.effective_spot_range(w.units[r]), std::max(2.0f, base * 0.35f), 0.01f), "clear at night: 35%, as before");
        // In practice: a tank 3 km off on open ground is seen in clear weather, not in mist.
        w.time_min = 12 * 60;
        int t = add(w, 1, U_TANK, "4x T-72", {26, 50});
        w.units[r].zone = Z_WARM; // within reach of the enemy: units far from any are not simulated in detail
        w.set_weather(W_CLEAR, 0.0f);
        const bool clear_seen = w.observes(w.units[r], w.units[t]);
        w.set_weather(W_MIST, 0.0f);
        const bool mist_seen = w.observes(w.units[r], w.units[t]);
        check(clear_seen && !mist_seen, "a tank 3 km off is in sight in clear weather and hidden in mist");
    }

    std::printf("Wet ground:\n");
    {
        World w = flat_world(bytes);
        const int a = w.map.index({30, 60}), b = w.map.index({31, 60});
        const int ra = w.map.index({30, 100}), rb = w.map.index({31, 100});
        w.set_weather(W_CLEAR, 0.0f);
        const float dry_w = w.step_minutes(M_WHEELED, MV_HASTY, a, b, false);
        const float dry_road = w.step_minutes(M_WHEELED, MV_HASTY, ra, rb, true);
        w.set_weather(W_RAIN, 1.0f);
        const float wet_w = w.step_minutes(M_WHEELED, MV_HASTY, a, b, false);
        const float wet_t = w.step_minutes(M_TRACKED, MV_HASTY, a, b, false);
        const float wet_road = w.step_minutes(M_WHEELED, MV_HASTY, ra, rb, true);
        check(near(wet_w, dry_w * mud_factor(M_WHEELED, 1.0f), 0.01f), "an off-road step on sodden ground takes the mud factor longer");
        check(wet_road == dry_road, "roads are as fast wet as dry");
        check(wet_t / w.step_minutes(M_TRACKED, MV_HASTY, a, b, false) == 1.0f && wet_t < wet_w * 0.9f,
              "tracks get through mud faster than wheels");
        // A truck column driving 20 km across country: the estimate grows with the wet.
        w.set_weather(W_CLEAR, 0.0f);
        const RouteEstimate d = w.route_estimate({10, 40}, {50, 40}, M_WHEELED, MV_HASTY);
        w.set_weather(W_RAIN, 0.5f);
        const RouteEstimate m = w.route_estimate({10, 40}, {50, 40}, M_WHEELED, MV_HASTY);
        std::printf("    wheeled, 20 km across country: dry %.0f min, half-soaked %.0f min\n", d.minutes, m.minutes);
        check(d.found && m.found && m.minutes > d.minutes * 1.2f, "a wheeled drive across country takes longer on wet ground");
    }

    std::printf("Ten days of weather:\n");
    {
        World w = flat_world(bytes);
        add(w, 0, U_RECON, "4x BRDM-2", {20, 50});
        w.set_weather(W_CLEAR, 0.0f);
        int hours[W_COUNT] = {};
        int fog_late = 0, changes = 0, reports = 0;
        float wet_max = 0.0f, wet_after_rain = 0.0f;
        bool dried = false, rain_wets = true;
        int prev = w.weather;
        float prev_wet = w.ground_wet;
        for (int h = 0; h < 240; ++h) {
            for (int m = 0; m < 60; ++m) w.tick();
            for (const auto &e : w.drain_events())
                if (e.text.rfind("Weather:", 0) == 0) ++reports;
            const int hour = (int)((w.time_min / 60) % 24);
            ++hours[w.weather];
            const bool misty = w.weather == W_FOG || w.weather == W_MIST;
            if (misty && w.weather != prev && (hour < 3 || hour > 8)) ++fog_late;
            if (misty && hour >= 13) ++fog_late;
            if (w.weather != prev) ++changes;
            if (w.weather == W_RAIN && prev == W_RAIN && w.ground_wet < prev_wet) rain_wets = false;
            if (w.weather == W_RAIN) wet_after_rain = std::max(wet_after_rain, w.ground_wet);
            wet_max = std::max(wet_max, w.ground_wet);
            if (wet_max > 0.15f && w.ground_wet < wet_max - 0.1f) dried = true;
            if (getenv("WX_TRACE")) std::printf("    h%3d %-8s wet %.2f\n", h, weather_name(w.weather), w.ground_wet);
            prev = w.weather;
            prev_wet = w.ground_wet;
        }
        std::printf("    random model: hours clear %d, overcast %d, rain %d, fog %d, mist %d, snow %d; %d changes, wettest %.2f\n",
                    hours[W_CLEAR], hours[W_OVERCAST], hours[W_RAIN], hours[W_FOG], hours[W_MIST], hours[W_SNOW], changes, wet_max);
        check(hours[W_CLEAR] + hours[W_OVERCAST] > 120, "mostly fair or cloudy (more than half the hours)");
        check(hours[W_RAIN] + hours[W_SNOW] > 0 && hours[W_RAIN] + hours[W_SNOW] < 100, "some showers, not a wet fortnight");
        check(fog_late == 0, "fog and mist form only before dawn and are gone by early afternoon");
        check(rain_wets && wet_after_rain > 0.1f, "rain wets the ground");
        check(dried, "the ground dries again after rain");
        check(changes > 5 && reports == changes, "the weather changes, and every change is reported");
    }

    std::printf("Save and load:\n");
    {
        World w = flat_world(bytes);
        add(w, 0, U_RECON, "4x BRDM-2", {20, 50});
        w.time_min = 2 * 1440 + 10 * 60;
        w.set_weather_station(weather_station_by_wmo("12400")); // the 1989 reports, through the misty 16th
        for (int i = 0; i < 600; ++i) w.tick();
        const std::vector<uint8_t> mid = w.save_state();
        const int wx = w.weather;
        const float wet = w.ground_wet;
        for (int i = 0; i < 3000; ++i) w.tick();
        const std::vector<uint8_t> a = w.save_state();
        World v = flat_world(bytes);
        std::string err;
        const bool ok = v.load_state(mid.data(), mid.size(), &err);
        check(ok && v.weather == wx && v.ground_wet == wet && v.weather_station == w.weather_station && v.weather_real(),
              "the weather, the station and the wet are restored");
        for (int i = 0; i < 3000; ++i) v.tick();
        check(ok && v.save_state() == a, "loading and playing on brings the same weather");
        std::vector<uint8_t> old = mid;
        old[7] = 'E';
        check(!v.load_state(old.data(), old.size(), &err), "a v14 save (no weather) is refused");
    }

    if (failures) std::printf("%d check(s) failed\n", failures);
    else std::printf("all passed\n");
    return failures ? 1 : 0;
}
