package ingest

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"slaprf/internal/applog"
	"slaprf/internal/domain"
	"slaprf/internal/firmware"
	"slaprf/internal/tracker"
)

const (
	FrameMagic0        byte = 0xC5
	FrameMagicHello    byte = 0x5A // 36-byte timer announcement (fingerprint, name, sweep rate)
	FrameMagicChannels byte = 0x5E // 19-byte active pilot channel table (0 = disabled slot)
	FrameMagicWindow   byte = 0x60 // Variable-length 0.5 dB sliding-window recorder frame
	FrameMagicSingle   byte = 0x61 // 16-byte 0.5 dB single-sample frame
	FrameMagicGains    byte = 0x62 // Variable-length 5.8 GHz LNA/VGA gain table (default + per-FP overrides)

	SingleFrameLen    int = 16
	HelloFrameLen     int = 36
	ChannelsFrameLen  int = 19 // magic0, magic1, 8 x uint16 LE freqs, crc8
	GainsHeaderLen    int = 4  // magic0, magic1, defaultGain, overrideCount
	MaxGainOverrides  int = 8
	windowHeaderLen   int = 7  // magic0, magic1, slot, sample_count, battery_mv (2), noise_floor
	SlidingWindowSize int = 4  // Firmware window; frames may carry up to MaxWindowSamples
	MaxWindowSamples  int = firmware.MaxWindowSamples
	RawSampleBytes    int = 1 + domain.MaxPilotSlots // 1-byte seq_num + 8 x int8 rssi_dbm = 9 bytes

	// WindowFrameLen is the size of a default 4-sample window frame (kept for reference).
	WindowFrameLen int = windowHeaderLen + SlidingWindowSize*RawSampleBytes + 1

	SampleIntervalUs uint64 = 1_000_000 / firmware.SweepHz // Firmware sweep interval (a Hello's sweep_hz overrides it)
)

// WindowFrameLenFor returns the byte length of a window frame carrying `samples` sweeps.
func WindowFrameLenFor(samples int) int {
	return windowHeaderLen + samples*RawSampleBytes + 1
}

// slotInfo is what the decoder learned about a Hub TDMA slot from its Hello frame.
type slotInfo struct {
	fingerprint uint32
	fpHex       string
	label       string
	timerID     uint8  // Stable app-side timer ID (engine)
	intervalUs  uint64 // Sweep interval reported in this timer's Hello
}

type helloInfo struct {
	fingerprint uint32
	fpHex       string
	isHub       bool
	sweepHz     uint8
	label       string
}

// HubFrameDecoder decodes binary Hub frames (2.4 GHz sliding-window recorder frames, Hellos)
// forwarded over USB serial by the Hub dongle and reconstructs a gapless telemetry stream per
// timer. Outbound frames (the active channel table) are handed to the sender registered with
// SetOutboundSender, which writes them back to the Hub over the same USB link.
//
// Frames identify a timer by the short slot number the Hub assigned at join time; Hello frames
// map each slot to the board's stable fingerprint, which the engine maps to the app's timer ID.
// Frames from a slot that hasn't announced itself yet are dropped (the Hub replays cached HELLOs
// on connect and repeats every HELLO every 2 s), so no anonymous placeholder timers appear.
type HubFrameDecoder struct {
	mu          sync.Mutex
	engine      *tracker.Engine
	appLog      *applog.Logger
	isSim       bool
	outFn       func([]byte)
	lastChanHex string
	lastGainHex string
	slots       map[uint8]slotInfo
	lastHello   map[uint8]helloInfo
	seenSeq     map[uint8]uint8  // timerID -> last ingested 8-bit sample seq_num
	hasSeq      map[uint8]bool   // timerID -> true once at least one sample has been ingested
	lastTs      map[uint8]uint64 // timerID -> last reconstructed sample TimestampUs
	lastArrival map[uint8]uint64 // timerID -> arrival time (nowUs) of its last telemetry frame
	timelines   map[uint8]*tsTracker

	// Band survey (Network page "Measure all Raceband"): every timer sweeps R1..R8 instead of the
	// pilots' channels. Its readings don't match the pilot slots, so the timing engine gets no
	// signal (-127 dBm) while it runs. It ends when the lease runs out or a race heat starts.
	survey        bool
	surveyUntil   time.Time
	surveyCheckAt time.Time
}

// RacebandMHz is the 8-channel Raceband table swept during a band survey.
var RacebandMHz = [domain.MaxPilotSlots]uint16{5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917}

// SurveyLease is how long a band survey runs without being renewed by the Network page.
const SurveyLease = 15 * time.Second

// ErrSurveyRaceActive is returned when a band survey is requested during a live race heat.
var ErrSurveyRaceActive = errors.New("a race heat is running: the band survey would stop lap timing")

// SetSurvey starts (or renews) or stops a band survey.
func (r *HubFrameDecoder) SetSurvey(on bool) error {
	if on && r.engine != nil && r.engine.IsLiveRaceHeatActive() {
		return ErrSurveyRaceActive
	}
	r.mu.Lock()
	was := r.survey
	r.survey = on
	if on {
		r.surveyUntil = time.Now().Add(SurveyLease)
	}
	r.mu.Unlock()
	if on && !was {
		r.sendChannelsToHub(RacebandMHz, true)
	} else if !on && was {
		r.pushActiveChannelsToHub()
	}
	return nil
}

