package fpvgate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"slaprf/internal/domain"
)

const (
	// defaultExperimentalV1 parks FPVGate v1.9.1+ Timing API v1 (`/api/v1/*`, `/api/v1/ws`,
	// and UDP 39491 discovery) off by default until FPVGate v1.9.1 is officially released.
	// Set `SLAPRF_FPVGATE_V1=1` in the environment to enable locally for pre-release testing.
	defaultExperimentalV1 = false

	DefaultV1SampleHz   = 50
	MaxV1SpectrumBins   = 160
	IdentifyDuration    = 15 * time.Second
	wsPingReplyTimeout  = 2 * time.Second
	wsCommandAckTimeout = 3 * time.Second
)

// ExperimentalV1Enabled reports whether FPVGate v1.9.1+ Timing API v1 & WebSocket support is enabled.
func ExperimentalV1Enabled() bool {
	v := strings.TrimSpace(strings.ToLower(os.Getenv("SLAPRF_FPVGATE_V1")))
	switch v {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return defaultExperimentalV1
	}
}

func (c *Client) isV1Allowed() bool {
	if c.cfg.EnableV1 != nil {
		return *c.cfg.EnableV1
	}
	return ExperimentalV1Enabled()
}

// V1RadioGain describes C5 receiver gain bounds in `GET /api/v1/info`.
type V1RadioGain struct {
	Value int `json:"value"`
	Min   int `json:"min"`
	Max   int `json:"max"`
}

// V1RadioFilter describes the active gate RSSI filter in `GET /api/v1/info`.
type V1RadioFilter struct {
	Kind     string `json:"kind"`
	MedianMs int    `json:"medianMs"`
}

// V1RadioInfo describes receiver hardware capabilities in `GET /api/v1/info`.
type V1RadioInfo struct {
	Type        string        `json:"type"`
	ID          int           `json:"id"`
	NodesMax    int           `json:"nodesMax"`
	RawMax      int           `json:"rawMax"`
	RSSIMax     int           `json:"rssiMax"`
	MaxRSSIHz   int           `json:"maxRssiHz"`
	MinMHz      uint16        `json:"minMhz"`
	MaxMHz      uint16        `json:"maxMhz"`
	ParkMHz     uint16        `json:"parkMhz"`
	Gain        V1RadioGain   `json:"gain"`
	Filter      V1RadioFilter `json:"filter"`
	MaxSampleHz int           `json:"maxSampleHz"`
}

// V1SlotInfo describes one 0-based receiver slot in `GET /api/v1/info` and `slot` stream events.
type V1SlotInfo struct {
	Slot         int    `json:"slot"`
	FrequencyMHz uint16 `json:"frequencyMhz"`
	Enabled      bool   `json:"enabled"`
	Enter        uint8  `json:"enter"`
	Exit         uint8  `json:"exit"`
	Name         string `json:"name,omitempty"`
	Phonetic     string `json:"phonetic,omitempty"`
	Color        string `json:"color,omitempty"`
	Racing       bool   `json:"racing"`
	Inside       bool   `json:"inside"`
	Gain         *int   `json:"gain,omitempty"`
	Persisted    *bool  `json:"persisted,omitempty"`
}

// V1RaceSummary describes gate-side race state in `GET /api/v1/info`.
type V1RaceSummary struct {
	State      string `json:"state"`
	EventMode  bool   `json:"eventMode"`
	GroupName  string `json:"groupName,omitempty"`
	ActiveStep any    `json:"activeStep,omitempty"`
}

// v1BootID accepts the firmware's hex string and the simulator's numeric
// representation. Keep connection status and discovery results numeric.
type v1BootID int64

func (id *v1BootID) UnmarshalJSON(data []byte) error {
	if len(data) > 0 && data[0] == '"' {
		var hex string
		if err := json.Unmarshal(data, &hex); err != nil {
			return err
		}
		if len(hex) != 8 {
			return fmt.Errorf("invalid FPVGate bootId %q: expected eight hex digits", hex)
		}
		value, err := strconv.ParseUint(hex, 16, 32)
		if err != nil {
			return fmt.Errorf("invalid FPVGate bootId: %w", err)
		}
		*id = v1BootID(value)
		return nil
	}
	return json.Unmarshal(data, (*int64)(id))
}

// V1InfoResponse represents the JSON payload returned by `GET /api/v1/info` (FPVGate v1.9.1+).
type V1InfoResponse struct {
	Us            int64         `json:"us"`
	BootID        v1BootID      `json:"bootId"`
	LatestPassSeq int64         `json:"latestPassSeq"`
	SchemaVersion int           `json:"schemaVersion"`
	GateID        string        `json:"gateId"`
	TimerID       string        `json:"timerId"`
	UID           string        `json:"uid"`
	GateName      string        `json:"gateName"`
	TimerName     string        `json:"timerName"`
	Hostname      string        `json:"hostname"`
	Version       string        `json:"version"`
	Board         string        `json:"board"`
	Capabilities  []string      `json:"capabilities"`
	Radio         V1RadioInfo   `json:"radio"`
	Slots         []V1SlotInfo  `json:"slots"`
	Race          V1RaceSummary `json:"race"`
}

type v1ClockResponse struct {
	Us            int64    `json:"us"`
	BootID        v1BootID `json:"bootId"`
	LatestPassSeq int64    `json:"latestPassSeq"`
}

type v1SlotWriteEntry struct {
	Slot         int    `json:"slot"`
	FrequencyMHz uint16 `json:"frequencyMhz"`
	Enter        uint8  `json:"enter"`
	Exit         uint8  `json:"exit"`
	Name         string `json:"name,omitempty"`
	Phonetic     string `json:"phonetic,omitempty"`
	Color        string `json:"color,omitempty"`
	Racing       bool   `json:"racing"`
}

type v1SlotsBatchRequest struct {
	Slots   []v1SlotWriteEntry `json:"slots"`
	Gain    *int               `json:"gain,omitempty"`
	Persist bool               `json:"persist"`
}

type v1WSSetNodeEntry struct {
	Slot         int    `json:"slot"`
	FrequencyMHz uint16 `json:"frequencyMhz"`
	Enabled      bool   `json:"enabled"`
	Enter        uint8  `json:"enter"`
	Exit         uint8  `json:"exit"`
	Name         string `json:"name,omitempty"`
	Phonetic     string `json:"phonetic,omitempty"`
	Color        string `json:"color,omitempty"`
	Racing       bool   `json:"racing"`
}

type v1PassesReplayResponse struct {
	LatestSeq int64           `json:"latestSeq"`
	BootID    v1BootID        `json:"bootId"`
	Truncated bool            `json:"truncated"`
	Passes    []v1PassMessage `json:"passes"`
}

type v1EnvelopeHeader struct {
	Type string `json:"type"`
	ID   int64  `json:"id,omitempty"`
}

type v1HelloMessage struct {
	Type          string   `json:"type"`
	Us            int64    `json:"us"`
	BootID        v1BootID `json:"bootId"`
	LatestPassSeq int64    `json:"latestPassSeq"`
	SchemaVersion int      `json:"schemaVersion"`
	GateID        string   `json:"gateId"`
	TimerID       string   `json:"timerId"`
	UID           string   `json:"uid"`
	GateName      string   `json:"gateName"`
	TimerName     string   `json:"timerName"`
	SampleHzMax   int      `json:"sampleHzMax"`
	Capabilities  []string `json:"capabilities"`
	DiscoveryPort int      `json:"discoveryPort"`
	NodesMax      int      `json:"nodesMax"`
	RawMax        int      `json:"rawMax"`
	RSSIHz        int      `json:"rssiHz"`
	MaxRSSIHz     int      `json:"maxRssiHz"`
}

