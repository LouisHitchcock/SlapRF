package api

import (
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"slaprf/internal/domain"
	"slaprf/internal/tracker"
)

// LapAnalyticsEntry represents a single recorded lap across either Practice or Race heats.
type LapAnalyticsEntry struct {
	Scope       string               `json:"scope"`                 // "practice" | "race"
	SessionID   string               `json:"sessionId"`             // Practice sessionId or Race raceId
	HeatID      string               `json:"heatId,omitempty"`      // Race heatId (race scope only)
	HeatLabel   string               `json:"heatLabel,omitempty"`   // Race shortLabel or title
	StageIndex  int                  `json:"stageIndex,omitempty"`  // Race stageIndex
	SlotIndex   int                  `json:"slotIndex"`             // 1-based pilot slotIndex
	Callsign    string               `json:"callsign"`              // Pilot callsign
	LapNumber   int                  `json:"lapNumber"`             // 1..N (0 = holeshot in race heats)
	LapTimeSec  float64              `json:"lapTimeSec"`            // Lap duration in seconds
	DeltaToBest float64              `json:"deltaToBest,omitempty"` // Delta to pilot's personal best lap
	LapID       uint64               `json:"lapId,omitempty"`       // Practice lapId (pass to DELETE /v1/practice/sessions/{sessionId}/laps/{lapId})
	CrossingID  uint64               `json:"crossingId,omitempty"`  // Race HeatLap crossingId (pass to DELETE /v1/race/sessions/{sessionId}/heats/{heatId}/pilots/{slotIndex}/laps/{crossingId})
	Invalidated bool                 `json:"invalidated,omitempty"` // Excluded from stats
	Manual      bool                 `json:"manual,omitempty"`      // Manually added by marshal
	Sectors     []domain.SectorSplit `json:"sectors,omitempty"`     // Intermediate gate sector splits
}

// ConsecutiveWindowBest records a pilot's best N-consecutive-lap window.
type ConsecutiveWindowBest struct {
	SlotIndex    int     `json:"slotIndex"`
	Callsign     string  `json:"callsign"`
	WindowLaps   int     `json:"windowLaps"`
	TotalTimeSec float64 `json:"totalTimeSec"`
	AvgLapSec    float64 `json:"avgLapSec"`
	HeatID       string  `json:"heatId,omitempty"`
	StartLap     int     `json:"startLap,omitempty"`
}

// PilotLapAnalyticsSummary aggregates lap performance, sector splits, and consistency for one pilot.
type PilotLapAnalyticsSummary struct {
	SlotIndex           int                 `json:"slotIndex"`
	Callsign            string              `json:"callsign"`
	ValidLapCount       int                 `json:"validLapCount"`
	InvalidatedLapCount int                 `json:"invalidatedLapCount"`
	BestHoleshotSec     float64             `json:"bestHoleshotSec,omitempty"`
	BestLapSec          float64             `json:"bestLapSec,omitempty"`
	WorstLapSec         float64             `json:"worstLapSec,omitempty"`
	BestConsecutive2Sec float64             `json:"bestConsecutive2Sec,omitempty"`
	BestConsecutive3Sec float64             `json:"bestConsecutive3Sec,omitempty"`
	MeanLapSec          float64             `json:"meanLapSec,omitempty"`
	MedianLapSec        float64             `json:"medianLapSec,omitempty"`
	StdDevSec           float64             `json:"stdDevSec,omitempty"`
	ConsistencyPct      float64             `json:"consistencyPct,omitempty"`
	TheoreticalBestSec  float64             `json:"theoreticalBestSec,omitempty"`
	FastestLap          *LapAnalyticsEntry  `json:"fastestLap,omitempty"`
	Laps                []LapAnalyticsEntry `json:"laps"`
}

