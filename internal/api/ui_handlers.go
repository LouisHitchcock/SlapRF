package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// UIViewContext captures the live screen, subtab, stage, session, heat, or pilot currently
// open in the user's active SlapRF browser/app tab so AI agents can resolve "on this page"
// or "current session/heat" requests naturally without guessing.
type UIViewContext struct {
	Route                string `json:"route,omitempty"`                // Canonical RouteId ("practice", "races", "pilots", "pilot", "network", "poe", "flasher", "debug", "gatecam", "laprf-emulator", "sim", "setup", "tutorials", "about")
	Hash                 string `json:"hash,omitempty"`                 // Full location.hash (e.g. "#/races/summer-clash/review", "#/practice/warmup-pack/laps")
	PageTitle            string `json:"pageTitle,omitempty"`            // Human-readable active screen label (e.g. "Races · Review", "Practice · Laps")
	Tab                  string `json:"tab,omitempty"`                  // Active workspace subtab ("directory", "setup", "track", "pilots", "queue", "run", "schedule", "standings", "review", "signals", "analytics", "multigp", "laps", "trends", "ai", "live", "passes", "stats", "settings")
	Section              string `json:"section,omitempty"`              // Active or scrolled subsection anchor
	Stage                int    `json:"stage,omitempty"`                // Active 1-based stage index when viewing Races
	SetupView            string `json:"setupView,omitempty"`            // "graph" (DAG) or "table" when viewing Race Setup
	RaceID               string `json:"raceId,omitempty"`               // Currently viewed raceId
	RaceName             string `json:"raceName,omitempty"`             // Currently viewed race event name
	ActiveHeatID         string `json:"activeHeatId,omitempty"`         // Active live/staged heat ID in viewed race
	SelectedHeatID       string `json:"selectedHeatId,omitempty"`       // Selected heat ID in Review / Setup
	PracticeSessionID    string `json:"practiceSessionId,omitempty"`    // Currently viewed practice sessionId
	PracticeSessionName  string `json:"practiceSessionName,omitempty"`  // Currently viewed practice session name
	PracticeActive       bool   `json:"practiceActive,omitempty"`       // Whether the viewed practice session is actively armed
	FocusedPilotSlot     int    `json:"focusedPilotSlot,omitempty"`     // Currently focused 1-based pilot slotIndex (Analytics / Practice / Signals)
	FocusedPilotCallsign string `json:"focusedPilotCallsign,omitempty"` // Callsign of focused pilot
	AnalyticsScopeKind   string `json:"analyticsScopeKind,omitempty"`   // "practice" | "race" when viewing Analytics (#/pilot)
	AnalyticsScopeID     string `json:"analyticsScopeId,omitempty"`     // Session/race ID scoped in Analytics (#/pilot)
	Theme                string `json:"theme,omitempty"`                // "dark" | "light"
	UpdatedAtMs          int64  `json:"updatedAtMs,omitempty"`          // Unix epoch milliseconds of latest update
}

// SetUIViewContext updates the server's latest active browser UI view context.
func (s *Server) SetUIViewContext(ctx UIViewContext) UIViewContext {
	if canonical, ok := normalizeUIViewAlias(ctx.Route); ok {
		ctx.Route = canonical
	} else {
		ctx.Route = strings.ToLower(strings.TrimSpace(ctx.Route))
	}
	ctx.Hash = strings.TrimSpace(ctx.Hash)
	ctx.PageTitle = strings.TrimSpace(ctx.PageTitle)
	ctx.Tab = strings.ToLower(strings.TrimSpace(ctx.Tab))
	ctx.Section = strings.TrimSpace(ctx.Section)
	ctx.SetupView = strings.ToLower(strings.TrimSpace(ctx.SetupView))
	ctx.RaceID = strings.TrimSpace(ctx.RaceID)
	ctx.RaceName = strings.TrimSpace(ctx.RaceName)
	ctx.ActiveHeatID = strings.TrimSpace(ctx.ActiveHeatID)
	ctx.SelectedHeatID = strings.TrimSpace(ctx.SelectedHeatID)
	ctx.PracticeSessionID = strings.TrimSpace(ctx.PracticeSessionID)
	ctx.PracticeSessionName = strings.TrimSpace(ctx.PracticeSessionName)
	ctx.FocusedPilotCallsign = strings.TrimSpace(ctx.FocusedPilotCallsign)
	ctx.AnalyticsScopeKind = strings.ToLower(strings.TrimSpace(ctx.AnalyticsScopeKind))
	ctx.AnalyticsScopeID = strings.TrimSpace(ctx.AnalyticsScopeID)
	ctx.Theme = strings.ToLower(strings.TrimSpace(ctx.Theme))
	ctx.UpdatedAtMs = time.Now().UnixMilli()

	s.uiStateMu.Lock()
	s.uiState = ctx
	s.uiStateMu.Unlock()
	return ctx
}

