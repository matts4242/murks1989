extends Node2D
## Murks 1989 proof of concept: one continuous 500 m hex map, one clock.
## All simulation lives in the C++ core (MurksWorld); this script handles the
## camera, input, time controls and wiring the views together.

const SEED := 1989
const CHUNKS := Vector2i(24, 22)          # 1536 x 1408 hexes, ~770 x 610 km
const HOSTILE_GROUPS := 24                # patrolling bands; raise to stress-test
const MAP_FILE := "res://data/poland_1989.murkz"  # baked real map; procedural map if missing
const SPEEDS := [0.0, 1.0, 5.0, 30.0, 120.0, -1.0]  # game minutes per real second, -1 = max
const CONTACT_CAP := 2                    # max speed index while units are in contact
const SAVE_FILE := "user://quicksave.murks-save"
const ZOOM_MIN := 0.0012
const ZOOM_MAX := 0.25
const SLOT_OFFSETS := [Vector2i(0, 0), Vector2i(2, 0), Vector2i(-2, 0), Vector2i(1, 2), Vector2i(-1, 2),
	Vector2i(1, -2), Vector2i(-1, -2), Vector2i(4, 0), Vector2i(-4, 0), Vector2i(0, 4), Vector2i(0, -4)]

var world: MurksWorld
var camera: Camera2D
var map_view: MapView
var tools: MapTools                # ruler, profile, km grid, markings (MRK-26)
var map_info: Dictionary = {}      # world.get_map_info()
var overlay: Overlay
var hud: Hud
var night_tint: CanvasModulate

var ready_to_play := false
var speed_index := 0
var last_speed := 1
var tick_acc := 0.0
var auto_pause := true
var wego := false
var next_pulse := -1
var show_los := false
var show_zones := false
var group_companies := true
var move_mode := -1                # armed right-click order: -1 none (right-click opens the order menu), 0 hasty, 1 road march, 2 deliberate, 3 assault
const MODE_NAMES := ["Move", "Road march", "Deliberate move", "Assault"]
const MAX_WAYPOINTS := 16

# Route plotting (MRK-20): Shift+right-click adds a waypoint for the selected unit or team;
# Enter sends the whole route as one order, Backspace removes the last waypoint, Esc drops the plan.
var route_draft: Array = []   # [{hex: Vector2i, mode: int, halt: int, shape: int}]
var route_unit := -1          # who the plan is for (a team's leader for a team)
var route_team := -1          # the team, when the plan is for a team
var route_preview := {}       # {hex, path, minutes}: from the last waypoint to the cursor
static var skip_title := false     # New game from the menus: reload straight into play, past the title screen
static var sandbox_mode := false   # Sandbox (MRK-31): New game from its pause menu starts a fresh sandbox
static var scenario_kind := 0      # 0 the contract, 1 the three-way (1v1v1), 2 the test scenario; New game keeps it
var sbx_side := 0                  # sandbox Place tool: 0 own, 1 hostile
var sbx_kind := 0                  # World::SandboxKind
var sbx_tool := ""                 # "", "place" or "delete": what a left-click on the map does
var menu_world_pos := Vector2.ZERO # where the right-click order menu was opened (world units)
var resume_speed := 0              # speed to go back to when the pause menu closes
var briefing_text := ""
var formation_names := {}          # formation id -> name (own companies)
var selected: Array[int] = []
var snapshot := PackedFloat32Array()
var civ_snapshot := PackedFloat32Array() # civilians the player sees (MRK-34), MurksWorld.CIV_STRIDE floats each
var show_civilians := true
const CIV_STRIDE := 8
var stride := 10
var los_hexes := PackedVector2Array()
# Planning map (MRK-25): the mode shown, and for line of sight the point and eye height.
var plan_mode := 0
var sight_from := Vector2i(-1, -1)
var sight_eye_index := 1           # into hud.PLAN_EYES: 3 m, as the rules
var sight_view := {}               # MurksWorld.get_viewshed
var influence_view := {}           # MurksWorld.get_influence_view (test scenario)
var influence_built_at := -1       # game minute it was built
var los_for := -1
var los_time := -1
var pings: Array = []
# Counter display (ported from the Forward Defense engine): counters glide between hex
# centres when the simulation moves them, then sit in their hex; fire and losses show as
# short tracers, shell bursts and explosions; destroyed units leave a wreck mark.
const GLIDE_MS := 260.0
var disp := PackedVector2Array()   # display position per snapshot row (world units)
var disp_row := {}                 # unit id -> snapshot row
var glide := {}                    # unit id -> [from, to, start msec]
var fx: Array = []                 # {k: "shot"/"arty"/"incoming"/"boom", a, b, t0, side, puffs}
var wrecks: Array = []             # {pos, side}
var fire_seen := {}                # shooter id -> last shot minute already shown
var targeted_seen := {}            # own unit id -> last "fired at" minute already shown
var short_names := {}              # own unit id -> short counter label
var groups_cache: Array = []       # own teams: {id, name, color, leader, units, shape, spacing, zone_hexes}
var show_supply := false           # supply overlay (F3): routes and convoys
var holdings: Array = []           # world.get_holdings(), refreshed with the HUD
var routes: Array = []             # world.get_supply_routes(), refreshed with the HUD
var fire_requests: Array = []      # world.get_fire_requests(): the company's calls for fire, refreshed with the HUD
var selected_holding := -1         # holding shown in the panel (clears the unit selection)
var show_cmd := false              # direct command overlay: every unit linked to its commander, zones, outlines
var show_fs := false               # fire support overlay: the fire net, range rings, fire missions, outlines
var show_oob := true               # order of battle panel (F11)
var oob_rows: Array = []           # world.get_oob(), refreshed with the HUD
var oob_children := {}             # unit id -> ids that answer to it (chain of command; squads under their vehicles)
var oob_under := {}                # unit id -> true: under a selected commander (blue on the map and in the panel)
const SF_GROUP := 20
const SF_ROLE := 21
var event_log: Array = []
var dragging := false
var drag_moved := false
var drag_start := Vector2.ZERO
var hud_timer := 0.0
var script_ms := 0.0               # smoothed GDScript cost per frame (incl. clock advance)
var last_contact_pause := -100000  # game minute of the last contact auto-pause
var gen_info := {}
var autotest_dir := ""
var hostile_groups := HOSTILE_GROUPS
var force_procedural := false
var outcome_shown := 0             # outcome already announced with the end screen (0 none)
var uitest := false                # --uitest: scripted check of the menus, then quit
var views_dir := ""                # --views=<dir>: render a fixed set of map views, then quit


func _ready() -> void:
	for a in OS.get_cmdline_user_args():
		if a.begins_with("--autotest="):
			autotest_dir = a.substr(11)
		elif a.begins_with("--groups="):
			hostile_groups = a.substr(9).to_int()
		elif a == "--procedural":
			force_procedural = true
		elif a == "--uitest":
			uitest = true
		elif a.begins_with("--views="):
			views_dir = a.substr(8)
		elif a == "--three-way":
			scenario_kind = 1
		elif a == "--test-scenario":
			scenario_kind = 2  # straight into it, sandbox tools on (with --autotest=: its screenshots)
			skip_title = true
			sandbox_mode = true

	camera = Camera2D.new()
	add_child(camera)
	camera.make_current()
	night_tint = CanvasModulate.new()
	night_tint.color = Color.WHITE
	add_child(night_tint)
	map_view = MapView.new()
	add_child(map_view)

	var overlay_layer := CanvasLayer.new()
	overlay_layer.layer = 1
	add_child(overlay_layer)
	tools = MapTools.new()           # under the counters
	tools.main = self
	overlay_layer.add_child(tools)
	overlay = Overlay.new()
	overlay.main = self
	overlay_layer.add_child(overlay)

	var hud_layer := CanvasLayer.new()
	hud_layer.layer = 2
	add_child(hud_layer)
	hud = Hud.new()
	hud.main = self
	hud_layer.add_child(hud)
	hud.speed_pressed.connect(_on_speed_button)
	hud.toggle_pressed.connect(_on_toggle)
	hud.hold_pressed.connect(_order_hold)
	hud.command.connect(_on_command)
	hud.menu_action.connect(_on_menu_action)
	hud.end_choice.connect(_on_end_choice)
	hud.save_path = SAVE_FILE
	hud.event_clicked.connect(func(p: Vector2) -> void: camera.position = p)
	hud.oob_pick.connect(_on_oob_pick)
	hud.fscc_action.connect(_on_fscc_action)
	hud.plan_create.connect(_on_plan_create)
	hud.oob_drop.connect(_on_oob_drop)

	# Let the loading text draw before the heavy work starts.
	await get_tree().process_frame
	await get_tree().process_frame
	if not ClassDB.class_exists("MurksWorld"):
		hud.loading.text = "The C++ extension did not load.\nBuild it (see README) or check game/bin/ for the library."
		return
	_start_world()


func _start_world() -> void:
	var t0 := Time.get_ticks_msec()
	world = MurksWorld.new()
	gen_info = {}
	if not force_procedural and FileAccess.file_exists(MAP_FILE):
		gen_info = _load_baked_map(MAP_FILE)
	if not gen_info.get("ok", false):
		gen_info = world.generate(SEED, CHUNKS.x, CHUNKS.y)
	world.setup_scenario(hostile_groups, scenario_kind)
	stride = world.get_unit_stride()
	map_view.setup(world)
	overlay.set_towns(world.get_settlements(0))
	var info: Dictionary = world.get_map_info()
	map_info = info
	tools.refresh_marks()
	print("Murks: map '%s' %d x %d hexes (%.1f MB), %d towns; startup %d ms" % [info["name"], int(info["cols"]),
		int(info["rows"]), float(gen_info["memory_mb"]), int(info["settlements"]), Time.get_ticks_msec() - t0])

	var hq: Dictionary = world.get_unit_info(0)
	camera.position = world.hex_to_world(hq["hex"])
	camera.zoom = Vector2.ONE * 0.045
	selected = [0]
	hud.loading.visible = false
	hud.set_toggle("Grid", map_view.show_grid)
	hud.set_toggle("Detail", map_view.show_detail)
	hud.set_toggle("Edges", map_view.natural_edges)
	hud.set_toggle("Steps", map_view.show_steps)
	hud.set_toggle("Tint", map_view.show_tint)
	hud.set_toggle("Vehicles", overlay.show_vehicles)
	hud.set_toggle("Civilians", show_civilians)
	hud.set_toggle("Topo", map_view.show_topo)
	hud.set_toggle("KmGrid", tools.show_km_grid)
	_show_plan_panel()   # fills the Tools > Planning map list
	hud.set_toggle("Auto-pause", auto_pause)
	hud.set_toggle("Group", group_companies)
	hud.set_oob_visible(show_oob)
	_refresh_oob()
	set_speed(0)
	var obj: Dictionary = world.get_objectives()
	if obj.get("test", false):
		briefing_text = ("Test scenario. Company Murks is at %s with its HQ, a tank platoon, a mech platoon and an engineer platoon. " +
			"Build a sphere of influence: every hour you score a point for each km² your units have been on in the last day, " +
			"or had in sight in the last 12 hours (recon sees farthest), and round the places you hold: towns by their loyalty, " +
			"depots and garages your engineers build (Tools > Planning map > Sphere of influence shows it). " +
			"There is no enemy on the map and no victory or defeat: place hostiles, or anything else, with the sandbox tools.") % obj.get("home", _home_name())
	elif obj.get("three_way", false):
		briefing_text = ("Three-way. Company Murks is billeted at %s. The %s is coming from the east and %s from %s, " +
			"and they are at war with each other as much as with you.\nOutlast them both, and guard the HQ: without it " +
			"orders crawl and supplies slow to half.") % [obj.get("home", _home_name()), obj.get("enemy_name", "enemy"),
			obj.get("rival_name", "the rival"), obj.get("rival_from", "the south")]
	else:
		briefing_text = "Company Murks is billeted at %s. The %s is coming for you from the east.\nBreak it before it breaks you, and guard the HQ: without it orders crawl and supplies slow to half." % [
			obj.get("home", _home_name()), obj.get("enemy_name", "enemy")]
	_poll_events()
	ready_to_play = true
	if views_dir != "":
		_run_views()
	elif autotest_dir != "" and scenario_kind == 1:
		_run_three_way_shots()
	elif autotest_dir != "" and scenario_kind == 2:
		_run_test_scenario_shots()
	elif autotest_dir != "":
		_run_autotest()
	elif uitest:
		hud.show_title(_title_briefing())
		_run_uitest()
	elif skip_title:
		skip_title = false
		if sandbox_mode:
			_begin_sandbox()
		else:
			_begin_campaign()
	else:
		hud.show_title(_title_briefing())


func _title_briefing() -> String:
	var obj: Dictionary = world.get_objectives()
	return ("[b]The contract[/b]\nCompany Murks is billeted at [color=#ffd98a]%s[/color], 14 April 1989. The [color=#ff9a80]%s[/color] is coming " +
		"for you from the east. Break it: none of its %d fighting platoons left at 30%% strength or more. Keep three of " +
		"your own platoons fighting, and guard the HQ: without it orders crawl and supplies slow to half.") % [
		obj.get("home", _home_name()), obj.get("enemy_name", "enemy"), int(obj.get("enemy_start", 6))]


## Leaves the title screen: the clock is still paused; the briefing says how to start.
func _begin_campaign() -> void:
	hud.hide_title()
	hud.show_banner(briefing_text + "\nSelect a unit and right-click the map for orders. Space starts the clock; Esc opens the menu; F1 shows all controls.", 12.0)


## Sandbox (MRK-31): the same map and scenario, no victory or defeat, with the sandbox panel.
func _begin_sandbox() -> void:
	sandbox_mode = true
	world.set_sandbox(true)
	world.set_reveal_hostiles(true)
	hud.hide_title()
	_refresh_sandbox_panel()
	_check_outcome()
	hud.show_banner((briefing_text + "\n" if world.get_scenario() == 2 else "") +
		"Sandbox: no victory or defeat. Ins places a unit (pick side and type in the panel), Del deletes the selection, " +
		"Shift+Del arms click-to-delete. Set the start time before the clock moves; Space starts it.", 12.0 if world.get_scenario() == 2 else 10.0)


func _refresh_sandbox_panel() -> void:
	if world == null:
		return
	var on: bool = world.is_sandbox()
	if not on:
		sbx_tool = ""
		hud.show_sandbox({"visible": false})
		return
	var t := int(world.get_objectives()["time_minutes"])
	hud.show_sandbox({"visible": true, "side": sbx_side, "kind": sbx_kind, "tool": sbx_tool,
		"day": 14 + t / 1440, "hour": (t % 1440) / 60, "clock_started": world.is_clock_started(),
		"hostile_ai": world.get_hostile_ai(), "reveal": world.get_reveal_hostiles(),
		"terrain": world.get_reveal_terrain()})


func _sandbox_set_tool(tool: String) -> void:
	if not world.is_sandbox():
		return
	sbx_tool = "" if sbx_tool == tool else tool
	if sbx_tool == "place":
		var what: String = String(hud.SBX_CIV_KINDS[sbx_kind][0]).to_lower() if sbx_side == 2 else String(hud.SBX_KINDS[sbx_kind][0]).to_lower()
		hud.show_toast("Place: left-click the map for a %s %s. Ins or Esc ends it." % [
			["own", "hostile", "civilian"][sbx_side], what], 3.0)
	elif sbx_tool == "delete":
		hud.show_toast("Click-delete: left-click a unit to take it off the map. Shift+Del or Esc ends it.", 3.0)
	_refresh_sandbox_panel()


## A left-click with a sandbox tool armed.
func _sandbox_click(screen_pos: Vector2) -> void:
	if sbx_tool == "place":
		var hex: Vector2i = world.world_to_hex(_screen_to_world(screen_pos))
		if sbx_side == 2:
			if world.sandbox_place_civilian(sbx_kind, hex) < 0:
				hud.show_toast("No civilian placed there (no land or town near the click).", 3.0)
			_after_sandbox_change()
			return
		var id: int = world.sandbox_place(sbx_side, sbx_kind, hex)
		if id < 0:
			hud.show_toast("Nothing placed there (no free land near the click%s)." % (
				", and hostile supply columns and engineers are not modelled" if sbx_side == 1 and sbx_kind >= 6 else ""), 3.0)
		else:
			if sbx_side == 0:
				selected = [id]
		_after_sandbox_change()
	elif sbx_tool == "delete":
		var civ := civilian_at(_screen_to_world(screen_pos))
		if civ >= 0:
			if world.sandbox_remove_civilian(civ):
				hud.show_toast("Deleted a civilian %s." % world.get_civilian_info(civ).get("name", "vehicle"), 2.5)
			_after_sandbox_change()
			return
		var keep := selected.duplicate()
		_click_select(screen_pos, false)
		var hit := selected.duplicate()
		selected = keep
		if hit.size() == 1:
			_sandbox_remove([hit[0]])
		else:
			hud.show_toast("Click on a single unit to delete it.", 2.5)


func _sandbox_remove(ids: Array) -> void:
	if not world.is_sandbox() or ids.is_empty():
		return
	var n := 0
	for id in ids:
		if world.sandbox_remove(int(id)):
			n += 1
			selected.erase(int(id))
	hud.show_toast("Deleted %d unit%s." % [n, "" if n == 1 else "s"] if n > 0 else "Nothing to delete.", 2.5)
	_after_sandbox_change()


func _after_sandbox_change() -> void:
	overlay._veh_cache.clear()
	_refresh_snapshot()
	groups_cache = world.get_groups()
	_prune_selection()
	_poll_events()
	_refresh_oob()
	_refresh_selection_panel()
	_refresh_sandbox_panel()


## Baked maps are a MURKSMAP file compressed with zlib: "MURKSZ01", u64 raw size, data.
func _load_baked_map(path: String) -> Dictionary:
	var data := FileAccess.get_file_as_bytes(path)
	if data.size() < 16 or data.slice(0, 8).get_string_from_ascii() != "MURKSZ01":
		push_warning("Not a Murks map: " + path)
		return {}
	var raw_size := data.decode_u64(8)
	var raw := data.slice(16).decompress(raw_size, FileAccess.COMPRESSION_DEFLATE)
	if raw.size() != raw_size:
		push_warning("Could not decompress " + path)
		return {}
	var result: Dictionary = world.load_map_bytes(raw)
	if not result.get("ok", false):
		push_warning("Invalid map data in " + path)
	else:
		_load_contours(path.get_basename() + ".murkc")
	return result


## Contour lines for the topographic mode: same container as the map, baked beside it by
## tools/bake_contours.py. Optional; without it the mode is simply not available.
func _load_contours(path: String) -> void:
	if not FileAccess.file_exists(path):
		return
	var data := FileAccess.get_file_as_bytes(path)
	if data.size() < 16 or data.slice(0, 8).get_string_from_ascii() != "MURKSZ01":
		push_warning("Not a Murks contour file: " + path)
		return
	var raw_size := data.decode_u64(8)
	var raw := data.slice(16).decompress(raw_size, FileAccess.COMPRESSION_DEFLATE)
	if raw.size() != raw_size or not world.load_contour_bytes(raw):
		push_warning("Could not read relief data from " + path)


func _home_name() -> String:
	var info: Dictionary = world.get_unit_info(0)
	return String(info.get("location", "")).trim_prefix("in ")


# --- Main loop -------------------------------------------------------------------------

func _process(delta: float) -> void:
	if not ready_to_play:
		return
	var _t_start := Time.get_ticks_usec()
	if not hud.is_modal():
		_keyboard_pan(delta)
	map_view.refresh_plan_knowledge() # MRK-33: the planning tints follow what the company knows

	var eff := effective_speed()
	if eff > 0:
		var rate: float = SPEEDS[eff]
		if rate < 0:
			# Max speed: run in short slices so the contact cap takes over as soon as fighting starts.
			var t_end := Time.get_ticks_usec() + 14000
			while Time.get_ticks_usec() < t_end:
				var done := world.advance(30, (t_end - Time.get_ticks_usec()) / 1000.0)
				if done < 30 or world.player_in_contact():
					break
			tick_acc = 0.0
		else:
			tick_acc += delta * rate
			var n := int(tick_acc)
			if n > 0:
				tick_acc -= n
				var done := world.advance(n, 25.0)
				if done < n:
					tick_acc = 0.0
		_check_wego()
	_poll_events()

	_refresh_snapshot()
	if plan_mode == MapView.PLAN_INFLUENCE and int(world.get_time_minutes()) / 15 != influence_built_at / 15:
		_update_influence_view()
	groups_cache = world.get_groups()
	_detect_fire_effects()
	_prune_selection()
	_update_oob_under()
	_update_los()
	night_tint.color = _sky_tint()
	map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
	overlay.queue_redraw()
	tools.queue_redraw()

	hud_timer -= delta
	if hud_timer <= 0.0:
		hud_timer = 0.1
		var stats: Dictionary = world.get_stats()
		holdings = world.get_holdings()
		routes = world.get_supply_routes()
		fire_requests = world.get_fire_requests()
		_refresh_fscc()
		hud.refresh(world.get_time_string(), world.is_night(), stats, Engine.get_frames_per_second(),
			"script %.1f ms · chunks %d" % [script_ms, map_view.chunks.size()])
		_refresh_situation()
		if hud.diary_panel.visible and world.get_diary_count() != hud.diary_count:
			hud.set_diary(world.get_diary())   # a new entry while the diary is open
		hud.set_speed(speed_index, eff != speed_index)
		_refresh_selection_panel()
		_refresh_oob()
		_check_outcome()
		if sandbox_mode:
			_refresh_sandbox_panel()
	script_ms = script_ms * 0.9 + 0.1 * ((Time.get_ticks_usec() - _t_start) / 1000.0 + overlay.draw_ms)


func _refresh_selection_panel() -> void:
	if selected.is_empty():
		hud.show_unit({}, 0)
		if selected_holding >= 0:
			var hd: Dictionary = world.get_holding(selected_holding)
			if hd.is_empty():
				selected_holding = -1
			else:
				hud.show_holding(hd, routes, _own_holdings())
		else:
			hud.hide_holding()
		return
	hud.hide_holding()
	var first: Dictionary = world.get_unit_info(selected[0])
	_update_orders_state()
	if selected.size() == 1 or int(first.get("side", 1)) != 0:
		hud.show_unit(first, selected.size())
		return
	var infos: Array = []
	for id in selected:
		var info: Dictionary = world.get_unit_info(id)
		if not info.is_empty() and info["alive"] and int(info["side"]) == 0:
			infos.append(info)
	# Is the selection exactly one whole team?
	var tg := int(first.get("group_id", -1))
	if tg >= 0:
		var team := _team(tg)
		if not team.is_empty() and (team["units"] as PackedInt32Array).size() == infos.size():
			var all_in := true
			for info in infos:
				if int(info.get("group_id", -1)) != tg:
					all_in = false
			if all_in:
				var ordered: Array = []
				for info in infos:
					if int(info["id"]) == int(team["leader"]):
						ordered.push_front(info)
					else:
						ordered.append(info)
				hud.show_group(ordered, String(team["name"]))
				return
	# Is the selection exactly one whole company?
	var fid := int(first["formation_id"])
	var whole := true
	for info in infos:
		if int(info["formation_id"]) != fid:
			whole = false
	if whole:
		var members := 0
		for i in snapshot.size() / stride:
			if int(snapshot[i * stride + 10]) == fid:
				members += 1
		whole = members == infos.size()
	hud.show_group(infos, String(first["formation"]) if whole else "")


## Shows the armed move mode and the selection's fire / break-contact settings in the panel.
func _update_orders_state() -> void:
	var roe := -2
	var brk := -2
	var pending := false
	var lo := 1 << 30
	var hi := 0
	for id in _own_selected():
		var info: Dictionary = world.get_unit_info(id)
		var sp: bool = info.get("stance_pending", false)
		pending = pending or sp
		var r := int(info["pending_roe"]) if sp else int(info["roe"])
		var b := int(info["pending_break_contact"]) if sp else int(info["break_contact"])
		roe = r if roe == -2 or roe == r else -1
		brk = b if brk == -2 or brk == b else -1
		lo = mini(lo, int(info["command_delay"]))
		hi = maxi(hi, int(info["command_delay"]))
	if roe == -2:
		hud.set_has_own(false)
		hud.set_team_state(false, false, -1, -1)
		return
	var teams := _selected_teams()
	var shape := -1
	var spacing := -1
	for gid in teams:
		var tm := _team(gid)
		if tm.is_empty():
			continue
		shape = int(tm["shape"]) if shape == -1 or shape == int(tm["shape"]) else -2
		spacing = int(tm["spacing"]) if spacing == -1 or spacing == int(tm["spacing"]) else -2
	var team_name := String(_team(teams[0]).get("name", "")) if teams.size() == 1 else ""
	hud.set_team_state(not teams.is_empty(), _own_selected().size() >= 2, shape, spacing, team_name)
	var can_dis := false
	var can_mnt := false
	var detached := false
	var can_reinforce := false
	var can_build := false
	var build_here := false
	var build_why := ""
	for id in _own_selected():
		var mi: Dictionary = world.get_unit_info(id)
		can_dis = can_dis or bool(mi.get("can_dismount", false))
		can_mnt = can_mnt or bool(mi.get("can_mount", false))
		detached = detached or String(mi.get("group_role", "")) == "detached"
		can_reinforce = can_reinforce or int(mi.get("vehicles_short", 0)) > 0
		if mi.get("engineer", false) and not mi.has("build_kind"):
			can_build = true
			var why := String(mi.get("build_why", ""))
			if why == "":
				build_here = true
			elif build_why == "":
				build_why = why
	hud.set_reinforce_state(can_reinforce)
	var fs_pool := 0
	var has_guns := false
	var has_callers := false
	for id in _own_selected():
		var fi: Dictionary = world.get_unit_info(id)
		var pl := int(fi.get("fs_pool", 1))
		fs_pool = pl if fs_pool == 0 else (fs_pool if fs_pool == pl else -1)
		if int(fi.get("type", -1)) == 5: # U_ARTILLERY
			has_guns = true
		else:
			has_callers = true
	hud.set_fs_state(fs_pool, has_guns, has_callers)
	hud.set_build_state(can_build, "" if build_here else build_why)
	hud.set_mount_state(can_dis, can_mnt)
	hud.set_rejoin_state(detached)
	var so := -2
	for id in _own_selected():
		var inf: Dictionary = world.get_unit_info(id)
		var v := int(inf.get("pending_standoff", inf.get("standoff_setting", 255))) if inf.get("standoff_pending", false) else int(inf.get("standoff_setting", 255))
		so = v if so == -2 or so == v else -1
	hud.set_standoff_state(so, world.get_default_standoff())
	hud.set_orders_state(move_mode, roe, brk, pending, ("%d min" % lo) if lo == hi else ("%d-%d min" % [lo, hi]))


func effective_speed() -> int:
	if world == null:
		return 0
	if speed_index > CONTACT_CAP and world.player_in_contact():
		return CONTACT_CAP
	return speed_index


