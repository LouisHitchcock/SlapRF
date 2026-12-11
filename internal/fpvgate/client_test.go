package fpvgate

import (
	"context"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"slaprf/internal/domain"
)

func TestClient_C5MultiPilot_10BitRawScalingAndSplitClockSync(t *testing.T) {
	var hostNowUs atomic.Uint64
	hostNowUs.Store(10_000_000) // 10.000000 s on SlapRF host monotonic clock

	// Gate 1 (Start/Finish) booted 500 s before SlapRF; Gate 2 (Split 1) booted 3 s after SlapRF.
	gate1 := NewSimGate(SimGateConfig{
		FirmwareVersion: "1.9.0-Multi-Alpha-6",
		Board:           "FPVGateC5MKAIO",
		Radio:           FPVGateRadioC5,
		BootOffsetUs:    500_000_000,
		NowUs:           hostNowUs.Load,
	})
	gate2 := NewSimGate(SimGateConfig{
		FirmwareVersion: "1.9.0-Multi-Alpha-6",
		Board:           "FPVGateC5MKAIO",
		Radio:           FPVGateRadioC5,
		BootOffsetUs:    -3_000_000,
		NowUs:           hostNowUs.Load,
	})

	var mu sync.Mutex
	var g1Heartbeats []HeartbeatEvent
	var g1Passes []PassEvent
	var g2Passes []PassEvent

	c1 := NewClient(ClientConfig{
		BaseURL:              "http://192.168.7.1",
		MirrorRace:           true,
		Transport:            gate1.RoundTripper(),
		ClockStartupInterval: 10 * time.Millisecond,
		ClockPollInterval:    100 * time.Millisecond,
		ReconnectDelay:       20 * time.Millisecond,
		Hooks: ClientHooks{
			NowUs: hostNowUs.Load,
			OnHeartbeat: func(ev HeartbeatEvent) {
				mu.Lock()
				g1Heartbeats = append(g1Heartbeats, ev)
				mu.Unlock()
			},
			OnPass: func(ev PassEvent) {
				mu.Lock()
				g1Passes = append(g1Passes, ev)
				mu.Unlock()
			},
		},
	})
	c2 := NewClient(ClientConfig{
		BaseURL:              "http://192.168.1.102",
		MirrorRace:           false,
		Transport:            gate2.RoundTripper(),
		ClockStartupInterval: 10 * time.Millisecond,
		ClockPollInterval:    100 * time.Millisecond,
		ReconnectDelay:       20 * time.Millisecond,
		Hooks: ClientHooks{
			NowUs: hostNowUs.Load,
			OnPass: func(ev PassEvent) {
				mu.Lock()
				g2Passes = append(g2Passes, ev)
				mu.Unlock()
			},
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ready1 := make(chan error, 1)
	ready2 := make(chan error, 1)
	go func() { _ = c1.Run(ctx, func(err error) { ready1 <- err }) }()
	go func() { _ = c2.Run(ctx, func(err error) { ready2 <- err }) }()

	if err := <-ready1; err != nil {
		t.Fatalf("gate1 connect failed: %v", err)
	}
	if err := <-ready2; err != nil {
		t.Fatalf("gate2 connect failed: %v", err)
	}

	st1 := c1.Snapshot()
	if !st1.Connected || !st1.ClockSynced || st1.NodeCount != 8 || st1.RawMax != 1023 || st1.Board != "FPVGateC5MKAIO" {
		t.Fatalf("unexpected gate1 snapshot: %+v", st1)
	}

	// Push 2 active pilots + 1 out-of-range E8 (5945 MHz > 5917 MHz C5 max) and arm both gates.
	var desired [domain.MaxPilotSlots]NodeConfig
	desired[0] = NodeConfig{Enabled: true, FrequencyMHz: 5658, EnterAtLevel: 130, ExitAtLevel: 96}
	desired[1] = NodeConfig{Enabled: true, FrequencyMHz: 5945, EnterAtLevel: 128, ExitAtLevel: 94} // Out of C5 range
	c1.SyncNodesAndArm(desired, true)
	c2.SyncNodesAndArm(desired, true)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		freqs, enters, exits := gate1.NodeStates()
		running, starts, _, clears := gate1.MirroredStats()
		if freqs[0] == 5658 && enters[0] == 130 && exits[0] == 96 && freqs[1] == 0 && running && starts == 1 && clears == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	freqs, enters, exits := gate1.NodeStates()
	if freqs[0] != 5658 || enters[0] != 130 || exits[0] != 96 {
		t.Fatalf("expected node 0 tuned to 5658/130/96, got freq=%d enter=%d exit=%d", freqs[0], enters[0], exits[0])
	}
	if st := c1.Snapshot(); st.FreqErrors[1] == "" {
		t.Fatalf("expected out-of-range frequency warning on node 2 (5945 MHz > 5917 MHz)")
	}
	if running, starts, _, _ := gate2.MirroredStats(); running || starts != 0 {
		t.Fatalf("expected split gate2 mirrorRace=false to skip /timer/start")
	}

	// Stream a 10-bit C5 sample (731 / 4.0 = 182.75) and verify fractional precision + inside flag.
	hostNowUs.Store(12_000_000)
	var rawSamples [domain.MaxPilotSlots]uint16
	var inside [domain.MaxPilotSlots]bool
	rawSamples[0] = 731
	inside[0] = true
	gate1.FeedSamples(rawSamples, inside, true)

	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(g1Heartbeats)
		mu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if len(g1Heartbeats) == 0 {
		mu.Unlock()
		t.Fatalf("expected rhRssi heartbeat from gate1")
	}
	hb := g1Heartbeats[len(g1Heartbeats)-1]
	mu.Unlock()
	if math.Abs(float64(hb.SlotRSSI[0]-182.75)) > 0.001 || !hb.CrossingFlag[0] {
		t.Fatalf("expected 182.75 10-bit RSSI with CrossingFlag=true, got rssi=%.2f flag=%v", hb.SlotRSSI[0], hb.CrossingFlag[0])
	}

	// Emit a Start/Finish pass on Gate 1 at host t = 15.000000 s (gate1 clock = 515.000000 s),
	// followed by a multipath fragment 220 ms later (should be ignored),
	// and a Split 1 pass on Gate 2 exactly 3.456789 s later (host t = 18.456789 s, gate2 clock = 15.456789 s).
	hostNowUs.Store(15_250_000)
	gate1.EmitPass(0, 515_000_000, 811) // 811 / 4 = 202.75
	gate1.EmitPass(0, 515_220_000, 790) // < 500 ms fragment -> ignored!
	hostNowUs.Store(18_600_000)
	gate2.EmitPass(0, 15_456_789, 760) // 760 / 4 = 190.00

	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		ok := len(g1Passes) == 1 && len(g2Passes) == 1
		mu.Unlock()
		if ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	mu.Lock()
	if len(g1Passes) != 1 || len(g2Passes) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 pass per gate (fragment filtered), got g1=%d g2=%d", len(g1Passes), len(g2Passes))
	}
	p1 := g1Passes[0]
	p2 := g2Passes[0]
	mu.Unlock()

	if p1.HostTimeUs != 15_000_000 {
		t.Fatalf("expected gate1 pass mapped to 15_000_000 us, got %d", p1.HostTimeUs)
	}
	if p2.HostTimeUs != 18_456_789 {
		t.Fatalf("expected gate2 pass mapped to 18_456_789 us, got %d", p2.HostTimeUs)
	}
	splitDeltaUs := p2.HostTimeUs - p1.HostTimeUs
	if splitDeltaUs != 3_456_789 {
		t.Fatalf("expected exact split time 3_456_789 us across heterogeneous boot clocks, got %d", splitDeltaUs)
	}
	if math.Abs(float64(p1.PeakRSSI-202.75)) > 0.001 {
		t.Fatalf("expected 10-bit scaled peak 202.75, got %.2f", p1.PeakRSSI)
	}

	// Simulate Gate 1 rebooting its MCU clock back to 1.5 s uptime and verify clock resync + disarm stop.
	hostNowUs.Store(25_000_000)
	gate1.SimulateReboot(1_500_000)
	if err := c1.sampleClock(ctx); err != nil {
		t.Fatalf("sampleClock after reboot failed: %v", err)
	}
	if err := c1.TriggerTestPass(ctx, 0); err != nil {
		t.Fatalf("TriggerTestPass failed: %v", err)
	}
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(g1Passes)
		mu.Unlock()
		if n == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	postRebootPass := g1Passes[1]
	mu.Unlock()
	if postRebootPass.HostTimeUs != 25_000_000 {
		t.Fatalf("expected post-reboot pass mapped to 25_000_000 us, got %d", postRebootPass.HostTimeUs)
	}

	c1.SyncNodesAndArm(desired, false)
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		running, _, stops, _ := gate1.MirroredStats()
		if !running && stops == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if running, _, stops, _ := gate1.MirroredStats(); running || stops != 1 {
		t.Fatalf("expected disarm to mirror /timer/stop (running=%v stops=%d)", running, stops)
	}
}

func TestClient_SingleNodeRX5808AndHTTPProbe(t *testing.T) {
	gate := NewSimGate(SimGateConfig{
		FirmwareVersion: "1.9.0-Solo",
		Board:           "FPVGateSolo",
		Radio:           1, // Single-pilot RX5808
	})
	srv := httptest.NewServer(gate)
	defer srv.Close()

	host, portStr, err := net.SplitHostPort(srv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	port, _ := strconv.Atoi(portStr)

	dev, ok := ProbeInfo(context.Background(), &http.Client{Timeout: time.Second}, host, port)
	if !ok || dev.NodeCount != 1 || dev.Board != "FPVGateSolo" {
		t.Fatalf("unexpected ProbeInfo result: ok=%v dev=%+v", ok, dev)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	c := NewClient(ClientConfig{
		BaseURL:              srv.URL,
		ClockStartupInterval: 10 * time.Millisecond,
		ClockPollInterval:    100 * time.Millisecond,
	})
	ready := make(chan error, 1)
	go func() { _ = c.Run(ctx, func(err error) { ready <- err }) }()
	if err := <-ready; err != nil {
		t.Fatalf("RX5808 gate connect failed: %v", err)
	}

	var desired [domain.MaxPilotSlots]NodeConfig
	desired[0] = NodeConfig{Enabled: true, FrequencyMHz: 5806, EnterAtLevel: 140, ExitAtLevel: 105}
	desired[1] = NodeConfig{Enabled: true, FrequencyMHz: 5843, EnterAtLevel: 140, ExitAtLevel: 105}
	c.SyncNodesAndArm(desired, true)

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		freqs, enters, _ := gate.NodeStates()
		if freqs[0] == 5806 && enters[0] == 140 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	freqs, enters, exits := gate.NodeStates()
	if freqs[0] != 5806 || enters[0] != 140 || exits[0] != 105 {
		t.Fatalf("expected RX5808 slot 0 tuned to 5806/140/105, got %d/%d/%d", freqs[0], enters[0], exits[0])
	}
	if st := c.Snapshot(); st.NodeCount != 1 || st.RawMax != 0 {
		t.Fatalf("expected 1-node RX5808 snapshot, got %+v", st)
	}
}

func TestClient_V191WebSocket_RssiBatch_Replay_Slots_Identify_Scan_AndUDPDiscovery(t *testing.T) {
	// Verify v1.9.1 is parked behind `SLAPRF_FPVGATE_V1=1` by default until official FPVGate 1.9.1 release.
	if ExperimentalV1Enabled() {
		t.Fatalf("expected ExperimentalV1Enabled() == false by default")
	}
	t.Setenv("SLAPRF_FPVGATE_V1", "1")
	if !ExperimentalV1Enabled() {
		t.Fatalf("expected SLAPRF_FPVGATE_V1=1 to enable ExperimentalV1Enabled()")
	}

	var hostNowUs atomic.Uint64
	hostNowUs.Store(20_000_000) // 20.000000 s on host clock

	gate := NewSimGate(SimGateConfig{
		FirmwareVersion: "1.9.1",
		Board:           "WaveshareS3ETH",
		Radio:           FPVGateRadioC5,
		GateID:          "E74C09",
		UID:             "a1b2c3e74c09",
		GateName:        "Start Arch",
		BootID:          77,
		BootOffsetUs:    400_000_000, // Gate clock is +400.000000 s ahead
		NowUs:           hostNowUs.Load,
		SweepRSSIFn: func(freqMHz uint16) uint8 {
			if freqMHz == 5732 {
				return 212
			}
			return 24
		},
	})
	srv := httptest.NewServer(gate)
	defer srv.Close()

	host, portStr, err := net.SplitHostPort(srv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("SplitHostPort: %v", err)
	}
	httpPort, _ := strconv.Atoi(portStr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// 1. Verify UDP `FPVGATE_DISCOVER_V1` discovery + `ProbeInfo` `/api/v1/info`.
	udpAddr, err := gate.StartUDPResponder(ctx, "127.0.0.1:0", httpPort)
	if err != nil {
		t.Fatalf("StartUDPResponder: %v", err)
	}
	udpFound := DiscoverUDP(ctx, []string{udpAddr}, 250*time.Millisecond)
	if len(udpFound) != 1 || udpFound[0].GateID != "E74C09" || udpFound[0].UID != "a1b2c3e74c09" || udpFound[0].Port != httpPort || udpFound[0].WSPath != "/api/v1/ws" {
		t.Fatalf("unexpected UDP discovery response: %+v", udpFound)
	}
	probed, ok := ProbeInfo(ctx, &http.Client{Timeout: time.Second}, host, httpPort)
	if !ok || probed.SchemaVersion != 1 || probed.Board != "WaveshareS3ETH" || probed.FirmwareVersion != "1.9.1" || probed.RawMax != 1023 {
		t.Fatalf("unexpected v1.9.1 ProbeInfo: ok=%v dev=%+v", ok, probed)
	}

	// 2. Connect full-duplex WebSocket client (`/api/v1/ws`) with 100 Hz `rssiBatch`.
	var mu sync.Mutex
	var heartbeats []HeartbeatEvent
	var passes []PassEvent

	c := NewClient(ClientConfig{
		BaseURL:              srv.URL,
		MirrorRace:           true,
		SampleHz:             100,
		ClockStartupInterval: 10 * time.Millisecond,
		ClockPollInterval:    120 * time.Millisecond,
		ReconnectDelay:       25 * time.Millisecond,
		Hooks: ClientHooks{
			NowUs: hostNowUs.Load,
			OnHeartbeat: func(ev HeartbeatEvent) {
				mu.Lock()
				heartbeats = append(heartbeats, ev)
				mu.Unlock()
			},
			OnPass: func(ev PassEvent) {
				mu.Lock()
				passes = append(passes, ev)
				mu.Unlock()
			},
		},
	})

	ready := make(chan error, 1)
	go func() { _ = c.Run(ctx, func(err error) { ready <- err }) }()
	if err := <-ready; err != nil {
		t.Fatalf("v1.9.1 WebSocket connect failed: %v", err)
	}

	st := c.Snapshot()
	if !st.Connected || !st.WSConnected || st.SchemaVersion != 1 || st.GateID != "E74C09" || st.SampleHz != 100 {
		t.Fatalf("expected connected v1.9.1 WS snapshot at 100 Hz, got %+v", st)
	}

	// 3. Push volatile batch `/api/v1/slots` with pilot metadata (>20-byte UTF-8 name truncation, color, gain, and enter<=exit guard).
	var desired [domain.MaxPilotSlots]NodeConfig
	desired[0] = NodeConfig{
		Enabled:      true,
		FrequencyMHz: 5658,
		EnterAtLevel: 128,
		ExitAtLevel:  96,
		Name:         "CaptainSuperLongCallsign123",
		Phonetic:     "Captain",
		Color:        "#ff3366",
	}
	desired[1] = NodeConfig{
		Enabled:      true,
		FrequencyMHz: 5732,
		EnterAtLevel: 110,
		ExitAtLevel:  110, // Equal enter/exit should clamp exit to 109 so `/api/v1/slots` accepts the batch
		Name:         "Louis",
		Phonetic:     "Loo-is",
		Color:        "#00ccff",
	}
	c.SetGain(54)
	c.SyncNodesAndArm(desired, false) // Keep unarmed initially so we can run a C5 spectrum scan first!

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		freqs, enters, exits := gate.NodeStates()
		_, _, _, gVal := gate.SlotMetadata(0)
		if freqs[0] == 5658 && enters[0] == 128 && exits[0] == 96 && freqs[1] == 5732 && enters[1] == 110 && exits[1] == 109 && gVal == 54 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	name0, phon0, col0, gain0 := gate.SlotMetadata(0)
	if len(name0) > 20 || phon0 != "Captain" || col0 != "#FF3366" || gain0 != 54 {
		t.Fatalf("unexpected slot 0 metadata: name=%q (%dB) phon=%q col=%q gain=%d", name0, len(name0), phon0, col0, gain0)
	}

	// 4. Test hardware `Identify` cue and C5 `RunScanOnce` (including >160-bin step clamping: 5180..5945 @ 1 MHz -> 5180..5917 @ 5 MHz = 148 bins).
	if err := c.Identify(ctx, true); err != nil {
		t.Fatalf("Identify(true) failed: %v", err)
	}
	if idOn, idCnt := gate.IdentifyStats(); !idOn || idCnt != 1 || !c.Snapshot().Identifying {
		t.Fatalf("expected gate identifying=true count=1, got on=%v cnt=%d snap=%v", idOn, idCnt, c.Snapshot().Identifying)
	}
	scanPass, err := c.RunScanOnce(ctx, 5180, 5945, 1)
	if err != nil {
		t.Fatalf("RunScanOnce failed: %v", err)
	}
	if scanPass.Start != 5180 || scanPass.Stop != 5917 || scanPass.Step != 5 || len(scanPass.Values) != 148 {
		t.Fatalf("expected clamped 5180..5917 @ 5 MHz (148 bins), got start=%d stop=%d step=%d len=%d",
			scanPass.Start, scanPass.Stop, scanPass.Step, len(scanPass.Values))
	}

	// 5. Arm race mirroring, stream 2 `rssiBatch` rows + `enter` edge, and trigger `/api/v1/passes/test`.
	c.SyncNodesAndArm(desired, true)
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if running, starts, _, _ := gate.MirroredStats(); running && starts == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	hostNowUs.Store(22_000_000)
	var s1, s2 [domain.MaxPilotSlots]uint16
	s1[0] = 540 // 135.00 > enter 128 -> emits `enter` edge!
	s2[0] = 731 // 182.75
	gate.StepPhysics(s1, false)
	hostNowUs.Store(22_020_000)
	gate.StepPhysics(s2, false)

	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(heartbeats)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if len(heartbeats) < 2 {
		mu.Unlock()
		t.Fatalf("expected >=2 rssiBatch heartbeats, got %d", len(heartbeats))
	}
	lastHB := heartbeats[len(heartbeats)-1]
	mu.Unlock()
	if math.Abs(float64(lastHB.SlotRSSI[0]-182.75)) > 0.001 || !lastHB.CrossingFlag[0] {
		t.Fatalf("expected rssiBatch 182.75 with CrossingFlag=true from enter edge, got rssi=%.2f cross=%v",
			lastHB.SlotRSSI[0], lastHB.CrossingFlag[0])
	}

	hostNowUs.Store(24_000_000)
	if err := c.TriggerTestPass(ctx, 0); err != nil {
		t.Fatalf("v1 TriggerTestPass failed: %v", err)
	}
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(passes)
		mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 6. Simulate mid-heat Wi-Fi drop (`CloseSubscribers`), emit a pass while offline (same `bootId`),
	// and verify automatic WebSocket reconnect + `replay` recovers the missed pass without duplicating pass #1!
	gate.CloseSubscribers()
	deadline = time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if !c.Snapshot().Connected {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Gate clock at host t = 28.500000 s is 428_500_000 us.
	hostNowUs.Store(28_500_000)
	gate.EmitPass(1, 428_500_000, 845) // Slot 2 pass while WebSocket is down!

	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(passes)
		mu.Unlock()
		if c.Snapshot().WSConnected && n == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	if len(passes) != 2 {
		mu.Unlock()
		t.Fatalf("expected reconnected WS `replay` to recover missed pass #2 (total 2), got %d", len(passes))
	}
	replayed := passes[1]
	mu.Unlock()
	if replayed.SlotIndex != 2 || replayed.HostTimeUs != 28_500_000 || math.Abs(float64(replayed.PeakRSSI-211.25)) > 0.001 {
		t.Fatalf("unexpected replayed pass: %+v", replayed)
	}
}

func TestClient_V191SSEFallback(t *testing.T) {
	t.Setenv("SLAPRF_FPVGATE_V1", "1")
	var hostNowUs atomic.Uint64
	hostNowUs.Store(5_000_000)

	gate := NewSimGate(SimGateConfig{
		FirmwareVersion: "1.9.1",
		Board:           "FPVGateC5MKAIO",
		Radio:           FPVGateRadioC5,
		BootOffsetUs:    100_000_000,
		NowUs:           hostNowUs.Load,
	})

	var mu sync.Mutex
	var passes []PassEvent
	c := NewClient(ClientConfig{
		BaseURL:              "http://192.168.4.1",
		DisableWebSocket:     true,
		Transport:            gate.RoundTripper(),
		ClockStartupInterval: 10 * time.Millisecond,
		ClockPollInterval:    100 * time.Millisecond,
		Hooks: ClientHooks{
			NowUs: hostNowUs.Load,
			OnPass: func(ev PassEvent) {
				mu.Lock()
				passes = append(passes, ev)
				mu.Unlock()
			},
		},
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ready := make(chan error, 1)
	go func() { _ = c.Run(ctx, func(err error) { ready <- err }) }()
	if err := <-ready; err != nil {
		t.Fatalf("v1.9.1 SSE fallback connect failed: %v", err)
	}
	st := c.Snapshot()
	if !st.Connected || st.WSConnected || st.SchemaVersion != 1 {
		t.Fatalf("expected v1.9.1 SSE fallback snapshot (WSConnected=false, SchemaVersion=1), got %+v", st)
	}
	hostNowUs.Store(8_000_000)
	if err := c.TriggerTestPass(ctx, 0); err != nil {
		t.Fatalf("SSE fallback TriggerTestPass: %v", err)
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(passes)
		mu.Unlock()
		if n == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(passes) != 1 || passes[0].HostTimeUs != 8_000_000 {
		t.Fatalf("expected 1 SSE fallback pass at 8_000_000 us, got %+v", passes)
	}
}
