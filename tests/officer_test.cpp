// Headless checks of officers: every unit's officer (name, rank, temperament), stopping short of
// known enemy fire too strong for his unit (cautious sooner, bold later), Insist carrying the
// order through at a cost, routing round known fire, going to ground under heavy fire, breaking
// off a losing fight sooner when cautious, experience speeding orders, the officer killed and a
// sergeant standing in until a replacement comes, and save/load. Exit code 0 = all passed.
// Usage: officer_test
#include "murks/sim.hpp"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <string>

using namespace murks;

static int failures = 0;
static void check(bool ok, const char *what) {
    std::printf("  [%s] %s\n", ok ? "ok" : "FAIL", what);
    if (!ok) ++failures;
}

static World flat_world() {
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
    m.name = "officers";
    m.save("officers.murksmap");
    std::ifstream f("officers.murksmap", std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    std::remove("officers.murksmap");
    World w;
    w.load_map(bytes.data(), bytes.size());
    w.reseed_rng(3);
    w.time_min = 10 * 60 - 1;
    w.set_weather(W_CLEAR, 0.0f);
    w.formations.push_back({"Blue", SIDE_PLAYER, -1, false, 0, {}});
    w.formations.push_back({"Red", SIDE_HOSTILE, -1, false, 0, {}});
    return w;
}

static int add(World &w, int formation, UnitType t, const char *equip, HexCoord at, int temperament = OT_NONE) {
    Unit u;
    u.id = (int)w.units.size();
    u.side = w.formations[formation].side;
    u.type = t;
    u.name = std::string(formation == 0 ? "Blue " : "Red ") + unit_type_info(t).name;
    u.equipment = equip;
    u.formation = formation;
    u.pos = u.prev_pos = u.dest = at;
    u.elements_max = u.elements = World::element_count(u);
    u.brk = BC_NEVER;
    u.roe = ROE_HOLD;
    if (temperament != OT_NONE) {
        w.assign_officer(u);
        u.temperament = (uint8_t)temperament;
    }
    w.formations[formation].members.push_back(u.id);
    w.units.push_back(u);
    return u.id;
}

// A known enemy tank platoon at `at`: the player's side has seen it.
static int known_enemy(World &w, HexCoord at, const char *equip = "3x T-72") {
    int e = add(w, 1, U_TANK, equip, at);
    w.units[e].seen_until[SIDE_PLAYER] = 1 << 30;
    w.units[e].last_seen[SIDE_PLAYER] = w.time_min;
    w.units[e].last_seen_pos[SIDE_PLAYER] = at;
    return e;
}

static int run_until_still(World &w, int id, int minutes) {
    for (int m = 0; m < minutes; ++m) {
        w.tick();
        if (!w.units[id].moving() && !w.units[id].pending.active && m > 2) return m;
    }
    return minutes;
}

int main() {
    std::printf("Officers:\n");
    {
        World w = flat_world();
        int a = add(w, 0, U_TANK, "4x T-55A", {10, 10}, OT_STEADY);
        int h = add(w, 0, U_HQ, "UAZ-469, R-145 radio", {12, 10}, OT_STEADY);
        int r = add(w, 1, U_TANK, "3x T-72", {50, 10}, OT_STEADY);
        std::printf("     %s; %s; %s\n", w.units[a].officer.c_str(), w.units[h].officer.c_str(), w.units[r].officer.c_str());
        check(w.units[a].officer.rfind("Lt. ", 0) == 0 && w.units[h].officer.rfind("Capt. ", 0) == 0,
              "a platoon is led by a lieutenant, the HQ by a captain");
        check(!w.units[r].officer.empty() && w.units[a].experience >= 10 && w.units[a].experience <= 50, "every unit has one, with some experience");
    }

    std::printf("Stopping short of known enemy fire:\n");
    {
        // A tank platoon told to drive to a hex an enemy tank platoon covers.
        auto trial = [&](int temperament, bool insist, const char *equip) {
            World w = flat_world();
            add(w, 0, U_HQ, "UAZ-469, R-145 radio", {20, 30}, OT_STEADY);
            int t = add(w, 0, U_TANK, "3x T-55A", {20, 32}, temperament);
            known_enemy(w, {56, 32}, equip); // 2 km from the objective: its guns cover it
            w.tick();
            w.order_move(t, {52, 32}, MV_HASTY);
            if (insist) {
                w.tick();
                w.order_insist(t);
            }
            run_until_still(w, t, 200);
            return w.units[t].pos.col;
        };
        const int cautious = trial(OT_CAUTIOUS, false, "3x T-72");
        const int bold = trial(OT_BOLD, false, "3x T-72");
        const int insisted = trial(OT_CAUTIOUS, true, "3x T-72");
        const int none = trial(OT_NONE, false, "3x T-72");
        std::printf("     column reached: cautious %d, bold %d, cautious but insisted %d, no officer %d (objective 52, enemy 56)\n",
                    cautious, bold, insisted, none);
        check(cautious < 52, "a cautious officer stops short of the enemy's field of fire");
        check(bold == 52, "a bold one drives on against an enemy about his own strength");
        check(insisted == 52, "Insist: the order is carried out as given");
        check(none == 52, "a unit with no officer modelled goes as before");
        const int bold_vs_strong = trial(OT_BOLD, false, "10x T-72");
        check(bold_vs_strong < 52, "even a bold officer stops short of an enemy three times his strength");
    }

    std::printf("Insist:\n");
    {
        World w = flat_world();
        int t = add(w, 0, U_TANK, "3x T-55A", {20, 32}, OT_STEADY);
        w.units[t].morale = 70;
        w.tick();
        w.order_move(t, {30, 32}, MV_HASTY);
        const float trust = w.units[t].trust;
        const float morale = w.units[t].morale;
        check(w.order_insist(t) && std::fabs(w.units[t].morale - (morale - INSIST_MORALE)) < 0.01f && w.units[t].trust == trust - INSIST_TRUST,
              "costs 5 morale and 10 of the officer's trust");
        w.units[t].trust = 30;
        check(w.effective_temperament(w.units[t]) == OT_CAUTIOUS, "an officer who has lost trust in his orders hedges (steady acts cautious)");
    }

    std::printf("After a halt short of known fire:\n");
    {
        // A cautious officer has stopped short; the player insists, or the enemy goes.
        auto halted = [&](World &w, int &enemy) {
            add(w, 0, U_HQ, "UAZ-469, R-145 radio", {20, 30}, OT_STEADY);
            int t = add(w, 0, U_TANK, "3x T-55A", {20, 32}, OT_CAUTIOUS);
            enemy = known_enemy(w, {56, 32});
            w.tick();
            w.order_move(t, {52, 32}, MV_HASTY);
            run_until_still(w, t, 200);
            return t;
        };
        World w = flat_world();
        int e = -1;
        int t = halted(w, e);
        const int short_col = w.units[t].pos.col;
        check(short_col < 52 && w.units[t].route_pause == RP_OFFICER && w.units[t].on_route(),
              "the officer holds his route where he stopped, rather than dropping it");
        for (int m = 0; m < 30; ++m) w.tick();
        check(w.units[t].pos.col == short_col, "and waits there while the fire ahead is still known");
        const float trust = w.units[t].trust;
        check(w.order_insist(t) && w.units[t].trust == trust - INSIST_TRUST, "Insist is possible once he has halted, at its cost");
        run_until_still(w, t, 200);
        check(w.units[t].pos.col == 52, "insisted on, the column goes on to the objective");

        World w2 = flat_world();
        int e2 = -1;
        int t2 = halted(w2, e2);
        const int short2 = w2.units[t2].pos.col;
        w2.units[e2].alive = false; // the enemy tanks are gone
        for (int m = 0; m < 200 && w2.units[t2].pos.col != 52; ++m) w2.tick();
        check(short2 < 52 && w2.units[t2].pos.col == 52, "once the known fire ahead has gone, he goes on by himself");
    }

    std::printf("Routing round known fire:\n");
    {
        World w = flat_world();
        int t = add(w, 0, U_TANK, "3x T-55A", {20, 40}, OT_CAUTIOUS);
        known_enemy(w, {40, 38}); // its 2.5 km covers the straight line along row 40
        w.tick();
        std::vector<int> path;
        w.plan_leg(t, {20, 40}, {60, 40}, MV_HASTY, path);
        float cautious_threat = 0;
        for (int idx : path) cautious_threat += w.danger_ratio(w.units[t], w.map.coord_of(idx));
        w.units[t].temperament = OT_NONE;
        std::vector<int> plain;
        w.plan_leg(t, {20, 40}, {60, 40}, MV_HASTY, plain);
        w.units[t].temperament = OT_CAUTIOUS;
        float plain_threat = 0;
        for (int idx : plain) plain_threat += w.danger_ratio(w.units[t], w.map.coord_of(idx));
        std::printf("     known enemy fire along the way: cautious officer %.0f, straight route %.0f\n", cautious_threat, plain_threat);
        check(cautious_threat < plain_threat * 0.7f, "a cautious officer's route keeps out of the enemy's field of fire");
    }

    std::printf("Going to ground:\n");
    {
        World w = flat_world();
        add(w, 0, U_HQ, "UAZ-469, R-145 radio", {18, 50}, OT_STEADY);
        int t = add(w, 0, U_TANK, "3x T-55A", {20, 50}, OT_STEADY); // tanks are never pinned: the officer's own rule
        w.tick();
        w.order_move(t, {100, 50}, MV_HASTY);
        for (int m = 0; m < 20; ++m) w.tick();
        const HexCoord p0 = w.units[t].pos;
        w.units[t].suppression = 70; // steady goes to ground at 55
        w.units[t].supp_hold_until = w.time_min + 30;
        for (int m = 0; m < 10; ++m) w.tick();
        check(w.units[t].pos == p0 && w.units[t].gone_to_ground, "a steady officer halts the advance under heavy fire");
        w.order_insist(t);
        for (int m = 0; m < 15; ++m) w.tick();
        check(!(w.units[t].pos == p0), "insisted on, they go on");
    }

    std::printf("Breaking off a losing fight:\n");
    {
        auto breaks = [&](int temperament) {
            World w = flat_world();
            int t = add(w, 0, U_TANK, "4x T-55A", {20, 60}, temperament);
            w.units[t].brk = BC_HEAVY; // break contact at 30 strength (standing order)
            known_enemy(w, {26, 60});
            w.units[t].strength = 35;
            w.units[t].last_hit = w.time_min;
            w.tick();
            return w.units[t].order == O_RETREAT;
        };
        check(breaks(OT_CAUTIOUS) && !breaks(OT_STEADY), "at 35 strength a cautious officer breaks contact, a steady one fights on");
    }

    std::printf("Experience:\n");
    {
        World w = flat_world();
        add(w, 0, U_HQ, "UAZ-469, R-145 radio", {20, 70}, OT_STEADY);
        int t = add(w, 0, U_TANK, "3x T-55A", {24, 70}, OT_STEADY);
        w.units[t].experience = 0;
        const int green = w.command_delay(w.units[t]);
        w.units[t].experience = 100;
        const int veteran = w.command_delay(w.units[t]);
        std::printf("     command delay: green %d min, veteran %d min\n", green, veteran);
        check(veteran < green, "a veteran officer's orders go through faster");
    }

    std::printf("Officer killed:\n");
    {
        World w = flat_world();
        int t = add(w, 0, U_TANK, "4x T-55A", {20, 80}, OT_BOLD);
        const std::string first = w.units[t].officer;
        for (int k = 0; k < 40 && w.units[t].officer_alive; ++k) w.officer_casualty(w.units[t], 1, 2);
        check(!w.units[t].officer_alive && w.units[t].officer.rfind("Sgt. ", 0) == 0, "an element lost can be the officer's: a sergeant takes over");
        check(w.effective_temperament(w.units[t]) == OT_CAUTIOUS, "the sergeant is cautious");
        for (int m = 0; m < OFFICER_REPLACE_MIN + 61; ++m) w.tick();
        check(w.units[t].officer_alive && w.units[t].officer.rfind("Lt. ", 0) == 0 && w.units[t].officer != first,
              "a day later a new officer takes command");
        const std::vector<uint8_t> blob = w.save_state();
        World v = flat_world();
        std::string err;
        const bool ok = v.load_state(blob.data(), blob.size(), &err);
        check(ok && v.units[t].officer == w.units[t].officer && v.units[t].temperament == w.units[t].temperament &&
                  v.units[t].experience == w.units[t].experience,
              "officers are saved");
        std::vector<uint8_t> old = blob;
        old[7] = 'J';
        check(!v.load_state(old.data(), old.size(), &err), "a v19 save (no officers) is refused");
    }

    if (failures) std::printf("%d check(s) failed\n", failures);
    else std::printf("all passed\n");
    return failures ? 1 : 0;
}