type v1PongMessage struct {
	Type          string   `json:"type"`
	ID            int64    `json:"id,omitempty"`
	T             *int64   `json:"t,omitempty"`
	ClientTs      *int64   `json:"clientTs,omitempty"`
	Us            *int64   `json:"us,omitempty"`
	GateUs        *int64   `json:"gateUs,omitempty"`
	BootID        v1BootID `json:"bootId"`
	LatestPassSeq int64    `json:"latestPassSeq"`
}

type v1PassMessage struct {
	Type         string   `json:"type,omitempty"`
	BootID       v1BootID `json:"bootId,omitempty"`
	Seq          int64    `json:"seq,omitempty"`
	Slot         *int     `json:"slot,omitempty"`
	Node         *int     `json:"node,omitempty"`
	FrequencyMHz uint16   `json:"frequencyMhz,omitempty"`
	FreqMHz      uint16   `json:"freqMhz,omitempty"`
	Us           int64    `json:"us"`
	LevelUs      int64    `json:"levelUs,omitempty"`
	EnterUs      int64    `json:"enterUs,omitempty"`
	ExitUs       int64    `json:"exitUs,omitempty"`
	PeakUs       int64    `json:"peakUs,omitempty"`
	Peak         uint8    `json:"peak"`
	RawPeak      uint16   `json:"rawPeak,omitempty"`
	FloorRaw     uint16   `json:"floorRaw,omitempty"`
}

type v1RssiMessage struct {
	Type    string   `json:"type,omitempty"`
	Us      *int64   `json:"us,omitempty"`
	RSSI    []uint8  `json:"rssi"`
	Raw     []uint16 `json:"raw,omitempty"`
	PeakAge []uint32 `json:"peakAge,omitempty"`
	InMask  uint8    `json:"inMask"`
	In      uint8    `json:"in"`
}

type v1RssiBatchMessage struct {
	Type        string     `json:"type,omitempty"`
	Seq         int64      `json:"seq"`
	SeqStep     int        `json:"seqStep"`
	BootID      v1BootID   `json:"bootId"`
	GateUs      int64      `json:"gateUs"`
	DtUs        int64      `json:"dtUs"`
	OffsetUs    []int64    `json:"offsetUs,omitempty"`
	EnabledMask []uint8    `json:"enabledMask,omitempty"`
	Samples     [][]uint16 `json:"samples"`
	Truncated   bool       `json:"truncated,omitempty"`
	Replay      bool       `json:"replay,omitempty"`
}

type v1EdgeMessage struct {
	Type         string   `json:"type,omitempty"`
	BootID       v1BootID `json:"bootId,omitempty"`
	Slot         int      `json:"slot"`
	FrequencyMHz uint16   `json:"frequencyMhz,omitempty"`
	Us           int64    `json:"us"`
	RSSI         uint8    `json:"rssi"`
	Raw          uint16   `json:"raw,omitempty"`
	Threshold    uint8    `json:"threshold,omitempty"`
	Peak         uint8    `json:"peak,omitempty"`
	RawPeak      uint16   `json:"rawPeak,omitempty"`
}

type v1ScanMessage struct {
	Type     string  `json:"type"`
	ID       int64   `json:"id,omitempty"`
	OK       *bool   `json:"ok,omitempty"`
	Status   int     `json:"status,omitempty"`
	Mode     string  `json:"mode,omitempty"`
	StartMHz int     `json:"startMhz"`
	StopMHz  int     `json:"stopMhz"`
	StepMHz  int     `json:"stepMhz"`
	Bins     int     `json:"bins,omitempty"`
	PassMs   int     `json:"passMs,omitempty"`
	Values   []uint8 `json:"values,omitempty"`
	Error    string  `json:"error,omitempty"`
}

type v1EffectMessage struct {
	Type  string `json:"type"`
	Cue   string `json:"cue,omitempty"`
	Op    string `json:"op,omitempty"`
	Cmd   string `json:"cmd,omitempty"`
	On    *bool  `json:"on,omitempty"`
	State string `json:"state,omitempty"`
}

type v1AckMessage struct {
	Type   string `json:"type"`
	ID     int64  `json:"id,omitempty"`
	OK     *bool  `json:"ok,omitempty"`
	Status int    `json:"status,omitempty"`
	Error  string `json:"error,omitempty"`
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxBytes {
		return s
	}
	cut := 0
	for i := range s {
		if i > maxBytes {
			break
		}
		cut = i
	}
	for cut < len(s) {
		_, sz := utf8.DecodeRuneInString(s[cut:])
		if cut+sz > maxBytes {
			break
		}
		cut += sz
	}
	return strings.TrimSpace(s[:cut])
}

func normalizeHexColor(c string) string {
	c = strings.TrimSpace(c)
	if len(c) == 7 && c[0] == '#' {
		for i := 1; i < 7; i++ {
			ch := c[i]
			isHex := (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')
			if !isHex {
				return ""
			}
		}
		return strings.ToUpper(c)
	}
	return ""
}

func clampV1Thresholds(enter, exit uint8) (uint8, uint8) {
	if enter == 0 {
		enter = uint8(domain.DefaultRHEnterThreshold)
	}
	if enter < 2 {
		enter = 2
	}
	if exit == 0 {
		if enter > 28 {
			exit = enter - 28
		} else {
			exit = enter - 1
		}
	}
	if exit >= enter {
		exit = enter - 1
	}
	return enter, exit
}

// ClampV1ScanGrid clamps frequency bounds and step size to FPVGate v1.9.1's C5 spectrum scanner constraints
// (`5180..5917 MHz`, `stepMhz 1..50`, maximum `160` bins).
func ClampV1ScanGrid(startMHz, stopMHz, stepMHz int, minGateMHz, maxGateMHz uint16) (int, int, int) {
	lo := int(minGateMHz)
	if lo < int(DefaultC5MinMHz) {
		lo = int(DefaultC5MinMHz)
	}
	hi := int(maxGateMHz)
	if hi <= lo || hi > int(DefaultC5MaxMHz) {
		hi = int(DefaultC5MaxMHz)
	}
	if stepMHz < 1 {
		stepMHz = 5
	}
	if stepMHz > 50 {
		stepMHz = 50
	}
	if startMHz < lo {
		startMHz = lo
	}
	if startMHz > hi-1 {
		startMHz = hi - 1
	}
	if stopMHz <= startMHz {
		stopMHz = hi
	}
	if stopMHz > hi {
		stopMHz = hi
	}
	span := stopMHz - startMHz
	bins := span/stepMHz + 1
	if bins > MaxV1SpectrumBins {
		// Minimum integer step s.t. span/step + 1 <= 160 -> span/step <= 159 -> step >= ceil(span / 159)
		minStep := (span + (MaxV1SpectrumBins - 2)) / (MaxV1SpectrumBins - 1)
		if minStep > stepMHz {
			stepMHz = minStep
		}
		if stepMHz > 50 {
			stepMHz = 50
		}
	}
	return startMHz, stopMHz, stepMHz
}

func (c *Client) hasCapabilityLocked(capName string) bool {
	for _, item := range c.capabilities {
		if strings.EqualFold(item, capName) {
			return true
		}
	}
	return false
}

func (c *Client) mergeCapabilitiesLocked(caps []string) {
	if len(caps) == 0 {
		return
	}
	seen := make(map[string]bool, len(c.capabilities)+len(caps))
	merged := make([]string, 0, len(c.capabilities)+len(caps))
	for _, existing := range c.capabilities {
		k := strings.ToLower(strings.TrimSpace(existing))
		if k != "" && !seen[k] {
			seen[k] = true
			merged = append(merged, strings.TrimSpace(existing))
		}
	}
	for _, incoming := range caps {
		k := strings.ToLower(strings.TrimSpace(incoming))
		if k != "" && !seen[k] {
			seen[k] = true
			merged = append(merged, strings.TrimSpace(incoming))
		}
	}
	c.capabilities = merged
}

func (c *Client) fetchV1Info(ctx context.Context) (V1InfoResponse, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/v1/info", nil)
	if err != nil {
		return V1InfoResponse{}, false, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return V1InfoResponse{}, false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		return V1InfoResponse{}, false, nil
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		return V1InfoResponse{}, false, fmt.Errorf("GET /api/v1/info returned HTTP %d", resp.StatusCode)
	}
	var info V1InfoResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 32768)).Decode(&info); err != nil {
		return V1InfoResponse{}, false, err
	}
	return info, true, nil
}

