// Weather: the real weather of spring 1989 at the station nearest the company's home, from
// NOAA ISD synoptic reports (core/src/weather_1989.inc, baked by tools/bake_weather.py), and a
// random model on its own dice where there is no report (other dates, a map with no
// coordinates, tests that set the weather).
#include "murks/geo.hpp"
#include "murks/sim.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace murks {

#include "weather_1989.inc"

int weather_station_count() { return (int)(sizeof(kWeatherStations) / sizeof(kWeatherStations[0])); }

const WeatherStation &weather_station(int i) {
    return kWeatherStations[std::clamp(i, 0, weather_station_count() - 1)];
}

int weather_station_by_wmo(const char *wmo) {
    for (int i = 0; i < weather_station_count(); ++i)
        if (std::strcmp(kWeatherStations[i].wmo, wmo) == 0) return i;
    return -1;
}

int nearest_weather_station(const Map &map, Vec2 world) {
    double lon = 0, lat = 0;
    if (!world_to_lonlat(map, world.x, world.y, lon, lat)) return -1;
    int best = -1;
    double best_d = 1e30;
    for (int i = 0; i < weather_station_count(); ++i) {
        const WeatherStation &s = kWeatherStations[i];
        const double dx = (s.lon - lon) * std::cos(lat * 3.14159265358979 / 180.0), dy = s.lat - lat;
        const double d = dx * dx + dy * dy;
        if (d < best_d) {
            best_d = d;
            best = i;
        }
    }
    return best;
}

const char *weather_name(int w) {
    static const char *names[W_COUNT] = {"clear", "overcast", "rain", "fog", "snow", "mist"};
    return w >= 0 && w < W_COUNT ? names[w] : "clear";
}

float typical_visibility_m(int w) {
    // The random model's visibility, close to the 1989 reports' typical values for each kind.
    static const float v[W_COUNT] = {20000.0f, 15000.0f, 6000.0f, 300.0f, 3000.0f, 3000.0f};
    return w >= 0 && w < W_COUNT ? v[w] : 20000.0f;
}

float mud_factor(int mobility, float wet) {
    // Off-road going on wet ground: wheels sink most, tracks less, men on foot least.
    // Sodden ground (wet 1.0): wheeled x1.7, tracked x1.3, foot x1.2. Estimates.
    static const float k[3] = {0.3f, 0.7f, 0.2f}; // M_TRACKED, M_WHEELED, M_FOOT
    return 1.0f + wet * k[std::clamp(mobility, 0, 2)];
}

bool World::weather_real() const {
    if (weather_station < 0) return false;
    const WeatherStation &s = murks::weather_station(weather_station);
    return s.count > 0 && time_min >= s.obs[0].minute && time_min < s.obs[s.count - 1].minute + 180;
}

float World::sight_limit_hexes() const {
    // A vehicle is made out at about half the meteorological visibility (which is measured on
    // large dark objects against the sky). An estimate.
    return std::max(1.0f, 0.5f * visibility_m / (float)HEX_WIDTH);
}

void World::set_weather(int w, float wet) {
    weather = (uint8_t)std::clamp(w, 0, W_COUNT - 1);
    ground_wet = std::clamp(wet, 0.0f, 1.0f);
    weather_since = time_min;
    visibility_m = typical_visibility_m(weather);
    temperature_c = -99;
    cloud_eighths = 9;
    weather_station = -1; // a set weather is the model's, not a report
}

void World::set_weather_station(int station) {
    weather_station = station >= 0 && station < weather_station_count() ? station : -1;
    if (weather_real()) {
        // How wet the ground is comes from the rain of the days before: replay up to two weeks
        // of reports, hour by hour, from dry ground.
        const int64_t now = time_min;
        const WeatherStation &s = murks::weather_station(weather_station);
        ground_wet = 0.0f;
        for (int64_t t = std::max<int64_t>(s.obs[0].minute, now - 14 * 1440); t < now; t += 60) {
            time_min = t;
            update_weather(false);
        }
        time_min = now;
    }
    update_weather(false);
    weather_since = time_min;
}

void World::update_weather(bool announce) {
    const int hour = (int)((time_min / 60) % 24);
    const bool night = is_night();
    int w = weather;
    float rain_mm_h = 0.0f;
    if (weather_real()) {
        // The latest report at or before now.
        const WeatherStation &s = murks::weather_station(weather_station);
        const WeatherObs *o = std::upper_bound(s.obs, s.obs + s.count, time_min,
                                               [](int64_t t, const WeatherObs &x) { return t < x.minute; });
        if (o != s.obs) --o;
        w = o->kind;
        visibility_m = std::max(50.0f, o->vis10 * 10.0f);
        temperature_c = o->temp10 > -9000 ? o->temp10 * 0.1f : -99.0f;
        cloud_eighths = (int8_t)o->cloud;
        rain_mm_h = o->rain10 * 0.1f;
    } else {
        // The random model, for mid-April in central Europe (estimates).
        const double u = wx_rng_.uniform();
        switch (weather) {
            case W_CLEAR:
                // Clear nights radiate: mist or fog forms before dawn, more likely on wet ground.
                if (hour >= 3 && hour < 7 && u < (ground_wet > 0.2f ? 0.2 : 0.07)) w = u < 0.04 ? W_FOG : W_MIST;
                else if (u > 0.93) w = W_OVERCAST;
                break;
            case W_OVERCAST:
                if (hour >= 3 && hour < 7 && u < 0.04) w = W_MIST;
                else if (u > 0.92) w = W_RAIN; // about one shower a day
                else if (u > 0.86) w = W_CLEAR;
                break;
            case W_RAIN:
            case W_SNOW:
                if (u < 0.15) w = W_OVERCAST; // showers last six or seven hours on average
                break;
            case W_FOG:
            case W_MIST:
                // Fog and mist burn off through the morning; by noon they are nearly always gone.
                if (hour >= 8 && u < 0.3 + 0.2 * (hour - 8)) w = wx_rng_.chance(0.5) ? W_CLEAR : W_OVERCAST;
                break;
        }
        // A shower in the cold hours before dawn now and then falls as snow.
        if (w == W_RAIN && weather != W_RAIN && (hour < 7 || hour >= 22) && wx_rng_.chance(0.25)) w = W_SNOW;
        visibility_m = typical_visibility_m(w);
        rain_mm_h = w == W_RAIN ? 1.0f : (w == W_SNOW ? 0.5f : 0.0f);
    }
    // The ground: rain soaks it (about 2 mm an hour for twelve hours makes it sodden), sun and
    // wind dry it in a day or two, slower under cloud and at night. Estimates.
    float dw = 0.04f * rain_mm_h;
    switch (w) {
        case W_RAIN: dw = std::max(dw, 0.04f); break;
        case W_SNOW: dw = std::max(dw, 0.02f); break;
        case W_CLEAR: dw -= night ? 0.01f : 0.03f; break;
        case W_OVERCAST: dw -= night ? 0.005f : 0.015f; break;
        default: break;
    }
    ground_wet = std::clamp(ground_wet + dw, 0.0f, 1.0f);
    if (w != weather) {
        weather = (uint8_t)w;
        weather_since = time_min;
        if (announce) {
            static const char *say[W_COUNT] = {"The sky clears.", "Cloud comes over.", "It starts to rain; the ground will soften.",
                                               "Fog.", "Snow.", "Mist."};
            char buf[160];
            std::snprintf(buf, sizeof buf, "Weather: %s Visibility %.1f km.", say[w], visibility_m / 1000.0f);
            push_event(EV_INFO, -1, false, buf);
        }
    }
}

} // namespace murks
