package api

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"slaprf/internal/domain"
	"slaprf/internal/tracker"
)

func resolveStageFromSnapshot(found *domain.RaceTournamentState, stageRef string) *domain.RaceStage {
	if found == nil {
		return nil
	}
	ref := strings.TrimSpace(stageRef)
	if ref == "" || strings.EqualFold(ref, "current") {
		wantIdx := found.ActiveStageIndex
		if wantIdx <= 0 {
			wantIdx = 1
		}
		for i := range found.Stages {
			if found.Stages[i].Index == wantIdx {
				return &found.Stages[i]
			}
		}
		if len(found.Stages) > 0 {
			return &found.Stages[0]
		}
		return nil
	}
	if n, err := strconv.Atoi(ref); err == nil && n > 0 {
		for i := range found.Stages {
			if found.Stages[i].Index == n {
				return &found.Stages[i]
			}
		}
	}
	for i := range found.Stages {
		if strings.EqualFold(found.Stages[i].ID, ref) {
			return &found.Stages[i]
		}
	}
	return nil
}

func parseStageRefToIDAndIndex(found *domain.RaceTournamentState, stageRef string) (string, int) {
	if stg := resolveStageFromSnapshot(found, stageRef); stg != nil {
		return stg.ID, stg.Index
	}
	ref := strings.TrimSpace(stageRef)
	if n, err := strconv.Atoi(ref); err == nil && n > 0 {
		return "", n
	}
	if !strings.EqualFold(ref, "current") {
		return ref, 0
	}
	return "", 1
}

func parseSeatChannelShorthand(code string, band domain.Band, ch uint8) (domain.Band, uint8, bool, error) {
	c := strings.ToUpper(strings.TrimSpace(code))
	if c != "" {
		if len(c) == 2 && c[1] >= '1' && c[1] <= '8' {
			chNum := uint8(c[1] - '0')
			switch c[0] {
			case 'R':
				return domain.BandRaceband, chNum, true, nil
			case 'F':
				return domain.BandFatshark, chNum, true, nil
			case 'E':
				return domain.BandBoscamE, chNum, true, nil
			case 'A':
				return domain.BandBoscamA, chNum, true, nil
			case 'I':
				if chNum > 6 {
					return 0, 0, false, fmt.Errorf("IMD6 supports channels I1..I6 (got %q)", code)
				}
				return domain.BandIMD6, chNum, true, nil
			case 'B':
				return domain.BandBoscamB, chNum, true, nil
			}
		}
		return 0, 0, false, fmt.Errorf("invalid channelCode %q (expected R1..R8, F1..F8, E1..E8, A1..A8, I1..I6, or B1..B8)", code)
	}
	if ch >= 1 && ch <= 8 {
		if band == 0 {
			band = domain.BandRaceband
		}
		return band, ch, true, nil
	}
	return 0, 0, false, nil
}

// --- Stages Collection & Item (`/v1/race/sessions/{sessionId}/stages*`) ---

func (s *Server) handleGetRaceSessionStages(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"activeStageIndex": found.ActiveStageIndex,
		"stages":           found.Stages,
		"stageConnections": found.StageConnections,
	})
}

func (s *Server) handleCreateRaceSessionStage(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		Title       string             `json:"title,omitempty"`
		StageFormat domain.StageFormat `json:"stageFormat,omitempty"`
	}
	if err := decodeOptionalJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	updated, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:      "add_stage",
		RaceID:      targetRaceID,
		Title:       body.Title,
		StageFormat: body.StageFormat,
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	if len(updated.Stages) > 0 {
		last := updated.Stages[len(updated.Stages)-1]
		w.Header().Set("Location", fmt.Sprintf("/v1/race/sessions/%s/stages/%s", updated.RaceID, last.ID))
	}
	s.logUserAction("Race", "Created stage %q in race id=%s", body.Title, targetRaceID)
	writeJSON(w, http.StatusCreated, s.buildFullStateResponse())
}

func (s *Server) handleGetRaceSessionStage(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	stg := resolveStageFromSnapshot(found, stageRef)
	if stg == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("stage %q not found", stageRef))
		return
	}
	writeJSON(w, http.StatusOK, stg)
}