func _on_speed_button(index: int) -> void:
	if index == 0 and speed_index == 0:
		set_speed(last_speed) # the Pause button doubles as resume
	else:
		set_speed(index)


func set_speed(index: int) -> void:
	if world == null:
		return
	speed_index = clampi(index, 0, SPEEDS.size() - 1)
	if speed_index > 0:
		last_speed = speed_index
		if wego:
			next_pulse = world.get_time_minutes() + maxi(1, world.estimate_command_delay(0))
	tick_acc = 0.0
	hud.set_speed(speed_index, effective_speed() != speed_index)


func pause(reason: String) -> void:
	if speed_index == 0:
		return
	speed_index = 0
	hud.set_speed(0, false)
	if reason != "":
		hud.show_banner("Paused: " + reason)


func _check_wego() -> void:
	if not wego or speed_index == 0:
		return
	var now := world.get_time_minutes()
	if next_pulse < 0:
		next_pulse = now + maxi(1, world.estimate_command_delay(0))
	elif now >= next_pulse:
		next_pulse = now + maxi(1, world.estimate_command_delay(0))
		pause("WeGo pulse — the HQ can issue new orders.")


func _poll_events() -> void:
	var events: Array = world.poll_events()
	if events.is_empty():
		return
	var pause_reason := ""
	for e in events:
		# Order acknowledgements are visible on the map already; keep the log for news.
		if e["kind"] != "order":
			event_log.push_front(e)
		if e["kind"] == "destroyed" and e.has("pos"):
			var dead: Dictionary = world.get_unit_info(int(e["unit"]))
			var dside := int(dead.get("side", 1))
			wrecks.append({"pos": e["pos"], "side": dside})
			fx.append({"k": "boom", "a": e["pos"], "b": e["pos"], "t0": Time.get_ticks_msec(), "side": dside})
			if wrecks.size() > 300:
				wrecks.pop_front()
		if e.has("pos"):
			var col := Color(1, 0.5, 0.3)
			if e["kind"] == "order" or e["kind"] == "arrived": col = Color(0.6, 0.85, 1.0)
			pings.append({"pos": e["pos"], "t": Time.get_ticks_msec(), "color": col})
		if e["pause"] and pause_reason == "":
			# Contacts arrive in bursts during a fight: pause for the first, not every one.
			var is_contact: bool = e["kind"] == "contact" or e["kind"] == "under_fire"
			if not is_contact or int(e["time"]) - last_contact_pause >= 20:
				pause_reason = e["text"]
				if is_contact:
					last_contact_pause = int(e["time"])
	while event_log.size() > 60:
		event_log.pop_back()
	hud.set_events(event_log)
	if pings.size() > 40:
		pings = pings.slice(pings.size() - 40)
	if auto_pause and pause_reason != "":
		pause(pause_reason)


func _prune_selection() -> void:
	if selected.is_empty():
		return
	var alive := {}
	for i in snapshot.size() / stride:
		alive[int(snapshot[i * stride])] = true
	var keep: Array[int] = []
	for id in selected:
		if alive.has(id):
			keep.append(id)
	selected = keep


func _update_los() -> void:
	if not show_los or selected.is_empty():
		los_hexes = PackedVector2Array()
		los_for = -1
		return
	var id: int = selected[0]
	var now := world.get_time_minutes()
	if id != los_for or now - los_time >= 2:
		los_hexes = world.get_visible_hexes(id)
		los_for = id
		los_time = now


func unit_position(id: int) -> Vector2:
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride]) == id:
			return Vector2(snapshot[i * stride + 3], snapshot[i * stride + 4])
	return Vector2.ZERO


# --- Input ---------------------------------------------------------------------------

func _unhandled_input(event: InputEvent) -> void:
	if not ready_to_play:
		return
	if hud.is_modal():
		# Title screen or pause menu: only Esc and the help keys get through.
		if event is InputEventKey and event.pressed and not event.echo:
			var k := (event as InputEventKey).keycode
			if k in [KEY_ESCAPE, KEY_F1, KEY_F2, KEY_F4]:
				_on_key(k)
		return
	if tools.handle_input(event):
		return
	if event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_zoom_at(mb.position, 1.15)
		elif mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_zoom_at(mb.position, 1.0 / 1.15)
		elif mb.button_index == MOUSE_BUTTON_LEFT and mb.pressed and mb.double_click and sbx_tool == "":
			# Double-click a unit: select its team, or its whole company if it has none.
			_click_select(mb.position, false)
			if selected.size() == 1 and not _select_team_of(selected[0]):
				_select_company_of(selected[0])
			dragging = false
		elif mb.button_index == MOUSE_BUTTON_LEFT or mb.button_index == MOUSE_BUTTON_MIDDLE:
			if mb.pressed:
				dragging = true
				drag_moved = false
				drag_start = mb.position
			else:
				if mb.button_index == MOUSE_BUTTON_LEFT and not drag_moved:
					if sbx_tool != "":
						_sandbox_click(mb.position)
					else:
						_click_select(mb.position, mb.shift_pressed)
				dragging = false
		elif mb.button_index == MOUSE_BUTTON_RIGHT and mb.pressed:
			# Shift+right-click plots a waypoint; an armed order (F/Q/E/R or the panel) goes at
			# once; otherwise the order menu opens.
			if mb.shift_pressed and not _own_selected().is_empty():
				_add_waypoint(_screen_to_world(mb.position))
			elif mb.ctrl_pressed and not _own_selected().is_empty():
				# Ctrl+right-click: the armed move (or a hasty move), insisted on.
				_order_move_to(_screen_to_world(mb.position))
				_insist_selected()
			elif move_mode >= 0 and not _own_selected().is_empty():
				_order_move_to(_screen_to_world(mb.position))
			else:
				_open_order_menu(mb.position)
	elif event is InputEventMouseMotion:
		var mm := event as InputEventMouseMotion
		if dragging:
			if (mm.position - drag_start).length() > 4.0:
				drag_moved = true
			if drag_moved:
				camera.position -= mm.relative / camera.zoom.x
		_update_status()
		_update_route_preview()
	elif event is InputEventKey and event.pressed and not event.echo:
		var ke := event as InputEventKey
		if ke.shift_pressed and ke.keycode == KEY_D:
			hud.toggle_diary(world.get_diary())   # the war diary
			return
		if ke.shift_pressed and tools.shift_key(ke.keycode):
			return
		if ke.shift_pressed and ke.keycode == KEY_DELETE:
			_sandbox_set_tool("delete")
			return
		_on_key(ke.keycode)


func _on_key(key: Key) -> void:
	match key:
		KEY_SPACE: set_speed(0 if speed_index > 0 else last_speed)
		KEY_1: set_speed(1)
		KEY_2: set_speed(2)
		KEY_3: set_speed(3)
		KEY_4: set_speed(4)
		KEY_5: set_speed(5)
		KEY_PERIOD: _step_15()
		KEY_H: _order_hold()
		KEY_G: _on_toggle("Grid")
		KEY_V: _on_toggle("Sight")
		KEY_Z: _on_toggle("Zones")
		KEY_P: _on_toggle("WeGo")
		KEY_U: _on_toggle("Auto-pause")
		KEY_TAB: _select_next()
		KEY_K: _on_command("select_company")
		KEY_O: _on_toggle("Group")
		KEY_T: _on_toggle("Direct command")
		KEY_I: _on_toggle("Fire support")
		KEY_J:
			_on_command("team_disband" if Input.is_key_pressed(KEY_SHIFT) else "team_form")
		KEY_L:
			_on_command("rejoin" if Input.is_key_pressed(KEY_SHIFT) else "team_select")
		KEY_F: _on_command("mode_0")
		KEY_Q: _on_command("mode_1")
		KEY_E: _on_command("mode_2")
		KEY_R: _on_command("mode_3")
		KEY_B: _on_command("fall_back")
		KEY_Y: _on_command("regroup")
		KEY_N: _on_command("rest")
		KEY_COMMA: _on_command("mount_toggle")
		KEY_X: _cycle_roe()
		KEY_C, KEY_HOME: _on_menu_action("centre")
		KEY_M: _on_menu_action("whole_map")
		KEY_ESCAPE: _on_escape()
		KEY_F3: _on_toggle("Supply")
		KEY_ENTER, KEY_KP_ENTER: _send_route()
		KEY_BACKSPACE: _drop_waypoint()
		KEY_F1: hud.toggle_help()
		KEY_F2: hud.toggle_credits()
		KEY_F4: hud.toggle_legend()
		KEY_F6: _on_toggle("Detail")
		KEY_F7: _on_toggle("Vehicles")
		KEY_F12: _on_toggle("Civilians")
		KEY_F8: _on_toggle("Topo")
		KEY_F10: set_plan_mode((plan_mode + 1) % _plan_count())
		KEY_F11: _on_toggle("OOB")
		KEY_F5: quick_save()
		KEY_F9: quick_load()
		KEY_INSERT: _sandbox_set_tool("place")
		KEY_DELETE: _sandbox_remove(selected.duplicate())


func _on_toggle(name: String) -> void:
	match name:
		"Grid":
			map_view.show_grid = not map_view.show_grid
			hud.set_toggle(name, map_view.show_grid)
		"KmGrid":
			tools.show_km_grid = not tools.show_km_grid
			hud.set_toggle(name, tools.show_km_grid)
			if tools.show_km_grid:
				hud.show_toast("1 km grid on the map's own metres; the status bar gives the grid reference (100 km square, then 100 m).", 5.0)
		"Detail":
			map_view.show_detail = not map_view.show_detail
			hud.set_toggle(name, map_view.show_detail)
		"Steps":
			map_view.show_steps = not map_view.show_steps
			hud.set_toggle(name, map_view.show_steps)
			hud.show_toast("Elevation step lines: a line on the higher side of each hex edge where the ground steps up a band (25 m in flat country, up to 200 m in mountains)." if map_view.show_steps
				else "Elevation step lines off.", 5.0)
		"Tint":
			map_view.show_tint = not map_view.show_tint
			hud.set_toggle(name, map_view.show_tint)
			hud.show_toast("Elevation tint: ground higher than the country around it is lighter, lower ground darker." if map_view.show_tint
				else "Elevation tint off.", 5.0)
		"Edges":
			map_view.natural_edges = not map_view.natural_edges
			hud.set_toggle(name, map_view.natural_edges)
			hud.show_toast("Terrain borders wander naturally; the grid shows the true hexes." if map_view.natural_edges
				else "Terrain follows the hex borders exactly.")
		"Topo":
			if not world.has_contours():
				hud.show_toast("This map has no relief data (bake it with tools/bake_contours.py).")
				hud.set_toggle(name, false)
				return
			map_view.show_topo = not map_view.show_topo
			hud.set_toggle(name, map_view.show_topo)
		"Vehicles":
			overlay.show_vehicles = not overlay.show_vehicles
			hud.set_toggle(name, overlay.show_vehicles)
			hud.show_toast("Counters show each unit's main vehicle." if overlay.show_vehicles else "Counters show NATO symbols.")
		"Civilians":
			show_civilians = not show_civilians
			hud.set_toggle(name, show_civilians)
			hud.show_toast("Civilian traffic and services shown." if show_civilians else "Civilians hidden (they are still on the roads).")
		"Sight":
			show_los = not show_los
			hud.set_toggle(name, show_los)
		"Zones":
			show_zones = not show_zones
			hud.set_toggle(name, show_zones)
			if show_zones:
				hud.show_toast("Red ring: within 10 km of an enemy, full combat model. Amber: 10-40 km, spotting only. No ring: cold, movement only.", 7.0)
		"WeGo":
			wego = not wego
			next_pulse = -1
			hud.set_toggle(name, wego)
			hud.show_toast("WeGo pulse on: the clock pauses each time the HQ can issue orders." if wego else "WeGo pulse off.")
		"Group":
			group_companies = not group_companies
			hud.set_toggle(name, group_companies)
			hud.show_toast("Theater map groups each company's nearby units into one counter." if group_companies else "Company grouping off: every platoon is shown.")
		"FSCC":
			hud.set_fscc_visible(not hud.fscc_panel.visible)
			_refresh_fscc()
		"OOB":
			show_oob = not show_oob
			hud.set_oob_visible(show_oob)
			if show_oob:
				hud.oob_sig = "" # rebuild with what has changed while it was hidden
				_refresh_oob()
		"Auto-pause":
			auto_pause = not auto_pause
			hud.set_toggle(name, auto_pause)
		"Direct command":
			show_cmd = not show_cmd
			hud.set_toggle(name, show_cmd)
			hud.show_toast("Direct command: every unit is outlined and linked to the HQ or team leader it takes orders from. Solid: inside the commander's zone. Amber dashes: outside it, orders ×1.5. Red dashes: beyond radio range, orders go by courier. Double white ring: the HQ." if show_cmd else "Direct command overlay off: command zones show for the selection only.", 8.0)
		"Supply":
			show_supply = not show_supply
			hud.set_toggle(name, show_supply)
			hud.show_toast("Supply overlay: each route from its source to the trains or another holding, the column's road on top. Green: on the road. White: loading or unloading. Amber: halted. Red: under fire. Grey: suspended, the column is lost." if show_supply else "Supply overlay off.", 8.0)
		"Fire support":
			show_fs = not show_fs
			hud.set_toggle(name, show_fs)
			hud.show_toast("Fire support net (its own radio band): guns ringed thick with their range, observers (HQ and recon) linked to the guns they reach, other units dashed to the observer who relays their calls (+2 min). Grey dashes: cut off, nobody can pass on their calls. Red crosses: calls for fire (Shift+I lists them)." if show_fs else "Fire support overlay off.", 9.0)


# --- Menus ------------------------------------------------------------------------------

## Game-level actions from the menu bar, the title screen and the pause menu.
func _on_menu_action(name: String) -> void:
	if tools.on_action(name):
		return
	if name.begins_with("plan_") and name.substr(5).is_valid_int():
		set_plan_mode(name.substr(5).to_int())
		return
	if name.begins_with("sbx_kind_"):
		sbx_kind = clampi(name.substr(9).to_int(), 0, (hud.SBX_CIV_KINDS if sbx_side == 2 else hud.SBX_KINDS).size() - 1)
		_refresh_sandbox_panel()
		return
	if name.begins_with("sbx_day_") or name.begins_with("sbx_hour_"):
		var t := int(world.get_objectives()["time_minutes"])
		var day := 14 + t / 1440
		var hour := (t % 1440) / 60
		if name.begins_with("sbx_day_"):
			day = name.substr(8).to_int()
		else:
			hour = name.substr(9).to_int()
		if not world.set_start_time(day, hour):
			hud.show_toast("The start time is locked once the clock has moved.", 3.0)
		_refresh_sandbox_panel()
		return
	if name.begins_with("sight_eye_"):
		sight_eye_index = clampi(name.substr(10).to_int(), 0, hud.PLAN_EYES.size() - 1)
		_update_sight()
		tools.on_action("sight_eye_changed")
		return
	match name:
		"start":
			sandbox_mode = false
			_begin_campaign()
		"sandbox":
			if world.get_scenario() != 0:
				# The sandbox is built on the contract: back to it first.
				scenario_kind = 0
				skip_title = true
				sandbox_mode = true
				get_tree().reload_current_scene()
			else:
				_begin_sandbox()
		"test_scenario":
			if world.get_scenario() == 2:
				_begin_sandbox()
			else:
				# A fresh world set up for the test scenario, straight into it with the sandbox tools.
				scenario_kind = 2
				skip_title = true
				sandbox_mode = true
				get_tree().reload_current_scene()
		"three_way":
			if world.get_scenario() == 1:
				sandbox_mode = false
				_begin_campaign()
			else:
				# A fresh world set up for the three-way, straight into play.
				scenario_kind = 1
				skip_title = true
				sandbox_mode = false
				get_tree().reload_current_scene()
		"sbx_place_tool": _sandbox_set_tool("place")
		"sbx_delete_tool": _sandbox_set_tool("delete")
		"sbx_delete": _sandbox_remove(selected.duplicate())
		"sbx_side_0", "sbx_side_1", "sbx_side_2":
			var was_civ := sbx_side == 2
			sbx_side = int(name.substr(9))
			if was_civ != (sbx_side == 2):
				sbx_kind = 0 # the type list changes between units and civilians
			_refresh_sandbox_panel()
		"sbx_ai_on", "sbx_ai_off":
			world.set_hostile_ai(name == "sbx_ai_on")
			_refresh_sandbox_panel()
			_check_outcome()
		"sbx_reveal_on", "sbx_reveal_off":
			world.set_reveal_hostiles(name == "sbx_reveal_on")
			_refresh_snapshot()
			_refresh_sandbox_panel()
		"sbx_terrain_on", "sbx_terrain_off":
			# MRK-33: the company knows the whole map (routes plan on it) until turned off again.
			world.set_reveal_terrain(name == "sbx_terrain_on")
			map_view.refresh_plan_knowledge(true)
			_refresh_sandbox_panel()
		"continue":
			if FileAccess.file_exists(SAVE_FILE):
				hud.hide_title()
				quick_load()
		"new_game":
			skip_title = true
			sandbox_mode = world != null and world.is_sandbox()
			scenario_kind = world.get_scenario() if world != null else 0
			get_tree().reload_current_scene()
		"title":
			skip_title = false
			sandbox_mode = false
			scenario_kind = 0
			get_tree().reload_current_scene()
		"quit": get_tree().quit()
		"save": quick_save()
		"load":
			if FileAccess.file_exists(SAVE_FILE):
				hud.hide_pause()
				hud.hide_title()
				resume_speed = 0
			quick_load()
		"resume": _close_pause()
		"pause_menu": _open_pause()
		"help": hud.toggle_help()
		"credits": hud.toggle_credits()
		"legend": hud.toggle_legend()
		"diary": hud.toggle_diary(world.get_diary())
		"plan_next": set_plan_mode((plan_mode + 1) % _plan_count())
		"briefing": hud.show_banner(briefing_text, 10.0)
		"centre":
			if not selected.is_empty():
				camera.position = unit_position(selected[0])
		"whole_map":
			camera.position = world.get_world_size() * 0.5
			camera.zoom = Vector2.ONE * clampf(get_viewport_rect().size.x / world.get_world_size().x * 0.95, ZOOM_MIN, ZOOM_MAX)
		"next_unit": _select_next()
		"step": _step_15()


## Esc: close a dialog, else cancel an armed order, else open or close the pause menu.
func _on_escape() -> void:
	if hud.close_dialog() or hud.title_screen.visible:
		return
	if hud.pause_screen.visible:
		_close_pause()
	elif sbx_tool != "":
		sbx_tool = ""
		_refresh_sandbox_panel()
	elif tools.cancel():
		return
	elif not route_draft.is_empty():
		_clear_route_draft()
		hud.show_toast("Route plan dropped.", 2.0)
	elif move_mode >= 0:
		move_mode = -1
		hud.show_toast("Armed order cancelled: right-click opens the order menu again.", 2.5)
	else:
		_open_pause()


func _open_pause() -> void:
	resume_speed = speed_index
	if speed_index > 0:
		set_speed(0)
	hud.show_pause(world.get_time_string())


func _close_pause() -> void:
	hud.hide_pause()
	if resume_speed > 0:
		set_speed(resume_speed)
	resume_speed = 0


func _step_15() -> void:
	if speed_index == 0:
		world.advance(15, 1000.0)
	else:
		hud.show_toast("Pause first (Space), then step 15 minutes.", 2.5)


## Right-click: the order menu for the selection, aimed at the hex under the cursor. With
## nothing of ours selected it offers the map commands only.
func _open_order_menu(screen_pos: Vector2) -> void:
	menu_world_pos = _screen_to_world(screen_pos)
	var own := _own_selected()
	if own.is_empty():
		hud.set_has_own(false)
	else:
		_update_orders_state()
	var ctx := {}
	var hex := world.world_to_hex(menu_world_pos)
	var hi: Dictionary = world.get_hex_info(hex)
	var where := "off the map"
	if not hi.is_empty():
		var bits: Array[String] = [String(hi["terrain"]), "%d m" % int(hi["elevation"]), _slope_text(hi)]
		if not hi.get("surveyed", true):
			bits[0] = "not surveyed (map: %s)" % String(hi["terrain"]).to_lower()
		if hi.get("major_road", false): bits.append("main road")
		elif hi.get("road", false): bits.append("road")
		if hi.get("bridge", false): bits.append("bridge")
		if hi.has("settlement"): bits.append(String(hi["settlement"]))
		where = " · ".join(bits)
	var hid := world.holding_at(hex)
	if hid >= 0:
		ctx["holding"] = world.get_holding(hid)
		ctx["own_holdings"] = _own_holdings()
	var mi := tools.marking_at(screen_pos)
	if mi >= 0:
		var mk: Dictionary = tools.marks[mi]
		ctx["marking"] = {"i": mi, "kind": int(mk["kind"]), "name": String(mk["name"])}
	if own.is_empty():
		ctx["title"] = "Map"
		ctx["info"] = where
	else:
		var first: Dictionary = world.get_unit_info(own[0])
		var nm := String(first.get("name", "?"))
		var teams := _selected_teams()
		var company := _whole_company(own)
		if company != "":
			nm = company
		elif teams.size() == 1 and own.size() == (_team(teams[0]).get("units", PackedInt32Array()) as PackedInt32Array).size():
			nm = String(_team(teams[0])["name"])
		elif own.size() > 1:
			nm = "%s +%d" % [nm, own.size() - 1]
		ctx["title"] = "Orders: " + nm
		ctx["info"] = "%.1f km away · %s" % [unit_position(own[0]).distance_to(menu_world_pos) / 1000.0, where]
		ctx["can_move"] = not hi.is_empty()
	# A hostile counter under the cursor: only an assault may go into its hex.
	for i in range(overlay.drawn.size() - 1, -1, -1):
		var dc: Dictionary = overlay.drawn[i]
		if int(dc["side"]) != 0 and (dc["rect"] as Rect2).grow(3.0).has_point(screen_pos):
			var ei: Dictionary = world.get_unit_info(int(dc["id"]))
			ctx["enemy"] = "Hostile %s here: only an assault goes in" % String(ei.get("name", "unit"))
			break
	hud.open_order_menu(screen_pos, ctx)


## The company's name if `ids` is exactly one whole company (two or more units), else "".
func _whole_company(ids: Array[int]) -> String:
	if ids.size() < 2 or not disp_row.has(ids[0]):
		return ""
	var fid := int(snapshot[int(disp_row[ids[0]]) * stride + 10])
	for id in ids:
		if not disp_row.has(id) or int(snapshot[int(disp_row[id]) * stride + 10]) != fid:
			return ""
	var members := 0
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 10]) == fid:
			members += 1
	return formation_name(fid, ids[0]) if members == ids.size() else ""


func _keyboard_pan(delta: float) -> void:
	var dir := Vector2.ZERO
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP): dir.y -= 1
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN): dir.y += 1
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT): dir.x -= 1
	if (Input.is_key_pressed(KEY_D) and not Input.is_key_pressed(KEY_SHIFT)) or Input.is_key_pressed(KEY_RIGHT): dir.x += 1   # Shift+D: the diary
	if dir != Vector2.ZERO:
		camera.position += dir.normalized() * 700.0 * delta / camera.zoom.x


func _zoom_at(screen_pos: Vector2, factor: float) -> void:
	var before := _screen_to_world(screen_pos)
	var z := clampf(camera.zoom.x * factor, ZOOM_MIN, ZOOM_MAX)
	camera.zoom = Vector2(z, z)
	camera.force_update_scroll()
	var after := _screen_to_world(screen_pos)
	camera.position += before - after


func _screen_to_world(screen_pos: Vector2) -> Vector2:
	var vp := get_viewport_rect().size
	return camera.get_screen_center_position() + (screen_pos - vp * 0.5) / camera.zoom.x


func _click_select(screen_pos: Vector2, add: bool) -> void:
	# Theater map: a click on a company counter selects the whole group.
	var best_group: Dictionary = {}
	var best_gd := 26.0
	for g in overlay.groups:
		var gd := (g["pos"] as Vector2).distance_to(screen_pos)
		if gd < best_gd and (g["ids"] as Array).size() > 1:
			best_gd = gd
			best_group = g
	if not best_group.is_empty():
		var ids: Array[int] = []
		ids.assign(best_group["ids"])
		if add:
			for id in ids:
				if not selected.has(id):
					selected.append(id)
		else:
			selected = ids
		return
	# A click on a drawn counter picks that counter (topmost first), so units fanned out
	# in a shared hex can each be selected.
	for i in range(overlay.drawn.size() - 1, -1, -1):
		var dc: Dictionary = overlay.drawn[i]
		if (dc["rect"] as Rect2).grow(3.0).has_point(screen_pos):
			var hit_id := int(dc["id"])
			if add:
				if selected.has(hit_id):
					selected.erase(hit_id)
				else:
					selected.append(hit_id)
			else:
				selected = [hit_id]
			return
	for hm in overlay.drawn_holdings:
		if (hm["rect"] as Rect2).grow(2.0).has_point(screen_pos):
			selected.clear()
			selected_holding = int(hm["id"])
			_refresh_selection_panel()
			return
	var xf := get_viewport().get_canvas_transform()
	var best := -1
	var best_d := 22.0
	var best_side := 1
	for i in snapshot.size() / stride:
		var o := i * stride
		var s: Vector2 = xf * Vector2(snapshot[o + 3], snapshot[o + 4])
		var d := s.distance_to(screen_pos)
		var side := int(snapshot[o + 1])
		# Prefer own units when counters overlap.
		if d < best_d or (d < 22.0 and side == 0 and best_side != 0):
			best = int(snapshot[o])
			best_d = d
			best_side = side
	if best < 0:
		if not add:
			selected.clear()
			selected_holding = -1
		return
	selected_holding = -1
	if add:
		if selected.has(best):
			selected.erase(best)
		else:
			selected.append(best)
	else:
		selected = [best]


func _select_next() -> void:
	var own: Array[int] = []
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 1]) == 0:
			own.append(int(snapshot[i * stride]))
	if own.is_empty():
		return
	var cur := own.find(selected[0]) if not selected.is_empty() else -1
	selected = [own[(cur + 1) % own.size()]]
	camera.position = unit_position(selected[0])


## Name of an own formation (company), cached.
func formation_name(fid: int, sample_unit: int) -> String:
	if not formation_names.has(fid):
		var info: Dictionary = world.get_unit_info(sample_unit)
		formation_names[fid] = String(info.get("formation", "Company"))
	return formation_names[fid]


## Selects every living unit of the company that `unit_id` belongs to.
func _select_company_of(unit_id: int) -> void:
	var fid := -1
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride]) == unit_id:
			fid = int(snapshot[i * stride + 10])
	if fid < 0:
		return # hostile or unknown
	var ids: Array[int] = []
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 10]) == fid:
			ids.append(int(snapshot[i * stride]))
	selected = ids
	hud.show_toast("%s selected: %d units. Right-click moves the company and keeps its layout." % [formation_name(fid, unit_id), ids.size()])


func _all_own_ids() -> Array[int]:
	var out: Array[int] = []
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 1]) == 0:
			out.append(int(snapshot[i * stride]))
	return out