// SurveyActive reports whether a band survey is running.
func (r *HubFrameDecoder) SurveyActive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.survey
}

// checkSurveyExpiry ends the survey (at most every 250 ms) once its lease ran out or a race heat
// started, so timing always falls back to the pilots' channels.
func (r *HubFrameDecoder) checkSurveyExpiry() {
	now := time.Now()
	r.mu.Lock()
	if !r.survey || now.Before(r.surveyCheckAt) {
		r.mu.Unlock()
		return
	}
	r.surveyCheckAt = now.Add(250 * time.Millisecond)
	expired := now.After(r.surveyUntil)
	r.mu.Unlock()
	if expired || (r.engine != nil && r.engine.IsLiveRaceHeatActive()) {
		_ = r.SetSurvey(false)
	}
}

// NewHubFrameDecoder creates a Hub frame decoder feeding `engine`.
func NewHubFrameDecoder(engine *tracker.Engine) *HubFrameDecoder {
	r := &HubFrameDecoder{
		engine:      engine,
		slots:       make(map[uint8]slotInfo),
		lastHello:   make(map[uint8]helloInfo),
		seenSeq:     make(map[uint8]uint8),
		hasSeq:      make(map[uint8]bool),
		lastTs:      make(map[uint8]uint64),
		lastArrival: make(map[uint8]uint64),
		timelines:   make(map[uint8]*tsTracker),
	}
	if engine != nil {
		engine.Subscribe(r)
	}
	return r
}

// SetLogger attaches an optional structured application logger for slot registration and timeline diagnostics.
func (r *HubFrameDecoder) SetLogger(lg *applog.Logger) {
	r.mu.Lock()
	r.appLog = lg
	r.mu.Unlock()
}

// SetSimContext marks this decoder as belonging to the built-in simulator so all emitted log lines
// carry the `[SIM][HubRx]` prefix instead of `[HubRx]`.
func (r *HubFrameDecoder) SetSimContext(isSim bool) {
	r.mu.Lock()
	r.isSim = isSim
	r.mu.Unlock()
}

func (r *HubFrameDecoder) logTagLocked() string {
	if r.isSim {
		return "[SIM][HubRx]"
	}
	return "[HubRx]"
}

// Reset clears cached Hub TDMA slot-to-fingerprint bindings and sequence watermarks so a fresh
// stream of HELLO frames re-anchors telemetry cleanly after a timing-hardware mode switch or reconnect.
func (r *HubFrameDecoder) Reset() {
	r.mu.Lock()
	lg := r.appLog
	tag := r.logTagLocked()
	r.slots = make(map[uint8]slotInfo)
	r.lastHello = make(map[uint8]helloInfo)
	r.seenSeq = make(map[uint8]uint8)
	r.hasSeq = make(map[uint8]bool)
	r.lastTs = make(map[uint8]uint64)
	r.lastArrival = make(map[uint8]uint64)
	r.timelines = make(map[uint8]*tsTracker)
	r.lastChanHex = ""
	r.lastGainHex = ""
	r.mu.Unlock()
	lg.Debugf("%s Decoder state reset", tag)
}

// ClearSlotBindings drops cached `TDMA slot -> Engine timerID` bindings and sequence/timeline
// watermarks while keeping `lastHello` board identities intact, so an already-connected Hub stream
// immediately re-registers all live timers with fresh Engine IDs after a storage reset or import.
func (r *HubFrameDecoder) ClearSlotBindings() {
	r.mu.Lock()
	lg := r.appLog
	tag := r.logTagLocked()
	r.slots = make(map[uint8]slotInfo)
	r.seenSeq = make(map[uint8]uint8)
	r.hasSeq = make(map[uint8]bool)
	r.lastTs = make(map[uint8]uint64)
	r.lastArrival = make(map[uint8]uint64)
	r.timelines = make(map[uint8]*tsTracker)
	r.lastChanHex = ""
	r.lastGainHex = ""
	r.mu.Unlock()
	lg.Debugf("%s Cleared TDMA slot-to-timerID bindings", tag)
}

// OnTelemetryFrame implements tracker.EventSubscriber.
func (r *HubFrameDecoder) OnTelemetryFrame(domain.TimerTelemetryFrame) {}

// OnGateCrossing implements tracker.EventSubscriber.
func (r *HubFrameDecoder) OnGateCrossing(domain.GateCrossingEvent) {}

// OnDetectionFiltered implements tracker.EventSubscriber.
func (r *HubFrameDecoder) OnDetectionFiltered(domain.FilteredDetection) {}

// OnLapCompleted implements tracker.EventSubscriber.
func (r *HubFrameDecoder) OnLapCompleted(domain.LapRecord, []domain.PilotTrackSummary) {}

// OnConfigUpdated pushes the active pilot channel table and 5.8 GHz sensitivity gains to the Hub
// Timer whenever pilots, gates, or timing rules change.
func (r *HubFrameDecoder) OnConfigUpdated(pilots []domain.PilotSlot, _ []domain.TrackGate) {
	if r.SurveyActive() {
		return // Sent when the survey ends
	}
	r.pushActiveGainsToHub(false)
	freqs, _ := tracker.ComputeActivePilotChannels(pilots)
	r.sendChannelsToHub(freqs)
}