// SessionLapAnalyticsResponse is returned by `GET /v1/analytics/laps`,
// `GET /v1/practice/sessions/{sessionId}/analytics`, and `GET /v1/race/sessions/{sessionId}/analytics`.
type SessionLapAnalyticsResponse struct {
	OK                   bool                       `json:"ok"`
	Scope                string                     `json:"scope"` // "practice" | "race"
	SessionID            string                     `json:"sessionId"`
	SessionName          string                     `json:"sessionName"`
	HeatID               string                     `json:"heatId,omitempty"`
	StageIndex           int                        `json:"stageIndex,omitempty"`
	MinLapRuleSec        float64                    `json:"minLapRuleSec"`
	GlobalMedianLapSec   float64                    `json:"globalMedianLapSec,omitempty"`
	TotalValidLaps       int                        `json:"totalValidLaps"`
	TotalInvalidatedLaps int                        `json:"totalInvalidatedLaps"`
	FastestLap           *LapAnalyticsEntry         `json:"fastestLap,omitempty"`
	FastestHoleshot      *LapAnalyticsEntry         `json:"fastestHoleshot,omitempty"`
	FastestConsecutive2  *ConsecutiveWindowBest     `json:"fastestConsecutive2,omitempty"`
	FastestConsecutive3  *ConsecutiveWindowBest     `json:"fastestConsecutive3,omitempty"`
	Pilots               []PilotLapAnalyticsSummary `json:"pilots"`
}

type lapAnalyticsFilter struct {
	Scope      string
	SessionID  string
	HeatID     string
	StageIndex int
	SlotIndex  int
}

func roundSec3(v float64) float64 {
	return math.Round(v*1000) / 1000
}

func computeSortedMedian(sorted []float64) float64 {
	n := len(sorted)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return sorted[n/2]
	}
	return (sorted[n/2-1] + sorted[n/2]) / 2
}

func (s *Server) resolveAutoAnalyticsScope(eng *tracker.Engine, requestedScope, requestedSessionID string) (string, string) {
	scope := strings.ToLower(strings.TrimSpace(requestedScope))
	sid := strings.TrimSpace(requestedSessionID)
	uiCtx, hasUI := s.UIViewContextSnapshot()

	if scope == "practice" || scope == "race" {
		if sid == "" || strings.EqualFold(sid, "current") || strings.EqualFold(sid, "active") {
			if hasUI {
				if scope == "practice" && uiCtx.PracticeSessionID != "" {
					return "practice", uiCtx.PracticeSessionID
				}
				if scope == "race" && uiCtx.RaceID != "" {
					return "race", uiCtx.RaceID
				}
			}
		}
		return scope, sid
	}

	// Auto-resolve from currently open UI tab first!
	if hasUI {
		switch uiCtx.Route {
		case "practice":
			return "practice", firstNonEmpty(sid, uiCtx.PracticeSessionID)
		case "races":
			return "race", firstNonEmpty(sid, uiCtx.RaceID)
		case "pilot":
			if uiCtx.AnalyticsScopeKind == "practice" {
				return "practice", firstNonEmpty(sid, uiCtx.AnalyticsScopeID, uiCtx.PracticeSessionID)
			}
			if uiCtx.AnalyticsScopeKind == "race" {
				return "race", firstNonEmpty(sid, uiCtx.AnalyticsScopeID, uiCtx.RaceID)
			}
		}
	}

	// Otherwise inspect live engine state: active armed practice -> active race -> session with laps
	pSnap := eng.PracticeSnapshot()
	for _, ps := range pSnap.Sessions {
		if ps.Active && !ps.Paused && len(ps.Laps) > 0 {
			return "practice", ps.SessionID
		}
	}
	rSnap := eng.RaceSnapshot()
	if rSnap.RaceID != "" && raceHasAnyLaps(&rSnap) {
		return "race", rSnap.RaceID
	}
	if pSess, pID := resolvePracticeSession(eng, sid); pSess != nil && len(pSess.Laps) > 0 {
		return "practice", pID
	}
	if rSnap.RaceID != "" {
		return "race", rSnap.RaceID
	}
	return "practice", sid
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		trimmed := strings.TrimSpace(v)
		if trimmed != "" && !strings.EqualFold(trimmed, "current") && !strings.EqualFold(trimmed, "active") {
			return trimmed
		}
	}
	return ""
}