func _own_selected() -> Array[int]:
	var out: Array[int] = []
	for id in selected:
		var info: Dictionary = world.get_unit_info(id)
		if not info.is_empty() and int(info["side"]) == 0 and info["alive"]:
			out.append(id)
	return out


func _order_move_to(world_pos: Vector2) -> void:
	var own := _own_selected()
	if own.is_empty():
		hud.show_toast("Select one of your units first (left click).")
		return
	var mode := maxi(move_mode, 0)
	var hex := world.world_to_hex(world_pos)
	var lo := 1 << 30
	var hi := 0
	var sent := 0
	# A team whose leader is selected moves as a team: the order goes to the leader and the
	# members follow in formation. Everyone else gets their own order.
	var lead_team := {} # leader id -> team id
	for gid in _selected_teams():
		var tm := _team(gid)
		if not tm.is_empty() and own.has(int(tm["leader"])):
			lead_team[int(tm["leader"])] = gid
	var movers: Array[int] = []
	var team_names: Array[String] = []
	for id in own:
		var g := _team_of_unit(id)
		if g >= 0 and lead_team.values().has(g) and not lead_team.has(id):
			continue # follows its leader
		movers.append(id)
	# Several movers keep their layout around the target (spread capped at 3 km),
	# so a company moves as a company instead of piling into one hex.
	var centroid := Vector2.ZERO
	for id in movers:
		centroid += unit_position(id)
	centroid /= maxi(1, movers.size())
	for k in movers.size():
		var id := movers[k]
		var target := hex
		if movers.size() > 1:
			# A road march closes up into a column; other moves keep a 3 km spread.
			var offset := (unit_position(id) - centroid).limit_length(1000.0 if mode == 1 else 3000.0)
			target = world.world_to_hex(world_pos + offset)
		var d := -1
		if lead_team.has(id):
			d = world.order_group_move(lead_team[id], target, mode)
			if d < 0:
				d = world.order_group_move(lead_team[id], hex, mode)
			if d >= 0:
				var tm := _team(lead_team[id])
				team_names.append("%s (%s, %d units)" % [tm["name"], String(tm["shape_name"]).to_lower(), (tm["units"] as PackedInt32Array).size()])
				sent += (tm["units"] as PackedInt32Array).size() - 1
		else:
			d = world.order_move(id, target, mode)
			if d < 0:
				d = world.order_move(id, hex + SLOT_OFFSETS[k % SLOT_OFFSETS.size()], mode)
			if d < 0:
				d = world.order_move(id, hex, mode)
		if d >= 0:
			sent += 1
			lo = mini(lo, d)
			hi = maxi(hi, d)
	if sent == 0:
		hud.show_toast("Can't move there: water or off the map.")
		return
	pings.append({"pos": world.hex_to_world(hex), "t": Time.get_ticks_msec(), "color": Color(0.6, 0.85, 1.0)})
	var when := ("%d min" % lo) if lo == hi else ("%d-%d min" % [lo, hi])
	var teams_txt := (" Moving in formation: %s." % ", ".join(team_names)) if not team_names.is_empty() else ""
	hud.show_toast("%s ordered for %d unit%s. Orders take effect in %s (command delay).%s" % [MODE_NAMES[mode], sent, "" if sent == 1 else "s", when, teams_txt])
	# An armed order applies once: the next right-click opens the order menu again.
	move_mode = -1


# --- Routes (MRK-20) ---------------------------------------------------------------------

## Who a route plan goes to: one unit, or a whole team when its leader and only its members
## are selected. Empty when the selection is anything else.
func _route_target() -> Dictionary:
	var own := _own_selected()
	if own.is_empty():
		return {}
	for gid in _selected_teams():
		var tm := _team(gid)
		if tm.is_empty() or not own.has(int(tm["leader"])):
			continue
		var members: PackedInt32Array = tm["units"]
		var all_in := true
		for id in own:
			if not members.has(id):
				all_in = false
		if all_in:
			return {"unit": int(tm["leader"]), "team": gid}
	if own.size() == 1:
		return {"unit": own[0], "team": -1}
	return {}


func _routes_supported() -> bool:
	return world.has_method("order_route") # an older extension binary has no routes


func _clear_route_draft() -> void:
	route_draft.clear()
	route_unit = -1
	route_team = -1
	route_preview = {}


## Shift+right-click: adds a waypoint, at the armed move mode (hasty if none) for the leg to it.
## The first waypoint for a unit starts from the route it is on, so the plan extends that route.
func _add_waypoint(world_pos: Vector2) -> void:
	if not _routes_supported():
		hud.show_toast("Routes need the rebuilt extension (game/bin).")
		return
	var tgt := _route_target()
	if tgt.is_empty():
		hud.show_toast("Routes go to one unit or one team at a time: select it and Shift+right-click.")
		return
	if int(tgt["unit"]) != route_unit:
		_clear_route_draft()
		route_unit = int(tgt["unit"])
		route_team = int(tgt["team"])
		var info: Dictionary = world.get_unit_info(route_unit)
		for w in info.get("route", []):
			route_draft.append({"hex": w["hex"], "mode": int(w["mode"]), "halt": int(w["halt"]), "shape": int(w["shape"])})
	if route_draft.size() >= MAX_WAYPOINTS:
		hud.show_toast("A route holds %d waypoints at most." % MAX_WAYPOINTS)
		return
	var mode := maxi(move_mode, 0)
	route_draft.append({"hex": world.world_to_hex(world_pos), "mode": mode, "halt": 0, "shape": -1})
	var est: Dictionary = world.route_delay(route_unit, route_draft)
	if int(est.get("delay", -1)) < 0:
		route_draft.pop_back()
		hud.show_toast("Can't put a waypoint there: water or off the map.")
		return
	route_preview = {}
	hud.show_toast("Waypoint %d (%s). Enter sends the route: %s in %d min. Backspace removes the last, Esc drops the plan." % [
		route_draft.size(), MODE_NAMES[mode].to_lower(),
		"an adjustment" if est.get("adjust", false) else "a new order", int(est["delay"])], 5.0)


func _drop_waypoint() -> void:
	if route_draft.is_empty():
		return
	route_draft.pop_back()
	route_preview = {}
	if route_draft.is_empty():
		_clear_route_draft()
		hud.show_toast("Route plan dropped.", 2.0)
	else:
		hud.show_toast("Waypoint removed: %d left." % route_draft.size(), 2.0)


## Enter: the whole route goes down the chain as one order with one command delay.
func _send_route() -> void:
	if route_draft.is_empty() or not _routes_supported():
		return
	var est: Dictionary = world.route_delay(route_unit, route_draft)
	var d := -1
	if route_team >= 0:
		d = world.order_group_route(route_team, route_draft)
	else:
		d = world.order_route(route_unit, route_draft)
	if d < 0:
		hud.show_toast("That route can't be given.")
		return
	var last: Dictionary = route_draft[route_draft.size() - 1]
	pings.append({"pos": world.hex_to_world(last["hex"]), "t": Time.get_ticks_msec(), "color": Color(0.6, 0.85, 1.0)})
	hud.show_toast("Route of %d waypoint%s ordered%s. Takes effect in %d min (%s)." % [
		route_draft.size(), "" if route_draft.size() == 1 else "s",
		" for the team" if route_team >= 0 else "", d,
		"adjustment" if est.get("adjust", false) else "command delay"])
	_clear_route_draft()


## The leg from the last waypoint to the cursor, with its travel time, while plotting.
func _update_route_preview() -> void:
	if route_draft.is_empty() or not _routes_supported():
		return
	var hex: Vector2i = world.world_to_hex(get_global_mouse_position())
	if route_preview.get("hex", Vector2i(-1, -1)) == hex:
		return
	var last: Dictionary = route_draft[route_draft.size() - 1]
	var plan: Dictionary = world.plan_leg(route_unit, last["hex"], hex, maxi(move_mode, 0))
	route_preview = {"hex": hex, "path": plan.get("path", PackedVector2Array()), "minutes": float(plan.get("minutes", -1.0))}


## Orders from the command panel (and their keys).
func _on_command(name: String) -> void:
	if name.begins_with("move_here_"):
		# From the right-click menu: this order, to the hex the menu was opened on.
		move_mode = name.substr(10).to_int()
		_order_move_to(menu_world_pos)
	elif name.begins_with("mode_"):
		move_mode = name.substr(5).to_int()
		hud.show_toast("Next right-click sends: %s. Esc cancels." % MODE_NAMES[move_mode], 3.0)
	elif name == "disarm":
		move_mode = -1
	elif name == "centre_here":
		camera.position = menu_world_pos
	elif name == "look_here":
		look_from(world.world_to_hex(menu_world_pos))
	elif name.begins_with("holding_select_"):
		selected.clear()
		selected_holding = name.substr(15).to_int()
	elif name == "holding_centre":
		if selected_holding >= 0:
			camera.position = world.get_holding(selected_holding).get("pos", camera.position)
	elif name.begins_with("holding_engineers_"):
		var why: String = world.train_engineers(name.substr(18).to_int())
		if why == "":
			hud.show_toast("Engineer course started: the platoon joins in 24 hours if the town is held.", 5.0)
		else:
			hud.show_toast("No engineer course: %s." % why, 5.0)
	elif name.begins_with("build_"):
		var kind := name.substr(6).to_int()
		var started := 0
		var why := ""
		for id in _own_selected():
			if not world.get_unit_info(id).get("engineer", false):
				continue
			var w: String = world.build(id, kind)
			if w == "":
				started += 1
			else:
				why = w
		if started > 0:
			hud.show_toast("Building a %s: ready in 24 hours if the engineers stay put." % ("field garage" if kind == 4 else "supply depot"), 5.0)
		else:
			hud.show_toast("Nothing built: %s." % (why if why != "" else "select engineers"), 5.0)
	elif name.begins_with("holding_train_"):
		var hid := name.substr(14).to_int()
		var hd: Dictionary = world.get_holding(hid)
		var on: bool = not hd.get("training", false)
		if world.set_training(hid, on):
			hud.show_toast(("%s raises militia: a squad of %d every %d days from the town's volunteers." % [hd["name"], int(hd.get("squad_men", 10)), int(hd.get("train_days", 2))]) if on else "%s stops raising militia." % hd["name"], 5.0)
		else:
			hud.show_toast("%s can't raise militia: it needs loyalty 25, enough people and room for another squad." % hd.get("name", "The place"), 5.0)
	elif name.begins_with("levy_"):
		# levy_<hid>_<kind>
		var parts := name.split("_")
		var hid := parts[1].to_int()
		var why: String = world.levy(hid, parts[2].to_int())
		if why == "":
			hud.show_toast("Requisition done. The town's loyalty falls; the goods are in its stores for the trains or a convoy.", 5.0)
		else:
			hud.show_toast("Requisition refused: " + why, 5.0)
	elif name.begins_with("route_"):
		# route_<source>_<dest>  (dest -1 = the trains)
		var parts := name.split("_")
		var res: Dictionary = world.set_supply_route(parts[1].to_int(), parts[2].to_int())
		if int(res.get("id", -1)) >= 0:
			var src: Dictionary = world.get_holding(parts[1].to_int())
			var dst := "the trains" if parts[2].to_int() < 0 else String(world.get_holding(parts[2].to_int()).get("name", "?"))
			hud.show_toast("Supply route set: %s → %s. The column drives to the source, loads what the destination is short of and shuttles until you cancel it. F3 shows it." % [src.get("name", "?"), dst], 7.0)
			if not show_supply:
				_on_toggle("Supply")
		else:
			hud.show_toast("No route: " + String(res.get("error", "")), 5.0)
	elif name.begins_with("cancel_route_"):
		if world.cancel_supply_route(name.substr(13).to_int()):
			hud.show_toast("Route cancelled: the column comes back to the trains.", 4.0)
	elif name == "select_company":
		if not selected.is_empty():
			_select_company_of(selected[0])
	elif name == "hold":
		_order_hold()
	elif name == "call_fire" or name == "blind_fire":
		_fire_order(name == "blind_fire", world.world_to_hex(menu_world_pos))
	elif name.begins_with("fs_pool_"):
		var pool := name.substr(8).to_int()
		for id in _own_selected():
			world.set_fs_pool(id, pool)
		hud.show_toast("Fire support pool %d: calls for fire go there, and guns in it take only calls made there." % pool, 5.0)
	elif name == "insist":
		_insist_selected()
	elif name == "reinforce":
		var asked := 0
		var shortest := 1 << 30
		for id in _own_selected():
			var d: int = world.request_reinforcements(id)
			if d >= 0:
				asked += 1
				shortest = mini(shortest, d)
		if asked > 0:
			hud.show_toast("Reinforcements requested for %d unit%s: at the trains in about %s." % [asked, "" if asked == 1 else "s", hud._wait_text(shortest)], 5.0)
		else:
			hud.show_toast("Nothing to ask for: select vehicle, gun or truck units that have lost some, with no request already on its way.")
	elif name == "rejoin":
		var n := 0
		var lo := 1 << 30
		for id in _own_selected():
			var d: int = world.order_rejoin(id)
			if d >= 0:
				n += 1
				lo = mini(lo, d)
		if n > 0:
			hud.show_toast("Rejoin team: %d unit%s, orders arrive in %d min." % [n, "" if n == 1 else "s", lo])
		else:
			hud.show_toast("Nothing to rejoin: select a team member that left its formation.")
	elif name == "fall_back" or name == "regroup" or name == "rest":
		_order_group(name)
	elif name == "dismount" or name == "mount" or name == "mount_toggle":
		_order_mounting(name)
	elif name.begins_with("roe_"):
		_set_stance(name.substr(4).to_int(), -1)
	elif name.begins_with("brk_"):
		_set_stance(-1, name.substr(4).to_int())
	elif name.begins_with("default_standoff_"):
		var v := name.substr(17).to_int()
		world.set_default_standoff(v)
		hud.show_toast("Company default stand-off: %s. Applies at once to every unit set to Default." % _standoff_name(v), 5.0)
	elif name.begins_with("standoff_"):
		var v := name.substr(9).to_int()
		var own := _own_selected()
		var lo := 1 << 30
		for id in own:
			lo = mini(lo, world.set_standoff(id, v))
		if not own.is_empty():
			hud.show_toast("Stand-off %s for %d unit%s, in effect after %d+ min (command delay)." % [_standoff_name(v), own.size(), "" if own.size() == 1 else "s", lo])
	elif name == "team_form":
		_form_team()
	elif name == "team_disband":
		var n := 0
		for gid in _selected_teams():
			if world.disband_group(gid):
				n += 1
		_refresh_snapshot()
		groups_cache = world.get_groups()
		hud.show_toast("%d team%s disbanded." % [n, "" if n == 1 else "s"] if n > 0 else "No team in the selection.")
	elif name == "team_select":
		if selected.is_empty() or not _select_team_of(selected[0]):
			hud.show_toast("That unit isn't in a team. Select units and press J to form one.")
	elif name.begins_with("shape_") or name.begins_with("spread_"):
		var teams := _selected_teams()
		if teams.is_empty():
			hud.show_toast("Select a team first (form one with J).")
		for gid in teams:
			if name.begins_with("shape_"):
				world.set_group_shape(gid, name.substr(6).to_int(), -1)
			else:
				world.set_group_shape(gid, -1, name.substr(7).to_int())
		groups_cache = world.get_groups()
		if not teams.is_empty():
			var tm := _team(teams[0])
			hud.show_toast("%s: %s, %.1f km spread. Members take up their places." % [tm["name"], tm["shape_name"], int(tm["spacing"]) * 0.5])
	_refresh_selection_panel()


## The company's own holdings: [{id, name, kind_name}] for route menus.
func _own_holdings() -> Array:
	var out: Array = []
	for hd in holdings:
		if hd.get("own", false):
			out.append({"id": int(hd["id"]), "name": String(hd["name"]), "kind_name": String(hd["kind_name"])})
	return out


func _standoff_name(v: int) -> String:
	match v:
		255: return "company default"
		0: return "stay and fight"
		254: return "at weapon range"
	return "%.1f km" % (v * 0.5)


# --- Teams ------------------------------------------------------------------------------

func _team(gid: int) -> Dictionary:
	for tm in groups_cache:
		if int(tm["id"]) == gid:
			return tm
	return {}


func _team_of_unit(id: int) -> int:
	if disp_row.has(id):
		return int(snapshot[int(disp_row[id]) * stride + SF_GROUP])
	return -1


func _selected_teams() -> Array[int]:
	var out: Array[int] = []
	for id in _own_selected():
		var g := _team_of_unit(id)
		if g >= 0 and not out.has(g):
			out.append(g)
	return out


func _select_team_of(unit_id: int) -> bool:
	var g := _team_of_unit(unit_id)
	var tm := _team(g)
	if tm.is_empty():
		return false
	var ids: Array[int] = []
	for id in (tm["units"] as PackedInt32Array):
		ids.append(id)
	selected = ids
	hud.show_toast("%s selected: %d units led by %s. Right-click moves the team in %s formation." % [
		tm["name"], ids.size(), world.get_unit_info(int(tm["leader"])).get("name", "?"), String(tm["shape_name"]).to_lower()])
	return true


## Lock the selected units into a team. The HQ leads if it is selected, otherwise the
## first unit selected (the one clicked first).
func _form_team() -> void:
	var own := _own_selected()
	if own.size() < 2:
		hud.show_toast("Select at least two of your units (Shift+click), then press J.")
		return
	var leader := own[0]
	for id in own:
		if disp_row.has(id) and int(snapshot[int(disp_row[id]) * stride + 2]) == 0:
			leader = id
	var ids := PackedInt32Array()
	for id in own:
		ids.append(id)
	var gid := world.create_group(ids, leader)
	if gid < 0:
		hud.show_toast("Can't form that team: all units must be alive and in the same company.")
		return
	_refresh_snapshot()
	groups_cache = world.get_groups()
	var tm := _team(gid)
	var li: Dictionary = world.get_unit_info(leader)
	hud.show_toast("%s formed: %s leads %d units and commands within %.1f km. Formation: keep layout (change it below)." % [
		tm["name"], li.get("name", "?"), own.size() - 1, int(tm["zone_hexes"]) * 0.5], 6.0)


func _order_group(kind: String) -> void:
	var own := _own_selected()
	if own.is_empty():
		hud.show_toast("Select your units first.")
		return
	var lo := 1 << 30
	var hi := 0
	for id in own:
		var d := -1
		match kind:
			"fall_back": d = world.order_fall_back(id)
			"regroup": d = world.order_regroup(id, false)
			"rest": d = world.order_regroup(id, true)
		if d >= 0:
			lo = mini(lo, d)
			hi = maxi(hi, d)
	var what: String = {"fall_back": "Fall back", "regroup": "Regroup on the HQ", "rest": "Rest & resupply at the HQ"}[kind]
	hud.show_toast("%s: %d unit%s, orders arrive in %s." % [what, own.size(), "" if own.size() == 1 else "s",
		("%d min" % lo) if lo == hi else ("%d-%d min" % [lo, hi])])


## Dismount the squads of the selected APC/IFV platoons, or mount them up again. The comma key
## dismounts when any selected platoon has squads aboard, otherwise mounts up.
func _order_mounting(kind: String) -> void:
	var own := _own_selected()
	var can_dis: Array[int] = []
	var can_mnt: Array[int] = []
	var carriers := {}
	for id in own:
		var info: Dictionary = world.get_unit_info(id)
		if info.get("can_dismount", false):
			can_dis.append(id)
		if info.get("can_mount", false):
			can_mnt.append(id)
			if info.has("squads_max"):
				carriers[id] = true
	if kind == "mount_toggle":
		kind = "dismount" if not can_dis.is_empty() else "mount"
	var ids: Array[int] = can_dis if kind == "dismount" else can_mnt
	if kind == "mount":
		# One order per platoon: skip squads whose vehicles are selected too.
		var keep: Array[int] = []
		for id in ids:
			var info: Dictionary = world.get_unit_info(id)
			if carriers.has(id) or not own.has(int(info.get("carrier_id", -1))):
				keep.append(id)
		ids = keep
	if ids.is_empty():
		hud.show_toast("Nothing to dismount: select an APC or IFV platoon with squads aboard." if kind == "dismount"
			else "Nothing to mount up: select squads on foot, or their vehicles.")
		return
	var lo := 1 << 30
	var hi := 0
	for id in ids:
		var d: int = world.order_dismount(id) if kind == "dismount" else world.order_mount(id)
		if d >= 0:
			lo = mini(lo, d)
			hi = maxi(hi, d)
	hud.show_toast("%s: %d platoon%s, orders arrive in %s." % ["Dismount" if kind == "dismount" else "Mount up",
		ids.size(), "" if ids.size() == 1 else "s", ("%d min" % lo) if lo == hi else ("%d-%d min" % [lo, hi])])


func _set_stance(roe: int, brk: int) -> void:
	var own := _own_selected()
	if own.is_empty():
		return
	for id in own:
		world.set_stance(id, roe, brk)
	if roe >= 0:
		hud.show_toast("Fire: %s for %d unit%s (after the command delay)." % [["at will", "return fire only", "hold fire"][roe], own.size(), "" if own.size() == 1 else "s"])
	else:
		hud.show_toast("Break contact at: %s for %d unit%s (after the command delay)." % [["heavy losses", "light losses", "never"][brk], own.size(), "" if own.size() == 1 else "s"])


func _cycle_roe() -> void:
	var own := _own_selected()
	if own.is_empty():
		return
	var info: Dictionary = world.get_unit_info(own[0])
	var cur := int(info["pending_roe"]) if info.get("stance_pending", false) else int(info["roe"])
	_set_stance((cur + 1) % 3, -1)


func _order_hold() -> void:
	var own := _own_selected()
	# A selected team leader halts its team, which forms up on it; members follow.
	var led := {}
	for gid in _selected_teams():
		var tm := _team(gid)
		if not tm.is_empty() and own.has(int(tm["leader"])):
			led[gid] = true
			world.order_group_hold(gid)
	for id in own:
		var g := _team_of_unit(id)
		if g >= 0 and led.has(g):
			continue
		world.order_hold(id)
	if not own.is_empty():
		hud.show_toast("Hold orders sent to %d unit%s." % [own.size(), "" if own.size() == 1 else "s"])


## "level", or the steepest grade of a hex with the way the ground falls: "slope 12% (7°) down to the south-east".
func _slope_text(info: Dictionary) -> String:
	var pct := float(info.get("slope_percent", 0.0))
	if int(info.get("slope_class", 0)) == 0 or String(info.get("slope_down", "")) == "":
		return "level" if pct < 3.0 else "slope %d%%" % roundi(pct)
	var names := ["level", "gentle", "moderate", "steep", "very steep"]
	return "%s slope %d%% (%d°) down to the %s" % [names[clampi(int(info["slope_class"]), 0, 4)], roundi(pct),
		roundi(float(info["slope_degrees"])), String(info["slope_down"])]


# --- Planning map (MRK-25) ----------------------------------------------------------------

## Shows a planning mode (MapView.PLAN_*; 0 = off). Line of sight looks from the point set
## with "Look from here", else from the selected unit, else from the HQ.
## The planning modes on offer: the sphere of influence only in the test scenario.
func _plan_count() -> int:
	return MapView.PLAN_COUNT if world != null and world.get_scenario() == 2 else MapView.PLAN_INFLUENCE


func set_plan_mode(mode: int) -> void:
	plan_mode = clampi(mode, 0, _plan_count() - 1)
	if plan_mode == MapView.PLAN_SIGHT and world.get_hex_info(sight_from).is_empty():
		var id: int = selected[0] if not selected.is_empty() else 0   # unit 0: the company HQ
		sight_from = world.get_unit_info(id).get("hex", world.world_to_hex(camera.position))
	if plan_mode != 0 and plan_mode != MapView.PLAN_SIGHT and map_view.plan_built != plan_mode:
		hud.show_toast("Working out %s for the whole map..." % world.get_plan_mode_name(plan_mode), 1.5)
	map_view.set_plan_mode(plan_mode)
	if plan_mode == MapView.PLAN_SIGHT:
		_update_sight()
	elif plan_mode == MapView.PLAN_INFLUENCE:
		_update_influence_view()
	else:
		_show_plan_panel()


## The sphere of influence tint, rebuilt every quarter hour of game time while it is shown.
func _update_influence_view() -> void:
	if plan_mode != MapView.PLAN_INFLUENCE:
		return
	influence_view = world.get_influence_view()
	influence_built_at = int(world.get_time_minutes())
	if influence_view.has("image"):
		map_view.set_sight(influence_view)
	else:   # nothing under influence: an empty box
		var img := Image.create(1, 1, false, Image.FORMAT_RGBA8)
		map_view.set_sight({"image": img, "origin": Vector2i(-10, -10), "size": Vector2i.ONE, "outside": Color(0, 0, 0, 0)})
	_show_plan_panel()


## Line of sight from `hex` (right-click > Look from here).
func look_from(hex: Vector2i) -> void:
	sight_from = hex
	set_plan_mode(MapView.PLAN_SIGHT)


func _update_sight() -> void:
	if plan_mode != MapView.PLAN_SIGHT:
		return
	sight_view = world.get_viewshed(sight_from, float(hud.PLAN_EYES[sight_eye_index][0]))
	map_view.set_sight(sight_view)
	_show_plan_panel()


func _show_plan_panel() -> void:
	var names: Array = []
	for i in _plan_count():
		names.append(world.get_plan_mode_name(i))
	var info := ""
	if plan_mode == MapView.PLAN_SIGHT and not sight_view.is_empty():
		var hi: Dictionary = world.get_hex_info(sight_from)
		var where: String = String(hi.get("settlement", hi.get("place", "")))
		var seen := int(sight_view["seen"])
		var total := maxi(1, int(sight_view["total"]))
		info = "From hex %d,%d (%s, %d m), eye %d m: %d of %d hexes within 12 km seen (%d%%)." % [sight_from.x, sight_from.y,
			where, int(hi.get("elevation", 0)), int(hud.PLAN_EYES[sight_eye_index][0]), seen, total, roundi(100.0 * seen / total)]
	elif plan_mode == MapView.PLAN_INFLUENCE:
		var ob: Dictionary = world.get_objectives()
		info = "Sphere of influence: %.0f km² (%.0f held, %.0f watched%s) · %s points." % [float(ob.get("influence_km2", 0.0)),
			float(ob.get("influence_held_km2", 0.0)), float(ob.get("influence_watched_km2", 0.0)),
			(", %.0f contested" % float(ob["influence_contested_km2"])) if float(ob.get("influence_contested_km2", 0.0)) >= 0.5 else "",
			hud._thousands(int(float(ob.get("influence_points", 0.0))))]
	hud.show_plan(plan_mode, names, world.get_plan_key(plan_mode) if plan_mode != 0 else [], info, sight_eye_index)


