package fpvgate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"slaprf/internal/domain"
)

const (
	SimGateLinkTimeoutUs    int64 = 15_000_000 // 15 s clock/WS keepalive matching FPVGate timing lease
	SimGateExitHoldWindowUs int64 = 300_000    // 300 ms below ExitAt hold before finalizing peak pass
	simMaxPassReplayBuffer        = 64
	simMaxRssiReplayRows          = 256
)

// SimSSEFrame captures a discrete SSE or v1 stream message emitted by SimGate for deterministic simulator stepping.
type SimSSEFrame struct {
	Event string
	Data  string
}

// SimGateConfig configures a virtual FPVGate S3 timing unit (`FPVGateC5MKAIO`, `WaveshareS3ETH`, or `FPVGateSolo` RX5808).
type SimGateConfig struct {
	FirmwareVersion string
	Board           string
	Radio           int    // 2 = 8-pilot ESP32-C5 (`rawMax=1023`), 1 = 1-pilot RX5808 (`rssiMax=255`)
	GateID          string // Optional 6-hex gateId (defaults to "C5A101")
	UID             string // Optional 12-hex uid (defaults to "c5a101000001")
	GateName        string // Optional human gateName (defaults to "FPVGate 1")
	BootID          int64  // Initial bootId (defaults to 1)
	EnableV1API     bool   // Force `/api/v1/*` + `/api/v1/ws` even if FirmwareVersion < 1.9.1
	BootOffsetUs    int64  // Added to `NowUs()` to simulate independent gate boot clock (`esp_timer_get_time()`)
	NowUs           func() uint64
	SweepRSSIFn     func(freqMHz uint16) uint8 // Optional RF spectrum emitter hook for `scan` commands
}

type simNodeState struct {
	Frequency      uint16
	Enter          uint8
	Exit           uint8
	Name           string
	Phonetic       string
	Color          string
	Racing         bool
	CurRaw         uint16 // 0..1023 (or 0..255 when Radio != C5)
	PeakRaw        uint16 // Peak since last `rhRssi` / `rssi` emit
	FirstUs        int64
	LastUs         int64
	Inside         bool
	PassActive     bool
	PassPeakRaw    uint16
	PassPeakUs     int64
	PassEnterUs    int64
	BelowExitSince int64
}

type simRssiReplayRow struct {
	seq         int64
	gateUs      int64
	enabledMask uint8
	samples     []uint16
}

type sseSubscriber struct {
	ch   chan string
	isV1 bool
}

type wsSubscriber struct {
	ch        chan string
	sampleHz  int
	rssiHz    int
	batchSize int
	events    map[string]bool
	scanLive  bool
	scanStart int
	scanStop  int
	scanStep  int
}

// SimGate emulates an FPVGate S3 / C5MK AIO timer's v1.9.1 (`/api/v1/*`, `/api/v1/ws`, `/api/v1/events`)
// and v1.9.0 (`/api/rh/*`, `/timer/*`) HTTP, SSE, WebSocket, and UDP discovery interfaces in memory.
type SimGate struct {
	mu              sync.Mutex
	nowUsFn         func() uint64
	sweepFn         func(freqMHz uint16) uint8
	bootOffsetUs    int64
	firmwareVersion string
	board           string
	radio           int
	nodeCount       int
	minMHz          uint16
	maxMHz          uint16
	rawMax          int
	enableV1        bool
	gateID          string
	uid             string
	gateName        string
	bootID          v1BootID
	gain            int
	identifying     bool
	identifyCount   uint64
	lastClockPollUs int64
	hasClockPoll    bool

	latestPassSeq int64
	passHistory   []v1PassMessage
	latestRssiSeq int64
	rssiHistory   []simRssiReplayRow
	pendingBatch  []simRssiReplayRow

	nodes          [domain.MaxPilotSlots]simNodeState
	mirrorRunning  bool
	mirroredStarts uint64
	mirroredStops  uint64
	mirroredClears uint64

	pendingFrames []SimSSEFrame
	subs          map[*sseSubscriber]struct{}
	wsSubs        map[*wsSubscriber]struct{}
}

var defaultSimRaceband = [domain.MaxPilotSlots]uint16{
	5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917,
}

func isDefaultV1Firmware(fw string) bool {
	s := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(fw)), "fpvgate ")
	s = strings.TrimPrefix(s, "v")
	if s == "" {
		return false
	}
	if strings.HasPrefix(s, "1.9.0") || strings.HasPrefix(s, "1.8.") || strings.HasPrefix(s, "1.4.") {
		return false
	}
	return strings.HasPrefix(s, "1.9.") || strings.HasPrefix(s, "2.")
}

// NewSimGate creates an in-memory FPVGate S3 / C5MK AIO hardware emulator.
func NewSimGate(cfg SimGateConfig) *SimGate {
	fw := strings.TrimSpace(cfg.FirmwareVersion)
	if fw == "" {
		if ExperimentalV1Enabled() {
			fw = "1.9.1"
		} else {
			fw = "1.9.0-Multi-Alpha-6"
		}
	}
	board := strings.TrimSpace(cfg.Board)
	if board == "" {
		board = "FPVGateC5MKAIO"
	}
	radio := cfg.Radio
	if radio == 0 {
		radio = FPVGateRadioC5
	}
	nc := 1
	minMHz := uint16(DefaultRX5808MinMHz)
	maxMHz := uint16(DefaultRX5808MaxMHz)
	rawMax := 0
	if radio == FPVGateRadioC5 {
		nc = domain.MaxPilotSlots
		minMHz = DefaultC5MinMHz
		maxMHz = DefaultC5MaxMHz
		rawMax = 1023
	}
	gateID := strings.TrimSpace(cfg.GateID)
	if gateID == "" {
		gateID = "C5A101"
	}
	uid := strings.TrimSpace(cfg.UID)
	if uid == "" {
		uid = "c5a101000001"
	}
	gateName := strings.TrimSpace(cfg.GateName)
	if gateName == "" {
		gateName = "FPVGate 1"
	}
	bootID := v1BootID(cfg.BootID)
	if bootID <= 0 {
		bootID = 1
	}
	enableV1 := cfg.EnableV1API || isDefaultV1Firmware(fw)

	g := &SimGate{
		nowUsFn:         cfg.NowUs,
		sweepFn:         cfg.SweepRSSIFn,
		bootOffsetUs:    cfg.BootOffsetUs,
		firmwareVersion: fw,
		board:           board,
		radio:           radio,
		nodeCount:       nc,
		minMHz:          minMHz,
		maxMHz:          maxMHz,
		rawMax:          rawMax,
		enableV1:        enableV1,
		gateID:          gateID,
		uid:             uid,
		gateName:        gateName,
		bootID:          bootID,
		gain:            42,
		subs:            make(map[*sseSubscriber]struct{}),
		wsSubs:          make(map[*wsSubscriber]struct{}),
	}
	nowGate := g.gateNowUsLocked()
	for i := 0; i < domain.MaxPilotSlots; i++ {
		g.nodes[i] = simNodeState{
			Frequency: defaultSimRaceband[i],
			Enter:     120,
			Exit:      92,
			Name:      fmt.Sprintf("Pilot %d", i+1),
			Phonetic:  fmt.Sprintf("Pilot %d", i+1),
			Color:     "#0080FF",
			Racing:    true,
			FirstUs:   nowGate,
			LastUs:    nowGate,
		}
	}
	return g
}