func raceHasAnyLaps(rs *domain.RaceTournamentState) bool {
	if rs == nil {
		return false
	}
	for i := range rs.Heats {
		for j := range rs.Heats[i].Seats {
			if len(rs.Heats[i].Seats[j].Laps) > 0 {
				return true
			}
		}
	}
	return false
}

func (s *Server) buildLapAnalytics(eng *tracker.Engine, flt lapAnalyticsFilter) (*SessionLapAnalyticsResponse, int, string) {
	scope, resolvedID := s.resolveAutoAnalyticsScope(eng, flt.Scope, flt.SessionID)

	pilotsDir, _, _, _, _ := eng.StateSnapshot()
	callsignBySlot := make(map[int]string, len(pilotsDir))
	for _, p := range pilotsDir {
		if strings.TrimSpace(p.Callsign) != "" {
			callsignBySlot[p.SlotIndex] = p.Callsign
		}
	}

	minLapRuleSec := eng.Rules().MinLapSec
	var (
		sessionID   string
		sessionName string
		rawEntries  []LapAnalyticsEntry
		consec2Best *ConsecutiveWindowBest
		consec3Best *ConsecutiveWindowBest
	)

	if scope == "practice" {
		sess, targetID := resolvePracticeSession(eng, resolvedID)
		if sess == nil {
			pSnap := eng.PracticeSnapshot()
			if len(pSnap.Sessions) > 0 {
				cp := pSnap.Sessions[0]
				sess = &cp
				targetID = cp.SessionID
			}
		}
		if sess == nil {
			return &SessionLapAnalyticsResponse{
				OK:            true,
				Scope:         "practice",
				MinLapRuleSec: minLapRuleSec,
				Pilots:        []PilotLapAnalyticsSummary{},
			}, http.StatusOK, ""
		}
		sessionID = targetID
		sessionName = sess.Name
		if _, _, pRules, pErr := eng.PracticeTrackSnapshot(targetID); pErr == nil && pRules.MinLapSec > 0 {
			minLapRuleSec = pRules.MinLapSec
		}
		for _, lr := range sess.Laps {
			if flt.SlotIndex > 0 && lr.SlotIndex != flt.SlotIndex {
				continue
			}
			cs := strings.TrimSpace(lr.Callsign)
			if cs == "" {
				cs = callsignBySlot[lr.SlotIndex]
			}
			if cs == "" {
				cs = fmt.Sprintf("Pilot %d", lr.SlotIndex)
			}
			callsignBySlot[lr.SlotIndex] = cs
			rawEntries = append(rawEntries, LapAnalyticsEntry{
				Scope:       "practice",
				SessionID:   sessionID,
				SlotIndex:   lr.SlotIndex,
				Callsign:    cs,
				LapNumber:   lr.LapNumber,
				LapTimeSec:  roundSec3(lr.LapTimeSec),
				LapID:       lr.LapID,
				Invalidated: lr.Invalidated,
				Sectors:     lr.Sectors,
			})
		}
	} else {
		rs, targetID := findRaceSessionSnapshot(eng, resolvedID)
		if rs == nil {
			return nil, http.StatusNotFound, fmt.Sprintf("race session %q not found", flt.SessionID)
		}
		sessionID = targetID
		sessionName = rs.Config.EventName
		if _, _, rRules, rErr := eng.RaceTrackSnapshot(targetID); rErr == nil && rRules.MinLapSec > 0 {
			minLapRuleSec = rRules.MinLapSec
		}
		for _, rp := range rs.Roster {
			if strings.TrimSpace(rp.Callsign) != "" {
				callsignBySlot[rp.SlotIndex] = rp.Callsign
			}
		}
		filterHeatID := strings.TrimSpace(flt.HeatID)
		if strings.EqualFold(filterHeatID, "current") || strings.EqualFold(filterHeatID, "active") {
			uiCtx, hasUI := s.UIViewContextSnapshot()
			if hasUI && uiCtx.RaceID == sessionID && uiCtx.SelectedHeatID != "" {
				filterHeatID = uiCtx.SelectedHeatID
			} else {
				filterHeatID = rs.ActiveHeatID
			}
		}
		if strings.EqualFold(filterHeatID, "all") {
			filterHeatID = ""
		}

		for i := range rs.Heats {
			h := &rs.Heats[i]
			if filterHeatID != "" && !strings.EqualFold(h.ID, filterHeatID) && !strings.EqualFold(h.ShortLabel, filterHeatID) {
				continue
			}
			if flt.StageIndex > 0 && h.StageIndex != flt.StageIndex {
				continue
			}
			hLabel := h.ShortLabel
			if hLabel == "" {
				hLabel = h.Title
			}
			for j := range h.Seats {
				seat := &h.Seats[j]
				if seat.PilotSlotIndex <= 0 {
					continue
				}
				if flt.SlotIndex > 0 && seat.PilotSlotIndex != flt.SlotIndex {
					continue
				}
				cs := strings.TrimSpace(seat.Callsign)
				if cs == "" {
					cs = callsignBySlot[seat.PilotSlotIndex]
				}
				if cs == "" {
					cs = fmt.Sprintf("Pilot %d", seat.PilotSlotIndex)
				}
				callsignBySlot[seat.PilotSlotIndex] = cs

				var heatValidLaps []LapAnalyticsEntry
				for _, hl := range seat.Laps {
					entry := LapAnalyticsEntry{
						Scope:       "race",
						SessionID:   sessionID,
						HeatID:      h.ID,
						HeatLabel:   hLabel,
						StageIndex:  h.StageIndex,
						SlotIndex:   seat.PilotSlotIndex,
						Callsign:    cs,
						LapNumber:   hl.LapNumber,
						LapTimeSec:  roundSec3(hl.SplitTimeSec),
						CrossingID:  hl.CrossingID,
						Invalidated: hl.Invalidated,
						Manual:      hl.Manual,
						Sectors:     hl.Sectors,
					}
					rawEntries = append(rawEntries, entry)
					if hl.LapNumber >= 1 && !hl.Invalidated && hl.SplitTimeSec > 0 {
						heatValidLaps = append(heatValidLaps, entry)
					}
				}
				updateBestConsecutiveWindows(heatValidLaps, h.ID, &consec2Best, &consec3Best)
			}
		}
		flt.HeatID = filterHeatID
	}

	var allValidTimes []float64
	byPilot := make(map[int][]LapAnalyticsEntry)
	for _, e := range rawEntries {
		byPilot[e.SlotIndex] = append(byPilot[e.SlotIndex], e)
		if e.LapNumber >= 1 && !e.Invalidated && e.LapTimeSec > 0 {
			allValidTimes = append(allValidTimes, e.LapTimeSec)
		}
	}
	sort.Float64s(allValidTimes)
	globalMedian := computeSortedMedian(allValidTimes)

	resp := &SessionLapAnalyticsResponse{
		OK:                 true,
		Scope:              scope,
		SessionID:          sessionID,
		SessionName:        sessionName,
		HeatID:             flt.HeatID,
		StageIndex:         flt.StageIndex,
		MinLapRuleSec:      roundSec3(minLapRuleSec),
		GlobalMedianLapSec: roundSec3(globalMedian),
		Pilots:             make([]PilotLapAnalyticsSummary, 0, len(byPilot)),
	}

	for slot, entries := range byPilot {
		var pilotValidTimes []float64
		var validEntriesForConsec []LapAnalyticsEntry
		validCount := 0
		invCount := 0
		bestHoleshot := 0.0

		for _, e := range entries {
			if e.LapNumber == 0 {
				if !e.Invalidated && e.LapTimeSec > 0 {
					if bestHoleshot == 0 || e.LapTimeSec < bestHoleshot {
						bestHoleshot = e.LapTimeSec
					}
					if resp.FastestHoleshot == nil || e.LapTimeSec < resp.FastestHoleshot.LapTimeSec {
						cp := e
						resp.FastestHoleshot = &cp
					}
				}
				continue
			}
			if e.Invalidated {
				invCount++
				resp.TotalInvalidatedLaps++
				continue
			}
			if e.LapTimeSec > 0 {
				validCount++
				resp.TotalValidLaps++
				pilotValidTimes = append(pilotValidTimes, e.LapTimeSec)
				validEntriesForConsec = append(validEntriesForConsec, e)
				if resp.FastestLap == nil || e.LapTimeSec < resp.FastestLap.LapTimeSec {
					cp := e
					resp.FastestLap = &cp
				}
			}
		}

		if scope == "practice" {
			updateBestConsecutiveWindows(validEntriesForConsec, "", &consec2Best, &consec3Best)
		}

		sortedTimes := append([]float64(nil), pilotValidTimes...)
		sort.Float64s(sortedTimes)

		pSum := PilotLapAnalyticsSummary{
			SlotIndex:           slot,
			Callsign:            callsignBySlot[slot],
			ValidLapCount:       validCount,
			InvalidatedLapCount: invCount,
			BestHoleshotSec:     roundSec3(bestHoleshot),
			Laps:                entries,
		}
		if len(sortedTimes) > 0 {
			pSum.BestLapSec = roundSec3(sortedTimes[0])
			pSum.WorstLapSec = roundSec3(sortedTimes[len(sortedTimes)-1])
			pSum.MedianLapSec = roundSec3(computeSortedMedian(sortedTimes))
			sum := 0.0
			for _, v := range sortedTimes {
				sum += v
			}
			mean := sum / float64(len(sortedTimes))
			pSum.MeanLapSec = roundSec3(mean)
			if len(sortedTimes) >= 2 {
				var sq float64
				for _, v := range sortedTimes {
					d := v - mean
					sq += d * d
				}
				sd := math.Sqrt(sq / float64(len(sortedTimes)))
				pSum.StdDevSec = roundSec3(sd)
				if pSum.MedianLapSec > 0 {
					cons := math.Max(0, math.Min(100, 100*(1-sd/pSum.MedianLapSec)))
					pSum.ConsistencyPct = math.Round(cons*10) / 10
				}
			} else {
				pSum.ConsistencyPct = 100
			}

			bestSectorByIdx := make(map[int]float64)
			for idx := range entries {
				e := &entries[idx]
				if e.LapNumber < 1 || e.Invalidated || e.LapTimeSec <= 0 {
					continue
				}
				e.DeltaToBest = roundSec3(e.LapTimeSec - pSum.BestLapSec)
				if pSum.FastestLap == nil || e.LapTimeSec < pSum.FastestLap.LapTimeSec {
					cp := *e
					pSum.FastestLap = &cp
				}
				for _, sec := range e.Sectors {
					if sec.SplitSeconds > 0 {
						prev, exists := bestSectorByIdx[sec.SectorIndex]
						if !exists || sec.SplitSeconds < prev {
							bestSectorByIdx[sec.SectorIndex] = sec.SplitSeconds
						}
					}
				}
			}
			if len(bestSectorByIdx) >= 2 {
				theo := 0.0
				for _, v := range bestSectorByIdx {
					theo += v
				}
				pSum.TheoreticalBestSec = roundSec3(theo)
			}

			var pC2, pC3 *ConsecutiveWindowBest
			if scope == "practice" {
				updateBestConsecutiveWindows(validEntriesForConsec, "", &pC2, &pC3)
			} else {
				byHeat := make(map[string][]LapAnalyticsEntry)
				var heatOrder []string
				for _, ve := range validEntriesForConsec {
					if _, seen := byHeat[ve.HeatID]; !seen {
						heatOrder = append(heatOrder, ve.HeatID)
					}
					byHeat[ve.HeatID] = append(byHeat[ve.HeatID], ve)
				}
				for _, hid := range heatOrder {
					updateBestConsecutiveWindows(byHeat[hid], hid, &pC2, &pC3)
				}
			}
			if pC2 != nil {
				pSum.BestConsecutive2Sec = pC2.TotalTimeSec
			}
			if pC3 != nil {
				pSum.BestConsecutive3Sec = pC3.TotalTimeSec
			}
		}

		resp.Pilots = append(resp.Pilots, pSum)
	}

	sort.Slice(resp.Pilots, func(i, j int) bool {
		a, b := resp.Pilots[i], resp.Pilots[j]
		if a.BestLapSec > 0 && b.BestLapSec > 0 && a.BestLapSec != b.BestLapSec {
			return a.BestLapSec < b.BestLapSec
		}
		if a.BestLapSec > 0 && b.BestLapSec == 0 {
			return true
		}
		if a.BestLapSec == 0 && b.BestLapSec > 0 {
			return false
		}
		return a.SlotIndex < b.SlotIndex
	})

	resp.FastestConsecutive2 = consec2Best
	resp.FastestConsecutive3 = consec3Best
	return resp, http.StatusOK, ""
}

