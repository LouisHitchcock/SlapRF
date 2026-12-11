package tracker

import (
	"fmt"
	"math"
	"strings"
	"time"

	"slaprf/internal/domain"
)

// RHNodeHardwareSpec describes one of the RX5808 / C5 receiver nodes (0..7) inside a RotorHazard or FPVGate timing device.
type RHNodeHardwareSpec struct {
	Enabled      bool        `json:"enabled"`
	Band         domain.Band `json:"band"`
	Channel      uint8       `json:"channel"`
	FrequencyMHz uint16      `json:"frequencyMhz"`
	EnterAtLevel uint8       `json:"enterAtLevel"`
	ExitAtLevel  uint8       `json:"exitAtLevel"`
	Name         string      `json:"name,omitempty"`
	Phonetic     string      `json:"phonetic,omitempty"`
	Color        string      `json:"color,omitempty"`
}

func normalizeRHTimerLabel(label string, timerID uint8) string {
	unitNum := int(timerID) - 1
	if unitNum < 1 {
		unitNum = 1
	}
	clean := strings.TrimSpace(label)
	lower := strings.ToLower(clean)
	if clean == "" || strings.HasPrefix(lower, "rotorhazard #") || strings.HasPrefix(lower, "rh (") {
		return fmt.Sprintf("R%d", unitNum)
	}
	if len(lower) >= 3 && strings.HasPrefix(lower, "rh") {
		allDigits := true
		for i := 2; i < len(lower); i++ {
			if lower[i] < '0' || lower[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			return "R" + clean[2:]
		}
	}
	return clean
}

func normalizeFPVGateTimerLabel(label string, timerID uint8) string {
	unitNum := int(timerID) - 1
	if unitNum < 1 {
		unitNum = 1
	}
	clean := strings.TrimSpace(label)
	lower := strings.ToLower(clean)
	if clean == "" || strings.HasPrefix(lower, "fpvgate #") || strings.HasPrefix(lower, "fpvgate (") {
		return fmt.Sprintf("F%d", unitNum)
	}
	if len(lower) >= 3 && strings.HasPrefix(lower, "fg") {
		allDigits := true
		for i := 2; i < len(lower); i++ {
			if lower[i] < '0' || lower[i] > '9' {
				allDigits = false
				break
			}
		}
		if allDigits {
			return "F" + clean[2:]
		}
	}
	return clean
}

func defaultSimFPVGateLayoutLocked(now time.Time) ([]domain.TrackGate, map[uint8]*domain.DetectedTimer) {
	var rssi [domain.MaxPilotPoolSize]float32
	for i := range rssi {
		rssi[i] = 24
	}
	t1 := &domain.DetectedTimer{
		TimerID:         2,
		TimerLabel:      "F1",
		Color:           domain.DefaultGateColors[0],
		IsHub:           false,
		FirmwareVersion: "FPVGate",
		Fingerprint:     "FG000001",
		BatteryMv:       0,
		BatteryPct:      0,
		NoiseFloorDbm:   24,
		LastRSSI:        rssi,
		Online:          true,
		LastSeenAt:      now,
	}
	t2 := &domain.DetectedTimer{
		TimerID:         3,
		TimerLabel:      "F2",
		Color:           domain.DefaultGateColors[1],
		IsHub:           false,
		FirmwareVersion: "FPVGate",
		Fingerprint:     "FG000002",
		BatteryMv:       0,
		BatteryPct:      0,
		NoiseFloorDbm:   24,
		LastRSSI:        rssi,
		Online:          false,
		LastSeenAt:      time.Time{},
	}
	gates := []domain.TrackGate{
		{
			GateID:          1,
			AssignedTimerID: 2,
			TimerLabel:      "F1",
			FirmwareVersion: "FPVGate",
			Color:           domain.DefaultGateColors[0],
			Role:            domain.GateRoleStartFinish,
			TrackOrder:      0,
			MapX:            0.25,
			MapY:            0.75,
			BatteryMv:       0,
			BatteryPct:      0,
			NoiseFloorDbm:   24,
			LastRSSI:        rssi,
			Online:          true,
			LastSeenAt:      now,
		},
	}
	return gates, map[uint8]*domain.DetectedTimer{
		2: t1,
		3: t2,
	}
}

func defaultSimFPVGateUSBNetLayoutLocked(now time.Time) ([]domain.TrackGate, map[uint8]*domain.DetectedTimer) {
	gates, detected := defaultSimFPVGateLayoutLocked(now)
	delete(detected, 3)
	return gates, detected
}

func defaultSimRHLayoutLocked(now time.Time) ([]domain.TrackGate, map[uint8]*domain.DetectedTimer) {
	var rssi [domain.MaxPilotPoolSize]float32
	for i := range rssi {
		rssi[i] = 24
	}
	t1 := &domain.DetectedTimer{
		TimerID:         2,
		TimerLabel:      "R1",
		Color:           domain.DefaultGateColors[0],
		IsHub:           false,
		FirmwareVersion: "RotorHazard",
		Fingerprint:     "RH000001",
		BatteryMv:       0,
		BatteryPct:      0,
		NoiseFloorDbm:   24,
		LastRSSI:        rssi,
		Online:          true,
		LastSeenAt:      now,
	}
	t2 := &domain.DetectedTimer{
		TimerID:         3,
		TimerLabel:      "R2",
		Color:           domain.DefaultGateColors[1],
		IsHub:           false,
		FirmwareVersion: "RotorHazard",
		Fingerprint:     "RH000002",
		BatteryMv:       0,
		BatteryPct:      0,
		NoiseFloorDbm:   24,
		LastRSSI:        rssi,
		Online:          false,
		LastSeenAt:      time.Time{},
	}
	gates := []domain.TrackGate{
		{
			GateID:          1,
			AssignedTimerID: 2,
			TimerLabel:      "R1",
			FirmwareVersion: "RotorHazard",
			Color:           domain.DefaultGateColors[0],
			Role:            domain.GateRoleStartFinish,
			TrackOrder:      0,
			MapX:            0.25,
			MapY:            0.75,
			BatteryMv:       0,
			BatteryPct:      0,
			NoiseFloorDbm:   24,
			LastRSSI:        rssi,
			Online:          true,
			LastSeenAt:      now,
		},
	}
	return gates, map[uint8]*domain.DetectedTimer{
		2: t1,
		3: t2,
	}
}

// SetRHDebugStream enables or disables idle RF debug streaming on a RotorHazard / FPVGate timer (`#/debug`)
// when no live race heat is actively running.
func (e *Engine) SetRHDebugStream(timerID uint8, active bool) {
	e.SetRHDebugStreamWithMask(timerID, active, nil)
}

// SetRHDebugStreamWithMask enables or disables `#/debug` RF streaming on a RotorHazard / FPVGate timer
// with an optional 8-bit node enable mask (`0..255`, bit `i` = Node `i+1`).
func (e *Engine) SetRHDebugStreamWithMask(timerID uint8, active bool, chanMask *uint8) {
	e.mu.Lock()
	if e.rhDebugStreamTimers == nil {
		e.rhDebugStreamTimers = make(map[uint8]bool)
	}
	if e.rhDebugStreamMasks == nil {
		e.rhDebugStreamMasks = make(map[uint8]uint8)
	}
	changed := false
	if timerID == 0 {
		if !active && (len(e.rhDebugStreamTimers) > 0 || len(e.rhDebugStreamMasks) > 0) {
			clear(e.rhDebugStreamTimers)
			clear(e.rhDebugStreamMasks)
			changed = true
		}
	} else {
		prev := e.rhDebugStreamTimers[timerID]
		prevMask, hadMask := e.rhDebugStreamMasks[timerID]
		if active {
			if !prev {
				e.rhDebugStreamTimers[timerID] = true
				changed = true
			}
			wantMask := uint8(0xFF)
			if chanMask != nil {
				wantMask = *chanMask
			} else if hadMask {
				wantMask = prevMask
			}
			if !hadMask || prevMask != wantMask {
				e.rhDebugStreamMasks[timerID] = wantMask
				changed = true
			}
		} else {
			if prev {
				delete(e.rhDebugStreamTimers, timerID)
				changed = true
			}
			if hadMask {
				delete(e.rhDebugStreamMasks, timerID)
				changed = true
			}
		}
	}
	var pilotsCopy []domain.PilotSlot
	var gatesCopy []domain.TrackGate
	var subs []EventSubscriber
	if changed {
		pilotsCopy = append([]domain.PilotSlot(nil), e.pilots...)
		gatesCopy = append([]domain.TrackGate(nil), e.gates...)
		subs = append([]EventSubscriber(nil), e.subscribers...)
	}
	e.mu.Unlock()

	if changed {
		for _, s := range subs {
			s.OnConfigUpdated(pilotsCopy, gatesCopy)
		}
	}
}

// ActiveRHNodeSpecs computes the 8-node RX5808 / C5MK RF & dual-threshold configuration for a given
// RotorHazard or FPVGate device ID (using per-gate `rhEnterThresholds` / `rhExitThresholds` if bound to a gate).
func (e *Engine) ActiveRHNodeSpecs(timerID uint8) [domain.MaxPilotSlots]RHNodeHardwareSpec {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.activeRHNodeSpecsLocked(timerID)
}

func (e *Engine) activeRHNodeSpecsLocked(timerID uint8) [domain.MaxPilotSlots]RHNodeHardwareSpec {
	var out [domain.MaxPilotSlots]RHNodeHardwareSpec
	freqs, slotToPilot := ComputeActivePilotChannels(e.pilots)

	var boundGate *domain.TrackGate
	for i := range e.gates {
		if e.gates[i].AssignedTimerID == timerID {
			boundGate = &e.gates[i]
			break
		}
	}

	for ch := 0; ch < domain.MaxPilotSlots; ch++ {
		pIdx := slotToPilot[ch]
		if freqs[ch] == 0 || pIdx < 0 || pIdx >= len(e.pilots) {
			out[ch] = RHNodeHardwareSpec{
				Enabled:      false,
				Band:         domain.BandRaceband,
				Channel:      uint8(ch + 1),
				FrequencyMHz: 0,
				EnterAtLevel: uint8(domain.DefaultRHEnterThreshold),
				ExitAtLevel:  uint8(domain.DefaultRHExitThreshold),
			}
			continue
		}
		p := e.pilots[pIdx]
		en, ex := rhThresholdsFor(boundGate, pIdx, p)
		phon := strings.TrimSpace(p.PhoneticName)
		if phon == "" {
			phon = strings.TrimSpace(p.Callsign)
		}
		out[ch] = RHNodeHardwareSpec{
			Enabled:      true,
			Band:         p.Band,
			Channel:      p.Channel,
			FrequencyMHz: freqs[ch],
			EnterAtLevel: uint8(math.Round(float64(en))),
			ExitAtLevel:  uint8(math.Round(float64(ex))),
			Name:         strings.TrimSpace(p.Callsign),
			Phonetic:     phon,
			Color:        strings.TrimSpace(p.Color),
		}
	}

	// When `#/debug` Stream is active and no live race heat is running, populate any unoccupied
	// nodes with the remaining Raceband R1..R8 frequencies and honor the `#/debug` channel mask
	// so operators can inspect and toggle all 8 nodes directly on `#/debug` without editing Practice.
	if e.rhDebugStreamTimers != nil && e.rhDebugStreamTimers[timerID] && e.findLiveRunningHeatLocked() == nil {
		usedFreqs := make(map[uint16]bool, domain.MaxPilotSlots)
		for ch := 0; ch < domain.MaxPilotSlots; ch++ {
			if out[ch].FrequencyMHz > 0 {
				usedFreqs[out[ch].FrequencyMHz] = true
			}
		}
		mask := uint8(0xFF)
		if e.rhDebugStreamMasks != nil {
			if m, ok := e.rhDebugStreamMasks[timerID]; ok {
				mask = m
			}
		}
		for ch := 0; ch < domain.MaxPilotSlots; ch++ {
			if out[ch].FrequencyMHz == 0 {
				rbIdx := ch
				if usedFreqs[domain.RacebandFrequenciesMHz[rbIdx]] {
					for k := 0; k < domain.MaxPilotSlots; k++ {
						if !usedFreqs[domain.RacebandFrequenciesMHz[k]] {
							rbIdx = k
							break
						}
					}
				}
				rbCh := uint8(rbIdx + 1)
				rbFreq := domain.RacebandFrequenciesMHz[rbIdx]
				usedFreqs[rbFreq] = true

				en := float32(domain.DefaultRHEnterThreshold)
				ex := float32(domain.DefaultRHExitThreshold)
				for pIdx, p := range e.pilots {
					if p.Band == domain.BandRaceband && p.Channel == rbCh {
						en, ex = rhThresholdsFor(boundGate, pIdx, p)
						break
					}
				}
				out[ch] = RHNodeHardwareSpec{
					Enabled:      true,
					Band:         domain.BandRaceband,
					Channel:      rbCh,
					FrequencyMHz: rbFreq,
					EnterAtLevel: uint8(math.Round(float64(en))),
					ExitAtLevel:  uint8(math.Round(float64(ex))),
				}
			}
			if (mask & (uint8(1) << ch)) == 0 {
				out[ch].Enabled = false
				out[ch].FrequencyMHz = 0
			}
		}
	}

	return out
}

// EnsureRHTimerRegistered registers or updates an external/simulated 0..255 node timer
// (RotorHazard or FPVGate) in `e.detected` and optionally binds it to Gate 1 (START_FINISH)
// if the course currently has no gates.
func (e *Engine) EnsureRHTimerRegistered(timerID uint8, label string, autoBindFirstGate bool) uint8 {
	e.mu.Lock()
	if !domain.IsNode255ScaleMode(e.timingHardwareMode) {
		e.mu.Unlock()
		return timerID
	}
	isFPVGate := domain.IsFPVGateMode(e.timingHardwareMode)
	fwName := "RotorHazard"
	fpPrefix := "RH"
	if isFPVGate {
		fwName = "FPVGate"
		fpPrefix = "FG"
	}
	if timerID < 2 || timerID > maxTimers {
		for candidate := uint8(2); candidate <= maxTimers; candidate++ {
			if _, taken := e.detected[candidate]; !taken {
				timerID = candidate
				break
			}
		}
		if timerID < 2 || timerID > maxTimers {
			timerID = 2
		}
	}

	now := time.Now()
	cleanLabel := normalizeRHTimerLabel(label, timerID)
	if isFPVGate {
		cleanLabel = normalizeFPVGateTimerLabel(label, timerID)
	}

	d, exists := e.detected[timerID]
	cfgChanged := false
	if !exists {
		var defaultRssi [domain.MaxPilotPoolSize]float32
		for i := range defaultRssi {
			defaultRssi[i] = 24
		}
		d = &domain.DetectedTimer{
			TimerID:         timerID,
			TimerLabel:      cleanLabel,
			Color:           domain.DefaultGateColors[int(timerID-2)%len(domain.DefaultGateColors)],
			IsHub:           false,
			FirmwareVersion: fwName,
			Fingerprint:     fmt.Sprintf("%s%06d", fpPrefix, timerID),
			BatteryMv:       0,
			BatteryPct:      0,
			NoiseFloorDbm:   24,
			LastRSSI:        defaultRssi,
			Online:          true,
			LastSeenAt:      now,
		}
		e.detected[timerID] = d
		cfgChanged = true
	} else {
		if cleanLabel != "" && d.TimerLabel != cleanLabel {
			d.TimerLabel = cleanLabel
			for gi := range e.gates {
				if e.gates[gi].AssignedTimerID == timerID {
					e.gates[gi].TimerLabel = cleanLabel
				}
			}
			cfgChanged = true
		}
		d.BatteryMv = 0
		d.BatteryPct = 0
		d.FirmwareVersion = fwName
		d.Online = true
		d.LastSeenAt = now
	}

	var pSnap *domain.PracticeManagerState
	var rSnap *domain.RaceTournamentState
	if autoBindFirstGate && len(e.gates) == 0 {
		e.gates = []domain.TrackGate{
			{
				GateID:          1,
				AssignedTimerID: timerID,
				TimerLabel:      d.TimerLabel,
				FirmwareVersion: fwName,
				Color:           d.Color,
				Role:            domain.GateRoleStartFinish,
				TrackOrder:      0,
				MapX:            0.25,
				MapY:            0.75,
				BatteryMv:       0,
				BatteryPct:      0,
				NoiseFloorDbm:   24,
				LastRSSI:        d.LastRSSI,
				Online:          true,
				LastSeenAt:      now,
			},
		}
		pSnap, rSnap = e.syncTrackToOpenSessionsAndRacesLocked()
		cfgChanged = true
	}

	var pilotsCopy []domain.PilotSlot
	var gatesCopy []domain.TrackGate
	var subs []EventSubscriber
	if cfgChanged {
		e.initDetectorsLocked()
		pilotsCopy = append([]domain.PilotSlot(nil), e.pilots...)
		gatesCopy = append([]domain.TrackGate(nil), e.gates...)
		subs = append([]EventSubscriber(nil), e.subscribers...)
	}
	e.mu.Unlock()

	if cfgChanged {
		for _, s := range subs {
			s.OnConfigUpdated(pilotsCopy, gatesCopy)
		}
		e.dispatchTrackSnapshotUpdates(pSnap, rSnap, subs)
	}
	return timerID
}

// IngestExternalRHHeartbeat updates RotorHazard / FPVGate device health, live 0..255 node RSSI telemetry,
// and active heat RSSI traces from a RotorHazard `heartbeat` or FPVGate `rhRssi` event.
func (e *Engine) IngestExternalRHHeartbeat(
	timerID uint8,
	label string,
	slotRSSI [domain.MaxPilotSlots]float32,
) {
	e.IngestExternalNode255Heartbeat(timerID, label, slotRSSI, 0, nil)
}

// IngestExternalNode255Heartbeat updates 0..255 node telemetry with optional gate-mapped timestamps
// (`frameTimeUs` and per-hardware-slot `sampleTimeUs` from FPVGate `peakAge` readings).
func (e *Engine) IngestExternalNode255Heartbeat(
	timerID uint8,
	label string,
	slotRSSI [domain.MaxPilotSlots]float32,
	frameTimeUs uint64,
	sampleTimeUs *[domain.MaxPilotSlots]uint64,
) {
	now := time.Now()
	tsUs := frameTimeUs
	if tsUs == 0 {
		tsUs = e.NowUs()
	}

	var raceChanged bool
	var raceCfgRestored bool
	var raceAnn *domain.RaceAnnouncement
	var raceSnap domain.RaceTournamentState

	e.mu.Lock()
	if !domain.IsNode255ScaleMode(e.timingHardwareMode) {
		e.mu.Unlock()
		return
	}
	isFPVGate := domain.IsFPVGateMode(e.timingHardwareMode)
	fwName := "RotorHazard"
	if isFPVGate {
		fwName = "FPVGate"
	}
	if tickChanged, tickAnn, tickCfg, _, _, _ := e.tickRaceClockLocked(e.NowUs()); tickChanged {
		raceChanged = true
		raceAnn = tickAnn
		raceCfgRestored = tickCfg
	}

	freqs, slotToPilot := ComputeActivePilotChannels(e.pilots)
	var mappedRSSI [domain.MaxPilotPoolSize]float32
	var mappedSampleUs [domain.MaxPilotPoolSize]uint64
	for i := range mappedRSSI {
		mappedRSSI[i] = 20
		mappedSampleUs[i] = tsUs
	}
	for ch := 0; ch < domain.MaxPilotSlots; ch++ {
		val := slotRSSI[ch]
		if val < 0 {
			val = 0
		} else if val > 255.75 {
			val = 255.75
		}
		chSampleUs := tsUs
		if sampleTimeUs != nil && sampleTimeUs[ch] > 0 {
			chSampleUs = sampleTimeUs[ch]
		}
		if freqs[ch] > 0 {
			pIdx := slotToPilot[ch]
			if pIdx >= 0 && pIdx < domain.MaxPilotPoolSize {
				mappedRSSI[pIdx] = val
				mappedSampleUs[pIdx] = chSampleUs
			}
		} else if ch < domain.MaxPilotPoolSize {
			mappedRSSI[ch] = val
			mappedSampleUs[ch] = chSampleUs
		}
	}

	d, ok := e.detected[timerID]
	if !ok {
		normLabel := normalizeRHTimerLabel(label, timerID)
		if isFPVGate {
			normLabel = normalizeFPVGateTimerLabel(label, timerID)
		}
		d = &domain.DetectedTimer{
			TimerID:         timerID,
			TimerLabel:      normLabel,
			Color:           domain.DefaultGateColors[int(timerID)%len(domain.DefaultGateColors)],
			FirmwareVersion: fwName,
		}
		e.detected[timerID] = d
	}
	if label != "" {
		d.TimerLabel = label
	}
	d.Online = true
	d.LastSeenAt = now
	d.FramesRxCount++
	d.LastRSSI = mappedRSSI
	d.BatteryMv = 0
	d.BatteryPct = 0
	d.NoiseFloorDbm = 24

	var boundGate *domain.TrackGate
	for i := range e.gates {
		if e.gates[i].AssignedTimerID == timerID {
			boundGate = &e.gates[i]
			break
		}
	}

	frameTimerID := timerID
	if boundGate != nil {
		boundGate.Online = true
		boundGate.LastSeenAt = now
		boundGate.FramesRxCount++
		boundGate.LastRSSI = mappedRSSI
		boundGate.BatteryMv = 0
		boundGate.BatteryPct = 0
		boundGate.NoiseFloorDbm = 24
		if d.TimerLabel != "" {
			boundGate.TimerLabel = d.TimerLabel
		}
		boundGate.FirmwareVersion = fwName
		frameTimerID = boundGate.GateID

		for i := 0; i < len(e.pilots) && i < domain.MaxPilotPoolSize; i++ {
			p := e.pilots[i]
			if p.Enabled && p.Channel > 0 {
				en, ex := rhThresholdsFor(boundGate, i, p)
				e.recordHeatGateRssiSampleLocked(boundGate.GateID, boundGate.Role == domain.GateRoleStartFinish, p.SlotIndex, mappedSampleUs[i], mappedRSSI[i], en, ex)
			}
		}
	}

	frame := domain.TimerTelemetryFrame{
		TimerID:       frameTimerID,
		SeqNum:        uint32(d.FramesRxCount),
		TimestampUs:   tsUs,
		RSSI:          mappedRSSI,
		BatteryMv:     0,
		NoiseFloorDbm: 24,
	}

	var pilotsCopy []domain.PilotSlot
	var gatesCopy []domain.TrackGate
	if raceChanged {
		e.resolveActiveTournamentLocked()
		e.syncActiveRaceToEventLocked()
		raceSnap = cloneRaceState(e.raceState)
		if raceCfgRestored {
			pilotsCopy = append([]domain.PilotSlot(nil), e.pilots...)
			gatesCopy = append([]domain.TrackGate(nil), e.gates...)
		}
	}
	subs := append([]EventSubscriber(nil), e.subscribers...)
	e.mu.Unlock()

	for _, s := range subs {
		if raceCfgRestored {
			s.OnConfigUpdated(pilotsCopy, gatesCopy)
		}
		s.OnTelemetryFrame(frame)
	}
	if raceChanged {
		e.notifyRaceUpdated(raceSnap, raceAnn, subs)
	}
}

// InjectExternalRHCrossing scores a RotorHazard `pass_record` from a physical or simulated
// RotorHazard device through the exact same multi-gate lap/sector/race rules as SlapRF and LapRF.
func (e *Engine) InjectExternalRHCrossing(
	timerID uint8,
	hwSlotIdx int,
	timestampUs uint64,
	peakRSSI float32,
	passingNum uint32,
) {
	if hwSlotIdx < 1 || hwSlotIdx > domain.MaxPilotSlots {
		return
	}
	if timestampUs == 0 {
		timestampUs = e.NowUs()
	}
	if peakRSSI <= 0 {
		peakRSSI = 180
	} else if peakRSSI > 255.75 {
		peakRSSI = 255.75
	}

	var accepted *domain.GateCrossingEvent
	var filtered []domain.FilteredDetection
	var completedLap *domain.LapRecord
	var summariesSnapshot []domain.PilotTrackSummary
	var raceChanged bool
	var raceCfgRestored bool
	var raceAnn *domain.RaceAnnouncement
	var raceSnap domain.RaceTournamentState
	var practiceChanged bool
	var practiceSnap domain.PracticeManagerState

	e.mu.Lock()
	if !domain.IsNode255ScaleMode(e.timingHardwareMode) {
		e.mu.Unlock()
		return
	}
	freqs, slotToPilot := ComputeActivePilotChannels(e.pilots)
	if freqs[hwSlotIdx-1] == 0 {
		e.mu.Unlock()
		return
	}
	pPos := slotToPilot[hwSlotIdx-1]
	if pPos < 0 || pPos >= len(e.pilots) {
		e.mu.Unlock()
		return
	}
	pilot := e.pilots[pPos]
	if !pilot.Enabled || pilot.Channel == 0 {
		e.mu.Unlock()
		return
	}

	var gate *domain.TrackGate
	for i := range e.gates {
		if e.gates[i].AssignedTimerID == timerID {
			gate = &e.gates[i]
			break
		}
	}
	if gate == nil {
		e.mu.Unlock()
		return
	}

	en, ex := rhThresholdsFor(gate, pPos, pilot)
	e.recordHeatGateRssiSampleLocked(gate.GateID, gate.Role == domain.GateRoleStartFinish, pilot.SlotIndex, timestampUs, peakRSSI, en, ex)

	if !e.raceArmed {
		e.mu.Unlock()
		return
	}

	// Store native 0..255 peak RSSI on HeatCrossing/GateCrossingEvent while mapping LapRFPeakHeight for LapRF emulator bridges
	laprfEq := float32(math.Min(3200.0, math.Max(400.0, 320.0+float64(peakRSSI)*10.5)))
	ev := domain.GateCrossingEvent{
		GateID:            gate.GateID,
		GateName:          e.gateLabelLocked(gate.GateID),
		IsStartFinish:     gate.Role == domain.GateRoleStartFinish,
		SlotIndex:         pilot.SlotIndex,
		Callsign:          pilot.Callsign,
		FrequencyMHz:      pilot.FrequencyMHz,
		TimestampUs:       timestampUs,
		PeakRSSIDbm:       peakRSSI,
		LapRFPeakHeight:   laprfEq,
		BeamwidthMs:       110.0,
		EstimatedSpeedMph: 58.0,
	}

	out := e.applyCrossingLocked(pilot, *gate, ev)
	if out.rejected != nil {
		filtered = append(filtered, e.storeFilteredLocked(*out.rejected))
	} else {
		if out.supersededEventID != 0 {
			e.removeCrossingByIDLocked(out.supersededEventID)
			e.removeSupersededRaceCrossingLocked(out.supersededEventID)
		}
		e.nextEventID++
		e.passingNumbers[gate.GateID]++
		ev.EventID = e.nextEventID
		if passingNum > e.passingNumbers[gate.GateID] {
			e.passingNumbers[gate.GateID] = passingNum
		}
		ev.PassingNumber = e.passingNumbers[gate.GateID]
		ev.StartedLap = ev.IsStartFinish && out.lap == nil
		e.crossings = append(e.crossings, ev)
		if len(e.crossings) > maxStoredCrossings {
			e.crossings = e.crossings[len(e.crossings)-maxStoredCrossings:]
		}
		evCopy := ev
		accepted = &evCopy

		if out.note != nil {
			filtered = append(filtered, e.storeFilteredLocked(*out.note))
		}
		if out.lap != nil {
			e.laps = append(e.laps, *out.lap)
			if len(e.laps) > maxStoredLaps {
				e.laps = e.laps[len(e.laps)-maxStoredLaps:]
			}
			lapCopy := *out.lap
			completedLap = &lapCopy
			summariesSnapshot = e.computeSummariesLocked()
		}
		if rc, restored, ann := e.recordRaceCrossingLocked(ev, out.lap); rc {
			raceChanged = true
			if restored {
				raceCfgRestored = true
			}
			if ann != nil {
				raceAnn = ann
			}
		}
	}

	if !e.isLiveRaceHeatActiveLocked() && e.practiceState.ActiveSessionID != "" &&
		(accepted != nil || completedLap != nil || len(filtered) > 0) {
		e.syncActivePracticeRecordsLocked()
		if completedLap != nil {
			practiceChanged = true
			practiceSnap = clonePracticeManagerState(e.practiceState)
		}
	}

	var pilotsCopy []domain.PilotSlot
	var gatesCopy []domain.TrackGate
	if raceChanged {
		e.resolveActiveTournamentLocked()
		e.syncActiveRaceToEventLocked()
		raceSnap = cloneRaceState(e.raceState)
		if raceCfgRestored {
			pilotsCopy = append([]domain.PilotSlot(nil), e.pilots...)
			gatesCopy = append([]domain.TrackGate(nil), e.gates...)
		}
	}
	subs := append([]EventSubscriber(nil), e.subscribers...)
	e.mu.Unlock()

	for _, s := range subs {
		if raceCfgRestored {
			s.OnConfigUpdated(pilotsCopy, gatesCopy)
		}
		for _, f := range filtered {
			s.OnDetectionFiltered(f)
		}
		if accepted != nil {
			s.OnGateCrossing(*accepted)
		}
		if completedLap != nil {
			s.OnLapCompleted(*completedLap, summariesSnapshot)
		}
	}
	if practiceChanged {
		e.notifyPracticeUpdated(practiceSnap, subs)
	}
	if raceChanged {
		e.notifyRaceUpdated(raceSnap, raceAnn, subs)
	}
}
