// Headless checks of fire support requests and pools: any unit calls for fire into its pool,
// any gun unit of that pool takes the call (the player's first), observed fire needs a spotter
// with eyes on the target and ends without one, blind fire only on the player's direct order
// (through the guns' command delay, less accurate), guns on hold fire take only the player's
// calls, a mission the player calls ends after its cycles, and save/load replays a mission.
// Exit code 0 = all passed. Usage: fire_request_test
#include "murks/sim.hpp"

#include <cmath>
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

// 128 x 128 hexes of level open ground; a wooded ridge (cover 30 m) along column 60, rows
// 50-70, to hide things behind.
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
    for (int r = 50; r <= 70; ++r) {
        m.at(60, r).terrain = T_FOREST;
        m.at(60, r).cover = 30;
        m.at(60, r).elev = 140;
    }
    m.name = "fire-requests";
    m.save("fire_requests.murksmap");
    std::ifstream f("fire_requests.murksmap", std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(f)), {});
    std::remove("fire_requests.murksmap");
    World w;
    w.load_map(bytes.data(), bytes.size());
    w.reseed_rng(11);
    w.time_min = 10 * 60 - 1;
    w.set_weather(W_CLEAR, 0.0f);
    w.formations.push_back({"Blue", SIDE_PLAYER, -1, false, 0, {}});
    w.formations.push_back({"Red", SIDE_HOSTILE, -1, false, 0, {}});
    return w;
}

static int add(World &w, int formation, UnitType t, const char *equip, HexCoord at) {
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
    w.formations[formation].members.push_back(u.id);
    w.units.push_back(u);
    return u.id;
}

static int first_fire(World &w, int gun, int minutes) {
    for (int m = 0; m < minutes; ++m) {
        w.tick();
        if (w.units[gun].last_fired == w.time_min) return m + 1;
    }
    return -1;
}

static int count(const std::vector<Event> &ev, const char *what) {
    int n = 0;
    for (const auto &e : ev)
        if (e.text.find(what) != std::string::npos) ++n;
    return n;
}

