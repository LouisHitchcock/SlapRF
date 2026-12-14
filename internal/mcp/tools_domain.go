package mcp

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"slaprf/internal/domain"
)

func (s *Server) registerAllTools() {
	s.registerDomainTools()
	s.registerModernTools()
	s.registerHardwareSimAndStreamTools()
}

// buildSystemOverview returns a compact, token-efficient summary of the active SlapRF engine,
// timers, gates, practice session, and race session.
func (s *Server) buildSystemOverview(ctx context.Context) (map[string]any, error) {
	statusMap, _, err := s.callAPIJSON(ctx, "GET", "/v1/status", nil)
	if err != nil {
		return nil, err
	}
	modeMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/timing/mode", nil)
	opMode, _ := modeMap["mode"].(string)

	simRun, _ := statusMap["simulatorRunning"].(bool)
	workspace := "real"
	if simRun {
		workspace = "sim"
	}

	var compactTimers []map[string]any
	onlineCount := 0
	if rawTimers, ok := statusMap["timers"].([]any); ok {
		for _, item := range rawTimers {
			tm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			online, _ := tm["online"].(bool)
			if online {
				onlineCount++
			}
			compactTimers = append(compactTimers, map[string]any{
				"timerId":       tm["timerId"],
				"label":         tm["label"],
				"role":          tm["role"],
				"online":        online,
				"batteryMv":     tm["batteryMv"],
				"noiseFloorDbm": tm["noiseFloorDbm"],
			})
		}
	}

	var compactGates []map[string]any
	if rawGates, ok := statusMap["gates"].([]any); ok {
		for _, item := range rawGates {
			gm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			compactGates = append(compactGates, map[string]any{
				"gateId":          gm["gateId"],
				"name":            gm["name"],
				"role":            gm["role"],
				"trackOrder":      gm["trackOrder"],
				"assignedTimerId": gm["assignedTimerId"],
			})
		}
	}

	out := map[string]any{
		"version":            s.cfg.Version,
		"workspace":          workspace,
		"simulatorRunning":   simRun,
		"operatingMode":      opMode,
		"raceArmed":          statusMap["raceArmed"],
		"timingHardwareMode": statusMap["timingHardwareMode"],
		"timersOnline":       onlineCount,
		"timersTotal":        len(compactTimers),
		"timers":             compactTimers,
		"gates":              compactGates,
	}

	if ps, ok := statusMap["practiceState"].(map[string]any); ok {
		out["practice"] = summarizePracticeStateMap(ps)
	}
	if rs, ok := statusMap["raceState"].(map[string]any); ok {
		if rSum := summarizeRaceStateMap(rs); rSum != nil {
			out["race"] = rSum
		}
	}
	return out, nil
}

func summarizePracticeStateMap(ps map[string]any) map[string]any {
	activeID, _ := ps["activeSessionId"].(string)
	selectedID, _ := ps["selectedSessionId"].(string)
	var sessions []map[string]any
	if rawSessions, ok := ps["sessions"].([]any); ok {
		for _, item := range rawSessions {
			sm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			pilotsCount := 0
			if arr, ok := sm["pilots"].([]any); ok {
				pilotsCount = len(arr)
			}
			lapsCount := 0
			if arr, ok := sm["laps"].([]any); ok {
				lapsCount = len(arr)
			}
			sessions = append(sessions, map[string]any{
				"sessionId":  sm["sessionId"],
				"name":       sm["name"],
				"status":     sm["status"],
				"tags":       sm["tags"],
				"pilotCount": pilotsCount,
				"lapCount":   lapsCount,
			})
		}
	}
	return map[string]any{
		"activeSessionId":   activeID,
		"selectedSessionId": selectedID,
		"sessionCount":      len(sessions),
		"sessions":          sessions,
	}
}

func summarizeRaceStateMap(rs map[string]any) map[string]any {
	if rs == nil {
		return nil
	}
	raceID, _ := rs["raceId"].(string)
	cfg, _ := rs["config"].(map[string]any)
	eventName := ""
	structure := ""
	if cfg != nil {
		eventName, _ = cfg["eventName"].(string)
		structure, _ = cfg["structure"].(string)
	}
	if raceID == "" && eventName == "" {
		return nil
	}
	rosterCount := 0
	checkedInCount := 0
	var uncheckedPilots []string
	if arr, ok := rs["roster"].([]any); ok {
		rosterCount = len(arr)
		for _, item := range arr {
			pm, _ := item.(map[string]any)
			if pm == nil {
				continue
			}
			if ci, _ := pm["checkedIn"].(bool); ci {
				checkedInCount++
			} else if cs, _ := pm["callsign"].(string); cs != "" {
				uncheckedPilots = append(uncheckedPilots, cs)
			}
		}
	}
	standingsCount := 0
	if arr, ok := rs["standings"].([]any); ok {
		standingsCount = len(arr)
	}
	activeHeatID, _ := rs["activeHeatId"].(string)
	var activeHeatSummary any
	heatCount := 0
	if rawHeats, ok := rs["heats"].([]any); ok {
		heatCount = len(rawHeats)
		for _, item := range rawHeats {
			if hm, ok := item.(map[string]any); ok && hm["id"] == activeHeatID && activeHeatID != "" {
				activeHeatSummary = map[string]any{
					"id":                    hm["id"],
					"title":                 hm["title"],
					"state":                 hm["state"],
					"elapsedSec":            hm["elapsedSec"],
					"countdownRemainingSec": hm["countdownRemainingSec"],
					"targetLaps":            hm["targetLaps"],
					"timeLimitSec":          hm["timeLimitSec"],
				}
				break
			}
		}
	}
	out := map[string]any{
		"raceId":           raceID,
		"templateId":       rs["templateId"],
		"eventName":        eventName,
		"lifecycle":        rs["lifecycle"],
		"structure":        structure,
		"mainFormat":       cfg["mainFormat"],
		"finalsFormat":     cfg["finalsFormat"],
		"generated":        rs["generated"],
		"activeHeatId":     activeHeatID,
		"nextReadyHeatId":  rs["nextReadyHeatId"],
		"isComplete":       rs["isComplete"],
		"heatCount":        heatCount,
		"rosterCount":      rosterCount,
		"checkedInCount":   checkedInCount,
		"standingsCount":   standingsCount,
		"activeStageIndex": rs["activeStageIndex"],
	}
	if len(uncheckedPilots) > 0 {
		out["uncheckedPilots"] = uncheckedPilots
	}
	if activeHeatSummary != nil {
		out["activeHeat"] = activeHeatSummary
	}
	return out
}

func compactStateResult(action string, stateMap map[string]any, focus string) map[string]any {
	simRun, _ := stateMap["simulatorRunning"].(bool)
	ws := "real"
	if simRun {
		ws = "sim"
	}
	out := map[string]any{
		"ok":                 true,
		"action":             action,
		"workspace":          ws,
		"raceArmed":          stateMap["raceArmed"],
		"timingHardwareMode": stateMap["timingHardwareMode"],
	}
	switch focus {
	case "pilots":
		out["pilots"] = stateMap["pilots"]
		if imp, ok := stateMap["importSummary"]; ok && imp != nil {
			out["importSummary"] = imp
		}
	case "timers":
		out["timers"] = stateMap["timers"]
	case "practice":
		if ps, ok := stateMap["practiceState"].(map[string]any); ok {
			out["practice"] = summarizePracticeStateMap(ps)
		}
	case "track":
		out["gates"] = stateMap["gates"]
		out["rules"] = stateMap["rules"]
	case "race":
		if rs, ok := stateMap["raceState"].(map[string]any); ok {
			out["race"] = summarizeRaceStateMap(rs)
		}
		if es, ok := stateMap["eventState"].(map[string]any); ok {
			out["activeRaceId"] = es["activeRaceId"]
			out["selectedRaceId"] = es["selectedRaceId"]
		}
	case "sim":
		if ss, ok := stateMap["simState"].(map[string]any); ok {
			out["simRunning"] = simRun
			out["speedMultiplier"] = ss["speedMultiplier"]
			out["trackWalker"] = ss["trackWalker"]
		}
	}
	return out
}

func parseBandArg(raw any) (domain.Band, bool) {
	switch v := raw.(type) {
	case float64:
		if v >= 1 && v <= 6 {
			return domain.Band(int(v)), true
		}
	case int:
		if v >= 1 && v <= 6 {
			return domain.Band(v), true
		}
	case string:
		switch strings.ToUpper(strings.TrimSpace(v)) {
		case "1", "R", "RACEBAND":
			return domain.BandRaceband, true
		case "2", "F", "FATSHARK":
			return domain.BandFatshark, true
		case "3", "E", "BOSCAM_E", "BOSCAME":
			return domain.BandBoscamE, true
		case "4", "A", "BOSCAM_A", "BOSCAMA":
			return domain.BandBoscamA, true
		case "5", "I", "IMD6", "IMD6C":
			return domain.BandIMD6, true
		case "6", "B", "BOSCAM_B", "BOSCAMB":
			return domain.BandBoscamB, true
		}
	}
	return 0, false
}