func (g *SimGate) gateNowUsLocked() int64 {
	var host uint64
	if g.nowUsFn != nil {
		host = g.nowUsFn()
	} else {
		host = uint64(time.Now().UnixMicro())
	}
	v := int64(host) + g.bootOffsetUs
	if v < 1000 {
		v = 1000
	}
	return v
}

func (g *SimGate) touchLeaseLocked(nowGateUs int64) {
	g.lastClockPollUs = nowGateUs
	g.hasClockPoll = true
}

func (g *SimGate) isLinkedLocked(nowGateUs int64) bool {
	if len(g.wsSubs) > 0 {
		return true
	}
	if !g.hasClockPoll {
		return false
	}
	age := nowGateUs - g.lastClockPollUs
	return age >= 0 && age < SimGateLinkTimeoutUs
}

// SetSweepEmitter updates the RF spectrum callback used to synthesize `scan` sweeps.
func (g *SimGate) SetSweepEmitter(fn func(freqMHz uint16) uint8) {
	g.mu.Lock()
	g.sweepFn = fn
	g.mu.Unlock()
}

// SimulateReboot increments `bootId`, clears volatile replay buffers, and resets `esp_timer_get_time()`.
func (g *SimGate) SimulateReboot(newGateUptimeUs int64) {
	g.mu.Lock()
	var host uint64
	if g.nowUsFn != nil {
		host = g.nowUsFn()
	} else {
		host = uint64(time.Now().UnixMicro())
	}
	g.bootOffsetUs = newGateUptimeUs - int64(host)
	g.bootID++
	g.latestPassSeq = 0
	g.passHistory = nil
	g.latestRssiSeq = 0
	g.rssiHistory = nil
	g.pendingBatch = nil
	nowGate := g.gateNowUsLocked()
	for i := range g.nodes {
		g.nodes[i].FirstUs = nowGate
		g.nodes[i].LastUs = nowGate
		g.nodes[i].PassActive = false
		g.nodes[i].Inside = false
	}
	g.mu.Unlock()
}

// MirroredStats returns counts of race start/stop/clear calls received by the simulated gate.
func (g *SimGate) MirroredStats() (running bool, starts, stops, clears uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.mirrorRunning, g.mirroredStarts, g.mirroredStops, g.mirroredClears
}

// IdentifyStats returns current identify state and total identify activations received.
func (g *SimGate) IdentifyStats() (identifying bool, activations uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.identifying, g.identifyCount
}

// SlotMetadata returns pilot name, phonetic, color, and C5 gain stored on the simulated gate.
func (g *SimGate) SlotMetadata(slot int) (name, phonetic, color string, gain int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if slot >= 0 && slot < g.nodeCount {
		return g.nodes[slot].Name, g.nodes[slot].Phonetic, g.nodes[slot].Color, g.gain
	}
	return "", "", "", g.gain
}

// CloseSubscribers disconnects all active SSE and WebSocket streams (simulating a Wi-Fi drop).
func (g *SimGate) CloseSubscribers() {
	g.mu.Lock()
	subs := make([]*sseSubscriber, 0, len(g.subs))
	for s := range g.subs {
		subs = append(subs, s)
		delete(g.subs, s)
	}
	wsSubs := make([]*wsSubscriber, 0, len(g.wsSubs))
	for ws := range g.wsSubs {
		wsSubs = append(wsSubs, ws)
		delete(g.wsSubs, ws)
	}
	g.mu.Unlock()
	for _, s := range subs {
		close(s.ch)
	}
	for _, ws := range wsSubs {
		close(ws.ch)
	}
}

// NodeStates returns the simulated gate's stored `(frequency, enter, exit)` tuples.
func (g *SimGate) NodeStates() (freqs [domain.MaxPilotSlots]uint16, enter, exit [domain.MaxPilotSlots]uint8) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for i := 0; i < g.nodeCount; i++ {
		freqs[i] = g.nodes[i].Frequency
		enter[i] = g.nodes[i].Enter
		exit[i] = g.nodes[i].Exit
	}
	return freqs, enter, exit
}

// StartUDPResponder listens for `FPVGATE_DISCOVER_V1` packets on `listenAddr` (e.g. `"127.0.0.1:0"`)
// and replies with the gate's v1.9.1 JSON discovery advertisement pointing to `httpPort`.
func (g *SimGate) StartUDPResponder(ctx context.Context, listenAddr string, httpPort int) (string, error) {
	pc, err := net.ListenPacket("udp4", listenAddr)
	if err != nil {
		return "", err
	}
	go func() {
		defer pc.Close()
		go func() {
			<-ctx.Done()
			_ = pc.Close()
		}()
		buf := make([]byte, 512)
		for {
			n, raddr, rErr := pc.ReadFrom(buf)
			if rErr != nil {
				return
			}
			msg := strings.TrimSpace(string(buf[:n]))
			if msg != DiscoveryUDPPayload {
				continue
			}
			g.mu.Lock()
			if !g.enableV1 {
				g.mu.Unlock()
				continue
			}
			rep := udpDiscoverReply{
				UID:      g.uid,
				GateID:   g.gateID,
				GateName: g.gateName,
				BootID:   g.bootID,
				HTTPPort: httpPort,
				WSPath:   "/api/v1/ws",
			}
			g.mu.Unlock()
			raw, _ := json.Marshal(rep)
			_, _ = pc.WriteTo(raw, raddr)
		}
	}()
	return pc.LocalAddr().String(), nil
}