func (r *HubFrameDecoder) pushActiveChannelsToHub() {
	if r.engine == nil {
		return
	}
	r.pushActiveGainsToHub(true)
	if r.SurveyActive() {
		r.sendChannelsToHub(RacebandMHz, true)
		return
	}
	freqs, _ := r.engine.ActivePilotChannels()
	r.sendChannelsToHub(freqs, true)
}

// PushActiveChannels immediately pushes the current active pilot channel table (and any non-default
// 5.8 GHz sensitivity gains) to the Hub.
func (r *HubFrameDecoder) PushActiveChannels() {
	r.pushActiveChannelsToHub()
}

// PushActiveGains immediately pushes the current 5.8 GHz sensitivity gain table to the Hub.
func (r *HubFrameDecoder) PushActiveGains() {
	r.pushActiveGainsToHub(true)
}

// DesiredGains returns the resolved 5.8 GHz default gain index (18..58) and sorted per-fingerprint
// gain overrides for the active track.
func (r *HubFrameDecoder) DesiredGains() (uint8, []TimerGainOverride) {
	if r.engine == nil {
		return domain.DefaultRfGainIndex, nil
	}
	defGain, fpMap := r.engine.DesiredTimerGains()
	if len(fpMap) == 0 {
		return defGain, nil
	}
	overrides := make([]TimerGainOverride, 0, len(fpMap))
	for fp, g := range fpMap {
		overrides = append(overrides, TimerGainOverride{Fingerprint: fp, Gain: g})
	}
	sort.Slice(overrides, func(i, j int) bool {
		return overrides[i].Fingerprint < overrides[j].Fingerprint
	})
	if len(overrides) > MaxGainOverrides {
		overrides = overrides[:MaxGainOverrides]
	}
	return defGain, overrides
}

func (r *HubFrameDecoder) pushActiveGainsToHub(force bool) {
	if r.engine == nil {
		return
	}
	defGain, overrides := r.DesiredGains()
	isDefault := defGain == domain.DefaultRfGainIndex && len(overrides) == 0
	pkt := EncodeGainsFrame(defGain, overrides)
	hexStr := strings.ToUpper(hex.EncodeToString(pkt))

	r.mu.Lock()
	if isDefault && r.lastGainHex == "" {
		r.mu.Unlock()
		return
	}
	if !force && r.lastGainHex == hexStr {
		r.mu.Unlock()
		return
	}
	r.lastGainHex = hexStr
	outFn := r.outFn
	lg := r.appLog
	tag := r.logTagLocked()
	r.mu.Unlock()

	lg.Debugf("%s Pushing 5.8 GHz gain table to Hub: default=%d overrides=%d", tag, defGain, len(overrides))
	if outFn != nil {
		outFn(pkt)
	}
}

// DesiredChannels returns the 8-slot 5.8 GHz frequency table (MHz, or 0 for disabled slots) and
// expected active slot bitmask (`chanMask`, bit i = 1 iff slot i has a valid 5.8 GHz frequency)
// that connected Hub timers should currently be sweeping.
func (r *HubFrameDecoder) DesiredChannels() ([domain.MaxPilotSlots]uint16, uint8) {
	var freqs [domain.MaxPilotSlots]uint16
	if r.SurveyActive() {
		freqs = RacebandMHz
	} else if r.engine != nil {
		freqs, _ = r.engine.ActivePilotChannels()
	}
	var mask uint8
	for i := 0; i < domain.MaxPilotSlots; i++ {
		if freqs[i] >= 5180 && freqs[i] <= 5945 {
			mask |= uint8(1 << i)
		}
	}
	return freqs, mask
}

// SetOutboundSender registers the callback that delivers outbound Hub frames (the browser WASM
// bridge writes them to the Hub over USB serial).
func (r *HubFrameDecoder) SetOutboundSender(fn func([]byte)) {
	r.mu.Lock()
	r.outFn = fn
	r.mu.Unlock()
}

func (r *HubFrameDecoder) sendChannelsToHub(freqs [domain.MaxPilotSlots]uint16, force ...bool) {
	pkt := EncodeChannelsFrame(freqs)
	hexStr := strings.ToUpper(hex.EncodeToString(pkt))
	forced := len(force) > 0 && force[0]

	r.mu.Lock()
	if !forced && r.lastChanHex == hexStr {
		r.mu.Unlock()
		return
	}
	r.lastChanHex = hexStr
	outFn := r.outFn
	lg := r.appLog
	tag := r.logTagLocked()
	survey := r.survey
	r.mu.Unlock()

	lg.Debugf("%s Pushing 5.8 GHz channel table to Hub: freqs=%v MHz survey=%v", tag, freqs, survey)
	if outFn != nil {
		outFn(pkt)
	}
}

