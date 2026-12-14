package mcp

import (
	"context"
	"math"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"slaprf/internal/domain"
)

const defaultEventRingCap = 500

// LiveResourceURIs mapped to AsyncAPI channels.
const (
	ResLiveOverview = "slaprf://live/overview"
	ResLivePractice = "slaprf://live/practice"
	ResLiveRace     = "slaprf://live/race"
	ResLiveEvents   = "slaprf://live/events"
	ResLiveHardware = "slaprf://live/hardware"
	ResRecentLogs   = "slaprf://logs/recent"
	ResOpenAPISpec  = "slaprf://specs/openapi"
	ResOpenAPIIndex = "slaprf://specs/openapi-index"
	ResAsyncAPISpec = "slaprf://specs/asyncapi"
)

// StreamEventRecord represents one discrete AsyncAPI event stored in the MCP ring buffer.
type StreamEventRecord struct {
	Seq       uint64 `json:"seq"`
	Timestamp string `json:"timestamp"`
	Workspace string `json:"workspace"` // "real" | "sim" | "hardware"
	Channel   string `json:"channel"`   // "/v1/ws/stream" | "/v1/ws/slaprf/usb" | "/v1/ws/slaprf/bluetooth"
	Type      string `json:"type"`      // "crossing" | "filtered" | "lap" | "race" | "practice" | "config" | "hardware"
	Summary   string `json:"summary,omitempty"`
	Payload   any    `json:"payload"`
}

type eventWaiter struct {
	ch     chan StreamEventRecord
	filter func(StreamEventRecord) bool
}

type telemetryCollector struct {
	wantSim bool
	timerID uint8 // 0 = all timers
	mu      sync.Mutex
	frames  []domain.TimerTelemetryFrame
}

// EventBroker bridges SlapRF's AsyncAPI WebSocket streams (`/v1/ws/stream` and
// `/v1/ws/slaprf/{usb,bluetooth}`) into MCP resource update notifications, a bounded
// cursor-addressable ring buffer (`events_poll`), condition-waiters (`events_wait`),
// and on-demand 50 Hz RF telemetry window aggregators (`telemetry_sample_rf`).
type EventBroker struct {
	notifyResource func(uri string)

	mu         sync.RWMutex
	ring       []StreamEventRecord
	ringCap    int
	ringPos    int
	ringLen    int
	nextSeq    uint64
	waiters    map[int]*eventWaiter
	nextWaitID int

	activeSamplers atomic.Int32
	samplerMu      sync.RWMutex
	samplers       map[int]*telemetryCollector
	nextSamplerID  int

	closed   bool
	stopOnce sync.Once
}

func newEventBroker(notifyResource func(uri string)) *EventBroker {
	return &EventBroker{
		notifyResource: notifyResource,
		ring:           make([]StreamEventRecord, defaultEventRingCap),
		ringCap:        defaultEventRingCap,
		waiters:        make(map[int]*eventWaiter),
		samplers:       make(map[int]*telemetryCollector),
	}
}

func (b *EventBroker) close() {
	b.stopOnce.Do(func() {
		b.mu.Lock()
		b.closed = true
		for id, w := range b.waiters {
			delete(b.waiters, id)
			close(w.ch)
		}
		b.mu.Unlock()
	})
}

// PublishEngineEvent records a discrete `/v1/ws/stream` event (`crossing`, `filtered`, `lap`,
// `config`, `race`, `practice`), wakes matching `events_wait` callers, and notifies subscribed
// MCP resource clients.
func (b *EventBroker) PublishEngineEvent(isSim bool, eventType string, summary string, payload any) {
	if b == nil {
		return
	}
	ws := "real"
	if isSim {
		ws = "sim"
	}
	rec := StreamEventRecord{
		Timestamp: time.Now().Format("2006-01-02T15:04:05.000Z07:00"),
		Workspace: ws,
		Channel:   "/v1/ws/stream",
		Type:      eventType,
		Summary:   summary,
		Payload:   payload,
	}
	b.appendAndBroadcast(rec)

	if b.notifyResource != nil {
		b.notifyResource(ResLiveEvents)
		switch eventType {
		case "practice":
			b.notifyResource(ResLivePractice)
			b.notifyResource(ResLiveOverview)
		case "race":
			b.notifyResource(ResLiveRace)
			b.notifyResource(ResLiveOverview)
		case "config":
			b.notifyResource(ResLiveOverview)
		case "lap":
			b.notifyResource(ResLivePractice)
			b.notifyResource(ResLiveRace)
		}
	}
}