// StepPhysics feeds one 50 Hz simulated RF sample vector (`raw1023` in 0..1023 units) into the gate's
// onboard EnterAt/ExitAt + 300 ms multipath-hold crossing state machine.
func (g *SimGate) StepPhysics(raw1023 [domain.MaxPilotSlots]uint16, emitRssi bool) {
	var inside [domain.MaxPilotSlots]bool
	type edgeEv struct {
		enter bool
		slot  int
		freq  uint16
		us    int64
		raw   uint16
		thr   uint8
		peak  uint16
	}
	type readyPass struct {
		node    int
		us      int64
		enterUs int64
		exitUs  int64
		peak    uint16
	}
	var edges []edgeEv
	var completed []readyPass

	g.mu.Lock()
	nowGate := g.gateNowUsLocked()
	for i := 0; i < g.nodeCount; i++ {
		n := &g.nodes[i]
		v := raw1023[i]
		if v > 1023 {
			v = 1023
		}
		if n.Frequency == 0 {
			n.PassActive = false
			n.BelowExitSince = 0
			inside[i] = false
			continue
		}
		enterRaw := uint16(n.Enter) * 4
		exitRaw := uint16(n.Exit) * 4
		if enterRaw == 0 {
			enterRaw = 120 * 4
		}
		if exitRaw == 0 || exitRaw >= enterRaw {
			if enterRaw > 80 {
				exitRaw = enterRaw - 80
			} else {
				exitRaw = enterRaw / 2
			}
		}

		if !n.PassActive {
			if v >= enterRaw {
				n.PassActive = true
				n.PassPeakRaw = v
				n.PassPeakUs = nowGate
				n.PassEnterUs = nowGate
				n.BelowExitSince = 0
				edges = append(edges, edgeEv{
					enter: true,
					slot:  i,
					freq:  n.Frequency,
					us:    nowGate,
					raw:   v,
					thr:   n.Enter,
				})
			}
		} else {
			if v > n.PassPeakRaw {
				n.PassPeakRaw = v
				n.PassPeakUs = nowGate
			}
			if v >= enterRaw {
				n.BelowExitSince = 0
			} else if v < exitRaw {
				if n.BelowExitSince == 0 {
					n.BelowExitSince = nowGate
					edges = append(edges, edgeEv{
						enter: false,
						slot:  i,
						freq:  n.Frequency,
						us:    nowGate,
						raw:   v,
						thr:   n.Exit,
						peak:  n.PassPeakRaw,
					})
				} else if nowGate-n.BelowExitSince >= SimGateExitHoldWindowUs {
					completed = append(completed, readyPass{
						node:    i,
						us:      n.PassPeakUs,
						enterUs: n.PassEnterUs,
						exitUs:  n.BelowExitSince,
						peak:    n.PassPeakRaw,
					})
					n.PassActive = false
					n.BelowExitSince = 0
				}
			}
		}
		inside[i] = n.PassActive && n.BelowExitSince == 0
	}
	if g.enableV1 && g.isLinkedLocked(nowGate) {
		for _, ed := range edges {
			typ := "exit"
			if ed.enter {
				typ = "enter"
			}
			msg := v1EdgeMessage{
				Type:         typ,
				BootID:       g.bootID,
				Slot:         ed.slot,
				FrequencyMHz: ed.freq,
				Us:           ed.us,
				RSSI:         uint8(ed.raw / 4),
				Raw:          ed.raw,
				Threshold:    ed.thr,
				Peak:         uint8(ed.peak / 4),
				RawPeak:      ed.peak,
			}
			rawJSON, _ := json.Marshal(msg)
			g.broadcastV1EventLocked(typ, string(rawJSON))
		}
	}
	g.mu.Unlock()

	for _, p := range completed {
		g.EmitPass(p.node, p.us, p.peak)
	}
	g.FeedSamples(raw1023, inside, emitRssi)
}

// DrainPendingFrames pops queued stream events for deterministic synchronous simulator stepping.
func (g *SimGate) DrainPendingFrames() []SimSSEFrame {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.pendingFrames) == 0 {
		return nil
	}
	out := make([]SimSSEFrame, len(g.pendingFrames))
	copy(out, g.pendingFrames)
	g.pendingFrames = g.pendingFrames[:0]
	return out
}

// FeedSamples updates current 0..1023 raw RSSI readings across active nodes, appends to the v1.9.1
// `rssiBatch` ring buffer (emitting 2-row 50 Hz batches to subscribed WS clients), and emits `rhRssi` / `rssi` when `emitSSE` is true.
func (g *SimGate) FeedSamples(raw1023 [domain.MaxPilotSlots]uint16, inside [domain.MaxPilotSlots]bool, emitSSE bool) {
	g.mu.Lock()
	nowGate := g.gateNowUsLocked()

	var enabledMask uint8
	rowSamples := make([]uint16, g.nodeCount)
	for i := 0; i < g.nodeCount; i++ {
		v := raw1023[i]
		if v > 1023 {
			v = 1023
		}
		n := &g.nodes[i]
		n.CurRaw = v
		n.Inside = inside[i]
		if v > n.PeakRaw || n.PeakRaw == 0 {
			n.PeakRaw = v
			n.FirstUs = nowGate
			n.LastUs = nowGate
		} else if v == n.PeakRaw {
			n.LastUs = nowGate
		}
		if n.Frequency > 0 {
			enabledMask |= uint8(1 << i)
			if g.rawMax == 1023 {
				rowSamples[i] = v
			} else {
				rowSamples[i] = v / 4
			}
		}
	}

	// Record sample row for v1.9.1 `rssiBatch` & `rssi_replay` (up to 256 rows).
	if g.enableV1 && g.radio == FPVGateRadioC5 {
		g.latestRssiSeq++
		row := simRssiReplayRow{
			seq:         g.latestRssiSeq,
			gateUs:      nowGate,
			enabledMask: enabledMask,
			samples:     rowSamples,
		}
		if len(g.rssiHistory) >= simMaxRssiReplayRows {
			copy(g.rssiHistory, g.rssiHistory[1:])
			g.rssiHistory = g.rssiHistory[:simMaxRssiReplayRows-1]
		}
		g.rssiHistory = append(g.rssiHistory, row)
		g.pendingBatch = append(g.pendingBatch, row)

		if len(g.pendingBatch) >= 2 {
			first := g.pendingBatch[0]
			offsets := make([]int64, len(g.pendingBatch))
			masks := make([]uint8, len(g.pendingBatch))
			samples := make([][]uint16, len(g.pendingBatch))
			for idx, r := range g.pendingBatch {
				offsets[idx] = r.gateUs - first.gateUs
				masks[idx] = r.enabledMask
				samples[idx] = append([]uint16(nil), r.samples...)
			}
			batchMsg := v1RssiBatchMessage{
				Type:        "rssiBatch",
				Seq:         first.seq,
				SeqStep:     1,
				BootID:      g.bootID,
				GateUs:      first.gateUs,
				DtUs:        20_000,
				OffsetUs:    offsets,
				EnabledMask: masks,
				Samples:     samples,
			}
			g.pendingBatch = g.pendingBatch[:0]
			if g.isLinkedLocked(nowGate) {
				rawBatchJSON, _ := json.Marshal(batchMsg)
				g.broadcastWSBatchLocked(string(rawBatchJSON))
			}
		}
	}

	if !emitSSE || !g.isLinkedLocked(nowGate) {
		g.mu.Unlock()
		return
	}

	rssi := make([]uint8, g.nodeCount)
	var raw []uint16
	var peakAge []uint32
	if g.radio == FPVGateRadioC5 {
		raw = make([]uint16, g.nodeCount)
		peakAge = make([]uint32, 2*g.nodeCount)
	}
	var inMask uint8
	for i := 0; i < g.nodeCount; i++ {
		n := &g.nodes[i]
		pk := n.PeakRaw
		if pk == 0 {
			pk = n.CurRaw
		}
		lvl := pk / 4
		if lvl > 255 {
			lvl = 255
		}
		rssi[i] = uint8(lvl)
		if n.Inside {
			inMask |= uint8(1 << i)
		}
		if g.radio == FPVGateRadioC5 {
			raw[i] = pk
			a0 := nowGate - n.FirstUs
			a1 := nowGate - n.LastUs
			if a0 < 0 {
				a0 = 0
			}
			if a1 < 0 {
				a1 = 0
			}
			peakAge[2*i] = uint32(a0)
			peakAge[2*i+1] = uint32(a1)
		}
		n.PeakRaw = n.CurRaw
		n.FirstUs = nowGate
		n.LastUs = nowGate
	}

	msg := rhRssiMessage{
		RSSI:    rssi,
		Raw:     raw,
		Us:      &nowGate,
		PeakAge: peakAge,
		In:      inMask,
	}
	rawJSON, _ := json.Marshal(msg)
	g.broadcastLegacySSELocked("rhRssi", string(rawJSON))

	if g.enableV1 {
		v1Msg := v1RssiMessage{
			Type:    "rssi",
			Us:      &nowGate,
			RSSI:    rssi,
			Raw:     raw,
			PeakAge: peakAge,
			InMask:  inMask,
		}
		v1Raw, _ := json.Marshal(v1Msg)
		g.broadcastV1RssiLocked(string(v1Raw))
		// For synchronous simulator stepping (`DrainPendingFrames`), enqueue one `rssi` frame when no WS subscribers are attached.
		if len(g.wsSubs) == 0 && len(g.pendingFrames) < 256 {
			g.pendingFrames = append(g.pendingFrames, SimSSEFrame{Event: "rssi", Data: string(v1Raw)})
		}
	}
	g.mu.Unlock()
}