func (s *Server) handlePatchRaceSessionStage(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	stageID, stageIdx := parseStageRefToIDAndIndex(found, stageRef)

	var body struct {
		Title                *string                     `json:"title,omitempty"`
		StageFormat          domain.StageFormat          `json:"stageFormat,omitempty"`
		StartMode            domain.StartMode            `json:"startMode,omitempty"`
		PilotsPerHeat        int                         `json:"pilotsPerHeat,omitempty"`
		TargetLaps           int                         `json:"targetLaps,omitempty"`
		TimeLimitSec         int                         `json:"timeLimitSec,omitempty"`
		QualifyingRounds     int                         `json:"qualifyingRounds,omitempty"`
		QualifyingMetric     domain.QualifyingMetric     `json:"qualifyingMetric,omitempty"`
		QualifyingLineupMode domain.QualifyingLineupMode `json:"qualifyingLineupMode,omitempty"`
		MaxPacksPerPilot     *int                        `json:"maxPacksPerPilot,omitempty"`
		FinalsFormat         domain.FinalsFormat         `json:"finalsFormat,omitempty"`
		AceWinsRequired      int                         `json:"aceWinsRequired,omitempty"`
		WinnersAdvantageAce  *bool                       `json:"winnersAdvantageAce,omitempty"`
		FinalsHeats          int                         `json:"finalsHeats,omitempty"`
		PointsRounds         int                         `json:"pointsRounds,omitempty"`
		SeatChannels         []uint8                     `json:"seatChannels,omitempty"`
		ApplyToExisting      bool                        `json:"applyToExisting,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}

	didMutate := false
	if body.Title != nil && strings.TrimSpace(*body.Title) != "" {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:     "rename_stage",
			RaceID:     targetRaceID,
			StageID:    stageID,
			StageIndex: stageIdx,
			Title:      *body.Title,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}

	hasSettingsUpdate := body.StageFormat != "" || body.StartMode != "" || body.PilotsPerHeat > 0 ||
		body.TargetLaps > 0 || body.TimeLimitSec > 0 || body.QualifyingRounds > 0 ||
		body.QualifyingMetric != "" || body.QualifyingLineupMode != "" || body.MaxPacksPerPilot != nil ||
		body.FinalsFormat != "" || body.AceWinsRequired > 0 || body.WinnersAdvantageAce != nil ||
		body.FinalsHeats > 0 || body.PointsRounds > 0 || len(body.SeatChannels) > 0
	if hasSettingsUpdate {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:               "update_stage_settings",
			RaceID:               targetRaceID,
			StageID:              stageID,
			StageIndex:           stageIdx,
			StageFormat:          body.StageFormat,
			StartMode:            body.StartMode,
			PilotsPerHeat:        body.PilotsPerHeat,
			TargetLaps:           body.TargetLaps,
			TimeLimitSec:         body.TimeLimitSec,
			QualifyingRounds:     body.QualifyingRounds,
			QualifyingMetric:     body.QualifyingMetric,
			QualifyingLineupMode: body.QualifyingLineupMode,
			MaxPacksPerPilot:     body.MaxPacksPerPilot,
			FinalsFormat:         body.FinalsFormat,
			AceWinsRequired:      body.AceWinsRequired,
			WinnersAdvantageAce:  body.WinnersAdvantageAce,
			FinalsHeats:          body.FinalsHeats,
			PointsRounds:         body.PointsRounds,
			SeatChannels:         body.SeatChannels,
			ApplyToExisting:      body.ApplyToExisting,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}

	if !didMutate {
		writeErrorJSON(w, http.StatusBadRequest, "provide at least one stage metadata or rule field to update")
		return
	}

	s.logUserAction("Race", "Updated stage %q in race id=%s", stageRef, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleDeleteRaceSessionStage(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	stageID, stageIdx := parseStageRefToIDAndIndex(found, stageRef)
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:     "remove_stage",
		RaceID:     targetRaceID,
		StageID:    stageID,
		StageIndex: stageIdx,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Deleted stage %q in race id=%s", stageRef, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Stage Outgoing Connections Sub-Resource (`/v1/race/sessions/{sessionId}/stages/{stageRef}/connections*`) ---

func (s *Server) handleGetRaceSessionStageConnections(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	stg := resolveStageFromSnapshot(found, stageRef)
	if stg == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("stage %q not found", stageRef))
		return
	}
	out := make([]domain.StageConnection, 0)
	for _, c := range found.StageConnections {
		if strings.EqualFold(c.FromStageID, stg.ID) || c.FromStageIndex == stg.Index {
			out = append(out, c)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateRaceSessionStageConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	fromStageID, fromStageIdx := parseStageRefToIDAndIndex(found, stageRef)

	var body struct {
		ToStageID    string `json:"toStageId,omitempty"`
		ToStageIndex int    `json:"toStageIndex,omitempty"`
		Mode         string `json:"mode,omitempty"`
		LinkMode     string `json:"linkMode,omitempty"`
		Count        int    `json:"count,omitempty"`
		AdvanceCount int    `json:"advanceCount,omitempty"`
		SeedStart    int    `json:"seedStart,omitempty"`
		SeedEnd      int    `json:"seedEnd,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.ToStageID == "" && body.ToStageIndex <= 0 {
		writeErrorJSON(w, http.StatusBadRequest, "toStageId or toStageIndex is required")
		return
	}
	linkMode := body.Mode
	if linkMode == "" {
		linkMode = body.LinkMode
	}
	advCount := body.Count
	if advCount <= 0 {
		advCount = body.AdvanceCount
	}
	updated, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:         "connect_stages",
		RaceID:         targetRaceID,
		FromStageID:    fromStageID,
		FromStageIndex: fromStageIdx,
		ToStageID:      body.ToStageID,
		ToStageIndex:   body.ToStageIndex,
		LinkMode:       linkMode,
		AdvanceCount:   advCount,
		SeedStart:      body.SeedStart,
		SeedEnd:        body.SeedEnd,
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	if len(updated.StageConnections) > 0 {
		last := updated.StageConnections[len(updated.StageConnections)-1]
		w.Header().Set("Location", fmt.Sprintf("/v1/race/sessions/%s/stages/%s/connections/%s", updated.RaceID, stageRef, last.ID))
	}
	writeJSON(w, http.StatusCreated, s.buildFullStateResponse())
}

func (s *Server) handlePatchRaceSessionStageConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	connID := strings.TrimSpace(r.PathValue("connectionId"))
	if !rejectColonInPathValue(w, stageRef) || !rejectColonInPathValue(w, connID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	fromStageID, _ := parseStageRefToIDAndIndex(found, stageRef)

	var body struct {
		ToStageID    string `json:"toStageId,omitempty"`
		Mode         string `json:"mode,omitempty"`
		LinkMode     string `json:"linkMode,omitempty"`
		Count        int    `json:"count,omitempty"`
		AdvanceCount int    `json:"advanceCount,omitempty"`
		SeedStart    int    `json:"seedStart,omitempty"`
		SeedEnd      int    `json:"seedEnd,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	linkMode := body.Mode
	if linkMode == "" {
		linkMode = body.LinkMode
	}
	advCount := body.Count
	if advCount <= 0 {
		advCount = body.AdvanceCount
	}
	action := "update_stage_connection"
	if body.ToStageID != "" {
		action = "reconnect_stage_connection"
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       action,
		RaceID:       targetRaceID,
		ConnectionID: connID,
		FromStageID:  fromStageID,
		ToStageID:    body.ToStageID,
		LinkMode:     linkMode,
		AdvanceCount: advCount,
		SeedStart:    body.SeedStart,
		SeedEnd:      body.SeedEnd,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleDeleteRaceSessionStageConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	connID := strings.TrimSpace(r.PathValue("connectionId"))
	if !rejectColonInPathValue(w, stageRef) || !rejectColonInPathValue(w, connID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       "disconnect_stages",
		RaceID:       targetRaceID,
		ConnectionID: connID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// handleRaceSessionStageConnectionCustomAction serves `POST /v1/race/sessions/{sessionId}/stages/{stageRef}/connections/{connectionId}:{seed|reopenSeed}`.
func (s *Server) handleRaceSessionStageConnectionCustomAction(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	connID, customVerb, ok := cutCustomActionPathValue(w, r, "connectionId", "PATCH, DELETE")
	if !ok {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	var action string
	switch customVerb {
	case "seed":
		action = "seed_connection_now"
	case "reopenSeed":
		action = "reopen_connection_seed"
	default:
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("unknown stage connection custom method %q", customVerb))
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       action,
		RaceID:       targetRaceID,
		ConnectionID: connID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Open Qualifier Queue Singleton (`/v1/race/sessions/{sessionId}/stages/{stageRef}/queue` + `:{enqueue|enqueueAll|dequeue}`) ---

func (s *Server) handleGetOpenQualQueue(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	stg := resolveStageFromSnapshot(found, stageRef)
	if stg == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("stage %q not found", stageRef))
		return
	}
	oqRoundID := domain.OpenQualRoundID(stg.Index)
	packs := make([]domain.RaceHeat, 0)
	for _, h := range found.Heats {
		if h.StageIndex == stg.Index && (h.RoundID == oqRoundID || stg.Format == domain.FormatOpenQualifier) {
			packs = append(packs, h)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"stageId":    stg.ID,
		"stageIndex": stg.Index,
		"roundId":    oqRoundID,
		"packs":      packs,
	})
}

func (s *Server) handleOpenQualQueueEnqueue(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	_, stageIdx := parseStageRefToIDAndIndex(found, stageRef)

	var body struct {
		PilotSlotIndex int  `json:"pilotSlotIndex"`
		ForceImmediate bool `json:"forceImmediate,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil || body.PilotSlotIndex <= 0 {
		writeErrorJSON(w, http.StatusBadRequest, "pilotSlotIndex (>=1) is required")
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:         "open_qual_enqueue",
		RaceID:         targetRaceID,
		StageIndex:     stageIdx,
		PilotSlotIndex: body.PilotSlotIndex,
		ForceImmediate: body.ForceImmediate,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleOpenQualQueueEnqueueAll(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	_, stageIdx := parseStageRefToIDAndIndex(found, stageRef)
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:     "open_qual_enqueue_all",
		RaceID:     targetRaceID,
		StageIndex: stageIdx,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleOpenQualQueueDequeue(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		PilotSlotIndex int    `json:"pilotSlotIndex"`
		HeatID         string `json:"heatId,omitempty"`
		SeatIndex      int    `json:"seatIndex,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil || body.PilotSlotIndex <= 0 {
		writeErrorJSON(w, http.StatusBadRequest, "pilotSlotIndex (>=1) is required")
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:         "open_qual_dequeue",
		RaceID:         targetRaceID,
		HeatID:         strings.TrimSpace(body.HeatID),
		SeatIndex:      body.SeatIndex,
		PilotSlotIndex: body.PilotSlotIndex,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Rounds Collection, Item & `:verb` Actions (`/v1/race/sessions/{sessionId}/rounds*` & `/stages/{stageRef}/rounds`) ---

func (s *Server) handleGetRaceSessionRounds(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	stageFilter := 0
	if stageRef := strings.TrimSpace(r.PathValue("stageRef")); stageRef != "" {
		if !rejectColonInPathValue(w, stageRef) {
			return
		}
		stg := resolveStageFromSnapshot(found, stageRef)
		if stg == nil {
			writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("stage %q not found", stageRef))
			return
		}
		stageFilter = stg.Index
	} else if qStg := strings.TrimSpace(r.URL.Query().Get("stageIndex")); qStg != "" {
		stageFilter, _ = strconv.Atoi(qStg)
	}
	out := make([]domain.RaceRound, 0, len(found.Rounds))
	for _, rnd := range found.Rounds {
		if stageFilter > 0 && rnd.StageIndex != stageFilter {
			continue
		}
		out = append(out, rnd)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateRaceSessionRound(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	stageRef := strings.TrimSpace(r.PathValue("stageRef"))
	if !rejectColonInPathValue(w, stageRef) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(eng, rawID)
	_, stageIdx := parseStageRefToIDAndIndex(found, stageRef)

	var body struct {
		StageIndex    int                `json:"stageIndex,omitempty"`
		Title         string             `json:"title,omitempty"`
		StageFormat   domain.StageFormat `json:"stageFormat,omitempty"`
		BracketLane   string             `json:"bracketLane,omitempty"`
		Column        int                `json:"column,omitempty"`
		HeatCount     int                `json:"heatCount,omitempty"`
		PilotsPerHeat int                `json:"pilotsPerHeat,omitempty"`
		TargetLaps    int                `json:"targetLaps,omitempty"`
		TimeLimitSec  int                `json:"timeLimitSec,omitempty"`
		StartMode     domain.StartMode   `json:"startMode,omitempty"`
	}
	if err := decodeOptionalJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	if stageIdx <= 0 {
		stageIdx = body.StageIndex
	}
	updated, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:        "add_round",
		RaceID:        targetRaceID,
		StageIndex:    stageIdx,
		Title:         body.Title,
		StageFormat:   body.StageFormat,
		BracketLane:   body.BracketLane,
		Column:        body.Column,
		HeatCount:     body.HeatCount,
		PilotsPerHeat: body.PilotsPerHeat,
		TargetLaps:    body.TargetLaps,
		TimeLimitSec:  body.TimeLimitSec,
		StartMode:     body.StartMode,
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	if len(updated.Rounds) > 0 {
		last := updated.Rounds[len(updated.Rounds)-1]
		w.Header().Set("Location", fmt.Sprintf("/v1/race/sessions/%s/rounds/%s", updated.RaceID, last.ID))
	}
	s.logUserAction("Race", "Added round %q to stage=%d in race id=%s", body.Title, stageIdx, targetRaceID)
	writeJSON(w, http.StatusCreated, s.buildFullStateResponse())
}

func (s *Server) handleGetRaceSessionRound(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	for i := range found.Rounds {
		if found.Rounds[i].ID == roundID {
			var heats []domain.RaceHeat
			var connections []domain.RoundConnection
			for _, h := range found.Heats {
				if h.RoundID == roundID {
					heats = append(heats, h)
				}
			}
			for _, c := range found.Connections {
				if c.FromRoundID == roundID || c.ToRoundID == roundID {
					connections = append(connections, c)
				}
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"round":       found.Rounds[i],
				"heats":       heats,
				"connections": connections,
			})
			return
		}
	}
	writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("round %q not found", roundID))
}

func (s *Server) handlePatchRaceSessionRound(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		Title         string             `json:"title,omitempty"`
		StageFormat   domain.StageFormat `json:"stageFormat,omitempty"`
		BracketLane   string             `json:"bracketLane,omitempty"`
		Column        int                `json:"column,omitempty"`
		HeatCount     int                `json:"heatCount,omitempty"`
		PilotsPerHeat int                `json:"pilotsPerHeat,omitempty"`
		TargetLaps    int                `json:"targetLaps,omitempty"`
		TimeLimitSec  int                `json:"timeLimitSec,omitempty"`
		StartMode     domain.StartMode   `json:"startMode,omitempty"`
		LinkMode      string             `json:"linkMode,omitempty"`
		SeedStart     int                `json:"seedStart,omitempty"`
		SeedEnd       int                `json:"seedEnd,omitempty"`
		Distribution  string             `json:"distribution,omitempty"`
		PosX          *float64           `json:"posX,omitempty"`
		PosY          *float64           `json:"posY,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	didMutate := false
	if body.PosX != nil && body.PosY != nil {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action: "move_rounds",
			RaceID: targetRaceID,
			Positions: []tracker.RoundPositionUpdate{
				{RoundID: roundID, PosX: *body.PosX, PosY: *body.PosY},
			},
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}
	if body.LinkMode != "" {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:       "set_round_seed",
			RaceID:       targetRaceID,
			RoundID:      roundID,
			LinkMode:     body.LinkMode,
			SeedStart:    body.SeedStart,
			SeedEnd:      body.SeedEnd,
			Distribution: body.Distribution,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}
	if body.Title != "" || body.StageFormat != "" || body.BracketLane != "" || body.Column > 0 ||
		body.HeatCount > 0 || body.PilotsPerHeat > 0 || body.TargetLaps > 0 || body.TimeLimitSec > 0 || body.StartMode != "" {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:        "update_round",
			RaceID:        targetRaceID,
			RoundID:       roundID,
			Title:         body.Title,
			StageFormat:   body.StageFormat,
			BracketLane:   body.BracketLane,
			Column:        body.Column,
			HeatCount:     body.HeatCount,
			PilotsPerHeat: body.PilotsPerHeat,
			TargetLaps:    body.TargetLaps,
			TimeLimitSec:  body.TimeLimitSec,
			StartMode:     body.StartMode,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}
	if !didMutate {
		writeErrorJSON(w, http.StatusBadRequest, "provide at least one round property to update")
		return
	}
	s.logUserAction("Race", "Updated round %q in race id=%s", roundID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleDeleteRaceSessionRound(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:  "delete_round",
		RaceID:  targetRaceID,
		RoundID: roundID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Deleted round %q in race id=%s", roundID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// handleRaceSessionRoundCustomAction serves `POST /v1/race/sessions/{sessionId}/rounds/{roundId}:{duplicate|reshuffle}`.
func (s *Server) handleRaceSessionRoundCustomAction(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID, customVerb, ok := cutCustomActionPathValue(w, r, "roundId", "GET, PATCH, DELETE")
	if !ok {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}

	var action string
	switch customVerb {
	case "duplicate":
		action = "duplicate_round"
	case "reshuffle":
		action = "reshuffle_round"
	default:
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("unknown round custom method %q", customVerb))
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:  action,
		RaceID:  targetRaceID,
		RoundID: roundID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Round action=%s round=%q in race id=%s", customVerb, roundID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Round Outgoing Connections Sub-Resource (`/v1/race/sessions/{sessionId}/rounds/{roundId}/connections*`) ---

func (s *Server) handleGetRaceSessionRoundConnections(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	out := make([]domain.RoundConnection, 0)
	for _, c := range found.Connections {
		if strings.EqualFold(c.FromRoundID, roundID) {
			out = append(out, c)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateRaceSessionRoundConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		ToRoundID    string `json:"toRoundId"`
		FromPort     string `json:"fromPort,omitempty"`
		ToPort       string `json:"toPort,omitempty"`
		Mode         string `json:"mode,omitempty"`
		LinkMode     string `json:"linkMode,omitempty"`
		Count        int    `json:"count,omitempty"`
		AdvanceCount int    `json:"advanceCount,omitempty"`
		SeedStart    int    `json:"seedStart,omitempty"`
		SeedEnd      int    `json:"seedEnd,omitempty"`
		Distribution string `json:"distribution,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil || strings.TrimSpace(body.ToRoundID) == "" {
		writeErrorJSON(w, http.StatusBadRequest, "toRoundId is required")
		return
	}
	linkMode := body.Mode
	if linkMode == "" {
		linkMode = body.LinkMode
	}
	advCount := body.Count
	if advCount <= 0 {
		advCount = body.AdvanceCount
	}
	updated, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       "connect_rounds",
		RaceID:       targetRaceID,
		FromRoundID:  roundID,
		ToRoundID:    body.ToRoundID,
		FromPort:     body.FromPort,
		ToPort:       body.ToPort,
		LinkMode:     linkMode,
		AdvanceCount: advCount,
		SeedStart:    body.SeedStart,
		SeedEnd:      body.SeedEnd,
		Distribution: body.Distribution,
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	if len(updated.Connections) > 0 {
		last := updated.Connections[len(updated.Connections)-1]
		w.Header().Set("Location", fmt.Sprintf("/v1/race/sessions/%s/rounds/%s/connections/%s", updated.RaceID, roundID, last.ID))
	}
	writeJSON(w, http.StatusCreated, s.buildFullStateResponse())
}

func (s *Server) handlePatchRaceSessionRoundConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	connID := strings.TrimSpace(r.PathValue("connectionId"))
	if !rejectColonInPathValue(w, roundID) || !rejectColonInPathValue(w, connID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		ToRoundID    string `json:"toRoundId,omitempty"`
		FromPort     string `json:"fromPort,omitempty"`
		ToPort       string `json:"toPort,omitempty"`
		Mode         string `json:"mode,omitempty"`
		LinkMode     string `json:"linkMode,omitempty"`
		Count        int    `json:"count,omitempty"`
		AdvanceCount int    `json:"advanceCount,omitempty"`
		SeedStart    int    `json:"seedStart,omitempty"`
		SeedEnd      int    `json:"seedEnd,omitempty"`
		Distribution string `json:"distribution,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	linkMode := body.Mode
	if linkMode == "" {
		linkMode = body.LinkMode
	}
	advCount := body.Count
	if advCount <= 0 {
		advCount = body.AdvanceCount
	}
	action := "update_connection"
	if body.ToRoundID != "" {
		action = "reconnect_connection"
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       action,
		RaceID:       targetRaceID,
		ConnectionID: connID,
		FromRoundID:  roundID,
		ToRoundID:    body.ToRoundID,
		FromPort:     body.FromPort,
		ToPort:       body.ToPort,
		LinkMode:     linkMode,
		AdvanceCount: advCount,
		SeedStart:    body.SeedStart,
		SeedEnd:      body.SeedEnd,
		Distribution: body.Distribution,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleDeleteRaceSessionRoundConnection(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	connID := strings.TrimSpace(r.PathValue("connectionId"))
	if !rejectColonInPathValue(w, roundID) || !rejectColonInPathValue(w, connID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       "disconnect_rounds",
		RaceID:       targetRaceID,
		ConnectionID: connID,
		FromRoundID:  roundID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// handleRaceSessionRoundConnectionCustomAction serves `POST /v1/race/sessions/{sessionId}/rounds/{roundId}/connections/{connectionId}:{seed|reopenSeed}`.
func (s *Server) handleRaceSessionRoundConnectionCustomAction(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	connID, customVerb, ok := cutCustomActionPathValue(w, r, "connectionId", "PATCH, DELETE")
	if !ok {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	var action string
	switch customVerb {
	case "seed":
		action = "seed_connection_now"
	case "reopenSeed":
		action = "reopen_connection_seed"
	default:
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("unknown round connection custom method %q", customVerb))
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:       action,
		RaceID:       targetRaceID,
		ConnectionID: connID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Heats Collection & Item (`/v1/race/sessions/{sessionId}/heats*` & `/rounds/{roundId}/heats`) ---

func (s *Server) handleGetRaceSessionHeats(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	roundFilter := strings.TrimSpace(r.PathValue("roundId"))
	if roundFilter != "" && !rejectColonInPathValue(w, roundFilter) {
		return
	}
	if roundFilter == "" {
		roundFilter = strings.TrimSpace(r.URL.Query().Get("roundId"))
	}
	stageFilter, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("stageIndex")))

	out := make([]domain.RaceHeat, 0, len(found.Heats))
	for _, h := range found.Heats {
		if roundFilter != "" && h.RoundID != roundFilter {
			continue
		}
		if stageFilter > 0 && h.StageIndex != stageFilter {
			continue
		}
		out = append(out, h)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateRaceSessionHeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	roundID := strings.TrimSpace(r.PathValue("roundId"))
	if !rejectColonInPathValue(w, roundID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	updated, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:  "add_heat",
		RaceID:  targetRaceID,
		RoundID: roundID,
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	for i := len(updated.Heats) - 1; i >= 0; i-- {
		if updated.Heats[i].RoundID == roundID {
			w.Header().Set("Location", fmt.Sprintf("/v1/race/sessions/%s/heats/%s", updated.RaceID, updated.Heats[i].ID))
			break
		}
	}
	s.logUserAction("Race", "Added heat to round %q in race id=%s", roundID, targetRaceID)
	writeJSON(w, http.StatusCreated, s.buildFullStateResponse())
}

func (s *Server) handleGetRaceSessionHeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	if strings.EqualFold(heatID, "current") {
		heatID = found.ActiveHeatID
		if heatID == "" {
			heatID = found.NextReadyHeatID
		}
	}
	for i := range found.Heats {
		if found.Heats[i].ID == heatID {
			writeJSON(w, http.StatusOK, found.Heats[i])
			return
		}
	}
	writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("heat %q not found", heatID))
}

func (s *Server) handleDeleteRaceSessionHeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action: "delete_heat",
		RaceID: targetRaceID,
		HeatID: heatID,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Deleted heat %q in race id=%s", heatID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// --- Fixed-Slot Heat Seats & `:verb` Actions (`/v1/race/sessions/{sessionId}/heats/{heatId}/seats*`, `/seats:swap`, `/seats:autoAssign`) ---

func (s *Server) handleGetRaceSessionHeatSeats(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	for i := range found.Heats {
		if found.Heats[i].ID == heatID {
			writeJSON(w, http.StatusOK, found.Heats[i].Seats)
			return
		}
	}
	writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("heat %q not found", heatID))
}

func (s *Server) handleGetRaceSessionHeatSeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	seatIndex, ok := parsePositiveIntPathValue(w, r, "seatIndex")
	if !ok {
		return
	}
	found, _ := findRaceSessionSnapshot(s.activeEngine(), rawID)
	if found == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawID))
		return
	}
	for i := range found.Heats {
		if found.Heats[i].ID == heatID {
			for j := range found.Heats[i].Seats {
				if found.Heats[i].Seats[j].SeatIndex == seatIndex {
					writeJSON(w, http.StatusOK, found.Heats[i].Seats[j])
					return
				}
			}
			writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("seat %d not found in heat %q", seatIndex, heatID))
			return
		}
	}
	writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("heat %q not found", heatID))
}

func (s *Server) handleUpdateRaceSessionHeatSeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	seatIndex, ok := parsePositiveIntPathValue(w, r, "seatIndex")
	if !ok {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		PilotSlotIndex    *int        `json:"pilotSlotIndex,omitempty"`
		ChannelCode       string      `json:"channelCode,omitempty"`
		Band              domain.Band `json:"band,omitempty"`
		Channel           uint8       `json:"channel,omitempty"`
		FromHeatID        string      `json:"fromHeatId,omitempty"`
		FromRank          int         `json:"fromRank,omitempty"`
		FromStandingsRank int         `json:"fromStandingsRank,omitempty"`
		FromStageSeed     int         `json:"fromStageSeed,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}

	didMutate := false
	channelsChanged := false

	if body.PilotSlotIndex != nil {
		if *body.PilotSlotIndex <= 0 {
			if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
				Action:    "clear_seat",
				RaceID:    targetRaceID,
				HeatID:    heatID,
				SeatIndex: seatIndex,
			}); err != nil {
				writeEngineError(w, err)
				return
			}
		} else {
			if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
				Action:         "assign_pilot_seat",
				RaceID:         targetRaceID,
				HeatID:         heatID,
				SeatIndex:      seatIndex,
				PilotSlotIndex: *body.PilotSlotIndex,
			}); err != nil {
				writeEngineError(w, err)
				return
			}
		}
		didMutate = true
	}

	if body.FromStageSeed > 0 {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:        "assign_seat_stage_seed",
			RaceID:        targetRaceID,
			HeatID:        heatID,
			SeatIndex:     seatIndex,
			FromStageSeed: body.FromStageSeed,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	} else if body.FromHeatID != "" || body.FromRank > 0 || body.FromStandingsRank > 0 {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:            "set_seat_feeder",
			RaceID:            targetRaceID,
			HeatID:            heatID,
			SeatIndex:         seatIndex,
			FromHeatID:        body.FromHeatID,
			FromRank:          body.FromRank,
			FromStandingsRank: body.FromStandingsRank,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
	}

	band, ch, hasChan, err := parseSeatChannelShorthand(body.ChannelCode, body.Band, body.Channel)
	if err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	if hasChan {
		if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
			Action:    "set_seat_channel",
			RaceID:    targetRaceID,
			HeatID:    heatID,
			SeatIndex: seatIndex,
			Band:      band,
			Channel:   ch,
		}); err != nil {
			writeEngineError(w, err)
			return
		}
		didMutate = true
		channelsChanged = true
	}

	if !didMutate {
		writeErrorJSON(w, http.StatusBadRequest, "provide pilotSlotIndex, channelCode (or band/channel), or feeder source fields")
		return
	}
	if channelsChanged && s.hooks.OnChannelsUpdated != nil {
		s.hooks.OnChannelsUpdated()
	}
	s.logUserAction("Race", "Updated seat %d on heat %q in race id=%s", seatIndex, heatID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// handleRaceSessionHeatSeatCustomAction serves `POST /v1/race/sessions/{sessionId}/heats/{heatId}/seats/{seatIndex}:{clear|unlock}`.
func (s *Server) handleRaceSessionHeatSeatCustomAction(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	heatID := strings.TrimSpace(r.PathValue("heatId"))
	if !rejectColonInPathValue(w, heatID) {
		return
	}
	rawSeat, customVerb, ok := cutCustomActionPathValue(w, r, "seatIndex", "GET, PUT, PATCH")
	if !ok {
		return
	}
	seatIndex, ok := parsePositiveIntString(w, "seatIndex", rawSeat)
	if !ok {
		return
	}
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	if err := decodeOptionalJSONBody(r, &struct{}{}); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	var action string
	switch customVerb {
	case "clear":
		action = "clear_seat"
	case "unlock":
		action = "unlock_seat"
	default:
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("unknown seat custom method %q", customVerb))
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:    action,
		RaceID:    targetRaceID,
		HeatID:    heatID,
		SeatIndex: seatIndex,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Seat action=%s seat=%d on heat %q in race id=%s", customVerb, seatIndex, heatID, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleSwapRaceSessionSeats(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		FromHeatID    string `json:"fromHeatId"`
		FromSeatIndex int    `json:"fromSeatIndex"`
		ToHeatID      string `json:"toHeatId"`
		ToSeatIndex   int    `json:"toSeatIndex"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeErrorJSON(w, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(body.FromHeatID) == "" || strings.TrimSpace(body.ToHeatID) == "" || body.FromSeatIndex <= 0 || body.ToSeatIndex <= 0 {
		writeErrorJSON(w, http.StatusBadRequest, "fromHeatId, fromSeatIndex (>=1), toHeatId, and toSeatIndex (>=1) are required")
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:        "move_or_swap_seat",
		RaceID:        targetRaceID,
		FromHeatID:    body.FromHeatID,
		FromSeatIndex: body.FromSeatIndex,
		ToHeatID:      body.ToHeatID,
		ToSeatIndex:   body.ToSeatIndex,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Swapped %s seat %d <-> %s seat %d in race id=%s", body.FromHeatID, body.FromSeatIndex, body.ToHeatID, body.ToSeatIndex, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

func (s *Server) handleAutoAssignRaceSessionSeat(w http.ResponseWriter, r *http.Request) {
	rawID := r.PathValue("sessionId")
	eng := s.activeEngine()
	targetRaceID, ok := resolveRaceTargetID(w, eng, rawID)
	if !ok {
		return
	}
	var body struct {
		PilotSlotIndex int `json:"pilotSlotIndex"`
	}
	if err := decodeJSONBody(r, &body); err != nil || body.PilotSlotIndex <= 0 {
		writeErrorJSON(w, http.StatusBadRequest, "pilotSlotIndex (>=1) is required")
		return
	}
	if _, err := eng.BracketEditAction(tracker.BracketEditPayload{
		Action:         "auto_seat_pilot",
		RaceID:         targetRaceID,
		PilotSlotIndex: body.PilotSlotIndex,
	}); err != nil {
		writeEngineError(w, err)
		return
	}
	s.logUserAction("Race", "Auto-seated pilot slot=%d in race id=%s", body.PilotSlotIndex, targetRaceID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}