// NotifyLiveRace pushes debounced resource notifications for `slaprf://live/race` without
// appending repetitive 10 Hz countdown ticks into the 500-event discrete ring buffer.
func (b *EventBroker) NotifyLiveRace() {
	if b != nil && b.notifyResource != nil {
		b.notifyResource(ResLiveRace)
	}
}

// PublishHardwareEvent records a non-high-rate `/v1/ws/slaprf/{usb,bluetooth}` hardware transition
// (`pool_state`, `status`, `config`, `scan`, `bootlog`, `error`). High-frequency `live`/`hub_live`
// frames are intentionally excluded from the discrete ring buffer and sampled via `telemetry_sample_rf`.
func (b *EventBroker) PublishHardwareEvent(transport string, evType string, summary string, payload any) {
	switch evType {
	case "live", "hub_live":
		return
	}
	ch := "/v1/ws/slaprf/" + strings.ToLower(strings.TrimSpace(transport))
	rec := StreamEventRecord{
		Timestamp: time.Now().Format("2006-01-02T15:04:05.000Z07:00"),
		Workspace: "hardware",
		Channel:   ch,
		Type:      "hardware",
		Summary:   summary,
		Payload:   payload,
	}
	b.appendAndBroadcast(rec)
	if b.notifyResource != nil {
		b.notifyResource(ResLiveHardware)
		if evType == "pool_state" || evType == "status" {
			b.notifyResource(ResLiveOverview)
		}
	}
}

// PublishTelemetryFrame forwards a 50 Hz RSSI telemetry sample to any active `telemetry_sample_rf`
// collector. When no collector is running, this returns in a single atomic load with zero allocations.
func (b *EventBroker) PublishTelemetryFrame(isSim bool, frame domain.TimerTelemetryFrame) {
	if b == nil || b.activeSamplers.Load() <= 0 {
		return
	}
	b.samplerMu.RLock()
	defer b.samplerMu.RUnlock()
	for _, col := range b.samplers {
		if col.wantSim != isSim {
			continue
		}
		if col.timerID != 0 && col.timerID != frame.TimerID {
			continue
		}
		col.mu.Lock()
		if len(col.frames) < 10000 {
			col.frames = append(col.frames, frame)
		}
		col.mu.Unlock()
	}
}

func (b *EventBroker) appendAndBroadcast(rec StreamEventRecord) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.nextSeq++
	rec.Seq = b.nextSeq
	if b.ringLen < b.ringCap {
		idx := (b.ringPos + b.ringLen) % b.ringCap
		b.ring[idx] = rec
		b.ringLen++
	} else {
		b.ring[b.ringPos] = rec
		b.ringPos = (b.ringPos + 1) % b.ringCap
	}

	var matched []*eventWaiter
	for _, w := range b.waiters {
		if w.filter == nil || w.filter(rec) {
			matched = append(matched, w)
		}
	}
	b.mu.Unlock()

	for _, w := range matched {
		select {
		case w.ch <- rec:
		default:
		}
	}
}

// Poll returns buffered events with `Seq > sinceSeq` (up to `limit` items) and the latest `cursorSeq`.
func (b *EventBroker) Poll(sinceSeq uint64, limit int, filter func(StreamEventRecord) bool) ([]StreamEventRecord, uint64) {
	if limit <= 0 || limit > b.ringCap {
		limit = 100
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	cursor := b.nextSeq
	out := make([]StreamEventRecord, 0, 16)
	for i := 0; i < b.ringLen; i++ {
		rec := b.ring[(b.ringPos+i)%b.ringCap]
		if rec.Seq <= sinceSeq {
			continue
		}
		if filter != nil && !filter(rec) {
			continue
		}
		out = append(out, rec)
	}
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out, cursor
}

// Wait blocks until `stopCount` matching events arrive, `ctx` is cancelled, or `timeout` elapses.
func (b *EventBroker) Wait(ctx context.Context, timeout time.Duration, stopCount int, filter func(StreamEventRecord) bool) ([]StreamEventRecord, uint64, bool) {
	if stopCount <= 0 {
		stopCount = 1
	}
	if stopCount > 100 {
		stopCount = 100
	}
	w := &eventWaiter{
		ch:     make(chan StreamEventRecord, 128),
		filter: filter,
	}
	b.mu.Lock()
	if b.closed {
		cur := b.nextSeq
		b.mu.Unlock()
		return []StreamEventRecord{}, cur, true
	}
	b.nextWaitID++
	id := b.nextWaitID
	b.waiters[id] = w
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.waiters, id)
		b.mu.Unlock()
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()

	collected := make([]StreamEventRecord, 0, stopCount)
	timedOut := false
	for len(collected) < stopCount {
		select {
		case <-ctx.Done():
			timedOut = true
			b.mu.RLock()
			cur := b.nextSeq
			b.mu.RUnlock()
			return collected, cur, timedOut
		case <-timer.C:
			timedOut = true
			b.mu.RLock()
			cur := b.nextSeq
			b.mu.RUnlock()
			return collected, cur, timedOut
		case ev, ok := <-w.ch:
			if !ok {
				b.mu.RLock()
				cur := b.nextSeq
				b.mu.RUnlock()
				return collected, cur, true
			}
			collected = append(collected, ev)
		}
	}
	b.mu.RLock()
	cur := b.nextSeq
	b.mu.RUnlock()
	return collected, cur, false
}

