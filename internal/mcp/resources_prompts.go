package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

func (s *Server) registerAllResources() {
	s.registerResource(Resource{
		URI:          ResLiveOverview,
		Name:         "Live System Overview",
		Description:  "Compact live status of SlapRF (workspace, operating mode, arming, hardware mode, timers, active practice/race). Supports MCP resource subscriptions.",
		MimeType:     "application/json",
		Subscribable: true,
		Reader: func(ctx context.Context) (string, string, error) {
			data, err := s.buildSystemOverview(ctx)
			if err != nil {
				return "", "", err
			}
			b, _ := json.MarshalIndent(data, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:          ResLivePractice,
		Name:         "Live Practice Session State",
		Description:  "Active and selected practice sessions, pilot channels, laps, and personal bests. Supports MCP resource subscriptions.",
		MimeType:     "application/json",
		Subscribable: true,
		Reader: func(ctx context.Context) (string, string, error) {
			_, val, err := s.callAPIJSON(ctx, "GET", "/v1/practice/sessions", nil)
			if err != nil {
				return "", "", err
			}
			b, _ := json.MarshalIndent(val, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:          ResLiveRace,
		Name:         "Live Race & Heat Clock State",
		Description:  "Active race tournament state, current heat lineup, clock countdown, and standings. Supports MCP resource subscriptions.",
		MimeType:     "application/json",
		Subscribable: true,
		Reader: func(ctx context.Context) (string, string, error) {
			_, val, err := s.callAPIJSON(ctx, "GET", "/v1/race/clock", nil)
			if err != nil {
				return "", "", err
			}
			b, _ := json.MarshalIndent(val, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:          ResLiveEvents,
		Name:         "AsyncAPI Recent Real-Time Events",
		Description:  "Most recent 50 real-time stream events (crossings, completed laps, filtered detections, race announcements, hardware transitions). Supports MCP resource subscriptions.",
		MimeType:     "application/json",
		Subscribable: true,
		Reader: func(_ context.Context) (string, string, error) {
			events, cursor := s.events.Poll(0, 50, nil)
			b, _ := json.MarshalIndent(map[string]any{
				"cursorSeq": cursor,
				"events":    events,
			}, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:          ResLiveHardware,
		Name:         "Hardware Connections & Link Health",
		Description:  "Live SlapRF USB, SlapRF Bluetooth, SlapRF PoE Network, LapRF 8-Way, RotorHazard, FPVGate, and LapRF Emulator connection snapshots. Supports MCP resource subscriptions.",
		MimeType:     "application/json",
		Subscribable: true,
		Reader: func(ctx context.Context) (string, string, error) {
			usbMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/slaprf/usb/connections", nil)
			bleMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/slaprf/bluetooth/connections", nil)
			netMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/slaprf/network/connections", nil)
			laprfMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/laprf/connections", nil)
			rhMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/rotorhazard/connections", nil)
			fpvgateMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/fpvgate/connections", nil)
			emuMap, _, _ := s.callAPIJSON(ctx, "GET", "/v1/laprf-emulator", nil)
			b, _ := json.MarshalIndent(map[string]any{
				"slaprfUsb":       usbMap,
				"slaprfBluetooth": bleMap,
				"slaprfNetwork":   netMap,
				"laprf":           laprfMap,
				"rotorhazard":     rhMap,
				"fpvgate":         fpvgateMap,
				"laprfEmulator":   emuMap,
			}, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:         ResRecentLogs,
		Name:        "Recent Diagnostic Logs (slaprf.log)",
		Description: "Latest 100 structured lines from slaprf.log (with [SIM] prefix on simulated events).",
		MimeType:    "application/json",
		Reader: func(ctx context.Context) (string, string, error) {
			_, val, err := s.callAPIJSON(ctx, "GET", "/v1/logs?tail=100", nil)
			if err != nil {
				return "", "", err
			}
			b, _ := json.MarshalIndent(val, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:         ResOpenAPISpec,
		Name:        "SlapRF OpenAPI 3.1 Full REST Specification",
		Description: "Full OpenAPI 3.1.0 YAML specification for all /v1/* REST endpoints, parameters, request bodies, and schemas (also served over HTTP at GET /v1/specs/openapi.yaml).",
		MimeType:    "application/yaml",
		Reader: func(_ context.Context) (string, string, error) {
			return "application/yaml", embeddedOpenAPISpec, nil
		},
	})

	s.registerResource(Resource{
		URI:         ResOpenAPIIndex,
		Name:        "SlapRF OpenAPI 3.1 Endpoint Index",
		Description: "Compact catalog of all /v1/* REST endpoints (method, path, tag, operationId, summary) callable via slaprf_api_call.",
		MimeType:    "application/json",
		Reader: func(_ context.Context) (string, string, error) {
			slim := make([]OpenAPIOperation, len(embeddedOpenAPIOperations))
			for i, op := range embeddedOpenAPIOperations {
				slim[i] = OpenAPIOperation{
					Method:      op.Method,
					Path:        op.Path,
					Tag:         op.Tag,
					OperationID: op.OperationID,
					Summary:     op.Summary,
					SchemaRefs:  op.SchemaRefs,
				}
			}
			b, _ := json.MarshalIndent(map[string]any{
				"count":      len(slim),
				"operations": slim,
			}, "", "  ")
			return "application/json", string(b), nil
		},
	})

	s.registerResource(Resource{
		URI:         ResAsyncAPISpec,
		Name:        "SlapRF AsyncAPI 3.0 Real-Time Stream Specification",
		Description: "Full AsyncAPI 3.0 YAML specification for /v1/ws/stream and /v1/ws/slaprf/* channels (also served over HTTP at GET /v1/specs/asyncapi.yaml).",
		MimeType:    "application/yaml",
		Reader: func(_ context.Context) (string, string, error) {
			return "application/yaml", embeddedAsyncAPISpec, nil
		},
	})
}

func (s *Server) registerAllPrompts() {
	s.registerPrompt(Prompt{
		Name:        "race-director",
		Description: "Run or assist a live FPV drone race or practice session hands-free using SlapRF MCP tools.",
		Arguments: []PromptArgument{
			{Name: "eventName", Description: "Optional target race or practice session name", Required: false},
		},
		Render: func(args map[string]string) ([]PromptMessage, string, error) {
			evName := strings.TrimSpace(args["eventName"])
			targetHint := ""
			if evName != "" {
				targetHint = fmt.Sprintf(" Focus on event %q.", evName)
			}
			text := "You are acting as the SlapRF AI Race Director." + targetHint + "\n\n" +
				"Follow this workflow:\n" +
				"1. Call `system_get_overview` to inspect whether Simulation (`sim`) or Real Hardware (`real`) is active, connected timers, and active sessions.\n" +
				"2. Verify pilot VTX channels with `pilots_list` (ensure no two pilots in the same active session or heat share a 5.8 GHz frequency).\n" +
				"3. For Practice: use `practice_control_session` (`start`/`pause`/`resume`/`stop`) and `events_wait` (`eventTypes: [\"lap\"]`) to monitor live laps.\n" +
				"4. For Races: use `race_control_lifecycle` (`start`) and `race_control_heat` (`start`), then call `events_wait` (`eventTypes: [\"race\", \"lap\"]`, `untilAnnouncement: \"heat_finished\"`) to monitor the heat and summarize standings with `race_get_standings`."
			return []PromptMessage{{
				Role:    "user",
				Content: ContentBlock{Type: "text", Text: text},
			}}, "SlapRF AI Race Director workflow", nil
		},
	})

	s.registerPrompt(Prompt{
		Name:        "rf-troubleshooter",
		Description: "Diagnose missing FPV gate crossings, Spoke connectivity, or 5.8 GHz noise floor issues.",
		Arguments: []PromptArgument{
			{Name: "timerLabel", Description: "Optional timer label such as H1, T1, T2, or T3", Required: false},
		},
		Render: func(args map[string]string) ([]PromptMessage, string, error) {
			lbl := strings.TrimSpace(args["timerLabel"])
			focus := ""
			if lbl != "" {
				focus = fmt.Sprintf(" Pay special attention to timer %q.", lbl)
			}
			text := "Diagnose SlapRF hardware connectivity and 5.8 GHz RF signal health." + focus + "\n\n" +
				"1. Call `logs_manage` (`action: \"read\"`, `tail: 100`) first to corroborate recent connection, TDMA slot-binding, and `[Filter]` events.\n" +
				"2. Call `system_get_overview` and `slaprf_hardware_manage` (`action: \"status\"`) to inspect Hub `STATUS?`, Spoke `frames`/`msAgo`, and BLE `txDrops`.\n" +
				"3. Call `track_get` to confirm every course gate has an online `assignedTimerId` and sensible `enterThreshold`/`exitThreshold` hysteresis.\n" +
				"4. Call `telemetry_sample_rf` (`durationMs: 1000`) to measure live 50 Hz RSSI min/median/max dBm and noise floor across active channels."
			return []PromptMessage{{
				Role:    "user",
				Content: ContentBlock{Type: "text", Text: text},
			}}, "SlapRF 5.8 GHz RF & hardware troubleshooting workflow", nil
		},
	})
}