// IngestPacket handles one binary Hub packet: Hello frames register the timer, telemetry frames are
// decoded, deduplicated, and forwarded in chronological order to the timing engine.
func (r *HubFrameDecoder) IngestPacket(raw []byte, nowUs uint64) int {
	r.checkSurveyExpiry()
	if len(raw) >= 2 && raw[0] == FrameMagic0 && raw[1] == FrameMagicHello {
		r.handleHello(raw)
		return 0
	}
	if len(raw) >= 4 && raw[0] == FrameMagic0 && (raw[1] == FrameMagicWindow || raw[1] == FrameMagicSingle) && validCRC8(raw) {
		slot := raw[2]
		if slot >= 1 && slot <= 7 && r.engine != nil {
			r.mu.Lock()
			cur, hasSlot := r.slots[slot]
			aliveInEngine := hasSlot && r.engine.HasDetectedTimerFingerprint(cur.timerID, cur.fpHex)
			hello, hasHello := r.lastHello[slot]
			r.mu.Unlock()
			if !aliveInEngine && hasHello {
				if !hello.isHub {
					r.engine.ClearDeletedSpokeFingerprint(hello.fpHex)
				}
				r.registerHello(slot, hello)
			}
		}
	}
	frames := r.DecodePacket(raw, nowUs)
	for _, f := range frames {
		r.engine.IngestTelemetryFrame(f)
	}
	return len(frames)
}

// handleHello maps a Hub slot to the board's stable timer ID.
//
//	[0] 0xC5 [1] 0x5A [2] slot [3] role [4..7] fingerprint (LE) [8] reserved (0)
//	[9] sweep_hz [10..33] timer_label (24) [34] reserved [35] crc8
func (r *HubFrameDecoder) handleHello(raw []byte) {
	if len(raw) < HelloFrameLen || !validCRC8(raw[:HelloFrameLen]) {
		return
	}
	slot := raw[2]
	fp := binary.LittleEndian.Uint32(raw[4:8])
	// Ignore synthetic Hub placeholder HELLOs (0x53504B00 | slot, "S1".."S6"); wait for the Spoke's real JOIN.
	if slot == 0 || fp == 0 || (fp&0xFFFFFF00) == 0x53504B00 {
		return
	}
	label := strings.TrimSpace(cString(raw[10:34]))
	isHub := raw[3] == firmware.RoleHubTimer
	fpHex := fmt.Sprintf("%08X", fp)
	r.applyHello(slot, helloInfo{
		fingerprint: fp,
		fpHex:       fpHex,
		isHub:       isHub,
		sweepHz:     raw[9],
		label:       label,
	})
}

// BindSlotHello maps a Hub TDMA slot (1 = Hub, 2..7 = Spokes) to a board fingerprint learned from
// an authoritative Hub STATUS? report or SLAPRF02 readout. If the slot is already bound to the same
// board in the engine, this refreshes online status without resetting sequence/timeline state;
// otherwise it registers the slot immediately so incoming 0xC5 0x60 telemetry frames are decoded
// even if a binary 0xC5 0x5A HELLO frame was missed.
func (r *HubFrameDecoder) BindSlotHello(slot uint8, fpHex string, isHub bool, sweepHz uint8, label string) bool {
	if slot == 0 || slot > 7 {
		return false
	}
	fpHex = strings.ToUpper(strings.TrimSpace(fpHex))
	if len(fpHex) != 8 {
		return false
	}
	parsed, err := strconv.ParseUint(fpHex, 16, 32)
	if err != nil {
		return false
	}
	fp := uint32(parsed)
	if fp == 0 || (fp&0xFFFFFF00) == 0x53504B00 {
		return false
	}
	return r.applyHello(slot, helloInfo{
		fingerprint: fp,
		fpHex:       fmt.Sprintf("%08X", fp),
		isHub:       isHub,
		sweepHz:     sweepHz,
		label:       strings.TrimSpace(label),
	})
}

func (r *HubFrameDecoder) applyHello(slot uint8, hello helloInfo) bool {
	r.mu.Lock()
	r.lastHello[slot] = hello
	if !hello.isHub && r.engine != nil && r.engine.IsDeletedSpokeFingerprint(hello.fpHex) {
		delete(r.slots, slot)
		r.mu.Unlock()
		return false
	}
	wantInterval := SampleIntervalUs
	if hz := hello.sweepHz; hz > 0 {
		wantInterval = 1_000_000 / uint64(hz)
	}
	if cur, ok := r.slots[slot]; ok && cur.fingerprint == hello.fingerprint && cur.intervalUs == wantInterval && strings.TrimSpace(cur.label) == hello.label && (r.engine == nil || r.engine.HasDetectedTimerFingerprint(cur.timerID, hello.fpHex)) {
		r.mu.Unlock()
		if r.engine != nil {
			r.engine.MarkTimerSeen(cur.timerID) // Keeps the collector Hub (HELLO-only) online
		}
		return false // Already registered
	}
	r.mu.Unlock()

	r.registerHello(slot, hello)
	return true
}

