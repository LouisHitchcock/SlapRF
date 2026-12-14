package ingest

import (
	"testing"
	"time"

	"slaprf/internal/domain"
	"slaprf/internal/tracker"
)

// TestSimulatorStagedPilotsCountStartPass verifies that every simulated pilot's first pass through
// Start/Finish after the horn counts as the holeshot in a heads-up heat. Staged pilots keep their
// VTX powered on the start line, so the timers hear a warm carrier when the pilot launches instead
// of a cold key-up from thermal noise, which the peak detector absorbs as a bench VTX power-on.
func TestSimulatorStagedPilotsCountStartPass(t *testing.T) {
	engine := tracker.NewEngine()
	sim := NewTrackSimulator(engine)
	sim.SetSeed(7)
	sim.SetSpeedMultiplier(5) // virtual clock: sim, race countdown, and horn share simulated time

	cfg := domain.DefaultRaceSetupConfig()
	cfg.CountdownSec = 2
	cfg.TargetLaps = 3
	created := engine.ConfigureAndGenerateRace(cfg, true)
	if len(created.Heats) == 0 {
		t.Fatalf("expected generated heats")
	}
	heatID := created.Heats[0].ID
	if _, err := engine.EventAction(tracker.EventActionPayload{
		Action:          "race_lifecycle",
		RaceID:          created.RaceID,
		LifecycleAction: "start_race",
	}); err != nil {
		t.Fatalf("start_race failed: %v", err)
	}

	sim.Start()
	defer sim.Stop()
	time.Sleep(300 * time.Millisecond) // let the timers settle before the heat is staged
	if _, err := engine.RaceControlActionForRace(created.RaceID, "start", heatID); err != nil {
		t.Fatalf("start heat failed: %v", err)
	}

	// Wait for the horn plus 3 s of simulated flight: every pilot reaches Start/Finish within
	// ~1 s, while a dropped start pass would not show up until a full lap (~11..15 s) later.
	var heat *domain.RaceHeat
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
		rs := engine.RaceSnapshot()
		for i := range rs.Heats {
			if rs.Heats[i].ID == heatID && rs.Heats[i].StartToneUs > 0 && engine.NowUs() >= rs.Heats[i].StartToneUs+3_000_000 {
				cp := rs.Heats[i]
				heat = &cp
			}
		}
		if heat != nil {
			break
		}
	}
	if heat == nil {
		t.Fatalf("expected heat %s to run for 3 s of simulated time after the horn", heatID)
	}
	seated := 0
	for _, seat := range heat.Seats {
		if seat.PilotSlotIndex <= 0 {
			continue
		}
		seated++
		if len(seat.Crossings) == 0 {
			t.Errorf("pilot %s (seat %d): no start pass recorded within 3 s of the horn", seat.Callsign, seat.SeatIndex)
			continue
		}
		holeshotSec := float64(int64(seat.Crossings[0].TimestampUs)-int64(heat.StartToneUs)) / 1e6
		if holeshotSec <= 0 || holeshotSec > 2.0 {
			t.Errorf("pilot %s (seat %d): first pass %.3fs after the horn, want within 2 s", seat.Callsign, seat.SeatIndex, holeshotSec)
		} else {
			t.Logf("pilot %s (seat %d): holeshot %.3fs", seat.Callsign, seat.SeatIndex, holeshotSec)
		}
	}
	if seated < 2 {
		t.Fatalf("expected at least 2 seated pilots in heat %s, got %d", heatID, seated)
	}
}