func (c *Client) observeBootAndSeqLocked(bootID v1BootID, latestPassSeq int64) (sameBoot bool) {
	if bootID != 0 && c.hasBootID && c.bootID == bootID {
		return true
	}
	if bootID != 0 {
		if c.hasBootID && c.bootID != bootID {
			// Gate rebooted: clear clock samples, multipath fragment history, and replay cursors.
			c.clockSamples = c.clockSamples[:0]
			c.clockSynced = false
			c.hasLastClock = false
			c.hasLastPass = [domain.MaxPilotSlots]bool{}
		}
		c.bootID = bootID
		c.hasBootID = true
	}
	c.lastPassSeq = latestPassSeq
	c.hasLastPassSeq = true
	c.lastRssiSeq = 0
	c.hasLastRssiSeq = false
	return false
}

func (c *Client) applyV1Info(info V1InfoResponse) (sameBoot bool) {
	c.mu.Lock()
	c.protocolVersion = 1
	c.schemaVersion = info.SchemaVersion
	if c.schemaVersion <= 0 {
		c.schemaVersion = 1
	}
	c.apiLevel = 3 // Distinguishes Timing API v1 (v1.9.1+) from legacy API 2 (v1.9.0)
	c.gateID = strings.TrimSpace(info.GateID)
	if c.gateID == "" {
		c.gateID = strings.TrimSpace(info.TimerID)
	}
	c.uid = strings.TrimSpace(info.UID)
	c.gateName = strings.TrimSpace(info.GateName)
	if c.gateName == "" {
		c.gateName = strings.TrimSpace(info.TimerName)
	}
	c.firmwareVersion = strings.TrimSpace(info.Version)
	c.board = strings.TrimSpace(info.Board)

	radioID := info.Radio.ID
	if radioID == 0 {
		if strings.EqualFold(info.Radio.Type, "c5") || info.Radio.RawMax == 1023 || info.Radio.NodesMax > 1 {
			radioID = FPVGateRadioC5
		} else {
			radioID = 1
		}
	}
	c.radio = radioID
	c.rawMax = info.Radio.RawMax
	c.gain = info.Radio.Gain.Value
	c.maxSampleHz = info.Radio.MaxSampleHz
	c.maxRssiHz = info.Radio.MaxRSSIHz

	nc := info.Radio.NodesMax
	if nc <= 0 {
		nc = len(info.Slots)
	}
	if nc <= 0 {
		if radioID == FPVGateRadioC5 {
			nc = domain.MaxPilotSlots
		} else {
			nc = 1
		}
	}
	if nc > domain.MaxPilotSlots {
		nc = domain.MaxPilotSlots
	}
	c.nodeCount = nc

	if info.Radio.MinMHz > 0 {
		c.minMHz = info.Radio.MinMHz
	} else if radioID == FPVGateRadioC5 {
		c.minMHz = DefaultC5MinMHz
	} else {
		c.minMHz = DefaultRX5808MinMHz
	}
	if info.Radio.MaxMHz > 0 {
		c.maxMHz = info.Radio.MaxMHz
	} else if radioID == FPVGateRadioC5 {
		c.maxMHz = DefaultC5MaxMHz
	} else {
		c.maxMHz = DefaultRX5808MaxMHz
	}

	c.capabilities = nil
	c.mergeCapabilitiesLocked(info.Capabilities)

	for i := 0; i < domain.MaxPilotSlots; i++ {
		c.reportedFreqs[i] = 0
		c.reportedEnter[i] = 0
		c.reportedExit[i] = 0
	}
	for _, sl := range info.Slots {
		if sl.Slot >= 0 && sl.Slot < domain.MaxPilotSlots {
			if sl.Enabled {
				c.reportedFreqs[sl.Slot] = sl.FrequencyMHz
			} else {
				c.reportedFreqs[sl.Slot] = 0
			}
			c.reportedEnter[sl.Slot] = sl.Enter
			c.reportedExit[sl.Slot] = sl.Exit
			c.crossingFlags[sl.Slot] = sl.Inside
		}
	}

	sameBoot = c.observeBootAndSeqLocked(info.BootID, info.LatestPassSeq)
	c.everConnected = true
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if metaCb != nil {
		metaCb(snap)
	}
	return sameBoot
}

func (c *Client) recordClockMeasurement(t0, t1 uint64, gateUs int64, bootID v1BootID) {
	var rttUs uint64
	midHostUs := t0
	if t1 >= t0 {
		rttUs = t1 - t0
		midHostUs = t0 + rttUs/2
	}
	offsetUs := int64(midHostUs) - gateUs

	c.mu.Lock()
	bootReset := false
	if bootID != 0 && c.hasBootID && bootID != c.bootID {
		c.bootID = bootID
		bootReset = true
	} else if c.hasLastClock && gateUs < c.lastGateClock {
		bootReset = true
	}
	if bootReset {
		c.clockSamples = c.clockSamples[:0]
		c.hasLastPass = [domain.MaxPilotSlots]bool{}
		c.hasLastPassSeq = false
		c.hasLastRssiSeq = false
	}
	c.lastGateClock = gateUs
	c.hasLastClock = true
	if len(c.clockSamples) >= ClockWindowSize {
		copy(c.clockSamples, c.clockSamples[1:])
		c.clockSamples = c.clockSamples[:ClockWindowSize-1]
	}
	c.clockSamples = append(c.clockSamples, clockSample{
		rttUs:    rttUs,
		offsetUs: offsetUs,
	})
	best := c.clockSamples[0]
	for _, s := range c.clockSamples[1:] {
		if s.rttUs < best.rttUs {
			best = s
		}
	}
	c.clockOffsetUs = best.offsetUs
	wasSynced := c.clockSynced
	c.clockSynced = true
	snap := c.snapshotLocked()
	conn := c.connected
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()

	if !wasSynced && conn && metaCb != nil {
		metaCb(snap)
	}
}

func (c *Client) sampleV1ClockHTTP(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/v1/clock", nil)
	if err != nil {
		return err
	}
	t0 := c.nowUs()
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	var clk v1ClockResponse
	decErr := json.NewDecoder(io.LimitReader(resp.Body, 1024)).Decode(&clk)
	_ = resp.Body.Close()
	t1 := c.nowUs()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET /api/v1/clock returned HTTP %d", resp.StatusCode)
	}
	if decErr != nil {
		return decErr
	}
	c.recordClockMeasurement(t0, t1, clk.Us, clk.BootID)
	return nil
}