// EmitPass records a finalized pass (retaining up to 64 passes for v1.9.1 `/api/v1/passes` and WS `replay`)
// and broadcasts `pass` / `rhPass` if the gate is currently linked.
func (g *SimGate) EmitPass(nodeIdx int, gateTimeUs int64, rawPeak1023 uint16) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if nodeIdx < 0 || nodeIdx >= g.nodeCount {
		return false
	}
	nowGate := g.gateNowUsLocked()
	if gateTimeUs <= 0 {
		gateTimeUs = nowGate
	}
	if rawPeak1023 > 1023 {
		rawPeak1023 = 1023
	}
	peak255 := uint8(rawPeak1023 / 4)
	if peak255 == 0 && rawPeak1023 > 0 {
		peak255 = 1
	}

	var v1RawStr string
	if g.enableV1 {
		g.latestPassSeq++
		slotCopy := nodeIdx
		freq := g.nodes[nodeIdx].Frequency
		pMsg := v1PassMessage{
			Type:         "pass",
			BootID:       g.bootID,
			Seq:          g.latestPassSeq,
			Slot:         &slotCopy,
			Node:         &slotCopy,
			FrequencyMHz: freq,
			FreqMHz:      freq,
			Us:           gateTimeUs,
			LevelUs:      gateTimeUs,
			PeakUs:       gateTimeUs,
			Peak:         peak255,
		}
		if g.radio == FPVGateRadioC5 {
			pMsg.RawPeak = rawPeak1023
		}
		if len(g.passHistory) >= simMaxPassReplayBuffer {
			copy(g.passHistory, g.passHistory[1:])
			g.passHistory = g.passHistory[:simMaxPassReplayBuffer-1]
		}
		g.passHistory = append(g.passHistory, pMsg)
		b, _ := json.Marshal(pMsg)
		v1RawStr = string(b)
	}

	if !g.isLinkedLocked(nowGate) {
		return false
	}

	msg := rhPassMessage{
		Node:    nodeIdx,
		Us:      gateTimeUs,
		Peak:    peak255,
		LevelUs: gateTimeUs,
	}
	if g.radio == FPVGateRadioC5 {
		msg.RawPeak = rawPeak1023
	}
	rawJSON, _ := json.Marshal(msg)
	g.broadcastLegacySSELocked("rhPass", string(rawJSON))

	if g.enableV1 && v1RawStr != "" {
		g.broadcastV1EventLocked("pass", v1RawStr)
	}
	return true
}

func (g *SimGate) broadcastLegacySSELocked(event, rawJSON string) {
	if !g.enableV1 && len(g.pendingFrames) < 256 {
		g.pendingFrames = append(g.pendingFrames, SimSSEFrame{Event: event, Data: rawJSON})
	}
	frame := fmt.Sprintf("event: %s\ndata: %s\n\n", event, rawJSON)
	for s := range g.subs {
		if s.isV1 {
			continue
		}
		select {
		case s.ch <- frame:
		default:
		}
	}
}

func (g *SimGate) broadcastV1EventLocked(eventType, rawJSON string) {
	if g.enableV1 && len(g.pendingFrames) < 256 {
		g.pendingFrames = append(g.pendingFrames, SimSSEFrame{Event: eventType, Data: rawJSON})
	}
	sseFrame := fmt.Sprintf("event: %s\ndata: %s\n\n", eventType, rawJSON)
	for s := range g.subs {
		if !s.isV1 {
			continue
		}
		select {
		case s.ch <- sseFrame:
		default:
		}
	}
	for ws := range g.wsSubs {
		if len(ws.events) > 0 && !ws.events[eventType] {
			continue
		}
		select {
		case ws.ch <- rawJSON:
		default:
		}
	}
}

func (g *SimGate) broadcastV1RssiLocked(rawJSON string) {
	sseFrame := fmt.Sprintf("event: rssi\ndata: %s\n\n", rawJSON)
	for s := range g.subs {
		if !s.isV1 {
			continue
		}
		select {
		case s.ch <- sseFrame:
		default:
		}
	}
	for ws := range g.wsSubs {
		if ws.rssiHz <= 0 {
			continue
		}
		if len(ws.events) > 0 && !ws.events["rssi"] {
			continue
		}
		select {
		case ws.ch <- rawJSON:
		default:
		}
	}
}

func (g *SimGate) broadcastWSBatchLocked(rawJSON string) {
	for ws := range g.wsSubs {
		if ws.sampleHz <= 0 {
			continue
		}
		select {
		case ws.ch <- rawJSON:
		default:
		}
	}
}

func (g *SimGate) buildV1InfoLocked() V1InfoResponse {
	radioType := "rx5808"
	maxSampleHz := 0
	caps := []string{"ws", "sse", "passes", "edges", "rssi", "replay", "volatileSlots", "raceResults", "raceControl"}
	if g.radio == FPVGateRadioC5 {
		radioType = "c5"
		maxSampleHz = 100
		caps = append(caps, "rssiBatch", "rssiReplay", "diagnostics", "traces", "scan", "identify")
	}
	slots := make([]V1SlotInfo, g.nodeCount)
	for i := 0; i < g.nodeCount; i++ {
		n := g.nodes[i]
		slots[i] = V1SlotInfo{
			Slot:         i,
			FrequencyMHz: n.Frequency,
			Enabled:      n.Frequency > 0,
			Enter:        n.Enter,
			Exit:         n.Exit,
			Name:         n.Name,
			Phonetic:     n.Phonetic,
			Color:        n.Color,
			Racing:       n.Racing && n.Frequency > 0,
			Inside:       n.Inside,
		}
	}
	raceState := "idle"
	if g.mirrorRunning {
		raceState = "running"
	}
	return V1InfoResponse{
		Us:            g.gateNowUsLocked(),
		BootID:        g.bootID,
		LatestPassSeq: g.latestPassSeq,
		SchemaVersion: 1,
		GateID:        g.gateID,
		UID:           g.uid,
		GateName:      g.gateName,
		Hostname:      "fpvgate.local",
		Version:       g.firmwareVersion,
		Board:         g.board,
		Capabilities:  caps,
		Radio: V1RadioInfo{
			Type:        radioType,
			ID:          g.radio,
			NodesMax:    g.nodeCount,
			RawMax:      g.rawMax,
			RSSIMax:     255,
			MaxRSSIHz:   50,
			MinMHz:      g.minMHz,
			MaxMHz:      g.maxMHz,
			ParkMHz:     0,
			Gain:        V1RadioGain{Value: g.gain, Min: 0, Max: 89},
			Filter:      V1RadioFilter{Kind: "shared-median", MedianMs: 0},
			MaxSampleHz: maxSampleHz,
		},
		Slots: slots,
		Race:  V1RaceSummary{State: raceState},
	}
}