// UIViewContextSnapshot returns the most recently reported active browser UI screen context.
func (s *Server) UIViewContextSnapshot() (UIViewContext, bool) {
	s.uiStateMu.RLock()
	defer s.uiStateMu.RUnlock()
	if s.uiState.Route == "" && s.uiState.Hash == "" && s.uiState.UpdatedAtMs == 0 {
		return UIViewContext{}, false
	}
	return s.uiState, true
}

func (s *Server) connectedUIClientsCount() int {
	if s.hooks.ConnectedUIClients != nil {
		return s.hooks.ConnectedUIClients()
	}
	return 0
}

func (s *Server) handleGetUIState(w http.ResponseWriter, _ *http.Request) {
	ctx, hasCtx := s.UIViewContextSnapshot()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"connectedClients": s.connectedUIClientsCount(),
		"hasContext":       hasCtx,
		"context":          ctx,
	})
}

func (s *Server) handlePutUIState(w http.ResponseWriter, r *http.Request) {
	var req UIViewContext
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	if err := dec.Decode(&req); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	saved := s.SetUIViewContext(req)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"connectedClients": s.connectedUIClientsCount(),
		"hasContext":       saved.Route != "" || saved.Hash != "",
		"context":          saved,
	})
}

// UICommandRequest is sent to `POST /v1/ui/command` (by AI/MCP tools or remote controllers)
// and broadcast over `/v1/ws/stream` as a `"ui_command"` envelope to all open browser UI tabs.
type UICommandRequest struct {
	Action      string             `json:"action"`                // "navigate" | "focus_node" | "configure_announcer" | "speak" | "set_theme"
	View        string             `json:"view,omitempty"`        // RouteId or alias ("practice", "races", "pilots", "pilot", "signals"/"debug", "network", "poe", "flasher", "gatecam", "laprf-emulator", "sim", "settings"/"setup", "tutorials", "about")
	SessionID   string             `json:"sessionId,omitempty"`   // Optional practice sessionId or raceId / raceKey
	Tab         string             `json:"tab,omitempty"`         // Optional subtab ("directory", "setup", "pilots", "track", "queue", "run", "schedule", "standings", "review", "signals", "analytics", "multigp")
	Stage       int                `json:"stage,omitempty"`       // Optional 1-based race stage number
	SlotIndex   *int               `json:"slotIndex,omitempty"`   // Optional 1-based pilot slot index when navigating to "pilot"
	Section     string             `json:"section,omitempty"`     // Optional section anchor (e.g. "datasource", "ai-mcp", "multigp", "announcer", "gatecam", "authentication", "persistence", "diagnostics")
	FocusNode   string             `json:"focusNode,omitempty"`   // Optional Race Setup node/round/heat/roster target to pan, zoom, or horizontally scroll into center focus (e.g. "semifinals", "finals", "pilot roster", "winners round 1", "all")
	SetupView   string             `json:"setupView,omitempty"`   // Optional Race Setup view mode override: "graph" (DAG) or "table"
	Zoom        *float64           `json:"zoom,omitempty"`        // Optional explicit DAG camera zoom factor (0.25..2.0) when focusing a node
	VideoID     string             `json:"videoId,omitempty"`     // Optional tutorial video ID when navigating to "tutorials"
	OnlyIfNotIn []string           `json:"onlyIfNotIn,omitempty"` // Optional list of routes: skip navigation when the open tab is already on one of these views
	Announcer   *UIAnnouncerUpdate `json:"announcer,omitempty"`   // Optional announcer preferences update when action == "configure_announcer"
	Text        string             `json:"text,omitempty"`        // Spoken phrase when action == "speak"
	Theme       string             `json:"theme,omitempty"`       // "dark" | "light" | "auto" when action == "set_theme"
}

// UIAnnouncerUpdate updates browser Race Announcer preferences in open UI tabs.
type UIAnnouncerUpdate struct {
	Enabled              *bool    `json:"enabled,omitempty"`
	QualifierLapCallouts *bool    `json:"qualifierLapCallouts,omitempty"`
	RaceLapCallouts      *bool    `json:"raceLapCallouts,omitempty"`
	KeepScreenAwake      *bool    `json:"keepScreenAwake,omitempty"`
	VoiceURI             *string  `json:"voiceURI,omitempty"`
	Rate                 *float64 `json:"rate,omitempty"`
	Volume               *float64 `json:"volume,omitempty"`
}