func (c *Client) nextWSReqID() int64 {
	c.wsMu.Lock()
	defer c.wsMu.Unlock()
	c.wsSeq++
	return c.wsSeq
}

func (c *Client) writeWSJSON(ctx context.Context, conn *websocket.Conn, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.wsWriteMu.Lock()
	defer c.wsWriteMu.Unlock()
	writeCtx, cancel := context.WithTimeout(ctx, c.cfg.HTTPTimeout)
	defer cancel()
	return conn.Write(writeCtx, websocket.MessageText, raw)
}

func (c *Client) sampleV1ClockWS(ctx context.Context, conn *websocket.Conn) error {
	id := c.nextWSReqID()
	ch := make(chan v1PongMessage, 1)

	c.wsMu.Lock()
	if c.wsPongWaiters == nil {
		c.wsPongWaiters = make(map[int64]chan v1PongMessage)
	}
	c.wsPongWaiters[id] = ch
	c.wsMu.Unlock()

	defer func() {
		c.wsMu.Lock()
		delete(c.wsPongWaiters, id)
		c.wsMu.Unlock()
	}()

	t0 := c.nowUs()
	err := c.writeWSJSON(ctx, conn, map[string]any{
		"cmd": "ping",
		"t":   int64(t0),
		"id":  id,
	})
	if err != nil {
		return err
	}

	timer := time.NewTimer(wsPingReplyTimeout)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errors.New("FPVGate WebSocket ping timeout")
	case pong := <-ch:
		t1 := c.nowUs()
		sentUs := t0
		if pong.T != nil && *pong.T > 0 {
			sentUs = uint64(*pong.T)
		} else if pong.ClientTs != nil && *pong.ClientTs > 0 {
			sentUs = uint64(*pong.ClientTs)
		}
		var gateUs int64
		if pong.Us != nil {
			gateUs = *pong.Us
		} else if pong.GateUs != nil {
			gateUs = *pong.GateUs
		}
		c.recordClockMeasurement(sentUs, t1, gateUs, pong.BootID)
		return nil
	}
}

func (c *Client) wsEndpointURL() string {
	u := c.baseURL
	if strings.HasPrefix(u, "https://") {
		u = "wss://" + strings.TrimPrefix(u, "https://")
	} else if strings.HasPrefix(u, "http://") {
		u = "ws://" + strings.TrimPrefix(u, "http://")
	} else {
		u = "ws://" + u
	}
	return u + "/api/v1/ws"
}

func (c *Client) connectAndStreamV1(ctx context.Context, info V1InfoResponse, sameBoot bool, reportFirst func(error)) error {
	c.mu.Lock()
	tryWS := !c.cfg.DisableWebSocket && (len(info.Capabilities) == 0 || c.hasCapabilityLocked("ws"))
	c.mu.Unlock()

	if tryWS {
		wsErr := c.connectAndStreamV1WS(ctx, sameBoot, reportFirst)
		if wsErr == nil || ctx.Err() != nil {
			return wsErr
		}
		// If WS already established and streamed before dropping, return so Run reconnects cleanly.
		c.mu.Lock()
		wasWS := c.everWSConnected
		c.mu.Unlock()
		if wasWS {
			return wsErr
		}
	}

	// Fallback to `GET /api/v1/events` SSE when WebSocket upgrade is unavailable (e.g. non-hijackable RoundTripper).
	return c.connectAndStreamV1SSE(ctx, sameBoot, reportFirst)
}

func (c *Client) connectAndStreamV1WS(ctx context.Context, sameBoot bool, reportFirst func(error)) error {
	dialCtx, dialCancel := context.WithTimeout(ctx, c.cfg.HTTPTimeout*2)
	conn, err := dialV1WebSocket(dialCtx, c.wsEndpointURL(), c.sseClient)
	dialCancel()
	if err != nil {
		return err
	}
	conn.SetReadLimit(256 * 1024)

	streamCtx, streamCancel := context.WithCancel(ctx)
	defer func() {
		streamCancel()
		c.wsMu.Lock()
		if c.wsConn == conn {
			c.wsConn = nil
		}
		c.wsMu.Unlock()
		c.mu.Lock()
		c.wsConnected = false
		c.scanLive = false
		c.mu.Unlock()
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}()

	// First frame on `/api/v1/ws` is `hello`.
	helloCtx, helloCancel := context.WithTimeout(streamCtx, c.cfg.HTTPTimeout*2)
	_, firstMsg, err := conn.Read(helloCtx)
	helloCancel()
	if err != nil {
		return fmt.Errorf("read /api/v1/ws hello: %w", err)
	}

	var hello v1HelloMessage
	if err := json.Unmarshal(firstMsg, &hello); err != nil || hello.Type != "hello" {
		// Process generic frame if not hello, though spec guarantees `hello` first.
		c.handleV1RawMessage(firstMsg)
	} else {
		sameBoot = c.applyV1Hello(hello, sameBoot)
	}

	c.wsMu.Lock()
	c.wsConn = conn
	c.wsMu.Unlock()

	c.mu.Lock()
	c.wsConnected = true
	c.everWSConnected = true
	c.mu.Unlock()

	// Watchdog: reconnect if stream goes completely silent beyond StreamReadTimeout.
	lastActivityCh := make(chan struct{}, 1)
	touch := func() {
		select {
		case lastActivityCh <- struct{}{}:
		default:
		}
	}

	readErrCh := make(chan error, 1)
	go func() {
		for {
			_, data, rErr := conn.Read(streamCtx)
			if rErr != nil {
				readErrCh <- rErr
				return
			}
			touch()
			c.handleV1RawMessage(data)
		}
	}()

	go func() {
		timer := time.NewTimer(StreamReadTimeout)
		defer timer.Stop()
		for {
			select {
			case <-streamCtx.Done():
				return
			case <-lastActivityCh:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(StreamReadTimeout)
			case <-timer.C:
				streamCancel()
				return
			}
		}
	}()

	// Perform initial WebSocket `ping`/`pong` clock sync before processing passes or replays.
	if err := c.sampleV1ClockWS(streamCtx, conn); err != nil {
		// Fallback to HTTP `/api/v1/clock` if WS ping was delayed
		if httpErr := c.sampleV1ClockHTTP(streamCtx); httpErr != nil {
			return err
		}
	}

	// Configure subscription (`50 Hz` or `100 Hz` `rssiBatch` on C5, or `rssi` on RX5808).
	if err := c.sendV1Subscribe(streamCtx, conn); err != nil {
		return err
	}

	c.setConnected(true)
	c.wakeSyncWorker()

	// If reconnecting to the exact same `bootId`, request missed pass and RSSI batch replay!
	if sameBoot {
		c.requestV1ReplayWS(streamCtx, conn)
	}

	reportFirst(nil)

	select {
	case <-streamCtx.Done():
		return streamCtx.Err()
	case rErr := <-readErrCh:
		return rErr
	}
}

