package mcp

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
)

func (s *Server) registerModernTools() {
	// 1. ui_control — Inspect live UI screen & DOM controls, click/toggle buttons/checkboxes/dropdowns/rows/nodes, navigate tabs/subtabs/subsections, pan/zoom Race Setup DAG/Table nodes, configure Race Announcer / audio, speak phrases, or switch theme.
	s.registerTool(Tool{
		Name:        "ui_control",
		Description: "Inspect or control open SlapRF browser/app UI screens and every interactive panel control in real time: query which screen/subtab/session/heat is open ('get_state'), inspect all visible interactive buttons, checkboxes, switches, dropdowns (with options), inputs, table rows, topology nodes, and modals on the current screen ('inspect'), click any button/row/hub/timer/action ('click'), toggle or set any checkbox/switch/pilot signal trace ('toggle' / 'set_checked'), visually open or close any dropdown ('open_dropdown' / 'close_dropdown'), select any dropdown option ('select_option'), type into an input or slider ('set_value'), smoothly scroll any lap row or control into view ('scroll_to'), navigate views/subtabs/subsections ('navigate'), pan/zoom/scroll Race Setup DAG or Table nodes ('focus_node'), configure Race Announcer, speak announcements aloud, or switch Dark/Light/Auto theme.",
		InputSchema: objSchema(map[string]any{
			"action":         propEnum("UI action to perform ('get_state' returns active screen context; 'inspect' lists visible interactive DOM controls with ref IDs; 'click', 'toggle', 'set_checked', 'open_dropdown', 'close_dropdown', 'select_option', 'set_value', and 'scroll_to' directly operate fine-grained controls in the live UI; 'navigate' switches views/subtabs/sections; 'focus_node' pans/zooms Race Setup)", "get_state", "inspect", "click", "toggle", "set_checked", "open_dropdown", "close_dropdown", "select_option", "set_value", "scroll_to", "navigate", "focus_node", "configure_announcer", "speak", "set_theme"),
			"ref":            propString("Optional element ref returned by action='inspect' (e.g. 'e4') to target an exact control unambiguously"),
			"target":         propString("Visible button/checkbox/dropdown/row/node label, aria-label, or title for 'click', 'toggle', 'set_checked', 'open_dropdown', 'select_option', 'set_value', or 'scroll_to' (e.g. 'All', 'Toggle OneEye trace', 'H1', 'T2', 'Lap 4', 'RSSI (Lap 4)', 'Scratch lap (Lap 4)', 'Clear Laps', 'Break', 'Add Break', 'Auto-Label')"),
			"kind":           propEnum("Optional element kind filter when inspecting or disambiguating target matches", "button", "checkbox", "radio", "select", "option", "input", "slider", "tab", "row", "node", "link"),
			"index":          propInt("Optional 1-based match index when multiple visible controls match target"),
			"checked":        propBool("Desired boolean checked state when action='set_checked' (true to check/enable, false to uncheck/disable)"),
			"option":         propString("Dropdown option text or value to choose when action='select_option'"),
			"value":          propString("Input/slider value when action='set_value' (or option value when action='select_option')"),
			"scope":          propEnum("Optional DOM scope when action='inspect' ('modal' inspects only the active modal/dialog/popover; 'main' excludes modals; 'all' includes both)", "all", "modal", "main"),
			"query":          propString("Optional keyword filter when action='inspect' (e.g. 'lap', 'pilot', 'timer', 'rssi')"),
			"includeOptions": propBool("Whether action='inspect' includes full dropdown option lists (default true)"),
			"limit":          propInt("Maximum number of elements returned by action='inspect' (default 140, max 300)"),
			"view":           propEnum("Target UI screen when action='navigate' ('debug' is the top-level Debug/SDR page; use view='races', tab='signals' or view='practice', tab='signals' for in-race or in-practice Signals tabs)", "practice", "races", "pilots", "pilot", "debug", "signals", "network", "poe", "flasher", "gatecam", "laprf-emulator", "sim", "settings", "tutorials", "about"),
			"sessionId":      propString("Optional practice sessionId/slug or raceId/slug (use 'active' or omit to stay on the currently open race/practice session)"),
			"tab":            propString("Workspace subtab when action='navigate': for 'races' use 'directory', 'setup' (or 'edit'/'format'), 'track', 'pilots', 'queue', 'run' (or 'control'), 'schedule', 'standings', 'review', 'signals', 'analytics', 'multigp'; for 'practice' use 'directory', 'track', 'pilots', 'run' (or 'session'), 'laps', 'review', 'trends', 'signals', 'analytics', 'ai'; for 'gatecam' use 'live', 'passes', 'review', 'stats', 'settings'"),
			"stage":          propInt("Optional 1-based stage index when navigating to 'races' tab='setup'/'edit'"),
			"slotIndex":      propInt("Optional 1-based pilot slot index when navigating to 'pilot' analytics"),
			"section":        propString("Optional vertical subsection anchor to scroll into view on ANY screen or subtab: Settings ('datasource', 'ai-assistant', 'mcp', 'multigp', 'announcer', 'gatecam', 'laprf-emulator', 'authentication', 'persistence', 'diagnostics'); Track tab ('track', 'crossing-detector', 'timing-rules'); Analytics ('overview', 'lap-comparison', 'section-splits', 'recommendations'); Network ('connection', 'topology', 'timer'); Debug ('connection', 'self-test', 'status-health', 'monitored-channels', 'signal-noise', 'spectrum-scan', 'serial-console', 'live-log'); Simulator ('course', 'pilots', 'boards', 'multigp'); Flasher ('reader', 'writer', 'eraser'); PoE Bridge ('status', 'network', 'serial', 'maintenance'); LapRF Emulator ('status', 'connection'); About ('version', 'author', 'youtube', 'github', 'donations', 'licenses')"),
			"focusNode":      propString("Race Setup node, round, heat, or roster to pan & zoom into center focus (in DAG mode) or horizontally scroll into view (in Table mode): e.g. 'semifinals', 'quarterfinals', 'finals', 'pilot roster', 'winners round 1', 'redemption round 1', 'qualifying round 2', a roundId/heatId (like 'W1-1', 'CTA-1'), or 'all'/'fit' to zoom out and show the whole bracket"),
			"setupView":      propEnum("Optional Race Setup layout override: 'graph' (DAG canvas) or 'table' (horizontal round columns)", "graph", "table"),
			"zoom":           propNumber("Optional explicit DAG zoom level (0.35..1.75) when focusing a node; omit to automatically compute a prominent hero zoom filling the viewport"),
			"videoId":        propString("Optional tutorial video ID when navigating to 'tutorials'"),
			"announcer":      propObject("Race Announcer preferences when action='configure_announcer': { enabled?: bool, qualifierLapCallouts?: bool, raceLapCallouts?: bool, keepScreenAwake?: bool, voiceURI?: string, rate?: number (0.5..2.0), volume?: number (0.0..1.0) }"),
			"text":           propString("Phrase to speak aloud over the Race Announcer PA when action='speak'"),
			"theme":          propEnum("UI color theme when action='set_theme'", "dark", "light", "auto"),
		}, "action"),
		Annotations: mutAnnotations("Control Live UI, Widgets, Announcer & Theme", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := strings.ToLower(strings.TrimSpace(argStr(args, "action")))
			switch act {
			case "get_state":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/ui/state", nil)
				return val, err
			case "inspect":
				q := url.Values{}
				if sc := strings.TrimSpace(argStr(args, "scope")); sc != "" {
					q.Set("scope", sc)
				}
				if qr := strings.TrimSpace(argStr(args, "query")); qr != "" {
					q.Set("query", qr)
				}
				if kd := strings.TrimSpace(argStr(args, "kind")); kd != "" {
					q.Set("kind", kd)
				}
				if inc, ok := argBool(args, "includeOptions"); ok {
					if inc {
						q.Set("includeOptions", "true")
					} else {
						q.Set("includeOptions", "false")
					}
				}
				if lim := argInt(args, "limit", 0); lim > 0 {
					q.Set("limit", fmt.Sprintf("%d", lim))
				}
				path := "/v1/ui/elements"
				if enc := q.Encode(); enc != "" {
					path += "?" + enc
				}
				_, val, err := s.callAPIJSON(ctx, "GET", path, nil)
				return val, err
			case "click", "toggle", "set_checked", "open_dropdown", "close_dropdown", "select_option", "set_value", "scroll_to":
				body := map[string]any{
					"operation": act,
				}
				if ref := strings.TrimSpace(argStr(args, "ref")); ref != "" {
					body["ref"] = ref
				}
				if tgt := strings.TrimSpace(argStr(args, "target")); tgt != "" {
					body["target"] = tgt
				}
				if kd := strings.TrimSpace(argStr(args, "kind")); kd != "" {
					body["kind"] = kd
				}
				if idx := argInt(args, "index", 0); idx > 0 {
					body["index"] = idx
				}
				if chk, ok := argBool(args, "checked"); ok {
					body["checked"] = chk
				}
				if opt := strings.TrimSpace(argStr(args, "option")); opt != "" {
					body["option"] = opt
				}
				if _, hasVal := args["value"]; hasVal {
					body["value"] = argStr(args, "value")
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ui:interact", body)
				return val, err
			}
			body := map[string]any{
				"action":    act,
				"view":      argStr(args, "view"),
				"sessionId": argStr(args, "sessionId"),
				"tab":       argStr(args, "tab"),
				"section":   argStr(args, "section"),
				"focusNode": argStr(args, "focusNode"),
				"setupView": argStr(args, "setupView"),
				"videoId":   argStr(args, "videoId"),
				"text":      argStr(args, "text"),
				"theme":     argStr(args, "theme"),
			}
			if st := argInt(args, "stage", 0); st > 0 {
				body["stage"] = st
			}
			if _, ok := args["slotIndex"]; ok {
				body["slotIndex"] = argInt(args, "slotIndex", 0)
			}
			if z, ok := argFloat(args, "zoom"); ok && z > 0 {
				body["zoom"] = z
			}
			if ann, ok := args["announcer"]; ok && ann != nil {
				body["announcer"] = ann
			}
			_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ui/command", body)
			return val, err
		},
	})

	// 1b. pilot_analytics — Read-only pilot lap statistics, fastest laps, consecutive windows, consistency, and individual lap records across Practice or Race.
	s.registerTool(Tool{
		Name:        "pilot_analytics",
		Description: "Query pilot lap times, personal bests, fastest lap leaderboard, fastest 2/3 consecutive lap windows, mean/median/stdDev consistency, sector splits, and individual lap IDs across either a Practice session or a Race (whole race, stage, or specific heat). Use practice_manage_laps(action='delete_lap', lapId=...) or race_marshal_pilot(action='delete_lap', heatId=..., slotIndex=..., crossingId=...) to delete any lap.",
		InputSchema: objSchema(map[string]any{
			"scope":      propEnum("Target scope ('auto' uses the session/race currently open in the user's UI or active engine; 'practice' queries a practice session; 'race' queries a race session)", "auto", "practice", "race"),
			"sessionId":  propString("Optional practice sessionId or race sessionId (defaults to currently open/active session)"),
			"heatId":     propString("Optional race heatId or shortLabel filter when scope='race' (e.g. 'Q1-1', 'W1-1', 'current', or omit for all heats)"),
			"stageIndex": propInt("Optional 1-based stageIndex filter when scope='race'"),
			"slotIndex":  propInt("Optional 1-based pilot slotIndex filter"),
			"callsign":   propString("Optional pilot callsign filter (resolved to slotIndex if slotIndex is omitted)"),
		}),
		Annotations: roAnnotations("Get Pilot Lap Statistics & Analytics"),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			scope := strings.ToLower(strings.TrimSpace(argStr(args, "scope")))
			if scope == "" {
				scope = "auto"
			}
			sid := strings.TrimSpace(argStr(args, "sessionId"))
			slot := argInt(args, "slotIndex", 0)
			if slot <= 0 && strings.TrimSpace(argStr(args, "callsign")) != "" {
				if resolved, err := s.resolvePilotSlot(ctx, 0, argStr(args, "callsign"), sid); err == nil {
					slot = resolved
				}
			}

			q := url.Values{}
			q.Set("scope", scope)
			if sid != "" {
				q.Set("sessionId", sid)
			}
			if hid := strings.TrimSpace(argStr(args, "heatId")); hid != "" {
				q.Set("heatId", hid)
			}
			if stg := argInt(args, "stageIndex", 0); stg > 0 {
				q.Set("stageIndex", fmt.Sprintf("%d", stg))
			}
			if slot > 0 {
				q.Set("slotIndex", fmt.Sprintf("%d", slot))
			}
			_, val, err := s.callAPIJSON(ctx, "GET", "/v1/analytics/laps?"+q.Encode(), nil)
			return val, err
		},
	})

	// 2. firmware_manage — List firmware images, auto-detect ESP32 boards, read config, flash, or erase over USB.
	s.registerTool(Tool{
		Name:        "firmware_manage",
		Description: "Inspect, auto-detect, read, flash, or erase ESP32-C5 gate timers (XIAO ESP32-C5, Waveshare C5-Zero, C5-WIFI6-KIT, C5-MINI-KIT, C5-Pico) and ESP32-P4 / ESP32-S3 PoE Ethernet Bridges over USB, or flash simulated boards in Simulator mode. Physical USB read/detect/flash/erase require an open SlapRF browser tab and drive its live #/flasher esptool-js UI on screen. Destructive flash/erase operations require confirm: true.",
		InputSchema: objSchema(map[string]any{
			"action":          propEnum("Firmware flasher operation", "list_images", "list_usb_ports", "detect_board", "read_timer", "flash_timer", "flash_poe_bridge", "erase_timer"),
			"portName":        propString("USB serial port name (e.g. '/dev/ttyACM0', 'COM5', or 'auto' to pick the single connected Espressif USB board)"),
			"board":           propEnum("Timer board model when action='flash_timer' ('auto' probes chip/flash/eFuse/GPIO hardware automatically)", "auto", "xiao_c5", "waveshare_c5_zero", "waveshare_c5_wifi6_kit", "waveshare_c5_mini_kit", "waveshare_c5_pico"),
			"role":            propEnum("Timer role when action='flash_timer'", "hub", "spoke"),
			"hubLink":         propEnum("Hub host link when role='hub' ('usb' or 'ble')", "usb", "ble"),
			"timerLabel":      propString("Timer label stamped into SLAPRF02 config (e.g. 'H1', 'T1', 'T2')"),
			"keepFingerprint": propBool("Preserve the board's existing 32-bit hardware fingerprint if already flashed (default true)"),
			"fingerprint":     propString("Optional explicit 8-hex-digit fingerprint override"),
			"antennaMode":     propEnum("RF antenna path on boards with an RF switch ('onboard' or 'external')", "onboard", "external"),
			"hubGroup":        propInt("Optional multi-Hub ESP-NOW channel group (1 = H1 ch1, 2 = H2 ch6, 3 = H3 ch11)"),
			"bridgeTarget":    propEnum("PoE bridge chip target when action='flash_poe_bridge'", "auto", "p4_poe_bridge", "s3_eth_poe_bridge"),
			"simTimerId":      propInt("Optional simulated timerId (1..255) when flashing or erasing a simulated SlapRF board in Simulation mode"),
			"confirm":         propBool("Must be true for 'flash_timer', 'flash_poe_bridge', and 'erase_timer'"),
		}, "action"),
		Annotations: mutAnnotations("Detect, Read, Flash & Erase ESP32 Firmware", true),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			portName := argStr(args, "portName")
			if portName == "" {
				portName = "auto"
			}
			simTID := argInt(args, "simTimerId", 0)

			switch act {
			case "list_images":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/firmware/images", nil)
				return val, err
			case "list_usb_ports":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/slaprf/usb/ports?all=1", nil)
				return val, err
			case "detect_board":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/firmware:detect", map[string]any{"portName": portName})
				return val, err
			case "read_timer":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/firmware:read", map[string]any{"portName": portName})
				return val, err
			case "flash_timer":
				if err := requireConfirm(args, "flashing ESP32-C5 timer firmware"); err != nil {
					return nil, err
				}
				role := strings.ToLower(argStr(args, "role"))
				if role == "" {
					role = "hub"
				}
				link := strings.ToLower(argStr(args, "hubLink"))
				if link == "" {
					link = "usb"
				}
				label := argStr(args, "timerLabel")
				if s.isSim() && simTID > 0 {
					simRole := "HUB"
					if role == "spoke" {
						simRole = "GATE"
					}
					body := map[string]any{
						"role":    simRole,
						"hubLink": link,
					}
					if label != "" {
						body["label"] = label
					}
					if b := argStr(args, "board"); b != "" && b != "auto" {
						body["board"] = b
					}
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/slaprf/timers/%d:flash", simTID), body)
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_flash_timer", m, "timers"), nil
				}
				body := map[string]any{
					"confirm":     true,
					"portName":    portName,
					"target":      "timer",
					"board":       argStr(args, "board"),
					"role":        role,
					"hubLink":     link,
					"timerLabel":  label,
					"fingerprint": argStr(args, "fingerprint"),
					"antennaMode": argStr(args, "antennaMode"),
				}
				if keep, ok := argBool(args, "keepFingerprint"); ok {
					body["keepFingerprint"] = keep
				}
				if hg := argInt(args, "hubGroup", 0); hg >= 1 && hg <= 3 {
					body["hubGroup"] = hg
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/firmware:flash", body)
				return val, err
			case "flash_poe_bridge":
				if err := requireConfirm(args, "flashing PoE Ethernet Bridge firmware"); err != nil {
					return nil, err
				}
				bt := argStr(args, "bridgeTarget")
				if bt == "" {
					bt = "auto"
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/firmware:flash", map[string]any{
					"confirm":  true,
					"portName": portName,
					"target":   bt,
				})
				return val, err
			case "erase_timer":
				if err := requireConfirm(args, "erasing ESP32 SPI flash"); err != nil {
					return nil, err
				}
				if s.isSim() && simTID > 0 {
					m, _, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/sim/slaprf/timers/%d:erase", simTID), map[string]any{})
					if err != nil {
						return nil, err
					}
					return compactStateResult("sim_erase_timer", m, "timers"), nil
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/firmware:erase", map[string]any{
					"confirm":  true,
					"portName": portName,
				})
				return val, err
			default:
				return nil, fmt.Errorf("unknown firmware_manage action %q", act)
			}
		},
	})

	// 3. ml_manage — On-device AI crossing detector, Hands-Free Pack Loop, System 1 Teacher LLM, and model training.
	s.registerTool(Tool{
		Name:        "ml_manage",
		Description: "Inspect or control SlapRF's on-device AI crossing detector (/v1/ml/*) and Hands-Free Pack Loop (/v1/practice/pack-loop): switch detectorMode ('classic' or 'ai'), select/manage models, toggle live per-timer fine-tuning, configure or split Hands-Free Pack Loop, run training, label/verify sessions, or manage System 1 Teacher .gguf packs.",
		InputSchema: objSchema(map[string]any{
			"action":        propEnum("AI / Pack-Loop operation", "status", "configure", "pack_loop_configure", "pack_loop_split", "train", "cancel_train", "session_action", "model_create", "model_update", "model_delete", "teacher_status", "teacher_download", "teacher_cancel", "teacher_delete"),
			"detectorMode":  propEnum("Crossing detector mode when action='configure'", "classic", "ai"),
			"activeModelId": propString("Active neural model ID when action='configure'"),
			"liveTune":      propBool("Enable or disable live hysteresis auto-tuning when action='configure'"),
			"sessionId":     propString("Target practice sessionId when action='session_action'"),
			"sessionVerb":   propString("Session custom verb when action='session_action' (e.g. 'label', 'autoLabel', 'verify')"),
			"modelId":       propString("Model ID for model_update or model_delete"),
			"packId":        propString("Teacher LLM pack ID for teacher_download or teacher_delete"),
			"payload":       propObject("Additional fields for configure, pack_loop_configure ({ enabled, quietSeconds, minLaps }), train, session_action, model_create, or model_update"),
			"confirm":       propBool("Must be true for model_delete or teacher_delete"),
		}, "action"),
		Annotations: mutAnnotations("Manage On-Device AI Detector & Pack Loop", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			payload, _ := args["payload"].(map[string]any)
			if payload == nil {
				payload = map[string]any{}
			}

			switch act {
			case "status":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/ml", nil)
				return val, err
			case "configure":
				body := map[string]any{}
				for k, v := range payload {
					body[k] = v
				}
				if dm := argStr(args, "detectorMode"); dm != "" {
					body["detectorMode"] = dm
				}
				if mid := argStr(args, "activeModelId"); mid != "" {
					body["activeModelId"] = mid
				}
				if lt, ok := argBool(args, "liveTune"); ok {
					body["liveTuneEnabled"] = lt
				}
				_, val, err := s.callAPIJSON(ctx, "PATCH", "/v1/ml", body)
				return val, err
			case "pack_loop_configure":
				m, _, err := s.callAPIJSON(ctx, "PUT", "/v1/practice/pack-loop", payload)
				if err != nil {
					return nil, err
				}
				return compactStateResult("pack_loop_configure", m, "practice"), nil
			case "pack_loop_split":
				m, _, err := s.callAPIJSON(ctx, "POST", "/v1/practice/pack-loop:split", payload)
				if err != nil {
					return nil, err
				}
				return compactStateResult("pack_loop_split", m, "practice"), nil
			case "train":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ml:train", payload)
				return val, err
			case "cancel_train":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ml:cancel", map[string]any{})
				return val, err
			case "session_action":
				sid := defaultSessionID(args)
				verb := strings.TrimPrefix(argStr(args, "sessionVerb"), ":")
				if verb == "" {
					verb = "label"
				}
				_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/ml/sessions/%s:%s", url.PathEscape(sid), verb), payload)
				return val, err
			case "model_create":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ml/models", payload)
				return val, err
			case "model_update":
				mid := argStr(args, "modelId")
				if mid == "" {
					return nil, errors.New("modelId is required for model_update")
				}
				_, val, err := s.callAPIJSON(ctx, "PATCH", "/v1/ml/models/"+url.PathEscape(mid), payload)
				return val, err
			case "model_delete":
				if err := requireConfirm(args, "deleting trained ML model"); err != nil {
					return nil, err
				}
				mid := argStr(args, "modelId")
				if mid == "" {
					return nil, errors.New("modelId is required for model_delete")
				}
				_, val, err := s.callAPIJSON(ctx, "DELETE", "/v1/ml/models/"+url.PathEscape(mid), nil)
				return val, err
			case "teacher_status":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/ml/teacher", nil)
				return val, err
			case "teacher_download":
				if pid := argStr(args, "packId"); pid != "" {
					payload["packId"] = pid
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ml/teacher:download", payload)
				return val, err
			case "teacher_cancel":
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/ml/teacher:cancel", map[string]any{})
				return val, err
			case "teacher_delete":
				if err := requireConfirm(args, "deleting downloaded Teacher LLM pack"); err != nil {
					return nil, err
				}
				pid := argStr(args, "packId")
				if pid == "" {
					return nil, errors.New("packId is required for teacher_delete")
				}
				_, val, err := s.callAPIJSON(ctx, "DELETE", "/v1/ml/teacher/"+url.PathEscape(pid), nil)
				return val, err
			default:
				return nil, fmt.Errorf("unknown ml_manage action %q", act)
			}
		},
	})

	// 4. gatecam_manage — High-speed optical GateCam crossing verification & benchmark reports.
	s.registerTool(Tool{
		Name:        "gatecam_manage",
		Description: "Inspect or control GateCam high-speed optical gate-crossing verification (/v1/gatecam/*): read state, enable/disable capture, discover USB cameras & LAN CamBridges, configure camera FPS/exposure or gate line, list/inspect passes, pin/restoreAuto/exclude/delete passes, or read JSON accuracy report.",
		InputSchema: objSchema(map[string]any{
			"action":  propEnum("GateCam operation", "state", "set_enabled", "discover_cameras", "configure_camera", "configure_gate", "configure_link", "list_passes", "get_pass", "pin_pass", "restore_auto_pass", "exclude_pass", "delete_pass", "clear_passes", "report"),
			"enabled": propBool("Enable or disable GateCam when action='set_enabled'"),
			"passId":  propInt("Pass ID for get_pass, pin_pass, restore_auto_pass, exclude_pass, or delete_pass"),
			"payload": propObject("Configuration or pin body for configure_camera, configure_gate, configure_link, pin_pass ({ frameIdx, x?, y? }), or exclude_pass ({ excluded })"),
			"confirm": propBool("Must be true for delete_pass or clear_passes"),
		}, "action"),
		Annotations: mutAnnotations("Manage GateCam Optical Verification", false),
		Handler: func(ctx context.Context, args map[string]any) (any, error) {
			act := argStr(args, "action")
			pid := argInt(args, "passId", 0)
			payload := args["payload"]
			if payload == nil {
				payload = map[string]any{}
			}

			switch act {
			case "state":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/gatecam/state", nil)
				return val, err
			case "set_enabled":
				en, ok := argBool(args, "enabled")
				if !ok {
					return nil, errors.New("enabled boolean is required for set_enabled")
				}
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/gatecam/enabled", map[string]any{"enabled": en})
				if err == nil && en {
					s.followUI(ctx, args, "gatecam", "", "")
				}
				return val, err
			case "discover_cameras":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/gatecam/bridges", nil)
				return val, err
			case "configure_camera":
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/gatecam/camera", payload)
				if err == nil {
					s.followUI(ctx, args, "gatecam", "", "")
				}
				return val, err
			case "configure_gate":
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/gatecam/gate", payload)
				if err == nil {
					s.followUI(ctx, args, "gatecam", "", "")
				}
				return val, err
			case "configure_link":
				_, val, err := s.callAPIJSON(ctx, "PUT", "/v1/gatecam/link", payload)
				return val, err
			case "list_passes":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/gatecam/passes", nil)
				return val, err
			case "get_pass":
				_, val, err := s.callAPIJSON(ctx, "GET", fmt.Sprintf("/v1/gatecam/passes/%d", pid), nil)
				return val, err
			case "pin_pass":
				_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/gatecam/passes/%d:pin", pid), payload)
				return val, err
			case "restore_auto_pass":
				_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/gatecam/passes/%d:restoreAuto", pid), map[string]any{})
				return val, err
			case "exclude_pass":
				_, val, err := s.callAPIJSON(ctx, "POST", fmt.Sprintf("/v1/gatecam/passes/%d:exclude", pid), payload)
				return val, err
			case "delete_pass":
				if err := requireConfirm(args, "deleting GateCam pass"); err != nil {
					return nil, err
				}
				_, val, err := s.callAPIJSON(ctx, "DELETE", fmt.Sprintf("/v1/gatecam/passes/%d", pid), nil)
				return val, err
			case "clear_passes":
				if err := requireConfirm(args, "clearing all GateCam passes"); err != nil {
					return nil, err
				}
				_, val, err := s.callAPIJSON(ctx, "POST", "/v1/gatecam/passes:clear", map[string]any{})
				return val, err
			case "report":
				_, val, err := s.callAPIJSON(ctx, "GET", "/v1/gatecam/report.json", nil)
				return val, err
			default:
				return nil, fmt.Errorf("unknown gatecam_manage action %q", act)
			}
		},
	})
}