func (g *SimGate) buildV1HelloLocked() v1HelloMessage {
	caps := []string{"set_nodes", "identify", "health"}
	sampleHzMax := 0
	if g.radio == FPVGateRadioC5 {
		sampleHzMax = 100
		caps = append([]string{"rssiBatch", "rssiReplay", "scan"}, caps...)
	}
	return v1HelloMessage{
		Type:          "hello",
		Us:            g.gateNowUsLocked(),
		BootID:        g.bootID,
		LatestPassSeq: g.latestPassSeq,
		SchemaVersion: 1,
		GateID:        g.gateID,
		UID:           g.uid,
		GateName:      g.gateName,
		SampleHzMax:   sampleHzMax,
		Capabilities:  caps,
		DiscoveryPort: DiscoveryUDPPort,
		NodesMax:      g.nodeCount,
		RawMax:        g.rawMax,
		RSSIHz:        30,
		MaxRSSIHz:     50,
	}
}

// SynthesizeScanPass computes a simulated 0..255 RSSI spectrum sweep across `[startMHz..stopMHz]`.
func (g *SimGate) SynthesizeScanPass(startMHz, stopMHz, stepMHz int, live bool) (domain.RHScanPass, error) {
	g.mu.Lock()
	if g.radio != FPVGateRadioC5 {
		g.mu.Unlock()
		return domain.RHScanPass{}, fmt.Errorf("C5 receiver not online")
	}
	start, stop, step := ClampV1ScanGrid(startMHz, stopMHz, stepMHz, g.minMHz, g.maxMHz)
	sweepFn := g.sweepFn
	nodes := g.nodes
	nc := g.nodeCount
	g.mu.Unlock()

	bins := (stop-start)/step + 1
	vals := make([]float32, bins)
	for i := 0; i < bins; i++ {
		f := uint16(start + i*step)
		var v uint8 = 22
		if sweepFn != nil {
			v = sweepFn(f)
		} else {
			best := 22.0
			for s := 0; s < nc; s++ {
				nf := nodes[s].Frequency
				if nf == 0 {
					continue
				}
				df := (float64(f) - float64(nf)) / 8.0
				lvl := 22.0 + 140.0*math.Exp(-0.5*df*df)
				if lvl > best {
					best = lvl
				}
			}
			if best > 248 {
				best = 248
			}
			v = uint8(math.Round(best))
		}
		vals[i] = float32(v)
	}
	return domain.RHScanPass{
		Seq:    1,
		Start:  start,
		Stop:   stop,
		Step:   step,
		PassMs: 420,
		Live:   live,
		Values: vals,
	}, nil
}