## The planning mode's figure for a hex, for the status bar ("" when no mode is shown).
func _plan_text(info: Dictionary, hex: Vector2i) -> String:
	match plan_mode:
		1, 2, 3:
			var key: String = ["", "going_tracked", "going_wheeled", "going_foot"][plan_mode]
			var who: String = ["", "tracked", "wheeled", "on foot"][plan_mode]
			var m := float(info.get(key, -1.0))
			if m < 0.0:
				return "impassable %s" % who
			return "going %s %.0f km/h off-road (%.1f min a hex)" % [who, 30.0 / m, m]
		MapView.PLAN_COVER:
			if float(info.get("cover_vehicles", 1.0)) >= 1.0:
				return "no cover"
			return "cover: hits x%.1f vehicles, x%.1f infantry%s" % [float(info["cover_vehicles"]), float(info["cover_infantry"]),
				", hides units that sit still" if info.get("conceals", false) else ""]
		MapView.PLAN_SIGHT:
			if sight_view.is_empty():
				return ""
			var o: Vector2i = sight_view["origin"]
			var sz: Vector2i = sight_view["size"]
			var l := hex - o
			if l.x < 0 or l.y < 0 or l.x >= sz.x or l.y >= sz.y:
				return "beyond 12 km of the point"
			var v: int = (sight_view["mask"] as PackedByteArray)[l.y * sz.x + l.x]
			return ["beyond 12 km of the point", "dead ground from the point", "seen from the point"][v]
		MapView.PLAN_INFLUENCE:
			if not influence_view.has("mask"):
				return "outside your sphere of influence"
			var o2: Vector2i = influence_view["origin"]
			var sz2: Vector2i = influence_view["size"]
			var l2 := hex - o2
			if l2.x < 0 or l2.y < 0 or l2.x >= sz2.x or l2.y >= sz2.y:
				return "outside your sphere of influence"
			var k: int = (influence_view["mask"] as PackedByteArray)[l2.y * sz2.x + l2.x]
			return ["outside your sphere of influence", "influence: held (a unit of yours was here in the last day)",
				"influence: watched (in sight of your units in the last 12 hours)", "contested: an enemy you can see is next to it"][k]
	return ""


func _update_status() -> void:
	hud.set_status(_status_text(get_global_mouse_position()))


## The status-bar line for the map point `pos` (world metres), "" off the map.
func _status_text(pos: Vector2) -> String:
	var hex := world.world_to_hex(pos)
	var info: Dictionary = world.get_hex_info(hex)
	if info.is_empty():
		return ""
	var bits: Array[String] = [String(info["terrain"]), "%d m" % int(info["elevation"]), _slope_text(info)]
	if not info.get("surveyed", true):
		# MRK-33: only the general map's view of it; units survey what they see.
		bits[0] = "Not surveyed (map: %s)" % String(info["terrain"]).to_lower()
		bits[1] = "about %d m" % int(info["elevation"])
	var pt := _plan_text(info, hex)
	if pt != "":
		bits.insert(0, pt)
	if info.get("major_road", false): bits.append("main road")
	elif info.get("road", false): bits.append("road")
	if info.get("rail", false): bits.append("railway")
	if info.get("bridge", false): bits.append("bridge")
	elif info.get("river", false): bits.append("river")
	var civ := civilian_at(pos)
	if civ >= 0:
		bits.insert(0, _civilian_text(civ))
	if info.has("settlement"):
		bits.append("%s (pop. %s)" % [info["settlement"], hud._thousands(int(info["population"]))])
	else:
		bits.append(String(info["place"]))
	var ll: Vector2 = world.world_to_lonlat(pos)
	var where := "Hex %d,%d" % [hex.x, hex.y]
	if not is_nan(ll.x):
		where += "  %.3f°%s %.3f°%s" % [absf(ll.y), "N" if ll.y >= 0 else "S", absf(ll.x), "E" if ll.x >= 0 else "W"]
	if tools.show_km_grid:
		where += "  GR " + world.get_grid_ref(pos)
	return "%s   %s" % [where, "  ·  ".join(bits)]


## The civilian (MRK-34) under a map point, -1 none: within its counter, the top one of a stack.
func civilian_at(wp: Vector2) -> int:
	if not show_civilians:
		return -1
	var best := -1
	var best_d := overlay.counter_size() * 0.62 * 0.6 / camera.zoom.x
	for i in civ_snapshot.size() / CIV_STRIDE:
		var o := i * CIV_STRIDE
		var d := Vector2(civ_snapshot[o + 2], civ_snapshot[o + 3]).distance_to(wp)
		if d < best_d:
			best_d = d
			best = int(civ_snapshot[o])
	return best


func _civilian_text(id: int) -> String:
	var ci: Dictionary = world.get_civilian_info(id)
	if ci.is_empty():
		return ""
	var t := "Civilian %s" % ci["name"]
	if String(ci["home"]) != "":
		t += " from " + String(ci["home"])
	if String(ci["dest"]) != "" and String(ci["state"]) == "driving":
		t += (", turned back to " if ci["fleeing"] else " to ") + String(ci["dest"])
	return t + ", " + String(ci["state"])


# --- Counter display: glide, fire effects, labels ---------------------------------------

func _glide_at(g: Array, now: int) -> Vector2:
	var t := clampf((now - int(g[2])) / GLIDE_MS, 0.0, 1.0)
	t = t * t * (3.0 - 2.0 * t) # ease in and out
	return (g[0] as Vector2).lerp(g[1], t)


func _refresh_snapshot() -> void:
	snapshot = world.get_units_snapshot()
	civ_snapshot = world.get_civilians_snapshot()
	_update_display_positions()


## The simulation moves a unit a whole hex at a time; the counter glides there in a
## quarter second and then sits in the centre of the hex it occupies.
func _update_display_positions() -> void:
	var n := snapshot.size() / stride
	disp.resize(n)
	disp_row.clear()
	var now := Time.get_ticks_msec()
	for i in n:
		var o := i * stride
		var id := int(snapshot[o])
		disp_row[id] = i
		var p := Vector2(snapshot[o + 3], snapshot[o + 4])
		if (int(snapshot[o + 7]) & 2) != 0: # last-seen marker: no movement to show
			disp[i] = p
			glide.erase(id)
			continue
		var g: Array = glide.get(id, [])
		if g.is_empty():
			g = [p, p, now - int(GLIDE_MS)]
			glide[id] = g
		elif g[1] != p:
			var cur := _glide_at(g, now)
			g = [p, p, now - int(GLIDE_MS)] if cur.distance_to(p) > 1600.0 else [cur, p, now]
			glide[id] = g
		disp[i] = _glide_at(g, now)


## Fire effects from the snapshot: a tracer from a visible shooter to its target, shell
## bursts for artillery, and incoming fire on own units from shooters the player can't see.
func _detect_fire_effects() -> void:
	var n := snapshot.size() / stride
	var now_ms := Time.get_ticks_msec()
	var now_min := world.get_time_minutes()
	var row := {}
	for i in n:
		row[int(snapshot[i * stride])] = i
	var shown_targets := {}
	for i in n:
		var o := i * stride
		var id := int(snapshot[o])
		var fired := int(snapshot[o + 14])
		if fired < -100000:
			continue # not visible to the player
		if not fire_seen.has(id):
			fire_seen[id] = fired # first sight: remember, don't replay old shots
			continue
		var prev: int = fire_seen[id]
		fire_seen[id] = fired
		if fired <= prev or now_min - fired > 3:
			continue
		var tid := int(snapshot[o + 15])
		if not row.has(tid):
			continue
		var j: int = row[tid]
		if (int(snapshot[j * stride + 7]) & 2) != 0:
			continue
		var kind := "arty" if int(snapshot[o + 2]) == 5 else "shot"
		fx.append({"k": kind, "a": disp[i], "b": disp[j], "t0": now_ms, "side": int(snapshot[o + 1]),
			"puffs": _puffs()})
		shown_targets[tid] = true
	for i in n:
		var o := i * stride
		if int(snapshot[o + 1]) != 0:
			continue
		var id := int(snapshot[o])
		var hit_at := int(snapshot[o + 16])
		if not targeted_seen.has(id):
			targeted_seen[id] = hit_at
			continue
		var prev: int = targeted_seen[id]
		targeted_seen[id] = hit_at
		if hit_at <= prev or now_min - hit_at > 3 or shown_targets.has(id):
			continue
		fx.append({"k": "incoming", "a": disp[i], "b": disp[i], "t0": now_ms, "side": 1, "puffs": _puffs()})
	while fx.size() > 160:
		fx.pop_front()


## Where a unit's counter is drawn right now (gliding between hexes, or its hex centre).
func display_position(id: int) -> Vector2:
	if disp_row.has(id) and int(disp_row[id]) < disp.size():
		return disp[disp_row[id]]
	return unit_position(id)


func _puffs() -> PackedVector2Array:
	var out := PackedVector2Array()
	for k in 6:
		out.append(Vector2(randf() - 0.5, randf() - 0.5))
	return out


## Short label for an own counter: "1Tk", "2Mc", "HQ", "Bty".
func short_name(id: int) -> String:
	if short_names.has(id):
		return short_names[id]
	var info: Dictionary = world.get_unit_info(id)
	var nm := String(info.get("name", ""))
	var abbr := {"HQ": "HQ", "Tank Plt": "Tk", "Mech Plt": "Mc", "Rifle Plt": "Rf", "Recon Sect": "Rc", "Arty Bty": "Bty"}
	var tn := String(info.get("type_name", ""))
	var s: String = abbr.get(tn, nm.substr(0, 3))
	if info.has("carrier_name"):
		s = "McD" # a mech platoon's squads on foot
	if s != "HQ" and s != "Bty" and nm.length() > 0 and nm[0].is_valid_int():
		s = nm[0] + s
	short_names[id] = s
	return s


# --- Order of battle ---------------------------------------------------------------------

## Reads the order of battle and works out who answers to whom. The links come from the rules'
## own chain of command (MurksWorld.get_oob: team members to their leader, the rest to the
## company HQ), so the panel and the blue highlight show the chain the command delay runs on.
func _refresh_oob() -> void:
	oob_rows = world.get_oob()
	oob_children = {}
	var alive := {}
	for r in oob_rows:
		if r["alive"]:
			alive[int(r["id"])] = true
	for r in oob_rows:
		var par := int(r["parent"])
		if r["alive"] and not r["militia"] and par >= 0 and alive.has(par):
			if not oob_children.has(par):
				oob_children[par] = []
			oob_children[par].append(int(r["id"]))
	_update_oob_under()
	hud.show_oob(oob_rows, selected, oob_under, oob_children)


## Everything under a selected HQ or team leader, all the way down.
func _update_oob_under() -> void:
	oob_under = {}
	for id in selected:
		if oob_children.has(id):
			_collect_under(id, oob_under)


func _collect_under(id: int, out: Dictionary) -> void:
	for c in oob_children.get(id, []):
		if not out.has(c):
			out[c] = true
			_collect_under(int(c), out)


## Units moved in the order of battle panel (MRK-36): under an HQ, into a team, back under the
## company HQ, and/or to a place in the list. Takes effect at once, like forming a team.
func _on_oob_drop(ids: Array, target: int, how: String, ref: int, after: bool) -> void:
	if ids.is_empty():
		return
	var pids := PackedInt32Array()
	for i in ids:
		pids.append(int(i))
	if how != "":
		var code: int = {"hq": 0, "team": 1, "company": 2}.get(how, -1)
		var res: Dictionary = world.oob_assign(pids, target, code)
		var why := String(res["why"])
		if int(res["changed"]) == 0 and why != "" and not why.begins_with("Already"):
			hud.show_toast(why)
			return
	if ref >= 0:
		# Keep the moved units in the order they had: the first next to ref, each next after it.
		var prev := ref
		for k in pids.size():
			if pids[k] == ref:
				continue
			world.oob_move(pids[k], prev, after if prev == ref else true)
			prev = pids[k]
	_refresh_snapshot()
	_refresh_oob()
	_refresh_selection_panel()


## A row picked in the order of battle panel.
func _on_oob_pick(id: int, how: String) -> void:
	var row := {}
	for r in oob_rows:
		if int(r["id"]) == id:
			row = r
	if how == "company":
		_select_company_of(id)
		hud.oob_sel_seen = selected.duplicate() # picked in the panel: don't scroll it
		return
	if row.is_empty() or not row["alive"]:
		return
	# Squads aboard their vehicles are not on the map: pick the vehicles.
	if row["embarked"] and int(row["parent"]) >= 0:
		id = int(row["parent"])
	selected_holding = -1
	match how:
		"add":
			if selected.has(id):
				selected.erase(id)
			else:
				selected.append(id)
		"command":
			var under := {}
			_collect_under(id, under)
			var ids: Array[int] = [id]
			for u in under:
				if disp_row.has(int(u)):
					ids.append(int(u))
			selected = ids
			camera.position = unit_position(id)
			if ids.size() > 1:
				hud.show_toast("%s and the %d unit%s under it selected." % [row["name"], ids.size() - 1, "" if ids.size() == 2 else "s"])
		_:
			selected = [id]
	hud.oob_sel_seen = selected.duplicate() # picked in the panel: it is already in view
	_update_oob_under()
	_refresh_selection_panel()


# --- Objectives, end of the game, quick save -------------------------------------------

func _check_outcome() -> void:
	var obj: Dictionary = world.get_objectives()
	hud.set_objectives(obj)
	var oc := int(obj["outcome"])
	if oc != 0 and oc != outcome_shown:
		outcome_shown = oc
		pause("")
		hud.show_end_screen(obj, FileAccess.file_exists(SAVE_FILE))


func _on_end_choice(choice: String) -> void:
	hud.end_panel.visible = false
	match choice:
		"restart":
			# The contract goes back to the title screen; the three-way starts again at once.
			scenario_kind = world.get_scenario()
			skip_title = scenario_kind != 0
			sandbox_mode = false
			get_tree().reload_current_scene()
		"load": quick_load()
		"quit": get_tree().quit()


func quick_save() -> void:
	var bytes: PackedByteArray = world.save_state()
	var f := FileAccess.open(SAVE_FILE, FileAccess.WRITE)
	if bytes.is_empty() or f == null:
		hud.show_toast("Could not save the game.", 4.0)
		return
	f.store_buffer(bytes)
	f.close()
	hud.show_toast("Saved (%s). F9 loads it." % world.get_time_string(), 3.0)


func quick_load() -> void:
	if not FileAccess.file_exists(SAVE_FILE):
		hud.show_toast("No quick save yet. F5 saves.", 3.0)
		return
	var err: String = world.load_state(FileAccess.get_file_as_bytes(SAVE_FILE))
	overlay._veh_cache.clear()
	if err != "":
		hud.show_toast("Could not load the save: " + err, 5.0)
		return
	tools.refresh_marks()
	tools.clear_ruler()
	speed_index = 0
	hud.set_speed(0, false)
	event_log.clear()
	hud.set_events(event_log)
	pings.clear()
	selected.clear()
	los_for = -1
	glide.clear()
	fx.clear()
	wrecks.clear()
	fire_seen.clear()
	targeted_seen.clear()
	outcome_shown = int(world.get_objectives()["outcome"])
	hud.end_panel.visible = false
	_refresh_snapshot()
	var hq := world.get_unit_info(0)
	if not hq.is_empty() and hq["alive"]:
		selected = [0]
		camera.position = world.hex_to_world(hq["hex"])
	sandbox_mode = world.is_sandbox()
	scenario_kind = world.get_scenario()
	_refresh_sandbox_panel()
	_refresh_oob()
	_check_outcome()
	hud.show_toast("Loaded the quick save (%s). Paused." % world.get_time_string(), 4.0)


# --- Automated check of the menus: real input events and menu picks, checked against the sim. ---

