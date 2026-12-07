// Headless check of the war diary: nothing is written before the clock moves; the opening
// entry (billet, orders, the units on strength, weather, stores, the home town) when it first
// does; one entry a day at 06:00 for the day before, a quiet day said so, contacts, kills and
// losses counted and our lost units named, what happened (a depot finished, a town taken)
// noted, the town's mood and its change; the sphere of influence in the test scenario only;
// dates with their weekdays; and all of it kept through a save and load with a byte-identical
// replay. Exit code 0 = all passed. Usage: diary_test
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

static void ticks(World &w, int n) {
    for (int i = 0; i < n; ++i) w.tick();
}

static bool has(const std::string &s, const char *needle) { return s.find(needle) != std::string::npos; }

static int count_events(World &w, const std::string &needle) {
    int n = 0;
    for (auto &e : w.drain_events())
        if (e.text.find(needle) != std::string::npos) ++n;
    return n;
}

int main() {
    std::printf("Dates:\n");
    check(World::date_string_at(6 * 60) == "Friday 14 April 1989", "the first day is Friday 14 April 1989");
    check(World::date_string_at(1440 + 6 * 60) == "Saturday 15 April 1989", "then Saturday 15 April");
    check(World::date_string_at(17 * 1440) == "Monday 1 May 1989", "and Monday 1 May, past the end of April");

    World base;
    base.generate(1989, 24, 22);

    std::printf("The test scenario:\n");
    World w = base;
    w.setup_scenario(0, SC_TEST);
    const std::string home = w.holdings[0].name;
    check(w.diary.empty(), "nothing is written before the clock moves");
    ticks(w, 1);
    check(w.diary.size() == 1 && w.diary[0].time == 6 * 60 && w.diary[0].title == "Friday 14 April 1989",
          "the opening entry is written as the clock first moves, dated the start");
    const std::string &op = w.diary.empty() ? std::string() : w.diary[0].text;
    check(has(op, "takes up its billet in") && has(op, home.c_str()) && has(op, "make the district ours"),
          "it opens with the billet and the scenario's orders");
    check(has(op, "On strength: Murks HQ") && has(op, "1st Tank") && has(op, "1st Mech") && has(op, "1st Engineers") &&
              !has(op, "Dismounts"),
          "it lists the units on strength (the squads with their vehicles)");
    check(has(op, "The HQ is") && has(op, "visibility") && has(op, "Stores:") && has(op, "DM in cash") &&
              has(op, "the people are"),
          "and the HQ's place, the weather, the stores and the home town");
    check(count_events(w, "War diary opened") == 1, "the reports say the diary is opened");

    int eng = -1;
    for (const auto &u : w.units)
        if (u.type == U_ENGINEER) eng = u.id;
    check(w.build(eng, HK_DEPOT).empty(), "the engineers start a depot");
    ticks(w, 1440 - 1); // to 06:00 on Saturday
    check(w.diary.size() == 2 && w.diary[1].title == "Saturday 15 April 1989" && w.diary[1].time == 1440 + 6 * 60,
          "the next entry is written at 06:00 the next day");
    const std::string d1 = w.diary.size() > 1 ? w.diary[1].text : "";
    check(has(d1, "contact with the enemy") || has(d1, "Nothing was seen of the enemy"), "a day with no enemy is called quiet");
    check(has(d1, "since yesterday") || has(d1, "as yesterday"), "the town's loyalty is compared with yesterday's");
    check(has(d1, "Sphere of influence:") && has(d1, "points so far"), "the test scenario's entry gives the sphere of influence");
    check(count_events(w, "War diary, Saturday 15 April 1989: a quiet day.") == 1, "the reports carry a one-line summary");
    ticks(w, 1440);
    const std::string d2 = w.diary.size() > 2 ? w.diary[2].text : "";
    check(w.diary.size() == 3 && has(d2, "1st Engineers finished a supply depot") && has(d2, "We hold a supply depot"),
          "the depot finished in the night is in Sunday's entry, and among what we hold");

    std::printf("A town taken, and a fight:\n");
    {
        World t = w;
        int town = -1;
        for (int i = 1; i < (int)t.holdings.size() && town < 0; ++i)
            if (t.holdings[i].owner < 0 && t.holdings[i].kind == HK_TOWN) town = i;
        const int tank = 1;
        t.order_move(tank, t.holdings[town].pos);
        ticks(t, 1440);
        const std::string dt = t.diary.back().text;
        check(t.holdings[town].owner == SIDE_PLAYER && has(dt, ("We took " + t.holdings[town].name).c_str()) &&
                  has(dt, "We hold one other place and a supply depot"),
              "a town taken is noted the next morning, and counted among what we hold");
    }
    {
        World f = w;
        const HexCoord at = f.units[eng].pos;
        for (int k = 0; k < 3; ++k) f.sandbox_place(SIDE_HOSTILE, World::SB_TANK, {at.col + 2, at.row + k - 1});
        ticks(f, 1440);
        const std::string df = f.diary.back().text;
        bool named = true;
        int lost = 0;
        for (const auto &u : f.units)
            if (u.side == SIDE_PLAYER && !u.alive && !u.removed && u.carrier < 0 && !u.militia) {
                ++lost;
                named = named && has(df, (u.name + " was destroyed").c_str());
            }
        std::printf("    (%d of ours lost, %d enemy destroyed)\n", f.stats().losses, f.stats().kills);
        check(has(df, "contact report"), "a day with the enemy about counts the contact reports");
        check(has(df, "We destroyed") || has(df, "No losses on either side"), "and says what was destroyed on either side");
        check(lost > 0 && named, "each of our units lost that day is named, with where");

        std::printf("Save and load:\n");
        const std::vector<uint8_t> bytes = f.save_state();
        World c = base;
        std::string err;
        const bool ok = c.load_state(bytes.data(), bytes.size(), &err);
        check(ok && c.diary.size() == f.diary.size() && c.diary.back().text == f.diary.back().text, "the diary is saved and loaded");
        World g = f;
        ticks(g, 1440);
        ticks(c, 1440);
        check(ok && c.save_state() == g.save_state() && c.diary.back().text == g.diary.back().text,
              "the next day's entry is the same after a load (byte-identical replay)");
        std::vector<uint8_t> old = bytes;
        old[7] = 'K';
        check(!c.load_state(old.data(), old.size(), &err), "a save from before the diary (v20) is refused");
    }

    std::printf("The contract:\n");
    {
        World k = base;
        k.setup_scenario(0, SC_CONTRACT);
        ticks(k, 1440);
        check(k.diary.size() == 2 && has(k.diary[0].text, "Our contract: break the") && !has(k.diary[1].text, "Sphere of influence"),
              "the contract keeps a diary too: its orders in the opening, no sphere of influence");
    }

    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
