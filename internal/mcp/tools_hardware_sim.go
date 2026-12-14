package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

func (s *Server) registerHardwareSimAndStreamTools() {
	// 25. slaprf_hardware_manage
	s.registerTool(Tool{
		Name:        "slaprf_hardware_manage",
		Description: "Manage physical SlapRF ESP32-C5 USB, Bluetooth LE, and PoE Ethernet ('network') Hub/Spoke timers: list ports/BLE advertisements/LAN bridges, inspect PoE bridge status, inspect STATUS? & Spoke telemetry, connect, disconnect, forget paired timers, send console commands ('STATUS?', 'SLAPRF?', 'BOOTLOG?', 'PANIC?'), select USB debug slot, or toggle 5.8 GHz Raceband spectrum survey.",
		InputSchema: objSchema(map[string]any{
			"transport":  propEnum("Hardware transport ('usb', 'bluetooth', or 'network', defaults to 'usb')", "usb", "bluetooth", "network"),
			"action":     propEnum("Hardware operation", "ports", "devices", "bridge_status", "bridge_action", "status", "connect", "disconnect", "disconnect_all", "forget", "command", "survey_get", "survey_set", "debug_slot_get", "debug_slot_set"),
			"showAll":    propBool("Include non-matching serial ports when action='ports'"),
			"slotIndex":  propInt("0-based connection pool slotIndex (0..7)"),
			"portName":   propString("Serial port path (e.g. '/dev/ttyACM0', 'COM5'), BLE target ('ble:<FP>'), or PoE Bridge TCP target ('tcp://<ip>:5480') when action='connect'"),
			"fp":         propString("Timer fingerprint hex when forgetting a saved timer"),
			"command":    propString("Console command string when action='command' (e.g. 'STATUS?', 'BOOTLOG?')"),
			"expectType": propString("Optional reply event type to await when action='command' (e.g. 'status', 'config', 'bootlog')"),
			"timeoutMs":  propInt("Command reply timeout in ms (default 3000)"),
			"surveyOn":   propBool("Enable or disable 5.8 GHz Raceband spectrum survey when action='survey_set'"),
			"payload":    propObject("Optional request body when action='bridge_action'"),
			"confirm":    propBool("Must be true when action='forget'"),
		}, "action"),
		Annotations: mutAnnotations("Manage SlapRF USB, Bluetooth & PoE Hardware", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			tr := strings.ToLower(argStr(args, "transport"))
			if tr == "" {
				tr = "usb"
			}
			if tr != "usb" && tr != "bluetooth" && tr != "network" {
				return nil, fmt.Errorf("transport must be 'usb', 'bluetooth', or 'network' (got %q)", tr)
			}
			base := "/v1/slaprf/" + tr
			act := argStr(args, "action")
			slot := argInt(args, "slotIndex", 0)

			switch act {
			case "ports":
				q := ""
				if all, ok := argBool(args, "showAll"); ok && all {
					q = "?all=1"
				}
				_, val, err := s.callAPIJSON(ctx, "GET", base+"/ports"+q, nil)
				return val, err
			case "devices":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/slaprf/network/devices", nil)
				return val, err
			case "bridge_status":
				q := ""
				if pn := argStr(args, "portName"); pn != "" {
					q = "?target=" + url.QueryEscape(pn)
				}
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/slaprf/network/bridge"+q, nil)
				return val, err
			case "bridge_action":
				payload := args["payload"]
				if payload == nil {
					payload = map[string]any{}
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/slaprf/network/bridge:action", payload)
				return val, err
			case "status":
				_, val, err := s.callAPIJSON(ctx, "GET", base+"/connections", nil)
				return val, err
			case "connect":
				portName := argStr(args, "portName")
				if portName == "" {
					return nil, errors.New("portName is required for connect")
				}
				_, val, err := s.callAPIJSON(ctx, "POST", base+"/connections", map[string]any{
					"slotIndex": slot,
					"portName":  portName,
				})
				if err == nil {
					s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
				}
				return val, err
			case "disconnect":
				_, val, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("%s/connections/%d", base, slot), nil)
				if err == nil {
					s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
				}
				return val, err
			case "disconnect_all":
				_, val, err := s.callAPIJSON(ctx, "POST", base+"/connections:disconnectAll", map[string]any{})
				if err == nil {
					s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
				}
				return val, err
			case "forget":
				if err := requireConfirm(args, "forgetting paired SlapRF timer"); err != nil {
					return nil, err
				}
				fp := argStr(args, "fp")
				_, hasSlot := args["slotIndex"]
				if tr == "bluetooth" && hasSlot {
					q := "?forget=1"
					if fp != "" {
						q += "&fp=" + url.QueryEscape(fp)
					}
					_, val, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("%s/connections/%d%s", base, slot, q), nil)
					return val, err
				}
				if fp == "" {
					return nil, errors.New("fp (fingerprint) is required for forget")
				}
				_, val, err := s.callAPIJSON(ctx, "DELETE", "/v1/slaprf/known-timers/"+url.PathEscape(fp), nil)
				return val, err
			case "command":
				cmd := argStr(args, "command")
				if cmd == "" {
					return nil, errors.New("command is required")
				}
				_, val, err := s.callAPIJSON(ctx, "POST", base+":command", map[string]any{
					"slotIndex":  slot,
					"command":    cmd,
					"expectType": argStr(args, "expectType"),
					"timeoutMs":  argInt(args, "timeoutMs", 3000),
				})
				return val, err
			case "survey_get":
				_, val, err := s.callAPIJSON(ctx, "GET", base+"/survey", nil)
				return val, err
			case "survey_set":
				on, ok := argBool(args, "surveyOn")
				if !ok {
					return nil, errors.New("surveyOn boolean is required for survey_set")
				}
				_, val, err := s.callAPIJSON(ctx, "PUT", base+"/survey", map[string]any{"on": on})
				return val, err
			case "debug_slot_get":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/slaprf/usb/debug-slot", nil)
				return val, err
			case "debug_slot_set":
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/slaprf/usb/debug-slot", map[string]any{"slotIndex": slot})
				return val, err
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 26. external_hardware_manage
	s.registerTool(Tool{
		Name:        "external_hardware_manage",
		Description: "Discover, connect, disconnect, sync channels, scan spectrum, or configure external timing systems: ImmersionRC LapRF 8-Way ('laprf'), RotorHazard ('rotorhazard'), FPVGate ('fpvgate'), and the built-in LapRF TCP :5403 Emulator ('laprf_emulator').",
		InputSchema: objSchema(map[string]any{
			"system":  propEnum("External hardware family", "laprf", "rotorhazard", "fpvgate", "laprf_emulator"),
			"action":  propEnum("Action to execute", "discover_lan", "usb_ports", "status", "connect", "disconnect", "sync", "scan", "debug_stream", "configure"),
			"timerId": propInt("Timer ID for disconnect, scan, or debug_stream"),
			"config":  propObject("Connection parameters (host, port, transport, portName, label, username, password) for connect, scan parameters (mode, minFreqMhz, maxFreqMhz, stepMhz) for scan, or emulator config (enabled, port, bind) for configure"),
			"active":  propBool("Enable or disable RotorHazard/FPVGate debug RSSI stream when action='debug_stream'"),
		}, "system", "action"),
		Annotations: mutAnnotations("Manage LapRF, RotorHazard, FPVGate & Emulator Links", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			sys := argStr(args, "system")
			act := argStr(args, "action")
			tid := argInt(args, "timerId", 0)
			cfgObj := args["config"]
			if cfgObj == nil {
				cfgObj = map[string]any{}
			}

			switch sys {
			case "laprf":
				switch act {
				case "discover_lan":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/laprf/network/devices", nil)
					return val, err
				case "usb_ports":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/laprf/usb/ports", nil)
					return val, err
				case "status":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/laprf/connections", nil)
					return val, err
				case "connect":
					_, val, err := s.callAPIJSON(ctx, "POST", "/v1/laprf/connections", cfgObj)
					if err == nil {
						s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
					}
					return val, err
				case "disconnect":
					_, val, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/laprf/connections/%d", tid), nil)
					if err == nil {
						s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
					}
					return val, err
				case "sync":
					_, val, err := s.callAPIJSON(ctx, "POST", "/v1/laprf:sync", map[string]any{})
					return val, err
				default:
					return nil, fmt.Errorf("unsupported action %q for laprf", act)
				}

			case "rotorhazard", "fpvgate":
				base := "/v1/" + sys
				switch act {
				case "discover_lan":
					_, val, err := s.callAPIJSON(ctx, "GET", base+"/network/devices", nil)
					return val, err
				case "usb_ports":
					_, val, err := s.callAPIJSON(ctx, "GET", base+"/usb/ports", nil)
					return val, err
				case "status":
					_, val, err := s.callAPIJSON(ctx, "GET", base+"/connections", nil)
					return val, err
				case "connect":
					_, val, err := s.callAPIJSON(ctx, "POST", base+"/connections", cfgObj)
					if err == nil {
						s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
					}
					return val, err
				case "disconnect":
					_, val, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("%s/connections/%d", base, tid), nil)
					if err == nil {
						s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
					}
					return val, err
				case "sync":
					_, val, err := s.callAPIJSON(ctx, "POST", base+":sync", map[string]any{})
					return val, err
				case "scan":
					_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("%s/connections/%d:scan", base, tid), cfgObj)
					return val, err
				case "debug_stream":
					active, _ := argBool(args, "active")
					_, val, err := s.callAPIJSON(ctx, "PUT", fmt.Sprintf("%s/connections/%d/debug-stream", base, tid), map[string]any{"active": active})
					return val, err
				default:
					return nil, fmt.Errorf("unsupported action %q for %s", act, sys)
				}

			case "laprf_emulator":
				switch act {
				case "status":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/laprf-emulator", nil)
					return val, err
				case "configure":
					_, val, err := s.callAPIJSON(ctx, "PATCH", "/v1/laprf-emulator", cfgObj)
					if err == nil {
						s.followUI(ctx, args, "laprf-emulator", "", "", "laprf-emulator")
					}
					return val, err
				default:
					return nil, fmt.Errorf("unsupported action %q for laprf_emulator (use 'status' or 'configure')", act)
				}
			default:
				return nil, fmt.Errorf("unknown system %q", sys)
			}
		},
	})

	// 27. sim_control
	s.registerTool(Tool{
		Name:        "sim_control",
		Description: "Inspect or control SlapRF's isolated Flight & Track Simulator (/v1/sim): enable/disable simulation workspace ('running'), set playback speed (1, 5, 20), toggle track walker, trigger a synchronized 6S pack launch burst, or trigger a pilot action ('crash', 'recover', 'walk-recover', 'pit', 'pause', 'break', 'launch', 'resume', 'refill-launch').",
		InputSchema: objSchema(map[string]any{
			"action":          propEnum("Simulator operation", "status", "configure", "pack_burst", "pilot_action"),
			"running":         propBool("Enable (true) or disable (false) Simulation mode when action='configure'"),
			"speedMultiplier": propInt("Playback speed multiplier (e.g. 1, 5, 20) when action='configure'"),
			"trackWalker":     propBool("Enable or disable simulated track walker when action='configure'"),
			"slotIndex":       propInt("1-based pilot slotIndex when action='pilot_action'"),
			"pilotAction":     propEnum("Simulated pilot flight/pit action", "crash", "recover", "walk-recover", "pit", "pause", "break", "launch", "resume", "refill-launch"),
		}, "action"),
		Annotations: mutAnnotations("Control Flight Simulator", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			switch act {
			case "status":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/sim", nil)
				return val, err
			case "configure":
				body := map[string]any{}
				if run, ok := argBool(args, "running"); ok {
					body["running"] = run
				}
				if _, ok := args["speedMultiplier"]; ok {
					body["speedMultiplier"] = argInt(args, "speedMultiplier", 1)
				}
				if tw, ok := argBool(args, "trackWalker"); ok {
					body["trackWalker"] = tw
				}
				m, _, err := s.callAPIJSON(ctx, "PATCH", "/v1/sim", body)
				if err != nil {
					return nil, err
				}
				return compactStateResult("sim_configure", m, "sim"), nil
			case "pack_burst":
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/sim:packBurst", map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("sim_pack_burst", m, "sim"), nil
			case "pilot_action":
				slot := argInt(args, "slotIndex", 0)
				pa := argStr(args, "pilotAction")
				if slot <= 0 || pa == "" {
					return nil, errors.New("slotIndex and pilotAction are required for pilot_action")
				}
				m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/pilots/%d:action", slot), map[string]any{"action": pa})
				if err != nil {
					return nil, err
				}
				return compactStateResult("sim_pilot_"+pa, m, "sim"), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 28. sim_hardware_manage
	s.registerTool(Tool{
		Name: "sim_hardware_manage",
		Description: "Manage simulated hardware benches inside Simulation mode: plug/unplug simulated Hub H1 connection ('hub_usb' with action='set', connected=true — required so simulated SlapRF timers H1/T1..T6 come online on Track and Network!), " +
			"manage simulated PoE Ethernet bridge ('poe_bridge'), add/reset/flash/erase/toggle-power simulated SlapRF boards ('slaprf_board' — pass role='hub' & label='H1' or role='timer' & label='T1'..'T6' when adding or flashing so the board is flashed and ready), " +
			"manage simulated LapRF ('laprf'), RotorHazard ('rotorhazard'), or FPVGate ('fpvgate') units, or inspect/mutate the simulated MultiGP chapter ('multigp').",
		InputSchema: objSchema(map[string]any{
			"target":    propEnum("Simulated subsystem target", "hub_usb", "poe_bridge", "slaprf_board", "laprf", "rotorhazard", "fpvgate", "multigp"),
			"action":    propString("Operation: for hub_usb ('get'|'set'); for poe_bridge ('discover'|'status'|'action'); for slaprf_board ('add'|'reset'|'delete'|'toggle_power'|'erase'|'flash'|'rssi'); for laprf/rotorhazard/fpvgate ('discover'|'add'|'reset'|'delete'|'action'|'scan'); for multigp ('get_admin'|'admin_action')"),
			"timerId":   propInt("Simulated timerId when targeting a specific board/unit"),
			"connected": propBool("Simulated Hub H1 connected state when target='hub_usb' and action='set' (set true to bring simulated H1 and Spoke timers T1..T6 online)"),
			"role":      propEnum("Timer firmware role when target='slaprf_board' and action='add' or 'flash'", "hub", "timer"),
			"label":     propString("Timer label (e.g. 'H1' for hub, 'T1'..'T6' for spoke timers) when target='slaprf_board' and action='add' or 'flash'"),
			"board":     propString("Optional ESP32-C5 board variant ID (e.g. 'xiao_c5', 'waveshare_c5_wifi6_kit') when target='slaprf_board'"),
			"payload":   propObject("Optional request body for add, flash, action, scan, or admin_action"),
		}, "target", "action"),
		Annotations: mutAnnotations("Manage Simulated Hardware Benches", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			target := argStr(args, "target")
			act := argStr(args, "action")
			tid := argInt(args, "timerId", 0)
			payloadMap := map[string]any{}
			if rawMap, ok := args["payload"].(map[string]any); ok {
				for k, v := range rawMap {
					payloadMap[k] = v
				}
			}
			for _, k := range []string{"role", "label", "board"} {
				if v := argStr(args, k); v != "" {
					if _, exists := payloadMap[k]; !exists {
						payloadMap[k] = v
					}
				}
			}
			var payload any = payloadMap

			switch target {
			case "hub_usb":
				if act == "get" {
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/sim/slaprf/hub-usb", nil)
					return val, err
				}
				conn, ok := argBool(args, "connected")
				if !ok {
					return nil, errors.New("connected boolean is required for hub_usb set")
				}
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/sim/slaprf/hub-usb", map[string]any{"connected": conn})
				if err == nil {
					s.followUI(ctx, args, "network", "", "", "network", "debug", "practice", "races")
				}
				return val, err

			case "poe_bridge":
				switch act {
				case "discover":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/sim/slaprf/network/devices", nil)
					return val, err
				case "status":
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/sim/slaprf/network/bridge", nil)
					return val, err
				case "action":
					_, val, err := s.callAPIJSON(ctx, "POST", "/v1/sim/slaprf/network/bridge:action", payload)
					return val, err
				default:
					return nil, fmt.Errorf("unknown poe_bridge action %q", act)
				}

			case "slaprf_board":
				switch act {
				case "add":
					m, _, err := s.callAPIJSON(ctx, "POST", "/v1/sim/slaprf/timers", payload)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_add_timer", m, "timers"), nil
				case "reset":
					m, _, err := s.callAPIJSON(ctx, "POST", "/v1/sim/slaprf/timers:reset", map[string]any{})
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_reset_timers", m, "timers"), nil
				case "delete":
					m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/sim/slaprf/timers/%d", tid), nil)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_delete_timer", m, "timers"), nil
				case "toggle_power":
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/slaprf/timers/%d:togglePower", tid), map[string]any{})
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_toggle_power", m, "timers"), nil
				case "erase":
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/slaprf/timers/%d:erase", tid), map[string]any{})
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_erase_board", m, "timers"), nil
				case "flash":
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/slaprf/timers/%d:flash", tid), payload)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_flash_board", m, "timers"), nil
				case "rssi":
					_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/sim/slaprf/timers/%d/rssi", tid), nil)
					return val, err
				default:
					return nil, fmt.Errorf("unknown slaprf_board action %q", act)
				}

			case "laprf", "rotorhazard", "fpvgate":
				base := "/v1/sim/" + target
				switch act {
				case "discover":
					_, val, err := s.callAPIJSON(ctx, "GET", base+"/devices", nil)
					return val, err
				case "add":
					m, _, err := s.callAPIJSON(ctx, "POST", base+"/timers", payload)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_add_"+target, m, "timers"), nil
				case "reset":
					m, _, err := s.callAPIJSON(ctx, "POST", base+"/timers:reset", map[string]any{})
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_reset_"+target, m, "timers"), nil
				case "delete":
					m, _, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("%s/timers/%d", base, tid), nil)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_delete_"+target, m, "timers"), nil
				case "action":
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("%s/timers/%d:action", base, tid), payload)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_action_"+target, m, "timers"), nil
				case "scan":
					_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("%s/timers/%d:scan", base, tid), payload)
					return val, err
				default:
					return nil, fmt.Errorf("unknown %s action %q", target, act)
				}

			case "multigp":
				if act == "get_admin" {
					_, val, err := s.callAPIJSON(ctx, "GET", "/v1/sim/multigp/admin", nil)
					return val, err
				}
				if act == "admin_action" {
					_, val, err := s.callAPIJSON(ctx, "POST", "/v1/sim/multigp/admin:action", payload)
					return val, err
				}
				return nil, fmt.Errorf("unknown multigp action %q (use 'get_admin' or 'admin_action')", act)

			default:
				return nil, fmt.Errorf("unknown target %q", target)
			}
		},
	})

	// 29. storage_manage
	s.registerTool(Tool{
		Name:        "storage_manage",
		Description: "Inspect bbolt database storage status, export/import real or simulator backup JSON, populate the showcase demo dataset ('restore_demo'), or wipe storage to factory defaults ('reset', requires confirm: true).",
		InputSchema: objSchema(map[string]any{
			"action":    propEnum("Storage operation", "status", "export", "import", "restore_demo", "reset"),
			"workspace": propEnum("Target workspace for export/import ('real' or 'sim', defaults to 'real')", "real", "sim"),
			"backup":    propObject("Backup JSON payload when action='import'"),
			"confirm":   propBool("Must be true when action='reset'"),
		}, "action"),
		Annotations: mutAnnotations("Manage Persistence & Backups", true),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			ws := strings.ToLower(argStr(args, "workspace"))
			if ws == "" {
				ws = "real"
			}
			switch act {
			case "status":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/storage/status", nil)
				return val, err
			case "export":
				path := "/v1/storage"
				if ws == "sim" {
					path = "/v1/storage/sim"
				}
				_, val, err := s.callAPIJSON(ctx, "GET", path, nil)
				return val, err
			case "import":
				backup, ok := args["backup"]
				if !ok || backup == nil {
					return nil, errors.New("backup object is required for import")
				}
				path := "/v1/storage"
				if ws == "sim" {
					path = "/v1/storage/sim"
				}
				m, _, err := s.callAPIJSON(ctx, "PUT", path, backup)
				if err != nil {
					return nil, err
				}
				return compactStateResult("import_storage_"+ws, m, ""), nil
			case "restore_demo":
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/storage:restoreDemo", map[string]any{})
				if err != nil {
					return nil, err
				}
				s.followUI(ctx, args, "races", "control", "current")
				return compactStateResult("restore_demo", m, "race"), nil
			case "reset":
				if err := requireConfirm(args, "factory-resetting SlapRF storage"); err != nil {
					return nil, err
				}
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/storage:reset", map[string]any{})
				if err != nil {
					return nil, err
				}
				return compactStateResult("reset_storage", m, ""), nil
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 30. logs_manage
	s.registerTool(Tool{
		Name:        "logs_manage",
		Description: "Inspect slaprf.log status, read recent diagnostic log lines (with optional substring/tag filter like '[SIM]' or '[USB]'), change runtime log severity ('trace', 'debug', 'info', 'warn', 'error'), or clear logs.",
		InputSchema: objSchema(map[string]any{
			"action":   propEnum("Diagnostic log action", "status", "read", "set_level", "clear"),
			"tail":     propInt("Number of recent lines to read (1..2000, default 150) when action='read'"),
			"contains": propString("Optional case-insensitive substring filter on returned log lines when action='read'"),
			"level":    propEnum("New runtime log threshold when action='set_level'", "trace", "debug", "info", "warn", "error"),
		}, "action"),
		Annotations: mutAnnotations("Inspect & Configure Diagnostic Logs", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			switch act {
			case "status":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/logs/config", nil)
				return val, err
			case "read":
				tail := argInt(args, "tail", 150)
				if tail <= 0 {
					tail = 150
				}
				m, _, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/logs?tail=%d", tail), nil)
				if err != nil {
					return nil, err
				}
				sub := strings.ToLower(argStr(args, "contains"))
				if sub != "" {
					if rawLines, ok := m["lines"].([]any); ok {
						filtered := make([]string, 0, len(rawLines))
						for _, item := range rawLines {
							if sLine, isStr := item.(string); isStr && strings.Contains(strings.ToLower(sLine), sub) {
								filtered = append(filtered, sLine)
							}
						}
						m["lines"] = filtered
						m["matchedCount"] = len(filtered)
					}
				}
				return m, nil
			case "set_level":
				lvl := argStr(args, "level")
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/logs/config", map[string]any{"level": lvl})
				return val, err
			case "clear":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/logs:clear", map[string]any{})
				return val, err
			default:
				return nil, fmt.Errorf("unknown action %q", act)
			}
		},
	})

	// 31. events_wait (AsyncAPI Live Condition Waiter)
	s.registerTool(Tool{
		Name:        "events_wait",
		Description: "Block up to timeoutMs (100..30000 ms) waiting on SlapRF's live AsyncAPI streams (/v1/ws/stream and /v1/ws/slaprf/*) for matching real-time events ('crossing', 'filtered', 'lap', 'race', 'practice', 'config', 'hardware'). Returns immediately as soon as stopCount matching events arrive or untilAnnouncement fires.",
		InputSchema: objSchema(map[string]any{
			"timeoutMs":         propInt("Maximum wait duration in milliseconds (100..30000, default 5000)"),
			"stopCount":         propInt("Number of matching events to collect before returning early (1..100, default 1)"),
			"eventTypes":        propArray("Optional filter of event types ('crossing', 'filtered', 'lap', 'race', 'practice', 'config', 'hardware')", map[string]any{"type": "string"}),
			"workspace":         propEnum("Optional workspace filter ('real', 'sim', or 'hardware')", "real", "sim", "hardware"),
			"slotIndex":         propInt("Optional 1-based pilot slotIndex filter for crossing/filtered/lap events"),
			"gateId":            propInt("Optional gateId filter for crossing/filtered events"),
			"untilAnnouncement": propString("Optional race announcement kind to await (e.g. 'start_horn', 'heat_finished', 'pilot_finished', 'time_expired')"),
		}),
		Annotations: roAnnotations("Wait for Live AsyncAPI Events"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			timeoutMs := argInt(args, "timeoutMs", 5000)
			if timeoutMs < 100 {
				timeoutMs = 100
			}
			if timeoutMs > 30000 {
				timeoutMs = 30000
			}
			stopCount := argInt(args, "stopCount", 1)
			filter := buildStreamEventFilter(args)
			events, cursor, timedOut := s.events.Wait(ctx, time.Duration(timeoutMs)*time.Millisecond, stopCount, filter)
			return map[string]any{
				"matchedCount": len(events),
				"timedOut":     timedOut,
				"cursorSeq":    cursor,
				"events":       events,
			}, nil
		},
	})

	// 32. events_poll (AsyncAPI Ring Buffer Cursor Reader)
	s.registerTool(Tool{
		Name:        "events_poll",
		Description: "Read buffered real-time AsyncAPI events with seq > sinceSeq from SlapRF's 500-event ring buffer without blocking. Pass the returned cursorSeq into the next events_poll call so zero crossings, laps, or announcements are missed between turns.",
		InputSchema: objSchema(map[string]any{
			"sinceSeq":   propInt("Return only events with seq > sinceSeq (0 returns the latest buffered tail)"),
			"limit":      propInt("Maximum number of events to return (1..500, default 100)"),
			"eventTypes": propArray("Optional filter of event types ('crossing', 'filtered', 'lap', 'race', 'practice', 'config', 'hardware')", map[string]any{"type": "string"}),
			"workspace":  propEnum("Optional workspace filter ('real', 'sim', or 'hardware')", "real", "sim", "hardware"),
			"slotIndex":  propInt("Optional pilot slotIndex filter"),
			"gateId":     propInt("Optional gateId filter"),
		}),
		Annotations: roAnnotations("Poll Buffered AsyncAPI Events"),
		Handler: func(_ context.Context, args map[string]any) (any, error) {
			since := argInt(args, "sinceSeq", 0)
			if since < 0 {
				since = 0
			}
			limit := argInt(args, "limit", 100)
			filter := buildStreamEventFilter(args)
			events, cursor := s.events.Poll(uint64(since), limit, filter)
			return map[string]any{
				"count":     len(events),
				"cursorSeq": cursor,
				"events":    events,
			}, nil
		},
	})

	// 33. telemetry_sample_rf (50 Hz Binary RSSI Aggregator)
	s.registerTool(Tool{
		Name:        "telemetry_sample_rf",
		Description: "Sample SlapRF's 50 Hz 5.8 GHz RSSI telemetry stream over durationMs (100..5000 ms, default 800 ms) in the active workspace and return per-timer sample rate, batteryMv, noiseFloorDbm, and per-slot min/median/max dBm.",
		InputSchema: objSchema(map[string]any{
			"durationMs": propInt("Sampling window in milliseconds (100..5000, default 800)"),
			"timerId":    propInt("Optional timerId filter (0 or omitted samples all online timers)"),
			"workspace":  propEnum("Optional workspace override ('real' or 'sim'; defaults to currently active workspace)", "real", "sim"),
		}),
		Annotations: roAnnotations("Sample 50 Hz 5.8 GHz RSSI Telemetry"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			durMs := argInt(args, "durationMs", 800)
			if durMs < 100 {
				durMs = 100
			}
			if durMs > 5000 {
				durMs = 5000
			}
			wantSim := s.isSim()
			if ws := strings.ToLower(argStr(args, "workspace")); ws == "sim" {
				wantSim = true
			} else if ws == "real" {
				wantSim = false
			}
			tid := argInt(args, "timerId", 0)
			if tid < 0 || tid > 255 {
				tid = 0
			}
			summaries := s.events.SampleRF(ctx, wantSim, uint8(tid), time.Duration(durMs)*time.Millisecond)
			wsLabel := "real"
			if wantSim {
				wsLabel = "sim"
			}
			return map[string]any{
				"workspace":  wsLabel,
				"durationMs": durMs,
				"timers":     summaries,
			}, nil
		},
	})

	// 34. slaprf_api_search (OpenAPI 3.1 REST & AsyncAPI 3.0 WebSocket Specification Discovery)
	s.registerTool(Tool{
		Name: "slaprf_api_search",
		Description: fmt.Sprintf(
			"Search and read full documentation & schemas across all %d SlapRF OpenAPI 3.1 REST operations (/v1/*) and AsyncAPI 3.0 WebSocket streams (/v1/ws/*). "+
				"Automatically includes full OpenAPI/AsyncAPI YAML request/response schemas when matchCount <= 8 or includeSchema=true. "+
				"Full raw specs are also available at GET /v1/specs/openapi.yaml, GET /v1/specs/asyncapi.yaml, slaprf://specs/openapi, and slaprf://specs/asyncapi.",
			len(embeddedOpenAPIOperations),
		),
		InputSchema: objSchema(map[string]any{
			"spec":          propEnum("Specification to search ('openapi' for REST /v1/*, 'asyncapi' for WebSocket /v1/ws/*, or 'both'; defaults to 'openapi')", "openapi", "asyncapi", "both"),
			"query":         propString("Case-insensitive substring matched against path/address, operationId/channelId, tag, summary, and YAML schema"),
			"operationId":   propString("Exact or substring OpenAPI operationId filter (e.g. 'editRaceBracket', 'marshalRaceHeatPilot')"),
			"schemaName":    propString("Look up an OpenAPI or AsyncAPI component schema by name (e.g. 'BracketEditPayload', 'RaceMarshalPayload', 'RaceSetupConfig', or '*' to list all schema names)"),
			"tag":           propString("Optional exact or substring OpenAPI tag filter (e.g. 'Race Sessions', 'AI & MCP', 'Logs', 'Storage')"),
			"method":        propEnum("Optional HTTP method filter", "GET", "POST", "PUT", "PATCH", "DELETE"),
			"includeSchema": propBool("Include full OpenAPI/AsyncAPI YAML spec blocks and referenced component schemas (defaults to true when matchCount <= 8 or operationId/schemaName is set)"),
			"limit":         propInt("Maximum results to return (1..250, default 50)"),
		}),
		Annotations: roAnnotations("Search OpenAPI & AsyncAPI Specifications"),
		Handler: func(_ context.Context, args map[string]any) (any, error) {
			specMode := strings.ToLower(argStr(args, "spec"))
			if specMode == "" {
				specMode = "openapi"
			}
			q := strings.ToLower(argStr(args, "query"))
			opIDFilter := strings.ToLower(argStr(args, "operationId"))
			schemaQuery := strings.TrimSpace(argStr(args, "schemaName"))
			tagFilter := strings.ToLower(argStr(args, "tag"))
			methodFilter := strings.ToUpper(argStr(args, "method"))
			explicitInc, hasExplicitInc := argBool(args, "includeSchema")
			limit := argInt(args, "limit", 50)
			if limit <= 0 || limit > 250 {
				limit = 50
			}

			out := map[string]any{
				"specLocations": map[string]any{
					"mcpResources":  []string{ResOpenAPISpec, ResOpenAPIIndex, ResAsyncAPISpec},
					"httpEndpoints": []string{"/v1/specs/openapi.yaml", "/v1/specs/asyncapi.yaml", "/docs/specs/openapi.yaml", "/docs/specs/asyncapi.yaml"},
				},
			}

			resolvedSchemas := make(map[string]string)
			addOpenAPISchema := func(name string, allowLargeUmbrella bool) {
				if name == "" {
					return
				}
				if !allowLargeUmbrella && (name == "FullStateResponse" || name == "StatusResponse") {
					return
				}
				if _, already := resolvedSchemas[name]; already {
					return
				}
				if yamlDef, ok := embeddedOpenAPISchemas[name]; ok {
					resolvedSchemas[name] = yamlDef
				}
			}

			if schemaQuery != "" {
				if schemaQuery == "*" {
					names := make([]string, 0, len(embeddedOpenAPISchemas)+len(embeddedAsyncAPISchemas))
					for k := range embeddedOpenAPISchemas {
						names = append(names, k)
					}
					out["openApiSchemaNames"] = names
					asyncNames := make([]string, 0, len(embeddedAsyncAPISchemas))
					for k := range embeddedAsyncAPISchemas {
						asyncNames = append(asyncNames, k)
					}
					out["asyncApiSchemaNames"] = asyncNames
				} else {
					sqLower := strings.ToLower(schemaQuery)
					for k, v := range embeddedOpenAPISchemas {
						if strings.Contains(strings.ToLower(k), sqLower) {
							resolvedSchemas[k] = v
						}
					}
					for k, v := range embeddedAsyncAPISchemas {
						if strings.Contains(strings.ToLower(k), sqLower) {
							if _, exists := resolvedSchemas[k]; !exists {
								resolvedSchemas["asyncapi:"+k] = v
							}
						}
					}
				}
			}

			if specMode == "openapi" || specMode == "both" {
				rawMatches := make([]OpenAPIOperation, 0, 32)
				for _, op := range embeddedOpenAPIOperations {
					if methodFilter != "" && op.Method != methodFilter {
						continue
					}
					if tagFilter != "" && !strings.Contains(strings.ToLower(op.Tag), tagFilter) {
						continue
					}
					if opIDFilter != "" && !strings.Contains(strings.ToLower(op.OperationID), opIDFilter) {
						continue
					}
					if q != "" {
						hay := strings.ToLower(op.Method + " " + op.Path + " " + op.OperationID + " " + op.Tag + " " + op.Summary + " " + op.SpecYAML)
						if !strings.Contains(hay, q) {
							continue
						}
					}
					rawMatches = append(rawMatches, op)
					if len(rawMatches) >= limit {
						break
					}
				}

				incSchema := explicitInc
				if !hasExplicitInc {
					incSchema = len(rawMatches) <= 8 || opIDFilter != ""
				}

				opsOut := make([]OpenAPIOperation, len(rawMatches))
				for i, op := range rawMatches {
					if incSchema {
						opsOut[i] = op
						for _, ref := range op.SchemaRefs {
							addOpenAPISchema(ref, false)
						}
					} else {
						opsOut[i] = OpenAPIOperation{
							Method:      op.Method,
							Path:        op.Path,
							Tag:         op.Tag,
							OperationID: op.OperationID,
							Summary:     op.Summary,
							SchemaRefs:  op.SchemaRefs,
						}
					}
				}
				out["totalCatalogOperations"] = len(embeddedOpenAPIOperations)
				out["matchCount"] = len(opsOut)
				out["operations"] = opsOut
			}

			if specMode == "asyncapi" || specMode == "both" {
				var chanMatches []AsyncAPIChannel
				msgMatches := make(map[string]string)
				for _, ch := range embeddedAsyncAPIChannels {
					if q != "" {
						hay := strings.ToLower(ch.ChannelID + " " + ch.Address + " " + ch.Title + " " + ch.SpecYAML)
						msgHit := false
						for _, mr := range ch.MessageRefs {
							if strings.Contains(strings.ToLower(mr+" "+embeddedAsyncAPIMessages[mr]), q) {
								msgHit = true
								msgMatches[mr] = embeddedAsyncAPIMessages[mr]
							}
						}
						if !strings.Contains(hay, q) && !msgHit {
							continue
						}
					}
					chanMatches = append(chanMatches, ch)
					for _, mr := range ch.MessageRefs {
						if def, ok := embeddedAsyncAPIMessages[mr]; ok {
							msgMatches[mr] = def
						}
					}
				}
				out["asyncApiChannelCount"] = len(chanMatches)
				out["asyncApiChannels"] = chanMatches
				if !hasExplicitInc || explicitInc {
					out["asyncApiMessages"] = msgMatches
				}
			}

			if len(resolvedSchemas) > 0 {
				out["schemas"] = resolvedSchemas
			}
			return out, nil
		},
	})

	// 35. slaprf_api_call (100% Verbatim REST Escape Hatch)
	s.registerTool(Tool{
		Name:        "slaprf_api_call",
		Description: "Invoke any SlapRF /v1/* HTTP REST endpoint directly in-process for 100% OpenAPI coverage. Call slaprf_api_search(query=..., includeSchema=true) first to read exact request/response schemas (or GET /v1/specs/openapi.yaml and GET /v1/specs/asyncapi.yaml). For /v1/ws/* WebSocket streams, use events_wait, events_poll, telemetry_sample_rf, or slaprf_api_search(spec='asyncapi').",
		InputSchema: objSchema(map[string]any{
			"method": propEnum("HTTP method", "GET", "POST", "PUT", "PATCH", "DELETE"),
			"path":   propString("Request path (and optional query string) starting with /v1/, e.g. '/v1/race/clock' or '/v1/logs?tail=50'"),
			"body":   propObject("Optional JSON object body for POST/PUT/PATCH requests"),
			"rawBody": propString("Optional raw string/JSON-array body when the endpoint expects CSV text or a top-level JSON array"),
		}, "method", "path"),
		Annotations: mutAnnotations("Call Any /v1/* REST Endpoint", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			method := strings.ToUpper(argStr(args, "method"))
			switch method {
			case "GET", "POST", "PUT", "PATCH", "DELETE":
			default:
				return nil, fmt.Errorf("unsupported HTTP method %q", method)
			}
			pathStr := argStr(args, "path")
			if !strings.HasPrefix(pathStr, "/") {
				pathStr = "/" + pathStr
			}
			if pathStr != "/v1" && !strings.HasPrefix(pathStr, "/v1/") && !strings.HasPrefix(pathStr, "/v1?") {
				return nil, errors.New("path must target a /v1/* endpoint")
			}
			if strings.HasPrefix(pathStr, "/v1/ws/") || pathStr == "/v1/ws" {
				return nil, errors.New("/v1/ws/* endpoints are WebSocket streams; use events_wait, events_poll, telemetry_sample_rf, or resources/subscribe on slaprf://live/*")
			}

			var reqBody any
			if rawStr := argStr(args, "rawBody"); rawStr != "" {
				reqBody = rawStr
			} else if b, ok := args["body"]; ok && b != nil {
				reqBody = b
			}

			code, rawBytes, hdr, err := s.callAPI(ctx, method, pathStr, reqBody)
			if err != nil {
				return nil, err
			}
			if code >= 400 {
				return nil, errors.New(extractAPIError(rawBytes, code))
			}

			ct := ""
			loc := ""
			if hdr != nil {
				ct = hdr.Get("Content-Type")
				loc = hdr.Get("Location")
			}
			out := map[string]any{
				"status":      code,
				"contentType": ct,
			}
			if loc != "" {
				out["location"] = loc
			}
			trimmed := strings.TrimSpace(string(rawBytes))
			if trimmed == "" {
				return out, nil
			}
			var parsed any
			if json.Unmarshal([]byte(trimmed), &parsed) == nil {
				// Guard against accidentally blowing up LLM context on huge FullStateResponse payloads unlessGET /v1/state was explicitly requested
				if method != "GET" {
					if m, isMap := parsed.(map[string]any); isMap {
						if _, hasCrossings := m["crossings"]; hasCrossings {
							if _, hasRaceState := m["raceState"]; hasRaceState {
								out["data"] = map[string]any{
									"raceArmed":          m["raceArmed"],
									"simulatorRunning":   m["simulatorRunning"],
									"timingHardwareMode": m["timingHardwareMode"],
									"practice":           summarizePracticeMaybe(m["practiceState"]),
									"race":               summarizeRaceMaybe(m["raceState"]),
								}
								return out, nil
							}
						}
					}
				}
				out["data"] = parsed
				return out, nil
			}
			out["text"] = string(rawBytes)
			return out, nil
		},
	})
}

func summarizePracticeMaybe(v any) any {
	if m, ok := v.(map[string]any); ok {
		return summarizePracticeStateMap(m)
	}
	return nil
}

func summarizeRaceMaybe(v any) any {
	if m, ok := v.(map[string]any); ok {
		return summarizeRaceStateMap(m)
	}
	return nil
}

func buildStreamEventFilter(args map[string]any) func(StreamEventRecord) bool {
	typesSlice, hasTypes := argStringSlice(args, "eventTypes")
	var typeSet map[string]bool
	if hasTypes && len(typesSlice) > 0 {
		typeSet = make(map[string]bool, len(typesSlice))
		for _, t := range typesSlice {
			typeSet[strings.ToLower(strings.TrimSpace(t))] = true
		}
	}
	wantWS := strings.ToLower(argStr(args, "workspace"))
	wantSlot := argInt(args, "slotIndex", 0)
	wantGate := argInt(args, "gateId", 0)
	untilAnn := strings.ToLower(argStr(args, "untilAnnouncement"))

	if typeSet == nil && wantWS == "" && wantSlot <= 0 && wantGate <= 0 && untilAnn == "" {
		return nil
	}

	return func(rec StreamEventRecord) bool {
		if wantWS != "" && !strings.EqualFold(rec.Workspace, wantWS) {
			return false
		}
		if typeSet != nil && !typeSet[strings.ToLower(rec.Type)] {
			return false
		}
		if wantSlot <= 0 && wantGate <= 0 && untilAnn == "" {
			return true
		}
		raw, err := json.Marshal(rec.Payload)
		if err != nil {
			return false
		}
		var pm map[string]any
		if json.Unmarshal(raw, &pm) != nil {
			return false
		}
		if wantSlot > 0 {
			slot := argInt(pm, "slotIndex", 0)
			if slot == 0 {
				if lapObj, ok := pm["lap"].(map[string]any); ok {
					slot = argInt(lapObj, "slotIndex", 0)
				}
			}
			if slot != wantSlot {
				return false
			}
		}
		if wantGate > 0 && argInt(pm, "gateId", 0) != wantGate {
			return false
		}
		if untilAnn != "" {
			annKind := extractAnnouncementKind(pm)
			if !strings.EqualFold(annKind, untilAnn) {
				return false
			}
		}
		return true
	}
}

func extractAnnouncementKind(pm map[string]any) string {
	for _, key := range []string{"lastAnnouncement", "announcement"} {
		if ann, ok := pm[key].(map[string]any); ok {
			if k, isStr := ann["kind"].(string); isStr && k != "" {
				return k
			}
		}
	}
	if rs, ok := pm["raceState"].(map[string]any); ok {
		if ann, ok := rs["lastAnnouncement"].(map[string]any); ok {
			if k, isStr := ann["kind"].(string); isStr && k != "" {
				return k
			}
		}
	}
	return ""
}