func _run_uitest() -> void:
	var res := [0, 0] # passed, failed
	var check := func(ok: bool, what: String) -> void:
		res[0 if ok else 1] += 1
		print("UITEST %s  %s" % ["PASS" if ok else "FAIL", what])
	var vs := get_viewport_rect().size
	await _frames(3)

	check.call(hud.title_screen.visible and hud.is_modal(), "title screen up at start")
	_push_key(KEY_SPACE)
	await _frames(2)
	check.call(speed_index == 0, "Space does nothing behind the title screen")
	hud.menu_action.emit("start")
	await _frames(2)
	check.call(not hud.title_screen.visible and not hud.is_modal(), "New campaign leaves the title screen")

	# The situation window: time, nearest major town, weather and visibility.
	await _frames(8)
	var wx0: Dictionary = world.get_weather()
	check.call(hud.situation_panel.visible and hud.sit_time.text == "06:00" and hud.sit_date.text == "Friday 14 April 1989",
		"the situation window shows the time and date (%s, %s)" % [hud.sit_time.text, hud.sit_date.text])
	check.call(hud.sit_place.text.contains("Sulechów"), "it names the major town nearest the view (%s)" % hud.sit_place.text)
	check.call(hud.sit_weather.text.begins_with(String(wx0["name"]).capitalize()) and hud.sit_weather.text.contains("visibility"),
		"it gives the weather and visibility (%s)" % hud.sit_weather.text)
	var wx_was := int(wx0["kind"])
	var wet_was := float(wx0["wet"])
	check.call(bool(wx0.get("real", false)) and String(wx0.get("station", "")) == "Zielona Góra" and hud.sit_ground.text.contains("Zielona Góra, 1989 report"),
		"the weather is the real 1989 report from Zielona Góra (%s)" % hud.sit_ground.text.replace("\n", " / "))
	check.call(int(wx0["kind"]) == 0 and float(wx0["vis_km"]) >= 15.0, "14 April 1989, 06:00: clear, %.0f km" % float(wx0["vis_km"]))
	world.set_weather(3, 0.8) # fog on sodden ground
	await _frames(8)
	check.call(hud.sit_weather.text.begins_with("Fog") and hud.sit_weather.text.contains("very poor"), "fog: visibility very poor (%s)" % hud.sit_weather.text)
	check.call(hud.sit_ground.text.begins_with("Ground sodden") and hud.sit_ground.text.contains("wheels +"), "sodden ground and what it costs off-road (%s)" % hud.sit_ground.text)
	check.call(night_tint.color != Color.WHITE, "the map is greyed under fog")
	var spot_fog := float(world.get_unit_info(_own_selected_or_first()).get("spot_range_km", 0.0))
	world.set_weather(0, 0.0)
	await _frames(4)
	var spot_clear := float(world.get_unit_info(_own_selected_or_first()).get("spot_range_km", 0.0))
	check.call(spot_fog > 0.0 and spot_fog < spot_clear * 0.3, "the unit panel's spotting range falls in fog (%.1f km vs %.1f km)" % [spot_fog, spot_clear])
	world.set_weather(wx_was, wet_was)
	world.set_weather_station(int(wx0.get("station_index", -1)))
	await _frames(2)

	# Fire support: a call for fire from the recon section, blind fire from the battery, pools.
	var rc := -1
	var bty := -1
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 1]) != 0:
			continue
		var tp := int(snapshot[i * stride + 2])
		if tp == 4 and rc < 0: rc = int(snapshot[i * stride])
		if tp == 5 and bty < 0: bty = int(snapshot[i * stride])
	var xf := get_viewport().get_canvas_transform()
	var rc_hex: Vector2i = world.get_unit_info(rc)["hex"]
	var aim := rc_hex + Vector2i(2, 0)
	selected = [rc]
	_refresh_selection_panel()
	await _frames(2)
	_push_click(MOUSE_BUTTON_RIGHT, xf * world.hex_to_world(aim))
	await _frames(3)
	var fs_sub := _submenu_of(hud.order_popup, "Fire support")
	check.call(fs_sub != null and _menu_pick(fs_sub, "Call for fire here"), "the order menu has Fire support > Call for fire here")
	hud.order_popup.hide()
	await _frames(2)
	var call_ok := false
	for q in world.get_fire_requests():
		if int(q["caller"]) == rc and q["player"] and Vector2i(q["hex"]) == aim:
			call_ok = true
	check.call(call_ok, "the recon section's call for fire is in the pool")
	selected = [bty]
	_refresh_selection_panel()
	await _frames(2)
	var far := Vector2i(world.get_unit_info(bty)["hex"]) + Vector2i(8, 0)
	_push_click(MOUSE_BUTTON_RIGHT, xf * world.hex_to_world(far))
	await _frames(3)
	fs_sub = _submenu_of(hud.order_popup, "Fire support")
	check.call(fs_sub != null and _menu_pick(fs_sub, "Fire here blind (guns)"), "with the battery selected: Fire here blind (guns)")
	hud.order_popup.hide()
	await _frames(2)
	var blind_ok := false
	for q in world.get_fire_requests():
		if int(q["gun"]) == bty and q["blind"]:
			blind_ok = true
	check.call(blind_ok, "blind fire goes straight to the battery")
	fire_requests = world.get_fire_requests()
	await _frames(2)
	check.call(not fire_requests.is_empty(), "the calls are drawn on the map (%d)" % fire_requests.size())
	selected = [rc]
	_refresh_selection_panel()
	await _frames(2)
	_push_click(MOUSE_BUTTON_RIGHT, xf * world.hex_to_world(aim))
	await _frames(3)
	var st_sub := _submenu_of(hud.order_popup, "Standing orders")
	var pool_sub := _submenu_of(st_sub, "Fire support pool") if st_sub != null else null
	check.call(pool_sub != null and _menu_pick(pool_sub, "Pool 2") and int(world.get_unit_info(rc).get("fs_pool", 0)) == 2,
		"Standing orders > Fire support pool > Pool 2 moves the recon section to pool 2")
	hud.order_popup.hide()
	world.set_fs_pool(rc, 1)
	# No-fire areas: offered under Mark here, armed with Shift+F; a call into one is refused.
	selected = [rc]
	_refresh_selection_panel()
	_push_click(MOUSE_BUTTON_RIGHT, xf * world.hex_to_world(aim))
	await _frames(3)
	var here_sub := _submenu_of(hud.order_popup, "Map here")
	var nfa_menu := _submenu_of(here_sub, "Mark here") if here_sub != null else null
	var has_nfa := false
	if nfa_menu != null:
		for k in nfa_menu.item_count:
			if nfa_menu.get_item_text(k) == "No-fire area": has_nfa = true
	check.call(has_nfa, "Mark here offers No-fire area")
	hud.order_popup.hide()
	_push_shift_key(KEY_F)
	await _frames(2)
	check.call(tools.tool == "mark_4", "Shift+F arms a no-fire area")
	tools.cancel()
	var nfa_i: int = world.add_marking(4, "NFA test", PackedVector2Array([world.hex_to_world(aim)]))
	tools.refresh_marks()
	await _frames(2)
	_push_click(MOUSE_BUTTON_RIGHT, xf * world.hex_to_world(aim))
	await _frames(3)
	fs_sub = _submenu_of(hud.order_popup, "Fire support")
	if fs_sub != null:
		_menu_pick(fs_sub, "Call for fire here")
	hud.order_popup.hide()
	await _frames(2)
	check.call(hud.toast.text.contains("no-fire area"), "a call into the no-fire area is refused (%s)" % hud.toast.text)
	world.remove_marking(nfa_i)
	tools.refresh_marks()
	# The FSCC panel (Shift+I): the battery and the calls; Cancel from the panel.
	_push_shift_key(KEY_I)
	await _frames(4)
	check.call(hud.fscc_panel.visible and hud.fscc_text.text.contains(String(world.get_unit_info(bty)["name"])),
		"Shift+I opens the FSCC panel with the battery")
	var call_id := -1
	for q in world.get_fire_requests():
		if q["blind"]:
			call_id = int(q["id"])
	check.call(call_id > 0 and hud.fscc_text.text.contains("cancel_%d" % call_id), "it lists the blind fire call with a Cancel link")
	hud.fscc_action.emit("cancel_%d" % call_id)
	await _frames(2)
	var still := false
	for q in world.get_fire_requests():
		if int(q["id"]) == call_id: still = true
	check.call(not still, "Cancel in the panel drops the call")
	# Fire plans: a TRP, New fire plan from the panel, create, fire, delete.
	var trp_i: int = world.add_marking(2, "TRP 01", PackedVector2Array([world.hex_to_world(Vector2i(world.get_unit_info(bty)["hex"]) + Vector2i(10, 2))]))
	tools.refresh_marks()
	hud.fscc_action.emit("newplan")
	await _frames(3)
	check.call(hud.plan_dialog.visible and hud.plan_trps.get_child_count() >= 1 and hud.is_modal(), "New fire plan opens the dialog with the TRPs ticked")
	hud.plan_name.text = "Plan Test"
	hud._on_plan_create()
	await _frames(3)
	var plans: Array = world.get_fire_plans()
	check.call(not hud.plan_dialog.visible and plans.size() == 1 and String(plans[0]["name"]) == "Plan Test" and (plans[0]["targets"] as Array).size() >= 1,
		"Create plan makes it, on call, on the TRP")
	_refresh_fscc()
	await _frames(2)
	var pid := int(plans[0]["id"]) if plans.size() > 0 else -1
	check.call(hud.fscc_text.text.contains("planfire_%d" % pid), "the panel lists the plan with Fire now")
	hud.fscc_action.emit("planfire_%d" % pid)
	await _frames(2)
	var planned := false
	for q in world.get_fire_requests():
		if q.get("planned", false): planned = true
	check.call(planned, "Fire now calls the plan's fire into the pool")
	hud.fscc_action.emit("plandel_%d" % pid)
	await _frames(2)
	check.call(world.get_fire_plans().is_empty(), "Delete removes the plan")
	world.remove_marking(trp_i)
	tools.refresh_marks()
	_push_shift_key(KEY_I)
	await _frames(2)
	check.call(not hud.fscc_panel.visible, "Shift+I closes it")
	for q in world.get_fire_requests():
		world.cancel_fire_request(int(q["id"]))
	await _frames(2)

	# Officers: the panel names the unit's officer; Ctrl+right-click sends a move insisted on, and
	# More orders > Insist does the same for an order on its way.
	selected = [rc]
	_refresh_selection_panel()
	await _frames(2)
	var rc_info: Dictionary = world.get_unit_info(rc)
	check.call(rc_info.has("officer") and hud.unit_text.text.contains(String(rc_info["officer"])),
		"the unit panel names the officer (%s, %s)" % [rc_info.get("officer", "?"), rc_info.get("temperament", "?")])
	var ev := InputEventMouseButton.new()
	ev.button_index = MOUSE_BUTTON_RIGHT
	ev.ctrl_pressed = true
	ev.position = xf * world.hex_to_world(rc_hex + Vector2i(3, 0))
	ev.global_position = ev.position
	ev.pressed = true
	get_viewport().push_input(ev)
	var up := ev.duplicate() as InputEventMouseButton
	up.pressed = false
	get_viewport().push_input(up)
	await _frames(3)
	check.call(bool(world.get_unit_info(rc).get("insist", false)), "Ctrl+right-click sends a move insisted on")
	world.order_hold(rc)
	await _frames(2)

	# Right-click a hex with the whole company selected: the order menu opens; pick Road march here.
	_select_company_of(0)
	var own := _own_selected()
	_push_click(MOUSE_BUTTON_RIGHT, vs * Vector2(0.3, 0.45))
	await _frames(3)
	check.call(hud.order_popup.visible, "right-click opens the order menu")
	check.call(_menu_pick(hud.order_popup, "Road march here"), "order menu has Road march here")
	hud.order_popup.hide()
	var all_road := true
	for id in own:
		var inf: Dictionary = world.get_unit_info(id)
		all_road = all_road and inf.get("pending", false) and String(inf.get("pending_kind", "")) == "Road march"
	check.call(all_road and own.size() >= 5, "Road march here reaches all %d units of the company" % own.size())
	check.call(move_mode == -1, "nothing armed after a menu order")

	# Arm an assault with R: the next right-click sends it at once, no menu.
	selected = [1]
	_push_key(KEY_R)
	await _frames(1)
	check.call(move_mode == 3, "R arms an assault")
	_push_click(MOUSE_BUTTON_RIGHT, vs * Vector2(0.25, 0.3))
	await _frames(3)
	var inf1: Dictionary = world.get_unit_info(1)
	check.call(not hud.order_popup.visible and String(inf1.get("pending_kind", "")) == "Assault", "armed right-click sends the assault without a menu")
	check.call(move_mode == -1, "the armed order is used up")

	# Esc: cancels an armed order first, then opens and closes the pause menu (clock stops, resumes).
	_push_key(KEY_Q)
	_push_key(KEY_ESCAPE)
	await _frames(1)
	check.call(move_mode == -1 and not hud.pause_screen.visible, "Esc cancels an armed road march")
	set_speed(2)
	_push_key(KEY_ESCAPE)
	await _frames(1)
	check.call(hud.pause_screen.visible and speed_index == 0, "Esc opens the pause menu and stops the clock")
	_push_key(KEY_ESCAPE)
	await _frames(1)
	check.call(not hud.pause_screen.visible and speed_index == 2, "Esc again resumes at the same speed")
	set_speed(0)

	# Panel dropdowns send the same commands as the keys.
	hud.roe_opt.item_selected.emit(2)
	inf1 = world.get_unit_info(1)
	check.call(inf1.get("stance_pending", false) and int(inf1.get("pending_roe", -1)) == 2, "Fire dropdown: hold fire on its way")
	hud.standoff_opt.item_selected.emit(3) # 2 km
	inf1 = world.get_unit_info(1)
	check.call(int(inf1.get("pending_standoff", -1)) == 4, "Stand-off dropdown: 2 km on its way")

	# Menu bar: View > Hex grid toggles the grid.
	var grid_was: bool = map_view.show_grid
	var view := hud.menu_buttons["View"] as MenuButton
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Hex grid"), "View menu has Hex grid")
	view.get_popup().hide()
	check.call(map_view.show_grid != grid_was, "View > Hex grid toggles the grid")

	# Map visuals (MRK-29): the ground is painted by the terrain shader, with roads, rivers and
	# railways as chunk meshes over it. F6 and the View menu switch the painted textures off
	# and on; the View menu switches natural terrain edges; the grid fades in with the zoom.
	var zoom_was := camera.zoom
	camera.zoom = Vector2.ONE * 0.08   # 40 px per hex
	for i in 10:
		map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
		await get_tree().process_frame
	var tmat: ShaderMaterial = map_view.terrain_mat
	check.call(map_view.ground.material == tmat and tmat.shader != null and tmat.get_shader_parameter("hex_data") != null,
		"the ground is painted by the terrain shader")
	var line_meshes := 0
	for mi in map_view.chunks.values():
		line_meshes += (mi as MeshInstance2D).mesh.get_surface_count()
	check.call(map_view.chunk_root.visible and line_meshes > 0, "roads, rivers and railways are drawn over it (%d chunk meshes)" % line_meshes)
	if not map_view.show_grid:
		_on_toggle("Grid")   # the check above left it switched off
		await _frames(2)
	check.call(float(tmat.get_shader_parameter("grid_alpha")) > 0.0, "the hex grid shows at 40 px per hex")
	await RenderingServer.frame_post_draw
	var painted := get_viewport().get_texture().get_image()
	_push_key(KEY_F6)
	await _frames(3)
	check.call(not map_view.show_detail and float(tmat.get_shader_parameter("detail")) == 0.0, "F6 switches the painted textures off")
	await RenderingServer.frame_post_draw
	var flat_img := get_viewport().get_texture().get_image()
	var differ := 0
	for y in range(120, 780, 6):
		for x in range(40, 1560, 6):
			if absf(painted.get_pixel(x, y).v - flat_img.get_pixel(x, y).v) > 0.04:
				differ += 1
	check.call(differ > 2000, "the painted textures change the picture (%d of 27,940 sampled pixels)" % differ)
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Painted terrain textures (off: flat colours)"), "View menu has Painted terrain textures")
	view.get_popup().hide()
	await _frames(2)
	check.call(map_view.show_detail and float(tmat.get_shader_parameter("detail")) == 1.0, "View > Painted terrain textures turns them back on")
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Natural terrain edges (off: crisp hex borders)"), "View menu has Natural terrain edges")
	view.get_popup().hide()
	await _frames(2)
	check.call(not map_view.natural_edges and float(tmat.get_shader_parameter("edge_noise")) == 0.0, "crisp hex borders on request")
	_on_toggle("Edges")
	await _frames(2)
	check.call(map_view.natural_edges and float(tmat.get_shader_parameter("edge_noise")) > 0.0, "natural edges back on")
	check.call(float(tmat.get_shader_parameter("step_alpha")) > 0.0, "elevation step lines show at 40 px per hex")
	await RenderingServer.frame_post_draw
	var stepped := get_viewport().get_texture().get_image()
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Elevation step lines"), "View menu has Elevation step lines")
	view.get_popup().hide()
	await _frames(3)
	check.call(not map_view.show_steps and float(tmat.get_shader_parameter("step_alpha")) == 0.0, "step lines off on request")
	await RenderingServer.frame_post_draw
	var unstepped := get_viewport().get_texture().get_image()
	var step_px := 0
	for y in range(120, 780, 3):
		for x in range(40, 1560, 3):
			if absf(stepped.get_pixel(x, y).v - unstepped.get_pixel(x, y).v) > 0.03:
				step_px += 1
	check.call(step_px > 20, "the step lines mark hex edges where the height band changes (%d sampled pixels)" % step_px)
	_on_toggle("Steps")
	await _frames(2)
	# Elevation tint: on by default, View menu entry, and it changes the picture.
	check.call(map_view.show_tint and float(tmat.get_shader_parameter("tint_alpha")) > 0.0 and tmat.get_shader_parameter("height_avg") != null,
		"the elevation tint is on, with the local average height loaded")
	await RenderingServer.frame_post_draw
	var tint_on_img := get_viewport().get_texture().get_image()
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Elevation tint (higher ground lighter)"), "View menu has Elevation tint")
	view.get_popup().hide()
	await _frames(3)
	check.call(not map_view.show_tint and float(tmat.get_shader_parameter("tint_alpha")) == 0.0, "elevation tint off on request")
	await RenderingServer.frame_post_draw
	var untinted := get_viewport().get_texture().get_image()
	var tint_px := 0
	for y in range(120, 780, 6):
		for x in range(40, 1560, 6):
			if absf(tint_on_img.get_pixel(x, y).v - untinted.get_pixel(x, y).v) > 0.02:
				tint_px += 1
	check.call(tint_px > 500, "the tint lightens and darkens the ground with its height (%d of 27,940 sampled pixels)" % tint_px)
	_on_toggle("Tint")
	await _frames(2)
	camera.zoom = Vector2.ONE * 0.02   # 10 px per hex
	await _frames(2)
	check.call(float(tmat.get_shader_parameter("grid_alpha")) == 0.0 and map_view.chunk_root.visible, "no grid at 10 px per hex; roads still drawn")
	check.call(map_view.show_steps and float(tmat.get_shader_parameter("step_alpha")) == 0.0, "no step lines at 10 px per hex")
	camera.zoom = zoom_was
	await _frames(2)
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Map legend"), "View menu has Map legend")
	view.get_popup().hide()
	await _frames(2)
	check.call(hud.legend_panel.visible, "the legend opens")
	_push_key(KEY_F1)
	await _frames(2)
	check.call(hud.help_panel.visible and not hud.legend_panel.visible, "opening Controls closes the legend")
	_push_key(KEY_F4)
	await _frames(2)
	check.call(hud.legend_panel.visible and not hud.help_panel.visible, "F4 opens the legend in its place")
	_push_key(KEY_ESCAPE)
	await _frames(2)
	check.call(not hud.legend_panel.visible and not hud.pause_screen.visible, "Esc closes the legend without opening the pause menu")

	# Counters: a fixed share of the hex once the hex is big enough, never smaller than a
	# readable minimum, each showing its unit's most important vehicle; F7 switches to NATO
	# symbols and back.
	var fits := true
	var readable := true
	for z in [0.03, 0.06, 0.12, 0.3]:
		camera.zoom = Vector2.ONE * float(z)
		await _frames(1)
		var hex_w: float = 500.0 * float(z)
		var cs: float = overlay.counter_size()
		if cs < overlay.MIN_COUNTER - 0.01:
			readable = false
		if hex_w * 0.52 >= overlay.MIN_COUNTER:
			# A square of side a fits a pointy-top hex of width w up to a = 0.732 w.
			if cs > hex_w * 0.732 or absf(cs / hex_w - 0.52) > 0.01:
				fits = false
	camera.zoom = zoom_was
	await _frames(2)
	check.call(readable, "counters never shrink below %d px, so the symbol and strength stay readable" % int(overlay.MIN_COUNTER))
	check.call(fits, "close in (60 and 150 px per hex) a counter is 52% of its hex's width and fits inside it")
	check.call(Overlay.classify_equipment("4x T-55A") == "tank" and Overlay.classify_equipment("UAZ-469, R-145 radio") == "jeep"
		and Overlay.classify_equipment("3x BMP-1") == "ifv" and Overlay.classify_equipment("3x BTR-60PB") == "apc_w"
		and Overlay.classify_equipment("4x 2S1 Gvozdika") == "spg" and Overlay.classify_equipment("6x Ural-375D") == "truck"
		and Overlay.classify_equipment("2x BRDM-2") == "recon" and Overlay.classify_equipment("6x D-30, 6x Ural-375D") == "gun"
		and Overlay.classify_equipment("3x 2S19") == "spg" and Overlay.classify_equipment("M240 teams") == ""
		and Overlay.classify_equipment("3 squads of 8 men") == "inf", "equipment names map to the right vehicle, the most important one first")
	check.call(overlay.vehicle_of(0, 0) == "jeep" and overlay.vehicle_of(1, 1) == "tank", "the HQ shows its field car, 1st Tank its T-55")
	check.call(Overlay.classify_equipment(Overlay.strip_brackets("3 squads of 8 men (BMP-1)")) == "inf"
		and Overlay.classify_equipment(Overlay.strip_brackets("35 men, 3x BTR-60PB")) == "apc_w",
		"dismounted squads map to infantry; infantry with its own vehicles maps to the vehicle")
	var foot_ok := false
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 2]) == 3:
			foot_ok = overlay.vehicle_of(int(snapshot[i * stride]), 3) == ""
			break
	check.call(foot_ok, "infantry on foot shows the NATO symbol")
	_push_key(KEY_F7)
	await _frames(2)
	check.call(not overlay.show_vehicles, "F7 switches counters to NATO symbols")
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Vehicles on counters (off: NATO symbols)"), "View menu has Vehicles on counters")
	view.get_popup().hide()
	await _frames(2)
	check.call(overlay.show_vehicles, "View > Vehicles on counters turns them back on")

	# Orders menu > Team > Form team, then the Formation dropdown sets wedge.
	selected = [1, 2, 3]
	_update_orders_state()
	var om := hud.menu_buttons["Orders"] as MenuButton
	om.show_popup()
	await _frames(2)
	var team_sub := _submenu_of(om.get_popup(), "Team")
	check.call(team_sub != null and _menu_pick(team_sub, "Form team from the selection"), "Orders > Team > Form team")
	om.get_popup().hide()
	var teams := _selected_teams()
	check.call(teams.size() == 1, "a team is formed from three units")
	_update_orders_state()
	hud.shape_opt.item_selected.emit(3)
	check.call(teams.size() == 1 and int(_team(teams[0]).get("shape", -1)) == 3, "Formation dropdown: wedge")
	# A member's own order detaches it when it arrives; Rejoin puts it back (MRK-22).
	var member := -1
	for id in [1, 2, 3]:
		if String(world.get_unit_info(id).get("group_role", "")) == "in formation":
			member = id
	var mhex: Vector2i = world.get_unit_info(member).get("hex", Vector2i.ZERO)
	var mdelay: int = world.order_move(member, mhex + Vector2i(6, 0), 0)
	check.call(mdelay > 0 and String(world.get_unit_info(member).get("group_role", "")) == "in formation",
		"a solo order to a team member leaves it in formation while the order travels")
	world.advance(mdelay + 2, 500.0)
	check.call(String(world.get_unit_info(member).get("group_role", "")) == "detached", "when the order arrives the member is detached")
	selected = [member]
	_update_orders_state()
	check.call(hud.rejoin_button.visible and bool(hud.ord["detached"]), "the unit panel offers Rejoin")
	_on_command("rejoin")
	world.advance(60, 500.0)
	check.call(String(world.get_unit_info(member).get("group_role", "")) == "in formation", "Rejoin team puts it back in formation")
	selected = [1, 2, 3]

	# Holdings: the home town's panel, Raise militia, a supply route from its stores to the trains, cancel.
	selected.clear()
	holdings = world.get_holdings()
	var home_id := -1
	for hd in holdings:
		if hd.get("own", false) and int(hd["kind"]) == 0:
			home_id = int(hd["id"])
	check.call(home_id >= 0, "the company holds its home town")
	camera.position = world.get_holding(home_id)["pos"]
	camera.zoom = Vector2.ONE * 0.06
	await _frames(3)
	var marker_hit := false
	for hm in overlay.drawn_holdings:
		if int(hm["id"]) == home_id:
			_push_click(MOUSE_BUTTON_LEFT, (hm["rect"] as Rect2).get_center())
			marker_hit = true
	await _frames(3)
	check.call(marker_hit and selected_holding == home_id and hud.holding_panel.visible, "clicking the pennant opens the holding panel")
	hud.train_button.pressed.emit()
	await _frames(1)
	check.call(bool(world.get_holding(home_id).get("training", false)), "Raise militia starts training")
	_on_command("route_%d_-1" % home_id)
	routes = world.get_supply_routes()
	check.call(routes.size() == 1 and int(routes[0]["source"]) == home_id and int(routes[0]["dest"]) < 0 and show_supply,
		"a route from the town's stores to the trains is set and the supply overlay comes on")
	var truck := -1
	for id in _all_own_ids():
		if int(world.get_unit_info(id).get("convoy_route", -1)) >= 0:
			truck = id
	check.call(truck >= 0 and not world.is_orderable(truck), "the supply column is on the route and takes no orders")
	_push_click(MOUSE_BUTTON_RIGHT, get_viewport_rect().size * 0.5)
	await _frames(3)
	var place_sub := _submenu_of(hud.order_popup, "Requisition")
	check.call(hud.order_popup.visible and place_sub != null, "right-click in the town offers Requisition")
	# Replacements (MRK-10): requisition the town's men into the pool; they fill squads at the trains.
	var men_item := -1
	if place_sub != null:
		for i in place_sub.item_count:
			if place_sub.get_item_text(i).begins_with("Men"):
				men_item = i
	check.call(men_item >= 0 and place_sub.get_item_tooltip(men_item).contains("fill knocked-out infantry squads at the trains"),
		"Requisition > Men says the men fill squads at the trains")
	hud.order_popup.hide()
	var rifle := -1
	for id in _all_own_ids():
		var ri: Dictionary = world.get_unit_info(id)
		if int(ri["type"]) == 3 and not ri.has("carrier_name") and int(ri["elements_active"]) == int(ri["elements_max"]):
			rifle = id
	check.call(rifle >= 0 and not world.get_unit_info(rifle).has("squads_short") and hud._replacements_line(world.get_unit_info(rifle)) == "",
		"a rifle platoon at full strength shows no replacements line")
	var short_line: String = hud._replacements_line({"squads_short": 2, "replace_men": 12, "replacements_pool": 40,
		"replace_per_hour": 1.0, "at_trains": true, "trains_km": 1.5})
	check.call(short_line.contains("2 squads short (12 men each)") and short_line.contains("filling at the trains, 1 squad an hour"),
		"a platoon short of squads at the trains reads: filling, 1 squad an hour")
	var rlist: Array = world.get_supply_routes()
	_on_command("cancel_route_%d" % (int(rlist[0]["id"]) if not rlist.is_empty() else 0))
	rlist = world.get_supply_routes()
	check.call(not rlist.is_empty() and not rlist[0]["active"] and String(rlist[0].get("state_name", "")).begins_with("Returning"),
		"the route can be cancelled: the column returns")
	# Requisition needs a unit halted in the place: bring the HQ into town, then Requisition > Men.
	var hq_id := -1
	for id in _all_own_ids():
		if int(world.get_unit_info(id)["type"]) == 0:
			hq_id = id
	world.order_move(hq_id, world.get_holding(home_id)["hex"], 0)
	for i in 48:
		if world.get_holding(home_id).get("can_levy", false):
			break
		world.advance(10, 500.0)
	await _frames(2)
	_push_click(MOUSE_BUTTON_RIGHT, get_viewport_rect().size * 0.5)
	await _frames(3)
	place_sub = _submenu_of(hud.order_popup, "Requisition")
	var pool_before := int(world.get_stats().get("replacements", 0))
	var picked := false
	if place_sub != null and hud.order_popup.visible:
		for i in place_sub.item_count:
			if place_sub.get_item_text(i).begins_with("Men") and not picked:
				picked = _menu_pick(place_sub, place_sub.get_item_text(i))
	await _frames(2)
	var pool_after := int(world.get_stats().get("replacements", 0))
	check.call(picked and pool_after > pool_before, "Requisition > Men puts the town's volunteers in the replacement pool (%d men)" % pool_after)
	hud.order_popup.hide()
	camera.zoom = Vector2.ONE * 0.03

	# Right-click menu with nothing selected: map commands only (a frame after the last menu closed).
	selected.clear()
	selected_holding = -1
	await _frames(2)
	_push_click(MOUSE_BUTTON_RIGHT, vs * Vector2(0.5, 0.5))
	await _frames(3)
	var has_move := false
	for i in hud.order_popup.item_count:
		has_move = has_move or hud.order_popup.get_item_text(i).ends_with(" here") and \
			not (hud.order_popup.get_item_text(i) in ["Centre the map here", "Measure from here", "Mark here"])
	check.call(hud.order_popup.visible and not has_move, "nothing selected: map menu without move orders")
	hud.order_popup.hide()

	# Topographic mode (MRK-23 / MRK-29): contour lines printed into the painted ground by the
	# terrain shader from the baked height raster (20 m close in, 100 m further out, 500 m
	# on the whole map), with height figures. F8 and the View menu toggle it.
	check.call(world.has_contours() and map_view.has_relief(), "the map's relief file is loaded for hill shading and contours")
	var cam_was := camera.position
	camera.position = world.hex_to_world(Vector2i(900, 1330))   # hill country south of Wroclaw
	camera.zoom = Vector2.ONE * 0.06   # 30 px per hex
	for i in 6:
		map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
		await get_tree().process_frame
	await RenderingServer.frame_post_draw
	var plain := get_viewport().get_texture().get_image()
	_push_key(KEY_F8)
	for i in 6:
		map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
		await get_tree().process_frame
	var topo_labels := 0
	for entry in map_view.relief_labels.values():
		topo_labels += (entry["labels"] as PackedFloat32Array).size() / 4 + (entry["spots"] as PackedFloat32Array).size() / 3
	var tm: ShaderMaterial = map_view.terrain_mat
	check.call(map_view.show_topo and map_view.topo_lod == 0 and is_equal_approx(float(tm.get_shader_parameter("contour_interval")), 20.0),
		"F8 prints contours every 20 m close in")
	check.call(topo_labels > 0, "100 m contours and summits carry heights (%d)" % topo_labels)
	await RenderingServer.frame_post_draw
	var with_lines := get_viewport().get_texture().get_image()
	var changed := 0
	for y in range(120, 780, 6):
		for x in range(40, 1560, 6):
			if absf(with_lines.get_pixel(x, y).v - plain.get_pixel(x, y).v) > 0.04:
				changed += 1
	check.call(changed > 800, "the contours show in the hills (%d of 27,940 sampled pixels differ)" % changed)
	# The readout of surveyed ground (the hills are far from the company, so it is shown known for
	# this check; unsurveyed ground reads the general map's smoothed slope, MRK-33).
	var steep_unsurveyed: Dictionary = world.get_hex_info(Vector2i(900, 1330))
	world.set_reveal_terrain(true)
	var steep: Dictionary = world.get_hex_info(Vector2i(900, 1330))
	var flat: Dictionary = world.get_hex_info(world.world_to_hex(cam_was))
	world.set_reveal_terrain(false)
	check.call(float(steep["slope_percent"]) > float(flat["slope_percent"]) and _slope_text(steep).contains("down to the") ,
		"the hex readout gives the slope: hills \"%s\", home \"%s\"" % [_slope_text(steep), _slope_text(flat)])
	check.call(not steep_unsurveyed.get("surveyed", true) and float(steep_unsurveyed["slope_percent"]) < float(steep["slope_percent"]),
		"unsurveyed, the same hills read gentler: the general map's heights (%.0f%% against %.0f%%)" %
		[float(steep_unsurveyed["slope_percent"]), float(steep["slope_percent"])])
	camera.zoom = Vector2.ONE * 0.024   # 12 px per hex
	await _frames(3)
	check.call(map_view.topo_lod == 1 and is_equal_approx(float(tm.get_shader_parameter("contour_interval")), 100.0), "further out the contours are 100 m apart")
	camera.zoom = Vector2.ONE * 0.003   # whole-map view
	await _frames(3)
	check.call(map_view.topo_lod == 2 and is_equal_approx(float(tm.get_shader_parameter("contour_interval")), 500.0), "on the whole-map view they are 500 m apart")
	view.show_popup()
	await _frames(2)
	check.call(_menu_pick(view.get_popup(), "Topographic map: contour lines and heights"), "View menu has Topographic map")
	view.get_popup().hide()
	await _frames(2)
	check.call(not map_view.show_topo and float(tm.get_shader_parameter("contour_interval")) == 0.0, "View > Topographic map turns it off again")
	camera.position = cam_was
	camera.zoom = zoom_was
	await _frames(2)

	# Planning map (MRK-25): modes from the Tools menu, F10 and the panel; each tints the
	# ground; the status bar gives the mode's figure; Look from here sets the line-of-sight
	# point and a higher eye sees at least as much.
	var cam_keep := camera.position
	camera.zoom = Vector2.ONE * 0.05
	for i in 4:
		map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
		await get_tree().process_frame
	await RenderingServer.frame_post_draw
	var no_plan := get_viewport().get_texture().get_image()
	var tools_menu := hud.menu_buttons["Tools"] as MenuButton
	tools_menu.show_popup()
	await _frames(2)
	var plan_menu := _submenu_of(tools_menu.get_popup(), "Planning map")
	check.call(plan_menu != null and _menu_pick(plan_menu, "Going: tracked"), "Tools > Planning map > Going: tracked")
	tools_menu.get_popup().hide()
	await _frames(3)
	var ptm: ShaderMaterial = map_view.terrain_mat
	check.call(plan_mode == 1 and int(ptm.get_shader_parameter("plan_mode")) == 1 and hud.plan_panel.visible,
		"going mode on: tint loaded in %.0f ms, panel shown" % map_view.plan_build_ms)
	await RenderingServer.frame_post_draw
	var going_img := get_viewport().get_texture().get_image()
	var tinted := 0
	for y in range(120, 780, 6):
		for x in range(40, 1560, 6):
			if no_plan.get_pixel(x, y).to_html() != going_img.get_pixel(x, y).to_html() and absf(no_plan.get_pixel(x, y).h - going_img.get_pixel(x, y).h) > 0.02:
				tinted += 1
	check.call(tinted > 5000, "the going tint changes the picture (%d of 27,940 sampled pixels)" % tinted)
	var home_info: Dictionary = world.get_hex_info(world.world_to_hex(cam_keep))
	var going_line := _plan_text(home_info, world.world_to_hex(cam_keep))
	check.call(going_line.begins_with("going tracked") or going_line.begins_with("impassable"), "status bar gives the going: \"%s\"" % going_line)
	check.call(hud.plan_keys.get_child_count() >= 5, "the panel lists the going key (%d rows)" % hud.plan_keys.get_child_count())
	var modes_seen: Array = [plan_mode]
	for i in 4:
		_push_key(KEY_F10)
		await _frames(2)
		modes_seen.append(plan_mode)
	check.call(modes_seen == [1, 2, 3, 4, 5], "F10 steps through the modes %s" % str(modes_seen))
	hud.plan_pick.select(4)
	hud.plan_pick.item_selected.emit(4)
	await _frames(2)
	check.call(plan_mode == MapView.PLAN_COVER, "the panel's selector picks Cover and concealment")
	# Line of sight: right-click > Look from here on a lookout in the hills.
	var lookout := _lookout_near(Vector2i(900, 1330), 16)
	camera.position = world.hex_to_world(lookout)
	await _frames(2)
	selected = []
	_open_order_menu(get_viewport_rect().size * 0.5)
	await _frames(2)
	check.call(_menu_pick(hud.order_popup, "Look from here (line of sight)"), "right-click menu has Look from here")
	hud.order_popup.hide()
	await _frames(2)
	check.call(plan_mode == MapView.PLAN_SIGHT and sight_from == world.world_to_hex(menu_world_pos) and int(ptm.get_shader_parameter("plan_mode")) == 2,
		"Look from here switches to line of sight from that hex")
	var seen_3m := int(sight_view.get("seen", 0))
	hud.plan_eye_pick.select(3)
	hud.plan_eye_pick.item_selected.emit(3)
	await _frames(2)
	var seen_30m := int(sight_view.get("seen", 0))
	check.call(seen_3m > 0 and seen_30m >= seen_3m, "a 30 m eye sees at least as much as 3 m (%d vs %d of %d hexes)" % [seen_30m, seen_3m, int(sight_view.get("total", 0))])
	check.call(_plan_text(world.get_hex_info(lookout), lookout) == "seen from the point", "the point itself reads \"seen from the point\"")
	hud.plan_eye_pick.select(1)
	hud.plan_eye_pick.item_selected.emit(1)
	_push_key(KEY_F10)
	await _frames(2)
	check.call(plan_mode == 0 and int(ptm.get_shader_parameter("plan_mode")) == 0 and not hud.plan_panel.visible, "F10 after line of sight turns the planning map off")
	camera.position = cam_keep
	camera.zoom = zoom_was
	await _frames(2)

	# Order of battle panel: the HQ selected marks everything under it; rows select units.
	_refresh_oob()
	check.call(hud.oob_panel.visible and show_oob, "the order of battle panel is up by default")
	selected = [0]
	_refresh_oob()
	var company_ids: Array[int] = []
	for r in oob_rows:
		if r["alive"] and not r["militia"] and not r["embarked"] and int(r["id"]) != 0 and int(r["formation_id"]) == int(world.get_unit_info(0)["formation_id"]):
			company_ids.append(int(r["id"]))
	var all_under := company_ids.size() >= 5
	for id in company_ids:
		all_under = all_under and oob_under.has(id)
	check.call(all_under and not oob_under.has(0), "HQ selected: all %d units of the company under it are marked" % company_ids.size())
	check.call(hud.oob_items.has(0) and hud.oob_items.has(1) and (hud.oob_items[1] as TreeItem).get_custom_bg_color(0) == hud.OOB_SUB_BG
		and (hud.oob_items[0] as TreeItem).get_custom_bg_color(0) == hud.OOB_SEL_BG, "panel rows: the HQ amber, the units under it blue")
	check.call((hud.oob_items[1] as TreeItem).get_parent() == hud.oob_items[0], "a platoon sits under the HQ in the tree")
	var under_drawn := false
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride]) == 1:
			under_drawn = overlay._row_item(i * stride, i).get("under", false)
	check.call(under_drawn, "the counters under the HQ carry the blue mark")
	# A real click on a row selects that unit (and a platoon commands nobody: no marks).
	var row2: TreeItem = hud.oob_items.get(2, null)
	var row_hit := false
	if row2 != null:
		hud.oob_tree.scroll_to_item(row2)
		await _frames(2)
		var rr := hud.oob_tree.get_item_area_rect(row2)
		_push_click(MOUSE_BUTTON_LEFT, hud.oob_tree.get_global_transform() * (rr.position + Vector2(40, rr.size.y * 0.5)))
		await _frames(2)
		row_hit = selected == [2]
	check.call(row_hit and oob_under.is_empty(), "clicking a row selects that unit")
	hud.oob_pick.emit(0, "command")
	await _frames(1)
	check.call(selected.size() == company_ids.size() + 1 and selected[0] == 0, "double-click on the HQ selects it and all %d under it" % company_ids.size())
	# A team: its leader marks its members only.
	var tm_ids := PackedInt32Array([1, 2, 4])
	var tg := world.create_group(tm_ids, 1)
	_refresh_oob()
	selected = [1]
	_update_oob_under()
	_refresh_oob()
	var on_map_under := 0 # 2nd Mech's squads ride aboard (under it, but not on the map)
	for u in oob_under:
		if disp_row.has(int(u)):
			on_map_under += 1
	check.call(tg >= 0 and on_map_under == 2 and oob_under.has(2) and oob_under.has(4)
		and (hud.oob_items[2] as TreeItem).get_parent() == hud.oob_items[1], "team leader selected: its members (under it in the tree) are marked")
	world.disband_group(tg)
	_push_key(KEY_F11)
	await _frames(1)
	check.call(not hud.oob_panel.visible, "F11 hides the order of battle")
	_push_key(KEY_F11)
	await _frames(1)
	check.call(hud.oob_panel.visible, "F11 shows it again")
	selected = [0]
	_refresh_oob()
	# Planning tools (MRK-26): the km grid, the ruler by Ctrl+drag with its travel times and
	# profile, markings placed with the keys and the right-click menu, renamed, saved, deleted.
	var cam_tools := camera.position
	camera.position = world.hex_to_world(Vector2i(900, 1330))
	camera.zoom = Vector2.ONE * 0.05
	selected = []
	await _frames(3)
	var tools_mb: MenuButton = hud.menu_buttons.get("Tools")
	check.call(tools_mb != null, "the top bar has a Tools menu")
	if tools_mb != null:
		hud._fill_tools(tools_mb.get_popup())
		var tool_items: Array[String] = []
		for i in tools_mb.get_popup().item_count:
			tool_items.append(tools_mb.get_popup().get_item_text(i))
		check.call("Ruler" in tool_items and "Phase line" in tool_items and "1 km grid and grid references" in tool_items,
			"Tools lists the ruler, the grid and the markings")
	_push_shift_key(KEY_G)
	await _frames(2)
	check.call(tools.show_km_grid and bool(hud.toggle_state.get("KmGrid", false)), "Shift+G turns the 1 km grid on")
	var gr: String = world.get_grid_ref(camera.position)
	var gre := RegEx.create_from_string("^\\d\\d/\\d\\d \\d\\d\\d \\d\\d\\d$")
	check.call(gre.search(gr) != null, "grid reference at the centre: GR %s" % gr)
	# Ruler: Ctrl+drag 300 px due east.
	var vc := get_viewport_rect().size * 0.5
	var p1 := vc + Vector2(-150, 40)
	var p2 := p1 + Vector2(300, 0)
	_push_ctrl_drag(p1, p2)
	await _frames(3)
	var want_m := 300.0 / camera.zoom.x
	var got_m := tools.ruler_a.distance_to(tools.ruler_b)
	check.call(tools.ruler_on and not tools.ruler_live and absf(got_m - want_m) < 2.0 and hud.ruler_panel.visible,
		"Ctrl+drag measures %.2f km (screen says %.2f km)" % [got_m / 1000.0, want_m / 1000.0])
	check.call(hud.ruler_line.text.begins_with("%.2f km" % (got_m / 1000.0)) and hud.ruler_line.text.contains("090° grid (1600 mils)"),
		"panel: \"%s\"" % hud.ruler_line.text)
	var e0: Dictionary = tools.est[0] if tools.est.size() == 3 else {}
	check.call(e0.get("found", false) and float(e0["minutes"]) > 0.0 and hud.ruler_rows[0].text.begins_with("Tracked"),
		"travel time by the rules' route search: \"%s\"" % (hud.ruler_rows[0].text if hud.ruler_rows.size() > 0 else ""))
	var e2: Dictionary = tools.est[2] if tools.est.size() == 3 else {}
	check.call(e2.get("found", false) and float(e2["minutes"]) > float(e0.get("minutes", 1.0e9)), "on foot takes longer than tracked")
	var prof_km: PackedFloat32Array = tools.profile.get("km", PackedFloat32Array())
	check.call(prof_km.size() > 10 and int(tools.profile.get("block", -3)) >= -2 and hud.ruler_chart.visible,
		"straight-line profile: %d hexes, sight %s" % [prof_km.size(), "clear" if int(tools.profile.get("block", -3)) == -1 else "blocked"])
	var a_hex := world.world_to_hex(tools.ruler_a)
	var b_hex := world.world_to_hex(tools.ruler_b)
	var vsh: Dictionary = world.get_viewshed(a_hex, tools.eye_m())
	if not vsh.is_empty() and a_hex.distance_to(b_hex) < 20:
		var vo: Vector2i = vsh["origin"]
		var vsz: Vector2i = vsh["size"]
		var vl := b_hex - vo
		var seen_b: bool = (vsh["mask"] as PackedByteArray)[vl.y * vsz.x + vl.x] == 2
		check.call(seen_b == (int(tools.profile["block"]) == -1), "the profile's sight line agrees with the line-of-sight mode")
	hud.ruler_src_route.pressed.emit()
	await _frames(2)
	var rkm: PackedFloat32Array = tools.profile.get("km", PackedFloat32Array())
	check.call(tools.profile_src == "route" and int(tools.profile.get("block", 0)) == -3 and rkm.size() >= 2 and
		absf(rkm[rkm.size() - 1] - float(e0.get("km", -1.0))) < 0.05, "profile along the tracked route (%.1f km)" % (rkm[rkm.size() - 1] if rkm.size() > 0 else -1.0))
	hud.ruler_mode_pick.select(1)
	hud.ruler_mode_pick.item_selected.emit(1)
	await _frames(2)
	check.call(tools.est_mode == 1 and tools.est.size() == 3, "the panel's mode picks road march for the estimate")
	_push_key(KEY_ESCAPE)
	await _frames(2)
	check.call(not tools.ruler_on and not hud.ruler_panel.visible and not hud.pause_screen.visible, "Esc takes the ruler off the map")
	# Markings.
	var marks_before := tools.marks.size()
	_push_shift_key(KEY_O)
	await _frames(1)
	_push_click(MOUSE_BUTTON_LEFT, vc + Vector2(-60, -40))
	await _frames(2)
	check.call(hud.ask_panel.visible and hud.ask_edit.text == "OBJ 1", "Shift+O and a click ask for the objective's name (\"%s\")" % hud.ask_edit.text)
	hud.ask_edit.text = "OBJ WOLF"
	hud.ask_edit.text_submitted.emit(hud.ask_edit.text)
	await _frames(2)
	_push_shift_key(KEY_T)
	await _frames(1)
	_push_click(MOUSE_BUTTON_LEFT, vc + Vector2(120, -80))
	await _frames(2)
	_push_shift_key(KEY_P)
	await _frames(1)
	for q in [Vector2(-200, 60), Vector2(-40, 90), Vector2(160, 70)]:
		_push_click(MOUSE_BUTTON_LEFT, vc + q)
		await _frames(1)
	_push_key(KEY_ENTER)
	await _frames(2)
	check.call(hud.ask_panel.visible and hud.ask_edit.text == "PL 1", "Enter finishes the phase line and asks its name")
	hud.ask_edit.text = "PL RED"
	hud._ask_done(true)
	await _frames(2)
	menu_world_pos = _screen_to_world(vc + Vector2(40, 140))
	_open_order_menu(vc + Vector2(40, 140))
	await _frames(2)
	var mark_sub := _submenu_of(hud.order_popup, "Mark here")
	check.call(mark_sub != null and _menu_pick(mark_sub, "Note"), "right-click > Mark here > Note")
	hud.order_popup.hide()
	await _frames(2)
	hud.ask_edit.text = "Bridge out"
	hud._ask_done(true)
	await _frames(3)
	var kinds: Array = []
	for mk in tools.marks:
		kinds.append(int(mk["kind"]))
	check.call(tools.marks.size() == marks_before + 4 and kinds.slice(marks_before) == [0, 2, 1, 3] and
		String(tools.marks[marks_before]["name"]) == "OBJ WOLF" and String(tools.marks[marks_before + 1]["name"]) == "TRP 01" and
		(tools.marks[marks_before + 2]["points"] as PackedVector2Array).size() == 3,
		"objective, TRP 01, a 3-point phase line and a note are on the map")
	# Right-click the objective: rename it.
	var obj_screen: Vector2 = get_viewport().get_canvas_transform() * (tools.marks[marks_before]["points"] as PackedVector2Array)[0]
	_open_order_menu(obj_screen)
	await _frames(2)
	check.call(_menu_pick(hud.order_popup, "Rename"), "right-click on the objective offers Rename")
	hud.order_popup.hide()
	await _frames(2)
	hud.ask_edit.text = "OBJ BEAR"
	hud._ask_done(true)
	await _frames(2)
	check.call(String(tools.marks[marks_before]["name"]) == "OBJ BEAR", "renamed to OBJ BEAR")
	# Saved with the game: save, clear, load.
	var blob: PackedByteArray = world.save_state()
	world.clear_markings()
	tools.refresh_marks()
	var lerr: String = world.load_state(blob)
	tools.refresh_marks()
	check.call(lerr == "" and tools.marks.size() == marks_before + 4, "markings come back with a load (%d)" % tools.marks.size())
	_open_order_menu(obj_screen)
	await _frames(2)
	check.call(_menu_pick(hud.order_popup, "Delete"), "right-click on the objective offers Delete")
	hud.order_popup.hide()
	await _frames(2)
	check.call(tools.marks.size() == marks_before + 3, "the objective is deleted")
	_push_shift_key(KEY_G)
	await _frames(1)
	check.call(not tools.show_km_grid, "Shift+G turns the grid off again")
	camera.position = cam_tools
	camera.zoom = zoom_was
	await _frames(2)

	# Sandbox (MRK-31): title buttons, the panel, Place by Ins and a click, Esc, Del, Shift+Del,
	# the start time, the hostile AI and Show all hostiles.
	check.call(hud.title_new_game.disabled and hud.title_campaign.disabled and not hud.title_sandbox.disabled,
		"title screen: New game and Campaign greyed out, Sandbox available")
	check.call(not hud.sandbox_panel.visible, "no sandbox panel in the contract")
	check.call(not hud.title_three_way.disabled and world.get_scenario() == 0 and
		not bool(world.get_objectives().get("three_way", true)), "title screen: Three-way available; this game is the contract")
	check.call(not hud.title_test.disabled and hud.title_test.text == "Test scenario" and hud.title_test.tooltip_text.contains("engineer") and
		not bool(world.get_objectives().get("test", true)), "title screen: Test scenario available (HQ, tank, mech, engineers)")
	_push_key(KEY_INSERT)
	await _frames(1)
	check.call(sbx_tool == "", "Ins does nothing outside the sandbox")
	var sbx_cam := camera.position
	var sbx_zoom := camera.zoom
	selected = [0]
	camera.position = unit_position(0)
	camera.zoom = Vector2.ONE * 0.06
	hud.menu_action.emit("sandbox")
	await _frames(3)
	check.call(world.is_sandbox() and hud.sandbox_panel.visible and hud.objective_label.text.contains("Sandbox"),
		"Sandbox: the panel is up and the contract line reads \"Sandbox: no victory or defeat\"")
	if not world.is_clock_started():
		hud.sbx_day.select(2)
		hud.sbx_day.item_selected.emit(2)
		await _frames(1)
		check.call(int(world.get_objectives()["time_minutes"]) / 1440 == 2, "start day set to 16 April before the clock moves")
	else:
		hud.sbx_day.item_selected.emit(3)
		await _frames(1)
		check.call(hud.sbx_day.disabled and int(world.get_objectives()["time_minutes"]) / 1440 != 3, "start time locked: the clock has moved")
	var n_units: int = world.get_oob().size()
	_push_key(KEY_INSERT)
	await _frames(1)
	check.call(sbx_tool == "place" and hud.sbx_place.button_pressed, "Ins arms the Place tool")
	var vcs := get_viewport_rect().size * 0.5
	_push_click(MOUSE_BUTTON_LEFT, vcs + Vector2(140, 60))
	await _frames(2)
	var placed := selected[0] if selected.size() == 1 else -1
	var pinfo: Dictionary = world.get_unit_info(placed) if placed >= 0 else {}
	check.call(placed > 0 and String(pinfo.get("name", "")).begins_with("S Tank") and world.get_oob().size() == n_units + 1,
		"a click puts an own tank platoon down (\"%s\") and it joins the order of battle" % pinfo.get("name", ""))
	hud.sbx_side.select(1)
	hud.sbx_side.item_selected.emit(1)
	hud.sbx_kind.select(2)
	hud.sbx_kind.item_selected.emit(2)
	_push_click(MOUSE_BUTTON_LEFT, vcs + Vector2(-160, -40))
	await _frames(2)
	var hostile := -1
	_refresh_snapshot()
	for i in snapshot.size() / stride:
		var hid := int(snapshot[i * stride])
		if int(snapshot[i * stride + 1]) == 1 and hid == placed + 1 and int(snapshot[i * stride + 2]) == 3:
			hostile = hid # the next id after the tank: a hostile rifle platoon (type 3, infantry)
	check.call(hostile >= 0, "a hostile rifle platoon is placed and drawn (Show all hostiles is on)")
	_push_key(KEY_ESCAPE)
	await _frames(1)
	check.call(sbx_tool == "" and not hud.pause_screen.visible, "Esc ends the Place tool first")
	selected = [placed]
	_push_key(KEY_DELETE)
	await _frames(2)
	check.call(not bool(world.get_unit_info(placed).get("alive", true)) and world.get_oob().size() == n_units, "Del takes the selected unit off the map")
	# Order of battle moves (MRK-36): a second HQ is placed; 2nd Tank dragged onto it in the panel
	# (real mouse drag), back under the company HQ from the right-click menu, dropped on 1st Tank
	# to form a team, the team leader put under the second HQ with its team, 2nd Mech dropped
	# between rows (before 1st Tank, under the second HQ). Put back afterwards.
	var u0hex: Vector2i = world.get_unit_info(0)["hex"]
	var hq2 := int(world.sandbox_place(0, 5, u0hex + Vector2i(3, 1)))
	var oob_parent := func(id: int) -> int:
		for r in world.get_oob():
			if int(r["id"]) == id:
				return int(r["parent"])
		return -99
	selected = [0]
	_refresh_oob()
	hud._oob_fold_all(false)
	await _frames(2)
	var row_pos := func(id: int, dy := 0.5) -> Vector2:
		var it: TreeItem = hud.oob_items.get(id, null)
		if it == null:
			return Vector2(-1, -1)
		var rr := hud.oob_tree.get_item_area_rect(it)
		return hud.oob_tree.get_global_transform() * (rr.position + Vector2(60, rr.size.y * dy))
	var moves_ok := hq2 > 0 and bool(world.get_unit_info(2).get("alive", false))
	if moves_ok:
		await _push_drag(row_pos.call(2), row_pos.call(hq2))
		await _frames(2)
	check.call(moves_ok and oob_parent.call(2) == hq2 and (hud.oob_items[2] as TreeItem).get_parent() == hud.oob_items[hq2],
		"OOB: 2nd Tank dragged onto the second HQ answers to it")
	if moves_ok:
		_push_click(MOUSE_BUTTON_RIGHT, row_pos.call(2))
		await _frames(2)
		var picked_back := hud.oob_menu.visible and _menu_pick(hud.oob_menu, "Back under the company HQ")
		await _frames(2)
		check.call(picked_back and oob_parent.call(2) == 0, "OOB: right-click > Back under the company HQ")
		await _push_drag(row_pos.call(2), row_pos.call(1))
		await _frames(2)
		var g1 := int(world.get_unit_info(1).get("group_id", -1))
		check.call(oob_parent.call(2) == 1 and g1 >= 0, "OOB: 2nd Tank dropped on 1st Tank forms a team under it")
		hud.oob_drop.emit([1], hq2, "hq", -1, false)
		await _frames(1)
		check.call(oob_parent.call(1) == hq2 and oob_parent.call(2) == 1, "OOB: the team leader goes under the second HQ with its team")
		await _push_drag(row_pos.call(4), row_pos.call(1, 0.08))
		await _frames(2)
		var order: Array = []
		for r in world.get_oob():
			order.append(int(r["id"]))
		check.call(oob_parent.call(4) == hq2 and order.find(4) < order.find(1), "OOB: 2nd Mech dropped between rows: before 1st Tank, under the second HQ")
		# Put back: everyone under the company HQ, team disbanded, 2nd Mech in its place, HQ removed.
		world.oob_assign(PackedInt32Array([1, 2, 4]), -1, 2)
		world.disband_group(int(world.get_unit_info(1).get("group_id", -1)))
		world.oob_move(4, 3, true)
	if hq2 > 0:
		selected = [hq2]
		_push_key(KEY_DELETE)
		await _frames(2)
	selected.clear()
	_refresh_oob()
	if hostile >= 0:
		_push_shift_key(KEY_DELETE)
		await _frames(1)
		check.call(sbx_tool == "delete", "Shift+Del arms click-to-delete")
		var hp: Vector2 = get_viewport().get_canvas_transform() * display_position(hostile)
		_push_click(MOUSE_BUTTON_LEFT, hp)
		await _frames(2)
		check.call(not bool(world.get_unit_info(hostile).get("alive", true)), "a click deletes the hostile")
		_push_key(KEY_ESCAPE)
		await _frames(1)
	# Civilians (MRK-34): side Civilian, a bus placed by a click, drawn, named on hover, deleted by Shift+Del.
	hud.sbx_side.select(2)
	hud.sbx_side.item_selected.emit(2)
	await _frames(1)
	check.call(hud.sbx_kind.item_count == hud.SBX_CIV_KINDS.size() and hud.sbx_kind.get_item_text(1) == "Bus",
		"sandbox side Civilian lists the civilian kinds")
	hud.sbx_kind.select(1)
	hud.sbx_kind.item_selected.emit(1)
	_push_key(KEY_INSERT)
	await _frames(1)
	var n_civ := civ_snapshot.size() / CIV_STRIDE
	_push_click(MOUSE_BUTTON_LEFT, vcs + Vector2(60, 120))
	await _frames(2)
	_refresh_snapshot()
	var bus := -1
	for i in civ_snapshot.size() / CIV_STRIDE:
		if int(civ_snapshot[i * CIV_STRIDE + 1]) == 1:
			bus = int(civ_snapshot[i * CIV_STRIDE])
	check.call(bus >= 0 and civ_snapshot.size() / CIV_STRIDE == n_civ + 1, "a click puts a civilian bus on the map and it is drawn")
	if bus >= 0:
		var bw := Vector2.ZERO
		for i in civ_snapshot.size() / CIV_STRIDE:
			if int(civ_snapshot[i * CIV_STRIDE]) == bus:
				bw = Vector2(civ_snapshot[i * CIV_STRIDE + 2], civ_snapshot[i * CIV_STRIDE + 3])
		check.call(civilian_at(bw) == bus and _civilian_text(bus).begins_with("Civilian bus"), "hovering it names it (\"%s\")" % _civilian_text(bus))
		_push_key(KEY_ESCAPE)
		await _frames(1)
		_push_shift_key(KEY_DELETE)
		await _frames(1)
		_push_click(MOUSE_BUTTON_LEFT, get_viewport().get_canvas_transform() * bw)
		await _frames(2)
		check.call(world.get_civilian_info(bus).is_empty(), "Shift+Del and a click delete the civilian")
		_push_key(KEY_ESCAPE)
		await _frames(1)
	_push_key(KEY_F12)
	await _frames(1)
	check.call(not show_civilians, "F12 hides civilians")
	_push_key(KEY_F12)
	await _frames(1)
	check.call(show_civilians, "and shows them again")
	hud.sbx_side.select(0)
	hud.sbx_side.item_selected.emit(0)
	hud.sbx_ai.button_pressed = false
	await _frames(1)
	check.call(not world.get_hostile_ai() and hud.objective_label.text.contains("off"), "the Hostile AI box switches the AI off")
	hud.sbx_ai.button_pressed = true
	await _frames(1)
	var fresh_world := world.get_objectives()
	check.call(world.get_hostile_ai() and int(fresh_world["outcome"]) == 0, "and on again; no outcome in the sandbox")
	# Terrain intelligence (MRK-33): far from the company the ground is not surveyed, and the
	# status bar says so; the sandbox's Show all terrain lets the company know it all.
	var far_hex := world.world_to_hex(sbx_cam) + Vector2i(200, 0)
	var far_info: Dictionary = world.get_hex_info(far_hex)
	check.call(not far_info.is_empty() and not far_info.get("surveyed", true), "ground 100 km off is not surveyed")
	check.call(_status_text(world.hex_to_world(far_hex)).contains("Not surveyed"), "the status bar reads \"Not surveyed\" there")
	var known_before: float = world.get_surveyed_percent()
	hud.sbx_terrain.button_pressed = true
	await _frames(1)
	check.call(world.get_reveal_terrain() and world.get_hex_info(far_hex).get("surveyed", false) and world.get_surveyed_percent() > 99.9,
		"Show all terrain: the company knows the whole map")
	hud.sbx_terrain.button_pressed = false
	await _frames(1)
	check.call(not world.get_reveal_terrain() and absf(world.get_surveyed_percent() - known_before) < 0.001,
		"and off again: what it had surveyed (%.2f%% of the map)" % known_before)
	camera.position = sbx_cam
	camera.zoom = sbx_zoom
	await _frames(2)

	# Last in the test because it moves the clock: 1st Mech dismounts; the squads take the
	# NATO symbol, the carriers keep their BMP.
	var units_before := snapshot.size() / stride
	var dismount_ok := false
	if world.order_dismount(3) >= 0:
		for k in 40:
			world.advance(1, 200.0)
		_refresh_snapshot()
		for i in snapshot.size() / stride:
			var uid := int(snapshot[i * stride])
			var di: Dictionary = world.get_unit_info(uid)
			if int(snapshot[i * stride + 2]) == 3 and String(di.get("equipment", "")).contains("(BMP-1)"):
				dismount_ok = overlay.vehicle_of(uid, 3) == "" and overlay.vehicle_of(3, 2) == "ifv"
	check.call(dismount_ok, "dismounted squads show the NATO symbol while their BMPs keep the vehicle (units %d -> %d)" % [units_before, snapshot.size() / stride])
	# UI cleanup (MRK-35): docked panels that don't overlap, a short order menu with the rest
	# in submenus, folded sections with summaries, filtered reports.
	_select_company_of(0)
	if not hud.oob_panel.visible:
		_on_toggle("OOB")
	await _frames(4)
	var r_unit := hud.unit_panel.get_global_rect()
	var r_oob := hud.oob_panel.get_global_rect()
	var r_log := hud.log_panel.get_global_rect()
	var r_obj := hud.objective_panel.get_global_rect()
	var screen := Rect2(Vector2.ZERO, get_viewport_rect().size)
	check.call(hud.unit_panel.visible and screen.encloses(r_unit) and screen.encloses(r_oob) and screen.encloses(r_log),
		"docks: unit panel, order of battle and reports lie inside the screen")
	check.call(not r_unit.intersects(r_oob) and not r_unit.intersects(r_log) and not r_oob.intersects(r_log)
		and not r_obj.intersects(r_unit) and not r_obj.intersects(r_oob),
		"docks: no two of contract line, order of battle, unit panel and reports overlap")
	_push_click(MOUSE_BUTTON_RIGHT, vs * Vector2(0.45, 0.5))
	await _frames(3)
	var top_items := 0
	for i in hud.order_popup.item_count:
		if not hud.order_popup.is_item_separator(i):
			top_items += 1
	check.call(hud.order_popup.visible and top_items <= 14 and _submenu_of(hud.order_popup, "More orders") != null
		and _submenu_of(hud.order_popup, "Standing orders") != null and _submenu_of(hud.order_popup, "Map here") != null,
		"right-click menu is short (%d items) with More orders, Standing orders and Map here" % top_items)
	var more_sub := _submenu_of(hud.order_popup, "More orders")
	check.call(more_sub != null and _menu_pick(more_sub, "Regroup on the HQ"), "More orders > Regroup on the HQ")
	hud.order_popup.hide()
	check.call(not hud.standing_body.visible and hud.standing_toggle.text.contains("S/O"),
		"standing orders fold to a summary: %s" % hud.standing_toggle.text)
	hud.standing_toggle.pressed.emit()
	await _frames(2)
	check.call(hud.standing_body.visible and hud.roe_opt.is_visible_in_tree(), "unfolding shows the standing-order dropdowns")
	hud.standing_toggle.pressed.emit()
	var r_unit2 := hud.unit_panel.get_global_rect()
	check.call(screen.encloses(r_unit2), "the unit panel stays on screen with every section unfolded and folded again")
	hud.log_filter_buttons[1].pressed.emit()
	await _frames(2)
	var only_combat := true
	for b in hud.log_box.get_children():
		if b is Button:
			var c: Color = (b as Button).get_theme_color("font_color")
			only_combat = only_combat and (c.r > 0.95 and c.g < 0.9)
	check.call(only_combat, "the Combat filter lists only contacts, fire, losses and withdrawals")
	hud.log_filter_buttons[0].pressed.emit()
	var help := hud.menu_buttons["Help"] as MenuButton
	help.show_popup()
	await _frames(2)
	var zones_was := show_zones
	check.call(_menu_pick(help.get_popup(), "Simulation fidelity zones") and show_zones != zones_was, "Help > Debug > Simulation fidelity zones")
	help.get_popup().hide()
	if show_zones != zones_was:
		_on_toggle("Zones")
	# Wages (MRK-07): the stock bar says how many days the cash pays the men, once it is short,
	# and the tooltip gives the wage bill; both come from the rule's own figures.
	var wage_stats: Dictionary = world.get_stats()
	check.call(float(wage_stats.get("wage_bill", 0.0)) > 0.0 and float(wage_stats.get("days_cash", 0.0)) > 1.0,
		"the stats give the wage bill (%d DM a day) and the days of cash (%.1f)" % [int(wage_stats.get("wage_bill", 0.0)), float(wage_stats.get("days_cash", 0.0))])
	wage_stats["days_cash"] = 2.5
	hud.refresh(world.get_time_string(), world.is_night(), wage_stats, 60, "")
	check.call(hud.stock_label.text.ends_with(" DM (2.5 d)"), "short cash shows its days on the stock bar: \"%s\"" % hud.stock_label.text.right(24))
	check.call(hud.stock_label.tooltip_text.contains("a day at 06:00") and hud.stock_label.tooltip_text.contains("2.5 d of cash"), "the tooltip gives the wage bill and the days of cash")
	wage_stats["days_cash"] = 6.8
	hud.refresh(world.get_time_string(), world.is_night(), wage_stats, 60, "")
	check.call(hud.stock_label.text.ends_with(" DM"), "cash for a week adds nothing to the bar (only under 3 days is shown)")
	# Reinforcements (MRK-07): the panel line and the command, with a tank platoon that loses a vehicle in a
	# sandbox fight; the rules themselves are checked by reinforcements_test.
	check.call(hud._reinforcement_line({}) == "" and hud._reinforcement_line({"vehicles_short": 2}).contains("2 vehicles lost")
		and hud._reinforcement_line({"vehicles_short": 2}).contains("request reinforcements"), "a unit short of vehicles says to request reinforcements")
	var rq_line: String = hud._reinforcement_line({"reinf_count": 2, "reinf_due_in": 3000, "reinf_at_trains": false})
	check.call(rq_line.contains("2 vehicles on the way") and rq_line.contains("2 d 2 h"), "a request on its way reads: 2 vehicles, 2 d 2 h")
	check.call(hud._reinforcement_line({"reinf_count": 1, "reinf_due_in": 0, "reinf_at_trains": false}).contains("waiting at the trains"), "arrived reinforcements wait at the trains for a unit that is away")
	var tank_at: Vector2i = world.get_holding(home_id)["hex"] + Vector2i(6, 4)
	# A fight can knock out a whole platoon in one fire cycle (three tanks, two aimed rounds
	# each), and a unit wiped out asks for nothing: try again with a fresh one, up to five times.
	var own_tank := -1
	for attempt in 5:
		own_tank = world.sandbox_place(0, 1, tank_at + Vector2i(0, attempt * 6))
		# It fights it out (no break-off, no stand-off): its officer's temperament must not
		# decide whether this check gets its lost vehicle.
		world.set_stance(own_tank, 0, 2) # fire at will, never break contact
		world.set_standoff(own_tank, 0)
		world.sandbox_place(1, 1, tank_at + Vector2i(3, attempt * 6)) # one hostile tank platoon
		for i in 600: # minute by minute, so the check catches the first vehicle lost
			if int(world.get_unit_info(own_tank).get("vehicles_short", 0)) > 0 or not world.get_unit_info(own_tank)["alive"]:
				break
			world.advance(1, 500.0)
		if world.get_unit_info(own_tank)["alive"]:
			break
	var tank_info: Dictionary = world.get_unit_info(own_tank)
	check.call(own_tank >= 0 and int(tank_info.get("vehicles_short", 0)) > 0, "a tank platoon in a sandbox fight loses a vehicle (%d short)" % int(tank_info.get("vehicles_short", 0)))
	selected = [own_tank]
	_on_command("reinforce")
	tank_info = world.get_unit_info(own_tank)
	check.call(hud.toast.text.begins_with("Reinforcements requested for 1 unit") and int(tank_info.get("reinf_count", 0)) > 0
		and int(tank_info.get("reinf_due_in", 0)) >= 2 * 1440 and not tank_info.has("vehicles_short"),
		"Request reinforcements asks for the lost vehicles: \"%s\"" % hud.toast.text)
	check.call(hud._reinforcement_line(tank_info).contains("on the way, at the trains in about 2 d") or hud._reinforcement_line(tank_info).contains("on the way, at the trains in about 3 d"),
		"the unit panel says when they should arrive")
	_on_command("reinforce")
	check.call(hud.toast.text.begins_with("Nothing to ask for"), "a second request while one is on its way is refused")
	# Engineers: placed in the sandbox, they build a field garage through the order menu's command;
	# the home town's panel offers to train them from its militia.
	var eng: int = world.sandbox_place(0, 7, world.get_holding(home_id)["hex"] + Vector2i(-8, 6))
	check.call(eng >= 0 and world.get_unit_info(eng).get("engineer", false), "engineers can be placed in the sandbox")
	selected = [eng]
	selected_holding = -1
	await _frames(3)
	check.call(hud.ord.get("can_build", false), "with engineers selected, the order menu offers to build")
	_on_command("build_4")
	var ei: Dictionary = world.get_unit_info(eng)
	check.call(hud.toast.text.begins_with("Building a field garage") and int(ei.get("build_kind", 0)) == 4,
		"Build a field garage here starts the work: \"%s\"" % hud.toast.text)
	check.call(hud._build_line(ei).contains("Building a field garage") and hud._build_line(ei).contains("ready in about"), "the unit panel shows the work and the time left")
	var places_before := world.get_holdings().size()
	var until := int(world.get_time_minutes()) + 24 * 60 + 61
	for i in 400:   # advance stops at pause-worthy events: run until the day is out
		if int(world.get_time_minutes()) >= until:
			break
		world.advance(mini(60, until - int(world.get_time_minutes())), 5000.0)
	var garage := {}
	for hd in world.get_holdings():
		if int(hd["kind"]) == 4:
			garage = hd
	check.call(world.get_holdings().size() == places_before + 1 and not garage.is_empty() and garage.get("own", false),
		"a day later the company has a field garage (%s)" % String(garage.get("name", "none")))
	# Supply depots: engineers on the town's centre hex are told why not (they used to be refused
	# anywhere in a town with only "there is already a place here"); one hex off the centre, still
	# inside the town, the order menu's "Build a supply depot where they stand" starts one.
	var home_hex: Vector2i = world.get_holding(home_id)["hex"]
	# The earlier sandbox fight left hostiles about that would drive into the town: clear them, so
	# a day's building there is not cut short by a fight.
	var uid := 0
	while true:
		var ui: Dictionary = world.get_unit_info(uid)
		if ui.is_empty():
			break
		if int(ui["side"]) != 0 and ui["alive"]:
			world.sandbox_remove(uid)
		uid += 1
	# A place's centre hex with nobody on it: the home town's unless the HQ stands there (main's
	# earlier checks leave it at home), else the nearest town or village whose centre is free.
	var centre_hex := home_hex
	if _units_on_hex(home_hex) > 0:
		var best := 1 << 30
		for hd in world.get_holdings():
			var hh: Vector2i = hd["hex"]
			var d := absi(hh.x - home_hex.x) + absi(hh.y - home_hex.y)
			if int(hd["kind"]) == 0 and d < best and _units_on_hex(hh) == 0:
				best = d
				centre_hex = hh
	var eng_c: int = world.sandbox_place(0, 7, centre_hex)
	selected = [eng_c]
	selected_holding = -1
	await _frames(3)
	var why_c := String(hud.ord.get("build_why", ""))
	check.call(eng_c >= 0 and Vector2i(world.get_unit_info(eng_c)["hex"]) == centre_hex and hud.ord.get("can_build", false) and why_c.contains("centre of"),
		"engineers on a town's centre hex: the reason is known (\"%s\")" % why_c)
	menu_world_pos = world.hex_to_world(centre_hex)
	_open_order_menu(get_viewport_rect().size * 0.5)
	await _frames(2)
	var more_c := _submenu_of(hud.order_popup, "More orders")
	var greyed := false
	var said := false
	if more_c != null:
		for i in more_c.item_count:
			if more_c.get_item_text(i) == "Build a supply depot where they stand":
				greyed = more_c.is_item_disabled(i) and more_c.get_item_tooltip(i).contains("Not here: this is the centre of")
			said = said or more_c.get_item_text(i).begins_with("Can't build here: this is the centre of")
	check.call(greyed and said, "the order menu greys \"Build a supply depot where they stand\" and says why")
	hud.order_popup.hide()
	_on_command("build_5")
	check.call(hud.toast.text.begins_with("Nothing built: this is the centre of"), "the command refused says the same: \"%s\"" % hud.toast.text)
	world.sandbox_remove(eng_c)
	var ring_hex := home_hex + Vector2i(1, 0)
	var eng_r: int = world.sandbox_place(0, 7, ring_hex)
	var at_r: Vector2i = world.get_unit_info(eng_r).get("hex", Vector2i(-1, -1)) if eng_r >= 0 else Vector2i(-1, -1)
	selected = [eng_r]
	await _frames(3)
	check.call(eng_r >= 0 and at_r != home_hex and world.holding_at(at_r) == home_id and String(hud.ord.get("build_why", "")) == "",
		"engineers one hex off the centre, inside the town, may build (\"%s\")" % String(hud.ord.get("build_why", "")))
	menu_world_pos = world.hex_to_world(at_r)
	_open_order_menu(get_viewport_rect().size * 0.5)
	await _frames(2)
	var more_r := _submenu_of(hud.order_popup, "More orders")
	check.call(more_r != null and _menu_pick(more_r, "Build a supply depot where they stand"), "right-click > More orders > Build a supply depot where they stand")
	hud.order_popup.hide()
	await _frames(2)
	var er: Dictionary = world.get_unit_info(eng_r)
	check.call(hud.toast.text.begins_with("Building a supply depot") and int(er.get("build_kind", 0)) == 5,
		"it starts a depot in the town: \"%s\"" % hud.toast.text)
	var depots_before := 0
	for hd in world.get_holdings():
		if int(hd["kind"]) == 5:
			depots_before += 1
	var until_d := int(world.get_time_minutes()) + 24 * 60 + 61
	for i in 400:
		if int(world.get_time_minutes()) >= until_d:
			break
		world.advance(mini(60, until_d - int(world.get_time_minutes())), 5000.0)
	var depot := {}
	for hd in world.get_holdings():
		if int(hd["kind"]) == 5 and Vector2i(hd["hex"]) == at_r:
			depot = hd
	var diag := ""
	if depot.is_empty():
		var er2: Dictionary = world.get_unit_info(eng_r)
		diag = " [eng alive %s hex %s build_kind %s t=%d until=%d;" % [str(er2.get("alive", "?")), str(er2.get("hex", "?")), str(er2.get("build_kind", 0)), int(world.get_time_minutes()), until_d]
		for pe in world.poll_events():
			var tx := String(pe["text"])
			if int(pe["unit"]) == eng_r or tx.contains("epot") or tx.contains("Engineers"):
				diag += " %s: %s;" % [String(pe["time_string"]), tx]
		diag += "]"
	check.call(not depot.is_empty() and depot.get("own", false) and world.holding_at(home_hex) == home_id,
		"a day later the depot stands in the town (%s) and the town keeps its centre%s" % [String(depot.get("name", "none")), diag])
	selected.clear()
	selected_holding = home_id
	await _frames(3)
	check.call(hud.engineers_button.visible, "the home town's panel has Train engineers")
	var seat_hd: Dictionary = world.get_holding(home_id)
	check.call(hud.holding_text.text.contains("Seat of the company:") and seat_hd.has("seat") and
		hud.holding_text.text.contains(String(seat_hd["seat_name"]).capitalize()),
		"the home town's panel shows the seat of the company (%s)" % String(seat_hd.get("seat_name", "?")))
	_on_command("holding_engineers_%d" % home_id)
	check.call(hud.toast.text.begins_with("Engineer course started") or hud.toast.text.begins_with("No engineer course"),
		"Train engineers starts a course or says why not: \"%s\"" % hud.toast.text)
	selected_holding = -1
	# War diary: Shift+D opens it with the entries the HQ has written (the opening one at least,
	# as the clock has moved), newest first; Esc closes it.
	_push_shift_key(KEY_D)
	await _frames(2)
	check.call(hud.diary_panel.visible and world.get_diary_count() >= 1 and hud.diary_count == world.get_diary_count() and
		hud.diary_text.text.contains("takes up its billet in"),
		"Shift+D opens the war diary with its %d entr%s" % [world.get_diary_count(), "y" if world.get_diary_count() == 1 else "ies"])
	_push_key(KEY_ESCAPE)
	await _frames(2)
	check.call(not hud.diary_panel.visible, "Esc closes the war diary")
	print("UITEST done: %d passed, %d failed" % [res[0], res[1]])
	get_tree().quit(1 if res[1] > 0 else 0)