func (c *Client) applyV1Hello(hello v1HelloMessage, prevSameBoot bool) bool {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.mergeCapabilitiesLocked(hello.Capabilities)
	if hello.SchemaVersion > 0 {
		c.schemaVersion = hello.SchemaVersion
	}
	if hello.GateID != "" {
		c.gateID = strings.TrimSpace(hello.GateID)
	} else if hello.TimerID != "" {
		c.gateID = strings.TrimSpace(hello.TimerID)
	}
	if hello.UID != "" {
		c.uid = strings.TrimSpace(hello.UID)
	}
	if hello.GateName != "" {
		c.gateName = strings.TrimSpace(hello.GateName)
	} else if hello.TimerName != "" {
		c.gateName = strings.TrimSpace(hello.TimerName)
	}
	if hello.NodesMax > 0 && hello.NodesMax <= domain.MaxPilotSlots {
		c.nodeCount = hello.NodesMax
	}
	if hello.RawMax > 0 {
		c.rawMax = hello.RawMax
	}
	if hello.SampleHzMax > 0 {
		c.maxSampleHz = hello.SampleHzMax
	}
	if hello.MaxRSSIHz > 0 {
		c.maxRssiHz = hello.MaxRSSIHz
	}
	if hello.BootID != 0 {
		if c.hasBootID && c.bootID == hello.BootID {
			return prevSameBoot
		}
		return c.observeBootAndSeqLocked(hello.BootID, hello.LatestPassSeq)
	}
	return prevSameBoot
}

func (c *Client) sendV1Subscribe(ctx context.Context, conn *websocket.Conn) error {
	c.mu.Lock()
	wantSampleHz := c.cfg.SampleHz
	if wantSampleHz <= 0 {
		wantSampleHz = DefaultV1SampleHz
	}
	maxSample := c.maxSampleHz
	if maxSample <= 0 {
		maxSample = 100
	}
	if wantSampleHz > maxSample {
		wantSampleHz = maxSample
	}
	useBatch := c.hasCapabilityLocked("rssiBatch") && wantSampleHz >= 50
	maxRssi := c.maxRssiHz
	if maxRssi <= 0 {
		maxRssi = 30
	}
	c.mu.Unlock()

	id := c.nextWSReqID()
	if useBatch {
		// Normalize to 50 or 100 Hz per §2.3 (`subscribe with sampleHz: 50 or sampleHz: 100 enables rssiBatch`).
		sampleHz := 50
		batchSize := 2
		if wantSampleHz >= 100 {
			sampleHz = 100
			batchSize = 4
		}
		c.mu.Lock()
		c.sampleHz = sampleHz
		c.mu.Unlock()
		return c.writeWSJSON(ctx, conn, map[string]any{
			"cmd":       "subscribe",
			"id":        id,
			"events":    []string{"enter", "exit", "pass", "race", "slot", "effect"},
			"rssiHz":    0,
			"sampleHz":  sampleHz,
			"batchSize": batchSize,
		})
	}

	rssiHz := 30
	if maxRssi > 0 && rssiHz > maxRssi {
		rssiHz = maxRssi
	}
	c.mu.Lock()
	c.sampleHz = rssiHz
	c.mu.Unlock()
	return c.writeWSJSON(ctx, conn, map[string]any{
		"cmd":      "subscribe",
		"id":       id,
		"events":   []string{"rssi", "enter", "exit", "pass", "race", "slot", "effect"},
		"rssiHz":   rssiHz,
		"sampleHz": 0,
	})
}

func (c *Client) requestV1ReplayWS(ctx context.Context, conn *websocket.Conn) {
	c.mu.Lock()
	hasPassSeq := c.hasLastPassSeq
	passSince := c.lastPassSeq
	canRssiReplay := c.hasCapabilityLocked("rssiReplay") && c.hasLastRssiSeq
	rssiSince := c.lastRssiSeq
	c.mu.Unlock()

	if hasPassSeq {
		_ = c.writeWSJSON(ctx, conn, map[string]any{
			"cmd":   "replay",
			"since": passSince,
			"id":    c.nextWSReqID(),
		})
	}
	if canRssiReplay {
		_ = c.writeWSJSON(ctx, conn, map[string]any{
			"cmd":   "rssi_replay",
			"since": rssiSince,
			"id":    c.nextWSReqID(),
		})
	}
}

func (c *Client) replayV1PassesHTTP(ctx context.Context) {
	c.mu.Lock()
	if !c.hasLastPassSeq {
		c.mu.Unlock()
		return
	}
	since := c.lastPassSeq
	c.mu.Unlock()

	u := fmt.Sprintf("%s/api/v1/passes?since=%d", c.baseURL, since)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return
	}
	var out v1PassesReplayResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(&out); err != nil {
		return
	}
	for _, p := range out.Passes {
		c.handleV1Pass(p)
	}
}

func (c *Client) connectAndStreamV1SSE(ctx context.Context, sameBoot bool, reportFirst func(error)) error {
	if err := c.resyncClock(ctx); err != nil {
		return err
	}

	streamCtx, streamCancel := context.WithCancel(ctx)
	defer streamCancel()

	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, c.baseURL+"/api/v1/events", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")

	resp, err := c.sseClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET /api/v1/events returned HTTP %d", resp.StatusCode)
	}

	c.mu.Lock()
	c.wsConnected = false
	c.sampleHz = 30
	c.mu.Unlock()

	c.setConnected(true)
	c.wakeSyncWorker()
	if sameBoot {
		c.replayV1PassesHTTP(streamCtx)
	}
	reportFirst(nil)

	return c.readSSEStream(streamCtx, streamCancel, resp.Body, c.handleV1SSEEvent)
}

func (c *Client) handleV1SSEEvent(event, rawData string) {
	// `/api/v1/events` emits named events (`hello`, `rssi`, `enter`, `exit`, `pass`, `race`, `slot`, `effect`)
	// with the exact same JSON payloads as `/api/v1/ws`.
	c.handleV1TypedFrame(event, []byte(rawData))
}

func (c *Client) handleV1RawMessage(raw []byte) {
	var hdr v1EnvelopeHeader
	if err := json.Unmarshal(raw, &hdr); err != nil || hdr.Type == "" {
		return
	}
	c.handleV1TypedFrame(hdr.Type, raw)
}

