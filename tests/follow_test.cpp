// Headless check of MRK-51 "follow in formation" (World::order_join): a platoon told to follow
// another unit joins that unit's team (or a new team the unit leads), keeps doing what it was
// doing until the order arrives after the command delay, then takes a slot beside the unit and
// keeps station as the team moves; a whole team can follow; the other side cannot be joined;
// save/load replays it exactly. Exit code 0 = all passed. Usage: follow_test
#include "murks/sim.hpp"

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
    m.name = "follow-flat";
    m.save("follow_flat.murksmap");
    std::ifstream f("follow_flat.murksmap", std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    std::remove("follow_flat.murksmap");
    World w;
    w.load_map(bytes.data(), bytes.size());
    w.reseed_rng(5);
    w.time_min = 10 * 60 - 1;
    w.formations.push_back({"Blue", SIDE_PLAYER, -1, false, 0, {}});
    return w;
}

static int add(World &w, UnitType t, const char *equip, HexCoord at, int side = SIDE_PLAYER, int formation = 0) {
    Unit u;
    u.id = (int)w.units.size();
    u.side = (int8_t)side;
    u.type = t;
    u.name = std::string(side == SIDE_PLAYER ? "Blue " : "Red ") + unit_type_info(t).name + " " + std::to_string(u.id);
    u.equipment = equip;
    u.formation = formation;
    u.pos = u.prev_pos = u.dest = at;
    u.elements_max = u.elements = World::element_count(u);
    w.formations[formation].members.push_back(u.id);
    w.units.push_back(u);
    return u.id;
}

static void ticks(World &w, int n) {
    for (int i = 0; i < n; ++i) w.tick();
}

int main() {
    World w = flat_world();
    w.formations.push_back({"Red", SIDE_HOSTILE, -1, false, 0, {}});
    add(w, U_HQ, "2x BTR-60PB", {60, 64});
    const int t1 = add(w, U_TANK, "3x T-55A", {62, 64});
    const int t2 = add(w, U_TANK, "3x T-55A", {70, 70});
    const int m1 = add(w, U_MECH, "3x BMP-1", {50, 70});
    const int m2 = add(w, U_MECH, "3x BMP-1", {52, 72});
    const int red = add(w, U_TANK, "3x T-72", {100, 64}, SIDE_HOSTILE, 1);
    w.tick();

    std::printf("Follow a unit with no team:\n");
    check(w.order_join(t2, red) < 0, "cannot follow the other side's unit");
    check(w.order_join(t2, t2) < 0, "cannot follow itself");
    const int d = w.order_join(t2, t1);
    const int g = w.units[t1].group;
    check(d > 0, "the follow order takes the command delay");
    check(g >= 0 && w.groups[g].leader == t1 && w.units[t2].group == g, "the followed unit leads a new team with the follower in it");
    check(!w.units[t2].follow && w.units[t2].pending.active, "until the order arrives the follower is not yet in formation");
    ticks(w, d + 1);
    check(w.units[t2].follow, "when it arrives the follower keeps station");
    for (int m = 0; m < 400 && hex_distance(w.units[t2].pos, w.units[t1].pos) > 3; ++m) w.tick();
    check(hex_distance(w.units[t2].pos, w.units[t1].pos) <= 3, "and takes a slot beside the unit it follows");

    std::printf("The team moves together:\n");
    const int md = w.order_group_move(g, {62, 40}, MV_HASTY);
    ticks(w, md + 1);
    for (int m = 0; m < 600 && (w.units[t1].moving() || w.units[t2].moving()); ++m) w.tick();
    check(hex_distance(w.units[t1].pos, {62, 40}) <= 1, "the leader arrives");
    check(hex_distance(w.units[t2].pos, w.units[t1].pos) <= 3, "the follower came along");

    std::printf("A whole team follows:\n");
    const int g2 = w.create_group({m1, m2}, m1);
    check(g2 >= 0, "a second team of two mechs");
    const int d2 = w.order_join(m1, t2); // its leader follows a member of the first team
    check(d2 > 0, "the team's leader is told to follow");
    check(w.units[m1].group == g && w.units[m2].group == g && !w.groups[g2].alive, "both mechs join the first team; theirs ends");
    ticks(w, d2 + 1);
    check(w.units[m1].follow && w.units[m2].follow, "both keep station once the order arrives");
    for (int m = 0; m < 900 && (hex_distance(w.units[m1].pos, w.units[t2].pos) > 4 || hex_distance(w.units[m2].pos, w.units[t1].pos) > 5); ++m) w.tick();
    check(hex_distance(w.units[m1].pos, w.units[t2].pos) <= 4, "the mechs form up by the tank they were sent to follow");
    check(w.groups[g].members.size() == 3, "the team is now four platoons");
    int ev = 0;
    for (auto &e : w.drain_events())
        if (e.text.find(" to follow ") != std::string::npos) ++ev;
    check(ev == 2, "each follow order is reported");

    std::printf("Already in the team:\n");
    check(w.order_join(m2, t1) < 0, "a member in formation following its own team: nothing to do");
    check(w.order_join(t1, t2) < 0, "the leader cannot follow its own member");

    std::printf("Save/load:\n");
    {
        w.order_group_move(g, {80, 50}, MV_HASTY);
        ticks(w, 3);
        std::vector<uint8_t> s = w.save_state();
        ticks(w, 200);
        std::vector<uint8_t> after = w.save_state();
        std::string err;
        check(w.load_state(s.data(), s.size(), &err), "load ok");
        ticks(w, 200);
        check(after == w.save_state(), "replay after load is identical");
    }
    std::printf(failures ? "%d FAILED\n" : "all passed\n", failures);
    return failures ? 1 : 0;
}