## Alive units of any side standing on hex h.
func _units_on_hex(h: Vector2i) -> int:
	var n := 0
	var uid := 0
	while true:
		var ui: Dictionary = world.get_unit_info(uid)
		if ui.is_empty():
			break
		if ui["alive"] and Vector2i(ui["hex"]) == h:
			n += 1
		uid += 1
	return n


func _frames(n: int) -> void:
	for i in n:
		await get_tree().process_frame


func _push_key(k: Key) -> void:
	for down in [true, false]:
		var ev := InputEventKey.new()
		ev.keycode = k
		ev.physical_keycode = k
		ev.pressed = down
		get_viewport().push_input(ev)


func _push_shift_key(k: Key) -> void:
	for down in [true, false]:
		var ev := InputEventKey.new()
		ev.keycode = k
		ev.physical_keycode = k
		ev.shift_pressed = true
		ev.pressed = down
		get_viewport().push_input(ev)


## Left-button drag from a to b through the GUI (drag and drop between controls).
func _push_drag(a: Vector2, b: Vector2) -> void:
	Input.warp_mouse(a)
	var press := InputEventMouseButton.new()
	press.button_index = MOUSE_BUTTON_LEFT
	press.pressed = true
	press.position = a
	press.global_position = a
	get_viewport().push_input(press)
	await get_tree().process_frame
	var last := a
	for t in [0.1, 0.25, 0.5, 0.75, 1.0]:
		Input.warp_mouse(a.lerp(b, t)) # the drop target follows the real cursor, not only the event
		var mv := InputEventMouseMotion.new()
		mv.position = a.lerp(b, t)
		mv.global_position = mv.position
		mv.button_mask = MOUSE_BUTTON_MASK_LEFT
		mv.relative = mv.position - last
		last = mv.position
		get_viewport().push_input(mv)
		await get_tree().process_frame
	var rel := InputEventMouseButton.new()
	rel.button_index = MOUSE_BUTTON_LEFT
	rel.pressed = false
	rel.position = b
	rel.global_position = b
	get_viewport().push_input(rel)
	await get_tree().process_frame


