#!/usr/bin/env python3
"""Bakes the real weather of spring 1989 into core/src/weather_1989.inc.

Source: NOAA's Integrated Surface Database (ISD, "global-hourly"), the synoptic and airfield
reports of stations across the map, read from the public copy at
https://noaa-global-hourly-pds.s3.amazonaws.com/1989/<USAF><WBAN>.csv (no key needed).

For every station it keeps one observation every three hours (the synoptic hours, 00, 03 ...
21 UTC; the report nearest each, the full synoptic one preferred) from 1 April to 31 May 1989:
the kind of weather (from the observer's present-weather code, else visibility and cloud),
the measured horizontal visibility, total cloud in eighths, the temperature and the rain rate.
Times are on the game's clock: 1989 local summer time in Poland, the GDR and Czechoslovakia
(UTC+2), in minutes from 14 April 1989 00:00.

  python tools/bake_weather.py [--cache DIR] [--out core/src/weather_1989.inc]
"""
import argparse
import csv
import datetime as dt
import os
import sys
import urllib.request

# WMO station numbers (USAF id = number * 10, WBAN 99999) spread over the map, 10-24.2 E,
# 49-55 N. GDR stations carried 09xxx numbers in 1989.
STATIONS = [
    "12100", "12150", "12205", "12250", "12295", "12310", "12330", "12375", "12400", "12424",
    "12465", "12495", "12560", "12566", "12580", "09170", "09184", "09385", "09393", "09469",
    "09488", "10147", "10384", "11518", "11782", "26629", "26702", "26825", "33008", "33393",
]
# Place names for the window ("weather at Zielona Góra"): ISD names are airports, some renamed since.
PLACE = {
    "12100": "Kołobrzeg", "12150": "Gdańsk", "12205": "Szczecin", "12250": "Toruń", "12295": "Białystok",
    "12310": "Słubice", "12330": "Poznań", "12375": "Warsaw", "12400": "Zielona Góra", "12424": "Wrocław",
    "12465": "Łódź", "12495": "Lublin", "12560": "Katowice", "12566": "Kraków", "12580": "Rzeszów",
    "09170": "Warnemünde", "09184": "Greifswald", "09385": "Berlin-Schönefeld", "09393": "Lindenberg",
    "09469": "Leipzig", "09488": "Dresden", "10147": "Hamburg", "10384": "Berlin-Tempelhof", "11518": "Prague",
    "11782": "Ostrava", "26629": "Kaunas", "26702": "Kaliningrad", "26825": "Grodno", "33008": "Brest",
    "33393": "Lviv",
}
URL = "https://noaa-global-hourly-pds.s3.amazonaws.com/1989/{id}099999.csv"
EPOCH_UTC = dt.datetime(1989, 4, 13, 22, 0)  # 14 April 1989 00:00 at UTC+2
START = dt.datetime(1989, 3, 31, 21, 0)
END = dt.datetime(1989, 6, 1, 0, 0)

# Kinds, as World's Weather enum.
W_CLEAR, W_OVERCAST, W_RAIN, W_FOG, W_SNOW, W_MIST = range(6)


def field(row, name, i=0):
    v = row.get(name) or ""
    parts = v.split(",")
    return parts[i] if i < len(parts) else ""


def kind_of(ww, vis_m, cloud):
    """WMO present-weather code (00-99, manual synop) to a kind; visibility and cloud otherwise."""
    if ww is not None:
        if 40 <= ww <= 49:
            return W_MIST if ww in (40, 41) else W_FOG
        if ww in (10, 11, 12, 28):
            return W_MIST
        if 36 <= ww <= 39 or 70 <= ww <= 79 or ww in (85, 86):
            return W_SNOW
        if 50 <= ww <= 69 or 80 <= ww <= 84 or 87 <= ww <= 99:
            return W_RAIN
    if vis_m is not None:
        if vis_m < 1000:
            return W_FOG
        if vis_m < 5000:
            return W_MIST
    if cloud is not None and cloud >= 6:
        return W_OVERCAST
    return W_CLEAR


def read_station(path):
    rows = []
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            t = dt.datetime.fromisoformat(r["DATE"])
            if not (START <= t < END):
                continue
            vis = field(r, "VIS")
            vis_m = int(vis) if vis.isdigit() and int(vis) < 999999 else None
            ww = field(r, "MW1")
            ww = int(ww) if ww.isdigit() else None
            cc = field(r, "GF1")
            cloud = int(cc) if cc.isdigit() and int(cc) <= 8 else None
            tmp = field(r, "TMP")
            temp = int(tmp) if tmp and tmp.lstrip("+-").isdigit() and abs(int(tmp)) < 9000 else None
            per, depth = field(r, "AA1", 0), field(r, "AA1", 1)
            rate = None  # tenths of mm per hour
            if per.isdigit() and depth.isdigit() and 0 < int(per) <= 24 and int(depth) < 9999:
                rate = int(depth) / int(per)
            rows.append({"t": t, "synop": r["REPORT_TYPE"].strip() == "FM-12", "vis": vis_m, "ww": ww,
                         "cloud": cloud, "temp": temp, "rate": rate})
    return rows, r["NAME"].strip(), float(r["LATITUDE"]), float(r["LONGITUDE"])