func updateBestConsecutiveWindows(
	validLaps []LapAnalyticsEntry,
	heatID string,
	best2 **ConsecutiveWindowBest,
	best3 **ConsecutiveWindowBest,
) {
	for i := 0; i+1 < len(validLaps); i++ {
		t2 := roundSec3(validLaps[i].LapTimeSec + validLaps[i+1].LapTimeSec)
		if *best2 == nil || t2 < (*best2).TotalTimeSec {
			*best2 = &ConsecutiveWindowBest{
				SlotIndex:    validLaps[i].SlotIndex,
				Callsign:     validLaps[i].Callsign,
				WindowLaps:   2,
				TotalTimeSec: t2,
				AvgLapSec:    roundSec3(t2 / 2),
				HeatID:       heatID,
				StartLap:     validLaps[i].LapNumber,
			}
		}
	}
	for i := 0; i+2 < len(validLaps); i++ {
		t3 := roundSec3(validLaps[i].LapTimeSec + validLaps[i+1].LapTimeSec + validLaps[i+2].LapTimeSec)
		if *best3 == nil || t3 < (*best3).TotalTimeSec {
			*best3 = &ConsecutiveWindowBest{
				SlotIndex:    validLaps[i].SlotIndex,
				Callsign:     validLaps[i].Callsign,
				WindowLaps:   3,
				TotalTimeSec: t3,
				AvgLapSec:    roundSec3(t3 / 3),
				HeatID:       heatID,
				StartLap:     validLaps[i].LapNumber,
			}
		}
	}
}