## Ctrl + left-button drag from a to b (the ruler).
func _push_ctrl_drag(a: Vector2, b: Vector2) -> void:
	var press := InputEventMouseButton.new()
	press.button_index = MOUSE_BUTTON_LEFT
	press.pressed = true
	press.ctrl_pressed = true
	press.position = a
	press.global_position = a
	get_viewport().push_input(press)
	for t in [0.33, 0.66, 1.0]:
		var mv := InputEventMouseMotion.new()
		mv.position = a.lerp(b, t)
		mv.global_position = mv.position
		mv.ctrl_pressed = true
		get_viewport().push_input(mv)
	var rel := InputEventMouseButton.new()
	rel.button_index = MOUSE_BUTTON_LEFT
	rel.pressed = false
	rel.ctrl_pressed = true
	rel.position = b
	rel.global_position = b
	get_viewport().push_input(rel)


func _push_click(button: MouseButton, pos: Vector2) -> void:
	for down in [true, false]:
		var ev := InputEventMouseButton.new()
		ev.button_index = button
		ev.pressed = down
		ev.position = pos
		ev.global_position = pos
		get_viewport().push_input(ev)


## Picks the menu item labelled `text` as a click would; false if there is none or it is disabled.
## Picks the item with this text in a menu or any of its submenus (MRK-35 moved many items
## into submenus; the checks name the item, not the path to it).
func _menu_pick(pm: PopupMenu, text: String) -> bool:
	for i in pm.item_count:
		if pm.get_item_text(i) == text and not pm.is_item_disabled(i):
			pm.id_pressed.emit(pm.get_item_id(i))
			return true
	for i in pm.item_count:
		var sub := pm.get_item_submenu_node(i)
		if sub != null and _menu_pick(sub, text):
			return true
	return false


func _submenu_of(pm: PopupMenu, prefix: String) -> PopupMenu:
	for i in pm.item_count:
		if pm.get_item_text(i).begins_with(prefix) and pm.get_item_submenu_node(i) != null:
			return pm.get_item_submenu_node(i)
	for i in pm.item_count:
		var sub := pm.get_item_submenu_node(i)
		if sub != null:
			var found := _submenu_of(sub, prefix)
			if found != null:
				return found
	return null


# --- Automated check: scripted run that saves screenshots, then quits. ---------------------

## The highest hex of open ground or fields within `r` hexes: a good place to look from.
func _lookout_near(c: Vector2i, r: int) -> Vector2i:
	var best := c
	var best_e := -1.0e9
	for dy in range(-r, r + 1):
		for dx in range(-r, r + 1):
			var h := c + Vector2i(dx, dy)
			var hi: Dictionary = world.get_hex_info(h)
			if hi.is_empty() or not (String(hi["terrain"]) in ["Open ground", "Farmland"]):
				continue
			if float(hi["elevation"]) > best_e:
				best_e = float(hi["elevation"])
				best = h
	return best


## The hex of open ground or fields within `r` hexes that sees the most at 3 m: where a
## commander would put an observation post (screenshots and checks).
## Screenshots of the planning tools: the km grid, a ruler east-north-east from home with its
## routes and profile, and a few markings around it.
func _tools_demo(hq: Vector2) -> void:
	tools.show_km_grid = true
	world.clear_markings()
	world.add_marking(MapTools.MK_OBJECTIVE, "OBJ WOLF", PackedVector2Array([hq + Vector2(8600, -1300)]))
	world.add_marking(MapTools.MK_PHASE, "PL RED", PackedVector2Array([hq + Vector2(3200, -6000), hq + Vector2(3900, -2500),
		hq + Vector2(3400, 1000), hq + Vector2(4200, 4200)]))
	world.add_marking(MapTools.MK_TRP, "TRP 01", PackedVector2Array([hq + Vector2(6100, 400)]))
	world.add_marking(MapTools.MK_NOTE, "Bridge too weak for tanks?", PackedVector2Array([hq + Vector2(1500, -3200)]))
	tools.refresh_marks()
	tools.start_ruler(hq)
	tools.ruler_b = hq + Vector2(8200, -2900)
	tools.finish_ruler()


func _best_lookout(c: Vector2i, r: int) -> Vector2i:
	var best := c
	var best_seen := -1
	for dy in range(-r, r + 1, 2):
		for dx in range(-r, r + 1, 2):
			var h := c + Vector2i(dx, dy)
			var hi: Dictionary = world.get_hex_info(h)
			if hi.is_empty() or not (String(hi["terrain"]) in ["Open ground", "Farmland"]) or int(hi["cover"]) > 0:
				continue
			var seen := int(world.get_viewshed(h, 3.0).get("seen", 0))
			if seen > best_seen:
				best_seen = seen
				best = h
	return best


## --views=<dir>: renders a fixed set of map views without the HUD and quits. A quick way
## to check how the map looks after a change to the terrain shader or the line meshes.
## Extra options: --crisp (crisp hex borders), --flat (painted textures off), --topo.
func _run_views() -> void:
	hud.visible = false
	map_view.build_budget_ms = 1.0e9
	for a in OS.get_cmdline_user_args():
		if a == "--crisp":
			map_view.natural_edges = false
		elif a == "--flat":
			map_view.show_detail = false
		elif a == "--topo":
			map_view.show_topo = true
		elif a.begins_with("--plan="):
			plan_mode = a.substr(7).to_int()
		elif a.begins_with("--eye="):
			sight_eye_index = a.substr(6).to_int()
		elif a == "--tools":
			_tools_demo(world.hex_to_world(world.get_unit_info(0)["hex"]))
			hud.visible = true
	DirAccess.make_dir_recursive_absolute(views_dir)
	var hq: Vector2 = world.hex_to_world(world.get_unit_info(0)["hex"])
	var hills: Vector2 = world.hex_to_world(Vector2i(900, 1330))
	if plan_mode != 0:
		hud.visible = true   # the planning panel is part of what to check
		if plan_mode == MapView.PLAN_SIGHT:
			sight_from = _best_lookout(world.world_to_hex(hq), 14)
		set_plan_mode(plan_mode)
		print("Views: planning mode %d built in %.0f ms" % [plan_mode, map_view.plan_build_ms])
	var views := [["v1_hills_30px", hills, 0.06], ["v2_hills_10px", hills, 0.02], ["v3_home_25px", hq, 0.05],
		["v4_home_70px", hq + Vector2(3000, -1500), 0.14], ["v5_town_150px", hq + Vector2(900, 300), 0.3],
		["v6_region_3px", hills, 0.006], ["v7_hills_80px", hills + Vector2(-2500, 1200), 0.16]]
	selected = []
	for v in views:
		camera.position = v[1]
		camera.zoom = Vector2.ONE * float(v[2])
		_refresh_snapshot()
		for i in 3:
			map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
			overlay.queue_redraw()
			await get_tree().process_frame
		await RenderingServer.frame_post_draw
		get_viewport().get_texture().get_image().save_png(views_dir.path_join(String(v[0]) + ".png"))
		print("Views: saved %s" % v[0])
	# The average colour of each painted ground type at ~10 m per pixel: the far-zoom
	# palette (base_color in core/src/render_data.cpp) should match these.
	var layer := CanvasLayer.new()
	layer.layer = 5
	add_child(layer)
	var rect := ColorRect.new()
	rect.position = Vector2.ZERO
	rect.size = Vector2(800, 800)
	var sm := ShaderMaterial.new()
	sm.shader = MapView.TERRAIN_SHADER
	sm.set_shader_parameter("swatch_size", 8000.0)
	sm.set_shader_parameter("metres_per_pixel", 10.0)
	rect.material = sm
	layer.add_child(rect)
	for code in [0, 1, 2, 3, 11, 4, 5, 13, 6]:
		sm.set_shader_parameter("swatch", code)
		for i in 2:
			await get_tree().process_frame
		await RenderingServer.frame_post_draw
		var img := get_viewport().get_texture().get_image()
		var sum := Vector3.ZERO
		var n := 0
		for y in range(0, 800, 4):
			for x in range(0, 800, 4):
				var c := img.get_pixel(x, y)
				sum += Vector3(c.r, c.g, c.b)
				n += 1
		sum = sum / n * 255.0
		print("Views: average of terrain %d = %d, %d, %d" % [code, roundi(sum.x), roundi(sum.y), roundi(sum.z)])
	get_tree().quit()


## --three-way --autotest=DIR: the three-way's briefing, then the clock runs (the company holds
## at home) until it has both the 7th Guards and the Free Corps in sight at once, or three days
## pass, and the theater view is shot centred on what it sees.
func _run_three_way_shots() -> void:
	print("Autotest (three-way): writing screenshots to ", autotest_dir)
	DirAccess.make_dir_recursive_absolute(autotest_dir)
	auto_pause = false
	show_oob = false
	hud.set_oob_visible(false)
	var hq: Vector2 = world.hex_to_world(world.get_unit_info(0)["hex"])
	_begin_campaign()
	await _shot("49_three_way_start", hq, 0.02)
	var centre := hq
	var found := false
	var until := int(world.get_objectives()["time_minutes"]) + 72 * 60
	while int(world.get_objectives()["time_minutes"]) < until:
		world.advance(10, 5000.0) # stops early on a pause-worthy event; the loop goes on
		_refresh_snapshot()
		var sum := Vector2.ZERO
		var n := 0
		var sides := {}
		for i in snapshot.size() / stride:
			var o := i * stride
			var side := int(snapshot[o + 1])
			if side != 0 and (int(snapshot[o + 7]) & 1) != 0:
				sides[side] = true
				sum += disp[i]
				n += 1
		if sides.has(1) and sides.has(2):
			centre = sum / n
			found = true
			print("Autotest (three-way): both in sight at %s" % world.get_time_string())
			break
	_poll_events()
	await _shot("50_three_way_contact", centre if found else hq, 0.06)
	await _shot("51_three_way_theater", centre if found else hq, 0.025)
	print("Autotest (three-way): done (%s)" % ("both in sight" if found else "never both in sight"))
	get_tree().quit()


## --test-scenario --autotest=<dir>: the test scenario's start, and its engineers' order menu.
func _run_test_scenario_shots() -> void:
	print("Autotest (test scenario): writing screenshots to ", autotest_dir)
	DirAccess.make_dir_recursive_absolute(autotest_dir)
	auto_pause = false
	_begin_sandbox()
	var hq: Vector2 = world.hex_to_world(world.get_unit_info(0)["hex"])
	await _shot("60_test_scenario_start", hq, 0.07)
	var eng := -1
	var uid := 0
	while true:
		var ui: Dictionary = world.get_unit_info(uid)
		if ui.is_empty():
			break
		if ui.get("engineer", false):
			eng = uid
		uid += 1
	selected = [eng]
	_update_orders_state()
	var at: Vector2 = world.hex_to_world(world.get_unit_info(eng)["hex"])
	menu_world_pos = at
	await _shot("61_test_scenario_engineers", at, 0.07, func() -> void:
		_open_order_menu(get_viewport_rect().size * Vector2(0.56, 0.2))
		var more := _submenu_of(hud.order_popup, "More orders")
		if more != null:
			more.popup(Rect2i(hud.order_popup.position + Vector2i(hud.order_popup.size.x - 4, hud.order_popup.size.y - 150), Vector2i.ZERO)))
	hud.order_popup.hide()
	# The sphere of influence half a day on, with a recon section pushed out 6 km east.
	var hq_hex: Vector2i = world.get_unit_info(0)["hex"]
	world.sandbox_place(0, 3, hq_hex + Vector2i(12, -2))
	selected = []
	var until := int(world.get_time_minutes()) + 6 * 60
	while int(world.get_time_minutes()) < until:
		world.advance(mini(30, until - int(world.get_time_minutes())), 5000.0)
	_poll_events()
	set_plan_mode(MapView.PLAN_INFLUENCE)
	var ob: Dictionary = world.get_objectives()
	print("Autotest (test scenario): at %s influence %.1f km2 (%.1f held, %.1f watched), %.0f points; status: %s" % [world.get_time_string(),
		float(ob.get("influence_km2", 0.0)), float(ob.get("influence_held_km2", 0.0)), float(ob.get("influence_watched_km2", 0.0)),
		float(ob.get("influence_points", 0.0)), hud.objective_label.text.substr(0, 90)])
	await _shot("62_test_scenario_influence", hq + Vector2(2500, -300), 0.03)
	# The war diary the next morning: the opening entry and Saturday's.
	set_plan_mode(0)
	var morning := int(world.get_time_minutes()) / 1440 * 1440 + 1440 + 6 * 60 + 5
	while int(world.get_time_minutes()) < morning:
		world.advance(mini(60, morning - int(world.get_time_minutes())), 5000.0)
	_poll_events()
	hud.toggle_diary(world.get_diary())
	await _shot("63_test_scenario_diary", hq, 0.05)
	hud.toggle_diary(world.get_diary())
	# The seat of the company: the HQ's command post in the town, and what a company base needs.
	selected = []
	selected_holding = 0
	_refresh_snapshot()
	print("Autotest (test scenario): seat %s" % String(world.get_holding(0).get("seat_name", "?")))
	await _shot("64_test_scenario_seat", hq, 0.06)
	selected_holding = -1
	print("Autotest (test scenario): done (%d diary entries)" % world.get_diary_count())
	get_tree().quit()