int main() {
    std::printf("An automatic call, taken by the pool's guns:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int tank = add(w, 0, U_TANK, "3x T-55A", {40, 60}); // not on the fire net: its call is relayed
        add(w, 0, U_HQ, "UAZ-469, R-145 radio", {34, 60});
        int red = add(w, 1, U_INFANTRY, "33 men", {46, 60});
        w.units[tank].roe = ROE_HOLD; // the tank only spots
        const int t = first_fire(w, bty, 20);
        bool called = false;
        for (const auto &r : w.fire_requests)
            if (r.caller == tank && r.target == red) called = true;
        check(called || w.units[bty].last_target == red, "the tank in contact calls fire on the enemy it sees");
        std::printf("     first rounds after %d min (relayed call)\n", t);
        check(t > 0 && w.units[bty].last_target == red, "the battery in its pool takes the call and fires");
    }

    std::printf("Pools:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        add(w, 1, U_INFANTRY, "33 men", {46, 60});
        w.units[obs].roe = ROE_HOLD;
        w.set_fs_pool(obs, 2);
        check(first_fire(w, bty, 20) < 0, "guns in pool 1 do not take calls made into pool 2");
        w.set_fs_pool(bty, 2);
        check(first_fire(w, bty, 20) > 0, "moved into pool 2, the guns take them");
    }

    std::printf("Observed fire needs a spotter:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {42, 60}); // 12 km from the target, in range
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {50, 60});
        add(w, 0, U_HQ, "UAZ-469, R-145 radio", {44, 60}); // orders reach the guns by radio
        int red = add(w, 1, U_INFANTRY, "33 men", {66, 60}); // behind the wooded ridge at column 60
        w.units[obs].roe = ROE_HOLD;
        w.tick();
        std::string why;
        check(w.call_for_fire(obs, {66, 60}, &why) < 0, "a call on a place nobody can see is refused");
        std::printf("     (%s)\n", why.c_str());
        check(first_fire(w, bty, 20) < 0, "and the guns stay silent: nobody sees the enemy behind the ridge");
        // Blind fire: the player's direct order to the guns.
        const int id = w.order_blind_fire(bty, {66, 60}, &why);
        const FireRequest *r = w.fire_request(id);
        check(id > 0 && r && r->blind && r->gun == bty && r->not_before > w.time_min, "blind fire goes straight to the guns, through their command delay");
        if (r) std::printf("     the order reaches the guns in %lld min\n", (long long)(r->not_before - w.time_min));
        const int t = first_fire(w, bty, 30);
        std::printf("     blind fire: first rounds after %d min\n", t);
        check(t > 0 && w.units[bty].last_target == red, "the guns fire blind on the hex and hit what is there");
        (void)red;
    }

    std::printf("A spotter lost:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        int red = add(w, 1, U_INFANTRY, "33 men", {46, 60});
        w.units[obs].roe = ROE_HOLD;
        check(first_fire(w, bty, 20) > 0, "the battery fires on what the recon section sees");
        // The recon section is knocked out: nobody else sees the enemy.
        w.units[obs].alive = false;
        int last = -1;
        for (int m = 0; m < 15; ++m) {
            w.tick();
            if (w.units[bty].last_fired == w.time_min) last = m;
        }
        bool any = false;
        for (const auto &r : w.fire_requests)
            if (r.target == red) any = true;
        check(!any && last < 6, "without a spotter the mission ends within minutes");
    }

    std::printf("The player's call goes first; cycles; hold fire:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        int a = add(w, 1, U_INFANTRY, "33 men", {45, 60});
        int b = add(w, 1, U_INFANTRY, "33 men", {44, 57});
        w.units[obs].roe = ROE_HOLD;
        w.units[bty].roe = ROE_HOLD; // the guns take only the player's calls
        check(first_fire(w, bty, 15) < 0, "guns on hold fire do not take automatic calls");
        // Priority: the player takes over a unit's own call; now the guns on hold fire take it.
        int auto_id = -1;
        for (const auto &r : w.fire_requests)
            if (!r.player) auto_id = r.id;
        check(auto_id > 0 && w.prioritise_fire_request(auto_id) && w.fire_request(auto_id)->player, "Priority makes a unit's own call one of the player's");
        check(first_fire(w, bty, 15) > 0, "and the guns on hold fire take it");
        w.cancel_fire_request(auto_id);
        check(w.fire_request(auto_id) == nullptr, "Cancel drops it");
        w.units[bty].fs_mission = -1;
        for (int m = 0; m < 6; ++m) w.tick(); // the last cycle runs out
        std::string why;
        const int id = w.call_for_fire(obs, w.units[b].pos, &why);
        check(id > 0, "the player has the recon section call fire on the second platoon");
        const int t = first_fire(w, bty, 20);
        check(t > 0 && w.units[bty].last_target == b, "the guns take the player's call");
        (void)w.drain_events();
        int cycles = 1;
        bool ended = false;
        for (int m = 0; m < 40 && !ended; ++m) {
            w.tick();
            if (w.units[bty].last_fired == w.time_min) ++cycles;
            auto ev = w.drain_events();
            if (count(ev, "Fire mission on") > 0) ended = true;
        }
        std::printf("     %d fire cycles, then the mission ends\n", cycles);
        check(ended && cycles == FS_PLAYER_CYCLES && w.fire_request(id) == nullptr, "the mission ends after its cycles, reported");
        (void)a;
    }

    std::printf("No-fire areas:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        int red = add(w, 1, U_INFANTRY, "33 men", {46, 60});
        w.units[obs].roe = ROE_HOLD;
        Marking nfa;
        nfa.kind = MK_NFA;
        nfa.name = "NFA church";
        const Vec2 c = hex_center({47, 60}); // 500 m from the enemy: inside the 1 km circle
        nfa.xy = {(int)c.x, (int)c.y};
        check(w.add_marking(nfa) >= 0, "a no-fire area is a marking");
        check(w.in_no_fire_area(SIDE_PLAYER, {46, 60}) && !w.in_no_fire_area(SIDE_PLAYER, {42, 60}), "it covers 1 km around its point");
        check(first_fire(w, bty, 20) < 0, "the units do not call fire into it, and the guns stay silent");
        std::string why;
        check(w.call_for_fire(obs, {46, 60}, &why) < 0 && why.find("no-fire") != std::string::npos, "a call into it is refused");
        check(w.order_blind_fire(bty, {46, 60}, &why) < 0, "so is blind fire");
        w.remove_marking(0);
        check(first_fire(w, bty, 20) > 0 && w.units[bty].last_target == red, "with the area gone, the guns fire");
    }

    std::printf("Danger close:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        int tank = add(w, 0, U_TANK, "4x T-55A", {45, 60}); // next to the enemy
        int red = add(w, 1, U_INFANTRY, "33 men", {46, 60});
        w.units[obs].roe = w.units[tank].roe = ROE_HOLD;
        check(first_fire(w, bty, 20) < 0, "the units do not call fire on an enemy next to their own tanks");
        std::string why;
        check(w.call_for_fire(obs, {45, 60}, &why) < 0 && why.find("own troops") != std::string::npos, "a call on the tanks' own hex is refused");
        const int id = w.call_for_fire(obs, {46, 60}, &why);
        check(id > 0 && w.fire_request(id)->danger_close, "the player may call it, marked danger close");
        float supp = 0.0f;
        for (int m = 0; m < 20; ++m) {
            w.tick();
            supp = std::max(supp, w.units[tank].suppression);
        }
        std::printf("     own tanks suppressed up to %.0f, %d of 4 left\n", supp, w.units[tank].elements);
        check(supp > 10.0f && w.units[tank].elements >= 1, "the rounds suppress the own tanks next to the target (never the last vehicle lost)");
        (void)red;
    }

    std::printf("Fire plans on target reference points:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {46, 60}); // both targets within its 15 km
        add(w, 0, U_HQ, "UAZ-469, R-145 radio", {48, 60});
        int red = add(w, 1, U_INFANTRY, "33 men", {66, 60}); // behind the ridge: nobody sees it
        Marking trp;
        trp.kind = MK_TRP;
        trp.name = "TRP 01";
        const Vec2 c = hex_center({66, 60});
        trp.xy = {(int)c.x, (int)c.y};
        w.add_marking(trp);
        check(w.at_trp(SIDE_PLAYER, {66, 60}) && !w.at_trp(SIDE_PLAYER, {65, 60}), "the TRP marks its hex as a registered target");
        std::string why;
        const int plan = w.create_fire_plan("Plan A", 1, {{66, 60}, {70, 64}}, 2, -1, &why);
        check(plan > 0 && w.fire_plans.size() == 1, "a fire plan on call, two targets");
        for (int m = 0; m < 5; ++m) w.tick();
        check(w.units[bty].last_fired < 0, "on call: nothing happens until it is fired");
        check(w.fire_fire_plan(plan) == 2, "fired: two planned calls go into pool 1");
        bool planned = true;
        for (const auto &r : w.fire_requests) planned = planned && r.planned && r.player && r.caller < 0;
        check(planned, "they are the player's, from the plan, with no calling unit");
        const int t = first_fire(w, bty, 15);
        std::printf("     first rounds %d min after the plan is fired (registered: about 2 min to lay on)\n", t);
        check(t > 0 && t <= 4 && w.units[bty].last_target == red, "no spotter needed: the guns fire on the TRP, quickly, and hit what is there");
        int cycles = 1;
        for (int m = 0; m < 60; ++m) {
            w.tick();
            if (w.units[bty].last_fired == w.time_min) ++cycles;
        }
        check(w.fire_requests.empty() && cycles == 4, "two cycles on each target, then the plan's calls are done");
        // Timed: fires by itself at the minute set.
        const int timed = w.create_fire_plan("Plan B", 1, {{66, 60}}, 1, w.time_min + 20, &why);
        for (int m = 0; m < 19; ++m) w.tick();
        check(w.fire_requests.empty(), "a timed plan waits for its time");
        w.tick();
        w.tick();
        check(!w.fire_requests.empty(), "and calls its fire when the time comes");
        // A no-fire area over a target: that target is skipped.
        Marking nfa;
        nfa.kind = MK_NFA;
        nfa.name = "NFA";
        const Vec2 n = hex_center({70, 64});
        nfa.xy = {(int)n.x, (int)n.y};
        w.add_marking(nfa);
        w.fire_requests.clear();
        check(w.fire_fire_plan(plan) == 1, "a target inside a no-fire area is left out");
        check(w.delete_fire_plan(timed) && w.fire_plans.size() == 1, "a plan can be deleted");
        const std::vector<uint8_t> blob = w.save_state();
        World v = flat_world();
        std::string err;
        check(v.load_state(blob.data(), blob.size(), &err) && v.fire_plans.size() == 1 && v.fire_plans[0].name == "Plan A" &&
                  v.fire_plans[0].targets.size() == 2,
              "fire plans are saved");
    }

    std::printf("Save and load mid-mission:\n");
    {
        World w = flat_world();
        int bty = add(w, 0, U_ARTILLERY, "6x 2S1", {30, 60});
        int obs = add(w, 0, U_RECON, "2x BRDM-2", {40, 60});
        add(w, 1, U_INFANTRY, "33 men", {46, 60});
        add(w, 1, U_TANK, "3x T-72", {47, 62});
        w.units[obs].roe = ROE_HOLD;
        w.set_fs_pool(obs, 3);
        w.set_fs_pool(bty, 3);
        for (int i = 0; i < 12; ++i) w.tick();
        const std::vector<uint8_t> mid = w.save_state();
        const size_t n = w.fire_requests.size();
        for (int i = 0; i < 60; ++i) w.tick();
        const std::vector<uint8_t> a = w.save_state();
        World v = flat_world();
        std::string err;
        const bool ok = v.load_state(mid.data(), mid.size(), &err);
        check(ok && v.fire_requests.size() == n && n > 0 && v.units[bty].fs_pool == 3, "the calls and the pools are restored");
        for (int i = 0; i < 60; ++i) v.tick();
        check(ok && v.save_state() == a, "loading and playing on replays the fire exactly");
        std::vector<uint8_t> old = mid;
        old[7] = 'H';
        check(!v.load_state(old.data(), old.size(), &err), "a v17 save (no fire plans) is refused");
    }

    if (failures) std::printf("%d check(s) failed\n", failures);
    else std::printf("all passed\n");
    return failures ? 1 : 0;
}