func (r *HubFrameDecoder) registerHello(slot uint8, hello helloInfo) {
	if r.engine == nil {
		return
	}
	timerID, err := r.engine.RegisterTimerHello(hello.fpHex, hello.isHub, hello.label)
	if err != nil || timerID == 0 {
		return
	}
	r.engine.MarkTimerSeen(timerID)
	interval := SampleIntervalUs
	if hz := hello.sweepHz; hz > 0 {
		interval = 1_000_000 / uint64(hz)
	}
	r.mu.Lock()
	for otherSlot, prev := range r.slots {
		if otherSlot != slot && (prev.fingerprint == hello.fingerprint || prev.timerID == timerID) {
			delete(r.slots, otherSlot)
		}
	}
	for otherSlot, prevHello := range r.lastHello {
		if otherSlot != slot && prevHello.fingerprint == hello.fingerprint {
			delete(r.lastHello, otherSlot)
		}
	}
	r.slots[slot] = slotInfo{
		fingerprint: hello.fingerprint,
		fpHex:       hello.fpHex,
		label:       hello.label,
		timerID:     timerID,
		intervalUs:  interval,
	}
	delete(r.hasSeq, timerID)
	delete(r.lastTs, timerID)
	delete(r.lastArrival, timerID)
	delete(r.timelines, timerID)
	lg := r.appLog
	tag := r.logTagLocked()
	r.mu.Unlock()
	lg.Infof("%s Bound tdma=%d -> timerID=%d fp=%s isHub=%v intervalUs=%d label=%q", tag, slot, timerID, hello.fpHex, hello.isHub, interval, hello.label)
	r.pushActiveChannelsToHub()
}

// resolveSlotLocked returns the stable timer ID and sweep interval for a Hub slot, or ok=false if
// that slot hasn't sent a HELLO yet (or its timer was deleted / reassigned to a different board).
func (r *HubFrameDecoder) resolveSlotLocked(slot uint8) (uint8, uint64, bool) {
	if info, ok := r.slots[slot]; ok {
		if r.engine != nil && !r.engine.HasDetectedTimerFingerprint(info.timerID, info.fpHex) {
			delete(r.slots, slot)
			return 0, 0, false
		}
		return info.timerID, info.intervalUs, true
	}
	return 0, 0, false
}

const (
	// maxSeqRunSamples bounds the sequence gap still bridged by the seq-predicted timeline
	// (640 ms at 100 Hz, 1.28 s at 50 Hz); longer gaps re-seed from the arrival time.
	maxSeqRunSamples = 64
	// staleSeqSamples: after this many sample intervals without a frame from a timer, its 8-bit
	// sequence number may have wrapped half-way (128), so dedupe/timeline state is reset instead of
	// silently dropping fresh samples as "old" (1 s at 100 Hz, 2 s at 50 Hz).
	staleSeqSamples = 100
	// lateToleranceUs: minimum lateness before re-seeding from arrival (1 s at >=100 Hz; scaled up to
	// staleSeqSamples*intervalUs at lower sweep rates such as 50 Hz BLE Hubs so buffered frames drain
	// on their true capture grid instead of re-seeding early).
	lateToleranceUs = 1_000_000
	// earlyToleranceUs: how far ahead of arrival a prediction may drift before re-seeding.
	earlyToleranceUs = 120_000
	// clockResetThresholdUs: backward jump in arrival time indicating the engine/sim clock restarted.
	clockResetThresholdUs = 5_000_000
	// latencyWindowUs: the timeline is advanced by the smallest lateness seen over each window
	// (the true offset: clock drift / sweep-rate mismatch), never by burst latency.
	latencyWindowUs = 1_000_000
)

// tsTracker is the per-timer state of the lower-envelope timestamp reconstruction.
type tsTracker struct {
	winStartUs uint64 // arrival time the current latency window started
	minLateUs  uint64 // smallest (arrival - predicted) seen in the window
	pendingUs  uint64 // correction still to spread over the next samples
}

func (r *HubFrameDecoder) trackerLocked(timerID uint8, nowUs uint64) *tsTracker {
	tr := r.timelines[timerID]
	if tr == nil {
		tr = &tsTracker{winStartUs: nowUs, minLateUs: ^uint64(0)}
		r.timelines[timerID] = tr
	}
	return tr
}

// expireStaleSeqLocked forgets a timer's sequence/timeline state when it has been silent long enough
// for its 8-bit sequence counter to wrap past the dedupe window. `lastTs` is preserved unless the
// arrival clock restarted from zero so re-seeded samples never step backward in time.
func (r *HubFrameDecoder) expireStaleSeqLocked(timerID uint8, intervalUs, nowUs uint64) {
	if last, ok := r.lastArrival[timerID]; ok {
		if last > clockResetThresholdUs && nowUs+clockResetThresholdUs < last {
			delete(r.hasSeq, timerID)
			delete(r.lastTs, timerID)
			delete(r.timelines, timerID)
		} else if nowUs > last && nowUs-last > staleSeqSamples*intervalUs {
			r.appLog.Debugf("%s Resetting stale sequence timeline for timerID=%d after %d us silence", r.logTagLocked(), timerID, nowUs-last)
			delete(r.hasSeq, timerID)
			delete(r.timelines, timerID)
		}
	}
	r.lastArrival[timerID] = nowUs
}

func clampMonotonicSampleTs(last uint64, hasLast bool, ts, rawTs, minStepUs uint64) uint64 {
	if !hasLast || (last > clockResetThresholdUs && rawTs+clockResetThresholdUs < last) {
		return ts
	}
	if minStepUs == 0 {
		minStepUs = 1
	}
	if ts < last+minStepUs {
		return last + minStepUs
	}
	return ts
}