func (g *SimGate) handleV1WebSocket(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	sub := &wsSubscriber{
		ch:       make(chan string, 128),
		rssiHz:   30,
		sampleHz: 0,
		events: map[string]bool{
			"rssi":  true,
			"enter": true,
			"exit":  true,
			"pass":  true,
			"race":  true,
			"slot":  true,
		},
	}

	g.mu.Lock()
	nowGate := g.gateNowUsLocked()
	g.touchLeaseLocked(nowGate)
	hello := g.buildV1HelloLocked()
	g.wsSubs[sub] = struct{}{}
	g.mu.Unlock()

	defer func() {
		g.mu.Lock()
		delete(g.wsSubs, sub)
		g.mu.Unlock()
	}()

	helloRaw, _ := json.Marshal(hello)
	if err := conn.Write(r.Context(), websocket.MessageText, helloRaw); err != nil {
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Outbound writer goroutine
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case msg, ok := <-sub.ch:
				if !ok {
					cancel()
					return
				}
				if wErr := conn.Write(ctx, websocket.MessageText, []byte(msg)); wErr != nil {
					cancel()
					return
				}
			}
		}
	}()

	enqueue := func(payload any) {
		b, mErr := json.Marshal(payload)
		if mErr != nil {
			return
		}
		select {
		case sub.ch <- string(b):
		case <-ctx.Done():
		}
	}

	for {
		_, raw, rErr := conn.Read(ctx)
		if rErr != nil {
			return
		}
		var cmd struct {
			Cmd       string             `json:"cmd"`
			Op        string             `json:"op"`
			ID        int64              `json:"id"`
			T         *int64             `json:"t"`
			ClientTs  *int64             `json:"clientTs"`
			Events    []string           `json:"events"`
			RSSIHz    *int               `json:"rssiHz"`
			SampleHz  *int               `json:"sampleHz"`
			BatchSize *int               `json:"batchSize"`
			Since     int64              `json:"since"`
			Nodes     []v1WSSetNodeEntry `json:"nodes"`
			Gain      *int               `json:"gain"`
			Persist   bool               `json:"persist"`
			On        *bool              `json:"on"`
			State     string             `json:"state"`
			Mode      string             `json:"mode"`
			StartMHz  int                `json:"startMhz"`
			StopMHz   int                `json:"stopMhz"`
			StepMHz   int                `json:"stepMhz"`
		}
		if json.Unmarshal(raw, &cmd) != nil {
			continue
		}
		op := cmd.Cmd
		if op == "" {
			op = cmd.Op
		}

		switch op {
		case "ping":
			g.mu.Lock()
			nowUs := g.gateNowUsLocked()
			g.touchLeaseLocked(nowUs)
			bootID := g.bootID
			latestSeq := g.latestPassSeq
			g.mu.Unlock()

			tVal := cmd.T
			if tVal == nil {
				tVal = cmd.ClientTs
			}
			enqueue(v1PongMessage{
				Type:          "pong",
				ID:            cmd.ID,
				T:             tVal,
				ClientTs:      tVal,
				Us:            &nowUs,
				GateUs:        &nowUs,
				BootID:        bootID,
				LatestPassSeq: latestSeq,
			})

		case "subscribe":
			g.mu.Lock()
			if len(cmd.Events) > 0 {
				evMap := make(map[string]bool, len(cmd.Events))
				for _, e := range cmd.Events {
					evMap[e] = true
				}
				sub.events = evMap
			}
			if cmd.RSSIHz != nil {
				sub.rssiHz = *cmd.RSSIHz
			}
			if cmd.SampleHz != nil {
				sub.sampleHz = *cmd.SampleHz
			}
			if cmd.BatchSize != nil {
				sub.batchSize = *cmd.BatchSize
			}
			g.mu.Unlock()
			enqueue(map[string]any{
				"type":     "subscribe",
				"id":       cmd.ID,
				"ok":       true,
				"status":   200,
				"rssiHz":   sub.rssiHz,
				"sampleHz": sub.sampleHz,
			})

		case "replay":
			g.mu.Lock()
			var toSend []v1PassMessage
			truncated := false
			if len(g.passHistory) > 0 && cmd.Since > 0 && cmd.Since < g.passHistory[0].Seq-1 {
				truncated = true
			}
			for _, p := range g.passHistory {
				if p.Seq > cmd.Since {
					toSend = append(toSend, p)
				}
			}
			latest := g.latestPassSeq
			g.mu.Unlock()

			for _, p := range toSend {
				enqueue(p)
			}
			enqueue(map[string]any{
				"type":      "replayEnd",
				"id":        cmd.ID,
				"latestSeq": latest,
				"truncated": truncated,
			})

		case "rssi_replay":
			g.mu.Lock()
			var rows []simRssiReplayRow
			truncated := false
			if len(g.rssiHistory) > 0 && cmd.Since > 0 && cmd.Since < g.rssiHistory[0].seq-1 {
				truncated = true
			}
			for _, rRow := range g.rssiHistory {
				if rRow.seq > cmd.Since {
					rows = append(rows, rRow)
				}
			}
			latest := g.latestRssiSeq
			bootID := g.bootID
			g.mu.Unlock()

			if len(rows) > 0 {
				first := rows[0]
				offsets := make([]int64, len(rows))
				masks := make([]uint8, len(rows))
				samples := make([][]uint16, len(rows))
				for i, rRow := range rows {
					offsets[i] = rRow.gateUs - first.gateUs
					masks[i] = rRow.enabledMask
					samples[i] = append([]uint16(nil), rRow.samples...)
				}
				enqueue(v1RssiBatchMessage{
					Type:        "rssiBatch",
					Seq:         first.seq,
					SeqStep:     1,
					BootID:      bootID,
					GateUs:      first.gateUs,
					DtUs:        20_000,
					OffsetUs:    offsets,
					EnabledMask: masks,
					Samples:     samples,
					Truncated:   truncated,
					Replay:      true,
				})
			}
			enqueue(map[string]any{
				"type":      "rssiReplayEnd",
				"id":        cmd.ID,
				"latestSeq": latest,
				"truncated": truncated,
			})

		case "set_nodes":
			g.mu.Lock()
			for idx, nd := range cmd.Nodes {
				slot := nd.Slot
				if slot == 0 && idx > 0 {
					slot = idx
				}
				if slot < 0 || slot >= g.nodeCount {
					continue
				}
				n := &g.nodes[slot]
				if !nd.Enabled || nd.FrequencyMHz == 0 {
					n.Frequency = 0
				} else if nd.FrequencyMHz >= g.minMHz && nd.FrequencyMHz <= g.maxMHz {
					n.Frequency = nd.FrequencyMHz
				}
				if nd.Enter > 0 {
					n.Enter = nd.Enter
				}
				if nd.Exit > 0 && nd.Exit < n.Enter {
					n.Exit = nd.Exit
				}
			}
			if cmd.Gain != nil && *cmd.Gain >= 0 && *cmd.Gain <= 89 {
				g.gain = *cmd.Gain
			}
			g.mu.Unlock()
			enqueue(map[string]any{"type": "set_nodes", "id": cmd.ID, "ok": true, "status": 200})

		case "identify":
			on := true
			if cmd.On != nil {
				on = *cmd.On
			}
			g.mu.Lock()
			g.identifying = on
			if on {
				g.identifyCount++
			}
			effRaw, _ := json.Marshal(map[string]any{
				"type": "effect",
				"cue":  "identify",
				"on":   on,
			})
			g.broadcastV1EventLocked("effect", string(effRaw))
			g.mu.Unlock()
			enqueue(map[string]any{"type": "identify", "id": cmd.ID, "ok": true, "status": 200, "on": on})

		case "race_state", "lap_fx":
			enqueue(map[string]any{"type": op, "id": cmd.ID, "ok": true, "status": 200})

		case "scan":
			mode := strings.ToLower(strings.TrimSpace(cmd.Mode))
			if mode == "" {
				mode = "once"
			}
			if mode == "stop" {
				g.mu.Lock()
				sub.scanLive = false
				g.mu.Unlock()
				enqueue(map[string]any{"type": "scan", "id": cmd.ID, "ok": true, "status": 200, "mode": "stop"})
				continue
			}
			g.mu.Lock()
			if g.radio != FPVGateRadioC5 {
				g.mu.Unlock()
				enqueue(map[string]any{"type": "scan", "id": cmd.ID, "ok": false, "status": 503, "error": "C5 not online"})
				continue
			}
			if g.mirrorRunning {
				g.mu.Unlock()
				enqueue(map[string]any{"type": "scan", "id": cmd.ID, "ok": false, "status": 409, "error": "race running"})
				continue
			}
			start := cmd.StartMHz
			stop := cmd.StopMHz
			step := cmd.StepMHz
			if start == 0 {
				start = int(DefaultC5MinMHz)
			}
			if stop == 0 {
				stop = int(DefaultC5MaxMHz)
			}
			if step == 0 {
				step = 5
			}
			if start < int(DefaultC5MinMHz) {
				start = int(DefaultC5MinMHz)
			}
			if stop > int(DefaultC5MaxMHz) {
				stop = int(DefaultC5MaxMHz)
			}
			if step < 1 || step > 50 || stop <= start || ((stop-start)/step+1) > MaxV1SpectrumBins {
				g.mu.Unlock()
				enqueue(map[string]any{"type": "scan", "id": cmd.ID, "ok": false, "status": 400, "error": "invalid scan range or bin count > 160"})
				continue
			}
			bins := (stop-start)/step + 1
			sub.scanLive = mode == "live"
			sub.scanStart = start
			sub.scanStop = stop
			sub.scanStep = step
			g.mu.Unlock()

			enqueue(map[string]any{
				"type":     "scan",
				"id":       cmd.ID,
				"ok":       true,
				"status":   200,
				"mode":     mode,
				"startMhz": start,
				"stopMhz":  stop,
				"stepMhz":  step,
				"bins":     bins,
			})

			pass, sErr := g.SynthesizeScanPass(start, stop, step, mode == "live")
			if sErr == nil {
				u8Vals := make([]uint8, len(pass.Values))
				for i, fv := range pass.Values {
					u8Vals[i] = uint8(math.Round(float64(fv)))
				}
				enqueue(v1ScanMessage{
					Type:     "scan",
					StartMHz: pass.Start,
					StopMHz:  pass.Stop,
					StepMHz:  pass.Step,
					PassMs:   pass.PassMs,
					Values:   u8Vals,
				})
			}
		}
	}
}

func (g *SimGate) applyV1SlotWriteLocked(entry v1SlotWriteEntry) error {
	if entry.Slot < 0 || entry.Slot >= g.nodeCount {
		return fmt.Errorf("invalid slot %d", entry.Slot)
	}
	if entry.Enter <= entry.Exit {
		return fmt.Errorf("slot %d enter (%d) must be greater than exit (%d)", entry.Slot, entry.Enter, entry.Exit)
	}
	if len(entry.Name) > 20 {
		return fmt.Errorf("slot %d name exceeds 20 UTF-8 bytes", entry.Slot)
	}
	return nil
}