func (c *Client) handleV1TypedFrame(frameType string, raw []byte) {
	switch frameType {
	case "hello":
		var hello v1HelloMessage
		if json.Unmarshal(raw, &hello) == nil {
			_ = c.applyV1Hello(hello, true)
		}

	case "pong":
		var pong v1PongMessage
		if json.Unmarshal(raw, &pong) == nil {
			c.wsMu.Lock()
			var ch chan v1PongMessage
			if pong.ID != 0 && c.wsPongWaiters != nil {
				ch = c.wsPongWaiters[pong.ID]
			}
			if ch == nil && len(c.wsPongWaiters) == 1 {
				for _, only := range c.wsPongWaiters {
					ch = only
				}
			}
			c.wsMu.Unlock()
			if ch != nil {
				select {
				case ch <- pong:
				default:
				}
			}
		}

	case "rssi":
		var msg v1RssiMessage
		if json.Unmarshal(raw, &msg) == nil {
			inMask := msg.InMask
			if inMask == 0 && msg.In != 0 {
				inMask = msg.In
			}
			c.handleRssi(rhRssiMessage{
				RSSI:    msg.RSSI,
				Raw:     msg.Raw,
				Us:      msg.Us,
				PeakAge: msg.PeakAge,
				In:      inMask,
			})
		}

	case "rssiBatch":
		var batch v1RssiBatchMessage
		if json.Unmarshal(raw, &batch) == nil {
			c.handleV1RssiBatch(batch)
		}

	case "enter":
		var edge v1EdgeMessage
		if json.Unmarshal(raw, &edge) == nil {
			c.mu.Lock()
			if edge.Slot >= 0 && edge.Slot < domain.MaxPilotSlots {
				c.crossingFlags[edge.Slot] = true
			}
			c.mu.Unlock()
		}

	case "exit":
		var edge v1EdgeMessage
		if json.Unmarshal(raw, &edge) == nil {
			c.mu.Lock()
			if edge.Slot >= 0 && edge.Slot < domain.MaxPilotSlots {
				c.crossingFlags[edge.Slot] = false
			}
			c.mu.Unlock()
		}

	case "pass":
		var p v1PassMessage
		if json.Unmarshal(raw, &p) == nil {
			c.handleV1Pass(p)
		}

	case "slot":
		var sl V1SlotInfo
		if json.Unmarshal(raw, &sl) == nil {
			c.mu.Lock()
			changed := false
			if sl.Slot >= 0 && sl.Slot < domain.MaxPilotSlots {
				var f uint16
				if sl.Enabled {
					f = sl.FrequencyMHz
				}
				if c.reportedFreqs[sl.Slot] != f || c.reportedEnter[sl.Slot] != sl.Enter || c.reportedExit[sl.Slot] != sl.Exit || c.crossingFlags[sl.Slot] != sl.Inside {
					changed = true
				}
				c.reportedFreqs[sl.Slot] = f
				c.reportedEnter[sl.Slot] = sl.Enter
				c.reportedExit[sl.Slot] = sl.Exit
				c.crossingFlags[sl.Slot] = sl.Inside
			}
			if sl.Gain != nil && c.gain != *sl.Gain {
				c.gain = *sl.Gain
				changed = true
			}
			snap := c.snapshotLocked()
			metaCb := c.cfg.Hooks.OnMeta
			c.mu.Unlock()
			if changed && metaCb != nil {
				metaCb(snap)
			}
		}

	case "effect":
		var eff v1EffectMessage
		if json.Unmarshal(raw, &eff) == nil {
			cue := eff.Cue
			if cue == "" {
				cue = eff.Cmd
			}
			if cue == "" {
				cue = eff.Op
			}
			if strings.EqualFold(cue, "identify") {
				c.mu.Lock()
				if eff.On != nil && !*eff.On {
					c.identifyingUntil = time.Time{}
				} else {
					c.identifyingUntil = time.Now().Add(IdentifyDuration)
				}
				snap := c.snapshotLocked()
				metaCb := c.cfg.Hooks.OnMeta
				c.mu.Unlock()
				if metaCb != nil {
					metaCb(snap)
				}
			}
		}

	case "scan":
		var sc v1ScanMessage
		if json.Unmarshal(raw, &sc) == nil {
			c.handleV1ScanFrame(sc)
		}

	case "replayEnd", "rssiReplayEnd":
		var end struct {
			LatestSeq int64 `json:"latestSeq"`
		}
		if json.Unmarshal(raw, &end) == nil && end.LatestSeq > 0 {
			c.mu.Lock()
			if frameType == "replayEnd" && (!c.hasLastPassSeq || end.LatestSeq > c.lastPassSeq) {
				c.lastPassSeq = end.LatestSeq
				c.hasLastPassSeq = true
			} else if frameType == "rssiReplayEnd" && (!c.hasLastRssiSeq || end.LatestSeq > c.lastRssiSeq) {
				c.lastRssiSeq = end.LatestSeq
				c.hasLastRssiSeq = true
			}
			c.mu.Unlock()
		}

	default:
		// Dispatch generic command acknowledgements (`set_nodes`, `identify`, `subscribe`, etc.) if a caller is waiting on `id`.
		var ack v1AckMessage
		if json.Unmarshal(raw, &ack) == nil && ack.ID != 0 {
			c.dispatchWSAck(ack)
		}
	}
}

func (c *Client) dispatchWSAck(ack v1AckMessage) {
	c.wsMu.Lock()
	var ch chan v1AckMessage
	if c.wsAckWaiters != nil {
		ch = c.wsAckWaiters[ack.ID]
	}
	c.wsMu.Unlock()
	if ch != nil {
		select {
		case ch <- ack:
		default:
		}
	}
}

func (c *Client) handleV1RssiBatch(batch v1RssiBatchMessage) {
	if len(batch.Samples) == 0 {
		return
	}
	step := batch.SeqStep
	if step <= 0 {
		step = 1
	}

	var events []HeartbeatEvent

	c.mu.Lock()
	if batch.BootID != 0 && c.hasBootID && batch.BootID != c.bootID {
		c.observeBootAndSeqLocked(batch.BootID, 0)
	}
	nc := c.nodeCount
	useRaw1023 := c.rawMax == 1023

	for rowIdx, row := range batch.Samples {
		hasSeq := batch.Seq > 0 || batch.SeqStep > 0
		rowSeq := batch.Seq + int64(rowIdx)*int64(step)
		if hasSeq && c.hasLastRssiSeq && rowSeq <= c.lastRssiSeq {
			continue
		}
		if hasSeq {
			c.lastRssiSeq = rowSeq
			c.hasLastRssiSeq = true
		}

		rowGateUs := batch.GateUs
		if rowIdx < len(batch.OffsetUs) {
			rowGateUs += batch.OffsetUs[rowIdx]
		} else if batch.DtUs > 0 {
			rowGateUs += int64(rowIdx) * batch.DtUs
		}
		rowHostUs := c.mapGateTimeUsLocked(rowGateUs)

		hasMask := rowIdx < len(batch.EnabledMask)
		var mask uint8
		if hasMask {
			mask = batch.EnabledMask[rowIdx]
		}

		limit := len(row)
		if limit > nc {
			limit = nc
		}
		var sampleTimes [domain.MaxPilotSlots]uint64
		for s := 0; s < limit; s++ {
			if hasMask && ((mask>>s)&1) == 0 {
				c.slotRSSI[s] = 0
			} else if useRaw1023 {
				c.slotRSSI[s] = float32(row[s]) / 4.0
			} else {
				c.slotRSSI[s] = float32(row[s])
			}
			sampleTimes[s] = rowHostUs
		}
		for s := limit; s < domain.MaxPilotSlots; s++ {
			c.slotRSSI[s] = 0
			sampleTimes[s] = rowHostUs
		}

		c.heartbeatsRx++
		events = append(events, HeartbeatEvent{
			NodeCount:    nc,
			HostTimeUs:   rowHostUs,
			SlotRSSI:     c.slotRSSI,
			SampleTimeUs: sampleTimes,
			CrossingFlag: c.crossingFlags,
			FrequencyMHz: c.reportedFreqs,
		})
	}
	hbCb := c.cfg.Hooks.OnHeartbeat
	c.mu.Unlock()

	if hbCb != nil {
		for _, ev := range events {
			hbCb(ev)
		}
	}
}

func (c *Client) handleV1Pass(p v1PassMessage) {
	slotIdx := -1
	if p.Slot != nil {
		slotIdx = *p.Slot
	} else if p.Node != nil {
		slotIdx = *p.Node
	}
	if slotIdx < 0 {
		return
	}

	c.mu.Lock()
	if p.BootID != 0 && c.hasBootID && p.BootID != c.bootID {
		c.observeBootAndSeqLocked(p.BootID, 0)
	}
	if p.Seq > 0 {
		if c.hasLastPassSeq && p.Seq <= c.lastPassSeq {
			c.mu.Unlock()
			return
		}
		c.lastPassSeq = p.Seq
		c.hasLastPassSeq = true
	}
	if slotIdx < domain.MaxPilotSlots {
		c.crossingFlags[slotIdx] = false
	}
	c.mu.Unlock()

	gateUs := p.Us
	if gateUs == 0 && p.PeakUs > 0 {
		gateUs = p.PeakUs
	} else if gateUs == 0 && p.LevelUs > 0 {
		gateUs = p.LevelUs
	}
	c.handlePass(rhPassMessage{
		Node:    slotIdx,
		Us:      gateUs,
		Peak:    p.Peak,
		RawPeak: p.RawPeak,
		LevelUs: p.LevelUs,
	})
}