func parseAnalyticsFilterFromQuery(r *http.Request, defaultScope, defaultSessionID string) lapAnalyticsFilter {
	q := r.URL.Query()
	flt := lapAnalyticsFilter{
		Scope:     firstNonEmpty(q.Get("scope"), defaultScope),
		SessionID: firstNonEmpty(q.Get("sessionId"), defaultSessionID),
		HeatID:    strings.TrimSpace(q.Get("heatId")),
	}
	if v, err := strconv.Atoi(q.Get("stageIndex")); err == nil && v > 0 {
		flt.StageIndex = v
	}
	if v, err := strconv.Atoi(q.Get("slotIndex")); err == nil && v > 0 {
		flt.SlotIndex = v
	}
	return flt
}

// handleGetLapAnalytics serves `GET /v1/analytics/laps`.
func (s *Server) handleGetLapAnalytics(w http.ResponseWriter, r *http.Request) {
	flt := parseAnalyticsFilterFromQuery(r, "auto", "")
	resp, code, errMsg := s.buildLapAnalytics(s.activeEngine(), flt)
	if resp == nil {
		writeErrorJSON(w, code, errMsg)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleGetPracticeSessionAnalytics serves `GET /v1/practice/sessions/{sessionId}/analytics`.
func (s *Server) handleGetPracticeSessionAnalytics(w http.ResponseWriter, r *http.Request) {
	flt := parseAnalyticsFilterFromQuery(r, "practice", r.PathValue("sessionId"))
	flt.Scope = "practice"
	resp, code, errMsg := s.buildLapAnalytics(s.activeEngine(), flt)
	if resp == nil {
		writeErrorJSON(w, code, errMsg)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleGetRaceSessionAnalytics serves `GET /v1/race/sessions/{sessionId}/analytics`.
func (s *Server) handleGetRaceSessionAnalytics(w http.ResponseWriter, r *http.Request) {
	flt := parseAnalyticsFilterFromQuery(r, "race", r.PathValue("sessionId"))
	flt.Scope = "race"
	resp, code, errMsg := s.buildLapAnalytics(s.activeEngine(), flt)
	if resp == nil {
		writeErrorJSON(w, code, errMsg)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleGetRaceSessionHeatLaps serves `GET /v1/race/sessions/{sessionId}/heats/{heatId}/laps`.
func (s *Server) handleGetRaceSessionHeatLaps(w http.ResponseWriter, r *http.Request) {
	flt := parseAnalyticsFilterFromQuery(r, "race", r.PathValue("sessionId"))
	flt.Scope = "race"
	flt.HeatID = r.PathValue("heatId")
	resp, code, errMsg := s.buildLapAnalytics(s.activeEngine(), flt)
	if resp == nil {
		writeErrorJSON(w, code, errMsg)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func resolveRaceHeatAndLapCrossing(
	rs *domain.RaceTournamentState,
	rawHeatID string,
	slotIndex int,
	rawCrossingRef string,
) (*domain.RaceHeat, *domain.HeatLap, error) {
	targetHeatID := strings.TrimSpace(rawHeatID)
	if targetHeatID == "" || strings.EqualFold(targetHeatID, "current") || strings.EqualFold(targetHeatID, "active") {
		targetHeatID = rs.ActiveHeatID
	}
	var heat *domain.RaceHeat
	for i := range rs.Heats {
		if strings.EqualFold(rs.Heats[i].ID, targetHeatID) || strings.EqualFold(rs.Heats[i].ShortLabel, targetHeatID) {
			heat = &rs.Heats[i]
			break
		}
	}
	if heat == nil {
		return nil, nil, fmt.Errorf("heat %q not found in race %q", rawHeatID, rs.RaceID)
	}
	var seat *domain.HeatSeat
	for i := range heat.Seats {
		if heat.Seats[i].PilotSlotIndex == slotIndex {
			seat = &heat.Seats[i]
			break
		}
	}
	if seat == nil {
		return nil, nil, fmt.Errorf("pilot slot %d is not seated in heat %s", slotIndex, heat.ID)
	}

	ref := strings.TrimSpace(strings.ToLower(rawCrossingRef))
	if strings.HasPrefix(ref, "lap-") || strings.HasPrefix(ref, "lap") {
		numStr := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(ref, "lap-"), "lap"))
		lapNum, err := strconv.Atoi(numStr)
		if err != nil {
			return nil, nil, fmt.Errorf("invalid lap reference %q", rawCrossingRef)
		}
		for i := range seat.Laps {
			if seat.Laps[i].LapNumber == lapNum {
				cp := seat.Laps[i]
				return heat, &cp, nil
			}
		}
		return nil, nil, fmt.Errorf("lap %d not found for pilot slot %d in heat %s", lapNum, slotIndex, heat.ID)
	}

	cid, err := strconv.ParseUint(ref, 10, 64)
	if err != nil || cid == 0 {
		return nil, nil, fmt.Errorf("invalid crossingId %q (pass numeric crossingId or 'lap-N')", rawCrossingRef)
	}
	for i := range seat.Laps {
		if seat.Laps[i].CrossingID == cid {
			cp := seat.Laps[i]
			return heat, &cp, nil
		}
	}
	for i := range seat.Crossings {
		if seat.Crossings[i].CrossingID == cid {
			return heat, &domain.HeatLap{
				CrossingID:  cid,
				Invalidated: seat.Crossings[i].Invalidated || seat.Crossings[i].LapInvalidated,
			}, nil
		}
	}
	return nil, nil, fmt.Errorf("crossing %d not found for pilot slot %d in heat %s", cid, slotIndex, heat.ID)
}

// handlePatchRaceSessionHeatPilotLap serves `PATCH /v1/race/sessions/{sessionId}/heats/{heatId}/pilots/{slotIndex}/laps/{crossingId}`.
func (s *Server) handlePatchRaceSessionHeatPilotLap(w http.ResponseWriter, r *http.Request) {
	rawSessionID := r.PathValue("sessionId")
	rawHeatID := r.PathValue("heatId")
	slotIndex, ok := parsePositiveIntPathValue(w, r, "slotIndex")
	if !ok {
		return
	}
	rawCrossing := r.PathValue("crossingId")

	var body struct {
		Invalidated *bool `json:"invalidated"`
		AutoUnlock  *bool `json:"autoUnlock,omitempty"`
	}
	if err := decodeJSONBody(r, &body); err != nil || body.Invalidated == nil {
		writeErrorJSON(w, http.StatusBadRequest, "request body must specify boolean field 'invalidated'")
		return
	}

	eng := s.activeEngine()
	rs, targetRaceID := findRaceSessionSnapshot(eng, rawSessionID)
	if rs == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawSessionID))
		return
	}
	heat, lap, err := resolveRaceHeatAndLapCrossing(rs, rawHeatID, slotIndex, rawCrossing)
	if err != nil {
		writeErrorJSON(w, http.StatusNotFound, err.Error())
		return
	}

	autoUnlock := body.AutoUnlock == nil || *body.AutoUnlock
	if heat.State == domain.HeatConfirmed && autoUnlock {
		if _, uErr := eng.RaceControlActionWithOptions(targetRaceID, "unlock", heat.ID, false); uErr != nil {
			writeEngineError(w, uErr)
			return
		}
	}

	if lap.Invalidated != *body.Invalidated {
		if _, mErr := eng.MarshalPilotAction(tracker.RaceMarshalPayload{
			RaceID:         targetRaceID,
			HeatID:         heat.ID,
			PilotSlotIndex: slotIndex,
			Action:         "toggle_lap",
			CrossingID:     lap.CrossingID,
		}); mErr != nil {
			writeEngineError(w, mErr)
			return
		}
		s.logUserAction("Race", "Set lap crossing=%d invalidated=%v for pilot slot=%d in heat %s", lap.CrossingID, *body.Invalidated, slotIndex, heat.ID)
	}
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}

// handleDeleteRaceSessionHeatPilotLap serves `DELETE /v1/race/sessions/{sessionId}/heats/{heatId}/pilots/{slotIndex}/laps/{crossingId}`.
func (s *Server) handleDeleteRaceSessionHeatPilotLap(w http.ResponseWriter, r *http.Request) {
	rawSessionID := r.PathValue("sessionId")
	rawHeatID := r.PathValue("heatId")
	slotIndex, ok := parsePositiveIntPathValue(w, r, "slotIndex")
	if !ok {
		return
	}
	rawCrossing := r.PathValue("crossingId")
	autoUnlock := !strings.EqualFold(r.URL.Query().Get("autoUnlock"), "false") && r.URL.Query().Get("autoUnlock") != "0"

	eng := s.activeEngine()
	rs, targetRaceID := findRaceSessionSnapshot(eng, rawSessionID)
	if rs == nil {
		writeErrorJSON(w, http.StatusNotFound, fmt.Sprintf("race session %q not found", rawSessionID))
		return
	}
	heat, lap, err := resolveRaceHeatAndLapCrossing(rs, rawHeatID, slotIndex, rawCrossing)
	if err != nil {
		writeErrorJSON(w, http.StatusNotFound, err.Error())
		return
	}

	if heat.State == domain.HeatConfirmed && autoUnlock {
		if _, uErr := eng.RaceControlActionWithOptions(targetRaceID, "unlock", heat.ID, false); uErr != nil {
			writeEngineError(w, uErr)
			return
		}
	}

	if _, mErr := eng.MarshalPilotAction(tracker.RaceMarshalPayload{
		RaceID:         targetRaceID,
		HeatID:         heat.ID,
		PilotSlotIndex: slotIndex,
		Action:         "delete_crossing",
		CrossingID:     lap.CrossingID,
	}); mErr != nil {
		writeEngineError(w, mErr)
		return
	}
	s.logUserAction("Race", "Deleted lap crossing=%d (lap #%d, %.3fs) for pilot slot=%d in heat %s", lap.CrossingID, lap.LapNumber, lap.SplitTimeSec, slotIndex, heat.ID)
	writeJSON(w, http.StatusOK, s.buildFullStateResponse())
}