// sampleTimestampLocked reconstructs a sample's capture time from its frame's arrival time
// (`nowUs`, minus `age` sweeps for older samples in the window) and its sequence number.
//
// Arrival time = capture time + latency, and latency is never negative, so the timeline follows
// the lower envelope of arrivals: consecutive samples are spaced exactly `seqDelta × interval`
// (no bunching or stretching when frames arrive in bursts — 4-sample windows every 20 ms, a whole
// USB read at once, a stalled main thread), a sample arriving *earlier* than predicted pulls the
// timeline back toward its arrival (staying strictly monotonic), and the smallest lateness seen
// over each second is spread forward over the following samples (clock drift, sweep-rate mismatch).
func (r *HubFrameDecoder) sampleTimestampLocked(timerID uint8, hadPrev bool, seqDelta uint8, age int, intervalUs, nowUs uint64) uint64 {
	ageUs := uint64(age) * intervalUs
	rawTs := nowUs
	if nowUs > ageUs {
		rawTs = nowUs - ageUs
	}
	minResetStepUs := intervalUs / 8
	if minResetStepUs == 0 {
		minResetStepUs = 1
	}
	last, hasLast := r.lastTs[timerID]
	if hasLast && last > clockResetThresholdUs && rawTs+clockResetThresholdUs < last {
		delete(r.timelines, timerID)
		return rawTs
	}
	if !hasLast || !hadPrev || seqDelta < 1 || int(seqDelta) > maxSeqRunSamples {
		delete(r.timelines, timerID)
		return clampMonotonicSampleTs(last, hasLast, rawTs, rawTs, minResetStepUs)
	}
	tr := r.trackerLocked(timerID, nowUs)
	predicted := last + uint64(seqDelta)*intervalUs
	if rawTs < predicted {
		early := predicted - rawTs
		if early > earlyToleranceUs {
			delete(r.timelines, timerID)
			return clampMonotonicSampleTs(last, hasLast, rawTs, rawTs, minResetStepUs)
		}
		tr.pendingUs = 0
		tr.minLateUs = 0
		return clampMonotonicSampleTs(last, hasLast, rawTs, rawTs, intervalUs/2)
	}
	late := rawTs - predicted
	maxLateUs := uint64(lateToleranceUs)
	if staleWinUs := staleSeqSamples * intervalUs; staleWinUs > maxLateUs {
		maxLateUs = staleWinUs
	}
	if late > maxLateUs {
		delete(r.timelines, timerID)
		return clampMonotonicSampleTs(last, hasLast, rawTs, rawTs, minResetStepUs)
	}
	if late < tr.minLateUs {
		tr.minLateUs = late
	}
	if nowUs >= tr.winStartUs+latencyWindowUs {
		tr.pendingUs = tr.minLateUs
		tr.minLateUs = ^uint64(0)
		tr.winStartUs = nowUs
	}
	ts := predicted
	if tr.pendingUs > 0 {
		step := tr.pendingUs
		if maxStep := intervalUs / 10; step > maxStep {
			step = maxStep
		}
		ts += step
		tr.pendingUs -= step
	}
	return clampMonotonicSampleTs(last, hasLast, ts, rawTs, 1)
}