func (c *Client) handleV1ScanFrame(sc v1ScanMessage) {
	// Frame 1: Command acknowledgement (`{"type":"scan","ok":true,"status":200,...}` without `values`).
	if len(sc.Values) == 0 && (sc.OK != nil || sc.Status != 0) {
		ok := (sc.OK != nil && *sc.OK) || (sc.Status >= 200 && sc.Status < 300)
		errMsg := sc.Error
		if !ok && errMsg == "" {
			switch sc.Status {
			case http.StatusConflict:
				errMsg = "spectrum scan refused while a race is running on the timer (409)"
			case http.StatusServiceUnavailable:
				errMsg = "ESP32-C5 receiver is not online on this FPVGate timer (503)"
			default:
				errMsg = fmt.Sprintf("FPVGate spectrum scan rejected (status %d)", sc.Status)
			}
		}
		c.dispatchWSAck(v1AckMessage{
			Type:   "scan",
			ID:     sc.ID,
			OK:     &ok,
			Status: sc.Status,
			Error:  errMsg,
		})
		return
	}

	if len(sc.Values) == 0 {
		return
	}

	// Frame 2: Completed spectrum sweep (`{"type":"scan","startMhz":5180,"stopMhz":5917,"stepMhz":5,"passMs":1430,"values":[...]}`).
	vals := make([]float32, len(sc.Values))
	for i, v := range sc.Values {
		vals[i] = float32(v)
	}

	c.mu.Lock()
	c.scanSeq++
	pass := domain.RHScanPass{
		Seq:    c.scanSeq,
		Start:  sc.StartMHz,
		Stop:   sc.StopMHz,
		Step:   sc.StepMHz,
		PassMs: sc.PassMs,
		Live:   c.scanLive,
		Values: vals,
	}
	passCopy := pass
	c.lastScan = &passCopy
	waiter := c.scanPassWaiter
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()

	if waiter != nil {
		select {
		case waiter <- pass:
		default:
		}
	}
	if metaCb != nil {
		metaCb(snap)
	}
}

func (c *Client) pushPendingChangesV1(ctx context.Context) {
	c.mu.Lock()
	nc := c.nodeCount
	minMHz := c.minMHz
	maxMHz := c.maxMHz
	desired := c.desiredNodes
	desiredGain := c.desiredGain
	appliedGain := c.appliedGain
	desiredArmed := c.desiredArmed
	appliedArmed := c.appliedArmed
	mirror := c.mirrorRace
	appliedSlots := c.appliedSlotsV1
	c.mu.Unlock()

	metaChanged := false
	var batchSlots []v1SlotWriteEntry
	var wsNodes []v1WSSetNodeEntry
	var staged [domain.MaxPilotSlots]v1SlotWriteEntry
	var stagedMask [domain.MaxPilotSlots]bool

	for i := 0; i < nc; i++ {
		if ctx.Err() != nil {
			return
		}
		want := desired[i]
		var targetFreq uint16
		if want.Enabled && want.FrequencyMHz > 0 {
			if want.FrequencyMHz >= minMHz && want.FrequencyMHz <= maxMHz {
				targetFreq = want.FrequencyMHz
				c.mu.Lock()
				if c.freqErrors[i] != "" {
					c.freqErrors[i] = ""
					metaChanged = true
				}
				c.mu.Unlock()
			} else {
				c.mu.Lock()
				errMsg := fmt.Sprintf("Node %d: %d MHz outside timer range (%d-%d MHz)", i+1, want.FrequencyMHz, minMHz, maxMHz)
				if c.freqErrors[i] != errMsg {
					c.freqErrors[i] = errMsg
					metaChanged = true
				}
				c.mu.Unlock()
			}
		} else {
			c.mu.Lock()
			if c.freqErrors[i] != "" {
				c.freqErrors[i] = ""
				metaChanged = true
			}
			c.mu.Unlock()
		}

		// On 1-node RX5808 gates, skip writing frequency=0 when disabled.
		if nc == 1 && targetFreq == 0 {
			continue
		}

		enterLvl, exitLvl := clampV1Thresholds(want.EnterAtLevel, want.ExitAtLevel)
		entry := v1SlotWriteEntry{
			Slot:         i,
			FrequencyMHz: targetFreq,
			Enter:        enterLvl,
			Exit:         exitLvl,
			Name:         truncateUTF8Bytes(want.Name, 20),
			Phonetic:     truncateUTF8Bytes(want.Phonetic, 20),
			Color:        normalizeHexColor(want.Color),
			Racing:       targetFreq > 0,
		}
		if !c.appliedSlotValid[i] || appliedSlots[i] != entry {
			batchSlots = append(batchSlots, entry)
			wsNodes = append(wsNodes, v1WSSetNodeEntry{
				Slot:         i,
				FrequencyMHz: targetFreq,
				Enabled:      targetFreq > 0,
				Enter:        enterLvl,
				Exit:         exitLvl,
				Name:         entry.Name,
				Phonetic:     entry.Phonetic,
				Color:        entry.Color,
				Racing:       entry.Racing,
			})
			staged[i] = entry
			stagedMask[i] = true
		}
	}

	var gainPtr *int
	if nc > 1 && desiredGain != nil {
		g := *desiredGain
		if g < 0 {
			g = 0
		} else if g > 89 {
			g = 89
		}
		if appliedGain != g {
			gainPtr = &g
		}
	}

	if len(batchSlots) > 0 || gainPtr != nil {
		appliedOK := false
		if err := c.postV1SlotsLocked(ctx, v1SlotsBatchRequest{
			Slots:   batchSlots,
			Gain:    gainPtr,
			Persist: false,
		}); err == nil {
			appliedOK = true
		} else if errWS := c.sendWSSetNodesLocked(ctx, wsNodes, gainPtr); errWS == nil {
			appliedOK = true
		}

		if appliedOK {
			c.mu.Lock()
			for i := 0; i < nc; i++ {
				if stagedMask[i] {
					c.appliedSlotsV1[i] = staged[i]
					c.appliedSlotValid[i] = true
					c.appliedFreqs[i] = int(staged[i].FrequencyMHz)
					c.appliedEnter[i] = int(staged[i].Enter)
					c.appliedExit[i] = int(staged[i].Exit)
					c.reportedFreqs[i] = staged[i].FrequencyMHz
					c.reportedEnter[i] = staged[i].Enter
					c.reportedExit[i] = staged[i].Exit
					metaChanged = true
				}
			}
			if gainPtr != nil {
				c.appliedGain = *gainPtr
				c.gain = *gainPtr
				metaChanged = true
			}
			c.mu.Unlock()
		}
	}

	wantArmInt := 0
	if desiredArmed {
		wantArmInt = 1
	}
	if appliedArmed != wantArmInt {
		if mirror {
			if desiredArmed {
				_ = c.postTimerActionLocked(ctx, "/api/v1/race/clear")
				_ = c.postTimerActionLocked(ctx, "/api/v1/race/start")
				_ = c.sendWSFireAndForget(ctx, map[string]any{"cmd": "race_state", "state": "running"})
			} else if appliedArmed == 1 {
				_ = c.postTimerActionLocked(ctx, "/api/v1/race/stop")
				_ = c.sendWSFireAndForget(ctx, map[string]any{"cmd": "race_state", "state": "finished"})
			}
		}
		c.mu.Lock()
		c.appliedArmed = wantArmInt
		metaChanged = true
		c.mu.Unlock()
	}

	if metaChanged {
		c.mu.Lock()
		snap := c.snapshotLocked()
		metaCb := c.cfg.Hooks.OnMeta
		c.mu.Unlock()
		if metaCb != nil {
			metaCb(snap)
		}
	}
}