func normalizeUIViewAlias(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "practice", "live":
		return "practice", true
	case "race", "races":
		return "races", true
	case "pilot":
		return "pilot", true
	case "pilots":
		return "pilots", true
	case "gatecam", "gate-cam":
		return "gatecam", true
	case "laprf-emulator", "laprf_emulator", "emulator":
		return "laprf-emulator", true
	case "sim", "simulator":
		return "sim", true
	case "network", "timers", "hardware":
		return "network", true
	case "poe", "poe-bridge", "poe_bridge":
		return "poe", true
	case "setup", "settings":
		return "setup", true
	case "flasher", "firmware":
		return "flasher", true
	case "debug", "signals", "rssi", "console":
		return "debug", true
	case "tutorials", "tutorial":
		return "tutorials", true
	case "about":
		return "about", true
	default:
		return "", false
	}
}

func (s *Server) handlePostUICommand(w http.ResponseWriter, r *http.Request) {
	var req UICommandRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	if err := dec.Decode(&req); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	req.Action = strings.ToLower(strings.TrimSpace(req.Action))
	switch req.Action {
	case "navigate", "focus_node":
		if req.Action == "focus_node" {
			if strings.TrimSpace(req.View) == "" {
				req.View = "races"
			}
			if strings.TrimSpace(req.Tab) == "" {
				req.Tab = "setup"
			}
		}
		canonical, ok := normalizeUIViewAlias(req.View)
		if !ok {
			writeErrorJSON(w, http.StatusBadRequest, fmt.Sprintf("unsupported view %q (expected practice, races, pilots, pilot, signals, network, poe, flasher, gatecam, laprf-emulator, sim, settings, tutorials, or about)", req.View))
			return
		}
		req.View = canonical
		req.Tab = strings.ToLower(strings.TrimSpace(req.Tab))
		req.Section = strings.TrimSpace(req.Section)
		req.FocusNode = strings.TrimSpace(req.FocusNode)
		req.SessionID = strings.TrimSpace(req.SessionID)
		req.VideoID = strings.TrimSpace(req.VideoID)
		switch strings.ToLower(strings.TrimSpace(req.SetupView)) {
		case "":
			req.SetupView = ""
		case "graph", "dag", "canvas":
			req.SetupView = "graph"
		case "table", "grid", "columns":
			req.SetupView = "table"
		default:
			writeErrorJSON(w, http.StatusBadRequest, "setupView must be \"graph\" or \"table\"")
			return
		}
		if req.Zoom != nil && (*req.Zoom < 0.25 || *req.Zoom > 2.0) {
			writeErrorJSON(w, http.StatusBadRequest, "zoom must be between 0.25 and 2.0")
			return
		}
	case "configure_announcer":
		if req.Announcer == nil {
			writeErrorJSON(w, http.StatusBadRequest, "announcer object is required for action=\"configure_announcer\"")
			return
		}
		if req.Announcer.Rate != nil && (*req.Announcer.Rate < 0.5 || *req.Announcer.Rate > 2.0) {
			writeErrorJSON(w, http.StatusBadRequest, "announcer.rate must be between 0.5 and 2.0")
			return
		}
		if req.Announcer.Volume != nil && (*req.Announcer.Volume < 0 || *req.Announcer.Volume > 1.0) {
			writeErrorJSON(w, http.StatusBadRequest, "announcer.volume must be between 0.0 and 1.0")
			return
		}
	case "speak":
		req.Text = strings.TrimSpace(req.Text)
		if req.Text == "" {
			writeErrorJSON(w, http.StatusBadRequest, "text is required for action=\"speak\"")
			return
		}
		if len(req.Text) > 500 {
			req.Text = req.Text[:500]
		}
	case "set_theme":
		req.Theme = strings.ToLower(strings.TrimSpace(req.Theme))
		switch req.Theme {
		case "dark", "light", "auto":
		default:
			writeErrorJSON(w, http.StatusBadRequest, "theme must be \"dark\", \"light\", or \"auto\"")
			return
		}
	default:
		writeErrorJSON(w, http.StatusBadRequest, "action must be \"navigate\", \"focus_node\", \"configure_announcer\", \"speak\", or \"set_theme\"")
		return
	}

	if s.appLog != nil {
		s.appLog.Infof("[UI] Remote command action=%s view=%q tab=%q session=%q section=%q focusNode=%q setupView=%q theme=%q",
			req.Action, req.View, req.Tab, req.SessionID, req.Section, req.FocusNode, req.SetupView, req.Theme)
	}

	delivered := 0
	if s.hooks.OnUICommand != nil {
		delivered = s.hooks.OnUICommand(req)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"deliveredClients": delivered,
		"command":          req,
	})
}