// DecodePacket parses a binary packet and returns only the newly recovered frames in
// chronological order. Corrupted packets (CRC8 mismatch) or duplicate overlap samples are ignored.
func (r *HubFrameDecoder) DecodePacket(raw []byte, nowUs uint64) []domain.TimerTelemetryFrame {
	if len(raw) < SingleFrameLen || raw[0] != FrameMagic0 {
		return nil
	}

	var slotToPilot [domain.MaxPilotSlots]int
	for ch := 0; ch < domain.MaxPilotSlots; ch++ {
		slotToPilot[ch] = ch
	}
	if r.engine != nil {
		_, slotToPilot = r.engine.ActivePilotChannels()
	}

	switch raw[1] {
	case FrameMagicWindow:
		slot := raw[2]
		sampleCount := int(raw[3])
		if slot == 0 || sampleCount <= 0 || sampleCount > MaxWindowSamples {
			return nil
		}
		frameLen := WindowFrameLenFor(sampleCount)
		if len(raw) < frameLen || !validCRC8(raw[:frameLen]) {
			return nil
		}
		battMv := binary.LittleEndian.Uint16(raw[4:6])
		noiseFloor := float32(int8(raw[6]))

		r.mu.Lock()
		defer r.mu.Unlock()
		timerID, intervalUs, known := r.resolveSlotLocked(slot)
		if !known {
			return nil
		}
		r.expireStaleSeqLocked(timerID, intervalUs, nowUs)
		survey := r.survey

		out := make([]domain.TimerTelemetryFrame, 0, sampleCount)
		for idx := 0; idx < sampleCount; idx++ {
			off := windowHeaderLen + idx*RawSampleBytes
			seq := raw[off]
			prevSeq := r.seenSeq[timerID]
			hadPrev := r.hasSeq[timerID]
			if hadPrev && !isNewerSeq(seq, prevSeq) {
				continue // Already received in an earlier overlapping burst
			}
			r.seenSeq[timerID] = seq
			r.hasSeq[timerID] = true

			var rssi [domain.MaxPilotPoolSize]float32
			for ch := 0; ch < domain.MaxPilotSlots; ch++ {
				val := DecodeHalfDbm(raw[off+1+ch])
				rssi[ch] = val
				if pIdx := slotToPilot[ch]; pIdx >= 0 && pIdx < domain.MaxPilotPoolSize {
					rssi[pIdx] = val
				}
			}
			if survey {
				silenceRSSI(&rssi)
			}
			sampleTs := r.sampleTimestampLocked(timerID, hadPrev, seq-prevSeq, sampleCount-1-idx, intervalUs, nowUs)
			r.lastTs[timerID] = sampleTs
			out = append(out, domain.TimerTelemetryFrame{
				TimerID:       timerID,
				SeqNum:        uint32(seq),
				TimestampUs:   sampleTs,
				RSSI:          rssi,
				BatteryMv:     battMv,
				NoiseFloorDbm: noiseFloor,
			})
		}
		return out

	case FrameMagicSingle:
		if !validCRC8(raw[:SingleFrameLen]) {
			return nil
		}
		slot := raw[2]
		seq := raw[3]
		if slot == 0 {
			return nil
		}
		battMv := binary.LittleEndian.Uint16(raw[4:6])
		noiseFloor := float32(int8(raw[6]))

		r.mu.Lock()
		timerID, intervalUs, known := r.resolveSlotLocked(slot)
		if !known {
			r.mu.Unlock()
			return nil
		}
		r.expireStaleSeqLocked(timerID, intervalUs, nowUs)
		prevSeq := r.seenSeq[timerID]
		hadPrev := r.hasSeq[timerID]
		if hadPrev && !isNewerSeq(seq, prevSeq) {
			r.mu.Unlock()
			return nil
		}
		r.seenSeq[timerID] = seq
		r.hasSeq[timerID] = true
		sampleTs := r.sampleTimestampLocked(timerID, hadPrev, seq-prevSeq, 0, intervalUs, nowUs)
		r.lastTs[timerID] = sampleTs
		survey := r.survey
		r.mu.Unlock()

		var rssi [domain.MaxPilotPoolSize]float32
		for ch := 0; ch < domain.MaxPilotSlots; ch++ {
			val := DecodeHalfDbm(raw[7+ch])
			rssi[ch] = val
			if pIdx := slotToPilot[ch]; pIdx >= 0 && pIdx < domain.MaxPilotPoolSize {
				rssi[pIdx] = val
			}
		}
		if survey {
			silenceRSSI(&rssi)
		}
		return []domain.TimerTelemetryFrame{{
			TimerID:       timerID,
			SeqNum:        uint32(seq),
			TimestampUs:   sampleTs,
			RSSI:          rssi,
			BatteryMv:     battMv,
			NoiseFloorDbm: noiseFloor,
		}}
	}
	return nil
}

// EncodeWindowFrame packs up to MaxWindowSamples consecutive sweeps (oldest -> newest) into a
// sliding-window frame matching `timer_window_frame_t` in `firmware/xiao_c5_timer/main.c`.
func EncodeWindowFrame(slot uint8, battMv uint16, noiseFloorDbm int8, samples []domain.TimerTelemetryFrame) []byte {
	count := len(samples)
	if count > MaxWindowSamples {
		samples = samples[count-MaxWindowSamples:]
		count = MaxWindowSamples
	}
	pkt := make([]byte, WindowFrameLenFor(count))
	pkt[0] = FrameMagic0
	pkt[1] = FrameMagicWindow
	pkt[2] = slot
	pkt[3] = uint8(count)
	binary.LittleEndian.PutUint16(pkt[4:6], battMv)
	pkt[6] = byte(noiseFloorDbm)
	for idx := 0; idx < count; idx++ {
		off := windowHeaderLen + idx*RawSampleBytes
		pkt[off] = uint8(samples[idx].SeqNum)
		for ch := 0; ch < domain.MaxPilotSlots; ch++ {
			pkt[off+1+ch] = EncodeHalfDbm(samples[idx].RSSI[ch])
		}
	}
	pkt[len(pkt)-1] = xorCRC(pkt[:len(pkt)-1])
	return pkt
}

// EncodeSingleFrame packs a single 0.5 dB sweep into a 16-byte `0xC5 0x61` frame matching
// `timer_single_frame_t` emitted by the BLE Hub firmware (`firmware/slaprf_*_ble/main/main.c`).
func EncodeSingleFrame(slot uint8, battMv uint16, noiseFloorDbm int8, sample domain.TimerTelemetryFrame) []byte {
	pkt := make([]byte, SingleFrameLen)
	pkt[0] = FrameMagic0
	pkt[1] = FrameMagicSingle
	pkt[2] = slot
	pkt[3] = uint8(sample.SeqNum)
	binary.LittleEndian.PutUint16(pkt[4:6], battMv)
	pkt[6] = byte(noiseFloorDbm)
	for ch := 0; ch < domain.MaxPilotSlots; ch++ {
		pkt[7+ch] = EncodeHalfDbm(sample.RSSI[ch])
	}
	pkt[SingleFrameLen-1] = xorCRC(pkt[:SingleFrameLen-1])
	return pkt
}