func (c *Client) postV1SlotsLocked(ctx context.Context, payload v1SlotsBatchRequest) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/api/v1/slots", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 2048))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("POST /api/v1/slots returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func (c *Client) sendWSFireAndForget(ctx context.Context, payload map[string]any) error {
	c.wsMu.Lock()
	conn := c.wsConn
	c.wsMu.Unlock()
	if conn == nil {
		return errors.New("no active FPVGate v1 WebSocket")
	}
	if _, hasID := payload["id"]; !hasID {
		payload["id"] = c.nextWSReqID()
	}
	return c.writeWSJSON(ctx, conn, payload)
}

func (c *Client) sendWSCommandWithAck(ctx context.Context, payload map[string]any) (v1AckMessage, error) {
	c.wsMu.Lock()
	conn := c.wsConn
	if conn == nil {
		c.wsMu.Unlock()
		return v1AckMessage{}, errors.New("FPVGate v1.9.1 WebSocket stream is not connected")
	}
	c.wsSeq++
	id := c.wsSeq
	ch := make(chan v1AckMessage, 1)
	if c.wsAckWaiters == nil {
		c.wsAckWaiters = make(map[int64]chan v1AckMessage)
	}
	c.wsAckWaiters[id] = ch
	c.wsMu.Unlock()

	defer func() {
		c.wsMu.Lock()
		delete(c.wsAckWaiters, id)
		c.wsMu.Unlock()
	}()

	payload["id"] = id
	if err := c.writeWSJSON(ctx, conn, payload); err != nil {
		return v1AckMessage{}, err
	}

	timer := time.NewTimer(wsCommandAckTimeout)
	defer timer.Stop()

	select {
	case <-ctx.Done():
		return v1AckMessage{}, ctx.Err()
	case <-timer.C:
		return v1AckMessage{}, errors.New("timed out waiting for FPVGate WebSocket command acknowledgement")
	case ack := <-ch:
		if ack.OK != nil && !*ack.OK {
			if ack.Error != "" {
				return ack, errors.New(ack.Error)
			}
			return ack, fmt.Errorf("FPVGate rejected %s command (status %d)", ack.Type, ack.Status)
		}
		if ack.Status >= 400 {
			if ack.Error != "" {
				return ack, errors.New(ack.Error)
			}
			return ack, fmt.Errorf("FPVGate command failed with status %d", ack.Status)
		}
		return ack, nil
	}
}

func (c *Client) sendWSSetNodesLocked(ctx context.Context, nodes []v1WSSetNodeEntry, gain *int) error {
	payload := map[string]any{
		"cmd":     "set_nodes",
		"nodes":   nodes,
		"persist": false,
	}
	if gain != nil {
		payload["gain"] = *gain
	}
	_, err := c.sendWSCommandWithAck(ctx, payload)
	return err
}

// Identify triggers or cancels FPVGate v1.9.1's 15-second hardware LED pulse + buzzer chirp cue (`{"cmd":"identify","on":...}`).
func (c *Client) Identify(ctx context.Context, on bool) error {
	c.mu.Lock()
	ver := c.protocolVersion
	c.mu.Unlock()
	if ver < 1 {
		return errors.New("hardware identify requires FPVGate v1.9.1 or newer")
	}
	_, err := c.sendWSCommandWithAck(ctx, map[string]any{
		"cmd": "identify",
		"on":  on,
	})
	if err != nil {
		return err
	}
	c.mu.Lock()
	if on {
		c.identifyingUntil = time.Now().Add(IdentifyDuration)
	} else {
		c.identifyingUntil = time.Time{}
	}
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if metaCb != nil {
		metaCb(snap)
	}
	return nil
}

// RunScanOnce executes one synchronous C5 spectrum sweep (`5180..5917 MHz`, `<= 160` bins) over `/api/v1/ws`.
func (c *Client) RunScanOnce(ctx context.Context, startMHz, stopMHz, stepMHz int) (domain.RHScanPass, error) {
	c.mu.Lock()
	if c.protocolVersion < 1 {
		c.mu.Unlock()
		return domain.RHScanPass{}, errors.New("network spectrum scan requires FPVGate v1.9.1 or newer")
	}
	if c.radio != FPVGateRadioC5 && c.nodeCount <= 1 {
		c.mu.Unlock()
		return domain.RHScanPass{}, errors.New("spectrum scan requires an ESP32-C5 FPVGate receiver")
	}
	start, stop, step := ClampV1ScanGrid(startMHz, stopMHz, stepMHz, c.minMHz, c.maxMHz)
	passCh := make(chan domain.RHScanPass, 1)
	c.scanPassWaiter = passCh
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		if c.scanPassWaiter == passCh {
			c.scanPassWaiter = nil
		}
		c.mu.Unlock()
	}()

	_, err := c.sendWSCommandWithAck(ctx, map[string]any{
		"cmd":      "scan",
		"mode":     "once",
		"startMhz": start,
		"stopMhz":  stop,
		"stepMhz":  step,
	})
	if err != nil {
		return domain.RHScanPass{}, err
	}

	select {
	case <-ctx.Done():
		return domain.RHScanPass{}, ctx.Err()
	case pass := <-passCh:
		return pass, nil
	}
}

// SetScanLive starts or stops continuous C5 spectrum sweeps (`mode: "live"` / `"stop"`) over `/api/v1/ws`.
func (c *Client) SetScanLive(ctx context.Context, active bool, startMHz, stopMHz, stepMHz int) error {
	c.mu.Lock()
	if c.protocolVersion < 1 {
		c.mu.Unlock()
		if !active {
			return nil
		}
		return errors.New("network spectrum scan requires FPVGate v1.9.1 or newer")
	}
	start, stop, step := ClampV1ScanGrid(startMHz, stopMHz, stepMHz, c.minMHz, c.maxMHz)
	c.mu.Unlock()

	mode := "stop"
	if active {
		mode = "live"
	}
	payload := map[string]any{
		"cmd":  "scan",
		"mode": mode,
	}
	if active {
		payload["startMhz"] = start
		payload["stopMhz"] = stop
		payload["stepMhz"] = step
	}
	_, err := c.sendWSCommandWithAck(ctx, payload)
	if err != nil && active {
		return err
	}

	c.mu.Lock()
	c.scanLive = active
	snap := c.snapshotLocked()
	metaCb := c.cfg.Hooks.OnMeta
	c.mu.Unlock()
	if metaCb != nil {
		metaCb(snap)
	}
	if !active {
		c.wakeSyncWorker()
	}
	return nil
}

// FeedV1Event feeds one FPVGate v1 event JSON frame (`hello`, `rssi`, `rssiBatch`, `enter`, `exit`, `pass`, `slot`, `scan`)
// directly into the client parser (used for deterministic in-memory WASM / simulator stepping).
func (c *Client) FeedV1Event(rawJSON string) {
	c.handleV1RawMessage([]byte(rawJSON))
}