// TimerRFSummary aggregates 50 Hz RSSI samples for one timer over a sampling window.
type TimerRFSummary struct {
	TimerID       uint8              `json:"timerId"`
	SampleCount   int                `json:"sampleCount"`
	SamplesPerSec float64            `json:"samplesPerSec"`
	BatteryMv     uint16             `json:"batteryMv"`
	NoiseFloorDbm float64            `json:"noiseFloorDbm"`
	Channels      []ChannelRFSummary `json:"channels"`
}

// ChannelRFSummary summarizes RSSI dBm distribution on one active pilot slot channel.
type ChannelRFSummary struct {
	SlotIndex int     `json:"slotIndex"`
	MinDbm    float64 `json:"minDbm"`
	MedianDbm float64 `json:"medianDbm"`
	MaxDbm    float64 `json:"maxDbm"`
}

// SampleRF collects 50 Hz telemetry frames for `duration` and computes per-timer, per-channel dBm statistics.
func (b *EventBroker) SampleRF(ctx context.Context, isSim bool, timerID uint8, duration time.Duration) []TimerRFSummary {
	col := &telemetryCollector{
		wantSim: isSim,
		timerID: timerID,
	}
	b.samplerMu.Lock()
	b.nextSamplerID++
	id := b.nextSamplerID
	b.samplers[id] = col
	b.activeSamplers.Add(1)
	b.samplerMu.Unlock()

	defer func() {
		b.samplerMu.Lock()
		delete(b.samplers, id)
		b.activeSamplers.Add(-1)
		b.samplerMu.Unlock()
	}()

	start := time.Now()
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
	elapsedSec := time.Since(start).Seconds()
	if elapsedSec <= 0 {
		elapsedSec = 0.001
	}

	col.mu.Lock()
	frames := col.frames
	col.mu.Unlock()

	byTimer := make(map[uint8][]domain.TimerTelemetryFrame)
	for _, f := range frames {
		byTimer[f.TimerID] = append(byTimer[f.TimerID], f)
	}

	var timerIDs []int
	for tid := range byTimer {
		timerIDs = append(timerIDs, int(tid))
	}
	sort.Ints(timerIDs)

	out := make([]TimerRFSummary, 0, len(timerIDs))
	for _, tidInt := range timerIDs {
		tid := uint8(tidInt)
		tFrames := byTimer[tid]
		if len(tFrames) == 0 {
			continue
		}
		last := tFrames[len(tFrames)-1]
		var chSummaries []ChannelRFSummary
		for ch := 0; ch < domain.MaxPilotPoolSize; ch++ {
			vals := make([]float64, 0, len(tFrames))
			for _, f := range tFrames {
				if f.RSSI[ch] < 0 && f.RSSI[ch] > -120 {
					vals = append(vals, float64(f.RSSI[ch]))
				}
			}
			if len(vals) == 0 {
				continue
			}
			sort.Float64s(vals)
			chSummaries = append(chSummaries, ChannelRFSummary{
				SlotIndex: ch + 1,
				MinDbm:    round1(vals[0]),
				MedianDbm: round1(vals[len(vals)/2]),
				MaxDbm:    round1(vals[len(vals)-1]),
			})
		}
		out = append(out, TimerRFSummary{
			TimerID:       tid,
			SampleCount:   len(tFrames),
			SamplesPerSec: round1(float64(len(tFrames)) / elapsedSec),
			BatteryMv:     last.BatteryMv,
			NoiseFloorDbm: round1(float64(last.NoiseFloorDbm)),
			Channels:      chSummaries,
		})
	}
	return out
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}