def three_hourly(rows):
    """One observation per synoptic hour: the full synoptic report at it if there is one,
    else the nearest report within 90 minutes; slots with none keep the last observation."""
    out = []
    t = START
    last = None
    while t < END:
        near = [r for r in rows if abs((r["t"] - t).total_seconds()) <= 90 * 60]
        near.sort(key=lambda r: (not r["synop"], abs((r["t"] - t).total_seconds())))
        obs = dict(near[0]) if near else (dict(last) if last else None)
        if obs is not None:
            # Fill gaps in one report from the others around the same hour.
            for k in ("vis", "cloud", "temp", "ww"):
                if obs[k] is None:
                    for r in near[1:]:
                        if r[k] is not None:
                            obs[k] = r[k]
                            break
            # Rain rate: the synoptic 6-hour total if given, else from the kind.
            rates = [r["rate"] for r in near if r["rate"] is not None]
            obs["rate"] = rates[0] if rates else None
            obs["slot"] = t
            out.append(obs)
            last = obs
        t += dt.timedelta(hours=3)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default="build/isd_1989")
    ap.add_argument("--out", default="core/src/weather_1989.inc")
    a = ap.parse_args()
    os.makedirs(a.cache, exist_ok=True)
    stations = []
    for sid in STATIONS:
        path = os.path.join(a.cache, sid + "099999.csv")
        if not os.path.exists(path):
            print("downloading", sid, file=sys.stderr)
            urllib.request.urlretrieve(URL.format(id=sid), path)
        rows, name, lat, lon = read_station(path)
        obs = three_hourly(rows)
        recs = []
        for o in obs:
            k = kind_of(o["ww"], o["vis"], o["cloud"])
            vis = o["vis"] if o["vis"] is not None else {W_FOG: 400, W_MIST: 3000, W_RAIN: 8000, W_SNOW: 4000}.get(k, 20000)
            rate = o["rate"]
            if rate is None:
                rate = 10 if k == W_RAIN else (5 if k == W_SNOW else 0)  # 1 mm/h rain, 0.5 mm/h snow
            if k not in (W_RAIN, W_SNOW):
                rate = min(rate, 2)  # a 6-hour total can include an earlier shower: little left now
            minute = int((o["slot"] - EPOCH_UTC).total_seconds() // 60)
            recs.append((minute, k, min(vis, 50000) // 10, o["cloud"] if o["cloud"] is not None else 9,
                         o["temp"] if o["temp"] is not None else -9999, int(round(rate))))
        stations.append((sid, PLACE.get(sid, name.title()), lat, lon, recs))
        kinds = [r[1] for r in recs]
        print(f"{sid} {name:28s} {len(recs)} obs; fog {kinds.count(W_FOG)} mist {kinds.count(W_MIST)} "
              f"rain {kinds.count(W_RAIN)} snow {kinds.count(W_SNOW)}", file=sys.stderr)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write("// Generated by tools/bake_weather.py from NOAA ISD 1989 station reports. Do not edit.\n")
        f.write("// Per station: WMO number, name, latitude, longitude, then three-hourly observations:\n")
        f.write("// {minute from 14 Apr 1989 00:00 (UTC+2), kind, visibility in 10 m, cloud eighths (9 unknown),\n")
        f.write("//  temperature in 0.1 C (-9999 unknown), rain rate in 0.1 mm/h}.\n")
        for i, (sid, name, lat, lon, recs) in enumerate(stations):
            f.write(f"static const WeatherObs kWx{i}[] = {{\n")
            for r in recs:
                f.write("    {%d, %d, %d, %d, %d, %d},\n" % r)
            f.write("};\n")
        f.write("static const WeatherStation kWeatherStations[] = {\n")
        for i, (sid, name, lat, lon, recs) in enumerate(stations):
            f.write(f'    {{"{sid}", "{name}", {lat:.3f}, {lon:.3f}, kWx{i}, {len(recs)}}},\n')
        f.write("};\n")
    print("wrote", a.out, file=sys.stderr)


if __name__ == "__main__":
    main()