// EncodeHelloFrame builds the 36-byte announcement the Hub forwards when a timer joins.
func EncodeHelloFrame(slot uint8, role uint8, fingerprint uint32, sweepHz uint8, label string) []byte {
	pkt := make([]byte, HelloFrameLen)
	pkt[0] = FrameMagic0
	pkt[1] = FrameMagicHello
	pkt[2] = slot
	pkt[3] = role
	binary.LittleEndian.PutUint32(pkt[4:8], fingerprint)
	pkt[9] = sweepHz
	copy(pkt[10:34], []byte(label))
	pkt[HelloFrameLen-1] = xorCRC(pkt[:HelloFrameLen-1])
	return pkt
}

// DecodeHalfDbm converts a 0.5 dB sample byte (0 = disabled/-127.0 dBm, 1..255 = -127.0..0.0 dBm) to dBm.
func DecodeHalfDbm(code byte) float32 {
	if code == 0 {
		return -127.0
	}
	return -127.5 + 0.5*float32(code)
}

// EncodeHalfDbm converts a dBm reading into a 0.5 dB sample byte (0 = disabled <= -127.0 dBm).
func EncodeHalfDbm(dbm float32) byte {
	if dbm <= -127.0 {
		return 0
	}
	if dbm >= 0.0 {
		return 255
	}
	c := int((dbm+127.5)*2.0 + 0.5)
	if c < 1 {
		c = 1
	} else if c > 255 {
		c = 255
	}
	return byte(c)
}

// silenceRSSI replaces survey readings (Raceband, not the pilots' channels) with no signal.
func silenceRSSI(rssi *[domain.MaxPilotPoolSize]float32) {
	for i := range rssi {
		rssi[i] = -127
	}
}

// TimerGainOverride maps a 32-bit board fingerprint to an explicit 5.8 GHz LNA/VGA gain index.
type TimerGainOverride struct {
	Fingerprint uint32
	Gain        uint8
}

// EncodeGainsFrame builds the outbound 0xC5 0x62 gain table frame (`[0xC5, 0x62, defaultGain, count, (fp_u32_le, gain_u8)*count, crc8]`).
func EncodeGainsFrame(defaultGain uint8, overrides []TimerGainOverride) []byte {
	sorted := append([]TimerGainOverride(nil), overrides...)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].Fingerprint < sorted[j].Fingerprint
	})
	if len(sorted) > MaxGainOverrides {
		sorted = sorted[:MaxGainOverrides]
	}
	pkt := make([]byte, GainsHeaderLen+5*len(sorted)+1)
	pkt[0] = FrameMagic0
	pkt[1] = FrameMagicGains
	pkt[2] = defaultGain
	pkt[3] = uint8(len(sorted))
	for i, ov := range sorted {
		off := GainsHeaderLen + i*5
		binary.LittleEndian.PutUint32(pkt[off:off+4], ov.Fingerprint)
		pkt[off+4] = ov.Gain
	}
	pkt[len(pkt)-1] = xorCRC(pkt[:len(pkt)-1])
	return pkt
}

// DecodeGainsFrame parses a `0xC5 0x62` gain table frame.
func DecodeGainsFrame(pkt []byte) (uint8, []TimerGainOverride, bool) {
	if len(pkt) < GainsHeaderLen+1 || pkt[0] != FrameMagic0 || pkt[1] != FrameMagicGains {
		return 0, nil, false
	}
	count := int(pkt[3])
	if count > MaxGainOverrides || len(pkt) != GainsHeaderLen+5*count+1 || !validCRC8(pkt) {
		return 0, nil, false
	}
	var overrides []TimerGainOverride
	if count > 0 {
		overrides = make([]TimerGainOverride, count)
		for i := 0; i < count; i++ {
			off := GainsHeaderLen + i*5
			overrides[i] = TimerGainOverride{
				Fingerprint: binary.LittleEndian.Uint32(pkt[off : off+4]),
				Gain:        pkt[off+4],
			}
		}
	}
	return pkt[2], overrides, true
}

// EncodeChannelsFrame builds the 19-byte active pilot channel table frame (0xC5 0x5E) sent to
// the Hub Timer over USB serial so timers only sweep enabled pilot channels.
func EncodeChannelsFrame(freqs [domain.MaxPilotSlots]uint16) []byte {
	pkt := make([]byte, ChannelsFrameLen)
	pkt[0] = FrameMagic0
	pkt[1] = FrameMagicChannels
	for i := 0; i < domain.MaxPilotSlots; i++ {
		binary.LittleEndian.PutUint16(pkt[2+i*2:4+i*2], freqs[i])
	}
	pkt[ChannelsFrameLen-1] = xorCRC(pkt[:ChannelsFrameLen-1])
	return pkt
}

// isNewerSeq returns true if `candidate` is strictly newer than `last` in 8-bit modular arithmetic.
func isNewerSeq(candidate, last uint8) bool {
	diff := candidate - last
	return diff > 0 && diff < 128
}

func xorCRC(b []byte) byte {
	var crc byte
	for _, x := range b {
		crc ^= x
	}
	return crc
}

func validCRC8(frame []byte) bool {
	if len(frame) < 2 {
		return false
	}
	return xorCRC(frame[:len(frame)-1]) == frame[len(frame)-1]
}

func cString(b []byte) string {
	for i, c := range b {
		if c == 0 {
			return string(b[:i])
		}
	}
	return string(b)
}