// parseChannelArgs extracts `(band, channel, provided, error)` from shorthand `channelCode` ("R1".."R8", "F4", "OFF"),
// `frequencyMhz` (e.g. 5658), or explicit `band` + `channel`.
func parseChannelArgs(args map[string]any) (domain.Band, uint8, bool, error) {
	if code := strings.ToUpper(argStr(args, "channelCode")); code != "" {
		if code == "OFF" || code == "NONE" || code == "0" {
			return domain.BandRaceband, 0, true, nil
		}
		if len(code) == 2 && code[1] >= '1' && code[1] <= '8' {
			ch := uint8(code[1] - '0')
			if b, ok := parseBandArg(string(code[0])); ok {
				if domain.FrequencyForBandChannel(b, ch) == 0 {
					return 0, 0, false, fmt.Errorf("unsupported band/channel %q", code)
				}
				return b, ch, true, nil
			}
		}
		if mhz, err := strconv.Atoi(strings.TrimSuffix(code, "MHZ")); err == nil && mhz > 5000 {
			if b, ch, ok := domain.LookupBandChannelByFreqMHz(uint16(mhz)); ok {
				return b, ch, true, nil
			}
		}
		return 0, 0, false, fmt.Errorf("invalid channelCode %q (expected R1..R8, F1..F8, E1..E8, A1..A8, B1..B8, I1..I6, or OFF)", code)
	}
	if freq := argInt(args, "frequencyMhz", -1); freq > 0 {
		b, ch, ok := domain.LookupBandChannelByFreqMHz(uint16(freq))
		if !ok {
			return 0, 0, false, fmt.Errorf("frequency %d MHz does not match a standard 5.8 GHz channel", freq)
		}
		return b, ch, true, nil
	}
	_, hasCh := args["channel"]
	rawBand, hasBand := args["band"]
	if hasCh || hasBand {
		chInt := argInt(args, "channel", 1)
		if chInt < 0 || chInt > 8 {
			return 0, 0, false, fmt.Errorf("channel must be 0..8 (got %d)", chInt)
		}
		band := domain.BandRaceband
		if hasBand && rawBand != nil {
			parsedBand, ok := parseBandArg(rawBand)
			if !ok {
				return 0, 0, false, fmt.Errorf("invalid band %v (expected R/F/E/A/I/B or 1..6)", rawBand)
			}
			band = parsedBand
		}
		if chInt > 0 && domain.FrequencyForBandChannel(band, uint8(chInt)) == 0 {
			return 0, 0, false, fmt.Errorf("invalid channel %d for band %s", chInt, domain.BandPrefix(band))
		}
		return band, uint8(chInt), true, nil
	}
	return 0, 0, false, nil
}

func requireConfirm(args map[string]any, opDesc string) error {
	confirmed, ok := argBool(args, "confirm")
	if !ok || !confirmed {
		return fmt.Errorf("%s is destructive; pass confirm: true after confirming intent", opDesc)
	}
	return nil
}

func defaultSessionID(args map[string]any) string {
	id := argStr(args, "sessionId")
	if id == "" {
		return "current"
	}
	return id
}

func extractPracticeFollowID(stateMap map[string]any, fallback string) string {
	if ps, ok := stateMap["practiceState"].(map[string]any); ok {
		if act, _ := ps["activeSessionId"].(string); act != "" {
			return act
		}
		if sel, _ := ps["selectedSessionId"].(string); sel != "" {
			return sel
		}
	}
	if fallback != "" {
		return fallback
	}
	return "current"
}

func extractRaceFollowID(stateMap map[string]any, fallback string) string {
	if rs, ok := stateMap["raceState"].(map[string]any); ok {
		if rid, _ := rs["raceId"].(string); rid != "" {
			return rid
		}
	}
	if es, ok := stateMap["eventState"].(map[string]any); ok {
		if sel, _ := es["selectedRaceId"].(string); sel != "" {
			return sel
		}
		if act, _ := es["activeRaceId"].(string); act != "" {
			return act
		}
	}
	if fallback != "" {
		return fallback
	}
	return "current"
}

func normalizeTrackScope(args map[string]any) (string, error) {
	sc := strings.ToLower(argStr(args, "scope"))
	if sc == "" {
		sc = "practice"
	}
	if sc != "practice" && sc != "race" {
		return "", fmt.Errorf("scope must be 'practice' or 'race' (got %q)", sc)
	}
	return sc, nil
}