func (g *SimGate) commitV1SlotWriteLocked(entry v1SlotWriteEntry) {
	n := &g.nodes[entry.Slot]
	if entry.FrequencyMHz == 0 {
		if g.radio == FPVGateRadioC5 {
			n.Frequency = 0
		}
	} else if entry.FrequencyMHz >= g.minMHz && entry.FrequencyMHz <= g.maxMHz {
		n.Frequency = entry.FrequencyMHz
	} else if g.radio == FPVGateRadioC5 {
		n.Frequency = 0
	}
	n.Enter = entry.Enter
	n.Exit = entry.Exit
	if entry.Name != "" {
		n.Name = entry.Name
	}
	if entry.Phonetic != "" {
		n.Phonetic = entry.Phonetic
	}
	if entry.Color != "" {
		n.Color = entry.Color
	}
	n.Racing = entry.Racing
	gainCopy := g.gain
	persisted := false
	ev := V1SlotInfo{
		Slot:         entry.Slot,
		FrequencyMHz: n.Frequency,
		Enabled:      n.Frequency > 0,
		Enter:        n.Enter,
		Exit:         n.Exit,
		Name:         n.Name,
		Phonetic:     n.Phonetic,
		Color:        n.Color,
		Racing:       n.Racing && n.Frequency > 0,
		Inside:       n.Inside,
		Gain:         &gainCopy,
		Persisted:    &persisted,
	}
	raw, _ := json.Marshal(map[string]any{
		"type":         "slot",
		"slot":         ev.Slot,
		"frequencyMhz": ev.FrequencyMHz,
		"enabled":      ev.Enabled,
		"enter":        ev.Enter,
		"exit":         ev.Exit,
		"name":         ev.Name,
		"phonetic":     ev.Phonetic,
		"color":        ev.Color,
		"racing":       ev.Racing,
		"inside":       ev.Inside,
		"gain":         gainCopy,
		"persisted":    false,
	})
	g.broadcastV1EventLocked("slot", string(raw))
}