func _run_autotest() -> void:
	print("Autotest: writing screenshots to ", autotest_dir)
	DirAccess.make_dir_recursive_absolute(autotest_dir)
	auto_pause = false
	_refresh_snapshot()
	var hq: Vector2 = world.hex_to_world(world.get_unit_info(0)["hex"])
	show_zones = false
	show_oob = false # the older shots stay as they were; the panel has shots of its own (42-43)
	hud.set_oob_visible(false)

	await _shot("01_company_close", hq, 0.07)
	# Menus: the title screen, the right-click order menu, the menu bar, a dropdown, the pause menu, controls.
	hud.show_title(_title_briefing())
	await _shot("20_title_screen", hq, 0.05)
	hud.hide_title()
	_select_company_of(0)
	await _shot("21_order_menu", hq, 0.05, func() -> void:
		_open_order_menu(get_viewport_rect().size * Vector2(0.36, 0.42)))
	hud.order_popup.hide()
	selected = [1]
	await _shot("22_view_menu", hq, 0.05, func() -> void:
		(hud.menu_buttons["View"] as MenuButton).show_popup())
	(hud.menu_buttons["View"] as MenuButton).get_popup().hide()
	await _shot("23_standoff_dropdown", hq, 0.05, func() -> void:
		hud.standoff_opt.show_popup())
	hud.standoff_opt.get_popup().hide()
	_open_pause()
	await _shot("24_pause_menu", hq, 0.05)
	_close_pause()
	hud.toggle_help()
	await _shot("25_controls", hq, 0.05)
	hud.toggle_help()
	# Map visuals (MRK-24, MRK-29): the painted ground close in and further out, the legend.
	hud.toggle_legend()
	await _shot("28_map_legend", hq, 0.08)
	hud.toggle_legend()
	selected = []
	# Topographic mode (MRK-23): hill country south of Wroclaw close in and further out, then home.
	map_view.show_topo = true
	var hills: Vector2 = world.hex_to_world(Vector2i(900, 1330))
	await _shot("33_topo_close", hills, 0.06)
	await _shot("34_topo_far", hills, 0.02)
	await _shot("36_topo_region", hills, 0.006)
	await _shot("35_topo_company", hq, 0.05)
	map_view.show_topo = false
	await _shot("31_counters_vehicles", hq + Vector2(900, 300), 0.24)
	overlay.show_vehicles = false
	await _shot("32_counters_nato", hq + Vector2(900, 300), 0.24)
	overlay.show_vehicles = true
	await _shot("29_terrain_close", hq + Vector2(3000, -1500), 0.16)
	await _shot("30_terrain_medium", hq, 0.045)
	map_view.natural_edges = false
	await _shot("37_terrain_crisp", hq + Vector2(3000, -1500), 0.16)
	map_view.natural_edges = true
	# Planning map (MRK-25): going for tracks, cover, slope in the hills, line of sight from home.
	set_plan_mode(1)
	await _shot("38_plan_going", hq, 0.05)
	set_plan_mode(MapView.PLAN_COVER)
	await _shot("39_plan_cover", hq + Vector2(900, 300), 0.14)
	set_plan_mode(MapView.PLAN_SLOPE)
	await _shot("40_plan_slope", hills, 0.03)
	sight_from = _best_lookout(world.world_to_hex(hq), 14)
	set_plan_mode(MapView.PLAN_SIGHT)
	await _shot("41_plan_sight", world.hex_to_world(sight_from), 0.025)
	set_plan_mode(0)
	# Planning tools (MRK-26): the 1 km grid, a ruler with its route and profile, and markings.
	_tools_demo(hq)
	await _shot("42_ruler_profile", hq + Vector2(4500, -1000), 0.06)
	tools.clear_ruler()
	await _shot("43_markings_grid", hq + Vector2(2500, -500), 0.1)
	tools.show_km_grid = false
	world.clear_markings()
	tools.refresh_marks()
	selected = [0]
	selected = [0]
	# Holdings: the home town's panel, then a supply route from its stores to the trains.
	holdings = world.get_holdings()
	var home_hd := -1
	for hd in holdings:
		if hd.get("own", false) and int(hd["kind"]) == 0:
			home_hd = int(hd["id"])
	if home_hd >= 0:
		selected = []
		selected_holding = home_hd
		world.set_training(home_hd, true)
		await _shot("26_holding_panel", world.get_holding(home_hd)["pos"], 0.05)
		world.set_supply_route(home_hd, -1)
		show_supply = true
		for k in 50:
			world.advance(1, 200.0)
		routes = world.get_supply_routes()
		await _shot("27_supply_route", world.get_holding(home_hd)["pos"], 0.05)
		show_supply = false
		world.cancel_supply_route(0)
		selected_holding = -1
		selected = [0]

	# Teams: lock four live combat units under the first as leader, wedge at 1 km, march west.
	var pick: Array[int] = []
	for id in _all_own_ids():
		if int(snapshot[int(disp_row[id]) * stride + 2]) in [1, 2, 3] and pick.size() < 4:
			pick.append(id)
	if pick.size() >= 3:
		selected = pick
		_form_team()
		_on_command("shape_3")
		_on_command("spread_2")
		_on_command("default_standoff_4")
		var lead_pos := unit_position(pick[0])
		move_mode = 0
		_order_move_to(lead_pos + Vector2(-9000, 0))
		show_cmd = true
		for k in 90:
			world.advance(1, 200.0)
		_select_team_of(pick[0])
		await _shot("14_team_wedge", unit_position(pick[0]) + Vector2(-2000, 0), 0.05)
		await _shot("15_team_theater", unit_position(pick[0]) + Vector2(8000, 0), 0.02)
		selected.clear()
		await _shot("16_direct_command", unit_position(0), 0.035)
		show_cmd = false
		show_fs = true
		await _shot("17_fire_support", unit_position(0), 0.02)
		show_cmd = true
		await _shot("18_both_overlays", unit_position(0), 0.035)
		show_cmd = false
		show_fs = false
		# Mounted infantry: 1st Mech's squads get out next to their BMPs.
		if world.order_dismount(3) >= 0:
			for k in 40:
				world.advance(1, 200.0)
			selected = [3]
			await _shot("19_dismounted", unit_position(3), 0.06)
			selected.clear()
		# Order of battle panel: the HQ selected, then the team leader.
		show_oob = true
		hud.set_oob_visible(true)
		selected = [0]
		await _shot("44_oob_hq", unit_position(0) + Vector2(-3000, 0), 0.04)
		selected = [pick[0]]
		await _shot("45_oob_team_leader", unit_position(pick[0]) + Vector2(-2000, 0), 0.05)
		show_oob = false
		hud.set_oob_visible(false)
		selected.clear()
	# Sandbox (MRK-31): on a saved copy of the state, restored afterwards so the run is unchanged.
	var sbx_blob: PackedByteArray = world.save_state()
	world.set_sandbox(true)
	world.set_reveal_hostiles(true)
	var sh: Vector2i = world.get_unit_info(0)["hex"]
	var st := int(world.sandbox_place(0, 0, sh + Vector2i(6, -3)))
	world.sandbox_place(0, 1, sh + Vector2i(7, -1))
	world.sandbox_place(1, 0, sh + Vector2i(16, -2))
	world.sandbox_place(1, 2, sh + Vector2i(17, 0))
	sbx_tool = "place"
	sbx_side = 1
	_after_sandbox_change()
	selected = [st]
	hud.set_objectives(world.get_objectives())
	hud.refresh(world.get_time_string(), world.is_night(), world.get_stats(), 60, "")
	_refresh_selection_panel()
	await _shot("46_sandbox", world.hex_to_world(sh + Vector2i(10, -1)), 0.05)
	# Civilians (MRK-34): one of each kind near the HQ, close up, then NATO-symbol mode.
	for k in 7:
		world.sandbox_place_civilian(k, sh + Vector2i(2 + k, 2 + (k % 2)))
	selected.clear()
	_after_sandbox_change()
	await _shot("47_civilians", world.hex_to_world(sh + Vector2i(5, 2)), 0.5)
	overlay.show_vehicles = false
	await _shot("48_civilians_nato", world.hex_to_world(sh + Vector2i(5, 2)), 0.5)
	overlay.show_vehicles = true
	# Order of battle moves (MRK-36): a second HQ with 1st Tank's new team and 3rd Mech under it,
	# the second HQ selected (everything under it marked), the move menu open on 2nd Mech.
	var hq2 := int(world.sandbox_place(0, 5, sh + Vector2i(-6, 3)))
	if hq2 > 0:
		world.oob_assign(PackedInt32Array([2]), 1, 1)
		world.oob_assign(PackedInt32Array([1, 5]), hq2, 0)
		show_oob = true
		hud.set_oob_visible(true)
		selected = [hq2]
		_after_sandbox_change()
		_refresh_oob()
		hud._oob_fold_all(false)
		await _frames(2)
		var it4: TreeItem = hud.oob_items.get(4, null)
		if it4 != null:
			var rr := hud.oob_tree.get_item_area_rect(it4)
			hud._open_oob_menu(4, hud.oob_tree.get_screen_transform() * (rr.position + Vector2(120, rr.size.y)))
		await _shot("52_oob_reassign", world.hex_to_world(sh + Vector2i(-6, 3)) + Vector2(-2500, 0), 0.05)
		hud.oob_menu.hide()
		show_oob = false
		hud.set_oob_visible(false)
	world.load_state(sbx_blob)
	world.set_reveal_hostiles(false)
	sbx_tool = ""
	sbx_side = 0
	_after_sandbox_change()
	selected.clear()
	hud.set_objectives(world.get_objectives())
	await _shot("02_region_chunks", hq, 0.016)
	await _shot("03_whole_map_overview", world.get_world_size() * 0.5, get_viewport_rect().size.x / world.get_world_size().x * 0.95)

	# Recon east, tanks behind: contact with the hostile strike group follows.
	var home_hex: Vector2i = world.get_unit_info(0)["hex"]
	world.order_move(8, home_hex + Vector2i(60, -4))
	world.order_move(9, home_hex + Vector2i(50, 6))
	world.order_move(1, home_hex + Vector2i(30, 0))
	selected = [8, 1]
	world.advance(9, 1000.0)
	await _shot("04_orders_and_routes", hq + Vector2(7000, 0), 0.03)

	var t0 := Time.get_ticks_msec()
	var ticks := 0
	while world.get_time_minutes() < 6 * 60 + 8 * 60 and Time.get_ticks_msec() - t0 < 60000:
		ticks += world.advance(60, 1000.0)
		_poll_events()
	print("Autotest: simulated %d minutes in %d ms" % [ticks, Time.get_ticks_msec() - t0])
	_refresh_snapshot()
	show_zones = true
	show_los = true
	selected = [3]
	_update_los()
	var focus := unit_position(3)
	if focus == Vector2.ZERO:
		focus = hq
	await _shot("05_contact_zones_sight", focus, 0.035)
	show_los = false
	show_zones = false
	await _shot("06_battle_close", focus, 0.09)
	await _shot_fire("06b_fire_effects", 0.07)
	# Fire support coordination: a call made yours with Priority, the FSCC panel (Shift+I) and
	# the fire support overlay.
	var fs_focus := focus
	var fs_bty := -1
	for i in snapshot.size() / stride:
		var o := i * stride
		if int(snapshot[o + 1]) == 0 and int(snapshot[o + 2]) == 5 and fs_bty < 0:
			fs_bty = int(snapshot[o])
	# A call of yours (blind fire from the battery), cancelled after the shot so the battle the
	# later shots show plays out as before.
	var shot_call := -1
	if fs_bty >= 0:
		var far: Vector2i = Vector2i(world.get_unit_info(fs_bty)["hex"]) + Vector2i(12, 0)
		shot_call = int(world.order_blind_fire(fs_bty, far).get("id", -1))
		fs_focus = (world.hex_to_world(far) + display_position(fs_bty)) * 0.5
	var shot_trp := -1
	var shot_plan := -1
	if fs_bty >= 0:
		var trp_at: Vector2i = Vector2i(world.get_unit_info(fs_bty)["hex"]) + Vector2i(14, -4)
		shot_trp = world.add_marking(2, "TRP 07", PackedVector2Array([world.hex_to_world(trp_at)]))
		tools.refresh_marks()
		shot_plan = int(world.create_fire_plan("Plan A", 1, [trp_at], 2, -1).get("id", -1))
	fire_requests = world.get_fire_requests()
	if not show_fs:
		_on_toggle("Fire support")
	hud.set_fscc_visible(true)
	_refresh_fscc()
	await _shot("52_fscc_panel", fs_focus, 0.05)
	world.cancel_fire_request(shot_call)
	world.delete_fire_plan(shot_plan)
	if shot_trp >= 0:
		world.remove_marking(shot_trp)
		tools.refresh_marks()
	fire_requests = world.get_fire_requests()
	hud.set_fscc_visible(false)
	_on_toggle("Fire support")

	# Theater map: companies grouped, whole company selected (double-click / K).
	_select_company_of(0)
	await _shot("07_theater_company_selected", unit_position(0) + Vector2(15000, 0), 0.018)
	group_companies = false
	await _shot("08_theater_ungrouped", unit_position(0) + Vector2(15000, 0), 0.018)
	group_companies = true
	selected = [0]
	await _shot("09_theater_wide", unit_position(0) + Vector2(60000, 20000), 0.006)

	# Command panel: whole company on a road march, the battery on hold fire.
	_select_company_of(0)
	_on_command("mode_1")
	_on_command("brk_1")
	_order_move_to(unit_position(0) + Vector2(-22000, -6000))
	await _shot("10_command_panel_orders", unit_position(0) + Vector2(-6000, -2000), 0.03)
	world.advance(40, 1000.0)
	var battery := -1
	for id in selected:
		if String(world.get_unit_info(id)["type_name"]) == "Arty Bty":
			battery = id
	if battery >= 0:
		selected = [battery]
		_on_command("roe_2")
	world.advance(30, 1000.0)
	_select_company_of(0)
	await _shot("11_command_panel_marching", unit_position(0), 0.03)

	# Quick save / load, then play on (scripted: the company holds) until the contract resolves.
	quick_save()
	quick_load()
	var t_stop := world.get_time_minutes() + 4 * 1440
	while world.get_time_minutes() < t_stop and int(world.get_objectives()["outcome"]) == 0:
		world.advance(600, 2000.0)
	_poll_events()
	_check_outcome()
	print("Autotest: outcome ", world.get_objectives())
	await _shot("12_end_screen" if int(world.get_objectives()["outcome"]) != 0 else "12_contract_status", unit_position(0), 0.03)
	hud.end_panel.visible = false
	# Close-up of the most worn-down unit: combat effectiveness, element pips, panel breakdown.
	var worn := -1
	var worst_ce := 1000.0
	for id in _all_own_ids():
		var inf: Dictionary = world.get_unit_info(id)
		var frac := float(inf.get("elements_active", 1)) / maxf(1.0, float(inf.get("elements_max", 1)))
		var score := frac * 100.0 - float(inf.get("engage_factor", 1.0))
		if inf.get("alive", false) and score < worst_ce:
			worst_ce = score
			worn = id
	if worn >= 0:
		selected = [worn]
		await _shot("13_combat_effectiveness", unit_position(worn), 0.12)


	# Streaming test: sweep across the map at chunk zoom and record the worst frame.
	camera.zoom = Vector2.ONE * 0.02
	camera.position = Vector2(20000, 300000)
	var worst := 0.0
	var built_before := map_view.total_built
	var t_pan := Time.get_ticks_msec()
	for f in 240:
		camera.position.x += 3000.0
		await get_tree().process_frame
		worst = maxf(worst, map_view.build_ms_last_frame)
	print("Autotest: panned %d km, built %d chunks, worst chunk-build time in one frame %.1f ms, loaded now %d" % [
		240 * 3, map_view.total_built - built_before, worst, map_view.chunks.size()])

	var stats: Dictionary = world.get_stats()
	print("Autotest stats: ", stats)
	for e in event_log:
		print("  ", e["time_string"], "  ", e["text"])
	get_tree().quit()


## Plays on a minute per frame until fire is exchanged in sight, then captures the tracers.
func _shot_fire(name: String, zoom: float) -> void:
	camera.zoom = Vector2.ONE * zoom
	var auto := auto_pause
	auto_pause = false
	for f in 900:
		world.advance(1, 200.0)
		await get_tree().process_frame
		var found := false
		for e in fx:
			if e["k"] == "shot" or e["k"] == "arty":
				camera.position = (e["a"] as Vector2).lerp(e["b"], 0.5)
				found = true
				break
		if found:
			for k in 2:
				world.advance(1, 200.0)
				await get_tree().process_frame
			break
	auto_pause = auto
	await RenderingServer.frame_post_draw
	get_viewport().get_texture().get_image().save_png(autotest_dir.path_join(name + ".png"))
	print("Autotest: saved %s with %d effects live" % [name, fx.size()])


## `before_capture`, if given, runs once the view has settled (e.g. to open a menu).
## Insist (officers): the selection's orders under way or on their way are carried out as given.
func _insist_selected() -> void:
	var n := 0
	for id in _own_selected():
		if world.order_insist(id):
			n += 1
	if n > 0:
		hud.show_toast("Insisted: %d officer%s carry out the orders as given (morale -5, their trust falls)." % [n, "" if n == 1 else "s"], 5.0)
	else:
		hud.show_toast("Nothing to insist on: give an order first (Ctrl+right-click sends a move insisted on).", 4.0)


## The FSCC panel's lists: every own gun unit and its state, and the company's calls for fire.
func _refresh_fscc() -> void:
	if not hud.fscc_panel.visible:
		return
	var guns := []
	for i in snapshot.size() / stride:
		var o := i * stride
		if int(snapshot[o + 1]) != 0 or int(snapshot[o + 2]) != 5: # own artillery
			continue
		var id := int(snapshot[o])
		var gi: Dictionary = world.get_unit_info(id)
		if not gi.get("alive", false):
			continue
		var state := "ready"
		for q in fire_requests:
			if int(q["gun"]) == id:
				state = "%s: %s, %s" % [String(q["state"]), String(q["target_name"]), String(q["place"])]
		if state == "ready":
			if float(gi.get("ammo", 100.0)) <= 0.0: state = "out of ammunition"
			elif gi.get("moving", false): state = "on the move: takes no calls"
			elif int(gi.get("roe", 0)) != 0: state = "ready (only your calls: not firing at will)"
		guns.append({"id": id, "name": String(gi.get("name", "?")), "pool": int(gi.get("fs_pool", 1)),
			"elems": int(gi.get("elements_active", 0)), "elems_max": int(gi.get("elements_max", 0)), "ammo": float(gi.get("ammo", 0.0)),
			"range_km": float(gi.get("weapon_range_km", 0.0)), "state": state})
	hud.set_fscc(guns, fire_requests, world.get_fire_plans(), int(world.get_time_minutes()))


func _on_fscc_action(meta: String) -> void:
	if meta == "newplan":
		var trps := []
		for i in tools.marks.size():
			if int(tools.marks[i]["kind"]) == MapTools.MK_TRP:
				trps.append({"i": i, "name": String(tools.marks[i]["name"])})
		hud.open_plan_dialog(trps, "Plan %s" % char(65 + world.get_fire_plans().size() % 26))
		return
	var parts := meta.split("_")
	if parts.size() != 2:
		return
	var n := parts[1].to_int()
	match parts[0]:
		"planfire":
			var made: int = world.fire_fire_plan(n)
			hud.show_toast(("Fire plan fired: %d target%s called; the pool's guns take them first." % [made, "" if made == 1 else "s"]) if made > 0
				else "The plan called nothing: its targets are in no-fire areas, under own troops or out of range.", 5.0)
		"plandel":
			if world.delete_fire_plan(n):
				hud.show_toast("Fire plan deleted.", 3.0)
		"unit":
			selected = [n]
			camera.position = display_position(n)
		"at":
			for q in fire_requests:
				if int(q["id"]) == n:
					camera.position = q["pos"]
		"prio":
			if world.prioritise_fire_request(n):
				hud.show_toast("Priority: the call goes ahead of the units' own calls, like one of yours.", 4.0)
		"cancel":
			if world.cancel_fire_request(n):
				hud.show_toast("Call for fire cancelled.", 3.0)
	fire_requests = world.get_fire_requests()
	_refresh_fscc()


## New fire plan dialog: the chosen TRPs' hexes, and the next time of day given (or on call).
func _on_plan_create(spec: Dictionary) -> void:
	var hexes := []
	for i in spec["trps"]:
		if int(i) < tools.marks.size():
			var pts: PackedVector2Array = tools.marks[int(i)]["points"]
			hexes.append(world.world_to_hex(pts[0]))
	var at := -1
	var t := String(spec["at"])
	if t != "":
		var hm := t.split(":")
		if hm.size() != 2 or not hm[0].is_valid_int() or not hm[1].is_valid_int() or hm[0].to_int() > 23 or hm[1].to_int() > 59:
			hud.show_toast("No plan: give the time as HH:MM.", 4.0)
			return
		var now := int(world.get_time_minutes())
		at = now - now % 1440 + hm[0].to_int() * 60 + hm[1].to_int()
		if at <= now:
			at += 1440 # the next time that clock time comes round
	var res: Dictionary = world.create_fire_plan(String(spec["name"]), int(spec["pool"]), hexes, int(spec["cycles"]), at)
	if int(res.get("id", -1)) > 0:
		hud.plan_dialog.visible = false
		hud.show_toast("Fire plan %s made: %d target%s, %s." % [spec["name"], hexes.size(), "" if hexes.size() == 1 else "s",
			"fire it from the FSCC panel" if at < 0 else "it fires at %s" % t], 5.0)
		_refresh_fscc()
	else:
		hud.show_toast("No plan: %s." % String(res.get("why", "")), 5.0)


## Calls for fire (observed: the first selected unit that has a spotter for the place) or
## blind fire (every selected gun unit).
func _fire_order(blind: bool, hex: Vector2i) -> void:
	var why := ""
	var done := 0
	for id in _own_selected():
		var is_gun := int(world.get_unit_info(id).get("type", -1)) == 5 # U_ARTILLERY
		if is_gun != blind:
			continue
		var res: Dictionary = world.order_blind_fire(id, hex) if blind else world.call_for_fire(id, hex)
		if int(res.get("id", -1)) > 0:
			done += 1
			if not blind:
				break # one call is enough: any guns in the pool may take it
		else:
			why = String(res.get("why", ""))
	if done > 0:
		hud.show_toast(("Blind fire ordered: the guns fire when the order reaches them, unadjusted." if blind
			else "Call for fire made: the first free guns in the pool take it before the units' own calls."), 5.0)
	else:
		hud.show_toast(("No blind fire: " if blind else "No call for fire: ") + (why if why != "" else "select a unit"), 6.0)


## Some own unit to read figures from in the UI test.
func _own_selected_or_first() -> int:
	for i in snapshot.size() / stride:
		if int(snapshot[i * stride + 1]) == 0:
			return int(snapshot[i * stride])
	return 0


## The map's colour under the sky: bluer and darker at night, greyer in rain and snow,
## paler in fog. Multiplies everything drawn on the map, not the panels.
func _sky_tint() -> Color:
	var c := Color.WHITE
	match int(world.get_weather().get("kind", 0)):
		2: c = Color(0.86, 0.89, 0.94)   # rain
		3: c = Color(0.90, 0.91, 0.93)   # fog
		5: c = Color(0.94, 0.95, 0.96)   # mist
		4: c = Color(0.95, 0.96, 1.0)    # snow
		1: c = Color(0.95, 0.96, 0.97)   # overcast
	if world.is_night():
		c *= Color(0.62, 0.66, 0.82)
	return c


const MAJOR_TOWN := 10000   # the situation window names the nearest place at least this big

## The situation window: time, the major town nearest the middle of the view, the weather.
func _refresh_situation() -> void:
	var centre := camera.get_screen_center_position()
	var best := -1
	var best_d := INF
	for i in overlay.town_pos.size():
		if int(overlay.town_pop[i]) < MAJOR_TOWN:
			continue
		var d: float = (overlay.town_pos[i] as Vector2).distance_squared_to(centre)
		if d < best_d:
			best_d = d
			best = i
	var place := ""
	if best >= 0:
		var tname: String = overlay.town_names[best]
		var off: Vector2 = centre - (overlay.town_pos[best] as Vector2)
		var km := off.length() / 1000.0
		if km < 1.5:
			place = tname
		else:
			var dirs := ["E", "NE", "N", "NW", "W", "SW", "S", "SE"]
			var ang := rad_to_deg(atan2(-off.y, off.x))
			place = "%d km %s of %s" % [roundi(km), dirs[int(floor((ang + 360.0 + 22.5) / 45.0)) % 8], tname]
	hud.set_situation(int(world.get_time_minutes()), place, world.get_weather())


func _shot(name: String, pos: Vector2, zoom: float, before_capture := Callable()) -> void:
	camera.position = pos
	camera.zoom = Vector2.ONE * zoom
	_refresh_snapshot()
	for i in 40: # let chunks stream in
		map_view.update_view(camera.get_screen_center_position(), camera.zoom.x, get_viewport_rect().size)
		overlay.queue_redraw()
		hud.refresh(world.get_time_string(), world.is_night(), world.get_stats(), Engine.get_frames_per_second(), "chunks %d" % map_view.chunks.size())
		_refresh_situation()
		_refresh_selection_panel()
		_refresh_oob()
		await get_tree().process_frame
	if before_capture.is_valid():
		before_capture.call()
		for i in 4:
			await get_tree().process_frame
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	img.save_png(autotest_dir.path_join(name + ".png"))
	print("Autotest: saved %s  chunks loaded %d (built %d)  overlay draw %.2f ms" % [name, map_view.chunks.size(),
		map_view.total_built, overlay.draw_ms])