func (s *Server) registerDomainTools() {
	// 1. system_get_overview
	s.registerTool(Tool{
		Name:        "system_get_overview",
		Description: "Return a compact status snapshot of SlapRF: active workspace ('real' vs 'sim'), operatingMode ('practice' or 'race'), raceArmed, timingHardwareMode, online/total timers, course gates, active practice session summary, and active race summary.",
		InputSchema: objSchema(nil),
		Annotations: roAnnotations("Get System Overview"),
		Handler: func(ctx context.Context, _ map[string]any) (any, error) {
			return s.buildSystemOverview(ctx)
		},
	})

	// 2. timing_configure
	s.registerTool(Tool{
		Name:        "timing_configure",
		Description: "Read or update global timing singletons: lap-detection arm state ('armed'), operating mode ('practice' or 'race'), and timing hardware backend ('slaprf', 'slaprf_ble', 'slaprf_net', 'laprf', 'laprf_usb', 'rotorhazard', 'rotorhazard_usb', 'fpvgate', 'fpvgate_usb', 'fpvgate_usbnet').",
		InputSchema: objSchema(map[string]any{
			"armed":         propBool("Arm (true) or disarm (false) live gate/lap detection (/v1/timing/arm)"),
			"operatingMode": propEnum("Switch active operating mode (/v1/timing/mode)", "practice", "race"),
			"hardwareMode":  propEnum("Switch active timing hardware backend (/v1/hardware/mode)", "slaprf", "slaprf_ble", "slaprf_net", "laprf", "laprf_usb", "rotorhazard", "rotorhazard_usb", "fpvgate", "fpvgate_usb", "fpvgate_usbnet"),
		}),
		Annotations: mutAnnotations("Configure Timing & Hardware Mode", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			if mode := argStr(args, "hardwareMode"); mode != "" {
				if _, _, err := s.callAPIJSON(ctx, "PUT", "/v1/hardware/mode", map[string]any{"mode": mode}); err != nil {
					return nil, err
				}
			}
			if opMode := argStr(args, "operatingMode"); opMode != "" {
				if _, _, err := s.callAPIJSON(ctx, "PUT", "/v1/timing/mode", map[string]any{"mode": opMode}); err != nil {
					return nil, err
				}
			}
			if armed, ok := argBool(args, "armed"); ok {
				if _, _, err := s.callAPIJSON(ctx, "PUT", "/v1/timing/arm", map[string]any{"armed": armed}); err != nil {
					return nil, err
				}
			}
			return s.buildSystemOverview(ctx)
		},
	})

	// 3. pilots_list
	s.registerTool(Tool{
		Name:        "pilots_list",
		Description: "List all pilots in the active workspace directory (or inspect a single pilot by slotIndex) with callsign, phoneticName, band/channel/frequencyMhz, and RSSI thresholds.",
		InputSchema: objSchema(map[string]any{
			"slotIndex": propInt("Optional 1-based pilot slotIndex to fetch a single pilot"),
		}),
		Annotations: roAnnotations("List Pilots"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			if slot := argInt(args, "slotIndex", 0); slot > 0 {
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/pilots/%d", slot), nil)
				return val, err
			}
			_, val, err := s.callAPIJSON(ctx, "GET", "/v1/pilots", nil)
			return map[string]any{"pilots": val}, err
		},
	})

	// 4. pilots_upsert
	s.registerTool(Tool{
		Name:        "pilots_upsert",
		Description: "Create a new pilot (omit slotIndex), update an existing pilot slot (pass slotIndex), or reset the pilot roster to defaults (resetDefaults: true). Supports shorthand channelCode like 'R1'..'R8', 'F1'..'F8', 'I1'..'I6', 'OFF', or frequencyMhz like 5658.",
		InputSchema: objSchema(map[string]any{
			"slotIndex":      propInt("1-based pilot slotIndex to update; omit to create a new pilot"),
			"callsign":       propString("Pilot callsign"),
			"phoneticName":   propString("Optional TTS phonetic pronunciation"),
			"channelCode":    propString("Channel shorthand such as 'R1', 'R4', 'F2', 'E1', 'A1', 'B3', 'I5', or 'OFF'"),
			"band":           propString("Band ('R', 'F', 'E', 'A', 'I', 'B' or 1..6)"),
			"channel":        propInt("Channel number 1..8 (or 0 for OFF)"),
			"frequencyMhz":   propInt("5.8 GHz center frequency in MHz (e.g. 5658 for R1)"),
			"enterThreshold": propNumber("Optional RSSI enter threshold in dBm (e.g. -62)"),
			"exitThreshold":  propNumber("Optional RSSI exit threshold in dBm (e.g. -72)"),
			"color":          propString("Optional hex UI color (#rrggbb)"),
			"enabled":        propBool("Whether the pilot slot is enabled on track"),
			"active":         propBool("Alias for enabled"),
			"resetDefaults":  propBool("Reset pilot roster to default slots (/v1/pilots:reset)"),
		}),
		Annotations: mutAnnotations("Create or Update Pilot", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			if reset, ok := argBool(args, "resetDefaults"); ok && reset {
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/pilots:reset", map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("reset_pilots", m, "pilots"), nil
			}

			band, ch, hasChan, err := parseChannelArgs(args)
			if err != nil {
				return nil, err
			}

			slotIndex := argInt(args, "slotIndex", 0)
			if slotIndex <= 0 {
				cs := argStr(args, "callsign")
				if cs == "" {
					return nil, errors.New("callsign is required when creating a new pilot")
				}
				stateMap, _, err := s.callAPIJSON(ctx, "POST", "/v1/pilots", map[string]any{
					"callsign":     cs,
					"phoneticName": argStr(args, "phoneticName"),
				})
				if err != nil {
					return nil, err
				}
				// Find newly created highest slotIndex if follow-up channel/threshold fields were supplied
				if pilots, ok := stateMap["pilots"].([]any); ok && len(pilots) > 0 {
					for _, item := range pilots {
						if pm, ok := item.(map[string]any); ok {
							if idx := argInt(pm, "slotIndex", 0); idx > slotIndex {
								slotIndex = idx
							}
						}
					}
				}
				_, hasEnter := args["enterThreshold"]
				_, hasExit := args["exitThreshold"]
				_, hasColor := args["color"]
				_, hasActive := args["active"]
				_, hasEnabled := args["enabled"]
				if !hasChan && !hasEnter && !hasExit && !hasColor && !hasActive && !hasEnabled {
					s.followUI(ctx, args, "pilots", "", "", "pilots", "practice", "races")
					return compactStateResult("create_pilot", stateMap, "pilots"), nil
				}
			}

			curMap, _, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/pilots/%d", slotIndex), nil)
			if err != nil {
				return nil, err
			}
			if cs := argStr(args, "callsign"); cs != "" {
				curMap["callsign"] = cs
			}
			if _, ok := args["phoneticName"]; ok {
				curMap["phoneticName"] = argStr(args, "phoneticName")
			}
			if hasChan {
				curMap["band"] = uint8(band)
				curMap["channel"] = ch
				if ch == 0 {
					curMap["frequencyMhz"] = 0
				} else {
					curMap["frequencyMhz"] = domain.FrequencyForBandChannel(band, ch)
				}
			}
			if enter, ok := argFloat(args, "enterThreshold"); ok {
				curMap["enterThreshold"] = enter
			}
			if exit, ok := argFloat(args, "exitThreshold"); ok {
				curMap["exitThreshold"] = exit
			}
			if col := argStr(args, "color"); col != "" {
				curMap["color"] = col
			}
			if en, ok := argBool(args, "enabled"); ok {
				curMap["enabled"] = en
			} else if act, ok := argBool(args, "active"); ok {
				curMap["enabled"] = act
			}

			updMap, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("/v1/pilots/%d", slotIndex), curMap)
			if err != nil {
				return nil, err
			}
			s.followUI(ctx, args, "pilots", "", "", "pilots", "practice", "races")
			return compactStateResult("upsert_pilot", updMap, "pilots"), nil
		},
	})

	// 5. pilots_delete
	s.registerTool(Tool{
		Name:        "pilots_delete",
		Description: "Remove a pilot slot from the directory (/v1/pilots/{slotIndex}).",
		InputSchema: objSchema(map[string]any{
			"slotIndex": propInt("1-based pilot slotIndex to delete"),
		}, "slotIndex"),
		Annotations: mutAnnotations("Delete Pilot", true),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			slot := argInt(args, "slotIndex", 0)
			if slot <= 0 {
				return nil, errors.New("slotIndex must be >= 1")
			}
			m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/pilots/%d", slot), nil)
			if err != nil {
				return nil, err
			}
			return compactStateResult("delete_pilot", m, "pilots"), nil
		},
	})

	// 6. pilots_import_export
	s.registerTool(Tool{
		Name:        "pilots_import_export",
		Description: "Export the pilot directory as CSV ('export_csv') or bulk-merge pilots from CSV text ('import_csv').",
		InputSchema: objSchema(map[string]any{
			"action": propEnum("Operation to perform", "export_csv", "import_csv"),
			"csv":    propString("CSV text payload when action='import_csv'"),
		}, "action"),
		Annotations: mutAnnotations("Import or Export Pilots CSV", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			switch argStr(args, "action") {
			case "export_csv":
				code, raw, _, err := s.callAPI(ctx, "GET", "/v1/pilots/export.csv", nil)
				if err != nil {
					return nil, err
				}
				if code >= 400 {
					return nil, errors.New(extractAPIError(raw, code))
				}
				return map[string]any{"csv": string(raw)}, nil
			case "import_csv":
				csvText := argStr(args, "csv")
				if csvText == "" {
					return nil, errors.New("csv text is required for import_csv")
				}
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/pilots:import", map[string]any{"csv": csvText})
				if err != nil {
					return nil, err
				}
				return compactStateResult("import_pilots_csv", m, "pilots"), nil
			default:
				return nil, errors.New("action must be 'export_csv' or 'import_csv'")
			}
		},
	})

	// 7. timers_manage
	s.registerTool(Tool{
		Name:        "timers_manage",
		Description: "Inspect or manage detected timing hardware inventory (/v1/timers): list timers, get one timer, provision a timer ('H1' Hub or 'T1'..'T6' Spoke), set UI color, or delete an offline timer.",
		InputSchema: objSchema(map[string]any{
			"action":      propEnum("Timer inventory action", "list", "get", "provision", "set_color", "delete"),
			"timerId":     propInt("Timer ID (1..255) for get, set_color, or delete"),
			"role":        propEnum("Timer role for provision ('HUB' or 'GATE')", "HUB", "GATE"),
			"timerLabel":  propString("Timer label for provision (e.g. 'H1', 'T1', 'T2')"),
			"fingerprint": propString("Optional hardware fingerprint hex for provision"),
			"color":       propString("Hex color (#rrggbb) for set_color"),
		}, "action"),
		Annotations: mutAnnotations("Manage Detected Timers", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			switch act {
			case "list":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/timers", nil)
				return map[string]any{"timers": val}, err
			case "get":
				tid := argInt(args, "timerId", 0)
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/timers/%d", tid), nil)
				return val, err
			case "provision":
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/timers", map[string]any{
					"role":        argStr(args, "role"),
					"timerLabel":  argStr(args, "timerLabel"),
					"fingerprint": argStr(args, "fingerprint"),
				})
				if err != nil {
					return nil, err
				}
				return compactStateResult("provision_timer", m, "timers"), nil
			case "set_color":
				tid := argInt(args, "timerId", 0)
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("/v1/timers/%d", tid), map[string]any{
					"color": argStr(args, "color"),
				})
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_timer_color", m, "timers"), nil
			case "delete":
				tid := argInt(args, "timerId", 0)
				m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/timers/%d", tid), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("delete_timer", m, "timers"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 8. practice_list_sessions
	s.registerTool(Tool{
		Name:        "practice_list_sessions",
		Description: "List all practice sessions in the active workspace with active/selected IDs, status, tags, pilot counts, and lap counts.",
		InputSchema: objSchema(nil),
		Annotations: roAnnotations("List Practice Sessions"),
		Handler: func(ctx context.Context, _ map[string]any) (any, error) {
			ps, _, err := s.callAPIJSON(ctx, "GET", "/v1/practice/sessions", nil)
			if err != nil {
				return nil, err
			}
			return summarizePracticeStateMap(ps), nil
		},
	})

	// 9. practice_manage_session
	s.registerTool(Tool{
		Name:        "practice_manage_session",
		Description: "Get full details of a practice session, create a new session, rename/retag/select an existing session, or delete a session (requires confirm: true).",
		InputSchema: objSchema(map[string]any{
			"action":     propEnum("Session management action", "get", "create", "rename", "set_tags", "select", "delete"),
			"sessionId":  propString("Target practice sessionId (defaults to 'current' for get/rename/set_tags/select)"),
			"name":       propString("Session name for create or rename"),
			"tags":       propArray("Session tags for create or set_tags", map[string]any{"type": "string"}),
			"dontSelect": propBool("When true on create, keep the previously selected session"),
			"confirm":    propBool("Must be true when action='delete'"),
		}, "action"),
		Annotations: mutAnnotations("Manage Practice Session", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := defaultSessionID(args)
			switch act {
			case "get":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/practice/sessions/"+url.PathEscape(sid), nil)
				return val, err
			case "create":
				body := map[string]any{"name": argStr(args, "name")}
				if tags, ok := argStringSlice(args, "tags"); ok {
					body["tags"] = tags
				}
				if ds, ok := argBool(args, "dontSelect"); ok {
					body["dontSelect"] = ds
				}
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/practice/sessions", body)
				if err != nil {
					return nil, err
				}
				if ds, _ := argBool(args, "dontSelect"); !ds {
					s.followUI(ctx, args, "practice", "session", extractPracticeFollowID(m, ""))
				}
				return compactStateResult("create_practice_session", m, "practice"), nil
			case "rename":
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/practice/sessions/"+url.PathEscape(sid), map[string]any{"name": argStr(args, "name")})
				if err != nil {
					return nil, err
				}
				return compactStateResult("rename_practice_session", m, "practice"), nil
			case "set_tags":
				tags, _ := argStringSlice(args, "tags")
				if tags == nil {
					tags = []string{}
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/practice/sessions/"+url.PathEscape(sid), map[string]any{"tags": tags})
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_practice_tags", m, "practice"), nil
			case "select":
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/practice/sessions/"+url.PathEscape(sid), map[string]any{"selected": true})
				if err != nil {
					return nil, err
				}
				s.followUI(ctx, args, "practice", "session", extractPracticeFollowID(m, sid))
				return compactStateResult("select_practice_session", m, "practice"), nil
			case "delete":
				if err := requireConfirm(args, "deleting practice session"); err != nil {
					return nil, err
				}
				rawID := argStr(args, "sessionId")
				if rawID == "" {
					return nil, errors.New("explicit sessionId is required for delete")
				}
				m, _, err := s.callAPIJSON(ctx, "DELETE", "/v1/practice/sessions/"+url.PathEscape(rawID), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("delete_practice_session", m, "practice"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 10. practice_control_session
	s.registerTool(Tool{
		Name:        "practice_control_session",
		Description: "Start, pause, resume, stop (complete), or clear laps on a practice session (/v1/practice/sessions/{sessionId}:{start|pause|resume|stop|clearLaps}). Automatically arms/disarms timing as appropriate.",
		InputSchema: objSchema(map[string]any{
			"action":         propEnum("Lifecycle control verb", "start", "pause", "resume", "stop", "clear_laps"),
			"sessionId":      propString("Practice sessionId (defaults to 'current')"),
			"preemptOngoing": propBool("Set true to automatically pause an active race or other session when starting/resuming"),
		}, "action"),
		Annotations: mutAnnotations("Control Practice Session Lifecycle", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			verb := act
			if act == "clear_laps" {
				verb = "clearLaps"
			}
			preempt, _ := argBool(args, "preemptOngoing")
			sid := defaultSessionID(args)
			path := fmt.Sprintf("/v1/practice/sessions/%s:%s", url.PathEscape(sid), verb)
			m, _, err := s.callAPIJSON(ctx, "POST", path, map[string]any{"preemptOngoing": preempt})
			if err != nil {
				return nil, err
			}
			s.followUI(ctx, args, "practice", "session", extractPracticeFollowID(m, sid))
			return compactStateResult("practice_"+act, m, "practice"), nil
		},
	})

	// 11. practice_manage_pilots
	s.registerTool(Tool{
		Name:        "practice_manage_pilots",
		Description: "List, add, change band/channel (supports channelCode like 'R1'..'R8' or 'F4'), or remove pilots in a practice session.",
		InputSchema: objSchema(map[string]any{
			"action":       propEnum("Practice pilot action", "list", "add", "set_channel", "remove"),
			"sessionId":    propString("Practice sessionId (defaults to 'current')"),
			"slotIndex":    propInt("Pilot slotIndex (for add existing pilot, set_channel, or remove)"),
			"callsign":     propString("Callsign when creating a brand-new pilot inline during add"),
			"phoneticName": propString("Optional phonetic pronunciation for add"),
			"channelCode":  propString("Channel shorthand such as 'R1', 'R5', 'F2', 'E1', or 'OFF'"),
			"band":         propString("Band ('R', 'F', 'E', 'A', 'I', 'B' or 1..6)"),
			"channel":      propInt("Channel 0..8"),
			"frequencyMhz": propInt("5.8 GHz frequency in MHz (e.g. 5658)"),
		}, "action"),
		Annotations: mutAnnotations("Manage Practice Session Pilots", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			switch act {
			case "list":
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/practice/sessions/%s/pilots", sid), nil)
				return map[string]any{"pilots": val}, err
			case "add":
				body := map[string]any{}
				if slot := argInt(args, "slotIndex", 0); slot > 0 {
					body["slotIndex"] = slot
				}
				if cs := argStr(args, "callsign"); cs != "" {
					body["callsign"] = cs
				}
				if ph := argStr(args, "phoneticName"); ph != "" {
					body["phoneticName"] = ph
				}
				band, ch, hasChan, err := parseChannelArgs(args)
				if err != nil {
					return nil, err
				}
				if hasChan {
					body["band"] = uint8(band)
					body["channel"] = ch
				}
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/practice/sessions/%s/pilots", sid), body)
				if err != nil {
					return nil, err
				}
				return compactStateResult("add_practice_pilot", m, "practice"), nil
			case "set_channel":
				slot := argInt(args, "slotIndex", 0)
				if slot <= 0 {
					return nil, errors.New("slotIndex is required for set_channel")
				}
				band, ch, hasChan, err := parseChannelArgs(args)
				if err != nil {
					return nil, err
				}
				if !hasChan {
					return nil, errors.New("provide channelCode (e.g. 'R3'), frequencyMhz, or band/channel")
				}
				m, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("/v1/practice/sessions/%s/pilots/%d", sid, slot), map[string]any{
					"band":    uint8(band),
					"channel": ch,
				})
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_practice_pilot_channel", m, "practice"), nil
			case "remove":
				slot := argInt(args, "slotIndex", 0)
				if slot <= 0 {
					return nil, errors.New("slotIndex is required for remove")
				}
				m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/practice/sessions/%s/pilots/%d", sid, slot), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("remove_practice_pilot", m, "practice"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 12. practice_manage_laps
	s.registerTool(Tool{
		Name:        "practice_manage_laps",
		Description: "Inspect or curate recorded laps and crossings in a practice session: list laps, toggle/set lap validity, delete a single lap, clear laps (for one pilot or all pilots), or adjust a gate crossing timestamp.",
		InputSchema: objSchema(map[string]any{
			"action":      propEnum("Practice lap/crossing action", "list", "toggle_lap", "set_invalidated", "delete_lap", "clear_laps", "adjust_crossing"),
			"sessionId":   propString("Practice sessionId (defaults to 'current')"),
			"lapId":       propInt("Target lapId for toggle_lap, set_invalidated, or delete_lap"),
			"invalidated": propBool("Target invalidated state when action='set_invalidated'"),
			"slotIndex":   propInt("Optional pilot slotIndex filter for list or clear_laps"),
			"eventId":     propInt("Crossing eventId when action='adjust_crossing'"),
			"timestampUs": propInt("Adjusted crossing timestamp in microseconds when action='adjust_crossing'"),
			"peakRssiDbm": propNumber("Optional adjusted peak RSSI dBm when action='adjust_crossing'"),
		}, "action"),
		Annotations: mutAnnotations("Manage Practice Laps & Crossings", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			switch act {
			case "list":
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/practice/sessions/%s/laps", sid), nil)
				if err != nil {
					return nil, err
				}
				slotFilter := argInt(args, "slotIndex", 0)
				if slotFilter > 0 {
					if arr, ok := val.([]any); ok {
						filtered := make([]any, 0, len(arr))
						for _, item := range arr {
							if lm, ok := item.(map[string]any); ok && argInt(lm, "slotIndex", 0) == slotFilter {
								filtered = append(filtered, item)
							}
						}
						val = filtered
					}
				}
				return map[string]any{"laps": val}, nil
			case "toggle_lap":
				lapID := argInt(args, "lapId", 0)
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/practice/sessions/%s/laps/%d:toggle", sid, lapID), map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("toggle_practice_lap", m, "practice"), nil
			case "set_invalidated":
				lapID := argInt(args, "lapId", 0)
				inv, ok := argBool(args, "invalidated")
				if !ok {
					return nil, errors.New("invalidated boolean is required for set_invalidated")
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("/v1/practice/sessions/%s/laps/%d", sid, lapID), map[string]any{"invalidated": inv})
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_practice_lap_invalidated", m, "practice"), nil
			case "delete_lap":
				lapID := argInt(args, "lapId", 0)
				m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/practice/sessions/%s/laps/%d", sid, lapID), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("delete_practice_lap", m, "practice"), nil
			case "clear_laps":
				path := fmt.Sprintf("/v1/practice/sessions/%s/laps", sid)
				if slot := argInt(args, "slotIndex", 0); slot > 0 {
					path += fmt.Sprintf("?slotIndex=%d", slot)
				}
				m, _, err := s.callAPIJSON(ctx, "DELETE", path, nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("clear_practice_laps", m, "practice"), nil
			case "adjust_crossing":
				evID := argInt(args, "eventId", 0)
				tsUs := argInt(args, "timestampUs", 0)
				body := map[string]any{"timestampUs": tsUs}
				if peak, ok := argFloat(args, "peakRssiDbm"); ok {
					body["peakRssiDbm"] = peak
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("/v1/practice/sessions/%s/crossings/%d", sid, evID), body)
				if err != nil {
					return nil, err
				}
				return compactStateResult("adjust_practice_crossing", m, "practice"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 13. track_get
	s.registerTool(Tool{
		Name:        "track_get",
		Description: "Inspect the course gates, assigned hardware timers, per-pilot RSSI thresholds, and timing rules for a 'practice' or 'race' session (/v1/{scope}/sessions/{sessionId}/track).",
		InputSchema: objSchema(map[string]any{
			"scope":     propEnum("Session scope ('practice' or 'race', defaults to 'practice')", "practice", "race"),
			"sessionId": propString("Session ID (defaults to 'current')"),
		}),
		Annotations: roAnnotations("Get Scoped Track & Rules"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			sc, err := normalizeTrackScope(args)
			if err != nil {
				return nil, err
			}
			sid := url.PathEscape(defaultSessionID(args))
			_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/%s/sessions/%s/track", sc, sid), nil)
			return val, err
		},
	})

	// 14. track_manage_gates
	s.registerTool(Tool{
		Name:        "track_manage_gates",
		Description: "Add, update (rename, change role START_FINISH/SECTOR_GATE, reorder, or assign a timer), delete, or reset course gates on a practice or race session track.",
		InputSchema: objSchema(map[string]any{
			"scope":           propEnum("Track scope ('practice' or 'race')", "practice", "race"),
			"sessionId":       propString("Session ID (defaults to 'current')"),
			"action":          propEnum("Gate action", "list", "add", "update", "delete", "reset"),
			"gateId":          propInt("Gate ID (required for update and delete)"),
			"name":            propString("Gate display name"),
			"role":            propEnum("Gate role for update ('START_FINISH' or 'SECTOR_GATE')", "START_FINISH", "SECTOR_GATE"),
			"color":           propString("Optional hex color override (#rrggbb) for update"),
			"assignedTimerId": propInt("Assigned hardware timerId (0 to unassign)"),
			"trackOrder":      propInt("0-based gate order along the course"),
		}, "action"),
		Annotations: mutAnnotations("Manage Scoped Track Gates", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			sc, err := normalizeTrackScope(args)
			if err != nil {
				return nil, err
			}
			sid := url.PathEscape(defaultSessionID(args))
			base := fmt.Sprintf("/v1/%s/sessions/%s/track", sc, sid)
			act := argStr(args, "action")
			switch act {
			case "list":
				_, val, err := s.callAPIJSON(ctx, "GET", base+"/gates", nil)
				return map[string]any{"gates": val}, err
			case "add":
				body := map[string]any{
					"name":            argStr(args, "name"),
					"assignedTimerId": argInt(args, "assignedTimerId", 0),
				}
				if _, ok := args["trackOrder"]; ok {
					body["trackOrder"] = argInt(args, "trackOrder", 0)
				}
				m, _, err := s.callAPIJSON(ctx, "POST", base+"/gates", body)
				if err != nil {
					return nil, err
				}
				return compactStateResult("add_gate", m, "track"), nil
			case "update":
				gid := argInt(args, "gateId", 0)
				cur, _, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("%s/gates/%d", base, gid), nil)
				if err != nil {
					return nil, err
				}
				upd := map[string]any{
					"gateId": gid,
					"name":   cur["name"],
					"role":   cur["role"],
					"color":  cur["color"],
				}
				if _, ok := args["name"]; ok {
					upd["name"] = argStr(args, "name")
				}
				if r := argStr(args, "role"); r != "" {
					upd["role"] = r
				}
				if _, ok := args["color"]; ok {
					upd["color"] = argStr(args, "color")
				}
				if _, ok := args["trackOrder"]; ok {
					upd["trackOrder"] = argInt(args, "trackOrder", 0)
				}
				if _, ok := args["assignedTimerId"]; ok {
					upd["assignedTimerId"] = argInt(args, "assignedTimerId", 0)
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("%s/gates/%d", base, gid), upd)
				if err != nil {
					return nil, err
				}
				return compactStateResult("update_gate", m, "track"), nil
			case "delete":
				gid := argInt(args, "gateId", 0)
				m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("%s/gates/%d", base, gid), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("delete_gate", m, "track"), nil
			case "reset":
				m, _, err := s.callAPIJSON(ctx, "POST", base+":reset", map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("reset_track", m, "track"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 15. track_configure_rules
	s.registerTool(Tool{
		Name:        "track_configure_rules",
		Description: "Read or update track-wide timing rules, per-gate/per-pilot RSSI enter/exit thresholds, per-gate rule overrides, or per-pilot-at-gate rule overrides on a practice or race session track.",
		InputSchema: objSchema(map[string]any{
			"scope":      propEnum("Track scope ('practice' or 'race')", "practice", "race"),
			"sessionId":  propString("Session ID (defaults to 'current')"),
			"action":     propEnum("Rules/thresholds operation", "get_rules", "set_rules", "set_thresholds", "get_gate_overrides", "set_gate_overrides", "reset_gate_overrides", "get_pilot_gate_overrides", "set_pilot_gate_overrides", "reset_pilot_gate_overrides"),
			"rules":      propObject("Partial or full TimingRules fields for set_rules (merged onto existing rules)"),
			"thresholds": propArray("Array of {gateId, slotIndex, enterThreshold, exitThreshold} for set_thresholds", propObject("GateThresholdUpdate item")),
			"gateId":     propInt("Gate ID for gate/pilot-gate override actions"),
			"slotIndex":  propInt("Pilot slotIndex for pilot-gate override actions"),
			"overrides":  propObject("GateRuleOverrides object for set_gate_overrides or set_pilot_gate_overrides"),
		}, "action"),
		Annotations: mutAnnotations("Configure Track Rules & Thresholds", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			sc, err := normalizeTrackScope(args)
			if err != nil {
				return nil, err
			}
			sid := url.PathEscape(defaultSessionID(args))
			base := fmt.Sprintf("/v1/%s/sessions/%s/track", sc, sid)
			act := argStr(args, "action")
			switch act {
			case "get_rules":
				_, val, err := s.callAPIJSON(ctx, "GET", base+"/rules", nil)
				return val, err
			case "set_rules":
				cur, _, err := s.callAPIJSON(ctx, "GET", base+"/rules", nil)
				if err != nil {
					return nil, err
				}
				if patch, ok := args["rules"].(map[string]any); ok {
					for k, v := range patch {
						cur[k] = v
					}
				}
				m, _, err := s.callAPIJSON(ctx, "PUT", base+"/rules", cur)
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_track_rules", m, "track"), nil
			case "set_thresholds":
				updates, ok := args["thresholds"]
				if !ok || updates == nil {
					return nil, errors.New("thresholds array is required for set_thresholds")
				}
				m, _, err := s.callAPIJSON(ctx, "PUT", base+"/thresholds", updates)
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_track_thresholds", m, "track"), nil
			case "get_gate_overrides":
				gid := argInt(args, "gateId", 0)
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("%s/gates/%d/rules", base, gid), nil)
				return val, err
			case "set_gate_overrides":
				gid := argInt(args, "gateId", 0)
				m, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("%s/gates/%d/rules", base, gid), args["overrides"])
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_gate_overrides", m, "track"), nil
			case "reset_gate_overrides":
				gid := argInt(args, "gateId", 0)
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("%s/gates/%d/rules:reset", base, gid), map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("reset_gate_overrides", m, "track"), nil
			case "get_pilot_gate_overrides":
				gid := argInt(args, "gateId", 0)
				slot := argInt(args, "slotIndex", 0)
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("%s/gates/%d/pilots/%d/rules", base, gid, slot), nil)
				return val, err
			case "set_pilot_gate_overrides":
				gid := argInt(args, "gateId", 0)
				slot := argInt(args, "slotIndex", 0)
				m, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("%s/gates/%d/pilots/%d/rules", base, gid, slot), args["overrides"])
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_pilot_gate_overrides", m, "track"), nil
			case "reset_pilot_gate_overrides":
				gid := argInt(args, "gateId", 0)
				slot := argInt(args, "slotIndex", 0)
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("%s/gates/%d/pilots/%d/rules:reset", base, gid, slot), map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("reset_pilot_gate_overrides", m, "track"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 16. race_list_sessions
	s.registerTool(Tool{
		Name:        "race_list_sessions",
		Description: "List all race tournament events in the active workspace with lifecycle status, tournament structure, roster counts, and active/selected race IDs.",
		InputSchema: objSchema(nil),
		Annotations: roAnnotations("List Race Sessions"),
		Handler: func(ctx context.Context, _ map[string]any) (any, error) {
			ev, _, err := s.callAPIJSON(ctx, "GET", "/v1/race/sessions", nil)
			if err != nil {
				return nil, err
			}
			var items []map[string]any
			if rawRaces, ok := ev["races"].([]any); ok {
				for _, r := range rawRaces {
					if rm, ok := r.(map[string]any); ok {
						if sum := summarizeRaceStateMap(rm); sum != nil {
							items = append(items, sum)
						}
					}
				}
			}
			return map[string]any{
				"activeRaceId":   ev["activeRaceId"],
				"selectedRaceId": ev["selectedRaceId"],
				"raceCount":      len(items),
				"races":          items,
			}, nil
		},
	})

	// 17. race_manage_session
	s.registerTool(Tool{
		Name:        "race_manage_session",
		Description: "Inspect a race session, create a race, configure tournament format & generate brackets/heats (defaults to generate: true when unstarted so brackets are built immediately!), rename/retag/select a race, or delete a race (requires confirm: true). Note: only checked-in pilots (checkedIn: true) are seeded into generated heats — pass checkInAll: true or use race_manage_roster to check in existing directory pilots.",
		InputSchema: objSchema(map[string]any{
			"action":          propEnum("Race management action", "get", "create", "get_config", "configure", "rename", "set_tags", "select", "delete"),
			"sessionId":       propString("Race sessionId (defaults to 'current' except for delete)"),
			"name":            propString("Race event name for create or rename"),
			"tags":            propArray("Event tags for create or set_tags", map[string]any{"type": "string"}),
			"copyConfig":      propBool("Copy format config from current race when creating"),
			"dontSelect":      propBool("Do not switch selected race when creating"),
			"templateId":      propEnum("Optional tournament format template to apply & generate immediately on create or configure", "double_elimination", "qual_double_elim", "single_elimination", "qual_single_elim", "points_mains", "qual_mains", "cpq_mains", "chase_the_ace", "qual_chase_the_ace", "ladder_mains", "qual_ladder_mains", "multigp_mains", "qual_multigp_mains", "round_robin", "cpq_qualifier", "open_qualifier", "custom"),
			"checkInAll":      propBool("Check in all roster/directory pilots before generating brackets (recommended when racing with all existing pilots)"),
			"config":          propObject("Partial or full RaceSetupConfig fields when action='configure' or 'create' (e.g. { structure: 'single_stage'|'two_stage', mainFormat: 'double_elimination'|'single_elimination'|'points_mains'|'chase_the_ace'|'qualifying'|'open_qualifier', finalsFormat: 'chase_the_ace'|'single_final', aceWinsRequired: 2, pilotsPerHeat: 4, targetLaps: 3, timeLimitSec: 120, qualifyingRounds: 3 })"),
			"generate":        propBool("Generate tournament stages, rounds, and bracket heats (defaults to true when the race has no started heats yet!)"),
			"applyToExisting": propBool("Apply updated rules/timing to existing unstarted heats when generate=false"),
			"confirm":         propBool("Must be true when action='delete'"),
		}, "action"),
		Annotations: mutAnnotations("Manage Race Session & Config", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			switch act {
			case "get":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/race/sessions/"+sid, nil)
				return val, err
			case "get_config":
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/config", sid), nil)
				return val, err
			case "create":
				body := map[string]any{"name": argStr(args, "name")}
				if tags, ok := argStringSlice(args, "tags"); ok {
					body["tags"] = tags
				}
				if cc, ok := argBool(args, "copyConfig"); ok {
					body["copyConfig"] = cc
				}
				if ds, ok := argBool(args, "dontSelect"); ok {
					body["dontSelect"] = ds
				}
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/race/sessions", body)
				if err != nil {
					return nil, err
				}
				newRaceID := extractRaceFollowID(m, "")
				escNewID := url.PathEscape(newRaceID)
				if ciAll, ok := argBool(args, "checkInAll"); ok && ciAll && newRaceID != "" {
					if m2, _, ciErr := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/pilots:checkInAll", escNewID), map[string]any{}); ciErr == nil {
						m = m2
					}
				}
				tpl := argStr(args, "templateId")
				cfgPatch, hasCfgPatch := args["config"].(map[string]any)
				if newRaceID != "" && (tpl != "" || (hasCfgPatch && len(cfgPatch) > 0)) {
					if tpl != "" {
						_, _, _ = s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/bracket:edit", escNewID), map[string]any{
							"action":     "apply_template",
							"templateId": tpl,
						})
					}
					curCfg, _, cErr := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/config", escNewID), nil)
					if cErr == nil {
						for k, v := range cfgPatch {
							curCfg[k] = v
						}
						gen := true
						if explicitGen, hasGen := argBool(args, "generate"); hasGen {
							gen = explicitGen
						}
						if m3, _, pErr := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("/v1/race/sessions/%s/config", escNewID), map[string]any{
							"config":   curCfg,
							"generate": gen,
						}); pErr == nil {
							m = m3
						}
					}
					if ds, _ := argBool(args, "dontSelect"); !ds {
						s.followUI(ctx, args, "races", "edit", newRaceID)
					}
					return compactStateResult("create_race", m, "race"), nil
				}
				if ds, _ := argBool(args, "dontSelect"); !ds {
					s.followUI(ctx, args, "races", "format", newRaceID)
				}
				return compactStateResult("create_race", m, "race"), nil
			case "configure":
				curRace, _, err := s.callAPIJSON(ctx, "GET", "/v1/race/sessions/"+sid, nil)
				if err != nil {
					return nil, err
				}
				curCfg, _ := curRace["config"].(map[string]any)
				if curCfg == nil {
					curCfg, _, err = s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/config", sid), nil)
					if err != nil {
						return nil, err
					}
				}
				// Check whether any heat has already started and how many pilots are checked in
				hasStartedHeat := false
				if rawHeats, ok := curRace["heats"].([]any); ok {
					for _, item := range rawHeats {
						hm, _ := item.(map[string]any)
						st, _ := hm["state"].(string)
						if st != "" && st != "pending" && st != "ready" {
							hasStartedHeat = true
							break
						}
					}
				}
				checkedInCount := 0
				rosterCount := 0
				if rawRoster, ok := curRace["roster"].([]any); ok {
					rosterCount = len(rawRoster)
					for _, item := range rawRoster {
						if pm, _ := item.(map[string]any); pm != nil {
							if ci, _ := pm["checkedIn"].(bool); ci {
								checkedInCount++
							}
						}
					}
				}

				gen := !hasStartedHeat
				if explicitGen, hasGen := argBool(args, "generate"); hasGen {
					gen = explicitGen
				}
				applyExisting, hasApply := argBool(args, "applyToExisting")
				if !hasApply && !gen && hasStartedHeat {
					applyExisting = true
				}

				// Check in all roster pilots if requested OR if generating a brand-new draft race where 0 pilots were checked in yet
				wantCheckInAll, hasCheckInAll := argBool(args, "checkInAll")
				if (hasCheckInAll && wantCheckInAll) || (!hasCheckInAll && gen && checkedInCount == 0 && rosterCount > 0) {
					_, _, _ = s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/pilots:checkInAll", sid), map[string]any{})
				}

				if tpl := argStr(args, "templateId"); tpl != "" {
					if _, _, tErr := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/bracket:edit", sid), map[string]any{
						"action":     "apply_template",
						"templateId": tpl,
					}); tErr != nil {
						return nil, tErr
					}
					if refreshedCfg, _, rErr := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/config", sid), nil); rErr == nil {
						curCfg = refreshedCfg
					}
				}

				if patch, ok := args["config"].(map[string]any); ok {
					for k, v := range patch {
						curCfg[k] = v
					}
				}
				m, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("/v1/race/sessions/%s/config", sid), map[string]any{
					"config":          curCfg,
					"generate":        gen,
					"applyToExisting": applyExisting,
				})
				if err != nil {
					return nil, err
				}
				nextTab := "format"
				if gen {
					nextTab = "edit"
				} else if hasStartedHeat {
					nextTab = "control"
				}
				s.followUI(ctx, args, "races", nextTab, extractRaceFollowID(m, argStr(args, "sessionId")))
				return compactStateResult("configure_race", m, "race"), nil
			case "rename":
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/race/sessions/"+sid, map[string]any{"name": argStr(args, "name")})
				if err != nil {
					return nil, err
				}
				return compactStateResult("rename_race", m, "race"), nil
			case "set_tags":
				tags, _ := argStringSlice(args, "tags")
				if tags == nil {
					tags = []string{}
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/race/sessions/"+sid, map[string]any{"tags": tags})
				if err != nil {
					return nil, err
				}
				return compactStateResult("set_race_tags", m, "race"), nil
			case "select":
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/race/sessions/"+sid, map[string]any{"selected": true})
				if err != nil {
					return nil, err
				}
				s.followUI(ctx, args, "races", "control", extractRaceFollowID(m, argStr(args, "sessionId")))
				return compactStateResult("select_race", m, "race"), nil
			case "delete":
				if err := requireConfirm(args, "deleting race session"); err != nil {
					return nil, err
				}
				rawID := argStr(args, "sessionId")
				if rawID == "" {
					return nil, errors.New("explicit sessionId is required for delete")
				}
				m, _, err := s.callAPIJSON(ctx, "DELETE", "/v1/race/sessions/"+url.PathEscape(rawID), nil)
				if err != nil {
					return nil, err
				}
				return compactStateResult("delete_race", m, "race"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 18. race_control_lifecycle
	s.registerTool(Tool{
		Name:        "race_control_lifecycle",
		Description: "Control race event lifecycle (/v1/race/sessions/{sessionId}:{start|pause|resume|stop|complete|scrap|reopen}). 'stop' triggers an emergency stop; 'scrap' requires confirm: true.",
		InputSchema: objSchema(map[string]any{
			"action":         propEnum("Race lifecycle verb", "start", "pause", "resume", "stop", "complete", "scrap", "reopen"),
			"sessionId":      propString("Race sessionId (defaults to 'current')"),
			"reason":         propString("Optional emergency stop or lifecycle reason"),
			"preemptOngoing": propBool("Automatically pause an ongoing session/race if needed"),
			"confirm":        propBool("Must be true when action='scrap'"),
		}, "action"),
		Annotations: mutAnnotations("Control Race Lifecycle", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			if act == "scrap" {
				if err := requireConfirm(args, "scrapping race session"); err != nil {
					return nil, err
				}
			}
			preempt, _ := argBool(args, "preemptOngoing")
			sid := url.PathEscape(defaultSessionID(args))
			m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s:%s", sid, act), map[string]any{
				"reason":         argStr(args, "reason"),
				"preemptOngoing": preempt,
			})
			if err != nil {
				return nil, err
			}
			nextTab := "control"
			if act == "complete" {
				nextTab = "review"
			}
			s.followUI(ctx, args, "races", nextTab, extractRaceFollowID(m, argStr(args, "sessionId")))
			return compactStateResult("race_"+act, m, "race"), nil
		},
	})

	// 19. race_manage_roster
	s.registerTool(Tool{
		Name:        "race_manage_roster",
		Description: "Manage a race session's pilot roster: list roster, add an existing or new pilot (automatically checked in), check in all directory pilots ('check_in_all'), or update pilot check-in/attendance ('active', 'away', 'forfeit') and note. Note: existing directory pilots start with checkedIn=false on a newly created race until check_in_all or update_pilot(checkedIn=true) is called.",
		InputSchema: objSchema(map[string]any{
			"action":       propEnum("Roster action", "list", "add", "check_in_all", "update_pilot"),
			"sessionId":    propString("Race sessionId (defaults to 'current')"),
			"slotIndex":    propInt("Pilot slotIndex for add (existing pilot) or update_pilot"),
			"callsign":     propString("Callsign when creating a new pilot during add"),
			"phoneticName": propString("Optional phonetic name during add"),
			"checkedIn":    propBool("Pilot check-in flag for update_pilot"),
			"attendance":   propEnum("Attendance status for update_pilot", "active", "away", "forfeit"),
			"pilotNote":    propString("Marshal/director note for update_pilot"),
		}, "action"),
		Annotations: mutAnnotations("Manage Race Roster", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			followRosterOrBracket := func(m map[string]any) {
				followTab := "pilots"
				if rs, ok := m["raceState"].(map[string]any); ok {
					if gen, _ := rs["generated"].(bool); gen {
						followTab = "edit"
					}
				}
				s.followUI(ctx, args, "races", followTab, extractRaceFollowID(m, argStr(args, "sessionId")))
			}
			switch act {
			case "list":
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/pilots", sid), nil)
				return map[string]any{"roster": val}, err
			case "add":
				body := map[string]any{}
				if slot := argInt(args, "slotIndex", 0); slot > 0 {
					body["slotIndex"] = slot
				}
				if cs := argStr(args, "callsign"); cs != "" {
					body["callsign"] = cs
				}
				if ph := argStr(args, "phoneticName"); ph != "" {
					body["phoneticName"] = ph
				}
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/pilots", sid), body)
				if err != nil {
					return nil, err
				}
				followRosterOrBracket(m)
				return compactStateResult("add_race_pilot", m, "race"), nil
			case "check_in_all":
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/pilots:checkInAll", sid), map[string]any{})
				if err != nil {
					return nil, err
				}
				followRosterOrBracket(m)
				return compactStateResult("check_in_all_pilots", m, "race"), nil
			case "update_pilot":
				slot := argInt(args, "slotIndex", 0)
				if slot <= 0 {
					return nil, errors.New("slotIndex is required for update_pilot")
				}
				body := map[string]any{}
				if ci, ok := argBool(args, "checkedIn"); ok {
					body["checkedIn"] = ci
				}
				if att := argStr(args, "attendance"); att != "" {
					body["attendance"] = att
				}
				if _, ok := args["pilotNote"]; ok {
					body["pilotNote"] = argStr(args, "pilotNote")
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("/v1/race/sessions/%s/pilots/%d", sid, slot), body)
				if err != nil {
					return nil, err
				}
				followRosterOrBracket(m)
				return compactStateResult("update_race_pilot", m, "race"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 20. race_control_stage_bracket
	s.registerTool(Tool{
		Name:        "race_control_stage_bracket",
		Description: "Advance tournament stages, run stage lifecycle actions ('activate_stage', 'pause_stage', 'resume_stage', 'complete_stage_early', 'reopen_stage_early'), or apply bracket edits (/v1/race/sessions/{sessionId}/bracket:edit).",
		InputSchema: objSchema(map[string]any{
			"action":      propEnum("Stage or bracket action", "advance", "stage_control", "bracket_edit"),
			"sessionId":   propString("Race sessionId (defaults to 'current')"),
			"stageRef":    propString("Stage index ('1', '2') or stageId or 'current' (defaults to 'current')"),
			"stageAction": propEnum("Stage lifecycle verb when action='stage_control'", "activate_stage", "pause_stage", "resume_stage", "complete_stage_early", "reopen_stage_early"),
			"edit":        propObject("BracketEditPayload object when action='bracket_edit'"),
		}, "action"),
		Annotations: mutAnnotations("Control Race Stages & Bracket", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			stageRef := argStr(args, "stageRef")
			if stageRef == "" {
				stageRef = "current"
			}
			switch act {
			case "advance":
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/stages/%s:advance", sid, url.PathEscape(stageRef)), map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("advance_stage", m, "race"), nil
			case "stage_control":
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/stages/%s:control", sid, url.PathEscape(stageRef)), map[string]any{
					"stageAction": argStr(args, "stageAction"),
				})
				if err != nil {
					return nil, err
				}
				return compactStateResult("stage_control", m, "race"), nil
			case "bracket_edit":
				editBody, ok := args["edit"]
				if !ok || editBody == nil {
					return nil, errors.New("edit object is required for bracket_edit")
				}
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/bracket:edit", sid), editBody)
				if err != nil {
					return nil, err
				}
				return compactStateResult("bracket_edit", m, "race"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 21. race_control_heat
	s.registerTool(Tool{
		Name:        "race_control_heat",
		Description: "Read the live race/heat clock ('clock') or control heat execution ('start', 'pause', 'resume', 'stop', 'cancel', 'emergency_stop', 'reset', 'restart', 'confirm', 'unlock', 'select', 'next_heat', 'open_qual_start_pack').",
		InputSchema: objSchema(map[string]any{
			"action":         propEnum("Operation ('clock' to inspect, 'control' to execute heatAction)", "clock", "control"),
			"sessionId":      propString("Race sessionId (defaults to 'current')"),
			"heatId":         propString("Target heatId (defaults to 'current')"),
			"heatAction":     propString("Heat control verb when action='control' (e.g. 'start', 'pause', 'resume', 'stop', 'confirm', 'next_heat', 'select', 'reset')"),
			"preemptOngoing": propBool("Automatically preempt another ongoing session when starting a heat"),
		}, "action"),
		Annotations: mutAnnotations("Inspect or Control Race Heat", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			if act == "clock" {
				rs, _, err := s.callAPIJSON(ctx, "GET", "/v1/race/clock", nil)
				if err != nil {
					return nil, err
				}
				return map[string]any{
					"summary": summarizeRaceStateMap(rs),
					"heats":   rs["heats"],
				}, nil
			}
			if act != "control" {
				return nil, fmt.Errorf("unknown action %q (expected 'clock' or 'control')", act)
			}
			heatVerb := argStr(args, "heatAction")
			if heatVerb == "" {
				return nil, errors.New("heatAction is required when action='control'")
			}
			sid := url.PathEscape(defaultSessionID(args))
			heatID := argStr(args, "heatId")
			if heatID == "" {
				heatID = "current"
			}
			preempt, _ := argBool(args, "preemptOngoing")
			body := map[string]any{
				"action":         heatVerb,
				"preemptOngoing": preempt,
			}
			if !strings.EqualFold(heatID, "current") {
				body["heatId"] = heatID
			}
			m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/heats/%s:control", sid, url.PathEscape(heatID)), body)
			if err != nil {
				return nil, err
			}
			s.followUI(ctx, args, "races", "control", extractRaceFollowID(m, argStr(args, "sessionId")))
			return compactStateResult("heat_"+heatVerb, m, "race"), nil
		},
	})

	// 22. race_marshal_pilot
	s.registerTool(Tool{
		Name:        "race_marshal_pilot",
		Description: "Apply live or post-heat marshal rulings on a pilot in a heat (manual laps, lap invalidation, time penalties, DNF/DQ/DNS) or adjust a race gate crossing timestamp.",
		InputSchema: objSchema(map[string]any{
			"action":      propEnum("Marshal action kind", "marshal", "adjust_crossing"),
			"sessionId":   propString("Race sessionId (defaults to 'current')"),
			"heatId":      propString("Heat ID for marshal (defaults to 'current')"),
			"slotIndex":   propInt("Pilot slotIndex for marshal"),
			"marshal":     propObject("RaceMarshalPayload fields (e.g. {action: 'add_manual_lap' | 'toggle_lap_invalid' | 'set_status' | 'set_penalty', lapId, status, penaltySeconds, note})"),
			"eventId":     propInt("Crossing eventId when action='adjust_crossing'"),
			"timestampUs": propInt("Adjusted crossing timestamp in microseconds when action='adjust_crossing'"),
			"peakRssiDbm": propNumber("Optional adjusted peak RSSI dBm when action='adjust_crossing'"),
		}, "action"),
		Annotations: mutAnnotations("Marshal Pilot in Heat", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			switch act {
			case "marshal":
				slot := argInt(args, "slotIndex", 0)
				if slot <= 0 {
					return nil, errors.New("slotIndex is required for marshal")
				}
				heatID := argStr(args, "heatId")
				if heatID == "" {
					heatID = "current"
				}
				payload, _ := args["marshal"].(map[string]any)
				if payload == nil {
					return nil, errors.New("marshal payload object is required")
				}
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/heats/%s/pilots/%d:marshal", sid, url.PathEscape(heatID), slot), payload)
				if err != nil {
					return nil, err
				}
				return compactStateResult("marshal_pilot", m, "race"), nil
			case "adjust_crossing":
				evID := argInt(args, "eventId", 0)
				tsUs := argInt(args, "timestampUs", 0)
				body := map[string]any{"timestampUs": tsUs}
				if peak, ok := argFloat(args, "peakRssiDbm"); ok {
					body["peakRssiDbm"] = peak
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", fmt.Sprintf("/v1/race/sessions/%s/crossings/%d", sid, evID), body)
				if err != nil {
					return nil, err
				}
				return compactStateResult("adjust_race_crossing", m, "race"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 23. race_get_standings
	s.registerTool(Tool{
		Name:        "race_get_standings",
		Description: "Return structured race leaderboard standings, stage summaries, and bracket progression as JSON, or export tournament standings as CSV.",
		InputSchema: objSchema(map[string]any{
			"sessionId":  propString("Race sessionId (defaults to 'current')"),
			"stageIndex": propInt("Optional 1-based stageIndex filter for CSV export"),
			"format":     propEnum("Output format ('json' or 'csv', defaults to 'json')", "json", "csv"),
		}),
		Annotations: roAnnotations("Get Race Standings"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			sid := url.PathEscape(defaultSessionID(args))
			format := strings.ToLower(argStr(args, "format"))
			if format == "csv" {
				path := fmt.Sprintf("/v1/race/sessions/%s/standings.csv", sid)
				if stIdx := argInt(args, "stageIndex", 0); stIdx > 0 {
					path += fmt.Sprintf("?stageIndex=%d", stIdx)
				}
				code, raw, _, err := s.callAPI(ctx, "GET", path, nil)
				if err != nil {
					return nil, err
				}
				if code >= 400 {
					return nil, errors.New(extractAPIError(raw, code))
				}
				return map[string]any{"csv": string(raw)}, nil
			}
			rs, _, err := s.callAPIJSON(ctx, "GET", "/v1/race/sessions/"+sid, nil)
			if err != nil {
				return nil, err
			}
			return map[string]any{
				"summary":   summarizeRaceStateMap(rs),
				"standings": rs["standings"],
				"stages":    rs["stages"],
			}, nil
		},
	})

	// 24. multigp_sync
	s.registerTool(Tool{
		Name:        "multigp_sync",
		Description: "Import MultiGP chapter races, append ZippyQ rounds, build MultiGP result sync plans, mark heats synced, or proxy requests to MultiGP RaceSync WebService.",
		InputSchema: objSchema(map[string]any{
			"action":     propEnum("MultiGP operation", "import_race", "append_zippyq", "sync_plan", "mark_synced", "proxy"),
			"sessionId":  propString("Race sessionId (defaults to 'current' for append_zippyq, sync_plan, mark_synced)"),
			"race":       propObject("MultiGP RaceViewData object for import_race"),
			"importMode": propEnum("Import mode for import_race", "schedule", "zippyq", "bracket"),
			"templateId": propString("Optional format templateId for import_race"),
			"rounds":     propArray("ScheduleRound array for append_zippyq", propObject("ScheduleRound")),
			"forceAll":   propBool("Include already-synced heats in sync_plan"),
			"syncState":  propObject("MultiGPMarkSyncedParams object for mark_synced"),
			"method":     propEnum("HTTP method for proxy ('POST' or 'PUT')", "POST", "PUT"),
			"subPath":    propString("MultiGP WebService subPath for proxy (e.g. 'race/view')"),
			"body":       propObject("Request body for proxy"),
		}, "action"),
		Annotations: mutAnnotations("MultiGP Import & Result Sync", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			sid := url.PathEscape(defaultSessionID(args))
			switch act {
			case "import_race":
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/race/sessions:importMultiGP", map[string]any{
					"race":       args["race"],
					"importMode": argStr(args, "importMode"),
					"templateId": argStr(args, "templateId"),
				})
				if err != nil {
					return nil, err
				}
				if cr, ok := m["createdRace"].(map[string]any); ok {
					if rid, _ := cr["raceId"].(string); rid != "" {
						s.followUI(ctx, args, "races", "control", rid)
					}
					return map[string]any{"ok": true, "createdRace": summarizeRaceStateMap(cr)}, nil
				}
				return m, nil
			case "append_zippyq":
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/race/sessions/%s/multigp:appendZippyQ", sid), map[string]any{
					"rounds": args["rounds"],
				})
				return m, err
			case "sync_plan":
				q := ""
				if fa, ok := argBool(args, "forceAll"); ok && fa {
					q = "?forceAll=1"
				}
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/race/sessions/%s/multigp/sync-plan%s", sid, q), nil)
				return val, err
			case "mark_synced":
				m, _, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("/v1/race/sessions/%s/multigp/sync-state", sid), args["syncState"])
				if err != nil {
					return nil, err
				}
				return compactStateResult("multigp_mark_synced", m, "race"), nil
			case "proxy":
				method := strings.ToUpper(argStr(args, "method"))
				if method == "" {
					method = "POST"
				}
				sub := strings.TrimPrefix(argStr(args, "subPath"), "/")
				_, val, err := s.callAPIJSON(ctx, method, "/v1/race/multigp/proxy/"+sub, args["body"])
				return val, err
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})
}