// ServeHTTP implements FPVGate S3 / C5MK AIO's v1.9.1 (`/api/v1/*`) and v1.9.0 (`/api/rh/*`, `/timer/*`) routes.
func (g *SimGate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		w.WriteHeader(http.StatusNoContent)
		return
	}

	g.mu.Lock()
	v1On := g.enableV1
	g.mu.Unlock()

	if v1On && strings.HasPrefix(r.URL.Path, "/api/v1/") {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/info":
			g.mu.Lock()
			resp := g.buildV1InfoLocked()
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
			return

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clock":
			g.mu.Lock()
			nowGate := g.gateNowUsLocked()
			g.touchLeaseLocked(nowGate)
			resp := v1ClockResponse{
				Us:            nowGate,
				BootID:        g.bootID,
				LatestPassSeq: g.latestPassSeq,
			}
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
			return

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/passes":
			var since int64
			if sStr := strings.TrimSpace(r.URL.Query().Get("since")); sStr != "" {
				parsed, err := strconv.ParseInt(sStr, 10, 64)
				if err != nil || parsed < 0 {
					http.Error(w, `{"error":"malformed since"}`, http.StatusBadRequest)
					return
				}
				since = parsed
			}
			g.mu.Lock()
			truncated := false
			if len(g.passHistory) > 0 && since > 0 && since < g.passHistory[0].Seq-1 {
				truncated = true
			}
			passes := make([]v1PassMessage, 0, len(g.passHistory))
			for _, p := range g.passHistory {
				if p.Seq > since {
					passes = append(passes, p)
				}
			}
			resp := v1PassesReplayResponse{
				LatestSeq: g.latestPassSeq,
				BootID:    g.bootID,
				Truncated: truncated,
				Passes:    passes,
			}
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(resp)
			return

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/slots":
			var batch v1SlotsBatchRequest
			if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&batch); err != nil {
				http.Error(w, `{"error":"invalid json"}`, http.StatusBadRequest)
				return
			}
			g.mu.Lock()
			if len(batch.Slots) == 0 && batch.Gain == nil {
				g.mu.Unlock()
				http.Error(w, `{"error":"empty slots batch"}`, http.StatusBadRequest)
				return
			}
			if batch.Gain != nil && (*batch.Gain < 0 || *batch.Gain > 89) {
				g.mu.Unlock()
				http.Error(w, `{"error":"invalid gain"}`, http.StatusBadRequest)
				return
			}
			seenSlot := make(map[int]bool, len(batch.Slots))
			for _, entry := range batch.Slots {
				if seenSlot[entry.Slot] {
					g.mu.Unlock()
					http.Error(w, `{"error":"duplicate slot in batch"}`, http.StatusBadRequest)
					return
				}
				seenSlot[entry.Slot] = true
				if err := g.applyV1SlotWriteLocked(entry); err != nil {
					g.mu.Unlock()
					http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusBadRequest)
					return
				}
			}
			if batch.Gain != nil {
				g.gain = *batch.Gain
			}
			for _, entry := range batch.Slots {
				g.commitV1SlotWriteLocked(entry)
			}
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
			return

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/passes/test":
			var req struct {
				Slot *int `json:"slot"`
				Peak int  `json:"peak"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 1024)).Decode(&req); err != nil || req.Slot == nil {
				http.Error(w, `{"error":"invalid test pass body"}`, http.StatusBadRequest)
				return
			}
			slotIdx := *req.Slot
			g.mu.Lock()
			nc := g.nodeCount
			g.mu.Unlock()
			if slotIdx < 0 || slotIdx >= nc || req.Peak <= 0 || req.Peak > 255 {
				http.Error(w, `{"error":"invalid slot or peak"}`, http.StatusBadRequest)
				return
			}
			rawPeak := uint16(req.Peak) * 4
			if rawPeak > 1023 {
				rawPeak = 1023
			}
			g.EmitPass(slotIdx, 0, rawPeak)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
			return

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/race/start":
			g.mu.Lock()
			g.mirrorRunning = true
			g.mirroredStarts++
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"OK"}`)
			return

		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/race/stop":
			g.mu.Lock()
			g.mirrorRunning = false
			g.mirroredStops++
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"OK"}`)
			return

		case r.Method == http.MethodPost && (r.URL.Path == "/api/v1/race/clear" || r.URL.Path == "/api/v1/race/countdown"):
			g.mu.Lock()
			if r.URL.Path == "/api/v1/race/clear" {
				g.mirroredClears++
			}
			g.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"OK"}`)
			return

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/ws":
			g.handleV1WebSocket(w, r)
			return

		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/events":
			if !strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
				http.NotFound(w, r)
				return
			}
			sub := &sseSubscriber{ch: make(chan string, 64), isV1: true}
			g.mu.Lock()
			g.touchLeaseLocked(g.gateNowUsLocked())
			hello := g.buildV1HelloLocked()
			g.subs[sub] = struct{}{}
			g.mu.Unlock()
			defer func() {
				g.mu.Lock()
				delete(g.subs, sub)
				g.mu.Unlock()
			}()

			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			helloBytes, _ := json.Marshal(hello)
			_, _ = fmt.Fprintf(w, "event: hello\ndata: %s\n\n", string(helloBytes))
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			for {
				select {
				case <-r.Context().Done():
					return
				case frame, ok := <-sub.ch:
					if !ok {
						return
					}
					if _, err := io.WriteString(w, frame); err != nil {
						return
					}
					if fl, ok := w.(http.Flusher); ok {
						fl.Flush()
					}
				}
			}
		}
	}

	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/api/rh/info":
		g.mu.Lock()
		nodes := make([]rhInfoNode, g.nodeCount)
		for i := 0; i < g.nodeCount; i++ {
			nodes[i] = rhInfoNode{
				Frequency: g.nodes[i].Frequency,
				Enter:     g.nodes[i].Enter,
				Exit:      g.nodes[i].Exit,
				Name:      g.nodes[i].Name,
			}
		}
		resp := InfoResponse{
			API:     2,
			Version: g.firmwareVersion,
			Board:   g.board,
			Radio:   g.radio,
			RSSIMax: 255,
			RawMax:  g.rawMax,
			MinMHz:  g.minMHz,
			MaxMHz:  g.maxMHz,
			Nodes:   nodes,
			Us:      g.gateNowUsLocked(),
		}
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)

	case r.Method == http.MethodGet && r.URL.Path == "/api/rh/clock":
		g.mu.Lock()
		nowGate := g.gateNowUsLocked()
		g.touchLeaseLocked(nowGate)
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"us":%d}`, nowGate)

	case r.Method == http.MethodPost && r.URL.Path == "/api/rh/node":
		var req rhNodeRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, 2048)).Decode(&req); err != nil {
			http.Error(w, `{"error":"invalid json"}`, http.StatusBadRequest)
			return
		}
		g.mu.Lock()
		if req.Node < 0 || req.Node >= g.nodeCount {
			g.mu.Unlock()
			http.Error(w, `{"error":"no such node"}`, http.StatusBadRequest)
			return
		}
		n := &g.nodes[req.Node]
		if req.Frequency != nil {
			f := *req.Frequency
			if g.radio == FPVGateRadioC5 {
				if f == 0 {
					n.Frequency = 0
				} else if f >= g.minMHz && f <= g.maxMHz {
					n.Frequency = f
				} else {
					n.Frequency = 0
				}
			} else if f >= g.minMHz && f <= g.maxMHz {
				n.Frequency = f
			}
		}
		if req.Enter != nil {
			n.Enter = *req.Enter
		}
		if req.Exit != nil {
			n.Exit = *req.Exit
		}
		out := rhNodeResponse{
			Node:      req.Node,
			Frequency: n.Frequency,
			Enter:     n.Enter,
			Exit:      n.Exit,
		}
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)

	case r.Method == http.MethodPost && r.URL.Path == "/api/rh/testPass":
		qNode := r.URL.Query().Get("node")
		if qNode == "" {
			_ = r.ParseForm()
			qNode = r.FormValue("node")
		}
		nodeIdx, err := strconv.Atoi(qNode)
		if err != nil {
			nodeIdx = -1
		}
		g.mu.Lock()
		nc := g.nodeCount
		nowGate := g.gateNowUsLocked()
		linked := g.isLinkedLocked(nowGate)
		var enter uint8
		if nodeIdx >= 0 && nodeIdx < nc {
			enter = g.nodes[nodeIdx].Enter
		}
		g.mu.Unlock()
		if nodeIdx < 0 || nodeIdx >= nc {
			http.Error(w, `{"error":"no such node"}`, http.StatusBadRequest)
			return
		}
		if !linked {
			http.Error(w, `{"error":"RotorHazard plugin not connected"}`, http.StatusConflict)
			return
		}
		rawPeak := uint16(enter)*4 + 64
		if rawPeak > 1023 {
			rawPeak = 1023
		}
		g.EmitPass(nodeIdx, 0, rawPeak)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"OK"}`)

	case r.Method == http.MethodGet && (r.URL.Path == "/api/rh/events" || r.URL.Path == "/events"):
		if !strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
			http.NotFound(w, r)
			return
		}
		sub := &sseSubscriber{ch: make(chan string, 64)}
		g.mu.Lock()
		g.subs[sub] = struct{}{}
		g.mu.Unlock()
		defer func() {
			g.mu.Lock()
			delete(g.subs, sub)
			g.mu.Unlock()
		}()

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}

		for {
			select {
			case <-r.Context().Done():
				return
			case frame, ok := <-sub.ch:
				if !ok {
					return
				}
				if _, err := io.WriteString(w, frame); err != nil {
					return
				}
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
			}
		}

	case r.Method == http.MethodPost && r.URL.Path == "/timer/start":
		g.mu.Lock()
		g.mirrorRunning = true
		g.mirroredStarts++
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"OK"}`)

	case r.Method == http.MethodPost && r.URL.Path == "/timer/stop":
		g.mu.Lock()
		g.mirrorRunning = false
		g.mirroredStops++
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"OK"}`)

	case r.Method == http.MethodPost && (r.URL.Path == "/timer/clearLaps" || r.URL.Path == "/timer/countdown"):
		g.mu.Lock()
		if r.URL.Path == "/timer/clearLaps" {
			g.mirroredClears++
		}
		g.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"OK"}`)

	default:
		http.NotFound(w, r)
	}
}

// RoundTripper returns an in-memory `http.RoundTripper` (supporting long-lived streaming SSE responses
// with zero OS TCP sockets so it works identically in native Go and Browser WASM).
func (g *SimGate) RoundTripper() http.RoundTripper {
	return simHandlerRoundTripper{handler: g}
}

type simHandlerRoundTripper struct {
	handler http.Handler
}

type pipeResponseWriter struct {
	header    http.Header
	pw        *io.PipeWriter
	readyCh   chan int
	wroteOnce sync.Once
	code      int
}

func (w *pipeResponseWriter) Header() http.Header { return w.header }

func (w *pipeResponseWriter) WriteHeader(statusCode int) {
	w.wroteOnce.Do(func() {
		w.code = statusCode
		w.readyCh <- statusCode
	})
}

func (w *pipeResponseWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.pw.Write(p)
}

func (w *pipeResponseWriter) Flush() {}

func (rt simHandlerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	pr, pw := io.Pipe()
	rw := &pipeResponseWriter{
		header:  make(http.Header),
		pw:      pw,
		readyCh: make(chan int, 1),
	}

	reqCopy := req.Clone(req.Context())
	go func() {
		defer func() {
			rw.WriteHeader(http.StatusOK)
			_ = pw.Close()
		}()
		rt.handler.ServeHTTP(rw, reqCopy)
	}()

	// Close pipe reader if caller cancels request context while waiting or streaming.
	go func() {
		<-req.Context().Done()
		_ = pr.CloseWithError(req.Context().Err())
	}()

	select {
	case <-req.Context().Done():
		_ = pr.CloseWithError(req.Context().Err())
		return nil, req.Context().Err()
	case code := <-rw.readyCh:
		hdrCopy := make(http.Header, len(rw.header))
		for k, vv := range rw.header {
			hdrCopy[k] = append([]string(nil), vv...)
		}
		return &http.Response{
			Status:        fmt.Sprintf("%d %s", code, http.StatusText(code)),
			StatusCode:    code,
			Proto:         "HTTP/1.1",
			ProtoMajor:    1,
			ProtoMinor:    1,
			Header:        hdrCopy,
			Body:          pr,
			ContentLength: -1,
			Request:       req,
		}, nil
	}
}
