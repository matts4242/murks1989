# Builds the engine-independent Murks core and its headless benchmark.
# (The Godot extension itself is built with SCons; see README.md.)
#
#   cmake -B build -DCMAKE_BUILD_TYPE=Release
#   cmake --build build --config Release
#   build/core_bench 24 2        (Windows: build\Release\core_bench.exe 24 2)
cmake_minimum_required(VERSION 3.16)
project(murks_core CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(murks_core STATIC
    core/src/generator.cpp
    core/src/map.cpp
    core/src/pathfinder.cpp
    core/src/contours.cpp
    core/src/planning.cpp
    core/src/render_data.cpp
    core/src/sim.cpp
    core/src/civilians.cpp
    core/src/intel.cpp
    core/src/weather.cpp
)
target_include_directories(murks_core PUBLIC core/include)

add_executable(core_bench tests/core_bench.cpp)
target_link_libraries(core_bench PRIVATE murks_core)

# Checks the HQ-loss rules (acting commander, reduced resupply, save/load). build/hq_loss_test
add_executable(hq_loss_test tests/hq_loss_test.cpp)
target_link_libraries(hq_loss_test PRIVATE murks_core)

# Adds local roads (and optionally rail) to a map baked by tools/bake_region.py.
add_executable(finish_map tools/finish_map.cpp)
target_link_libraries(finish_map PRIVATE murks_core)

# Kill rates in a stand-up fight on flat open ground (per-hit weight calibration). build/attrition_test calibrate
add_executable(attrition_test tests/attrition_test.cpp)
target_link_libraries(attrition_test PRIVATE murks_core)

# Checks the Historical Values rules (fire cycles, zones, radio, displacement, deployment). build/rules_test
add_executable(rules_test tests/rules_test.cpp)
target_link_libraries(rules_test PRIVATE murks_core)

# Gun ranges by equipment and the fire support net. build/fire_support_test
add_executable(fire_support_test tests/fire_support_test.cpp)
target_link_libraries(fire_support_test PRIVATE murks_core)

# Mounted infantry: dismount, mount up, losses aboard, AI drill. build/dismount_test
add_executable(dismount_test tests/dismount_test.cpp)
target_link_libraries(dismount_test PRIVATE murks_core)

# Suppression: build-up, hold, decay, pinning, armour and cover. build/suppression_test
add_executable(suppression_test tests/suppression_test.cpp)
target_link_libraries(suppression_test PRIVATE murks_core)

# Team members on their own orders: detach on arrival, Rejoin team (MRK-22). build/team_detach_test
add_executable(team_detach_test tests/team_detach_test.cpp)
target_link_libraries(team_detach_test PRIVATE murks_core)
# Moving units in the order of battle: under another HQ, into a team, back to the company (MRK-36). build/oob_assign_test
add_executable(oob_assign_test tests/oob_assign_test.cpp)
target_link_libraries(oob_assign_test PRIVATE murks_core)
# Follow in formation: a platoon or team joins another unit's team (MRK-51). build/follow_test
add_executable(follow_test tests/follow_test.cpp)
target_link_libraries(follow_test PRIVATE murks_core)
# Field garages build tanks and mech vehicles (MRK-73). build/garage_test
add_executable(garage_test tests/garage_test.cpp)
target_link_libraries(garage_test PRIVATE murks_core)

# Checks the planning map against the rules (going, line of sight, tints). build/planning_test
add_executable(planning_test tests/planning_test.cpp)
target_link_libraries(planning_test PRIVATE murks_core)

# Holdings, militia and supply routes: capture, loyalty, levy, training, convoys, save/load. build/holdings_test
add_executable(holdings_test tests/holdings_test.cpp)
target_link_libraries(holdings_test PRIVATE murks_core)

# Waypoint routes: legs, halts, adjustments, pause and resume, save/load. build/route_test
add_executable(route_test tests/route_test.cpp)
target_link_libraries(route_test PRIVATE murks_core)

# Civilians: traffic, services, danger, congestion, collateral, save/load. build/civilians_test
add_executable(civilians_test tests/civilians_test.cpp)
target_link_libraries(civilians_test PRIVATE murks_core)

# Sandbox mode: placing, removing, start time, hostile AI off, no outcome, save/load. build/sandbox_test
add_executable(sandbox_test tests/sandbox_test.cpp)
target_link_libraries(sandbox_test PRIVATE murks_core)

# Slope in the movement rules (MRK-04). build/slope_test
add_executable(slope_test tests/slope_test.cpp)
target_link_libraries(slope_test PRIVATE murks_core)

# The three-way (1v1v1) scenario: third side, AI against AI, hunters, holdings, outcome, save/load. build/three_way_test
add_executable(three_way_test tests/three_way_test.cpp)
target_link_libraries(three_way_test PRIVATE murks_core)

# Replacements fill knocked-out squads at the trains (MRK-10). build/replacements_test
add_executable(replacements_test tests/replacements_test.cpp)
target_link_libraries(replacements_test PRIVATE murks_core)

# Wages (MRK-07): the men are paid from the cash at 06:00, an unpaid company loses morale. build/wages_test
add_executable(wages_test tests/wages_test.cpp)
target_link_libraries(wages_test PRIVATE murks_core)

# Reinforcements (MRK-07): lost vehicles come back by request in two to three days, save/load. build/reinforcements_test
add_executable(reinforcements_test tests/reinforcements_test.cpp)
target_link_libraries(reinforcements_test PRIVATE murks_core)

# Mixed ground (hedgerows, copses): going, cover, concealment, planning keys. build/mixed_terrain_test
add_executable(mixed_terrain_test tests/mixed_terrain_test.cpp)
target_link_libraries(mixed_terrain_test PRIVATE murks_core)

# Engineers: trained from militia, garages and depots, wrecking, save/load. build/engineers_test
add_executable(engineers_test tests/engineers_test.cpp)
target_link_libraries(engineers_test PRIVATE murks_core)
# The test scenario: HQ, tank, mech and engineers, no enemy, sandbox on, save/load. build/test_scenario_test
add_executable(test_scenario_test tests/test_scenario_test.cpp)
target_link_libraries(test_scenario_test PRIVATE murks_core)
# The war diary: opening and daily entries, notes, losses, the town, save/load. build/diary_test
add_executable(diary_test tests/diary_test.cpp)
target_link_libraries(diary_test PRIVATE murks_core)
# The seat of the company: billet, command post, company base. build/seat_test
add_executable(seat_test tests/seat_test.cpp)
target_link_libraries(seat_test PRIVATE murks_core)

# Weather: visibility, wet ground, ten days of weather, save/load. build/weather_test
add_executable(weather_test tests/weather_test.cpp)
target_link_libraries(weather_test PRIVATE murks_core)

# Fire support requests and pools: calls, spotters, blind fire, the player's calls first, save/load. build/fire_request_test
add_executable(fire_request_test tests/fire_request_test.cpp)
target_link_libraries(fire_request_test PRIVATE murks_core)

# Officers: temperament, stopping short, Insist, routing round fire, going to ground, experience, killed and replaced. build/officer_test
add_executable(officer_test tests/officer_test.cpp)
target_link_libraries(officer_test PRIVATE murks_core)

# Terrain intelligence (MRK-33): the general sheet, surveying by sight, routes on assumed ground and re-plans, save/load. build/intel_test
add_executable(intel_test tests/intel_test.cpp)
target_link_libraries(intel_test PRIVATE murks_core)

# Real-map 4-day scripted runs over several seeds (needs zlib). build/playtest game/data/poland_1989.murkz 4 active 1989 8
find_package(ZLIB)
if(ZLIB_FOUND)
    add_executable(playtest tests/playtest.cpp)
    target_link_libraries(playtest PRIVATE murks_core ZLIB::ZLIB)
    # Draws the map geometry to an image without Godot and times chunk builds (needs zlib).
    #   build/render_shot game/data/poland_1989.murkz shot.ppm 880 560 40
    #   build/render_shot game/data/poland_1989.murkz bench
    add_executable(render_shot tests/render_shot.cpp)
    # Marks mixed ground (hedgerows, copses) in a map baked before the bake did it: build/mark_mixed in.murkz out.murkz
    add_executable(mark_mixed tools/mark_mixed.cpp)
    target_link_libraries(mark_mixed PRIVATE murks_core ZLIB::ZLIB)
    target_link_libraries(render_shot PRIVATE murks_core ZLIB::ZLIB)
endif()
